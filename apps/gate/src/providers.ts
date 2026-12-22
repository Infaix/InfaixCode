import { ApiError, ErrorCodes } from "#contracts";
import { redactSecrets } from "#security";
import { readCompletionStream } from "./stream.ts";
import type { StreamHooks } from "./stream.ts";

export interface ProviderModel {
  model: string;
  priceIn: number | null;
  priceOut: number | null;
  free: boolean;
  classification: string;
  local: boolean;
  /** Context window in tokens, when the provider says. */
  contextTokens?: number;
}

export interface AccountContext {
  kind: string;
  baseUrl: string;
  apiKey?: string;
}

export const DEFAULT_BASE_URLS: Record<string, string> = {
  echo: "",
  ollama: "http://127.0.0.1:11434/v1",
  openrouter: "https://openrouter.ai/api/v1",
  deepseek: "https://api.deepseek.com/v1",
  nvidia: "https://integrate.api.nvidia.com/v1",
  experiential: "https://api.experientiallabs.ai/v1",
  openai: "https://api.openai.com/v1",
  "opencode-go": "https://opencode.ai/inference/go/openai/v1",
  "openai-compatible": "",
};

const OPENCODE_GO_MODELS = "https://opencode.ai/inference/go/v1/models";
const INFAIX_UA = "InfaixCode/0.1";

const LOCAL_KINDS = new Set(["echo", "ollama", "llama.cpp", "lmstudio"]);

export function isLoopback(baseUrl: string): boolean {
  try {
    const host = new URL(baseUrl).hostname;
    return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "0.0.0.0";
  } catch {
    return false;
  }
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

async function getJson(url: string, headers: Record<string, string>): Promise<Record<string, unknown>> {
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(30_000) });
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    const suffix = text ? `: ${text.slice(0, 400)}` : "";
    throw new ApiError(ErrorCodes.PROVIDER_ERROR, `${url} returned ${response.status}${suffix}`, 502);
  }
  return (await response.json()) as Record<string, unknown>;
}

