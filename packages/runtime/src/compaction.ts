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

export const COMPACTION_PROMPT = `Summarize the conversation for context continuation. Focus on:
- Core goals and decisions made
- Files touched or created
- Current open tasks or blockers
- Any errors encountered and their resolutions
Keep it concise and actionable.`;

interface CompactionOptions {
  keepLast?: number;
  focus?: string;
  summarize: (prompt: string, transcript: string) => Promise<string>;
  preCompact?: () => Promise<string | void>;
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

  // Render the messages to compact into a transcript
  const toCompact = messages.slice(systemEndIdx, adjustedStartIdx);
  const transcript = toCompact
    .map((msg) => {
      let line = `${msg.role}: ${msg.content ?? ""}`;
      if (msg.tool_calls) {
        line += ` [tools: ${JSON.stringify(msg.tool_calls).slice(0, 100)}...]`;
      }
      if (msg.tool_call_id) {
        line += ` [tool_call_id: ${msg.tool_call_id}]`;
      }
      return line;
    })
    .join("\n");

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

  // Call the summarizer
  const summary = await opts.summarize(prompt, transcript);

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
