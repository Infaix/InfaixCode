import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { openGateDb, createRouteToken, lookupRouteToken } from "../apps/gate/src/registry.ts";
import { checkBudget } from "../apps/gate/src/ledger.ts";

describe("gate per-route budget slice (HF-08)", () => {
  it("stores the cap and denies a request that would exceed it", () => {
    const db = openGateDb(":memory:");
    createRouteToken(db, "child-session", "tok", 0.01);
    const route = lookupRouteToken(db, "tok")!;
    assert.equal(route.budget_usd, 0.01);
    db.prepare("INSERT INTO usage (id, ts, session_id, provider, model, input_tokens, output_tokens, cost_usd, estimated) VALUES ('u1', ?, 'child-session', 'p', 'm', 1, 1, 0.009, 0)").run(new Date().toISOString());
    const verdict = checkBudget(db, route.session_id, 0.002, route.budget_usd);
    assert.equal(verdict.allowed, false);
    assert.match((verdict as { reason: string }).reason, /route budget slice/);
  });

  it("uncapped routes are unaffected and free requests always pass", () => {
    const db = openGateDb(":memory:");
    createRouteToken(db, "s", "tok2");
    assert.equal(lookupRouteToken(db, "tok2")!.budget_usd, null);
    assert.equal(checkBudget(db, "s", 0, 0).allowed, true);
  });
});
