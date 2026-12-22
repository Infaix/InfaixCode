import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { openGateDb, periodStarts, summarizeUsage } from "../apps/gate/src/registry.ts";

function insert(
  db: ReturnType<typeof openGateDb>,
  row: { id: string; ts: string; input: number; output: number; cost: number },
): void {
  db.prepare(
    "INSERT INTO usage (id, ts, session_id, provider, model, input_tokens, output_tokens, cost_usd, estimated) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(row.id, row.ts, "s1", "echo", "echo", row.input, row.output, row.cost, 0);
}

describe("usage summary", () => {
  it("sums today, week, and month from recorded rows, not from a truncated list", () => {
    const db = openGateDb(":memory:");
    const now = new Date(2026, 11, 21, 15, 0, 0); // Monday 21 Dec 2026 local
    const starts = periodStarts(now);
    assert.equal(new Date(starts.today).getDate(), 21);
    assert.equal(new Date(starts.week).getDay(), 1);
    assert.equal(new Date(starts.month).getDate(), 1);

    insert(db, { id: "today", ts: new Date(2026, 11, 21, 10, 0, 0).toISOString(), input: 10, output: 5, cost: 0.01 });
    insert(db, { id: "week", ts: new Date(2026, 11, 21, 1, 0, 0).toISOString(), input: 4, output: 1, cost: 0.002 });
    insert(db, { id: "month", ts: new Date(2026, 11, 2, 12, 0, 0).toISOString(), input: 100, output: 20, cost: 0.5 });
    insert(db, { id: "old", ts: new Date(2026, 10, 30, 12, 0, 0).toISOString(), input: 7, output: 3, cost: 0.07 });

    const summary = summarizeUsage(db, now);
    assert.equal(summary.today.tokens, 20);
    assert.equal(summary.today.costUsd, 0.012);
    assert.equal(summary.week.tokens, 20);
    assert.equal(summary.month.tokens, 140);
    assert.equal(summary.month.costUsd, 0.512);
    assert.equal(summary.all.tokens, 150);
    assert.equal(summary.all.requests, 4);
    assert.equal(summary.weekStartsOn, "monday");
    db.close();
  });
});
