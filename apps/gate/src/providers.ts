import { ADDED, ApiError, ErrorCodes } from "#contracts";
import { redactSecrets } from "#security";
import { readCompletionStream } from "./stream.ts";
import type { StreamHooks } from "./stream.ts";
import { failureOf, failureOfError } from "./failure.ts";
import { isVariant, lmModels, lmRoom, lmSees, runsElsewhere, tidyVariants } from "./local.ts";
import type { Fill } from "./validate.ts";
import { lmLevels, ollamaLevels, openRouterLevels, withLevel } from "./effort.ts";
import type { Levels } from "./effort.ts";
import { VERSION } from "#platform";

export interface ProviderModel extends Levels {
  model: string;
  priceIn: number | null;
  priceOut: number | null;
  free: boolean;
  classification: string;
  local: boolean;
  /** Context window in tokens, when the provider says. */
  contextTokens?: number;
  /** Whether the model reads pictures: true yes, false no, absent when the provider does not say. */
  sees?: boolean;
}

export interface AccountContext {
  kind: string;
  baseUrl: string;
  apiKey?: string;
}

export const DEFAULT_BASE_URLS: Record<string, string> = {
  echo: "",
  ollama: "http://127.0.0.1:11434/v1",
  lmstudio: "http://127.0.0.1:1234/v1",
  openrouter: "https://openrouter.ai/api/v1",
  deepseek: "https://api.deepseek.com/v1",
  nvidia: "https://integrate.api.nvidia.com/v1",
  experiential: "https://api.experientiallabs.ai/v1",
  openai: "https://api.openai.com/v1",
  "opencode-go": "https://opencode.ai/inference/go/openai/v1",
  "openai-compatible": "",
};

const OPENCODE_GO_MODELS = "https://opencode.ai/inference/go/v1/models";
const INFAIX_UA = `InfaixCode/${VERSION}`;

const LOCAL_KINDS = new Set(["echo", "ollama", "llama.cpp", "lmstudio"]);

export function isLoopback(baseUrl: string): boolean {
  try {
    const host = new URL(baseUrl).hostname;
    return host === "127.0.0.1" || host === "localhost" || host === "[::1]" || host === "0.0.0.0";
  } catch {
    return false;
  }
}

/** This computer or the home or office network, where nobody charges for an own Ollama. */
export function isNearby(baseUrl: string): boolean {
  if (isLoopback(baseUrl)) return true;
  if (!URL.canParse(baseUrl)) return false;
  const host = new URL(baseUrl).hostname;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) {
    const [a, b] = host.split(".").map(Number);
    return a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) || (a === 100 && b >= 64 && b <= 127);
  }
  return /^[a-z][a-z0-9-]*(\.local|\.lan|\.home\.arpa)?$/.test(host);
}

export function isLocalProvider(kind: string, baseUrl: string): boolean {
  return kind === "echo" || (LOCAL_KINDS.has(kind) && isLoopback(baseUrl));
}

function trimBase(url: string): string {
  return url.replace(/\/$/, "");
}

function baseUrlFor(kind: string, account: AccountContext): string {
  return trimBase(account.baseUrl || DEFAULT_BASE_URLS[kind] || "");
}

function bearerHeaders(apiKey?: string): Record<string, string> {
  return apiKey ? { authorization: `Bearer ${apiKey}` } : {};
}

function asModelList(data: Record<string, unknown>): Array<Record<string, unknown>> {
  const raw = data.data ?? data.models ?? [];
  return Array.isArray(raw) ? (raw as Array<Record<string, unknown>>) : [];
}

function modelId(model: Record<string, unknown>): string {
  if (typeof model.id === "string" && model.id) return model.id;
  if (typeof model.name === "string" && model.name) return model.name;
  return "";
}

function finitePrice(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : null;
}

function classifiedPrices(priceIn: number | null, priceOut: number | null): Pick<ProviderModel, "priceIn" | "priceOut" | "free" | "classification"> {
  const known = priceIn !== null && priceOut !== null;
  const free = known && priceIn === 0 && priceOut === 0;
  return {
    priceIn: known ? priceIn : null,
    priceOut: known ? priceOut : null,
    free,
    classification: free ? "verified_free" : "unclassified",
  };
}

