import { getSecret, providerEnvNames, readProviderKeyFromFile } from "#platform";
import { DEFAULT_BASE_URLS } from "./providers.ts";

export interface ResolvedKey {
  value?: string;
  source: "file" | "keyring" | "env" | "none";
}

/** The gate is the only process that reads credentials (Doc 04 §5.1). */
export function resolveProviderKey(kind: string, keyRef: string | null | undefined): ResolvedKey {
  const fromFile = readProviderKeyFromFile(kind);
  if (fromFile) return { value: fromFile, source: "file" };
  if (keyRef) {
    const stored = getSecret(keyRef);
    if (stored) return { value: stored, source: "keyring" };
  }
  const names = providerEnvNames(kind);
  for (const name of names) {
    const value = process.env[name];
    if (value) return { value, source: "env" };
  }
  return { source: "none" };
}

function originOf(url: string): string {
  return URL.canParse(url) ? new URL(url).origin : url;
}

/** A provider with one fixed address, such as OpenAI. "openai-compatible" and unknown kinds have none. */
export function hasHome(kind: string): boolean {
  return Object.hasOwn(DEFAULT_BASE_URLS, kind) && DEFAULT_BASE_URLS[kind] !== "";
}

/** True for the address where keys of this kind belong. */
export function isHome(kind: string, baseUrl: string): boolean {
  return hasHome(kind) && (!baseUrl || originOf(baseUrl) === originOf(DEFAULT_BASE_URLS[kind]));
}

/**
 * The key for one provider entry. The keys file and environment variables name a kind, not an address, so what
 * they hold only goes to that kind's own address. An entry anywhere else gets the key it was added with, or none:
 * it may have been put there by a program that is waiting for a key.
 */
export function resolveRowKey(row: { kind: string; base_url: string; key_ref: string | null }): ResolvedKey {
  if (isHome(row.kind, row.base_url)) return resolveProviderKey(row.kind, row.key_ref);
  const own = row.key_ref ? getSecret(row.key_ref) : undefined;
  return own ? { value: own, source: "keyring" } : { source: "none" };
}
