import type { DatabaseSync } from "node:sqlite";
import { ApiError, ErrorCodes, ulid } from "#contracts";
import { setSecret, writeProviderKeyToFile } from "#platform";
import { redactSecrets } from "#security";
import { FEATURED_PROVIDERS, EXTRA_KINDS, defaultBaseUrl } from "./catalog.ts";
import { resolveProviderKey } from "./credentials.ts";
import { listModels as fetchProviderModels, testAccount } from "./providers.ts";
import type { ProviderRow } from "./registry.ts";
import {
  addProvider,
  findProviderByKind,
  getProvider,
  listProviders,
  updateProviderKeyRef,
  upsertModels,
} from "./registry.ts";

export interface CatalogCard {
  kind: string;
  name: string;
  docsUrl: string;
  keyHint: string;
  needsKey: boolean;
  experimental: boolean;
  configured: boolean;
  hasKey: boolean;
  id: string | null;
  baseUrl: string;
  modelCount: number;
}

export interface ProviderPublicView {
  id: string;
  kind: string;
  name: string;
  baseUrl: string;
  hasKey: boolean;
  createdAt: string;
}

export interface AccountTestResult {
  ok: boolean;
  kind: string;
  modelCount: number;
  models: string[];
  detail: string;
}

export interface SaveProviderKeyResult {
  provider: ProviderPublicView;
  test: AccountTestResult;
  synced: number;
  syncError?: string;
}

function countModels(db: DatabaseSync, providerId: string): number {
  const row = db.prepare("SELECT COUNT(*) AS count FROM models WHERE provider_id = ?").get(providerId) as { count: number };
  return Number(row?.count ?? 0);
}

function hasStoredKey(kind: string, keyRef: string | null | undefined): boolean {
  return Boolean(keyRef) || Boolean(resolveProviderKey(kind, keyRef).value);
}

export function toProviderView(provider: ProviderRow): ProviderPublicView {
  return {
    id: provider.id,
    kind: provider.kind,
    name: provider.name,
    baseUrl: provider.base_url,
    hasKey: hasStoredKey(provider.kind, provider.key_ref),
    createdAt: provider.created_at,
  };
}

function extraCard(db: DatabaseSync, row: ProviderRow): CatalogCard {
  return {
    kind: row.kind,
    name: row.name,
    docsUrl: "",
    keyHint: "",
    needsKey: row.kind !== "echo",
    experimental: false,
    configured: true,
    hasKey: hasStoredKey(row.kind, row.key_ref),
    id: row.id,
    baseUrl: row.base_url || defaultBaseUrl(row.kind),
    modelCount: countModels(db, row.id),
  };
}

export function listCatalog(db: DatabaseSync): CatalogCard[] {
  const catalog = [...FEATURED_PROVIDERS, ...EXTRA_KINDS];
  const catalogKinds = new Set(catalog.map((entry) => entry.kind));
  const cards: CatalogCard[] = [];

  for (const entry of catalog) {
    const row = findProviderByKind(db, entry.kind);
    cards.push({
      kind: entry.kind,
      name: entry.name,
      docsUrl: entry.docsUrl,
      keyHint: entry.keyHint,
      needsKey: entry.needsKey,
      experimental: entry.experimental,
      configured: Boolean(row),
      hasKey: hasStoredKey(entry.kind, row?.key_ref ?? null),
      id: row?.id ?? null,
      baseUrl: row?.base_url || defaultBaseUrl(entry.kind),
      modelCount: row ? countModels(db, row.id) : 0,
    });
  }

  const seenExtra = new Set<string>();
  for (const row of listProviders(db)) {
    if (catalogKinds.has(row.kind) || seenExtra.has(row.kind)) continue;
    seenExtra.add(row.kind);
    cards.push(extraCard(db, findProviderByKind(db, row.kind) ?? row));
  }
  return cards;
}

function scrub(text: string, secret: string): string {
  let out = redactSecrets(text);
  if (secret) out = out.split(secret).join("[REDACTED]");
  return out;
}

async function probeAccount(
  kind: string,
  account: { kind: string; baseUrl: string; apiKey?: string },
): Promise<AccountTestResult> {
  const result = await testAccount(kind, account);
  return {
    ok: Boolean(result.ok),
    kind: typeof result.kind === "string" ? result.kind : kind,
    modelCount: Number(result.modelCount ?? 0),
    models: Array.isArray(result.models) ? result.models.map(String) : [],
    detail: String(result.detail ?? ""),
  };
}

export async function saveProviderKey(
  db: DatabaseSync,
  input: { kind: string; apiKey: string; name?: string; baseUrl?: string },
): Promise<SaveProviderKeyResult> {
  const kind = typeof input.kind === "string" ? input.kind.trim() : "";
  if (!kind) throw new ApiError(ErrorCodes.BAD_REQUEST, "'kind' is required");
  const apiKey = typeof input.apiKey === "string" ? input.apiKey.trim() : "";
  if (!apiKey) throw new ApiError(ErrorCodes.BAD_REQUEST, "'apiKey' is required");

  const name = typeof input.name === "string" && input.name.trim() ? input.name.trim() : undefined;
  const inputBaseUrl = typeof input.baseUrl === "string" && input.baseUrl.trim() ? input.baseUrl.trim() : undefined;

  let provider = findProviderByKind(db, kind);
  if (!provider) {
    provider = addProvider(db, {
      kind,
      name: name ?? kind,
      baseUrl: inputBaseUrl ?? defaultBaseUrl(kind),
    });
  }

  const keyRef = provider.key_ref || `provider:${ulid()}`;
  setSecret(keyRef, apiKey);
  writeProviderKeyToFile(kind, apiKey);
  updateProviderKeyRef(db, provider.id, keyRef);
  provider = getProvider(db, provider.id) ?? { ...provider, key_ref: keyRef };

  const account = { kind: provider.kind, baseUrl: provider.base_url, apiKey };
  let test: AccountTestResult = { ok: false, kind, modelCount: 0, models: [], detail: "" };
  let synced = 0;
  let syncError: string | undefined;
  try {
    test = await probeAccount(kind, account);
    const models = await fetchProviderModels(kind, account);
    synced = upsertModels(db, provider.id, models);
  } catch (err) {
    syncError = scrub(err instanceof Error ? err.message : String(err), apiKey);
    if (!test.detail) test.detail = syncError;
  }

  return {
    provider: toProviderView(provider),
    test: {
      ok: Boolean(test.ok),
      kind: test.kind,
      modelCount: Number(test.modelCount ?? 0),
      models: Array.isArray(test.models) ? test.models.map(String).filter((model) => model !== apiKey) : [],
      detail: scrub(String(test.detail ?? ""), apiKey),
    },
    synced,
    ...(syncError ? { syncError } : {}),
  };
}