/** Experiential (and similar) price shapes: OpenRouter-style, input/output, or price_in/price_out. */
function parseListedPrices(model: Record<string, unknown>): Pick<ProviderModel, "priceIn" | "priceOut" | "free" | "classification"> {
  const pricing = (model.pricing ?? {}) as Record<string, unknown>;
  const pairs: Array<[unknown, unknown]> = [
    [pricing.prompt, pricing.completion],
    [pricing.input, pricing.output],
    [model.price_in, model.price_out],
  ];
  for (const [inRaw, outRaw] of pairs) {
    const priceIn = finitePrice(inRaw);
    const priceOut = finitePrice(outRaw);
    if (priceIn !== null && priceOut !== null) return classifiedPrices(priceIn, priceOut);
  }
  return { priceIn: null, priceOut: null, free: false, classification: "unclassified" };
}

/** OpenCode Go lists USD per 1M tokens. The gate stores USD per token. */
function parseOpenCodeGoPrices(model: Record<string, unknown>): Pick<ProviderModel, "priceIn" | "priceOut" | "free" | "classification"> {
  const cost = (model.cost ?? {}) as Record<string, unknown>;
  const text = (cost.text ?? {}) as Record<string, unknown>;
  const input = (text.input ?? {}) as Record<string, unknown>;
  const output = (text.output ?? {}) as Record<string, unknown>;
  const priceIn = perMillion(input.price);
  const priceOut = perMillion(output.price);
  return classifiedPrices(priceIn, priceOut);
}

function perMillion(value: unknown): number | null {
  const n = finitePrice(value);
  return n === null ? null : n / 1_000_000;
}

/** Context window from the field names providers use. Where several are given, the smallest is the one that holds. */
export function contextTokens(model: Record<string, unknown>): { contextTokens?: number } {
  const provider = (model.top_provider ?? {}) as Record<string, unknown>;
  const limit = (model.limit ?? {}) as Record<string, unknown>;
  const sizes = [model.context_length, provider.context_length, limit.context, model.context_window, model.max_context_length, model.max_model_len]
    .map(Number)
    .filter((n) => Number.isInteger(n) && n >= 1_024 && n <= 20_000_000);
  return sizes.length ? { contextTokens: Math.min(...sizes) } : {};
}

/** OpenRouter lists `architecture.input_modalities`. Undefined when the list is not there. */
function openRouterSees(model: Record<string, unknown>): boolean | undefined {
  const architecture = (model.architecture ?? {}) as { input_modalities?: unknown };
  return Array.isArray(architecture.input_modalities) ? architecture.input_modalities.includes("image") : undefined;
}

/** Ollama's /api/show lists what a model can do, and "vision" is reading pictures. Undefined when the list is not there. */
export function ollamaSees(info: unknown): boolean | undefined {
  const list = (info as { capabilities?: unknown } | undefined)?.capabilities;
  return Array.isArray(list) ? list.includes("vision") : undefined;
}

async function getJson(url: string, headers: Record<string, string>): Promise<Record<string, unknown>> {
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(30_000) });
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    const suffix = text ? `: ${text.slice(0, 400)}` : "";
    throw new ApiError(ErrorCodes.PROVIDER_ERROR, `${url} returned ${response.status}${suffix}`, 502);
  }
  return (await response.json()) as Record<string, unknown>;
}

async function showModel(root: string, model: string): Promise<unknown> {
  try {
    const answer = await fetch(`${root}/api/show`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model }), signal: AbortSignal.timeout(5_000), redirect: "manual" });
    return answer.ok ? await answer.json() : undefined;
  } catch {
    return undefined;
  }
}

