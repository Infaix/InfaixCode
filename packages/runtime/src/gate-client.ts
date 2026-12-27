// One model request through the spend gate: sends it, reads the JSON or SSE reply, and reports failures as errors.
import type { Failure, Why } from "#contracts";
import type { AgentRunOptions } from "./types.ts";
import { withPictures } from "#platform";

export interface ChatMessage {
  role: string;
  content: string | null;
  tool_calls?: unknown[];
  tool_call_id?: string;
}

export interface RawToolCall {
  id: string;
  name: string;
  arguments: string;
}

export interface AgentUsage {
  inputTokens: number;
  /** The part of the input that came from the provider's cache. */
  cacheReadTokens?: number;
  outputTokens: number;
  costUsd: number;
  provider: string;
  model: string;
  estimated: boolean;
}

export interface GateTurn {
  content: string;
  toolCalls: RawToolCall[];
  usage: AgentUsage;
  /** "length" means the reply was cut off at max_tokens. */
  finishReason?: string;
}

function failureIn(body: string): Failure {
  try {
    return (JSON.parse(body) as { error?: { details?: Failure } }).error?.details ?? {};
  } catch {
    return {};
  }
}

export class GateError extends Error {
  readonly status: number;
  /** Set when the model, not the request, was the problem. */
  readonly why?: Why;
  readonly retryAt?: string;
  constructor(status: number, detail: string, failure: Failure = failureIn(detail)) {
    super(`gate ${status}: ${detail.slice(0, 500)}`);
    this.status = status;
    this.why = failure.why;
    this.retryAt = failure.retryAt;
  }

  /** The provider said the request does not fit the model's context window. Budget refusals (402) never count. */
  get contextOverflow(): boolean {
    return (
      this.status !== 402 &&
      /context[_ ]?(length|window|limit|size)|maximum context|too many (input )?tokens|(prompt|input|request) is too (long|large)/i.test(this.message)
    );
  }

  /** The model takes no pictures. Providers say so in many ways, always before it ran. A picture that is too large, or a
   *  model that is gone, is something else: asking again without the picture would hide it. */
  get blind(): boolean {
    // The gate knows it from the provider's list.
    if ((this.why as string | undefined) === "no_pictures") return true;
    // OpenRouter says it with a 404, which otherwise means that the model is gone.
    if (this.why && (this.why as string) !== "gone" || ![400, 404, 415, 422].includes(this.status) && !/provider returned 4(00|04|15|22)\b/.test(this.message)) return false;
    const eyes = "(image|vision|picture|multi-?modal)";
    return [
      /no_pictures|content (must|should) be a (valid )?string|unknown (variant|content type|part type)[^.]{0,20}image_url/i,
      new RegExp(`(not|n't|no|without) (currently |yet )?(support\\w*|accept\\w*|allow\\w*|capable of|a)( for| of| any)?( \\w+){0,2} ${eyes}`, "i"),
      new RegExp(`${eyes}\\w*( \\w+){0,2} (is|are) (not|un)\\s?(supported|enabled|available|allowed|accepted)`, "i"),
      new RegExp(`no endpoints found that support ${eyes}`, "i"),
      new RegExp(`(no|not have|not have any|lacks?) ${eyes} (capabilit|support|input)`, "i"),
      /at most 0 image|image_url is only supported by/i,
    ].some((said) => said.test(this.message));
  }

  /** Refused before the model ran, so asking again with a smaller output limit cannot pay twice. */
  get refused(): boolean {
    return this.status === 402 || /provider returned 4(00|13|22)\b/.test(this.message);
  }
}

export function emptyUsage(model: string): AgentUsage {
  return { inputTokens: 0, outputTokens: 0, costUsd: 0, provider: model.split("/")[0] ?? "unknown", model, estimated: true };
}

