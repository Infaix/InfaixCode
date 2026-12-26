// Live replies and context sizes, against a real gate process and a scripted local provider (no cost).
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createServer } from "node:http";
import type { Server, ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ChildProcess } from "node:child_process";
import { runAgent } from "../packages/runtime/src/index.ts";
import { killTree, spawnNode, waitFor } from "../packages/platform/src/process.ts";
import { CompletionAssembler } from "../apps/gate/src/stream.ts";
import { chat, contextTokens } from "../apps/gate/src/providers.ts";
import { contextTokensFor, openGateDb, addProvider, upsertModels } from "../apps/gate/src/registry.ts";

const text = (content: string) => ({ choices: [{ delta: { content } }] });
const done = (reason = "stop") => ({ choices: [{ delta: {}, finish_reason: reason }] });
const sse = (value: unknown) => `data: ${typeof value === "string" ? value : JSON.stringify(value)}\n\n`;
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let home = "";
let gate: ChildProcess;
let provider: Server;
let base = "";
let admin = "";
let token = "";
let reply: (res: ServerResponse, body: any) => void | Promise<void>;
let bodies: any[] = [];

const post = (route: string, auth: string, body: unknown) =>
  fetch(`${base}${route}`, { method: "POST", headers: { authorization: `Bearer ${auth}`, "content-type": "application/json" }, body: JSON.stringify(body) });
const usageRows = async () => (await (await fetch(`${base}/admin/usage?sessionId=s1`, { headers: { authorization: `Bearer ${admin}` } })).json()) as any[];

function agent(events: any[], onEvent: (event: any) => void = () => {}) {
  return runAgent({
    projectRoot: home, sessionId: "s1", agentId: "a", routeToken: token, gateUrl: base, model: "ollama/m", mode: "accept-edits", policy: {},
    maxTurns: 3, systemPrompt: "s", history: [], text: "hi", signal: new AbortController().signal,
    emit: (event) => (events.push(event), onEvent(event)),
  });
}

before(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "ix-stream-"));
  provider = createServer((req, res) => {
    if (req.url === "/api/tags") return res.end(JSON.stringify({ models: [{ name: "m" }] }));
    if (req.url === "/v1/models") return void res.end(JSON.stringify({ data: [{ id: "m" }] }));
    if (req.url === "/api/show") return void res.writeHead(404).end("{}");
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      const body = JSON.parse(raw);
      bodies.push(body);
      void reply(res, body);
    });
  });
  await new Promise<void>((resolve) => provider.listen(0, "127.0.0.1", resolve));
  const { PATH, Path, SystemRoot, TEMP, TMP, HOME, USERPROFILE } = process.env;
  gate = spawnNode(fileURLToPath(new URL("../apps/gate/src/main.ts", import.meta.url)), {
    env: { PATH, Path, SystemRoot, TEMP, TMP, HOME, USERPROFILE, INFAIX_HOME: home, INFAIX_GATE_SILENCE_MS: "1200", INFAIX_GATE_PORT: String(48000 + Math.floor(Math.random() * 1000)) },
    stdio: ["ignore", "ignore", "inherit"],
  });
  assert.ok(await waitFor(() => fs.existsSync(path.join(home, "run", "gate.json")), 15_000, 50));
  base = `http://127.0.0.1:${JSON.parse(fs.readFileSync(path.join(home, "run", "gate.json"), "utf8")).port}`;
  const files = [home, path.join(home, "run")].flatMap((dir) => fs.readdirSync(dir).map((name) => path.join(dir, name)));
  admin = JSON.parse(fs.readFileSync(files.find((file) => /admin/.test(path.basename(file)))!, "utf8")).token;
  await post("/admin/providers", admin, { kind: "ollama", baseUrl: `http://127.0.0.1:${(provider.address() as { port: number }).port}/v1` });
  token = ((await (await post("/admin/routes", admin, { sessionId: "s1", model: "ollama/m" })).json()) as any).token;
});
after(async () => {
  provider.closeAllConnections();
  provider.close();
  const gone = new Promise((resolve) => gate.once("exit", resolve));
  killTree(gate);
  await gone;
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
});