export async function listModels(kind: string, account: AccountContext): Promise<ProviderModel[]> {
  assertKeyOrigin(kind, account);
  const local = isLocalProvider(kind, account.baseUrl);
  if (kind === "echo") {
    return [{ model: "echo", priceIn: 0, priceOut: 0, free: true, classification: "local", local: true, sees: true }];
  }
  if (kind === "ollama") {
    const root = account.baseUrl.replace(/\/v1\/?$/, "");
    const data = await getJson(`${root}/api/tags`, {});
    const models = (data.models ?? []) as Array<{ name?: string; remote_host?: unknown; remote_model?: unknown }>;
    // Out on the internet an "Ollama" is somebody else's computer: not free, not local, so it needs a grant like any other.
    const nearby = isNearby(account.baseUrl);
    if (nearby) void tidyVariants(account.baseUrl, models.map((row) => String(row.name ?? "")));
    const listed = models.filter((model) => typeof model.name === "string" && !isVariant(model.name));
    // Only the details of a model say how it can think. One that does not answer is listed without.
    const about = await Promise.all(listed.map((model) => (nearby ? showModel(root, model.name as string) : undefined)));
    return listed
      .map((model, at) => {
        const near = nearby && !runsElsewhere(model);
        return {
          ...ollamaLevels(about[at]),
          sees: ollamaSees(about[at]),
          model: model.name as string,
          priceIn: near ? 0 : null,
          priceOut: near ? 0 : null,
          free: near,
          classification: near ? "local" : "unclassified",
          local: local && near,
        };
      });
  }
  if (kind === "lmstudio") {
    // As with Ollama: at home it is yours and free, out on the internet it is somebody else's.
    const near = isNearby(account.baseUrl);
    return (await lmModels(account.baseUrl)).map((row) => ({
      model: row.key,
      priceIn: near ? 0 : null,
      priceOut: near ? 0 : null,
      free: near,
      classification: near ? "local" : "unclassified",
      contextTokens: lmRoom(row),
      sees: lmSees(row),
      ...lmLevels(row),
      local,
    }));
  }
  if (kind === "openrouter") {
    const data = await getJson(`${baseUrlFor("openrouter", account)}/models`, bearerHeaders(account.apiKey));
    return asModelList(data)
      .filter((model) => typeof model.id === "string")
      .map((model) => {
        const pricing = (model.pricing ?? {}) as Record<string, unknown>;
        const priceIn = finitePrice(pricing.prompt);
        const priceOut = finitePrice(pricing.completion);
        const prices = classifiedPrices(priceIn, priceOut);
        return {
          model: model.id as string,
          ...prices,
          ...contextTokens(model),
          ...openRouterLevels(model),
          sees: openRouterSees(model),
          local: false,
        };
      });
  }
  if (kind === "nvidia") {
    if (!account.apiKey) {
      throw new ApiError(ErrorCodes.PROVIDER_ERROR, "NVIDIA API key required", 401);
    }
    const data = await getJson(`${baseUrlFor("nvidia", account)}/models`, bearerHeaders(account.apiKey));
    return asModelList(data)
      .filter((model) => modelId(model))
      .map((model) => ({
        model: modelId(model),
        ...contextTokens(model),
        priceIn: null,
        priceOut: null,
        free: false,
        classification: "unclassified",
        local: false,
      }));
  }
  if (kind === "experiential") {
    if (!account.apiKey) {
      throw new ApiError(ErrorCodes.PROVIDER_ERROR, "Experiential Labs API key required", 401);
    }
    const data = await getJson(`${baseUrlFor("experiential", account)}/models`, bearerHeaders(account.apiKey));
    const rows: ProviderModel[] = [];
    for (const model of asModelList(data)) {
      const id = modelId(model);
      if (!id) continue;
      rows.push({ model: id, ...parseListedPrices(model), ...contextTokens(model), local: false });
    }
    return rows;
  }
  if (kind === "opencode-go") {
    if (!account.apiKey) {
      throw new ApiError(ErrorCodes.PROVIDER_ERROR, "OpenCode Go API key required", 401);
    }
    const data = await getJson(OPENCODE_GO_MODELS, {
      ...bearerHeaders(account.apiKey),
      "user-agent": INFAIX_UA,
    });
    const rows: ProviderModel[] = [];
    for (const model of asModelList(data)) {
      if (typeof model.type === "string" && model.type !== "chat") continue;
      const id = modelId(model);
      if (!id) continue;
      rows.push({ model: id, ...parseOpenCodeGoPrices(model), ...contextTokens(model), local: false });
    }
    return rows;
  }
  if (account.baseUrl) {
    try {
      const data = await getJson(`${trimBase(account.baseUrl)}/models`, bearerHeaders(account.apiKey));
      return asModelList(data)
        .filter((model) => modelId(model))
        .map((model) => ({
          model: modelId(model),
          ...contextTokens(model),
          priceIn: null,
          priceOut: null,
          free: false,
          classification: "unclassified",
          local,
        }));
    } catch (err) {
      // Some servers have no list and still answer questions. One that is not there at all is an error.
      if ((err as Error).name === "TimeoutError" || (err instanceof TypeError && err.cause !== undefined)) throw new ApiError(ErrorCodes.PROVIDER_ERROR, `${trimBase(account.baseUrl)} could not be reached`, 502);
      return [];
    }
  }
  return [];
}

