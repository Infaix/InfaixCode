import { DEFAULT_BASE_URLS } from "./providers.ts";

export interface CatalogKind {
  kind: string;
  name: string;
  docsUrl: string;
  keyHint: string;
  needsKey: boolean;
  experimental: boolean;
}

/** Featured paste-key providers shown in the Models & Providers UI (P2-07). */
export const FEATURED_PROVIDERS: CatalogKind[] = [
  {
    kind: "openrouter",
    name: "OpenRouter",
    docsUrl: "https://openrouter.ai/keys",
    keyHint: "sk-or-…",
    needsKey: true,
    experimental: false,
  },
  {
    kind: "nvidia",
    name: "NVIDIA NIM",
    docsUrl: "https://build.nvidia.com/settings/api-keys",
    keyHint: "nvapi-…",
    needsKey: true,
    experimental: false,
  },
  {
    kind: "experiential",
    name: "Experiential Labs",
    docsUrl: "https://docs.experientiallabs.ai/docs/quickstart",
    keyHint: "xpl_…",
    needsKey: true,
    experimental: true,
  },
  {
    kind: "opencode-go",
    name: "OpenCode Go",
    docsUrl: "https://opencode.ai/docs/console/go",
    keyHint: "OpenCode key",
    needsKey: true,
    experimental: false,
  },
  {
    kind: "lmstudio",
    name: "LM Studio",
    docsUrl: "https://lmstudio.ai/download",
    keyHint: "",
    needsKey: false,
    experimental: false,
  },
  {
    kind: "ollama",
    name: "Ollama",
    docsUrl: "https://ollama.com",
    keyHint: "",
    needsKey: false,
    experimental: false,
  },
];

export const EXTRA_KINDS: CatalogKind[] = [
  {
    kind: "deepseek",
    name: "DeepSeek",
    docsUrl: "https://platform.deepseek.com/api_keys",
    keyHint: "sk-…",
    needsKey: true,
    experimental: false,
  },
  {
    kind: "openai",
    name: "OpenAI",
    docsUrl: "https://platform.openai.com/api-keys",
    keyHint: "sk-…",
    needsKey: true,
    experimental: false,
  },
  {
    kind: "openai-compatible",
    name: "OpenAI-compatible",
    docsUrl: "",
    keyHint: "optional",
    needsKey: false,
    experimental: false,
  },
];

export function catalogEntry(kind: string): CatalogKind | undefined {
  return FEATURED_PROVIDERS.find((entry) => entry.kind === kind) ?? EXTRA_KINDS.find((entry) => entry.kind === kind);
}

export function defaultBaseUrl(kind: string): string {
  return DEFAULT_BASE_URLS[kind] ?? "";
}