describe("live replies", { timeout: 30_000 }, () => {
  it("shows text while the provider is still writing, and counts the real usage", async () => {
    let finishedWriting = false;
    let sawFirst: () => void;
    const first = new Promise<void>((resolve) => (sawFirst = resolve));
    let early = false;
    reply = async (res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(sse(text("Hel")));
      await first; // only continues once the agent has shown the first piece
      const rest = Buffer.from(sse(text("lo ✓")));
      res.write(rest.subarray(0, rest.length - 8)); // split inside the check mark's bytes or the line
      await pause(20);
      res.write(rest.subarray(rest.length - 8));
      finishedWriting = true;
      res.end(sse(done()) + sse({ choices: [], usage: { prompt_tokens: 7, completion_tokens: 3 } }) + sse("[DONE]"));
    };
    const events: any[] = [];
    const result = await agent(events, (event) => {
      if (event.type !== "message.assistant.delta") return;
      early ||= !finishedWriting;
      sawFirst();
    });
    assert.ok(early);
    assert.equal(result.text, "Hello ✓");
    assert.equal(events.filter((e) => e.type === "message.assistant.delta").map((e) => e.payload.text).join(""), "Hello ✓");
    assert.equal(events.find((e) => e.type === "message.assistant.final").payload.content, "Hello ✓");
    assert.deepEqual([result.usage.inputTokens, result.usage.outputTokens, result.usage.estimated], [7, 3, false]);
    assert.deepEqual(bodies.at(-1).stream_options, { include_usage: true });
    assert.equal((await usageRows())[0].output_tokens, 3);
  });

  it("assembles a tool call that arrives in pieces, then runs it", async () => {
    fs.writeFileSync(path.join(home, "note.txt"), "from the file");
    let step = 0;
    reply = (res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      const piece = (call: unknown) => sse({ choices: [{ delta: { tool_calls: [call] } }] });
      if (step++ > 0) return void res.end(sse(text("read it")) + sse(done()) + sse("[DONE]"));
      res.end(
        piece({ index: 0, id: "c1", function: { name: "read", arguments: '{"path":' } }) + piece({ index: 0, function: { arguments: '"note.txt"}' } }) + sse(done("tool_calls")) + sse("[DONE]"),
      );
    };
    assert.equal((await agent([])).text, "read it");
    assert.equal(bodies.at(-1).messages.at(-1).content, "from the file");
  });

  it("keeps what was shown and fails the run when the provider breaks off, and still counts it", async () => {
    const before = (await usageRows()).length;
    reply = (res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(sse(text("half an ans")));
      setTimeout(() => res.destroy(), 30);
    };
    const events: any[] = [];
    const asked = bodies.length;
    await assert.rejects(agent(events));
    assert.equal(bodies.length, asked + 1, "a reply that already started must not be paid for twice");
    const final = events.find((e) => e.type === "message.assistant.final");
    assert.equal(final.payload.content, "half an ans");
    assert.equal(final.payload.partial, true);
    assert.equal((await usageRows()).length, before + 1);
  });

  it("copes with a provider that rejects the usage option, or ignores streaming", async () => {
    reply = (res, body) => {
      if (body.stream_options) return void res.writeHead(400).end("Unknown field: stream_options");
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ choices: [{ message: { content: "plain" }, finish_reason: "stop" }] }));
    };
    const result = await agent([]);
    assert.equal(result.text, "plain");
    assert.equal(result.usage.estimated, true);
  });

  it("keeps calls apart when the provider reuses or omits the index", () => {
    for (const index of [0, undefined]) {
      const reply = new CompletionAssembler();
      for (const id of ["a", "b"]) reply.add({ choices: [{ delta: { tool_calls: [{ index, id, function: { name: "ls", arguments: `{"path":"${id}"}` } }] } }] });
      const calls = (reply.result().choices as any)[0].message.tool_calls;
      assert.deepEqual(calls.map((c: any) => [c.id, c.function.arguments]), [["a", '{"path":"a"}'], ["b", '{"path":"b"}']]);
    }
  });

  it("does not retry a 400 that has nothing to do with the usage option", async () => {
    let count = 0;
    reply = (res) => (count++, void res.writeHead(400).end("bad request"));
    await assert.rejects(chat("ollama", { kind: "ollama", baseUrl: `http://127.0.0.1:${(provider.address() as { port: number }).port}/v1` }, { model: "m", messages: [] }, new AbortController().signal, "s", { onText() {}, onActivity() {} }), /400/);
    assert.equal(count, 1);
  });

  it("does not follow a redirect with your message", async () => {
    let moved = 0;
    const other = createServer((_req, res) => (moved++, void res.end("{}")));
    await new Promise<void>((resolve) => other.listen(0, "127.0.0.1", resolve));
    try {
      reply = (res) => void res.writeHead(307, { location: `http://127.0.0.1:${(other.address() as { port: number }).port}/` }).end();
      await assert.rejects(chat("ollama", { kind: "ollama", baseUrl: `http://127.0.0.1:${(provider.address() as { port: number }).port}/v1` }, { model: "m", messages: [] }, new AbortController().signal, "s", { onText() {}, onActivity() {} }), /307/);
      assert.equal(moved, 0);
    } finally {
      other.close();
    }
  });
});

