// Stats: other tools' logs without counting twice, prices, days, and what is kept.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "ix-stats-"));
process.env.INFAIX_HOME = path.join(home, "home");
const { SLOT_MS, allowSource, forgetSource, openStats, readSource } = await import("../apps/engine/src/stats-read.ts");
const { achievements, costOf, dayOf, ownSkills, priceOf, setPrice, setSource, shortList, statsReport, stopStats, summarize } = await import("../apps/engine/src/stats.ts");
type Row = Parameters<typeof summarize>[0][number];
const real = globalThis.fetch;
after(async () => {
  globalThis.fetch = real;
  await stopStats();
  fs.rmSync(home, { recursive: true, force: true });
});

let folders = 0;
function logs(files: Record<string, unknown[]>): string {
  const dir = path.join(home, `logs${folders++}`);
  for (const [name, lines] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), lines.map((line) => JSON.stringify(line)).join("\n") + "\n");
  }
  return dir;
}
const fresh = () => openStats(path.join(home, `stats${folders++}.db`));
const read = (db: DatabaseSync, id: string, dir: string) => {
  allowSource(db, id);
  return readSource(db, id, () => {}, [dir]);
};
const sums = (db: DatabaseSync) => db.prepare("SELECT SUM(requests) AS n, SUM(input) AS input, SUM(cached) AS cached, SUM(written) AS written, SUM(written_long) AS long, SUM(output) AS output FROM counts").get() as Record<string, number>;
const TS = "2026-12-20T10:00:00.000Z";
const claude = (id: string, output: number, more: Record<string, unknown> = {}) => ({ type: "assistant", timestamp: TS, requestId: `r-${id}`, message: { id, model: "claude-opus-5-6", content: [{ type: "text", text: "SECRET WORDS" }], usage: { input_tokens: 10, cache_read_input_tokens: 100, cache_creation_input_tokens: 30, cache_creation: { ephemeral_1h_input_tokens: 20 }, output_tokens: output } }, ...more });

describe("Claude Code", () => {
  it("counts a reply once, also when it is on many lines, growing, or copied to another chat", () => {
    const dir = logs({ "p/a.jsonl": [claude("m1", 5), claude("m1", 5), claude("m1", 9), claude("m2", 1)], "p/b.jsonl": [claude("m1", 9), { type: "user", message: { content: '"usage"' } }] });
    const db = fresh();
    read(db, "claude", dir);
    assert.deepEqual({ ...sums(db) }, { n: 2, input: 20, cached: 200, written: 20, long: 40, output: 10 });
    read(db, "claude", dir);
    assert.equal(sums(db).n, 2);
    db.close();
  });

  it("goes on where it was, waits for a line that is being written, and survives damage and a file written anew", () => {
    const dir = logs({ "a.jsonl": [claude("m1", 5)] });
    const file = path.join(dir, "a.jsonl");
    const db = fresh();
    const half = JSON.stringify(claude("m2", 7));
    fs.appendFileSync(file, `{"usage" broken\n${half.slice(0, 50)}`);
    read(db, "claude", dir);
    assert.equal(sums(db).n, 1);
    fs.appendFileSync(file, `${half.slice(50)}\n`);
    read(db, "claude", dir);
    assert.equal(sums(db).output, 12);
    fs.writeFileSync(file, `${JSON.stringify(claude("m1", 5))}\n`);
    read(db, "claude", dir);
    assert.equal(sums(db).output, 12);
    db.close();
  });

  it("leaves out its own notes, and keeps skills but no words", () => {
    const skill = { type: "assistant", timestamp: TS, requestId: "x", message: { id: "s", model: "<synthetic>", content: [{ type: "tool_use", id: "t1", name: "Skill", input: { skill: "superpowers:brainstorming" } }], usage: { output_tokens: 1 } } };
    const db = fresh();
    read(db, "claude", logs({ "a.jsonl": [skill, skill, claude("m1", 1)] }));
    assert.deepEqual(db.prepare("SELECT name, uses FROM skills").all().map((row) => ({ ...row })), [{ name: "superpowers:brainstorming", uses: 1 }]);
    assert.equal(sums(db).n, 1);
    const file = (db.prepare("PRAGMA database_list").get() as { file: string }).file;
    db.close();
    const kept = fs.readFileSync(file);
    assert.ok(!kept.includes("SECRET") && !kept.includes("a.jsonl"), "words or a path were kept");
    });

  it("keeps its place in a large file, and stops when another window switches the tool off", () => {
    const filler = { type: "user", message: { content: "x".repeat(9 << 20) } };
    const dir = logs({ "big.jsonl": [claude("m1", 1), filler, filler, filler, claude("m2", 2)] });
    const db = fresh();
    allowSource(db, "claude");
    const other = new DatabaseSync((db.prepare("PRAGMA database_list").get() as { file: string }).file);
    const states: number[] = [];
    // After each part that is kept, look from outside.
    const exec = db.exec.bind(db);
    db.exec = (sql: string) => {
      exec(sql);
      if (sql === "COMMIT") {
        states.push((other.prepare("SELECT size FROM files").get() as { size: number }).size);
        if (states.length === 1) forgetSource(other, "claude");
      }
    };
    readSource(db, "claude", () => {}, [dir]);
    db.exec = exec;
    assert.deepEqual(states, [-1]);
    assert.equal(sums(db).n, null, "it went on after it was switched off");
    read(db, "claude", dir);
    assert.deepEqual([sums(db).n, sums(db).output], [2, 3]);
    other.close();
    db.close();
  });

  it("forgets a tool completely, and can count it again", () => {
    const dir = logs({ "a.jsonl": [claude("m1", 5)] });
    const db = fresh();
    read(db, "claude", dir);
    forgetSource(db, "claude");
    assert.equal(sums(db).n, null);
    read(db, "claude", dir);
    assert.equal(sums(db).n, 1);
    db.close();
  });
});

