// How long a model thinks before it answers. The levels come from the provider's own list, so the app never offers one
// that does nothing. Where a provider does not say, there are none.
import type { DatabaseSync } from "node:sqlite";

/** From least to most. "none" is thinking off, "on" is for models that only know on and off. */
const ORDER = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "on"];
const LONG = new Set(["high", "xhigh", "max", "on"]);
/** Thinking counts as output. With the usual cap a long thought leaves no room for the answer. */
const LONG_OUTPUT = 16_384;

export interface Levels {
  efforts?: string[];
  effortDefault?: string;
}

function levels(values: unknown, fallback: unknown): Levels {
  const found = ORDER.filter((level) => Array.isArray(values) && values.includes(level));
  if (found.length < 2) return {};
  return { efforts: found, effortDefault: typeof fallback === "string" && found.includes(fallback) ? fallback : undefined };
}

/** OpenRouter's list has `reasoning: { mandatory, supported_efforts, default_effort, default_enabled }` for models that think. */
export function openRouterLevels(model: Record<string, unknown>): Levels {
  const info = model.reasoning as { mandatory?: unknown; supported_efforts?: unknown; default_effort?: unknown; default_enabled?: unknown } | undefined;
  if (!info || typeof info !== "object") return {};
  if (!Array.isArray(info.supported_efforts)) return info.mandatory === false ? { efforts: ["none", "on"], effortDefault: info.default_enabled === true ? "on" : undefined } : {};
  const usable = info.mandatory === true ? info.supported_efforts.filter((level) => level !== "none") : info.supported_efforts;
  return levels(usable, info.default_effort);
}

/** LM Studio: `capabilities.reasoning: { allowed_options, default }`. "off" and "on" are left out: its chat address does not document them. */
export function lmLevels(row: { capabilities?: { reasoning?: { allowed_options?: unknown; default?: unknown } } }): Levels {
  const info = row.capabilities?.reasoning;
  return levels(info?.allowed_options, info?.default);
}

/** Ollama's /api/show: `thinking: { values, default }`, with booleans for models that only know on and off. */
export function ollamaLevels(info: unknown): Levels {
  const thinking = (info as { thinking?: { values?: unknown; default?: unknown } } | undefined)?.thinking;
  const word = (value: unknown) => (value === true ? "on" : value === false ? "none" : value);
  const values = Array.isArray(thinking?.values) ? thinking.values.map(word) : [];
  // Where names exist, "true" adds nothing.
  return levels(values.some((value) => value !== "on" && value !== "none") ? values.filter((value) => value !== "on") : values, word(thinking?.default));
}

/** DeepSeek and OpenAI do not list levels. DeepSeek's are the same for every model that thinks; OpenAI's are looked up in OpenRouter's list. */
export function levelsFor(db: DatabaseSync, row: { kind: string; model: string; efforts: string | null; effort_default: string | null }): Levels {
  if (row.efforts) return { efforts: JSON.parse(row.efforts) as string[], effortDefault: row.effort_default ?? undefined };
  if (row.kind === "deepseek") return { efforts: ["none", "low", "high", "max"], effortDefault: "high" };
  if (row.kind !== "openai") return {};
  const same = db
    .prepare("SELECT m.efforts, m.effort_default FROM models m JOIN providers p ON p.id = m.provider_id WHERE p.kind = 'openrouter' AND m.model = ? AND m.efforts IS NOT NULL")
    .get(`openai/${row.model}`) as { efforts: string; effort_default: string | null } | undefined;
  return same ? { efforts: JSON.parse(same.efforts) as string[], effortDefault: same.effort_default ?? undefined } : {};
}

/** The level to use for a call: what the user chose, if the model still has it. */
export function chosenLevel(db: DatabaseSync, row: Parameters<typeof levelsFor>[1] & { effort: string | null }): string | undefined {
  return row.effort && levelsFor(db, row).efforts?.includes(row.effort) ? row.effort : undefined;
}

export function outputRoom(level: string | undefined, maxTokens: number, contextTokens: number | null): number {
  if (!level || !LONG.has(level)) return maxTokens;
  return Math.max(maxTokens, Math.min(LONG_OUTPUT, Math.floor((contextTokens ?? 32_000) / 4)));
}

/** The fields each provider documents for its chat address. */
export function withLevel(kind: string, body: Record<string, unknown>, level: string | undefined): Record<string, unknown> {
  if (!level) return body;
  if (kind === "openrouter") return { ...body, reasoning: level === "on" ? { enabled: true } : level === "none" ? { enabled: false } : { effort: level } };
  if (kind === "deepseek") return level === "none" ? { ...body, thinking: { type: "disabled" } } : { ...body, thinking: { type: "enabled" }, reasoning_effort: level };
  // Ollama turns any named level into "on" for a model that only knows on and off.
  return { ...body, reasoning_effort: level === "on" ? "high" : level };
}
