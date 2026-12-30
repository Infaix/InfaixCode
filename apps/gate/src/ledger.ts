import { periodStarts } from "./registry.ts";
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
  const said = readJson<Partial<Record<keyof BudgetPolicy, unknown>>>(policyPath()) ?? {};
  // People edit this file. A limit such as "50 USD" is no number, and nothing is ever more than that: it counts as 0.
  const limit = (value: unknown) => (typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0);
  return { ...DEFAULT_POLICY, allowPaid: said.allowPaid === true, maxUsdPerSession: limit(said.maxUsdPerSession), maxUsdPerDay: limit(said.maxUsdPerDay) };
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
    // Your day, the same one the app shows as "today".
    const daySpent = sum(db, "SELECT SUM(cost_usd) AS value FROM usage WHERE ts >= ?", periodStarts().today);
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
  db.prepare("INSERT INTO reservations (id, session_id, model, est_cost, created_at, grant_id, pid) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
    id,
    sessionId,
    model,
    estimatedUsd,
    new Date().toISOString(),
    grantId ?? null,
    process.pid,
  );
}

const ABANDONED_MS = 60 * 60 * 1000;

/** True while another gate on the same database (a second port) may still be running this request. */
function ownedByLiveGate(pid: number | null, createdAt: string): boolean {
  // The age limit covers a process id that another program has reused.
  if (!pid || Date.now() - Date.parse(createdAt) > ABANDONED_MS) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Books requests that a crashed gate left unfinished. The provider may have billed them, so they count at their
 * estimate instead of being forgotten. Requests of another gate that is still alive are left alone. At start this gate has run nothing yet, so
 * a row with its process id is a reused id; later on (`running`) such rows are its own live requests.
 */
export function settleUnfinished(db: DatabaseSync, running = false): number {
  const pending = db.prepare("SELECT id, session_id, model, est_cost, created_at, grant_id, pid FROM reservations").all() as Array<{
    id: string; session_id: string; model: string; est_cost: number; created_at: string; grant_id: string | null; pid: number | null;
  }>;
  const rows = pending.filter((row) => (row.pid === process.pid ? !running : !ownedByLiveGate(row.pid, row.created_at)));
  // Booked today, like any request that finishes now: a request from before midnight must stay in today's cap.
  const now = new Date().toISOString();
  db.exec("BEGIN");
  try {
    for (const row of rows) {
      // Ignored when the crash came after the usage was booked but before the reservation was cleared.
      const booked = db
        .prepare("INSERT OR IGNORE INTO usage (id, ts, session_id, provider, model, input_tokens, output_tokens, cost_usd, estimated) VALUES (?, ?, ?, 'unknown', ?, 0, 0, ?, 1)")
        .run(row.id, now, row.session_id, row.model, row.est_cost);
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
    cachedTokens?: number;
  },
): void {
  db.prepare(
    "INSERT INTO usage (id, ts, session_id, provider, model, input_tokens, output_tokens, cost_usd, estimated, cached_tokens) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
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
    usage.cachedTokens ?? null,
  );
}

// Grant tracking
export function incrementGrantUsage(db: DatabaseSync, grantId: string, amount: number): void {
  db.prepare("UPDATE grants SET used_usd = used_usd + ? WHERE id = ?").run(amount, grantId);
}

export function getGrant(db: DatabaseSync, grantId: string): { id: string; max_usd: number; used_usd: number; expires_at: string } | undefined {
  return db.prepare("SELECT id, max_usd, used_usd, expires_at FROM grants WHERE id = ?").get(grantId) as { id: string; max_usd: number; used_usd: number; expires_at: string } | undefined;
}