describe("Codex, OpenCode and Gemini", () => {
  it("counts each running total of Codex once, also in a copied session", () => {
    const usage = (input: number, cached: number, output: number) => ({ input_tokens: input, cached_input_tokens: cached, output_tokens: output, reasoning_output_tokens: 1 });
    const count = (total: unknown, last: unknown, at = TS) => ({ type: "event_msg", timestamp: at, payload: { type: "token_count", info: { total_token_usage: total, last_token_usage: last } } });
    const lines = [{ type: "turn_context", payload: { model: "gpt-6.1-sol" } }, { type: "event_msg", payload: { type: "token_count", info: null } }, count(usage(100, 60, 10), usage(100, 60, 10)), count(usage(100, 60, 10), usage(100, 60, 10)), count(usage(250, 160, 30), usage(150, 100, 20))];
    const db = fresh();
    read(db, "codex", logs({ "2026/a.jsonl": lines, "2026/copy.jsonl": lines.map((line) => ({ ...line, timestamp: "2026-12-21T10:00:00.000Z" })) }));
    assert.deepEqual({ ...sums(db) }, { n: 2, input: 90, cached: 160, written: 0, long: 0, output: 30 });
    assert.deepEqual({ ...(db.prepare("SELECT DISTINCT provider, model FROM counts").get() as object) }, { provider: "openai", model: "gpt-6.1-sol" });
    db.close();
  });

  it("reads both kinds of OpenCode database, and only finished replies", () => {
    const dir = path.join(home, `oc${folders++}`);
    fs.mkdirSync(dir);
    const theirs = new DatabaseSync(path.join(dir, "opencode.db"));
    theirs.exec("CREATE TABLE message (id TEXT, session_id TEXT, time_updated INTEGER, data TEXT); CREATE TABLE session_message (id TEXT, session_id TEXT, time_updated INTEGER, data TEXT); CREATE TABLE session_v2 (id TEXT, model TEXT, time_created INTEGER, time_updated INTEGER, tokens_input INTEGER, tokens_output INTEGER, tokens_reasoning INTEGER, tokens_cache_read INTEGER, tokens_cache_write INTEGER, fork_session_id TEXT)");
    const at = Date.parse(TS);
    const tokens = { input: 5, output: 3, reasoning: 2, cache: { read: 7, write: 1 } };
    const put = (table: string, id: string, data: object) => theirs.prepare(`INSERT INTO ${table} VALUES (?, 's1', ?, ?)`).run(id, at, JSON.stringify(data));
    put("message", "1", { role: "assistant", providerID: "zen", modelID: "a", time: { created: at, completed: at + 1 }, tokens });
    put("session_message", "2", { model: { providerID: "zen", id: "b" }, time: { created: at, completed: at + 1 }, tokens });
    put("session_message", "3", { model: { providerID: "zen", id: "b" }, time: { created: at, completed: at + 1 }, tokens });
    put("session_message", "4", { model: { providerID: "zen", id: "b" }, time: { created: at + 5 }, tokens });
    const session = theirs.prepare("INSERT INTO session_v2 VALUES (?, ?, ?, ?, ?, 1, 1, ?, ?, ?)");
    // s1 has two finished replies of 5 in the newer table: 11 leaves 1 for its title. A fork repeats what is counted already.
    session.run("s1", '{"id":"b","providerID":"zen"}', at, at, 16, 21, 3, null);
    session.run("old", '{"id":"c","providerID":"zen"}', at, at, 11, 0, 0, null);
    session.run("busy", '{"id":"c","providerID":"zen"}', at, Date.now(), 500, 0, 0, null);
    session.run("fork", '{"id":"c","providerID":"zen"}', at, at, 11, 0, 0, "old");
    theirs.close();
    const db = fresh();
    read(db, "opencode", dir);
    read(db, "opencode", dir);
    // Two replies, the rest of s1, and one chat whose replies OpenCode no longer has.
    assert.deepEqual({ ...sums(db) }, { n: 4, input: 22, cached: 14, written: 2, long: 0, output: 12 });
    db.close();
  });

  it("reads Gemini's saved chats", () => {
    const dir = path.join(home, `gem${folders++}`);
    fs.mkdirSync(path.join(dir, "x", "chats"), { recursive: true });
    fs.writeFileSync(path.join(dir, "x", "chats", "session-1.json"), JSON.stringify({ messages: [{ type: "user" }, { id: "g", type: "gemini", model: "gemini-3-pro", timestamp: TS, tokens: { input: 50, cached: 20, output: 4, thoughts: 6 } }] }));
    const db = fresh();
    read(db, "gemini", dir);
    assert.deepEqual({ ...sums(db) }, { n: 1, input: 30, cached: 20, written: 0, long: 0, output: 10 });
    db.close();
  });
});

