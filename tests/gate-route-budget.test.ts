import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { evaluateEligibility } from "../apps/gate/src/eligibility.ts";
import { createGrant, grantsWithPending, openGateDb, createRouteToken, lookupRouteToken, revokeRouteToken } from "../apps/gate/src/registry.ts";
import { checkBudget, recordUsage, release, reserve, settleUnfinished } from "../apps/gate/src/ledger.ts";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { policyPath } from "../packages/platform/src/index.ts";

function withPolicy(caps: { maxUsdPerSession: number; maxUsdPerDay: number }, body: () => void): void {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ix-policy-"));
  const before = process.env.INFAIX_HOME;
  process.env.INFAIX_HOME = home;
  try {
    fs.mkdirSync(path.dirname(policyPath()), { recursive: true });
    fs.writeFileSync(policyPath(), JSON.stringify({ allowPaid: true, ...caps }));
    body();
  } finally {
    if (before === undefined) delete process.env.INFAIX_HOME;
    else process.env.INFAIX_HOME = before;
    fs.rmSync(home, { recursive: true, force: true });
  }
}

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

  it("counts pending requests of other sessions towards the daily cap", () => {
    withPolicy({ maxUsdPerSession: 1, maxUsdPerDay: 1 }, () => {
      const db = openGateDb(":memory:");
      assert.equal(checkBudget(db, "b", 0.6).allowed, true);
      reserve(db, "r1", "a", "m", 0.6);
      assert.match((checkBudget(db, "b", 0.6) as { reason: string }).reason, /daily budget/);
    });
  });

  it("counts a session and all its subagents towards one session cap", () => {
    withPolicy({ maxUsdPerSession: 1, maxUsdPerDay: 100 }, () => {
      const db = openGateDb(":memory:");
      createRouteToken(db, "parent", "t0");
      createRouteToken(db, "child-1", "t1", 0.5, "parent");
      createRouteToken(db, "child-2", "t2", 0.5, "parent");
      createRouteToken(db, "grandchild", "t3", 0.5, "child-1");
      const spend = (id: string, sessionId: string, costUsd: number) =>
        recordUsage(db, { id, sessionId, provider: "p", model: "m", inputTokens: 1, outputTokens: 1, costUsd, estimated: false });
      spend("u1", "child-1", 0.4);
      revokeRouteToken(db, "t1");
      reserve(db, "r1", "grandchild", "m", 0.3);
      for (const id of ["parent", "child-2", "grandchild"]) {
        assert.equal(checkBudget(db, id, 0.25).allowed, true, id);
        assert.match((checkBudget(db, id, 0.35) as { reason: string }).reason, /session budget/, id);
      }
      spend("u2", "parent", 0.3);
      assert.equal(checkBudget(db, "child-2", 0.1, 0.5).allowed, false, "a child cannot spend what the parent has used up");
      assert.equal(checkBudget(db, "unrelated", 0.9).allowed, true);
    });
  });

  it("counts running requests against their grant until they finish", () => {
    const db = openGateDb(":memory:");
    const grant = createGrant(db, { routes: [{ model: "m" }], maxUsd: 1, expiresAt: new Date(Date.now() + 60_000).toISOString() });
    const now = new Date().toISOString();
    const route = { providerId: "p", providerKind: "k", model: "m", priceIn: 1, priceOut: 1, free: false, classification: "paid", verifiedAt: now, local: false };
    const allowed = () =>
      evaluateEligibility(route, { now: Date.now(), freeVerifyTtlMs: 1e6, priceTtlMs: 1e6, estimatedCostUsd: 0.6, grants: grantsWithPending(db) }).allowed;
    assert.equal(allowed(), true);
    reserve(db, "r1", "a", "m", 0.6, grant.id);
    assert.equal(allowed(), false);
    release(db, "r1");
    assert.equal(allowed(), true);
  });

  it("still counts a request that started before midnight", () => {
    withPolicy({ maxUsdPerSession: 5, maxUsdPerDay: 1 }, () => {
      const db = openGateDb(":memory:");
      reserve(db, "r1", "a", "m", 0.6);
      db.prepare("UPDATE reservations SET created_at = ?").run(new Date(Date.now() - 24 * 3_600_000).toISOString());
      assert.equal(checkBudget(db, "b", 0.6).allowed, false);
    });
  });

  it("books what a crashed gate left unfinished, once", () => {
    const db = openGateDb(":memory:");
    const grant = createGrant(db, { routes: [{ model: "m" }], maxUsd: 1, expiresAt: new Date(Date.now() + 60_000).toISOString() });
    reserve(db, "lost", "s", "m", 0.2, grant.id);
    reserve(db, "booked", "s", "m", 0.3, grant.id);
    recordUsage(db, { id: "booked", sessionId: "s", provider: "p", model: "m", inputTokens: 1, outputTokens: 1, costUsd: 0.1, estimated: false });
    assert.equal(settleUnfinished(db), 2);
    assert.equal(settleUnfinished(db), 0);
    const spent = db.prepare("SELECT SUM(cost_usd) AS usd, COUNT(*) AS n FROM usage").get() as { usd: number; n: number };
    assert.equal(spent.n, 2);
    assert.ok(Math.abs(spent.usd - 0.3) < 1e-9);
    assert.ok(Math.abs(grantsWithPending(db)[0].usedUsd - 0.2) < 1e-9);
  });

  it("books a crashed request today and leaves another running gate's requests alone", () => {
    withPolicy({ maxUsdPerSession: 5, maxUsdPerDay: 1 }, () => {
      const db = openGateDb(":memory:");
      reserve(db, "yesterday", "a", "m", 0.6);
      db.prepare("UPDATE reservations SET created_at = ?").run(new Date(Date.now() - 24 * 3_600_000).toISOString());
      reserve(db, "other-gate", "a", "m", 0.1);
      // The parent process stands in for a second gate: alive, and not this one.
      db.prepare("UPDATE reservations SET pid = ? WHERE id = 'other-gate'").run(process.ppid);
      assert.equal(settleUnfinished(db), 1);
      reserve(db, "mine", "a", "m", 0);
      assert.equal(settleUnfinished(db, true), 0, "a running gate never books its own live requests");
      release(db, "mine");
      assert.equal((db.prepare("SELECT id FROM reservations").get() as { id: string }).id, "other-gate");
      assert.equal(checkBudget(db, "b", 0.35).allowed, false);
    });
  });

  it("upgrades a gate database from before these columns existed", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ix-old-db-"));
    try {
      const file = path.join(dir, "gate.db");
      const old = openGateDb(file);
      for (const column of ["reservations DROP COLUMN grant_id", "models DROP COLUMN context_tokens"]) old.exec(`ALTER TABLE ${column}`);
      old.exec("DROP TABLE session_roots");
      old.close();
      const db = openGateDb(file);
      createRouteToken(db, "c", "t", 0.5, "p");
      reserve(db, "r", "c", "m", 0, "g");
      assert.equal(settleUnfinished(db), 1);
      db.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("route tokens stop working after a day", () => {
    const db = openGateDb(":memory:");
    createRouteToken(db, "s", "old");
    db.prepare("UPDATE route_tokens SET created_at = ?").run(new Date(Date.now() - 25 * 3_600_000).toISOString());
    assert.equal(lookupRouteToken(db, "old"), undefined);
  });

  it("uncapped routes are unaffected and free requests always pass", () => {
    const db = openGateDb(":memory:");
    createRouteToken(db, "s", "tok2");
    assert.equal(lookupRouteToken(db, "tok2")!.budget_usd, null);
    assert.equal(checkBudget(db, "s", 0, 0).allowed, true);
  });
});
