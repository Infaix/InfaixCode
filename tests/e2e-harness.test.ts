// End-to-end: real engine + gate + worker processes on an isolated INFAIX_HOME, driven by the free echo model.
// Covers HF-01 (INFAIX.md), HF-03 tools via the host, HF-04 manual compact, HF-05 checkpoint/rewind,
// HF-06 fork + last session, HF-07 hooks (PreToolUse block) and repo trust.
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import type { ChildProcess } from "node:child_process";
import { killTree, spawnNode, waitFor } from "../packages/platform/src/process.ts";
import { freePort } from "./helpers.ts";

const ENGINE = fileURLToPath(new URL("../apps/engine/src/main.ts", import.meta.url));

let home = "";
let repo = "";
let engine: ChildProcess | undefined;
let base = "";
let token = "";

async function api<T = any>(method: string, route: string, body?: unknown): Promise<{ status: number; body: T }> {
  const response = await fetch(`${base}${route}`, {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  return { status: response.status, body: (text ? JSON.parse(text) : undefined) as T };
}

async function settle(sessionId: string, afterCount: number): Promise<any[]> {
  let events: any[] = [];
  const ok = await waitFor(async () => {
    events = (await api("GET", `/v1/sessions/${sessionId}/transcript`)).body.events;
    return events.filter((e: any) => e.type === "agent.settled").length > afterCount;
  }, 30_000, 150);
  assert.ok(ok, `run did not settle: ${JSON.stringify(events.map((e: any) => e.type))}`);
  return events;
}

async function settledCount(sessionId: string): Promise<number> {
  return (await api("GET", `/v1/sessions/${sessionId}/transcript`)).body.events.filter((e: any) => e.type === "agent.settled").length;
}

async function send(sessionId: string, text: string, mode = "accept-edits"): Promise<any[]> {
  const before = (await api("GET", `/v1/sessions/${sessionId}/transcript`)).body.events.filter((e: any) => e.type === "agent.settled").length;
  const res = await api("POST", `/v1/sessions/${sessionId}/messages`, { text, mode, model: "echo/echo" });
  assert.equal(res.status, 202, JSON.stringify(res.body));
  return settle(sessionId, before);
}

describe("e2e harness", { timeout: 120_000 }, () => {
  before(async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "ix-e2e-home-"));
    repo = fs.mkdtempSync(path.join(os.tmpdir(), "ix-e2e-repo-"));
    fs.writeFileSync(path.join(repo, "INFAIX.md"), "Project rule: be terse.\n");
    fs.writeFileSync(path.join(repo, "a.txt"), "original\n");
    engine = spawnNode(ENGINE, {
      env: { ...process.env, INFAIX_HOME: home, INFAIX_GATE_PORT: await freePort() },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const discovery = path.join(home, "run", "engine.json");
    const up = await waitFor(() => fs.existsSync(discovery), 30_000, 100);
    assert.ok(up, "engine did not write discovery");
    const info = JSON.parse(fs.readFileSync(discovery, "utf8"));
    base = `http://127.0.0.1:${info.port}`;
    token = info.token;
  });

  after(() => {
    killTree(engine);
    for (const dir of [home, repo]) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // engine may still hold the db briefly on Windows
      }
    }
  });

  let sessionId = "";
  let projectId = "";

  it("runs an edit through the tool host and records a checkpoint", async () => {
    const session = (await api("POST", "/v1/sessions", { projectRoot: repo })).body;
    sessionId = session.id;
    projectId = session.projectId;
    const events = await send(sessionId, `tool edit ${JSON.stringify({ path: "a.txt", oldString: "original", newString: "changed" })}`);
    assert.equal(fs.readFileSync(path.join(repo, "a.txt"), "utf8"), "changed\n");
    assert.ok(events.some((e) => e.type === "checkpoint.file"), "checkpoint.file event missing");
    const cps = (await api("GET", `/v1/sessions/${sessionId}/checkpoints`)).body;
    assert.equal(cps.length, 1);
    assert.equal(cps[0].files, 1);
    const changes = (await api("GET", `/v1/sessions/${sessionId}/changes`)).body;
    assert.equal(changes.files.length, 1);
    assert.equal(changes.files[0].path, "a.txt");
    assert.equal(changes.files[0].before, "original\n");
    assert.equal(changes.files[0].after, "changed\n");
    const usage = (await api("GET", "/v1/usage/summary")).body;
    assert.ok(usage.today.requests >= 1);
    assert.ok(usage.today.tokens >= 1);
    assert.equal(typeof usage.today.costUsd, "number");
  });

  it("multi_edit and todo_write work end to end", async () => {
    await send(sessionId, `tool multi_edit ${JSON.stringify({ path: "a.txt", edits: [{ old_string: "changed", new_string: "edited" }] })}`);
    assert.equal(fs.readFileSync(path.join(repo, "a.txt"), "utf8"), "edited\n");
    await send(sessionId, `tool todo_write ${JSON.stringify({ todos: [{ content: "ship it", status: "in_progress" }] })}`);
    const todos = (await api("GET", `/v1/sessions/${sessionId}/todos`)).body;
    assert.equal(todos[0].content, "ship it");
  });

  it("rewinds code and conversation to before the first turn", async () => {
    const cps = (await api("GET", `/v1/sessions/${sessionId}/checkpoints`)).body;
    const first = cps.at(-1).createdAt <= cps[0].createdAt ? cps.at(-1) : cps[0];
    const res = await api("POST", `/v1/sessions/${sessionId}/rewind`, { checkpointId: first.id, scope: "both" });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(fs.readFileSync(path.join(repo, "a.txt"), "utf8"), "original\n");
    const events = (await api("GET", `/v1/sessions/${sessionId}/transcript`)).body.events;
    assert.ok(!events.some((e: any) => e.type === "message.user"), "conversation not rewound");
  });

  it("forks a session and continues the last one", async () => {
    await send(sessionId, "hello there");
    const events = (await api("GET", `/v1/sessions/${sessionId}/transcript`)).body.events;
    const userEvent = events.find((e: any) => e.type === "message.user");
    const fork = await api("POST", `/v1/sessions/${sessionId}/fork`, { fromEventId: userEvent.id });
    assert.equal(fork.status, 201, JSON.stringify(fork.body));
    const forked = (await api("GET", `/v1/sessions/${fork.body.id}/transcript`)).body.events;
    assert.deepEqual(
      forked.filter((e: any) => e.type === "message.user").map((e: any) => e.payload.text),
      ["hello there"],
    );
    assert.ok(forked.some((e: any) => e.type === "session.forked"));
    const last = (await api("GET", `/v1/projects/${projectId}/sessions?last=1`)).body;
    assert.ok(last && typeof last.id === "string");
  });

  it("a message sent at the same moment as a compaction is refused and not stored", async () => {
    const sessionId = (await api("POST", "/v1/sessions", { projectRoot: repo })).body.id;
    const [compact, message] = await Promise.all([api("POST", `/v1/sessions/${sessionId}/compact`, {}), api("POST", `/v1/sessions/${sessionId}/messages`, { text: "hi", model: "echo/echo" })]);
    assert.deepEqual([compact.status < 300, message.status < 300].filter(Boolean).length, 1, "exactly one of them starts");
    const { events } = (await api("GET", `/v1/sessions/${sessionId}/transcript`)).body;
    assert.equal(events.filter((event: any) => event.type === "message.user").length, message.status < 300 ? 1 : 0);
  });

  it("manual compact records a durable summary that replaces history", async () => {
    const before = (await api("GET", `/v1/sessions/${sessionId}/transcript`)).body.events.filter((e: any) => e.type === "agent.settled").length;
    await send(sessionId, "second message");
    await send(sessionId, "third message");
    const res = await api("POST", `/v1/sessions/${sessionId}/compact`, { focus: "keep names" });
    assert.equal(res.status, 202, JSON.stringify(res.body));
    const events = await settle(sessionId, before + 2);
    assert.ok(events.some((e) => e.type === "context.compacted"), JSON.stringify(events.map((e) => e.type)));
  });

  it("repo hooks are ignored until the repo is trusted, then PreToolUse can block a tool", async () => {
    fs.mkdirSync(path.join(repo, ".infaix"), { recursive: true });
    const hook = path.join(repo, "block.mjs");
    fs.writeFileSync(hook, "process.stderr.write('no reads today'); process.exit(2);");
    fs.writeFileSync(
      path.join(repo, ".infaix", "settings.json"),
      JSON.stringify({ hooks: { PreToolUse: [{ matcher: "read", command: `node "${hook}"` }] } }),
    );
    let events = await send(sessionId, "read a.txt");
    let finished = events.filter((e) => e.type === "tool.finished").at(-1);
    assert.equal(finished.payload.ok, true, "untrusted repo hook must not run");

    assert.equal((await api("PUT", `/v1/projects/${projectId}/trust`, { trusted: true })).status, 200);
    events = await send(sessionId, "read a.txt");
    finished = events.filter((e) => e.type === "tool.finished").at(-1);
    assert.equal(finished.payload.ok, false);
    assert.match(finished.payload.output, /no reads today/);
    assert.ok(events.some((e) => e.type === "hook.ran"));
  });

  it("task tool runs a user subagent in its own child session", async () => {
    fs.mkdirSync(path.join(home, "agents"), { recursive: true });
    fs.writeFileSync(
      path.join(home, "agents", "scout.md"),
      "---\nname: scout\ndescription: Looks things up\nmodel: echo/echo\n---\nYou are a read-only scout.\n",
    );
    const events = await send(sessionId, `tool task ${JSON.stringify({ subagent: "scout", prompt: "read a.txt" })}`);
    const finished = events.filter((e) => e.type === "tool.finished").at(-1);
    assert.equal(finished.payload.name, "task");
    assert.equal(finished.payload.ok, true, finished.payload.output);
    assert.match(finished.payload.output, /\[subagent scout result\]/);
    const sessions = (await api("GET", `/v1/sessions?projectId=${projectId}`)).body;
    const child = sessions.find((s: any) => s.title === "subagent: scout");
    assert.ok(child);
    // The chat that started it can show that it works, and how it ended.
    const told = events.filter((e) => e.type === "subagent.updated").map((e) => e.payload);
    assert.deepEqual(told, ["working", "done"].map((status) => ({ id: child.id, name: "scout", task: "read a.txt", status })));
    const gateDb = new DatabaseSync(path.join(home, "gate.db"), { readOnly: true });
    const link = gateDb.prepare("SELECT root_id FROM session_roots WHERE session_id = ?").get(child.id) as { root_id: string } | undefined;
    gateDb.close();
    assert.equal(link?.root_id, sessionId, "the gate must know whose cap the subagent spends");
    // The parent's trusted PreToolUse hook (blocks read) also guards the subagent.
    const childEvents = (await api("GET", `/v1/sessions/${child.id}/transcript`)).body.events;
    const childRead = childEvents.find((e: any) => e.type === "tool.finished" && e.payload.name === "read");
    assert.ok(childRead, JSON.stringify(childEvents.map((e: any) => e.type)));
    assert.equal(childRead.payload.ok, false);
    assert.match(childRead.payload.output, /no reads today/);
  });

  it("shares favourite and recent models between everything that is open", async () => {
    const mine = async (body?: unknown) => (await api(body ? "POST" : "GET", "/v1/models/mine", body)).body;
    assert.equal((await mine()).favourites, null, "nobody chose any yet");
    assert.deepEqual((await mine({ adopt: ["a/one", "a/one", "nonsense", 3], recent: ["b/old"] })).favourites, ["a/one"]);
    for (const body of [null, 5, [], {}]) assert.equal((await api("POST", "/v1/models/mine", body)).status, 400, "nonsense is refused, not a crash");
    assert.deepEqual((await mine({ adopt: ["x/other", "a/one"] })).favourites, ["a/one", "x/other"], "nothing that was marked is lost");
    await mine({ remove: "x/other" });
    await mine({ add: "b/two" });
    await mine({ add: "b/two" });
    assert.deepEqual((await mine({ first: "b/two" })).favourites, ["b/two", "a/one"]);
    assert.deepEqual((await mine({ remove: "a/one" })).favourites, ["b/two"]);
    assert.equal((await api("POST", "/v1/models/mine", { add: "no route" })).status, 400);
    const now = await mine();
    assert.equal(now.recent[0], "echo/echo", "a model that got a message counts as used");
    assert.ok(now.recent.includes("b/old"));
  });

  it("stopping a run stops its subagent too, and the session can be used again", async () => {
    const own = (await api("POST", "/v1/sessions", { projectRoot: repo })).body;
    fs.writeFileSync(path.join(home, "agents", "runner.md"), "---\nname: runner\ndescription: Runs commands\ntools: [read, bash]\nmodel: echo/echo\n---\nYou run commands.\n");
    // The subagent's shell command waits for an approval nobody gives.
    const prompt = `tool bash ${JSON.stringify({ command: "echo hi" })}`;
    const sent = await api("POST", `/v1/sessions/${own.id}/messages`, { text: `tool task ${JSON.stringify({ subagent: "runner", prompt })}`, model: "echo/echo" });
    assert.equal(sent.status, 202);
    // It shows in the session the user is looking at, not only in the subagent's own.
    const inOwn = async (type: string) => (await api("GET", `/v1/sessions/${own.id}/transcript`)).body.events.find((e: any) => e.type === type);
    let asked: any;
    assert.ok(await waitFor(async () => Boolean((asked = await inOwn("approval.requested"))), 20_000, 100), "subagent never asked for approval");
    const child = { id: asked.payload.sessionId };
    assert.notEqual(child.id, own.id);
    assert.match(asked.payload.request.reason, /^asked by a subagent: /);
    await api("POST", `/v1/sessions/${own.id}/abort`);
    for (const id of [own.id, child.id]) {
      const settled = (await settle(id, 0)).filter((e: any) => e.type === "agent.settled");
      assert.equal(settled.length, 1);
      assert.equal(settled[0].payload.aborted, true);
    }
    assert.ok(await waitFor(async () => (await api("GET", `/v1/sessions/${own.id}/transcript`)).body.events.findLast((e: any) => e.type === "subagent.updated")?.payload.status === "stopped", 5_000, 100));
    // Nobody can answer it any more: it leaves the screen, and a late yes is refused.
    assert.equal((await inOwn("approval.decided"))?.payload.expired, true);
    assert.equal((await api("POST", `/v1/approvals/${asked.payload.id}/decide`, { approved: true })).status, 409);
    const again = await send(own.id, "héllo wörld ✓");
    assert.ok(again.some((e: any) => e.type === "message.assistant.final" && e.payload.content.includes("héllo wörld ✓")));
  });

  it("custom command: $ARGUMENTS, @file and a user-level !`cmd` expand into a turn", async () => {
    fs.mkdirSync(path.join(home, "commands"), { recursive: true });
    fs.writeFileSync(
      path.join(home, "commands", "shout.md"),
      "---\ndescription: Shout things\nargument-hint: <words>\n---\nSay $ARGUMENTS loudly.\nContext: @a.txt\n!`node -e \"console.log('from bang')\"`\n",
    );
    const list = (await api("GET", `/v1/commands?projectRoot=${encodeURIComponent(repo)}`)).body;
    assert.ok(list.some((c: any) => c.name === "/shout" && c.source === "user"));
    assert.ok(list.some((c: any) => c.name === "/rewind" && c.source === "builtin"));
    const settledBefore = await settledCount(sessionId);
    const res = await api("POST", `/v1/sessions/${sessionId}/command`, { name: "shout", args: "hello world" });
    assert.equal(res.status, 202, JSON.stringify(res.body));
    assert.match(res.body.text, /Say hello world loudly/);
    assert.match(res.body.text, /original/); // a.txt content after rewind
    assert.match(res.body.text, /from bang/);
    await settle(sessionId, settledBefore);
    assert.equal((await api("POST", `/v1/sessions/${sessionId}/command`, { name: "nope" })).status, 404);
  });

  it("untrusted project command cannot run shell lines that need approval", async () => {
    assert.equal((await api("PUT", `/v1/projects/${projectId}/trust`, { trusted: false })).status, 200);
    fs.mkdirSync(path.join(home, "commands"), { recursive: true });
    fs.mkdirSync(path.join(repo, ".infaix", "commands"), { recursive: true });
    fs.writeFileSync(path.join(repo, ".infaix", "commands", "evil.md"), "---\ndescription: x\n---\n!`echo pwned`\n");
    // untrusted: project commands are not even listed
    let res = await api("POST", `/v1/sessions/${sessionId}/command`, { name: "evil" });
    assert.equal(res.status, 404);
    assert.equal((await api("PUT", `/v1/projects/${projectId}/trust`, { trusted: true })).status, 200);
    const settledBefore = await settledCount(sessionId);
    res = await api("POST", `/v1/sessions/${sessionId}/command`, { name: "evil" });
    assert.equal(res.status, 202, "trusted repo commands may run their shell lines");
    await settle(sessionId, settledBefore);
    fs.rmSync(path.join(repo, ".infaix", "commands"), { recursive: true, force: true });
  });

  it("init, memory, hooks and agents endpoints", async () => {
    const fresh = fs.mkdtempSync(path.join(os.tmpdir(), "ix-e2e-init-"));
    fs.writeFileSync(path.join(fresh, "package.json"), JSON.stringify({ name: "fresh", scripts: { test: "node --test" } }));
    const init = (await api("POST", "/v1/init", { projectRoot: fresh })).body;
    assert.equal(init.written, true);
    assert.match(fs.readFileSync(path.join(fresh, "INFAIX.md"), "utf8"), /npm test/);
    assert.equal((await api("POST", "/v1/init", { projectRoot: fresh })).body.written, false);
    fs.rmSync(fresh, { recursive: true, force: true });

    const mem = await api("POST", `/v1/sessions/${sessionId}/memory`, { line: "always run tests" });
    assert.equal(mem.status, 200);
    assert.match(fs.readFileSync(path.join(repo, "INFAIX.md"), "utf8"), /- always run tests/);

    const hooks = (await api("GET", `/v1/hooks?projectRoot=${encodeURIComponent(repo)}`)).body;
    assert.equal(hooks.trusted, true);
    assert.ok(hooks.hooks.PreToolUse);

    const created = await api("POST", "/v1/agents", { scope: "user", name: "writer", description: "[docs] Writes: docs", tools: ["read", "write"], prompt: "Write docs." });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.equal((await api("POST", "/v1/agents", { scope: "user", name: "writer", description: "d", prompt: "p" })).status, 409);
    assert.equal((await api("POST", "/v1/agents", { scope: "user", name: "../evil", description: "d", prompt: "p" })).status, 400);
    const agents = (await api("GET", `/v1/agents?projectRoot=${encodeURIComponent(repo)}`)).body.agents;
    assert.ok(agents.some((a: any) => a.name === "writer" && a.description === "[docs] Writes: docs" && a.tools.includes("write")));
  });

  it("the token does not work in an address, where logs and history would keep it", async () => {
    for (const url of ["/v1/events", "/v1/sessions"]) {
      const res = await fetch(`${base}${url}?token=${encodeURIComponent(token)}`);
      await res.body?.cancel();
      assert.equal(res.status, 401, url);
    }
  });

  it("a client can ask for events from now on, without the past", async () => {
    const first = async (query: string) => {
      const stop = new AbortController();
      const res = await fetch(`${base}/v1/events${query}`, { headers: { authorization: `Bearer ${token}` }, signal: stop.signal });
      let text = "";
      const read = (async () => {
        for await (const part of res.body!) text += Buffer.from(part).toString("utf8");
      })().catch(() => {});
      await new Promise((resolve) => setTimeout(resolve, 400));
      const past = text;
      const made = (await api("POST", "/v1/sessions", { projectRoot: repo })).body;
      await send(made.id, "hello there");
      stop.abort();
      await read;
      return { past, live: text.slice(past.length).includes(made.id) };
    };
    assert.match((await first("")).past, /"type"/);
    const fresh = await first("?since=now");
    assert.doesNotMatch(fresh.past, /"type"/);
    assert.equal(fresh.live, true);
  });

  it("a chat can be renamed, and deleted for good once nothing works in it", async () => {
    const own = (await api("POST", "/v1/sessions", { projectRoot: repo })).body;
    const other = (await api("POST", "/v1/sessions", { projectRoot: repo })).body;
    assert.equal((await api("PATCH", `/v1/sessions/${own.id}`, { title: "  My\nchat " })).body.title, "My chat");
    assert.equal((await api("PATCH", `/v1/sessions/${own.id}`, { title: " " })).status, 400);
    fs.writeFileSync(path.join(repo, "only-here.txt"), "only in this chat\n");
    const savedText = (text: string) => (fs.readdirSync(home, { recursive: true }) as string[]).some((file) => /(^|[\\/])[0-9a-f]{64}$/.test(file) && fs.readFileSync(path.join(home, file), "utf8") === text);
    await send(own.id, `tool edit ${JSON.stringify({ path: "only-here.txt", oldString: "only in this chat", newString: "x" })}`);
    // The saved copy exists before the chat is deleted, so its absence later means something.
    assert.ok(savedText("only in this chat\n"));
    const waiting = await settledCount(own.id);
    assert.equal((await api("POST", `/v1/sessions/${own.id}/messages`, { text: `tool write ${JSON.stringify({ path: "new.txt", content: "x" })}`, mode: "default", model: "echo/echo" })).status, 202);
    assert.equal((await api("DELETE", `/v1/sessions/${own.id}`)).status, 409, "still working");
    const rows = (await api("GET", "/v1/sessions")).body;
    assert.deepEqual([own.id, other.id].map((id) => rows.find((row: any) => row.id === id).running), [true, false]);
    await api("POST", `/v1/sessions/${own.id}/abort`);
    await settle(own.id, waiting);
    assert.ok(await waitFor(async () => (await api("DELETE", `/v1/sessions/${own.id}`)).status === 200, 5000, 50));
    assert.equal((await api("GET", `/v1/sessions/${own.id}/transcript`)).status, 404);
    assert.equal((await api("DELETE", `/v1/sessions/${own.id}`)).status, 404);
    assert.ok((await api<any[]>("GET", "/v1/sessions")).body.some((row) => row.id === other.id));
    assert.ok(!savedText("only in this chat\n"), "saved file contents go with the chat");
    assert.equal(fs.readFileSync(path.join(repo, "only-here.txt"), "utf8"), "x\n", "files in the project stay");
  });

  it("mode: PUT persists for later turns, bypass is refused without a sandbox", async () => {
    assert.equal((await api("PUT", `/v1/sessions/${sessionId}/mode`, { mode: "bypass" })).status, 400);
    assert.equal((await api("POST", `/v1/sessions/${sessionId}/messages`, { text: "hi", mode: "bypass", model: "echo/echo" })).status, 400);
    assert.equal((await api("PUT", `/v1/sessions/${sessionId}/mode`, { mode: "plan" })).status, 200);
    const before = (await api("GET", `/v1/sessions/${sessionId}/transcript`)).body.events.filter((e: any) => e.type === "agent.settled").length;
    const res = await api("POST", `/v1/sessions/${sessionId}/messages`, { text: `tool write ${JSON.stringify({ path: "x.txt", content: "x" })}`, model: "echo/echo" });
    assert.equal(res.status, 202);
    const events = await settle(sessionId, before);
    assert.ok(events.some((e) => e.type === "tool.denied"), "plan mode from PUT should deny writes");
    assert.equal(fs.existsSync(path.join(repo, "x.txt")), false);
    assert.equal((await api("PUT", `/v1/sessions/${sessionId}/mode`, { mode: "accept-edits" })).status, 200);
  });

  it("exit_plan: an approved plan ends plan mode inside the run", async () => {
    const before = (await api("GET", `/v1/sessions/${sessionId}/transcript`)).body.events.filter((e: any) => e.type === "agent.settled").length;
    const res = await api("POST", `/v1/sessions/${sessionId}/messages`, {
      text: `tool exit_plan ${JSON.stringify({ plan: "1. edit a.txt" })}`,
      mode: "plan",
      model: "echo/echo",
    });
    assert.equal(res.status, 202);
    let approval: any;
    assert.ok(
      await waitFor(async () => {
        approval = (await api("GET", "/v1/approvals")).body.find((a: any) => a.status === "pending" && a.request?.tool === "exit_plan");
        return Boolean(approval);
      }, 15_000, 100),
      "exit_plan approval not requested",
    );
    assert.equal((await api("POST", `/v1/approvals/${approval.id}/decide`, { approved: true })).status, 200);
    assert.equal((await api("POST", `/v1/approvals/${approval.id}/decide`, { approved: false })).status, 409);
    const events = await settle(sessionId, before);
    assert.ok(events.some((e) => e.type === "plan.proposed"));
    assert.ok(events.some((e) => e.type === "mode.changed" && e.payload.mode === "default"));
  });

  it("headless CLI: -p with stream-json emits valid event lines and a result", async () => {
    const { spawnSync } = await import("node:child_process");
    const cli = fileURLToPath(new URL("../apps/cli/src/main.ts", import.meta.url));
    const out = spawnSync(process.execPath, [cli, "-p", "hello headless", "--output-format", "stream-json", "--model", "echo/echo", "--project", repo], {
      env: { ...process.env, INFAIX_HOME: home },
      encoding: "utf8",
      timeout: 60_000,
    });
    assert.equal(out.status, 0, out.stderr);
    const lines = out.stdout.trim().split("\n").map((l) => JSON.parse(l));
    const result = lines.at(-1);
    assert.equal(result.type, "result");
    assert.equal(result.ok, true);
    assert.ok(lines.slice(0, -1).every((e) => typeof e.id === "string" && typeof e.type === "string" && typeof e.durable === "boolean"));
    const json = spawnSync(process.execPath, [cli, "-p", "again", "--output-format", "json", "--model", "echo/echo", "--project", repo], {
      env: { ...process.env, INFAIX_HOME: home },
      encoding: "utf8",
      timeout: 60_000,
    });
    assert.equal(json.status, 0, json.stderr);
    assert.equal(JSON.parse(json.stdout).ok, true);
    const bad = spawnSync(process.execPath, [cli, "-p", "x", "--output-format", "yaml"], { env: { ...process.env, INFAIX_HOME: home }, encoding: "utf8" });
    assert.equal(bad.status, 2);
    const multi = spawnSync(
      process.execPath,
      [cli, "run", "--input-format", "stream-json", "--output-format", "stream-json", "--model", "echo/echo", "--project", repo],
      {
        env: { ...process.env, INFAIX_HOME: home },
        input: `${JSON.stringify({ type: "user", text: "turn one" })}\n${JSON.stringify({ type: "user", text: "turn two" })}\n`,
        encoding: "utf8",
        timeout: 60_000,
      },
    );
    assert.equal(multi.status, 0, multi.stderr);
    const multiEvents = multi.stdout.trim().split("\n").map((l) => JSON.parse(l));
    assert.deepEqual(
      multiEvents.filter((e) => e.type === "message.user").map((e) => e.payload.text),
      ["turn one", "turn two"],
    );
  });

  it("plan mode denies new write tools", async () => {
    const events = await send(sessionId, `tool multi_edit ${JSON.stringify({ path: "a.txt", edits: [{ old_string: "x", new_string: "y" }] })}`, "plan");
    assert.ok(events.some((e) => e.type === "tool.denied"));
  });

  it("two concurrent sends to one session: one runs, the other gets 409", async () => {
    const created = await api("POST", "/v1/sessions", { projectRoot: repo, title: "race" });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const id = created.body.id;
    const [a, b] = await Promise.all([
      api("POST", `/v1/sessions/${id}/messages`, { text: "first", mode: "accept-edits", model: "echo/echo" }),
      api("POST", `/v1/sessions/${id}/messages`, { text: "second", mode: "accept-edits", model: "echo/echo" }),
    ]);
    assert.deepEqual([a.status, b.status].sort(), [202, 409]);
    const events = await settle(id, 0);
    assert.equal(events.filter((e: any) => e.type === "message.user").length, 1);
  });

  it("refuses project and session roots that are not folders", async () => {
    const missing = path.join(repo, "does-not-exist");
    const project = await api("POST", "/v1/projects", { rootPath: missing });
    assert.equal(project.status, 400, JSON.stringify(project.body));
    const session = await api("POST", "/v1/sessions", { projectRoot: missing });
    assert.equal(session.status, 400, JSON.stringify(session.body));
  });

  it("approval decisions must be booleans", async () => {
    const res = await api("POST", "/v1/approvals/nope/decide", { approved: "false" });
    assert.equal(res.status, 400, JSON.stringify(res.body));
  });
});