function applyChunk(turn: GateTurn, chunk: Record<string, unknown>): void {
  if (chunk.error) {
    const error = chunk.error as { message?: unknown; details?: Failure };
    // No details at all means the reply could not finish; an empty object is the gate saying the request itself was wrong.
    const failure: Failure = error && typeof error === "object" && error.details ? error.details : { why: "down" };
    throw new GateError(502, typeof error === "object" && typeof error.message === "string" ? error.message : JSON.stringify(chunk.error), failure);
  }
  const choice = ((chunk.choices ?? []) as Array<Record<string, unknown>>)[0] ?? {};
  if (typeof choice.finish_reason === "string") turn.finishReason = choice.finish_reason;
  const delta = (choice.delta ?? choice.message ?? {}) as Record<string, unknown>;
  if (typeof delta.content === "string") turn.content += delta.content;
  const toolCalls = (delta.tool_calls ?? []) as Array<Record<string, unknown>>;
  toolCalls.forEach((call, position) => {
    // Streamed pieces carry an index. Whole replies do not, so there the position in the list is the index.
    const index = typeof call.index === "number" ? call.index : position;
    const fn = (call.function ?? {}) as Record<string, unknown>;
    const existing = turn.toolCalls[index] ?? { id: "", name: "", arguments: "" };
    if (typeof call.id === "string" && call.id) existing.id = call.id;
    if (typeof fn.name === "string" && fn.name) existing.name = fn.name;
    if (typeof fn.arguments === "string") existing.arguments += fn.arguments;
    else if (fn.arguments && typeof fn.arguments === "object") existing.arguments = JSON.stringify(fn.arguments);
    turn.toolCalls[index] = existing;
  });
  const usage = chunk.usage as Record<string, unknown> | undefined;
  if (usage) {
    turn.usage.inputTokens = Number(usage.prompt_tokens ?? usage.input_tokens ?? turn.usage.inputTokens);
    turn.usage.outputTokens = Number(usage.completion_tokens ?? usage.output_tokens ?? turn.usage.outputTokens);
    turn.usage.estimated = false;
  }
  const infaix = chunk.infaix as Record<string, unknown> | undefined;
  if (infaix) {
    if (typeof infaix.provider === "string") turn.usage.provider = infaix.provider;
    if (typeof infaix.model === "string") turn.usage.model = infaix.model;
    if (typeof infaix.costUsd === "number") turn.usage.costUsd = infaix.costUsd;
    if (typeof infaix.cacheReadTokens === "number" && infaix.cacheReadTokens > 0) turn.usage.cacheReadTokens = infaix.cacheReadTokens;
    if (typeof infaix.estimated === "boolean") turn.usage.estimated = infaix.estimated;
  }
}

export async function callGate(
  opts: Pick<AgentRunOptions, "gateUrl" | "routeToken" | "sessionId" | "model" | "signal">,
  messages: ChatMessage[],
  tools: unknown[],
  maxTokens: number,
  /** Called with each piece of the answer as it arrives. */
  onText: (text: string) => void = () => {},
  /** False once the model has said that it cannot see. */
  sees = true,
): Promise<GateTurn> {
  const response = await fetch(`${opts.gateUrl.replace(/\/$/, "")}/v1/chat/completions`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${opts.routeToken}`,
      "x-infaix-session": opts.sessionId,
    },
    body: JSON.stringify({ model: opts.model, messages: withPictures(messages, sees), tools, stream: true, max_tokens: maxTokens, temperature: 0.2 }),
    signal: opts.signal,
  });
  if (!response.ok) throw new GateError(response.status, await response.text());

  const turn: GateTurn = { content: "", toolCalls: [], usage: emptyUsage(opts.model) };
  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.includes("text/event-stream") || !response.body) {
    let json: Record<string, unknown>;
    try {
      json = (await response.json()) as Record<string, unknown>;
    } catch {
      // The body of the reply broke off or was unreadable: another model may go on.
      throw new GateError(502, "the reply stopped before it was complete", { why: "down" });
    }
    applyChunk(turn, json);
    if (turn.content) onText(turn.content);
    turn.toolCalls = turn.toolCalls.filter(Boolean);
    return turn;
  }

  let finished = false;
  const readLine = (raw: string) => {
    const line = raw.trim();
    if (!line.startsWith("data:")) return;
    const data = line.slice(5).trim();
    if (data === "[DONE]") finished = true;
    if (!data || data === "[DONE]") return;
    let chunk: Record<string, unknown>;
    try {
      chunk = JSON.parse(data) as Record<string, unknown>;
    } catch {
      return; // one malformed chunk; a reply that never finishes is caught below
    }
    const before = turn.content.length;
    applyChunk(turn, chunk);
    if (turn.content.length > before) onText(turn.content.slice(before));
  };
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for await (const value of response.body as unknown as AsyncIterable<Uint8Array>) {
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      lines.forEach(readLine);
    }
  } catch (err) {
    // The gate or the provider dropped the connection mid-reply: the model could not finish, so the next one may go on.
    if (err instanceof GateError) throw err;
    throw new GateError(502, "the reply stopped before it was complete", { why: "down" });
  }
  if (buffer) readLine(buffer);
  if (!finished && !turn.finishReason) throw new GateError(502, "the reply stopped before it was complete", { why: "down" });
  turn.toolCalls = turn.toolCalls.filter(Boolean);
  return turn;
}
