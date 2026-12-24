import { headTail } from "./output.ts";

interface ChatMessageLike {
  role: string;
  content: string | null;
  tool_calls?: unknown[];
  tool_call_id?: string;
}

export interface ContextUsage {
  used: number;
  limit: number;
  pct: number;
}

/**
 * Estimate tokens for messages: ceil(chars/4) + 4 per message.
 * Includes JSON serialization of tool_calls.
 * ponytail: assumes 1 token ≈ 4 chars; use real tokenizer if precision matters
 */
export function estimateTokens(messages: Array<{ role: string; content: string | null; tool_calls?: unknown }>): number {
  let total = 0;
  for (const msg of messages) {
    // 4 baseline tokens per message
    total += 4;
    // content tokens
    if (msg.content) {
      total += Math.ceil(msg.content.length / 4);
    }
    // tool_calls tokens
    if (msg.tool_calls) {
      const serialized = JSON.stringify(msg.tool_calls);
      total += Math.ceil(serialized.length / 4);
    }
  }
  return total;
}

export function contextUsage(messages: Array<{ role: string; content: string | null; tool_calls?: unknown }>, limit: number): ContextUsage {
  const used = estimateTokens(messages);
  return { used, limit, pct: used / limit };
}

export function shouldCompact(usage: ContextUsage, threshold = 0.85): boolean {
  return usage.pct >= threshold;
}

const PRUNE_MIN_CHARS = 600;

/**
 * Replace old tool output with a one-line stub. Free, and usually enough to avoid a paid summary.
 * The last `keepLast` messages stay whole; `clipKept` also shortens those, for a request that already overflowed.
 * Subagent results stay, because repeating them costs money. Returns the number of characters saved.
 */
export function pruneToolResults(messages: ChatMessageLike[], opts: { keepLast?: number; clipKept?: number } = {}): number {
  const calls = new Map<string, string>();
  const names = new Map<string, string>();
  for (const msg of messages) {
    for (const call of (msg.tool_calls ?? []) as Array<{ id?: string; function?: { name?: string; arguments?: string } }>) {
      if (!call.id || !call.function) continue;
      names.set(call.id, call.function.name ?? "");
      calls.set(call.id, `${call.function.name} ${(call.function.arguments ?? "").slice(0, 160)}`);
    }
  }
  const keepFrom = messages.length - (opts.keepLast ?? 6);
  let saved = 0;
  messages.forEach((msg, i) => {
    if (msg.role !== "tool" || !msg.content || msg.content.length < PRUNE_MIN_CHARS) return;
    const id = msg.tool_call_id ?? "";
    let next = msg.content;
    if (i < keepFrom && names.get(id) !== "task") {
      next = `[Old output of ${calls.get(id) ?? "a tool"} removed to save space (${msg.content.length} characters). Run it again if you need it.]`;
    } else if (opts.clipKept) {
      next = headTail(msg.content, opts.clipKept);
    }
    if (next.length >= msg.content.length) return;
    saved += msg.content.length - next.length;
    messages[i] = { ...msg, content: next };
  });
  return saved;
}

export const COMPACTION_PROMPT = `Summarize the conversation for context continuation. Focus on:
- Core goals and decisions made
- Files touched or created
- Current open tasks or blockers
- Any errors encountered and their resolutions
Keep it concise and actionable.`;

interface CompactionOptions {
  keepLast?: number;
  focus?: string;
  /** The current request. Kept word for word, even when the message holding it is summarised away. */
  task?: string;
  summarize: (prompt: string, transcript: string) => Promise<string>;
  preCompact?: () => Promise<string | void>;
  /** The most characters the summarising model can take at once. */
  maxChars?: number;
}

export interface CompactionResult {
  messages: ChatMessageLike[];
  before: number;
  after: number;
  summary: string;
}

export async function compactMessages(
  messages: ChatMessageLike[],
  opts: CompactionOptions,
): Promise<CompactionResult> {
  const keepLast = opts.keepLast ?? 6;
  const before = estimateTokens(messages);

  // Find the index where we should start compacting
  // We always keep leading system messages and the last keepLast messages
  let systemEndIdx = 0;
  while (systemEndIdx < messages.length && messages[systemEndIdx].role === "system") {
    systemEndIdx++;
  }

  const compactStartIdx = Math.max(systemEndIdx, messages.length - keepLast);

  // If nothing to compact, return unchanged
  if (systemEndIdx >= compactStartIdx) {
    return {
      messages,
      before,
      after: before,
      summary: "",
    };
  }

  // Check if the kept window starts with a "tool" message
  // If so, extend backwards to include the assistant message with tool_calls
  let adjustedStartIdx = compactStartIdx;
  if (messages[adjustedStartIdx]?.role === "tool") {
    // Find the preceding assistant message with tool_calls
    for (let i = adjustedStartIdx - 1; i >= systemEndIdx; i--) {
      if (messages[i].role === "assistant" && messages[i].tool_calls) {
        adjustedStartIdx = i;
        break;
      }
    }
  }

  // If adjustment left nothing to compact, return unchanged
  if (systemEndIdx >= adjustedStartIdx) {
    return {
      messages,
      before,
      after: before,
      summary: "",
    };
  }

  // Build the prompt for summarization
  let prompt = COMPACTION_PROMPT;
  if (opts.focus) {
    prompt += `\n\nFocus area: ${opts.focus}`;
  }
  if (opts.preCompact) {
    const preCompactText = await opts.preCompact();
    if (preCompactText) {
      prompt += `\n\nAdditional context:\n${preCompactText}`;
    }
  }

  // Render the messages to compact into a transcript
  const toCompact = messages.slice(systemEndIdx, adjustedStartIdx);
  const render = (perMessage: number) =>
    toCompact
      .map((msg) => {
        let line = `${msg.role}: ${headTail(msg.content ?? "", perMessage)}`;
        if (msg.tool_calls) {
          line += ` [tools: ${JSON.stringify(msg.tool_calls).slice(0, Math.min(400, perMessage))}]`;
        }
        if (msg.tool_call_id) {
          line += ` [tool_call_id: ${msg.tool_call_id}]`;
        }
        return line;
      })
      .join("\n");
  // The model that writes the summary has a limit too, and can be much smaller than the one that filled the
  // conversation. Shorten every message before dropping any.
  const most = Math.max(2_000, (opts.maxChars ?? Infinity) - prompt.length);
  let transcript = render(6_000);
  for (const perMessage of [2_000, 700, 250]) {
    if (transcript.length <= most) break;
    transcript = render(perMessage);
  }
  if (transcript.length > most) transcript = headTail(transcript, most);

  // Call the summarizer
  let summary = (await opts.summarize(prompt, transcript)).trim();
  if (!summary) return { messages, before, after: before, summary: "" };
  if (opts.task && !messages.slice(adjustedStartIdx).some((msg) => msg.role === "user" && msg.content === opts.task)) {
    summary += `\n\n[Current request, word for word]\n${opts.task}`;
  }

  // Build the new messages array
  const result: ChatMessageLike[] = [
    // Keep leading system messages
    ...messages.slice(0, systemEndIdx),
    // Insert the summary as a user message
    { role: "user", content: `[Conversation summary]\n${summary}` },
    // Keep the adjusted kept messages
    ...messages.slice(adjustedStartIdx),
  ];

  const after = estimateTokens(result);

  return {
    messages: result,
    before,
    after,
    summary,
  };
}