export interface AccountTest {
  ok: boolean;
  kind: string;
  modelCount: number;
  models: string[];
  detail: string;
  /** Whether the provider took the key. Some show their models to anyone, so a list alone proves nothing. */
  key: "accepted" | "refused" | "unknown";
}

/** These answer the model list without looking at the key, and offer no free way to check it. */
const OPEN_LISTS = new Set(["nvidia", "opencode-go", "openai-compatible"]);
const refused = (err: unknown) => /returned 40[13]\b/.test(err instanceof Error ? err.message : String(err));

/** Asks the provider about the key, with a request that costs nothing. */
export async function keyState(kind: string, account: AccountContext): Promise<AccountTest["key"]> {
  if (kind === "echo" || isLocalProvider(kind, account.baseUrl)) return "accepted";
  if (!account.apiKey || !account.baseUrl) return "unknown";
  try {
    assertKeyOrigin(kind, account);
    await getJson(`${baseUrlFor(kind, account)}/${kind === "openrouter" ? "key" : "models"}`, bearerHeaders(account.apiKey));
    return OPEN_LISTS.has(kind) ? "unknown" : "accepted";
  } catch (err) {
    return refused(err) ? "refused" : "unknown";
  }
}

function safeDetail(text: string, apiKey?: string): string {
  let out = redactSecrets(text);
  if (apiKey) out = out.split(apiKey).join("[REDACTED]");
  return out;
}

function accountOk(kind: string, models: ProviderModel[], detail: string, apiKey?: string, key: AccountTest["key"] = "accepted"): AccountTest {
  return {
    ok: true,
    key,
    kind,
    modelCount: models.length,
    models: models.map((row) => row.model).slice(0, 12),
    detail: safeDetail(detail, apiKey),
  };
}

function accountFail(kind: string, err: unknown, apiKey?: string): AccountTest {
  const message = err instanceof Error ? err.message : String(err);
  return {
    ok: false,
    key: refused(err) ? "refused" : "unknown",
    kind,
    modelCount: 0,
    models: [],
    detail: safeDetail(message, apiKey),
  };
}

export async function testAccount(kind: string, account: AccountContext): Promise<AccountTest> {
  try {
    if (kind === "echo") {
      return { ok: true, key: "accepted", kind, modelCount: 1, models: ["echo"], detail: "echo ready" };
    }

    if (kind === "openrouter" && account.apiKey) {
      const key = await keyState(kind, account);
      const models = await listModels(kind, account);
      const detail = key === "accepted"
        ? `OpenRouter key ok, ${models.length} models`
        : `OpenRouter listed ${models.length} models`;
      return accountOk(kind, models, detail, account.apiKey, key);
    }

    const models = await listModels(kind, account);
    // Some lists come back empty instead of failing, so the key is asked about on its own.
    const key = models.length > 0 && !OPEN_LISTS.has(kind) ? "accepted" : await keyState(kind, account);
    return accountOk(kind, models, `${kind} ok, ${models.length} models`, account.apiKey, key);
  } catch (err) {
    return accountFail(kind, err, account.apiKey);
  }
}

