import { createEvent } from "#contracts";
import { createToolHost } from "./tools.ts";
import { compactMessages, contextUsage, shouldCompact } from "./compaction.ts";
import type { AgentRunOptions, ToolCallRequest } from "./types.ts";

interface ChatMessage {
  role: string;
  content: string | null;
  tool_calls?: unknown[];
  tool_call_id?: string;
}

interface ToolCallAccumulator {
  id: string;
  name: string;
  arguments: string;
}

export interface AgentUsage {
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  provider: string;
  model: string;
  estimated: boolean;
}

export interface AgentResult {
  text: string;
  usage: AgentUsage;
  turns: number;
}

interface GateTurn {
  content: string;
  toolCalls: ToolCallAccumulator[];
  usage: AgentUsage;
}

function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}

function emptyUsage(model: string): AgentUsage {
  return { inputTokens: 0, outputTokens: 0, costUsd: 0, provider: model.split("/")[0] ?? "unknown", model, estimated: true };
}

function applyChunk(turn: GateTurn, chunk: Record<string, unknown>): void {
  const choices = (chunk.choices ?? []) as Array<Record<string, unknown>>;
  const choice = choices[0] ?? {};
  const delta = (choice.delta ?? choice.message ?? {}) as Record<string, unknown>;
  const content = delta.content;
  if (typeof content === "string" && content.length > 0) turn.content += content;
  const toolCalls = (delta.tool_calls ?? []) as Array<Record<string, unknown>>;
  for (const call of toolCalls) {
    const index = typeof call.index === "number" ? call.index : 0;
    const fn = (call.function ?? {}) as Record<string, unknown>;
    const existing = turn.toolCalls[index] ?? { id: "", name: "", arguments: "" };
    if (typeof call.id === "string" && call.id) existing.id = call.id;
    if (typeof fn.name === "string" && fn.name) existing.name = fn.name;
    if (typeof fn.arguments === "string") existing.arguments += fn.arguments;
    turn.toolCalls[index] = existing;
  }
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
  }
}