describe("prices and totals", () => {
  const known = shortList({ sample_spec: {}, "claude-opus-5-6": { input_cost_per_token: 4e-6, output_cost_per_token: 2e-5, cache_read_input_token_cost: 2e-7, cache_creation_input_token_cost: 5e-6, cache_creation_input_token_cost_above_1hr: 8e-6 }, "openrouter/a/b": { input_cost_per_token: 1e-6, output_cost_per_token: 1e-6 }, nothing: { mode: "x" } });
  const row = (more: Partial<Row>): Row => ({ slot: Math.floor(Date.parse(TS) / SLOT_MS), source: "claude", provider: "anthropic", model: "claude-opus-5-6", requests: 1, input: 0, cached: 0, written: 0, writtenLong: 0, output: 0, estimated: 0, ...more });

  it("finds a price under the names a model goes by, and says when there is none", () => {
    assert.equal(priceOf("anthropic", "claude-opus-5-6-20261101", {}, known).price?.input, 4);
    assert.equal(priceOf("openrouter", "a/b", {}, known).price?.output, 1);
    assert.equal(priceOf("openrouter", "a/b:free", {}, known).from, "free");
    assert.equal(priceOf("ollama", "claude-opus-5-6", {}, known).from, "free");
    assert.equal(priceOf("x", "constructor", {}, known).from, "none");
    assert.equal(priceOf("anthropic", "claude-opus-5-6", { "anthropic/claude-opus-5-6": { input: 1, output: 1 } }, known).from, "yours");
    assert.equal(costOf(row({ input: 1e6, cached: 1e6, written: 1e6, writtenLong: 1e6, output: 1e6 }), priceOf("anthropic", "claude-opus-5-6", {}, known).price!), 4 + 0.2 + 5 + 8 + 20);
  });

  it("adds up days, periods and models, and keeps unpriced tokens out of the cost", () => {
    const now = new Date(2026, 11, 23, 12).getTime(); // a Wednesday
    const at = (day: number, hour = 9) => Math.floor(new Date(2026, 11, day, hour).getTime() / SLOT_MS);
    const rows = [row({ slot: at(23), output: 100 }), row({ slot: at(21), output: 50 }), row({ slot: at(15), output: 30 }), row({ slot: at(18), output: 1000 }), row({ slot: at(1), output: 7, model: "secret-model", estimated: 7 }), row({ slot: at(23), output: 5, source: "codex" })];
    const all = summarize(rows, {}, {}, known, now);
    assert.deepEqual([all.totals.today.tokens, all.totals.week.tokens, all.totals.month.tokens, all.totals.all.tokens], [105, 155, 1192, 1192]);
    // Last week only up to the same moment: the 18th was a Friday.
    assert.equal(all.earlier.week, 30);
    assert.deepEqual([all.totals.all.unpriced, all.totals.all.estimated], [7, 7]);
    assert.equal(all.days.at(-1)?.day, dayOf(now));
    const one = summarize(rows, { from: "2026-12-21", to: "2026-12-21", source: "claude" }, {}, known, now);
    assert.deepEqual([one.chosen.tokens, one.models.length, one.totals.today.tokens], [50, 1, 100]);
  });

  it("no achievement counts tokens, money or days in a row", () => {
    const tracks = achievements([row({ input: 10, cached: 90, output: 1e9 })], { chats: 1, projects: 2, skills: 3 });
    assert.equal(tracks.find((track) => track.id === "cache")?.value, 90);
    assert.ok(tracks.every((track) => !/token|money|dollar|row|streak/i.test(`${track.unit} ${track.about}`)));
  });
});