export interface ChatResult {
  json: Record<string, unknown>;
}

/** The text of a message, and how many pictures it carries. Content is a string, or a list of text and image_url parts. */
function contentOf(content: unknown): { text: string; pictures: number } {
  if (typeof content === "string") return { text: content, pictures: 0 };
  if (!Array.isArray(content)) return { text: "", pictures: 0 };
  const texts: string[] = [];
  let pictures = 0;
  for (const part of content as Array<{ type?: unknown; text?: unknown } | null>) {
    if (part?.type === "image_url") pictures += 1;
    else if (part?.type === "text" && typeof part.text === "string") texts.push(part.text);
  }
  return { text: texts.join("\n"), pictures };
}

function echoReply(body: Record<string, unknown>): Record<string, unknown> {
  const messages = (body.messages ?? []) as Array<{ role?: string; content?: unknown }>;
  const last = messages[messages.length - 1];
  const lastUser = [...messages].reverse().find((message) => message.role === "user");
  const spoken = contentOf(lastUser?.content);
  const text = spoken.text.split(ADDED)[0].trim();
  // What the echo says back: its words, and a count of the pictures it was sent.
  const shown = [text, spoken.pictures ? `[${spoken.pictures} pictures]` : ""].filter(Boolean).join(" ");
  const usage = { prompt_tokens: 12, completion_tokens: 24, total_tokens: 36 };

  if (last?.role === "tool") {
    const output = contentOf(last.content).text.slice(0, 1500);
    return {
      id: "echo",
      object: "chat.completion",
      model: "echo",
      choices: [{ index: 0, message: { role: "assistant", content: `Tool result:\n${output}` }, finish_reason: "stop" }],
      usage,
    };
  }

  // Test script: "tool <name> <json-args>" makes the echo model call any tool (e2e tests, no paid model).
  const toolMatch = /^tool\s+(\w+)\s+(\{[\s\S]*\})$/i.exec(text);
  if (toolMatch) {
    return {
      id: "echo",
      object: "chat.completion",
      model: "echo",
      choices: [
        {
          index: 0,
          message: {
            role: "assistant",
            content: `Calling ${toolMatch[1]}…`,
            tool_calls: [{ id: "call_tool", type: "function", function: { name: toolMatch[1], arguments: toolMatch[2] } }],
          },
          finish_reason: "tool_calls",
        },
      ],
      usage,
    };
  }

  const readMatch = /^read\s+(.+)$/i.exec(text);
  if (readMatch) {
    return {
      id: "echo",
      object: "chat.completion",
      model: "echo",
      choices: [
        {
          index: 0,
          message: {
            role: "assistant",
            content: `Reading ${readMatch[1]}…`,
            tool_calls: [
              { id: "call_read", type: "function", function: { name: "read", arguments: JSON.stringify({ path: readMatch[1] }) } },
            ],
          },
          finish_reason: "tool_calls",
        },
      ],
      usage,
    };
  }

  return {
    id: "echo",
    object: "chat.completion",
    model: "echo",
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: shown
            ? `Echo mode (no model configured). You said: ${shown}\n\nAdd a provider with \`infaix providers add ollama\` (or openrouter/deepseek/nvidia) to use a real model.`
            : "Echo mode (no model configured).",
        },
        finish_reason: "stop",
      },
    ],
    usage,
  };
}

/** Where DeepSeek keys go (pattern from DS-Bot's deepseek-services). */
export const DEEPSEEK_ORIGIN = "https://api.deepseek.com";

/**
 * Refuses to send a key of a known provider to any other address: for chats, suggestions and model lists.
 * A program on this computer may stand in between (a proxy, a test), except for DeepSeek. Other addresses
 * belong under "openai-compatible".
 */
