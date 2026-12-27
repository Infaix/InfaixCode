import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { gateDbPath, ensureDir, deleteSecret, clearProviderKeyInFile } from "#platform";
import { ApiError, ErrorCodes, ulid } from "#contracts";
import { levelsFor } from "./effort.ts";
import type { ProviderModel } from "./providers.ts";

export interface ProviderRow {
  id: string;
  kind: string;
  name: string;
  base_url: string;
  key_ref: string | null;
  created_at: string;
  /** 1 when the user confirmed a plan. Never set by a sync. */
  plan: number;
}

export interface ModelRow {
  provider_id: string;
  model: string;
  price_in: number | null;
  price_out: number | null;
  free: number;
  classification: string;
  verified_at: string | null;
  updated_at: string | null;
  context_tokens: number | null;
  /** 1 when the model reads pictures, 0 when it does not, null when the provider does not say. */
  sees: number | null;
  /** Levels of thinking as JSON, the provider's default, and what the user chose. */
  efforts: string | null;
  effort_default: string | null;
  effort: string | null;
}

export interface RouteRow extends ModelRow {
  kind: string;
  name: string;
  base_url: string;
  key_ref: string | null;
  plan: number;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS providers (
  id TEXT PRIMARY KEY, kind TEXT NOT NULL, name TEXT NOT NULL, base_url TEXT NOT NULL DEFAULT '',
  key_ref TEXT, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS models (
  provider_id TEXT NOT NULL, model TEXT NOT NULL, price_in REAL, price_out REAL,
  free INTEGER NOT NULL DEFAULT 0, classification TEXT NOT NULL DEFAULT 'unclassified',
  verified_at TEXT, updated_at TEXT, PRIMARY KEY (provider_id, model)
);
CREATE TABLE IF NOT EXISTS route_tokens (
  token TEXT PRIMARY KEY, session_id TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS session_roots (
  session_id TEXT PRIMARY KEY, root_id TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS usage (
  id TEXT PRIMARY KEY, ts TEXT NOT NULL, session_id TEXT, provider TEXT, model TEXT,
  input_tokens INTEGER, output_tokens INTEGER, cost_usd REAL, estimated INTEGER
);
CREATE INDEX IF NOT EXISTS usage_ts ON usage (ts);
CREATE INDEX IF NOT EXISTS usage_session ON usage (session_id);
CREATE TABLE IF NOT EXISTS reservations (
  id TEXT PRIMARY KEY, session_id TEXT, model TEXT, est_cost REAL, created_at TEXT
);
CREATE TABLE IF NOT EXISTS grants (
  id TEXT PRIMARY KEY, scope_json TEXT, routes_json TEXT, max_usd REAL, used_usd REAL,
  expires_at TEXT, evidence_json TEXT, created_at TEXT
);
`;

export function openGateDb(file: string = gateDbPath()): DatabaseSync {
  if (file !== ":memory:") ensureDir(path.dirname(file));
  const db = new DatabaseSync(file);
  db.exec("PRAGMA journal_mode=WAL");
  db.exec("PRAGMA busy_timeout=5000");
  db.exec(SCHEMA);
  // Forward-only column add for existing gate DBs: per-route USD cap (subagent budget slices, HF-08).
  const routeCols = db.prepare("PRAGMA table_info(route_tokens)").all() as Array<{ name: string }>;
  if (!routeCols.some((c) => c.name === "budget_usd")) db.exec("ALTER TABLE route_tokens ADD COLUMN budget_usd REAL");
  const reservationCols = db.prepare("PRAGMA table_info(reservations)").all() as Array<{ name: string }>;
  if (!reservationCols.some((c) => c.name === "grant_id")) db.exec("ALTER TABLE reservations ADD COLUMN grant_id TEXT");
  if (!reservationCols.some((c) => c.name === "pid")) db.exec("ALTER TABLE reservations ADD COLUMN pid INTEGER");
  const modelCols = db.prepare("PRAGMA table_info(models)").all() as Array<{ name: string }>;
  if (!modelCols.some((c) => c.name === "context_tokens")) {
    // Old rows have no size yet. Without a date they count as stale, so the next automatic sync fills them in.
    db.exec("ALTER TABLE models ADD COLUMN context_tokens INTEGER");
    db.exec("UPDATE models SET updated_at = NULL");
  }
  if (!modelCols.some((c) => c.name === "sees")) {
    // Same as the size above: old rows count as stale, so the next sync says whether they see pictures.
    db.exec("ALTER TABLE models ADD COLUMN sees INTEGER");
    db.exec("UPDATE models SET updated_at = NULL");
  }
  if (!modelCols.some((c) => c.name === "efforts")) {
    for (const column of ["efforts", "effort_default", "effort"]) db.exec(`ALTER TABLE models ADD COLUMN ${column} TEXT`);
    db.exec("UPDATE models SET updated_at = NULL");
  }
  const usageCols = db.prepare("PRAGMA table_info(usage)").all() as Array<{ name: string }>;
  // How much of the input came from the provider's cache. Not known for older rows.
  if (!usageCols.some((c) => c.name === "cached_tokens")) db.exec("ALTER TABLE usage ADD COLUMN cached_tokens INTEGER");
  const providerCols = db.prepare("PRAGMA table_info(providers)").all() as Array<{ name: string }>;
  if (!providerCols.some((c) => c.name === "plan")) db.exec("ALTER TABLE providers ADD COLUMN plan INTEGER NOT NULL DEFAULT 0");
  seedEcho(db);
  return db;
}

function seedEcho(db: DatabaseSync): void {
  const existing = db.prepare("SELECT COUNT(*) AS count FROM providers").get() as { count: number };
  if (existing.count > 0) return;
  const now = new Date().toISOString();
  db.prepare("INSERT INTO providers (id, kind, name, base_url, key_ref, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(
    "echo",
    "echo",
    "Echo (offline demo)",
    "",
    null,
    now,
  );
  db.prepare(
    "INSERT INTO models (provider_id, model, price_in, price_out, free, classification, verified_at, updated_at, sees) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run("echo", "echo", 0, 0, 1, "local", now, now, 1);
}

export function listProviders(db: DatabaseSync): ProviderRow[] {
  return db.prepare("SELECT * FROM providers ORDER BY created_at ASC").all() as unknown as ProviderRow[];
}

export function getProvider(db: DatabaseSync, id: string): ProviderRow | undefined {
  return db.prepare("SELECT * FROM providers WHERE id = ?").get(id) as unknown as ProviderRow | undefined;
}

/** Oldest `created_at` wins if duplicate kinds exist. */
export function findProviderByKind(db: DatabaseSync, kind: string): ProviderRow | undefined {
  return db.prepare("SELECT * FROM providers WHERE kind = ? ORDER BY created_at ASC LIMIT 1").get(kind) as unknown as
    | ProviderRow
    | undefined;
}

export function updateProviderKeyRef(db: DatabaseSync, id: string, keyRef: string | null): void {
  db.prepare("UPDATE providers SET key_ref = ? WHERE id = ?").run(keyRef, id);
}

export function addProvider(
  db: DatabaseSync,
  input: { kind: string; name?: string; baseUrl: string; keyRef?: string | null },
): ProviderRow {
  const provider: ProviderRow = {
    id: ulid(),
    kind: input.kind,
    name: input.name ?? input.kind,
    base_url: input.baseUrl,
    key_ref: input.keyRef ?? null,
    created_at: new Date().toISOString(),
    plan: 0,
  };
  db.prepare("INSERT INTO providers (id, kind, name, base_url, key_ref, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(
    provider.id,
    provider.kind,
    provider.name,
    provider.base_url,
    provider.key_ref,
    provider.created_at,
  );
  return provider;
}

export function deleteProvider(db: DatabaseSync, id: string): void {
  const provider = getProvider(db, id);
  if (provider?.key_ref) {
    deleteSecret(provider.key_ref);
  }
  db.prepare("DELETE FROM models WHERE provider_id = ?").run(id);
  db.prepare("DELETE FROM providers WHERE id = ?").run(id);
  // The keys file holds one line per kind, shared by every provider of that kind.
  // Clear it only when the last provider of the kind is gone, so the gate cannot fall back to it.
  if (provider && !db.prepare("SELECT 1 FROM providers WHERE kind = ? LIMIT 1").get(provider.kind)) {
    clearProviderKeyInFile(provider.kind);
  }
}

export function upsertModels(db: DatabaseSync, providerId: string, models: ProviderModel[]): number {
  const now = new Date().toISOString();
  const statement = db.prepare(
    "INSERT INTO models (provider_id, model, price_in, price_out, free, classification, verified_at, updated_at, context_tokens, efforts, effort_default, sees) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
      "ON CONFLICT(provider_id, model) DO UPDATE SET price_in=excluded.price_in, price_out=excluded.price_out, free=excluded.free, classification=excluded.classification, verified_at=excluded.verified_at, updated_at=excluded.updated_at, context_tokens=excluded.context_tokens, efforts=excluded.efforts, effort_default=excluded.effort_default, sees=excluded.sees",
  );
  db.exec("BEGIN");
  try {
    for (const model of models) {
      statement.run(providerId, model.model, model.priceIn, model.priceOut, model.free ? 1 : 0, model.classification, now, now, model.contextTokens ?? null, model.efforts ? JSON.stringify(model.efforts) : null, model.effortDefault ?? null, model.sees === undefined ? null : model.sees ? 1 : 0);
    }
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
  return models.length;
}

export function listModels(db: DatabaseSync): Array<ModelRow & { kind: string; provider_name: string }> {
  return db
    .prepare(
      "SELECT m.*, p.kind AS kind, p.name AS provider_name FROM models m JOIN providers p ON p.id = m.provider_id ORDER BY p.kind, m.model",
    )
    .all() as unknown as Array<ModelRow & { kind: string; provider_name: string }>;
}

export function resolveRoute(db: DatabaseSync, model: string): RouteRow | undefined {
  const rows = db
    .prepare("SELECT m.*, p.kind AS kind, p.name AS name, p.base_url AS base_url, p.key_ref AS key_ref, p.plan AS plan FROM models m JOIN providers p ON p.id = m.provider_id")
    .all() as unknown as RouteRow[];
  if (model.includes("/")) {
    const slash = model.indexOf("/");
    const head = model.slice(0, slash);
    const name = model.slice(slash + 1);
    return (
      rows.find((row) => row.model === name && (row.provider_id === head || row.kind === head || row.name === head)) ??
      rows.find((row) => `${row.kind}/${row.model}` === model)
    );
  }
  return rows.find((row) => row.model === model) ?? rows.find((row) => `${row.kind}/${row.model}` === model);
}

/** Null goes back to the provider's own default. */
export function setEffort(db: DatabaseSync, model: string, level: string | null): void {
  const route = resolveRoute(db, model);
  if (!route) throw new ApiError(ErrorCodes.NOT_FOUND, `unknown model '${model}'`, 404);
  if (level !== null && !levelsFor(db, route).efforts?.includes(level)) throw new ApiError(ErrorCodes.BAD_REQUEST, "this model does not have that level");
  db.prepare("UPDATE models SET effort = ? WHERE provider_id = ? AND model = ?").run(level, route.provider_id, route.model);
}

/**
 * Context window of a model in tokens, or undefined when nobody says. DeepSeek and OpenAI do not list sizes themselves,
 * so theirs are looked up in the OpenRouter list when that has been synced.
 */
export function contextTokensFor(db: DatabaseSync, model: string): number | undefined {
  const route = resolveRoute(db, model);
  if (!route) return undefined;
  if (route.context_tokens) return route.context_tokens;
  if (route.kind !== "deepseek" && route.kind !== "openai") return undefined;
  const same = db
    .prepare("SELECT m.context_tokens AS size FROM models m JOIN providers p ON p.id = m.provider_id WHERE p.kind = 'openrouter' AND m.model = ? AND m.context_tokens IS NOT NULL")
    .get(`${route.kind}/${route.model}`) as { size: number } | undefined;
  // 128k is the smallest window DeepSeek's own API has served since its V3 models.
  return same?.size ?? (route.kind === "deepseek" ? 128_000 : undefined);
}

/** `parentSessionId` is the session that started this one as a subagent; both then share the parent's session cap. */
export function createRouteToken(db: DatabaseSync, sessionId: string, token: string, budgetUsd?: number, parentSessionId?: string): void {
  if (parentSessionId && parentSessionId !== sessionId) {
    const parent = db.prepare("SELECT root_id FROM session_roots WHERE session_id = ?").get(parentSessionId) as { root_id: string } | undefined;
    // Kept after the run ends: what a subagent spent still counts.
    db.prepare("INSERT OR IGNORE INTO session_roots (session_id, root_id) VALUES (?, ?)").run(sessionId, parent?.root_id ?? parentSessionId);
  }
  db.prepare("INSERT INTO route_tokens (token, session_id, created_at, budget_usd) VALUES (?, ?, ?, ?)").run(
    token,
    sessionId,
    new Date().toISOString(),
    budgetUsd ?? null,
  );
}

export function lookupRouteToken(db: DatabaseSync, token: string): { session_id: string; budget_usd: number | null } | undefined {
  // Tokens are revoked when a run ends. The age limit covers runs that never got to do so (crash, shutdown).
  const oldest = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  return db.prepare("SELECT session_id, budget_usd FROM route_tokens WHERE token = ? AND created_at > ?").get(token, oldest) as
    | { session_id: string; budget_usd: number | null }
    | undefined;
}

export function revokeRouteToken(db: DatabaseSync, token: string): void {
  db.prepare("DELETE FROM route_tokens WHERE token = ?").run(token);
}

export function listUsage(db: DatabaseSync, sessionId?: string): unknown[] {
  return sessionId
    ? db.prepare("SELECT * FROM usage WHERE session_id = ? ORDER BY ts DESC LIMIT 500").all(sessionId)
    : db.prepare("SELECT * FROM usage ORDER BY ts DESC LIMIT 500").all();
}

export interface UsagePeriod {
  requests: number;
  inputTokens: number;
  outputTokens: number;
  tokens: number;
  costUsd: number;
}

export interface UsageSummary {
  today: UsagePeriod;
  week: UsagePeriod;
  month: UsagePeriod;
  all: UsagePeriod;
  recent: unknown[];
  generatedAt: string;
  weekStartsOn: "monday";
}

function emptyPeriod(): UsagePeriod {
  return { requests: 0, inputTokens: 0, outputTokens: 0, tokens: 0, costUsd: 0 };
}

/** Local calendar bounds. Week starts Monday. Returned as ISO strings for the UTC `ts` column. */
export function periodStarts(now = new Date()): { today: string; week: string; month: string } {
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const week = new Date(today);
  const dow = today.getDay();
  week.setDate(today.getDate() - (dow === 0 ? 6 : dow - 1));
  const month = new Date(now.getFullYear(), now.getMonth(), 1);
  return { today: today.toISOString(), week: week.toISOString(), month: month.toISOString() };
}

function sumSince(db: DatabaseSync, iso: string): UsagePeriod {
  const row = db
    .prepare(
      `SELECT COUNT(*) AS requests,
              COALESCE(SUM(input_tokens), 0) AS inputTokens,
              COALESCE(SUM(output_tokens), 0) AS outputTokens,
              COALESCE(SUM(cost_usd), 0) AS costUsd
       FROM usage WHERE ts >= ?`,
    )
    .get(iso) as { requests: number; inputTokens: number; outputTokens: number; costUsd: number } | undefined;
  if (!row) return emptyPeriod();
  const inputTokens = Number(row.inputTokens) || 0;
  const outputTokens = Number(row.outputTokens) || 0;
  return {
    requests: Number(row.requests) || 0,
    inputTokens,
    outputTokens,
    tokens: inputTokens + outputTokens,
    costUsd: Number(row.costUsd) || 0,
  };
}

export function summarizeUsage(db: DatabaseSync, now = new Date()): UsageSummary {
  const starts = periodStarts(now);
  return {
    today: sumSince(db, starts.today),
    week: sumSince(db, starts.week),
    month: sumSince(db, starts.month),
    all: sumSince(db, "1970-01-01T00:00:00.000Z"),
    recent: listUsage(db),
    generatedAt: now.toISOString(),
    weekStartsOn: "monday",
  };
}

export interface UsageReport {
  /** The last 30 days that had any use, newest first. Days are UTC, like the daily cap. */
  days: Array<{ day: string; tokens: number; costUsd: number; requests: number }>;
  /** The same 30 days by model, most expensive first. */
  models: Array<{ provider: string; model: string; tokens: number; costUsd: number; requests: number }>;
}

export function reportUsage(db: DatabaseSync, now = new Date()): UsageReport {
  const since = new Date(now.getTime() - 30 * 86_400_000).toISOString();
  const sums = "COALESCE(SUM(input_tokens), 0) + COALESCE(SUM(output_tokens), 0) AS tokens, COALESCE(SUM(cost_usd), 0) AS costUsd, COUNT(*) AS requests";
  return {
    days: db.prepare(`SELECT substr(ts, 1, 10) AS day, ${sums} FROM usage WHERE ts >= ? GROUP BY day ORDER BY day DESC`).all(since) as unknown as UsageReport["days"],
    models: db.prepare(`SELECT COALESCE(provider, '') AS provider, COALESCE(model, '') AS model, ${sums} FROM usage WHERE ts >= ? GROUP BY provider, model ORDER BY costUsd DESC, tokens DESC LIMIT 25`).all(since) as unknown as UsageReport["models"],
  };
}

/** Everything that was ever used, added up per half hour and model. For the Stats page. */
export function bucketUsage(db: DatabaseSync) {
  return db
    .prepare(
      `SELECT CAST(strftime('%s', ts) AS INTEGER) / 1800 AS slot, COALESCE(provider, '') AS provider, COALESCE(model, '') AS model, COUNT(*) AS requests,
       COALESCE(SUM(input_tokens), 0) AS input, COALESCE(SUM(cached_tokens), 0) AS cached, COALESCE(SUM(output_tokens), 0) AS output,
       COALESCE(SUM(CASE WHEN estimated = 1 THEN COALESCE(input_tokens, 0) + COALESCE(output_tokens, 0) ELSE 0 END), 0) AS estimated
       FROM usage GROUP BY slot, provider, model`,
    )
    .all();
}

export interface StoredGrant {
  id: string;
  routes: Array<{ provider?: string; model: string }>;
  maxUsd: number;
  usedUsd: number;
  expiresAt: string;
}

export function listGrants(db: DatabaseSync): StoredGrant[] {
  const rows = db.prepare("SELECT * FROM grants WHERE expires_at > ?").all(new Date().toISOString()) as unknown as Array<{
    id: string;
    routes_json: string;
    max_usd: number;
    used_usd: number;
    expires_at: string;
  }>;
  return rows.map((row) => ({
    id: row.id,
    routes: JSON.parse(row.routes_json) as Array<{ provider?: string; model: string }>,
    maxUsd: row.max_usd,
    usedUsd: row.used_usd,
    expiresAt: row.expires_at,
  }));
}

/** Grants as the spend check must see them: requests still running count as used, so parallel ones cannot overspend. */
export function grantsWithPending(db: DatabaseSync): StoredGrant[] {
  const pending = db.prepare("SELECT COALESCE(SUM(est_cost), 0) AS usd FROM reservations WHERE grant_id = ?");
  return listGrants(db).map((grant) => ({ ...grant, usedUsd: grant.usedUsd + (pending.get(grant.id) as { usd: number }).usd }));
}

export function createGrant(
  db: DatabaseSync,
  input: { routes: Array<{ provider?: string; model: string }>; maxUsd: number; expiresAt: string; evidence?: unknown },
): StoredGrant {
  const grant: StoredGrant = {
    id: ulid(),
    routes: input.routes,
    maxUsd: input.maxUsd,
    usedUsd: 0,
    expiresAt: input.expiresAt,
  };
  db.prepare(
    "INSERT INTO grants (id, scope_json, routes_json, max_usd, used_usd, expires_at, evidence_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(
    grant.id,
    JSON.stringify({ kind: "session" }),
    JSON.stringify(grant.routes),
    grant.maxUsd,
    0,
    grant.expiresAt,
    JSON.stringify(input.evidence ?? {}),
    new Date().toISOString(),
  );
  return grant;
}