describe("the page", () => {
  it("asks first, takes your price, lists skills, and goes on without the gate or the internet", async () => {
    globalThis.fetch = (async () => {
      throw new Error("offline");
    }) as typeof fetch;
    const engine = new DatabaseSync(":memory:");
    engine.exec("CREATE TABLE sessions (id TEXT, title TEXT, project_id TEXT); CREATE TABLE events (id TEXT, type TEXT, ts TEXT, session_id TEXT, payload_json TEXT); INSERT INTO sessions VALUES ('s', 'My chat', 'p')");
    const put = (id: string, type: string, payload: object) => engine.prepare("INSERT INTO events VALUES (?, ?, ?, 's', ?)").run(id, type, TS, JSON.stringify(payload));
    put("1", "message.user", { text: "hi", skills: ["ponytail"] });
    put("2", "tool.requested", { name: "load_skill", arguments: { id: "ponytail" } });
    put("3", "tool.requested", { name: "load_skill", arguments: { id: "ponytail", part: 2 } });
    put("4", "tool.requested", { name: "bash", arguments: { command: 'echo "load_skill"' } });
    assert.deepEqual(ownSkills(engine).skills, [{ source: "infaixcode", name: "ponytail", uses: 2, last: TS, chats: [{ id: "s", title: "My chat" }] }]);
    put("5", "message.user", { text: "more", skills: ["ponytail"] });
    assert.deepEqual([ownSkills(engine).skills[0].uses, ownSkills(engine).skills[0].uses, ownSkills(engine).done], [3, 3, true]);
    const gate = async () => [{ slot: Math.floor(Date.parse(TS) / SLOT_MS), provider: "x", model: "y", requests: 1, input: 1_000_000, cached: 0, output: 0, estimated: 0 }];
    let page = await statsReport(engine, gate, {});
    assert.deepEqual([page.asked, page.totals.all.tokens, page.totals.all.unpriced], [false, 1_000_000, 1_000_000]);
    assert.ok(page.sources.every((source) => source.id === "infaixcode" || source.state !== "on"), "another tool was counted without asking");
    setPrice("x", "y", { input: "3", output: 4 });
    assert.throws(() => setPrice("x", "y", { input: -1, output: 4 }), /0 to 10,000/);
    assert.throws(() => setPrice("x", "y", { input: 1 }), /input and for output/);
    await assert.rejects(setSource("cursor", true), /no such tool/);
    page = await statsReport(engine, gate, {});
    assert.equal(page.totals.all.costUsd, 3);
    page = await statsReport(engine, async () => Promise.reject(new Error("gate is off")), {});
    assert.deepEqual([page.sources[0].state, page.sources[0].note, page.totals.all.tokens], ["failed", "gate is off", 0]);
    engine.close();
  });

  it("a broken price list does no harm", () => {
    const list = shortList({ a: { input_cost_per_token: 1e300, output_cost_per_token: 1 }, b: { input_cost_per_token: -1, output_cost_per_token: 0 }, c: { input_cost_per_token: "1", output_cost_per_token: 0 }, d: { input_cost_per_token: 0, output_cost_per_token: 0 } });
    assert.deepEqual(Object.keys(list), ["d"]);
  });
});