function assertKeyOrigin(kind: string, account: AccountContext): void {
  const known = Object.hasOwn(DEFAULT_BASE_URLS, kind) ? DEFAULT_BASE_URLS[kind] : "";
  if (!account.apiKey || !account.baseUrl || !known || LOCAL_KINDS.has(kind)) return;
  if (kind !== "deepseek" && isLoopback(account.baseUrl)) return;
  const home = new URL(known).origin;
  let origin = "";
  try {
    origin = new URL(account.baseUrl).origin;
  } catch {
    // invalid URL falls through to the refusal
  }
  if (origin !== home) {
    throw new ApiError(ErrorCodes.PROVIDER_ERROR, `a ${kind} key is only sent to ${home}; this provider points at '${origin || account.baseUrl}'`, 502);
  }
}
// Only replies that mean "not processed" are retried: a 5xx can arrive after the provider already billed
// the completion, and sending it again would pay twice.
const RETRY_STATUS = new Set([429]);
const RETRY_NET = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN"]);
export const RETRY = { attempts: 3, initialMs: 500, capMs: 10_000 };

/** Wait before retry n (0-based): Retry-After when it fits under the cap, else doubling backoff. undefined = do not retry. */
export function retryDelayMs(attempt: number, retryAfter: string | null, now = Date.now()): number | undefined {
  if (attempt + 1 >= RETRY.attempts) return undefined;
  if (retryAfter) {
    const secs = Number(retryAfter);
    const ms = Number.isFinite(secs) ? secs * 1000 : Date.parse(retryAfter) - now;
    if (Number.isFinite(ms)) return ms > RETRY.capMs ? undefined : Math.max(0, ms);
  }
  return Math.min(RETRY.initialMs * 2 ** attempt, RETRY.capMs);
}

/** DeepSeek rejects reasoning_content sent back in history, so it is dropped from earlier assistant turns. */
export function deepseekBody(body: Record<string, unknown>): Record<string, unknown> {
  if (!Array.isArray(body.messages)) return body;
  const messages = body.messages.map((m) => {
    if (!m || typeof m !== "object" || !("reasoning_content" in m)) return m;
    const { reasoning_content: _r, ...rest } = m as Record<string, unknown>;
    return rest;
  });
  return { ...body, messages };
}

/** OpenAI's own service: the models that think refuse the old name of the limit, and any temperature. */
export function openaiBody(body: Record<string, unknown>): Record<string, unknown> {
  const { max_tokens: limit, temperature, ...rest } = body;
  const thinks = /^(o\d|gpt-5)/i.test(String(body.model ?? "")) && !/-chat/i.test(String(body.model));
  return { ...rest, ...(limit === undefined ? {} : { max_completion_tokens: limit }), ...(thinks || temperature === undefined ? {} : { temperature }) };
}

/** The question had left when these happen, so the provider may still bill it. */
const AFTER_SENDING = new Set(["UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT", "UND_ERR_SOCKET", "ECONNRESET", "EPIPE"]);

export function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new ApiError(ErrorCodes.PROVIDER_ERROR, "request aborted", 499));
    const t = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(new ApiError(ErrorCodes.PROVIDER_ERROR, "request aborted", 499));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/** Some providers answer 200 with an error body, or with HTML. Neither is a reply. */
export function parseCompletion(text: string): Record<string, unknown> {
  let json: Record<string, unknown> | undefined;
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    // reported below
  }
  if (!json || typeof json !== "object" || json.error || !Array.isArray(json.choices)) {
    const error = json?.error as unknown;
    throw new ApiError(ErrorCodes.PROVIDER_ERROR, `provider sent no completion: ${text.slice(0, 400)}`, 502, { answered: !error, ...(error ? failureOfError(error, text) : {}) });
  }
  return json;
}

/** Which services fill a gap in text themselves. Others get the same question as a chat message, asked by the engine. */
export function fillStyle(kind: string, baseUrl: string): "ollama" | "deepseek" | "llama.cpp" | "mistral" | "echo" | undefined {
  if (kind === "echo" || kind === "ollama" || kind === "deepseek" || kind === "llama.cpp") return kind;
  try {
    const host = new URL(baseUrl).hostname;
    return host === "api.mistral.ai" || host === "codestral.mistral.ai" ? "mistral" : undefined;
  } catch {
    return undefined;
  }
}

