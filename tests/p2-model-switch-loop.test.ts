// The loop's side of going on with the next model: sizes and stopping. The gate is a stand-in function.
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import { ownWords, runAgent } from "../packages/runtime/src/index.ts";

const realFetch = globalThis.fetch;
afterEach(() => void (globalThis.fetch = realFetch));
const refuse = (why: string) => new Response(JSON.stringify({ error: { message: `provider: ${why}`, details: { why } } }), { status: 502 });
const say = (content: string) => new Response(JSON.stringify({ choices: [{ message: { content }, finish_reason: "stop" }], usage: { prompt_tokens: 5, completion_tokens: 2 } }), { headers: { "content-type": "application/json" } });

function run(over: Partial<Parameters<typeof runAgent>[0]>, events: any[] = []) {
  return runAgent({
    projectRoot: os.tmpdir(), sessionId: "s", agentId: "a", routeToken: "t", gateUrl: "http://gate", model: "x/big", mode: "plan", policy: {}, maxTurns: 3,
    systemPrompt: "s", history: [], text: "hi", signal: new AbortController().signal, emit: (event) => void events.push(event), contextLimit: 200_000, ...over,
  });
}

describe("the loop and the next model", () => {
  it("shortens the conversation before a smaller model gets it", async () => {
    const seen: Array<{ model: string; size: number }> = [];
    globalThis.fetch = (async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      seen.push({ model: body.model, size: JSON.stringify(body.messages).length });
      return body.model === "x/big" ? refuse("used_up") : say("short summary or answer");
    }) as typeof fetch;
    const history = Array.from({ length: 40 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: `${i} ${"word ".repeat(1000)}` }));
    const events: any[] = [];
    const result = await run({ history, fallbacks: [{ model: "x/small", contextLimit: 16_000 }] }, events);
    assert.equal(result.text, "short summary or answer");
    assert.ok(seen[0].size > 200_000);
    assert.ok(seen.at(-1)!.size < 64_000, `the small model got ${seen.at(-1)!.size} characters`);
    assert.equal(events.filter((event) => event.type === "model.switched").length, 1);
  });

  it("a stop while a model fails ends the run and asks nobody else", async () => {
    const stop = new AbortController();
    const asked: string[] = [];
    globalThis.fetch = (async (_url: string, init: RequestInit) => {
      asked.push(JSON.parse(String(init.body)).model);
      stop.abort();
      return refuse("down");
    }) as typeof fetch;
    await assert.rejects(run({ signal: stop.signal, fallbacks: [{ model: "x/small" }] }), /aborted/);
    assert.deepEqual(asked, ["x/big"]);
  });

  it("an answer that breaks off is not asked again, but names its model", async () => {
    const asked: string[] = [];
    const lines = [{ choices: [{ delta: { content: "half an ans" } }] }, { error: { message: "provider went away", details: { why: "down" } } }];
    globalThis.fetch = (async (_url: string, init: RequestInit) => {
      asked.push(JSON.parse(String(init.body)).model);
      return new Response(lines.map((line) => `data: ${JSON.stringify(line)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
    }) as typeof fetch;
    await assert.rejects(run({ fallbacks: [{ model: "x/small" }] }), (err: any) => err.model === "x/big" && err.failure.why === "down");
    assert.deepEqual(asked, ["x/big"]);
  });

  it("goes on when a stream ends before its finish marker", async () => {
    const asked: string[] = [];
    globalThis.fetch = (async (_url: string, init: RequestInit) => {
      const model = JSON.parse(String(init.body)).model;
      asked.push(model);
      const lines = model === "x/big" ? [{ choices: [{ delta: {} }] }] : [{ choices: [{ delta: { content: "ok" } }] }, { choices: [{ delta: {}, finish_reason: "stop" }] }, "[DONE]"];
      return new Response(lines.map((line) => `data: ${typeof line === "string" ? line : JSON.stringify(line)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
    }) as typeof fetch;
    const events: any[] = [];
    const result = await run({ fallbacks: [{ model: "x/small" }] }, events);
    assert.equal(result.text, "ok");
    assert.deepEqual(asked, ["x/big", "x/small"]);
    const switched = events.find((event) => event.type === "model.switched")?.payload;
    assert.deepEqual([switched.from, switched.to, switched.why], ["x/big", "x/small", "down"]);
  });

  it("names the model and why when the reply's body breaks off while it is read", async () => {
    for (const [type, first] of [
      ["text/event-stream", `data: ${JSON.stringify({ choices: [{ delta: { content: "half an ans" } }] })}\n\n`],
      ["application/json", '{"choices":[{"message":{"content":"half'],
    ] as const) {
      let sent = false;
      globalThis.fetch = (async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              if (sent) return controller.error(new Error("terminated"));
              sent = true;
              controller.enqueue(new TextEncoder().encode(first));
            },
          }),
          { headers: { "content-type": type } },
        )) as typeof fetch;
      await assert.rejects(run({}), (err: any) => err.model === "x/big" && err.failure.why === "down");
    }
  });

  it("keeps the gate's empty reason for a request error, and does not switch", async () => {
    const asked: string[] = [];
    globalThis.fetch = (async (_url: string, init: RequestInit) => {
      asked.push(JSON.parse(String(init.body)).model);
      const lines = [{ choices: [{ delta: { content: "part" } }] }, { error: { message: "This model's maximum context length is 8192 tokens", details: {} } }];
      return new Response(lines.map((line) => `data: ${JSON.stringify(line)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
    }) as typeof fetch;
    await assert.rejects(run({ fallbacks: [{ model: "x/small" }] }), (err: any) => err.why === undefined && err.status === 502);
    assert.deepEqual(asked, ["x/big"]);
  });

  it("calls an error chunk with no details down, so the next model goes on", async () => {
    const asked: string[] = [];
    globalThis.fetch = (async (_url: string, init: RequestInit) => {
      const model = JSON.parse(String(init.body)).model;
      asked.push(model);
      if (model === "x/big") return new Response(`data: ${JSON.stringify({ error: { message: "upstream exploded" } })}\n\n`, { headers: { "content-type": "text/event-stream" } });
      return say("ok");
    }) as typeof fetch;
    const events: any[] = [];
    const result = await run({ fallbacks: [{ model: "x/small" }] }, events);
    assert.equal(result.text, "ok");
    assert.deepEqual(asked, ["x/big", "x/small"]);
    const switched = events.find((event) => event.type === "model.switched")?.payload;
    assert.deepEqual([switched.from, switched.to, switched.why], ["x/big", "x/small", "down"]);
  });

  it("tells what the provider said without the wrapping", () => {
    const wrapped = `gate 502: ${JSON.stringify({ error: { code: "PROVIDER_ERROR", message: `provider returned 429: ${JSON.stringify({ error: { message: "Monthly usage limit reached" } })}` } })}`;
    assert.equal(ownWords(wrapped), "Monthly usage limit reached");
    assert.equal(ownWords("gate 502: plain words"), "plain words");
    assert.equal(ownWords(`gate 502: {"error":{"message":"provider returned 500: <html>`), `{"error":{"message":"provider returned 500: <html>`);
  });

  it("a spending cap stops the run instead of moving on", async () => {
    globalThis.fetch = (async () => refuse("your_limit")) as typeof fetch;
    await assert.rejects(run({ fallbacks: [{ model: "x/small" }] }), /spending cap you set/);
  });
});
