import { dataPath, ensureDir } from "./paths.ts";
import { readJson, writeJson } from "./atomic.ts";

// Gate-only module (Doc 04). The OS keyring is the target; a 0600 JSON file is the v0 fallback.
// shortcut: file-backed secret store instead of OS keyring; swap to @napi-rs/keyring when packaged.
function secretsFile(): string {
  return dataPath("secrets.json");
}

function load(): Record<string, string> {
  return readJson<Record<string, string>>(secretsFile()) ?? {};
}

export function setSecret(name: string, value: string): void {
  const all = load();
  all[name] = value;
  ensureDir(dataPath());
  writeJson(secretsFile(), all, { mode: 0o600 });
}

export function getSecret(name: string): string | undefined {
  return load()[name];
}

export function deleteSecret(name: string): void {
  const all = load();
  delete all[name];
  ensureDir(dataPath());
  writeJson(secretsFile(), all, { mode: 0o600 });
}

export function listSecretNames(): string[] {
  return Object.keys(load()).sort();
}
