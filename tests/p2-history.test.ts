// What the agent still knows when the next message arrives.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createEvent } from "../packages/contracts/src/index.ts";
import { appendEvent, createSession, historyFromEvents, openDb, sessionHistory } from "../packages/store/src/index.ts";

const user = (text: string) => createEvent("message.user", { text });
const agent = (content: string) => createEvent("message.assistant.final", { content, toolCalls: [] });
const asked = (id: string, name: string, args: unknown) => createEvent("tool.requested", { id, name, arguments: args });
const done = (id: string, output: string) => createEvent("tool.finished", { id, name: "x", ok: true, output });

describe("history between messages", () => {
  it("keeps what the agent read and ran, each result with its call", () => {
    const history = historyFromEvents([user("fix it"), agent("Looking."), asked("a", "read", { path: "x.ts" }), done("a", "const x = 1"), asked("b", "bash", { command: "npm test" }), done("b", "1 failed"), agent("Found it.")]);
    assert.deepEqual(history.map((m) => m.role), ["user", "assistant", "tool", "tool", "assistant"]);
    const calls = history[1].tool_calls!;
    assert.deepEqual(calls.map((call) => [call.function.name, call.function.arguments]), [["read", '{"path":"x.ts"}'], ["bash", '{"command":"npm test"}']]);
    assert.deepEqual(history.slice(2, 4).map((m) => [m.tool_call_id, m.content]), [[calls[0].id, "const x = 1"], [calls[1].id, "1 failed"]]);
  });

  it("gives every call one result and its own id, also after a stop or with ids that repeat", () => {
    const history = historyFromEvents([user("one"), agent(""), asked("call", "read", {}), user("two"), agent(""), done("ghost", "no call"), asked("call", "read", {}), done("call", "ok"), done("call", "twice")]);
    const ids = history.flatMap((m) => (m.tool_calls ?? []).map((call) => call.id));
    assert.equal(new Set(ids).size, 2);
    assert.deepEqual(history.filter((m) => m.role === "tool").map((m) => m.tool_call_id), ids);
    assert.match(history.find((m) => m.tool_call_id === ids[0])!.content!, /ended before this finished/);
    assert.equal(history.find((m) => m.tool_call_id === ids[1])!.content, "ok");
  });

  it("keeps the tool steps a summary left whole", () => {
    const call = { id: "a", type: "function", function: { name: "read", arguments: '{"path":"x"}' } };
    const kept = [{ role: "user", content: "go" }, { role: "assistant", content: null, tool_calls: [call] }, { role: "tool", tool_call_id: "a", content: "text of x" }];
    const history = historyFromEvents([user("old"), createEvent("context.compacted", { summary: "S", kept }), agent("Next."), asked("b", "ls", {}), done("b", "files")]);
    assert.deepEqual(history.map((m) => m.role), ["user", "user", "assistant", "tool", "assistant", "tool"]);
    assert.equal(history[3].content, "text of x");
    assert.equal(history[3].tool_call_id, history[2].tool_calls![0].id);
    for (const odd of [null, [null, 5, {}], "x"]) assert.equal(historyFromEvents([createEvent("context.compacted", { summary: "S", kept: odd })]).length, 1);
  });

  it("does not send whole files again with every message", () => {
    const big = "y".repeat(8_000);
    const turn = (n: number) => [user(`m${n}`), agent(""), asked("w", "write", { path: "a", content: big }), done("w", big), agent("done")];
    const history = historyFromEvents(Array.from({ length: 30 }, (_, n) => turn(n)).flat());
    const results = history.filter((m) => m.role === "tool").map((m) => m.content!.length);
    assert.equal(results.length, 30);
    assert.ok(results.at(-1)! > 3_900 && results[0] < 400, "the last turn is kept longer than older ones");
    assert.ok(JSON.stringify(history).length < 40_000);
    assert.match(history[1].tool_calls![0].function.arguments, /8000 characters, not repeated/);
  });

  it("starts at the last summary, and keeps the newest part of a very long chat", () => {
    const db = openDb(":memory:");
    const { id } = createSession(db, { title: "long" });
    const put = (type: string, payload: unknown) => appendEvent(db, createEvent(type, payload, { sessionId: id }));
    put("message.user", { text: "forgotten" });
    put("context.compacted", { summary: "S", kept: [{ role: "user", content: "kept" }] });
    db.exec("BEGIN");
    for (let n = 0; n < 6_000; n += 1) put(n % 2 ? "message.assistant.final" : "message.user", n % 2 ? { content: `a${n}` } : { text: `u${n}` });
    db.exec("COMMIT");
    const long = sessionHistory(db, id);
    assert.equal(long.at(-1)!.content, "a5999");
    assert.equal(long[0].role, "user");
    put("context.compacted", { summary: "T", kept: [{ role: "user", content: "last" }] });
    put("message.assistant.final", { content: "after" });
    assert.deepEqual(sessionHistory(db, id).map((m) => m.content), ["[Conversation summary]\nT", "last", "after"]);
  });
});
