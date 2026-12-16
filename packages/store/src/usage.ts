import type { UsageView } from "#contracts";
import type { Db } from "./db.ts";

interface UsageRow {
  request_id: string;
  ts: string;
  session_id: string | null;
  provider: string;
  model: string;
  input_tokens: number;
  output_tokens: number;
  est_cost_usd: number;
  reported_cost_usd: number | null;
}

export function mirrorUsage(
  db: Db,
  usage: {
    id: string;
    ts: string;
    sessionId?: string;
    provider: string;
    model: string;
    inputTokens: number;
    outputTokens: number;
    costUsd: number;
    estimated: boolean;
  },
): void {
  db.prepare(
    "INSERT INTO usage_mirror (request_id, ts, session_id, provider, model, input_tokens, output_tokens, est_cost_usd, reported_cost_usd) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(request_id) DO NOTHING",
  ).run(
    usage.id,
    usage.ts,
    usage.sessionId ?? null,
    usage.provider,
    usage.model,
    usage.inputTokens,
    usage.outputTokens,
    usage.costUsd,
    usage.estimated ? null : usage.costUsd,
  );
}

export function listUsage(db: Db, limit = 200): UsageView[] {
  const rows = db.prepare("SELECT * FROM usage_mirror ORDER BY ts DESC LIMIT ?").all(limit) as unknown as UsageRow[];
  return rows.map((row) => ({
    id: row.request_id,
    ts: row.ts,
    sessionId: row.session_id,
    provider: row.provider,
    model: row.model,
    inputTokens: row.input_tokens,
    outputTokens: row.output_tokens,
    costUsd: row.est_cost_usd,
    estimated: row.reported_cost_usd === null,
  }));
}
