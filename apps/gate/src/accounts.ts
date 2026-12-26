import type { DatabaseSync } from "node:sqlite";
import { ApiError, ErrorCodes, ulid } from "#contracts";
import { clearProviderKeyInFile, deleteSecret, setSecret, writeProviderKeyToFile } from "#platform";
import { redactSecrets } from "#security";
import { FEATURED_PROVIDERS, EXTRA_KINDS, catalogEntry, defaultBaseUrl } from "./catalog.ts";
import { checkKey } from "./validate.ts";
import { hasHome, isHome, resolveProviderKey, resolveRowKey } from "./credentials.ts";
import { keyState, listModels as fetchProviderModels, testAccount } from "./providers.ts";
import type { ProviderRow } from "./registry.ts";
import {
  addProvider,
  deleteProvider,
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
  /** The key comes from an environment variable, so this app did not save it and cannot remove it. */
  fromEnv: boolean;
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
  key: "accepted" | "refused" | "unknown";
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

/** The entry that stands for a kind: the one at its own address, else the oldest. */
function mainProvider(db: DatabaseSync, kind: string): ProviderRow | undefined {
  return listProviders(db).find((row) => row.kind === kind && isHome(kind, row.base_url)) ?? findProviderByKind(db, kind);
}

/** Keeps a key for one entry, encrypted where the system can. The keys file is the other place: one line per kind. */
export function storeKey(kind: string, baseUrl: string, keyRef: string, apiKey: string): void {
  const sealed = setSecret(keyRef, apiKey);
  if (hasHome(kind) && !isHome(kind, baseUrl)) return;
  // The line in the plain file would win over the encrypted key, and anyone could read it.
  if (sealed) clearProviderKeyInFile(kind);
  else writeProviderKeyToFile(kind, apiKey);
}

export function toProviderView(provider: ProviderRow): ProviderPublicView {
  return {
    id: provider.id,
    kind: provider.kind,
    name: provider.name,
    baseUrl: provider.base_url,
    hasKey: Boolean(resolveRowKey(provider).value),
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
    fromEnv: resolveProviderKey(row.kind, row.key_ref).source === "env",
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
    const row = mainProvider(db, entry.kind);
    cards.push({
      kind: entry.kind,
      name: entry.name,
      docsUrl: entry.docsUrl,
      keyHint: entry.keyHint,
      needsKey: entry.needsKey,
      experimental: entry.experimental,
      configured: Boolean(row),
      hasKey: hasStoredKey(entry.kind, row?.key_ref ?? null),
      fromEnv: resolveProviderKey(entry.kind, row?.key_ref ?? null).source === "env",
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
    key: result.key,
  };
}

/**
 * Forgets the key of a provider kind everywhere this app keeps it. The models that need it go too, so they
 * cannot be picked; a provider that works without a key keeps its models.
 */
export function removeProviderKey(db: DatabaseSync, kind: string): void {
  for (const provider of listProviders(db).filter((row) => row.kind === kind)) {
    if (catalogEntry(kind)?.needsKey === false) {
      if (provider.key_ref) deleteSecret(provider.key_ref);
      updateProviderKeyRef(db, provider.id, null);
    } else {
      deleteProvider(db, provider.id);
    }
  }
  clearProviderKeyInFile(kind);
}

/**
 * Keys are kept per provider kind, so a new address would get the key that is already saved. It has to bring
 * its own, unless it is where that kind's key goes anyway.
 */
export function requireOwnKey(db: DatabaseSync, kind: string, baseUrl: string): void {
  if (!resolveProviderKey(kind, null).value && !listProviders(db).some((row) => row.kind === kind && row.key_ref)) return;
  const origin = (url: string) => (URL.canParse(url) ? new URL(url).origin : url);
  const known = [defaultBaseUrl(kind), ...listProviders(db).filter((row) => row.kind === kind).map((row) => row.base_url)];
  if (!known.some((url) => url && origin(url) === origin(baseUrl))) {
    throw new ApiError(ErrorCodes.BAD_REQUEST, "this computer already has a key for this kind of provider, and it is not sent to a new address. Add this one with its own key");
  }
}

export async function saveProviderKey(
  db: DatabaseSync,
  input: { kind: string; apiKey: string; name?: string; baseUrl?: string },
): Promise<SaveProviderKeyResult> {
  const kind = typeof input.kind === "string" ? input.kind.trim() : "";
  if (!kind) throw new ApiError(ErrorCodes.BAD_REQUEST, "'kind' is required");
  const apiKey = checkKey(input.apiKey);

  const name = typeof input.name === "string" && input.name.trim() ? input.name.trim() : undefined;
  const inputBaseUrl = typeof input.baseUrl === "string" && input.baseUrl.trim() ? input.baseUrl.trim() : undefined;

  // Without a named address the key goes where keys of this kind belong, never to whatever entry is there already.
  if (!inputBaseUrl && !hasHome(kind)) {
    throw new ApiError(ErrorCodes.BAD_REQUEST, `'${kind}' has no fixed address, so say which one this key is for: add the provider with its address and key together`);
  }
  const baseUrl = inputBaseUrl ?? defaultBaseUrl(kind);
  const origin = (url: string) => (URL.canParse(url) ? new URL(url).origin : url);
  const findRow = () => listProviders(db).find((row) => row.kind === kind && origin(row.base_url || defaultBaseUrl(kind)) === origin(baseUrl));
  let provider = findRow();
  // A key the provider refuses is not kept, so a slip while pasting never replaces one that works.
  if ((await keyState(kind, { kind, baseUrl: provider?.base_url || baseUrl, apiKey })) === "refused") {
    throw new ApiError(ErrorCodes.BAD_REQUEST, "the provider refused this key, so it was not saved. Copy it again, or make a new one");
  }
  provider = findRow();
  if (!provider) {
    provider = addProvider(db, {
      kind,
      name: name ?? kind,
      baseUrl,
    });
  }

  const keyRef = provider.key_ref || `provider:${ulid()}`;
  storeKey(kind, provider.base_url, keyRef, apiKey);
  updateProviderKeyRef(db, provider.id, keyRef);
  provider = getProvider(db, provider.id) ?? { ...provider, key_ref: keyRef };

  const account = { kind: provider.kind, baseUrl: provider.base_url, apiKey };
  let test: AccountTestResult = { ok: false, kind, modelCount: 0, models: [], detail: "", key: "unknown" };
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
      key: test.key,
    },
    synced,
    ...(syncError ? { syncError } : {}),
  };
}
