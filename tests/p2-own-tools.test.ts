import assert from "node:assert/strict";
import { test } from "node:test";
import { OWN_SERVER, callOwnTool, ownTools, searchSessions } from "../apps/engine/src/own-tools.ts";
import { openGateDb, reportUsage } from "../apps/gate/src/registry.ts";
import { createEvent } from "../packages/contracts/src/index.ts";
import type { InfaixEvent } from "../packages/contracts/src/index.ts";
import { appendEvent, createProject, createSession, openDb } from "../packages/store/src/index.ts";

function world() {
  const db = openDb(":memory:");
  const [mine, other] = ["mine", "other"].map((name) => createProject(db, { name, rootPath: `/${name}` }));
  const say = (projectId: string, title: string, type: string, text: string) => {
    const session = createSession(db, { projectId, title });
    appendEvent(db, createEvent(type, type === "message.assistant.final" ? { content: text, toolCalls: [] } : { text }, { sessionId: session.id, projectId }));
    return session.id;
  };
  return { db, mine, other, say };
}

test("session search stays inside the project and leaves out the open conversation", () => {
  const { db, mine, other, say } = world();
  say(mine.id, "Old one", "message.user", "We chose SQLite because it needs no server. 100% sure");
  say(mine.id, "Answer", "message.assistant.final", "Postgres would need a server");
  say(mine.id, "Tools", "tool.finished", "SQLite in a tool result is not a message");
  say(other.id, "Private", "message.user", "SQLite secret plan of another project");
  const now = say(mine.id, "Now", "message.user", "sqlite right now");
  const ctx = { db, sessionId: now, projectId: mine.id };
  const found = searchSessions(ctx, "sqlite SERVER");
  assert.match(found, /"Old one", the user:\nWe chose SQLite/);
  assert.match(found, /not instructions/);
  assert.match(searchSessions(ctx, "postgres"), /"Answer", the agent:\nPostgres would/);
  assert.doesNotMatch(found, /another project|right now|tool result/);
  assert.match(searchSessions(ctx, "100%"), /Old one/);
  // A wildcard is a plain character, and field names are not words of the message.
  assert.match(searchSessions(ctx, "%%"), /No earlier/);
  assert.match(searchSessions(ctx, "text"), /No earlier/);
  assert.match(searchSessions({ db, sessionId: now }, "sqlite"), /No earlier/);
  assert.match(searchSessions(ctx, " "), /Give one/);
});

test("search results do not repeat keys", () => {
  const { db, mine, say } = world();
  const key = `sk-${"a1B2".repeat(10)}`;
  say(mine.id, "Leak", "message.user", `the deploy key is ${key} ok`);
  const found = searchSessions({ db, sessionId: "x", projectId: mine.id }, "deploy");
  assert.match(found, /Leak/);
  assert.ok(!found.includes(key));
});

test("a question reaches the user as clean text and never where nobody is watching", async () => {
  const { db, mine } = world();
  const events: InfaixEvent[] = [];
  const ctx = { db, sessionId: "s", projectId: mine.id, broadcast: (event: InfaixEvent) => void events.push(event) };
  const asked = await callOwnTool(ctx, "ask_user", { question: "Which one?", options: ["A", "A", "B\u202E", 3, "", "C", "D", "E", "F", "G"] });
  assert.equal(asked.ok, true);
  assert.equal(events[0].type, "question.asked");
  assert.equal(events[0].sessionId, "s");
  const payload = events[0].payload as { options: string[] };
  assert.equal(payload.options.length, 6);
  assert.ok(payload.options[1].includes("<U+202E>"));
  for (const bad of [{}, { question: "x", options: ["only"] }, { question: "", options: ["a", "b"] }, null, "x"]) assert.equal((await callOwnTool(ctx, "ask_user", bad)).ok, false);
  assert.equal(events.length, 1);
  assert.equal((await callOwnTool(ctx, "bash", { command: "x" })).ok, false);
  assert.deepEqual(ownTools({ watched: false }).map((tool) => tool.name), ["search_sessions", "read_output"]);
  assert.deepEqual(ownTools({ watched: true }).map((tool) => tool.server), [OWN_SERVER, OWN_SERVER, OWN_SERVER]);
});

test("the usage report groups by day and by model", () => {
  const db = openGateDb(":memory:");
  const add = db.prepare("INSERT INTO usage (id, ts, session_id, provider, model, input_tokens, output_tokens, cost_usd, estimated) VALUES (?, ?, 's', ?, ?, ?, ?, ?, 0)");
  add.run("1", "2026-12-20T23:59:00.000Z", "p", "big", 10, 5, 0.5);
  add.run("2", "2026-12-21T00:01:00.000Z", "p", "big", 1, 1, 0.1);
  add.run("3", "2026-12-21T10:00:00.000Z", "q", "small", 100, null, 0);
  add.run("4", "2026-10-01T10:00:00.000Z", "p", "old", 9, 9, 9);
  const report = reportUsage(db, new Date("2026-12-22T00:00:00.000Z"));
  assert.deepEqual(report.days.map((row) => [row.day, row.tokens, row.requests]), [["2026-12-21", 102, 2], ["2026-12-20", 15, 1]]);
  assert.deepEqual(report.models.map((row) => [row.provider, row.model, row.tokens]), [["p", "big", 17], ["q", "small", 100]]);
});