async function callGate(opts: AgentRunOptions, messages: ChatMessage[], tools: unknown[]): Promise<GateTurn> {
  const response = await fetch(`${opts.gateUrl.replace(/\/$/, "")}/v1/chat/completions`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${opts.routeToken}`,
      "x-infaix-session": opts.sessionId,
    },
    body: JSON.stringify({ model: opts.model, messages, tools, stream: true, max_tokens: 2048, temperature: 0.2 }),
    signal: opts.signal,
  });
  if (!response.ok) {
    const detail = await response.text();
    throw new Error(`gate ${response.status}: ${detail.slice(0, 500)}`);
  }
  const turn: GateTurn = { content: "", toolCalls: [], usage: emptyUsage(opts.model) };
  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.includes("text/event-stream") || !response.body) {
    applyChunk(turn, (await response.json()) as Record<string, unknown>);
    turn.toolCalls = turn.toolCalls.filter(Boolean);
    return turn;
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let newline = buffer.indexOf("\n");
    while (newline >= 0) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (line.startsWith("data:")) {
        const data = line.slice(5).trim();
        if (data && data !== "[DONE]") {
          try {
            applyChunk(turn, JSON.parse(data) as Record<string, unknown>);
          } catch {
            // ignore malformed chunk
          }
        }
      }
      newline = buffer.indexOf("\n");
    }
  }
  turn.toolCalls = turn.toolCalls.filter(Boolean);
  return turn;
}

/** Summarise older messages through the gate (metered like any request, OD-10) and replace them in place. */
async function compactInPlace(
  opts: AgentRunOptions,
  messages: ChatMessage[],
  focus?: string,
  keepLast?: number,
): Promise<{ summary: string; costUsd: number }> {
  let costUsd = 0;
  const result = await compactMessages(messages, {
    keepLast,
    focus,
    preCompact: opts.preCompact,
    summarize: async (prompt, transcript) => {
      const turn = await callGate(opts, [{ role: "system", content: prompt }, { role: "user", content: transcript }], []);
      costUsd += turn.usage.costUsd;
      opts.emit(
        createEvent(
          "usage.recorded",
          { ...turn.usage, purpose: "compaction" },
          { sessionId: opts.sessionId, agentId: opts.agentId },
        ),
      );
      return turn.content;
    },
  });
  if (result.summary) {
    messages.splice(0, messages.length, ...(result.messages as ChatMessage[]));
    opts.emit(
      createEvent(
        "context.compacted",
        {
          before: result.before,
          after: result.after,
          summary: result.summary,
          // Plain user/assistant turns kept verbatim, so a replayed history matches what the model saw.
          kept: result.messages
            .filter((m) => (m.role === "user" || m.role === "assistant") && typeof m.content === "string" && !m.content.startsWith("[Conversation summary]"))
            .map((m) => ({ role: m.role, content: m.content })),
        },
        { sessionId: opts.sessionId, agentId: opts.agentId },
      ),
    );
  }
  return { summary: result.summary, costUsd };
}

/** Manual /compact: summarise the whole stored history except the last exchange. */
export async function compactHistory(opts: AgentRunOptions, focus?: string): Promise<{ summary: string; costUsd: number }> {
  const messages: ChatMessage[] = [{ role: "system", content: opts.systemPrompt }];
  for (const item of opts.history) messages.push({ role: item.role, content: item.content });
  return compactInPlace(opts, messages, focus, 2);
}

export async function runAgent(opts: AgentRunOptions): Promise<AgentResult> {
  const host = createToolHost({
    projectRoot: opts.projectRoot,
    mode: opts.mode,
    policy: opts.policy,
    sessionId: opts.sessionId,
    signal: opts.signal,
    emit: opts.emit,
    requestApproval: opts.requestApproval,
    beforeMutation: opts.beforeMutation,
    preToolUse: opts.preToolUse,
    postToolUse: opts.postToolUse,
    extraTools: opts.extraTools,
    allowedTools: opts.allowedTools,
  });

  const messages: ChatMessage[] = [{ role: "system", content: opts.systemPrompt }];
  for (const item of opts.history) messages.push({ role: item.role, content: item.content });
  messages.push({ role: "user", content: opts.text });

  const total: AgentUsage = emptyUsage(opts.model);
  let lastText = "";
  let turns = 0;

  while (turns < opts.maxTurns) {
    if (opts.signal.aborted) throw new Error("aborted");
    turns += 1;
    const limit = opts.contextLimit ?? 32_000;
    let usage = contextUsage(messages, limit);
    if (shouldCompact(usage, opts.compactThreshold ?? 0.85)) {
      const compacted = await compactInPlace(opts, messages);
      total.costUsd += compacted.costUsd;
      usage = contextUsage(messages, limit);
    }
    opts.emit(createEvent("context.usage", usage, { sessionId: opts.sessionId, agentId: opts.agentId }));
    const turn = await callGate(opts, messages, host.specs);

    if (!turn.usage.estimated) {
      total.inputTokens += turn.usage.inputTokens;
      total.outputTokens += turn.usage.outputTokens;
    } else {
      total.inputTokens += estimateTokens(messages.map((m) => m.content ?? "").join(" "));
      total.outputTokens += estimateTokens(turn.content);
    }
    total.costUsd += turn.usage.costUsd;
    total.provider = turn.usage.provider;
    total.model = turn.usage.model;

    if (turn.content) {
      opts.emit(createEvent("message.assistant.delta", { text: turn.content }, { sessionId: opts.sessionId, agentId: opts.agentId }));
      lastText = turn.content;
    }
    opts.emit(
      createEvent(
        "message.assistant.final",
        { content: turn.content, toolCalls: turn.toolCalls.map((call) => call.name) },
        { sessionId: opts.sessionId, agentId: opts.agentId },
      ),
    );
    opts.emit(
      createEvent(
        "usage.recorded",
        {
          provider: turn.usage.provider,
          model: turn.usage.model,
          inputTokens: turn.usage.inputTokens,
          outputTokens: turn.usage.outputTokens,
          costUsd: turn.usage.costUsd,
          estimated: turn.usage.estimated,
        },
        { sessionId: opts.sessionId, agentId: opts.agentId },
      ),
    );

    if (turn.toolCalls.length === 0) {
      return { text: lastText, usage: total, turns };
    }

    messages.push({
      role: "assistant",
      content: turn.content || null,
      tool_calls: turn.toolCalls.map((call) => ({
        id: call.id,
        type: "function",
        function: { name: call.name, arguments: call.arguments },
      })),
    });

    for (const call of turn.toolCalls) {
      if (opts.signal.aborted) throw new Error("aborted");
      let args: Record<string, unknown> = {};
      try {
        args = call.arguments ? (JSON.parse(call.arguments) as Record<string, unknown>) : {};
      } catch {
        args = {};
      }
      const request: ToolCallRequest = { id: call.id || `call_${turns}`, name: call.name, arguments: args };
      opts.emit(createEvent("tool.requested", { id: request.id, name: request.name, arguments: args }, { sessionId: opts.sessionId, agentId: opts.agentId }));
      const result = await host.run(request);
      opts.emit(
        createEvent(
          "tool.finished",
          { id: request.id, name: request.name, ok: result.ok, output: result.output.slice(0, 8000) },
          { sessionId: opts.sessionId, agentId: opts.agentId },
        ),
      );
      messages.push({ role: "tool", tool_call_id: request.id, content: result.output });
    }
  }

  return { text: lastText, usage: total, turns };
}