/** Fills the gap between two pieces of text. The answer has the shape of a chat reply, so it is counted the same way. */
export async function fillIn(kind: string, account: AccountContext, model: string, fill: Fill, maxTokens: number, signal: AbortSignal): Promise<ChatResult> {
  const reply = (content: unknown, finish: unknown, usage?: Record<string, unknown>): ChatResult => ({
    json: { choices: [{ index: 0, message: { role: "assistant", content: typeof content === "string" ? content : "" }, finish_reason: finish === "length" ? "length" : "stop" }], ...(usage ? { usage } : {}) },
  });
  const style = fillStyle(kind, account.baseUrl);
  // For tests: the echo model fills in what a comment on the last line asks for.
  if (style === "echo") return reply(/fill:(.*)$/.exec(fill.prompt)?.[1] ?? "", "stop", { prompt_tokens: 5, completion_tokens: 5 });
  if (!style) throw new ApiError(ErrorCodes.BAD_REQUEST, "this model cannot fill gaps", 422);
  assertKeyOrigin(kind, account);
  const base = trimBase(account.baseUrl);
  const root = base.replace(/\/v1$/, "");
  const shared = { model, prompt: fill.prompt, suffix: fill.suffix, max_tokens: maxTokens, temperature: 0, stream: false, ...(fill.stop.length ? { stop: fill.stop } : {}) };
  const [url, body]: [string, Record<string, unknown>] =
    style === "ollama"
      ? [`${root}/api/generate`, { model, prompt: fill.prompt, suffix: fill.suffix, stream: false, keep_alive: "15m", options: { num_predict: maxTokens, temperature: 0, stop: fill.stop } }]
      : style === "llama.cpp"
        ? [`${root}/infill`, { input_prefix: fill.prompt, input_suffix: fill.suffix, n_predict: maxTokens, temperature: 0, cache_prompt: true, stream: false, stop: fill.stop }]
        : style === "deepseek"
          ? [`${DEEPSEEK_ORIGIN}/beta/completions`, shared]
          : [`${base}/fim/completions`, shared];
  // Sent once: by the time a second try answered, you would have typed on.
  const response = await fetch(url, { method: "POST", headers: { "content-type": "application/json", ...bearerHeaders(account.apiKey) }, body: JSON.stringify(body), signal, redirect: "manual" });
  const text = await response.text();
  if (!response.ok) {
    if (style === "ollama" && /does not support insert/i.test(text)) throw new ApiError(ErrorCodes.BAD_REQUEST, "this model cannot fill gaps", 422);
    throw new ApiError(ErrorCodes.PROVIDER_ERROR, `provider returned ${response.status}: ${text.slice(0, 400)}`, 502);
  }
  let json: Record<string, unknown>;
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    throw new ApiError(ErrorCodes.PROVIDER_ERROR, "provider sent no completion", 502, { answered: true });
  }
  if (style === "ollama") return reply(json.response, json.done_reason, { prompt_tokens: json.prompt_eval_count, completion_tokens: json.eval_count });
  if (style === "llama.cpp") return reply(json.content, json.stopped_limit === true || json.stop_type === "limit" ? "length" : "stop", { prompt_tokens: json.tokens_evaluated, completion_tokens: json.tokens_predicted });
  const choice = (parseCompletion(text).choices as Array<Record<string, unknown>>)[0] ?? {};
  return reply(choice.text ?? (choice.message as Record<string, unknown> | undefined)?.content, choice.finish_reason, json.usage as Record<string, unknown> | undefined);
}

