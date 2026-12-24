// Going on with the next model, against a real gate, engine and worker, and scripted providers on this computer. No cost.
import { after, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import fs from "node:fs";
import { createServer } from "node:http";
import type { Server, ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { killTree, spawnNode, waitFor } from "../packages/platform/src/process.ts";

const sse = (value: unknown) => `data: ${typeof value === "string" ? value : JSON.stringify(value)}\n\n`;
const say = (res: ServerResponse, content: string) => {
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.end(sse({ choices: [{ delta: { content } }] }) + sse({ choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 5, completion_tokens: 2 } }) + sse("[DONE]"));
};
const call = (res: ServerResponse, name: string, args: unknown) => {
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.end(sse({ choices: [{ delta: { tool_calls: [{ index: 0, id: "c1", function: { name, arguments: JSON.stringify(args) } }] } }] }) + sse({ choices: [{ delta: {}, finish_reason: "tool_calls" }] }) + sse("[DONE]"));
};
const no = (status: number, body: string, headers: Record<string, string> = {}) => (res: ServerResponse) => void res.writeHead(status, headers).end(body);

let dir = "";
let project = "";
let provider: Server;
let engine: ChildProcess;
let api: (method: string, url: string, body?: unknown) => Promise<{ status: number; data: any }>;
/** What each model does, by name. */
let models: Record<string, (res: ServerResponse, body: any) => void> = {};
let asked: Array<{ model: string; body: any }> = [];

before(async () => {
  dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "ix-switch-")));
  project = path.join(dir, "project");
  fs.mkdirSync(project);
  provider = createServer((req, res) => {
    if (req.url === "/api/tags") return res.end(JSON.stringify({ models: ["a", "b", "c"].map((name) => ({ name })) }));
    if (req.url === "/api/show") return void res.writeHead(404).end("{}");
    if (req.url?.endsWith("/models")) return res.end(JSON.stringify({ data: [{ id: "nv" }] }));
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      const body = JSON.parse(raw);
      asked.push({ model: body.model, body });
      (models[body.model] ?? no(404, "no such model"))(res, body);
    });
  });
  await new Promise<void>((resolve) => provider.listen(0, "127.0.0.1", resolve));
  const at = `http://127.0.0.1:${(provider.address() as { port: number }).port}`;
  const home = path.join(dir, "home");
  engine = spawnNode(fileURLToPath(new URL("../apps/engine/src/main.ts", import.meta.url)), {
    env: { ...process.env, INFAIX_HOME: home, INFAIX_KEYS_DIR: path.join(home, "keys"), INFAIX_GATE_PORT: String(46200 + Math.floor(Math.random() * 1500)) },
    stdio: "ignore",
  });
  const file = path.join(home, "run", "engine.json");
  assert.ok(await waitFor(() => fs.existsSync(file) && JSON.parse(fs.readFileSync(file, "utf8")).pid === engine.pid, 40_000, 100));
  const { port, token } = JSON.parse(fs.readFileSync(file, "utf8"));
  api = async (method, url, body) => {
    const res = await fetch(`http://127.0.0.1:${port}${url}`, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, data: await res.json().catch(() => undefined) };
  };
  await api("POST", "/v1/providers", { kind: "ollama", baseUrl: `${at}/v1` });
  await api("POST", "/v1/providers", { kind: "nvidia", baseUrl: `${at}/nv/v1`, apiKey: "made-up-key-for-this-test-only" });
  await api("POST", "/v1/models/sync", {});
});
after(async () => {
  provider.closeAllConnections();
  provider.close();
  const gone = new Promise((resolve) => engine.once("exit", resolve));
  killTree(engine);
  await gone;
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});
beforeEach(async () => {
  asked = [];
  models = {};
  await api("PUT", "/v1/models/order", { order: ["ollama/a", "ollama/b"] });
  await api("POST", "/v1/models/order/wake", {});
});

/** One message to the end: its events and how it ended. */
async function turn(model: string, text = "hi", mode = "accept-edits") {
  const session = (await api("POST", "/v1/sessions", { projectRoot: project })).data;
  const sent = await api("POST", `/v1/sessions/${session.id}/messages`, { text, model, mode });
  let events: any[] = [];
  if (sent.status < 300) {
    assert.ok(await waitFor(async () => (events = (await api("GET", `/v1/sessions/${session.id}/transcript`)).data.events ?? (await api("GET", `/v1/sessions/${session.id}/transcript`)).data).some((event: any) => event.type === "agent.settled"), 20_000, 100), "it never ended");
  }
  return { sent, session, events, switched: events.filter((event) => event.type === "model.switched").map((event) => event.payload), end: events.find((event) => event.type === "agent.settled")?.payload };
}
const names = () => asked.map((row) => row.model);

