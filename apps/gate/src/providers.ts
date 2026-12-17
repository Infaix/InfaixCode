import { ApiError, ErrorCodes } from "#contracts";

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
  openai: "https://api.openai.com/v1",
  "openai-compatible": "",
};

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

async function getJson(url: string, headers: Record<string, string>): Promise<Record<string, unknown>> {
  const response = await fetch(url, { headers });
  if (!response.ok) {
    throw new ApiError(ErrorCodes.PROVIDER_ERROR, `${url} returned ${response.status}`, 502);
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
    const data = await getJson(`${account.baseUrl.replace(/\/$/, "")}/models`, {});
    const models = (data.data ?? []) as Array<Record<string, unknown>>;
    return models
      .filter((model) => typeof model.id === "string")
      .map((model) => {
        const pricing = (model.pricing ?? {}) as Record<string, string>;
        const priceIn = Number(pricing.prompt ?? NaN);
        const priceOut = Number(pricing.completion ?? NaN);
        const known = Number.isFinite(priceIn) && Number.isFinite(priceOut);
        const free = known && priceIn === 0 && priceOut === 0;
        return {
          model: model.id as string,
          priceIn: known ? priceIn : null,
          priceOut: known ? priceOut : null,
          free,
          classification: free ? "verified_free" : "unclassified",
          local: false,
        };
      });
  }
  if (account.baseUrl) {
    try {
      const data = await getJson(
        `${account.baseUrl.replace(/\/$/, "")}/models`,
        account.apiKey ? { authorization: `Bearer ${account.apiKey}` } : {},
      );
      const models = (data.data ?? data.models ?? []) as Array<Record<string, unknown>>;
      return models
        .map((model) => (typeof model.id === "string" ? model.id : typeof model.name === "string" ? model.name : ""))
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

export async function chat(kind: string, account: AccountContext, body: Record<string, unknown>, signal: AbortSignal): Promise<ChatResult> {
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
