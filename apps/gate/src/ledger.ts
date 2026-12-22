import { policyPath, readJson } from "#platform";
import type { DatabaseSync } from "node:sqlite";

export interface BudgetPolicy {
  allowPaid: boolean;
  maxUsdPerSession: number;
  maxUsdPerDay: number;
}

const DEFAULT_POLICY: BudgetPolicy = { allowPaid: false, maxUsdPerSession: 0, maxUsdPerDay: 0 };

// shortcut: JSON policy instead of YAML; the gate is the only writer of spend state either way.
export function loadPolicy(): BudgetPolicy {
  return { ...DEFAULT_POLICY, ...(readJson<Partial<BudgetPolicy>>(policyPath()) ?? {}) };
}

function sum(db: DatabaseSync, sql: string, ...params: Array<string | number>): number {
  const row = db.prepare(sql).get(...params) as { value: number | null } | undefined;
  return Number(row?.value ?? 0);
}

export function checkBudget(
  db: DatabaseSync,
  sessionId: string,
  estimatedUsd: number,
  routeBudgetUsd?: number | null,
): { allowed: true } | { allowed: false; reason: string } {
  const policy = loadPolicy();
  if (estimatedUsd > 0) {
    // A capped route (subagent budget slice) is checked against its own session's spend first; it can only tighten.
    if (typeof routeBudgetUsd === "number") {
      const spent = sum(db, "SELECT SUM(cost_usd) AS value FROM usage WHERE session_id = ?", sessionId);
      const reserved = sum(db, "SELECT SUM(est_cost) AS value FROM reservations WHERE session_id = ?", sessionId);
      if (spent + reserved + estimatedUsd > routeBudgetUsd) return { allowed: false, reason: "route budget slice would be exceeded" };
    }
    if (!policy.allowPaid) return { allowed: false, reason: "paid use is disabled in policy.json" };
    const today = new Date().toISOString().slice(0, 10);
    const daySpent = sum(db, "SELECT SUM(cost_usd) AS value FROM usage WHERE ts LIKE ?", `${today}%`);
    // Every session's pending requests count: subagents run at the same time in sessions of their own.
    // No date filter: a request that began before midnight is still running and will be booked today.
    const dayReserved = sum(db, "SELECT SUM(est_cost) AS value FROM reservations");
    if (daySpent + dayReserved + estimatedUsd > policy.maxUsdPerDay) return { allowed: false, reason: "daily budget would be exceeded" };
    // The cap covers a session together with every subagent it started, whichever of them is asking.
    const root = (db.prepare("SELECT root_id FROM session_roots WHERE session_id = ?").get(sessionId) as { root_id: string } | undefined)?.root_id ?? sessionId;
    const family = "(session_id = ? OR session_id IN (SELECT session_id FROM session_roots WHERE root_id = ?))";
    const sessionSpent = sum(db, `SELECT SUM(cost_usd) AS value FROM usage WHERE ${family}`, root, root);
    const sessionReserved = sum(db, `SELECT SUM(est_cost) AS value FROM reservations WHERE ${family}`, root, root);
    if (sessionSpent + sessionReserved + estimatedUsd > policy.maxUsdPerSession) return { allowed: false, reason: "session budget would be exceeded" };
  }
  return { allowed: true };
}

export function reserve(db: DatabaseSync, id: string, sessionId: string, model: string, estimatedUsd: number, grantId?: string): void {
  db.prepare("INSERT INTO reservations (id, session_id, model, est_cost, created_at, grant_id) VALUES (?, ?, ?, ?, ?, ?)").run(
    id,
    sessionId,
    model,
    estimatedUsd,
    new Date().toISOString(),
    grantId ?? null,
  );
}

/**
 * Books requests that a crashed gate left unfinished. The provider may have billed them, so they count at their
 * estimate instead of being forgotten. Call once at start, after claiming the port: then nothing can be running.
 */
export function settleUnfinished(db: DatabaseSync): number {
  const rows = db.prepare("SELECT id, session_id, model, est_cost, created_at, grant_id FROM reservations").all() as Array<{
    id: string; session_id: string; model: string; est_cost: number; created_at: string; grant_id: string | null;
  }>;
  db.exec("BEGIN");
  try {
    for (const row of rows) {
      // Ignored when the crash came after the usage was booked but before the reservation was cleared.
      const booked = db
        .prepare("INSERT OR IGNORE INTO usage (id, ts, session_id, provider, model, input_tokens, output_tokens, cost_usd, estimated) VALUES (?, ?, ?, 'unknown', ?, 0, 0, ?, 1)")
        .run(row.id, row.created_at, row.session_id, row.model, row.est_cost);
      if (booked.changes && row.grant_id) incrementGrantUsage(db, row.grant_id, row.est_cost);
      release(db, row.id);
    }
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
  return rows.length;
}

export function release(db: DatabaseSync, id: string): void {
  db.prepare("DELETE FROM reservations WHERE id = ?").run(id);
}

export function recordUsage(
  db: DatabaseSync,
  usage: {
    id: string;
    sessionId: string;
    provider: string;
    model: string;
    inputTokens: number;
    outputTokens: number;
    costUsd: number;
    estimated: boolean;
  },
): void {
  db.prepare(
    "INSERT INTO usage (id, ts, session_id, provider, model, input_tokens, output_tokens, cost_usd, estimated) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(
    usage.id,
    new Date().toISOString(),
    usage.sessionId,
    usage.provider,
    usage.model,
    usage.inputTokens,
    usage.outputTokens,
    usage.costUsd,
    usage.estimated ? 1 : 0,
  );
}

// Grant tracking
export function incrementGrantUsage(db: DatabaseSync, grantId: string, amount: number): void {
  db.prepare("UPDATE grants SET used_usd = used_usd + ? WHERE id = ?").run(amount, grantId);
}

export function getGrant(db: DatabaseSync, grantId: string): { id: string; max_usd: number; used_usd: number; expires_at: string } | undefined {
  return db.prepare("SELECT id, max_usd, used_usd, expires_at FROM grants WHERE id = ?").get(grantId) as { id: string; max_usd: number; used_usd: number; expires_at: string } | undefined;
}