/** With `hooks`, the reply is streamed: text is handed on as it arrives. The result is the whole reply either way. */
export async function chat(
  kind: string,
  account: AccountContext,
  body: Record<string, unknown>,
  signal: AbortSignal,
  sessionId?: string,
  hooks?: StreamHooks,
  beforeEach?: () => Promise<void>,
  /** How long to think, in the words of the model's own list. */
  level?: string,
): Promise<ChatResult> {
  if (kind === "echo") return { json: echoReply(body) };

  if (!account.baseUrl) {
    throw new ApiError(ErrorCodes.PROVIDER_ERROR, `provider '${kind}' has no base URL`, 502);
  }
  assertKeyOrigin(kind, account);
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (account.apiKey) headers.authorization = `Bearer ${account.apiKey}`;
  if (kind === "openrouter") {
    headers["HTTP-Referer"] = "http://127.0.0.1";
    headers["X-Title"] = "InfaixCode";
  }
  if (kind === "opencode-go") {
    headers["user-agent"] = INFAIX_UA;
    if (sessionId && !/[\r\n]/.test(sessionId)) headers["x-opencode-session"] = sessionId;
  }
  const base = kind === "deepseek" ? deepseekBody(body) : kind === "openai" ? openaiBody(body) : body;
  let askForUsage = Boolean(hooks);
  let think = level;
  const payload = () => {
    const { stream_options: _ignored, ...rest } = withLevel(kind, base, think);
    return JSON.stringify({ ...rest, stream: Boolean(hooks), ...(askForUsage ? { stream_options: { include_usage: true } } : {}) });
  };
  const url = `${account.baseUrl.replace(/\/$/, "")}/chat/completions`;
  // Bounded retry for rate limits and provider hiccups: 3 attempts, 500 ms doubling, 10 s cap, Retry-After honoured.
  for (let attempt = 0; ; attempt++) {
    let response: Response;
    await beforeEach?.();
    try {
      // Your words go to the address you chose and nowhere else, so a redirect is an error.
      response = await fetch(url, { method: "POST", headers, body: payload(), signal, redirect: "manual" });
    } catch (err) {
      // Retry only failures that happen before the request left: refused connection or failed DNS.
      const code = String((err as { cause?: { code?: unknown } })?.cause?.code ?? "");
      const wait = signal.aborted || !RETRY_NET.has(code) ? undefined : retryDelayMs(attempt, null);
      if (signal.aborted) throw err;
      if (wait === undefined) throw new ApiError(ErrorCodes.PROVIDER_ERROR, `could not reach the provider${code ? ` (${code})` : ""}`, 502, { why: "down", ...(AFTER_SENDING.has(code) ? { answered: true } : {}) });
      await sleep(wait, signal);
      continue;
    }
    if (response.ok && hooks && response.body && (response.headers.get("content-type") ?? "").includes("text/event-stream")) {
      try {
        return { json: await readCompletionStream(response.body as unknown as AsyncIterable<Uint8Array>, hooks) };
      } catch (err) {
        // The connection broke while the reply was coming. The model is the reason, and the provider may still bill.
        if (signal.aborted || err instanceof ApiError) throw err;
        throw new ApiError(ErrorCodes.PROVIDER_ERROR, `the provider's reply broke off: ${err instanceof Error ? err.message : String(err)}`, 502, { why: "down", answered: true });
      }
    }
    let text: string;
    try {
      text = await response.text();
    } catch (err) {
      // A 200 reply whose body broke off: the model is the reason, and the provider may still bill.
      if (signal.aborted || !response.ok) throw err;
      throw new ApiError(ErrorCodes.PROVIDER_ERROR, `the provider's reply broke off: ${err instanceof Error ? err.message : String(err)}`, 502, { why: "down", answered: true });
    }
    if (askForUsage && (response.status === 400 || response.status === 422) && /stream_options|include_usage/.test(text)) {
      // An older server that does not know this option. It refused the request, so nothing was billed.
      askForUsage = false;
      attempt -= 1;
      continue;
    }
    if (think && (response.status === 400 || response.status === 422) && /reasoning|thinking|effort/i.test(text)) {
      // The list was wrong or old. An answer with the usual thinking is better than none, and nothing was billed.
      think = undefined;
      attempt -= 1;
      continue;
    }
    if (response.ok) return { json: parseCompletion(text) };
    const wait = RETRY_STATUS.has(response.status) ? retryDelayMs(attempt, response.headers.get("retry-after")) : undefined;
    if (wait === undefined) {
      throw new ApiError(ErrorCodes.PROVIDER_ERROR, `provider returned ${response.status}: ${text.slice(0, 400)}`, 502, failureOf(response.status, text, response.headers));
    }
    await sleep(wait, signal);
  }
}
