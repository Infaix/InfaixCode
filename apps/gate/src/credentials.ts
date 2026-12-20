import { getSecret } from "#platform";

const ENV_KEYS: Record<string, string[]> = {
  openrouter: ["OPENROUTER_API_KEY"],
  deepseek: ["DEEPSEEK_API_KEY"],
  nvidia: ["NVIDIA_API_KEY"],
  experiential: ["EXPLABS_API_KEY", "EXPERIENTIAL_API_KEY"],
  openai: ["OPENAI_API_KEY"],
  ollama: ["OLLAMA_API_KEY"],
};

export interface ResolvedKey {
  value?: string;
  source: "keyring" | "env" | "none";
}

/** The gate is the only process that reads credentials (Doc 04 §5.1). */
export function resolveProviderKey(kind: string, keyRef: string | null | undefined): ResolvedKey {
  if (keyRef) {
    const stored = getSecret(keyRef);
    if (stored) return { value: stored, source: "keyring" };
  }
  const names = ENV_KEYS[kind] ?? [`INFAIX_${kind.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_KEY`];
  for (const name of names) {
    const value = process.env[name];
    if (value) return { value, source: "env" };
  }
  return { source: "none" };
}
