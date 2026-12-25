// Writing to an agent that is working, edits that forgive spaces, and broken files found at once.
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createServer } from "node:http";
import type { Server } from "node:http";
import { runAgent } from "../packages/runtime/src/index.ts";
import type { ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { killTree, spawnNode, waitFor } from "../packages/platform/src/process.ts";
import { completeCommand } from "../apps/cli/src/ui.ts";
import { ADDED } from "#contracts";
import { replaceExact } from "../packages/runtime/src/edit-text.ts";
import { brokenBy } from "../packages/runtime/src/syntax-check.ts";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "ix-steer-"));
let gate: Server;
let url = "";
let bodies: any[] = [];
let answers: Array<(body: any) => unknown> = [];
before(async () => {
  gate = createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d)).on("end", () => {
      const body = JSON.parse(raw);
      bodies.push(body);
      const message = answers.shift()!(body);
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ choices: [{ message, finish_reason: "stop" }], usage: { prompt_tokens: 5, completion_tokens: 5 } }));
    });
  });
  await new Promise<void>((resolve) => gate.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${(gate.address() as { port: number }).port}`;
});
after(() => {
  gate.close();
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

const call = (name: string, args: unknown) => ({ content: null, tool_calls: [{ id: "c", type: "function", function: { name, arguments: JSON.stringify(args) } }] });
function agent(heard: () => any[], events: any[] = []) {
  bodies = [];
  return runAgent({
    projectRoot: home, sessionId: "s", agentId: "a", routeToken: "t", gateUrl: url, model: "echo/m", mode: "accept-edits", policy: {}, maxTurns: 6,
    systemPrompt: "s", history: [], text: "go", signal: new AbortController().signal, heard, emit: (event) => void events.push(event),
  } as Parameters<typeof runAgent>[0]);
}

describe("words during a run", () => {
  it("are read before the next step, after the results of the last one", async () => {
    const waiting: any[] = [];
    const events: any[] = [];
    answers = [() => (waiting.push({ id: "1", text: "use tabs", context: "from a hook" }), call("ls", { path: "." })), () => ({ content: "Tabs then." })];
    const result = await agent(() => waiting.splice(0), events);
    assert.equal(result.text, "Tabs then.");
    assert.deepEqual(bodies[1].messages.map((m: any) => m.role), ["system", "user", "assistant", "tool", "user"]);
    assert.equal(bodies[1].messages.at(-1).content, `use tabs\n\n${ADDED}\nfrom a hook`);
    const kinds = events.map((event) => event.type);
    assert.ok(kinds.indexOf("message.user") > kinds.indexOf("tool.finished"));
    assert.deepEqual(events.find((event) => event.type === "message.user").payload, { text: "use tabs", during: "1" });
  });

  it("written during the last answer keep the run going", async () => {
    const waiting: any[] = [];
    answers = [() => (waiting.push({ id: "1", text: "and the docs" }), { content: "Done." }), () => ({ content: "Docs done." })];
    assert.equal((await agent(() => waiting.splice(0))).text, "Docs done.");
    assert.deepEqual(bodies[1].messages.slice(-2), [{ role: "assistant", content: "Done." }, { role: "user", content: "and the docs" }]);
  });
});

describe("edits", () => {
  const edit = (text: string, from: string, to: string) => replaceExact(text, from, to, false) as { text?: string; error?: string };
  it("forgive spaces at line ends, look-alike quotes and a shared indentation", () => {
    assert.equal(edit("a {\n  one();  \n  two();\n}\n", "  one();\n  two();", "  three();").text, "a {\n  three();\n}\n");
    assert.equal(edit("say('hello there')\nx\n", "say(\u2018hello there\u2019)", "say('bye')").text, "say('bye')\nx\n");
    assert.equal(edit("class A:\n    def go(self):\n        return 1\n", "def go(self):\n    return 1", "def go(self):\n    x = 2\n    return x").text, "class A:\n    def go(self):\n        x = 2\n        return x\n");
    assert.equal(edit("a\r\n  first line \r\nb\r\n", "  first line", "  second\n  third").text, "a\r\n  second\r\n  third \r\nb\r\n");
    assert.equal(edit("top\r\nalpha one here \nbeta two here\nend\r\n", "alpha one here\nbeta two here", "alpha one there\nbeta two there").text, "top\r\nalpha one there\nbeta two there\nend\r\n", "mixed line breaks stay as they are");
    assert.equal(edit("xxxxxxxxxx\nabcdefghij \n", "abcdefghij\n\n", "NEW").text, undefined, "the end of the file is not an empty line");
    assert.equal(edit("keep\nremove me please \nkeep\n", "remove me please\nkeep", "").text, "keep\n");
  });
  it("still refuse when two places fit, or when the words differ", () => {
    assert.match(edit("  call(one); \n    call(one); \n", "call(one);\n", "x").error!, /not found/);
    assert.match(edit("if (a) {\n  b();\n}\n", "if (a) {\n    b();\n}", "x").error!, /not found/, "a different shape is a different text");
    assert.match(edit("value = 1\n", "value = 2", "x").error!, /not found/);
    assert.match(edit("ab \nab \n", "ab\n", "x").error!, /not found/);
  });
});

describe("a change that breaks a file", () => {
  it("is reported, but never for a file that was broken before", () => {
    assert.match(brokenBy("a.ts", "const a: number = 1;", "const a: number = ;")!, /syntax error/);
    assert.equal(brokenBy("a.ts", "const a = ;", "const b = ;"), undefined);
    assert.equal(brokenBy("a.mjs", undefined, "import x from 'y'; export enum;")?.includes("syntax error"), true);
    assert.equal(brokenBy("a.ts", undefined, "export enum A { b } import type { C } from './c'; export const f = async () => { await 1; };"), undefined);
    assert.match(brokenBy("package.json", "{}", '{"a":}')!, /syntax error/);
    assert.equal(brokenBy("tsconfig.json", undefined, "// notes\n{}"), undefined);
    assert.equal(brokenBy("a.py", "x", "("), undefined);
  });
  it("reaches the agent with the result of its edit", async () => {
    answers = [() => call("write", { path: "b.js", content: "let a = (;" }), () => ({ content: "ok" })];
    await agent(() => []);
    assert.match(bodies[1].messages.at(-1).content, /syntax error/);
  });
});

describe("in a real engine", { timeout: 60_000 }, () => {
  let engine: ChildProcess | undefined;
  let base = "";
  let token = "";
  let chat = "";
  const own = fs.mkdtempSync(path.join(os.tmpdir(), "ix-steer-home-"));
  const api = async (method: string, route: string, body?: unknown) => {
    const response = await fetch(`${base}${route}`, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, body: (await response.json()) as any };
  };
  const events = async () => (await api("GET", `/v1/sessions/${chat}/transcript`)).body.events as any[];
  /** Starts a turn that waits for permission, so it is certainly going on. */
  const ask = async () => {
    assert.equal((await api("POST", `/v1/sessions/${chat}/messages`, { text: 'tool bash {"command":"echo one"}', mode: "default", model: "echo/echo" })).status, 202);
    let id = "";
    assert.ok(await waitFor(async () => Boolean((id = (await api("GET", "/v1/approvals")).body.find((row: any) => (row.status ?? "pending") === "pending")?.id ?? "")), 15_000, 50));
    return id;
  };
  const settled = async () => (await events()).filter((event) => event.type === "agent.settled").length;
  before(async () => {
    engine = spawnNode(fileURLToPath(new URL("../apps/engine/src/main.ts", import.meta.url)), {
      env: { ...process.env, INFAIX_HOME: own, INFAIX_GATE_PORT: String(43000 + Math.floor(Math.random() * 2000)) },
      stdio: "ignore",
    });
    const discovery = path.join(own, "run", "engine.json");
    assert.ok(await waitFor(() => fs.existsSync(discovery), 30_000, 100));
    const info = JSON.parse(fs.readFileSync(discovery, "utf8"));
    [base, token] = [`http://127.0.0.1:${info.port}`, info.token];
    chat = (await api("POST", "/v1/sessions", { projectRoot: home })).body.id;
  });
  after(async () => {
    const gone = new Promise((resolve) => engine!.once("exit", resolve));
    killTree(engine);
    await gone;
    fs.rmSync(own, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  it("a message during a turn is stored where it was read, and refused when nothing runs", async () => {
    const early = await api("POST", `/v1/sessions/${chat}/steer`, { text: "too early" });
    assert.equal(early.status, 409, JSON.stringify(early.body));
    const id = await ask();
    assert.equal((await api("POST", `/v1/sessions/${chat}/steer`, { text: "  " })).status, 400);
    assert.equal((await api("POST", `/v1/sessions/${chat}/steer`, { text: 'tool ls {"path":"."}' })).status, 202);
    await api("POST", `/v1/approvals/${id}/decide`, { approved: true });
    assert.ok(await waitFor(async () => (await settled()) === 1, 20_000, 50));
    const seen = (await events()).map((event) => (event.type === "message.user" ? `user:${Boolean(event.payload.during)}` : event.type === "tool.finished" ? event.payload.name : "")).filter(Boolean);
    assert.deepEqual(seen, ["user:false", "bash", "user:true", "ls"]);
  });

  it("a stopped turn gives unread words back instead of starting another", async () => {
    await ask();
    assert.equal((await api("POST", `/v1/sessions/${chat}/steer`, { text: "never read" })).status, 202);
    await api("POST", `/v1/sessions/${chat}/abort`);
    assert.ok(await waitFor(async () => (await settled()) === 2, 20_000, 50));
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal((await events()).filter((event) => event.type === "message.user").length, 3, "no turn starts with it");
  });

  it("a waiting message can be taken back until it is read", async () => {
    const already = await settled();
    const id = await ask();
    for (const text of ["keep this", "take this back"]) assert.equal((await api("POST", `/v1/sessions/${chat}/steer`, { text })).status, 202);
    assert.equal((await api("DELETE", `/v1/sessions/${chat}/steer/unknown`)).status, 409);
    const listed = (await api("GET", `/v1/sessions/${chat}/steer`)).body.waiting as Array<{ id: string; text: string }>;
    assert.deepEqual(listed.map((words) => words.text), ["keep this", "take this back"]);
    assert.deepEqual(await api("DELETE", `/v1/sessions/${chat}/steer/${listed[1].id}`), { status: 200, body: { text: "take this back" } });
    await api("POST", `/v1/approvals/${id}/decide`, { approved: true });
    assert.ok(await waitFor(async () => (await settled()) > already, 20_000, 50));
    assert.deepEqual((await events()).filter((event) => event.type === "message.user" && event.payload.during).map((event) => event.payload.text).slice(-1), ["keep this"]);
    assert.equal((await api("DELETE", `/v1/sessions/${chat}/steer/${listed[0].id}`)).status, 409, "read already");
  });

  it("builds only in a trusted folder, and says how it ended", async () => {
    fs.writeFileSync(path.join(home, "a.ts"), "let x;");
    const say = "console.log('a.ts(1,5): error TS1: bad');console.log('gone.ts(1,5): error TS1: bad');process.exit(2)";
    fs.writeFileSync(path.join(home, "package.json"), JSON.stringify({ scripts: { build: `node -e "${say}"` } }));
    const build = () => api("POST", "/v1/build", { root: home, command: "npm run build" });
    assert.equal((await build()).status, 400);
    const project = (await api("GET", `/v1/sessions/${chat}`)).body.projectId;
    assert.equal((await api("PUT", `/v1/projects/${project}/trust`, { trusted: true })).status, 200);
    assert.equal((await build()).body.build.running, true);
    let last: any;
    assert.ok(await waitFor(async () => !(last = (await api("GET", `/v1/build?root=${encodeURIComponent(home)}`)).body.build).running, 20_000, 100));
    assert.equal(last.exit, 2);
    assert.deepEqual(last.problems.map((problem: any) => problem.file), ["a.ts"], "only files that exist");
  });
});

describe("Tab in the older CLI", () => {
  it("offers commands and values", () => {
    assert.deepEqual(completeCommand("/mod", ["/ecc:plan"], []), ["/model", "/mode"]);
    assert.deepEqual(completeCommand("/ecc", ["/ecc:plan"], []), ["/ecc:plan"]);
    assert.deepEqual(completeCommand("/model big", [], ["p/Big", "q/small"]), ["/model p/Big"]);
    assert.deepEqual(completeCommand("hello /m", [], []), []);
  });
});
