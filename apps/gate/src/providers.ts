import { ApiError, ErrorCodes } from "#contracts";
import { redactSecrets } from "#security";

export interface ProviderModel {
  model: string;
  priceIn: number | null;
  priceOut: number | null;
  free: boolean;
  classification: string;
  local: boolean;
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

async function getJson(url: string, headers: Record<string, string>): Promise<Record<string, unknown>> {
  const response = await fetch(url, { headers });
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    const suffix = text ? `: ${text.slice(0, 400)}` : "";
    throw new ApiError(ErrorCodes.PROVIDER_ERROR, `${url} returned ${response.status}${suffix}`, 502);
  }
  return (await response.json()) as Record<string, unknown>;
}

export async function listModels(kind: string, account: AccountContext): Promise<ProviderModel[]> {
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
      .map((model) => modelId(model))
      .filter(Boolean)
      .map((model) => ({
        model,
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
      rows.push({ model: id, ...parseListedPrices(model), local: false });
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
      rows.push({ model: id, ...parseOpenCodeGoPrices(model), local: false });
    }
    return rows;
  }
  if (account.baseUrl) {
    try {
      const data = await getJson(`${trimBase(account.baseUrl)}/models`, bearerHeaders(account.apiKey));
      return asModelList(data)
        .map((model) => modelId(model))
        .filter(Boolean)
        .map((model) => ({
          model,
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

export async function chat(
  kind: string,
  account: AccountContext,
  body: Record<string, unknown>,
  signal: AbortSignal,
  sessionId?: string,
): Promise<ChatResult> {
  if (kind === "echo") return { json: echoReply(body) };

  if (!account.baseUrl) {
    throw new ApiError(ErrorCodes.PROVIDER_ERROR, `provider '${kind}' has no base URL`, 502);
  }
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
  const response = await fetch(`${account.baseUrl.replace(/\/$/, "")}/chat/completions`, {
    method: "POST",
    headers,
    body: JSON.stringify({ ...body, stream: false }),
    signal,
  });
  const text = await response.text();
  if (!response.ok) {
    throw new ApiError(ErrorCodes.PROVIDER_ERROR, `provider returned ${response.status}: ${text.slice(0, 400)}`, 502);
  }
  return { json: JSON.parse(text) as Record<string, unknown> };
}