export async function listModels(kind: string, account: AccountContext): Promise<ProviderModel[]> {
  assertKeyOrigin(kind, account);
  const local = isLocalProvider(kind, account.baseUrl);
  if (kind === "echo") {
    return [{ model: "echo", priceIn: 0, priceOut: 0, free: true, classification: "local", local: true }];
  }
  if (kind === "ollama") {
    const root = account.baseUrl.replace(/\/v1\/?$/, "");
    const data = await getJson(`${root}/api/tags`, {});
    const models = (data.models ?? []) as Array<{ name?: string }>;
    return models
      .filter((model) => typeof model.name === "string")
      .map((model) => ({
        model: model.name as string,
        priceIn: 0,
        priceOut: 0,
        free: true,
        classification: "local",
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
    } catch {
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
}

function safeDetail(text: string, apiKey?: string): string {
  let out = redactSecrets(text);
  if (apiKey) out = out.split(apiKey).join("[REDACTED]");
  return out;
}

function accountOk(kind: string, models: ProviderModel[], detail: string, apiKey?: string): AccountTest {
  return {
    ok: true,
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
    kind,
    modelCount: 0,
    models: [],
    detail: safeDetail(message, apiKey),
  };
}

export async function testAccount(kind: string, account: AccountContext): Promise<AccountTest> {
  try {
    if (kind === "echo") {
      return { ok: true, kind, modelCount: 1, models: ["echo"], detail: "echo ready" };
    }

    if (kind === "openrouter" && account.apiKey) {
      let keyOk = false;
      try {
        await getJson(`${baseUrlFor("openrouter", account)}/key`, bearerHeaders(account.apiKey));
        keyOk = true;
      } catch {
        keyOk = false;
      }
      const models = await listModels(kind, account);
      const detail = keyOk
        ? `OpenRouter key ok, ${models.length} models`
        : `OpenRouter listed ${models.length} models`;
      return accountOk(kind, models, detail, account.apiKey);
    }

    const models = await listModels(kind, account);
    return accountOk(kind, models, `${kind} ok, ${models.length} models`, account.apiKey);
  } catch (err) {
    return accountFail(kind, err, account.apiKey);
  }
}

export interface ChatResult {
  json: Record<string, unknown>;
}

function echoReply(body: Record<string, unknown>): Record<string, unknown> {
  const messages = (body.messages ?? []) as Array<{ role?: string; content?: string | null }>;
  const last = messages[messages.length - 1];
  const lastUser = [...messages].reverse().find((message) => message.role === "user");
  const text = typeof lastUser?.content === "string" ? lastUser.content.trim() : "";
  const usage = { prompt_tokens: 12, completion_tokens: 24, total_tokens: 36 };

  if (last?.role === "tool") {
    const output = typeof last.content === "string" ? last.content.slice(0, 1500) : "";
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
          content: text
            ? `Echo mode (no model configured). You said: ${text}\n\nAdd a provider with \`infaix providers add ollama\` (or openrouter/deepseek/nvidia) to use a real model.`
            : "Echo mode (no model configured).",
        },
        finish_reason: "stop",
      },
    ],
    usage,
  };
}

/** The only origin a DeepSeek key is ever sent to (pattern from DS-Bot's deepseek-services). */
export const DEEPSEEK_ORIGIN = "https://api.deepseek.com";

/** Refuses to send a DeepSeek key anywhere but DeepSeek. Applies to chats and to model lists. */
function assertKeyOrigin(kind: string, account: AccountContext): void {
  if (kind !== "deepseek" || !account.apiKey) return;
  let origin = "";
  try {
    origin = new URL(account.baseUrl).origin;
  } catch {
    // invalid URL falls through to the refusal
  }
  if (origin !== DEEPSEEK_ORIGIN) {
    throw new ApiError(ErrorCodes.PROVIDER_ERROR, `a DeepSeek key is only sent to ${DEEPSEEK_ORIGIN}; this provider points at '${origin || account.baseUrl}'`, 502);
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

function sleep(ms: number, signal: AbortSignal): Promise<void> {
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
    throw new ApiError(ErrorCodes.PROVIDER_ERROR, `provider sent no completion: ${text.slice(0, 400)}`, 502);
  }
  return json;
}

/** With `hooks`, the reply is streamed: text is handed on as it arrives. The result is the whole reply either way. */
export async function chat(
  kind: string,
  account: AccountContext,
  body: Record<string, unknown>,
  signal: AbortSignal,
  sessionId?: string,
  hooks?: StreamHooks,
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
  const base = kind === "deepseek" ? deepseekBody(body) : body;
  let askForUsage = Boolean(hooks);
  const payload = () => {
    const { stream_options: _ignored, ...rest } = base;
    return JSON.stringify({ ...rest, stream: Boolean(hooks), ...(askForUsage ? { stream_options: { include_usage: true } } : {}) });
  };
  const url = `${account.baseUrl.replace(/\/$/, "")}/chat/completions`;
  // Bounded retry for rate limits and provider hiccups: 3 attempts, 500 ms doubling, 10 s cap, Retry-After honoured.
  for (let attempt = 0; ; attempt++) {
    let response: Response;
    try {
      response = await fetch(url, { method: "POST", headers, body: payload(), signal });
    } catch (err) {
      // Retry only failures that happen before the request left: refused connection or failed DNS.
      const code = String((err as { cause?: { code?: unknown } })?.cause?.code ?? "");
      const wait = signal.aborted || !RETRY_NET.has(code) ? undefined : retryDelayMs(attempt, null);
      if (wait === undefined) throw err;
      await sleep(wait, signal);
      continue;
    }
    if (response.ok && hooks && response.body && (response.headers.get("content-type") ?? "").includes("text/event-stream")) {
      return { json: await readCompletionStream(response.body as unknown as AsyncIterable<Uint8Array>, hooks) };
    }
    const text = await response.text();
    if (askForUsage && (response.status === 400 || response.status === 422) && /stream_options|include_usage/.test(text)) {
      // An older server that does not know this option. It refused the request, so nothing was billed.
      askForUsage = false;
      attempt -= 1;
      continue;
    }
    if (response.ok) return { json: parseCompletion(text) };
    const wait = RETRY_STATUS.has(response.status) ? retryDelayMs(attempt, response.headers.get("retry-after")) : undefined;
    if (wait === undefined) {
      throw new ApiError(ErrorCodes.PROVIDER_ERROR, `provider returned ${response.status}: ${text.slice(0, 400)}`, 502);
    }
    await sleep(wait, signal);
  }
}
