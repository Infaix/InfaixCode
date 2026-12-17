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
    const dayReserved = sum(db, "SELECT SUM(est_cost) AS value FROM reservations WHERE session_id = ?", sessionId);
    if (daySpent + dayReserved + estimatedUsd > policy.maxUsdPerDay) return { allowed: false, reason: "daily budget would be exceeded" };
    const sessionSpent = sum(db, "SELECT SUM(cost_usd) AS value FROM usage WHERE session_id = ?", sessionId);
    const sessionReserved = sum(db, "SELECT SUM(est_cost) AS value FROM reservations WHERE session_id = ?", sessionId);
    if (sessionSpent + sessionReserved + estimatedUsd > policy.maxUsdPerSession) return { allowed: false, reason: "session budget would be exceeded" };
  }
  return { allowed: true };
}

export function reserve(db: DatabaseSync, id: string, sessionId: string, model: string, estimatedUsd: number): void {
  db.prepare("INSERT INTO reservations (id, session_id, model, est_cost, created_at) VALUES (?, ?, ?, ?, ?)").run(
    id,
    sessionId,
    model,
    estimatedUsd,
    new Date().toISOString(),
  );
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