// Saves a key first, and Windows can take a while to encrypt it.
describe("a provider that goes silent", { timeout: 90_000 }, () => {
  it("is given up on, with the reason a model switch needs, and a model on this computer is not", async () => {
    const own = `http://127.0.0.1:${(provider.address() as { port: number }).port}/v1`;
    const added = (await (await post("/admin/providers", admin, { kind: "nvidia", baseUrl: own, apiKey: "made-up-key-for-a-test" })).json()) as any;
    const id = added.id ?? added.provider?.id;
    assert.ok(id, JSON.stringify(added));
    const headers = { authorization: `Bearer ${admin}`, "content-type": "application/json" };
    assert.equal((await fetch(`${base}/admin/providers/${encodeURIComponent(id)}`, { method: "PUT", headers, body: JSON.stringify({ plan: true }) })).status, 200);
    const route = ((await (await post("/admin/routes", admin, { sessionId: "s2", model: "nvidia/m" })).json()) as any).token;
    reply = (res) => void res.writeHead(200, { "content-type": "text/event-stream" }).flushHeaders();
    const ask = (auth: string, model: string) => post("/v1/chat/completions", auth, { model, stream: true, messages: [{ role: "user", content: "hi" }] });
    const started = Date.now();
    const refused = await ask(route, "nvidia/m");
    const body = (await refused.json()) as any;
    assert.equal(refused.status, 502, JSON.stringify(body));
    assert.match(body.error.message, /sent nothing for/);
    assert.equal(body.error.details.why, "down");
    assert.ok(Date.now() - started < 8_000);
    // Thinks longer than that, and still answers.
    reply = async (res) => {
      res.writeHead(200, { "content-type": "text/event-stream" }).flushHeaders();
      await pause(2_500);
      res.end(sse(text("Here")) + sse(done()) + sse("[DONE]"));
    };
    assert.match(await (await ask(token, "ollama/m")).text(), /Here/);
  });
});

describe("context size", () => {
  it("reads the size from the fields providers use", () => {
    assert.deepEqual(contextTokens({ context_length: 1_000_000, top_provider: { context_length: 163_840 } }), { contextTokens: 163_840 });
    assert.deepEqual(contextTokens({ limit: { context: 200_000, output: 8_000 } }), { contextTokens: 200_000 });
    assert.deepEqual(contextTokens({ context_length: null, max_model_len: "x" }), {});
  });

  it("stores it, and finds DeepSeek and OpenAI sizes in the OpenRouter list", () => {
    const db = openGateDb(":memory:");
    const row = (model: string, size?: number) => ({ model, priceIn: 1, priceOut: 1, free: false, classification: "unclassified", local: false, ...(size ? { contextTokens: size } : {}) });
    const router = addProvider(db, { kind: "openrouter", baseUrl: "https://openrouter.ai/api/v1" });
    const deepseek = addProvider(db, { kind: "deepseek", baseUrl: "https://api.deepseek.com/v1" });
    upsertModels(db, router.id, [row("openai/gpt-x", 400_000), row("deepseek/deepseek-chat", 163_840)]);
    upsertModels(db, deepseek.id, [row("deepseek-chat"), row("other")]);
    assert.equal(contextTokensFor(db, "openrouter/openai/gpt-x"), 400_000);
    assert.equal(contextTokensFor(db, "deepseek/deepseek-chat"), 163_840);
    assert.equal(contextTokensFor(db, "deepseek/other"), 128_000);
    assert.equal(contextTokensFor(db, "echo/echo"), undefined);
  });
});