describe("carrying on with the next model", () => {
  it("finishes the job on the next model without repeating a step", async () => {
    let turns = 0;
    models.a = (res) => (turns++ === 0 ? call(res, "write", { path: "made.txt", content: "one" }) : no(429, "quota for today is used", { "retry-after": "3600" })(res));
    models.b = (res) => say(res, "All done.");
    const { switched, end, events } = await turn("auto");
    assert.equal(end.text, "All done.");
    assert.deepEqual([switched.length, switched[0].from, switched[0].to, switched[0].why], [1, "ollama/a", "ollama/b", "used_up"]);
    assert.match(switched[0].text, /^a from Ollama reached its limit\. Going on with b from Ollama\.$/);
    assert.equal(events.filter((event) => event.type === "tool.finished").length, 1);
    assert.equal(fs.readFileSync(path.join(project, "made.txt"), "utf8"), "one");
    // The next model got the finished step with the conversation.
    assert.ok(asked.at(-1)!.body.messages.some((message: any) => message.role === "tool"));

    // The first one rests: the next message does not ask it.
    asked = [];
    await turn("auto");
    assert.deepEqual(names(), ["b"]);
    const { order } = (await api("GET", "/v1/models/order")).data;
    assert.deepEqual([order[0].why, order[1].why], ["used_up", undefined]);
  });

  it("goes on for each reason, and not when the request itself is wrong", async () => {
    models.b = (res) => say(res, "ok");
    for (const [status, why] of [[402, "used_up"], [401, "key_refused"], [404, "gone"], [503, "down"]] as const) {
      await api("POST", "/v1/models/order/wake", {});
      models.a = no(status, "no");
      const { switched, end } = await turn("auto");
      assert.deepEqual([switched[0]?.why, end.ok], [why, true]);
    }
    await api("POST", "/v1/models/order/wake", {});
    models.a = no(400, "bad request");
    const wrong = await turn("auto");
    assert.deepEqual([wrong.switched.length, wrong.end.ok], [0, false]);
  });

  it("rests a refused key until a sync, and a timed rest survives a sync", async () => {
    models.b = (res) => say(res, "ok");
    // A key the provider refuses has no time to come back; a model sync wakes it.
    models.a = no(401, "bad key");
    const refused = await turn("auto");
    let { order } = (await api("GET", "/v1/models/order")).data;
    assert.deepEqual([refused.end.ok, refused.switched[0]?.why, order[0].why, order[0].until, order[0].time], [true, "key_refused", "key_refused", undefined, undefined]);
    await api("POST", "/v1/models/sync", {});
    ({ order } = (await api("GET", "/v1/models/order")).data);
    assert.equal(order[0].why, undefined);

    // "Used up" rests for an hour; a sync does not touch it, "try again now" does.
    models.a = no(402, "no credit left");
    const usedUp = await turn("auto");
    ({ order } = (await api("GET", "/v1/models/order")).data);
    assert.deepEqual([usedUp.end.ok, usedUp.switched[0]?.why, order[0].why, typeof order[0].until, typeof order[0].time], [true, "used_up", "used_up", "string", "string"]);
    await api("POST", "/v1/models/sync", {});
    ({ order } = (await api("GET", "/v1/models/order")).data);
    assert.equal(order[0].why, "used_up");
    await api("POST", "/v1/models/order/wake", {});
    ({ order } = (await api("GET", "/v1/models/order")).data);
    assert.equal(order[0].why, undefined);
  });

  it("stops when part of the reply was already shown, and names and rests the model that broke off", async () => {
    models.a = (res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(sse({ choices: [{ delta: { content: "Half an ans" } }] }));
      setTimeout(() => res.destroy(), 100);
    };
    models.b = (res) => say(res, "ok");
    const { switched, end } = await turn("auto");
    assert.deepEqual([switched.length, end.ok, names().includes("b")], [0, false, false]);
    assert.deepEqual([end.model, end.why], ["ollama/a", "down"]);
    assert.match(end.error, /^The answer broke off in the middle\./);
    const { order } = (await api("GET", "/v1/models/order")).data;
    assert.deepEqual([order[0].why, order[1].why], ["down", undefined]);
  });

  it("goes on with the next model when the stream drops before any text", async () => {
    models.a = (res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(": thinking\n\n");
      setTimeout(() => res.destroy(), 50);
    };
    models.b = (res) => say(res, "All done.");
    const { switched, end } = await turn("auto");
    assert.deepEqual([end.ok, end.text, switched.length, switched[0]?.from, switched[0]?.to, switched[0]?.why], [true, "All done.", 1, "ollama/a", "ollama/b", "down"]);
    const { order } = (await api("GET", "/v1/models/order")).data;
    assert.deepEqual([order[0].why, order[1].why], ["down", undefined]);
  });

  it("goes on when a provider that does not stream gets cut off in the body", async () => {
    models.a = (res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.write('{"choices":[{"message":{"content":"half');
      setTimeout(() => res.destroy(), 50);
    };
    models.b = (res) => say(res, "All done.");
    const { switched, end } = await turn("auto");
    assert.deepEqual([end.ok, end.text, switched[0]?.why], [true, "All done.", "down"]);
    const { order } = (await api("GET", "/v1/models/order")).data;
    assert.deepEqual([order[0].why, order[1].why], ["down", undefined]);
  });

  it("reads the reason from a provider's string error code or type, and calls an unknown error down", async () => {
    // A 200 reply with an error object instead of choices: the code is words, not a number.
    models.a = (res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { code: "insufficient_quota", message: "You exceeded your current quota" } }));
    };
    models.b = (res) => say(res, "All done.");
    const quota = await turn("auto");
    assert.deepEqual([quota.end.ok, quota.end.text, quota.switched.length, quota.switched[0]?.from, quota.switched[0]?.to, quota.switched[0]?.why], [true, "All done.", 1, "ollama/a", "ollama/b", "used_up"]);

    // An error chunk whose type is words, before any text.
    await api("POST", "/v1/models/order/wake", {});
    models.a = (res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(sse({ error: { type: "rate_limit_exceeded", message: "Rate limit reached for requests" } }));
    };
    const busy = await turn("auto");
    assert.deepEqual([busy.end.ok, busy.switched.length, busy.switched[0]?.why], [true, 1, "busy"]);

    // An error chunk with no code or type at all after part of the reply was shown.
    await api("POST", "/v1/models/order/wake", {});
    models.a = (res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(sse({ choices: [{ delta: { content: "Half an ans" } }] }));
      res.end(sse({ error: { message: "upstream exploded" } }));
    };
    const unknown = await turn("auto");
    assert.deepEqual([unknown.switched.length, unknown.end.ok, unknown.end.model, unknown.end.why], [0, false, "ollama/a", "down"]);
    assert.match(unknown.end.error, /^The answer broke off in the middle\./);
  });

  it("a model picked by hand never changes, and says who failed", async () => {
    models.a = no(402, "no credit left");
    models.b = (res) => say(res, "ok");
    const { switched, end } = await turn("ollama/a");
    assert.deepEqual([switched.length, end.ok, end.why, end.model], [0, false, "used_up", "ollama/a"]);
    assert.match(end.error, /^a from Ollama reached its limit/);
  });

  it("says what each model said when none is left, then asks none until told to", async () => {
    models.a = no(402, "no credit");
    models.b = no(503, "maintenance");
    const { end } = await turn("auto");
    assert.match(end.error, /No model in your order could answer\.\n- a from Ollama reached its limit.*\n- b from Ollama cannot be reached/);
    asked = [];
    const refused = await turn("auto");
    assert.equal(refused.sent.status, 503);
    assert.match(refused.sent.data.error.message, /No model in your order can be asked right now/);
    assert.deepEqual(asked, []);
    const left = (await api("GET", `/v1/sessions/${refused.session.id}/transcript`)).data.events;
    assert.ok(!left.some((event: any) => event.type === "message.user"), "a message nobody took must not stay in the chat");
    await api("PUT", "/v1/models/order", { order: [] });
    assert.match((await turn("auto")).sent.data.error.message, /Set up your order first/);
  });

  it("a plan costs nothing and keeps counting, and without it the model is passed over", async () => {
    models.nv = (res) => say(res, "from nvidia");
    models.b = (res) => say(res, "from b");
    await api("PUT", "/v1/models/order", { order: ["nvidia/nv", "ollama/b"] });
    const without = await turn("auto");
    assert.deepEqual([without.end.text, without.switched[0].why], ["from b", "not_allowed"]);
    const { data: providers } = await api("GET", "/v1/providers");
    const nvidia = providers.find((row: any) => row.kind === "nvidia");
    assert.deepEqual([nvidia.plan, nvidia.planAllowed], [false, true]);
    assert.equal((await api("PUT", `/v1/providers/${nvidia.id}`, { plan: true })).status, 200);
    const covered = await turn("auto");
    assert.equal(covered.end.text, "from nvidia");
    const usage = covered.events.find((event) => event.type === "usage.recorded").payload;
    assert.deepEqual([usage.costUsd, usage.inputTokens], [0, 5]);
    assert.equal((await api("PUT", `/v1/providers/${providers.find((row: any) => row.kind === "ollama").id}`, { plan: true })).status, 400);
  });

  it("tries a model with a tool before it joins the order", async () => {
    models.a = (res) => call(res, "ready", {});
    models.b = (res) => say(res, "I am ready!");
    models.c = no(401, "bad key sk-abcdefghijklmnopqrstuvwxyz123456");
    const attempt = async (model: string) => (await api("POST", "/v1/models/order/try", { model })).data;
    assert.equal((await attempt("ollama/a")).ok, true);
    assert.match((await attempt("ollama/b")).detail, /did not use the tool/);
    const refused = await attempt("ollama/c");
    assert.ok(!refused.ok && !refused.detail.includes("sk-abc"));
  });
});
