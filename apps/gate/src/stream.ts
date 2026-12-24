// Reads a provider's streamed completion: hands text on as it arrives and assembles the whole reply for accounting.
import { ApiError, ErrorCodes } from "#contracts";
import { failureOfError } from "./failure.ts";

export interface StreamHooks {
  onText: (text: string) => void;
  /** Called for every piece received, visible or not (reasoning, tool arguments, provider pings). */
  onActivity: () => void;
}

interface ToolCall {
  id?: string;
  type: "function";
  function: { name: string; arguments: string };
}

export class CompletionAssembler {
  private content = "";
  private hiddenChars = 0;
  private readonly toolCalls: ToolCall[] = [];
  private readonly slots = new Map<number, number>();
  private finishReason: string | undefined;
  private usage: Record<string, unknown> | undefined;

  get complete(): boolean {
    return this.finishReason !== undefined;
  }

  /** Adds one chunk and returns its visible text. */
  add(chunk: Record<string, unknown>): string {
    if (chunk.error) {
      const error = chunk.error as { message?: unknown };
      throw new ApiError(ErrorCodes.PROVIDER_ERROR, `provider failed mid-reply: ${typeof error.message === "string" ? error.message : JSON.stringify(chunk.error).slice(0, 400)}`, 502, failureOfError(chunk.error, JSON.stringify(chunk.error)));
    }
    if (chunk.usage && typeof chunk.usage === "object") this.usage = chunk.usage as Record<string, unknown>;
    const choice = (Array.isArray(chunk.choices) ? chunk.choices[0] : undefined) as Record<string, unknown> | undefined;
    if (!choice) return "";
    if (typeof choice.finish_reason === "string") this.finishReason = choice.finish_reason;
    const delta = (choice.delta ?? choice.message ?? {}) as Record<string, unknown>;
    const reasoning = delta.reasoning_content ?? delta.reasoning;
    if (typeof reasoning === "string") this.hiddenChars += reasoning.length;
    if (Array.isArray(delta.tool_calls)) for (const call of delta.tool_calls) this.addToolCall(call as Record<string, unknown>);
    const text = typeof delta.content === "string" ? delta.content : "";
    this.content += text;
    return text;
  }

  private addToolCall(piece: Record<string, unknown>): void {
    const fn = (piece.function ?? {}) as Record<string, unknown>;
    const id = typeof piece.id === "string" && piece.id ? piece.id : undefined;
    const index = typeof piece.index === "number" ? piece.index : undefined;
    let at = index === undefined ? this.toolCalls.length - 1 : (this.slots.get(index) ?? -1);
    // Some providers leave the index out, or send 0 for every call. A new id with a name is a new call.
    const current = this.toolCalls[at];
    if (!current || (id && current.id && id !== current.id && fn.name) || (index === undefined && !id && fn.name)) {
      at = this.toolCalls.push({ type: "function", function: { name: "", arguments: "" } }) - 1;
      if (index !== undefined) this.slots.set(index, at);
    }
    const call = this.toolCalls[at];
    if (id) call.id = id;
    if (typeof fn.name === "string" && fn.name) call.function.name = fn.name;
    if (typeof fn.arguments === "string") call.function.arguments += fn.arguments;
    else if (fn.arguments && typeof fn.arguments === "object") call.function.arguments = JSON.stringify(fn.arguments);
  }

  /** The reply in the same shape as a non-streamed one. */
  result(): Record<string, unknown> {
    return {
      choices: [
        {
          index: 0,
          message: { role: "assistant", content: this.content, ...(this.toolCalls.length ? { tool_calls: this.toolCalls } : {}) },
          finish_reason: this.finishReason,
        },
      ],
      ...(this.usage ? { usage: this.usage } : {}),
      hidden_chars: this.hiddenChars,
    };
  }
}

export async function readCompletionStream(body: AsyncIterable<Uint8Array>, hooks: StreamHooks): Promise<Record<string, unknown>> {
  const reply = new CompletionAssembler();
  const decoder = new TextDecoder();
  let buffer = "";
  let done = false;
  const readLine = (raw: string) => {
    const line = raw.trim();
    if (!line.startsWith("data:")) return;
    const data = line.slice(5).trim();
    if (data === "[DONE]") {
      done = true;
      return;
    }
    if (!data) return;
    let chunk: Record<string, unknown>;
    try {
      chunk = JSON.parse(data) as Record<string, unknown>;
    } catch {
      return; // one broken line; a reply that never completes is caught below
    }
    const text = reply.add(chunk);
    if (text) hooks.onText(text);
  };
  for await (const bytes of body) {
    hooks.onActivity();
    buffer += decoder.decode(bytes, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    lines.forEach(readLine);
    if (done) break;
  }
  if (buffer && !done) readLine(buffer);
  if (!done && !reply.complete) throw new ApiError(ErrorCodes.PROVIDER_ERROR, "the provider's reply stopped before it was complete", 502, { why: "down", answered: true });
  return reply.result();
}
