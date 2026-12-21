import { PROVIDER_ENV, getSecret, readProviderKeyFromFile } from "#platform";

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
  const names = PROVIDER_ENV[kind] ?? [`INFAIX_${kind.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_KEY`];
  for (const name of names) {
    const value = process.env[name];
    if (value) return { value, source: "env" };
  }
  return { source: "none" };
}
