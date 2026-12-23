import assert from "node:assert/strict";
import { test } from "node:test";
import { traceOf } from "../apps/engine/src/trace.ts";
import type { InfaixEvent } from "../packages/contracts/src/index.ts";

let n = 0;
const at = (seconds: number, type: string, payload: unknown): InfaixEvent => ({
  id: String(++n).padStart(4, "0"),
  type,
  ts: new Date(Date.UTC(2026, 0, 1, 0, 0, seconds)).toISOString(),
  sessionId: "s",
  durable: true,
  payload,
});

const run = [
  at(0, "message.user", { text: "Fix\n the   bug" }),
  at(3, "usage.recorded", { model: "m", inputTokens: 100, outputTokens: 20, costUsd: 0.01, estimated: true }),
  at(3, "tool.requested", { id: "a", name: "bash", arguments: { command: "npm test" } }),
  at(3, "tool.requested", { id: "b", name: "read", arguments: { path: "a.ts" } }),
  at(4, "tool.finished", { id: "b", name: "read", ok: true, output: "text" }),
  at(4, "approval.requested", { id: "ap", request: { tool: "bash", command: "npm test" } }),
  at(9, "approval.decided", { id: "ap", approved: true }),
  at(11, "tool.finished", { id: "a", name: "bash", ok: false, output: "1 failed" }),
  at(16, "usage.recorded", { model: "m", inputTokens: 200, outputTokens: 30, costUsd: 0.02 }),
  at(16, "tool.requested", { id: "c", name: "write", arguments: { path: "b.ts", content: "x" } }),
  at(16, "tool.denied", { id: "c", name: "write", reason: "not approved" }),
  at(16, "tool.finished", { id: "c", name: "write", ok: false, output: "denied" }),
  at(17, "agent.settled", { ok: true }),
];

test("a trace shows what ran, how long it took, who allowed it and what it cost", () => {
  const { rows, totals, dropped } = traceOf(run, false);
  assert.deepEqual(
    rows.map((row) => [row.kind, row.title, row.detail, row.state, row.ms]),
    [
      ["you", "You", "Fix the bug", "info", undefined],
      ["model", "m", "", "ok", 3000],
      ["tool", "bash", "npm test", "failed", 8000],
      ["tool", "read", "a.ts", "ok", 1000],
      ["approval", "bash", "npm test", "ok", 5000],
      ["model", "m", "", "ok", 5000],
      ["tool", "write", "b.ts", "denied", 0],
      ["end", "Finished", "", "ok", undefined],
    ],
  );
  assert.equal(rows[1].estimated, true);
  assert.equal(rows[6].output, "not approved");
  assert.equal(dropped, 0);
  assert.deepEqual(
    { ...totals, costUsd: totals.costUsd.toFixed(2) },
    { tools: 3, failed: 1, approvals: 1, modelCalls: 2, inputTokens: 300, outputTokens: 50, costUsd: "0.03", modelMs: 8000, toolMs: 9000 },
  );
});

test("very long sessions keep full totals but only the newest rows", () => {
  const many = Array.from({ length: 700 }, (_, i) => [at(i, "tool.requested", { id: `t${i}`, name: "read", arguments: { path: `${i}` } }), at(i, "tool.finished", { id: `t${i}`, name: "read", ok: true, output: "x" })]).flat();
  const { rows, totals, dropped } = traceOf(many, false);
  assert.deepEqual([rows.length, dropped, totals.tools, rows.at(-1)!.detail, rows[0].output], [600, 100, 700, "699", "x"]);
});

test("work that never finished is shown as stopped, or as waiting while the run is alive", () => {
  const cut = run.slice(0, 6);
  assert.deepEqual(traceOf(cut, false).rows.filter((row) => row.state === "stopped").map((row) => row.title), ["bash", "bash"]);
  assert.deepEqual(traceOf(cut, true).rows.filter((row) => row.state === "waiting").map((row) => row.kind), ["tool", "approval"]);
});
