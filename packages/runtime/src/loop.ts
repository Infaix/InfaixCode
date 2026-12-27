// The agent loop: ask the model, run the tools it calls, repeat until it answers.
// Recovery rules follow DeepSeek Harness (prune, then compact, then retry on overflow) and Hermes (cut-off replies,
// empty replies, repeated calls, one last answer at the step limit).
import { ADDED, createEvent, modelText, whyText } from "#contracts";
import type { Failure, Why } from "#contracts";
import { compactMessages, estimateTokens, pruneToolResults, shouldCompact } from "./compaction.ts";
import type { ContextUsage } from "./compaction.ts";
import { GateError, callGate, emptyUsage } from "./gate-client.ts";
import type { AgentUsage, ChatMessage, GateTurn, RawToolCall } from "./gate-client.ts";
import { RepeatGuard } from "./guardrails.ts";
import { headTail } from "./output.ts";
import { parseToolArguments } from "./tool-args.ts";
import { SAVED_NOTE, createToolHost, savedNote } from "./tools.ts";
import type { AgentRunOptions, ToolHost, ToolResult } from "./types.ts";
import { hasPictures } from "#platform";

export type { AgentUsage } from "./gate-client.ts";

export interface AgentResult {
  text: string;
  usage: AgentUsage;
  turns: number;
  /** "max_turns": the step limit ended the run, not the model. */
  stopReason: "done" | "max_turns";
}

/** Output limit per reply. Doubled when a reply is cut off, up to the maximum. */
const OUTPUT_TOKENS = 4_096;
const MAX_OUTPUT_TOKENS = 16_384;
const MAX_CONTINUATIONS = 3;
/** How long a finished answer waits for checks that are still going on. */
const LAST_CHECK_MS = 8_000;
const MAX_TOOL_OUTPUT = 64 * 1024;
/** Steps that only read, and subagents, run side by side when the model asks for several at once, up to this many. */
const SIDE_BY_SIDE: Record<string, number> = { task: 3, read: 8, ls: 8, glob: 8, grep: 8, web_fetch: 8, web_search: 8 };

const CONTINUE = "Your reply was cut off at the length limit. Continue from exactly where it stopped, without repeating anything.";
const EMPTY = "Your last reply was empty. Continue the task, or give your final answer.";

export async function runAgent(opts: AgentRunOptions): Promise<AgentResult> {
  return new AgentRun(opts).run();
}

/** A conversation longer than this is summarised when another model takes over. */
const SWITCH_TOKENS = 8_000;

/** Manual /compact: summarise the whole stored history except the last exchange. */
export async function compactHistory(opts: AgentRunOptions, focus?: string): Promise<{ summary: string; costUsd: number }> {
  const messages: ChatMessage[] = [{ role: "system", content: opts.systemPrompt }];
  messages.push(...opts.history);
  // The last exchange is your last message and everything the agent did about it.
  const last = messages.findLastIndex((message) => message.role === "user");
  return compactInPlace(opts, messages, { focus, keepLast: Math.max(2, messages.length - last) });
}

/** Summarise older messages through the gate (metered like any request, OD-10) and replace them in place. */
async function compactInPlace(
  opts: AgentRunOptions,
  messages: ChatMessage[],
  extra: { focus?: string; keepLast?: number; task?: string; limit?: number },
): Promise<{ summary: string; costUsd: number }> {
  let costUsd = 0;
  const ctx = { sessionId: opts.sessionId, agentId: opts.agentId };
  const result = await compactMessages(messages, {
    ...extra,
    preCompact: opts.preCompact,
    // Three characters a token, because code and other languages take more tokens than plain English.
    maxChars: Math.max(4_000, ((extra.limit ?? opts.contextLimit ?? 32_000) - OUTPUT_TOKENS - 1_500) * 3),
    summarize: async (prompt, transcript) => {
      const turn = await callGate(opts, [{ role: "system", content: prompt }, { role: "user", content: transcript }], [], OUTPUT_TOKENS);
      costUsd += turn.usage.costUsd;
      opts.emit(createEvent("usage.recorded", { ...turn.usage, purpose: "compaction" }, ctx));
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
          // What the model still sees word for word, tool calls and results included, so the next message starts from the same.
          kept: result.messages
            .filter((m) => m.role !== "system" && !m.content?.startsWith("[Conversation summary]"))
            .map((m) => ({ ...m, content: m.content === null ? null : headTail(m.content, m.role === "tool" ? 4_000 : 64_000) })),
        },
        ctx,
      ),
    );
  }
  return { summary: result.summary, costUsd };
}

interface PreparedCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
  error?: string;
}

/** What the provider itself said, without the wrapping around it. */
export function ownWords(text: string): string {
  const parse = (from: string): any => {
    try {
      return JSON.parse(from.slice(from.indexOf("{")));
    } catch {
      return undefined;
    }
  };
  // The gate wraps what the provider sent, which is often JSON itself.
  let said = text.replace(/^gate \d+: /, "");
  for (let depth = 0; depth < 2; depth += 1) {
    const body = parse(said);
    const inner = body?.error?.message ?? body?.message ?? body?.detail ?? body?.error;
    if (typeof inner !== "string" || !inner) break;
    said = inner;
  }
  return said.slice(0, 300);
}

/** The run ended because a model could not answer. Says which one, so the user can go on with another. */
export class ModelError extends Error {
  readonly model: string;
  readonly failure: Failure;
  constructor(message: string, model: string, cause: GateError) {
    super(`${message}\nThe provider said: ${ownWords(cause.message)}`);
    this.model = model;
    this.failure = { why: cause.why, retryAt: cause.retryAt };
  }
}

class AgentRun {
  private opts: AgentRunOptions;
  private readonly host: ToolHost;
  private readonly messages: ChatMessage[];
  private readonly total: AgentUsage;
  private readonly guard = new RepeatGuard();
  private readonly usedIds = new Set<string>();
  /** What the user wants, with what was added on the way. */
  private task: string;
  private limit = 0;
  private toolOutputMax = 0;
  private readonly fallbacks: NonNullable<AgentRunOptions["fallbacks"]>;
  /** What each model said that could not go on. */
  private readonly failed: string[] = [];
  /** Models that refused a picture in this run. */
  private readonly blind = new Set<string>();
  private requests = 0;
  private outputTokens = OUTPUT_TOKENS;
  private canGrowOutput = true;
  /** Prompt size the provider last reported, and how many messages it covered. More exact than the estimate. */
  private measured: { tokens: number; messages: number } | undefined;
  /** After a failed compaction, wait until the conversation has grown before paying for another. */
  private nextCompactionAt = 0;

  constructor(opts: AgentRunOptions) {
    this.opts = opts;
    this.task = opts.text;
    this.host = createToolHost({ ...opts, outputMax: () => this.toolOutputMax });
    this.messages = [
      { role: "system", content: opts.systemPrompt },
      ...opts.history,
      { role: "user", content: opts.text },
    ];
    this.total = emptyUsage(opts.model);
    this.fallbacks = [...(opts.fallbacks ?? [])];
    this.sizeTo(opts.contextLimit);
  }

  private sizeTo(contextLimit = 32_000): void {
    this.limit = contextLimit;
    // One result may use at most a quarter of the context window (4 characters per token).
    this.toolOutputMax = Math.min(MAX_TOOL_OUTPUT, Math.max(4_000, this.limit));
  }

  /**
   * The model cannot answer: the next one takes over the conversation as it stands, so finished steps are not repeated.
   * Only when nothing of the reply was shown. False when no model is left.
   */
  private async goOn(why: Why, retryAt: string | undefined, tools: unknown[]): Promise<boolean> {
    const from = this.opts.model;
    this.failed.push(`- ${whyText(from, why, retryAt)}`);
    const next = this.fallbacks.shift();
    if (!next) return false;
    this.opts = { ...this.opts, model: next.model, contextLimit: next.contextLimit };
    this.emit("model.switched", { from, to: next.model, why, retryAt, text: `${whyText(from, why)}. Going on with ${modelText(next.model)}.` });
    this.sizeTo(next.contextLimit);
    this.measured = undefined;
    this.nextCompactionAt = 0;
    this.outputTokens = OUTPUT_TOKENS;
    this.canGrowOutput = true;
    await this.fitContext(tools);
    return true;
  }

  async run(): Promise<AgentResult> {
    // A new model has none of this conversation in its cache and would pay for every word of it. A short one stays as it is.
    if (this.opts.switched && estimateTokens(this.opts.history) > SWITCH_TOKENS) await this.fitContext(this.host.specs, true);
    let turns = 0;
    let lastText = "";
    let cutOff = ""; // text of a reply being continued
    let continuations = 0;
    let emptyReplies = 0;
    let answered = false; // whether lastText was a reply, and not words beside a step

    while (turns < this.opts.maxTurns) {
      turns += 1;
      this.hear();
      const turn = await this.ask(this.host.specs);
      if (turn.content) [lastText, answered] = [cutOff + turn.content, turn.toolCalls.length === 0];

      if (turn.toolCalls.length > 0) {
        cutOff = "";
        emptyReplies = 0;
        if (turn.finishReason === "length") this.growOutput();
        await this.runTools(turn);
        continue;
      }
      if (turn.finishReason === "length" && turn.content && continuations < MAX_CONTINUATIONS) {
        continuations += 1;
        cutOff += turn.content;
        this.growOutput();
        this.messages.push({ role: "assistant", content: turn.content }, { role: "user", content: CONTINUE });
        continue;
      }
      if (!turn.content.trim() && !cutOff) {
        emptyReplies += 1;
        if (emptyReplies === 1) {
          this.growOutput(turn.finishReason === "length");
          this.messages.push({ role: "user", content: EMPTY });
          continue;
        }
        // Reporting success with no answer would hide the failure from the user and from mission loops.
        if (!lastText) throw new Error("the model returned an empty reply twice");
        if (!answered) lastText = this.note(lastText, "[The model stopped here without a final answer. Check what it did.]");
      }
      if (turn.finishReason === "length" && turn.content) lastText = this.note(lastText, "[The answer was cut off here: it is longer than this model may write.]");
      // A check that was still going on when it finished. Errors it brought in are part of the job.
      const late = turns < this.opts.maxTurns && !this.opts.signal.aborted ? await this.host.late?.(LAST_CHECK_MS) : undefined;
      if (late) {
        this.emit("check.found", { text: late });
        this.messages.push({ role: "assistant", content: cutOff + turn.content }, { role: "user", content: `${ADDED}\n${late}\nFix what your change broke, then finish. If it is not from your change, say so.` });
        cutOff = "";
        continue;
      }
      // Something was written while it answered: that is the next thing to do, not a new run.
      if (turns < this.opts.maxTurns && this.hear(turn.content)) {
        cutOff = "";
        continue;
      }
      return { text: lastText, usage: this.total, turns, stopReason: "done" };
    }
    return { text: await this.lastAnswer(turns, lastText), usage: this.total, turns, stopReason: "max_turns" };
  }

  /** Something the user must know about an answer, shown below it as well. */
  private note(answer: string, text: string): string {
    this.emit("message.assistant.final", { content: text, toolCalls: [] });
    return `${answer}\n\n${text}`;
  }

  /** Takes what the user wrote meanwhile into the conversation. `said` is the answer that came just before it. */
  private hear(said?: string): boolean {
    // A stopped run must not take words along that nobody will answer.
    this.throwIfAborted();
    const words = this.opts.heard?.() ?? [];
    if (words.length && said?.trim()) this.messages.push({ role: "assistant", content: said });
    for (const { id, text, context } of words) {
      this.messages.push({ role: "user", content: context ? `${text}\n\n${ADDED}\n${context}` : text });
      this.task += `\n\n[Added later, and more important where they differ]\n${text}`;
      this.emit("message.user", { text, during: id });
    }
    return words.length > 0;
  }

  /** The step limit is reached: one more request without tools, so the user gets a summary instead of silence. */
  private async lastAnswer(turns: number, lastText: string): Promise<string> {
    this.messages.push({
      role: "user",
      content: `You have reached the limit of ${turns} steps for this run and cannot call more tools. Say briefly what is done, what is not, and the next step.`,
    });
    try {
      const turn = await this.ask([]);
      if (turn.content.trim()) return turn.content;
    } catch (err) {
      if (this.opts.signal.aborted) throw err;
    }
    const text = `Stopped at the limit of ${turns} steps before finishing.`;
    this.emit("message.assistant.final", { content: text, toolCalls: [] });
    return lastText ? `${lastText}\n\n${text}` : text;
  }

  /** One model request, including context upkeep, recovery, accounting and events. */
  private async ask(tools: unknown[]): Promise<GateTurn> {
    this.throwIfAborted();
    await this.fitContext(tools);
    this.emit("context.usage", this.usage(tools));
    const turn = await this.request(tools);
    const { usage } = turn;
    this.total.estimated = this.requests++ > 0 ? this.total.estimated || usage.estimated : usage.estimated;
    if (usage.inputTokens === 0 && usage.outputTokens === 0) {
      this.total.inputTokens += estimateTokens(this.messages);
      this.total.outputTokens += Math.max(1, Math.ceil(turn.content.length / 4));
    } else {
      this.total.inputTokens += usage.inputTokens;
      this.total.outputTokens += usage.outputTokens;
      this.measured = { tokens: usage.inputTokens, messages: this.messages.length };
    }
    this.total.costUsd += usage.costUsd;
    this.total.provider = usage.provider;
    this.total.model = usage.model;

    this.emit("message.assistant.final", { content: turn.content, toolCalls: turn.toolCalls.map((call) => call.name) });
    this.emit("usage.recorded", { ...usage });
    return turn;
  }

  private async request(tools: unknown[]): Promise<GateTurn> {
    let overflowHandled = false;
    for (;;) {
      this.throwIfAborted();
      let shown = "";
      try {
        return await callGate(this.opts, this.messages, tools, this.outputTokens, (text) => {
          shown += text;
          this.emit("message.assistant.delta", { text });
        }, !this.blind.has(this.opts.model));
      } catch (err) {
        if (shown) {
          // Close the half-written answer, so clients and the stored history keep what the user saw.
          this.emit("message.assistant.final", { content: shown, toolCalls: [], partial: true });
          this.throwIfAborted();
          // Not asked again by itself, but the engine and the person learn which model it was.
          if (err instanceof GateError && err.why) throw new ModelError("The answer broke off in the middle.", this.opts.model, err);
          throw err;
        }
        this.throwIfAborted();
        if (!(err instanceof GateError)) throw err;
        if (err.blind && !this.blind.has(this.opts.model) && this.messages.some((message) => message.role === "user" && hasPictures(message.content ?? ""))) {
          this.blind.add(this.opts.model);
          this.emit("agent.note", { text: `${modelText(this.opts.model)} cannot see pictures, so it only gets their names. Choose a model that can see to have them looked at.` });
          continue;
        }
        if (this.outputTokens > OUTPUT_TOKENS && err.refused) {
          // The larger output limit was refused (budget, or more than the model allows): go back to the normal one.
          this.outputTokens = OUTPUT_TOKENS;
          this.canGrowOutput = false;
          continue;
        }
        if (err.why && err.why !== "your_limit" && this.opts.fallbacks) {
          if (await this.goOn(err.why, err.retryAt, tools)) {
            overflowHandled = false;
            continue;
          }
          throw new ModelError(`No model in your order could answer.\n${this.failed.join("\n")}`, this.opts.model, err);
        }
        if (err.why) throw new ModelError(`${whyText(this.opts.model, err.why, err.retryAt)}.`, this.opts.model, err);
        if (err.contextOverflow && !overflowHandled) {
          overflowHandled = true;
          const before = estimateTokens(this.messages);
          await this.fitContext(tools, true);
          if (estimateTokens(this.messages) < before) continue;
        }
        throw err;
      }
    }
  }

  private growOutput(when = true): void {
    if (when && this.canGrowOutput) this.outputTokens = Math.min(this.outputTokens * 2, MAX_OUTPUT_TOKENS);
  }

  private usage(tools: unknown[]): ContextUsage {
    const estimate = estimateTokens(this.messages) + (tools.length ? Math.ceil(JSON.stringify(tools).length / 4) : 0);
    const measured = this.measured ? this.measured.tokens + estimateTokens(this.messages.slice(this.measured.messages)) : 0;
    const used = Math.max(estimate, measured);
    return { used, limit: this.limit, pct: used / this.limit };
  }

  /** Keep the conversation inside the context window: drop old tool output first (free), then summarise (a paid call). */
  private async fitContext(tools: unknown[], force = false): Promise<void> {
    // Leave room for the reply: on small models a fixed share alone would not.
    const threshold = Math.min(this.opts.compactThreshold ?? 0.85, Math.max(0.5, 1 - (this.outputTokens + 500) / this.limit));
    if (!force && !shouldCompact(this.usage(tools), threshold)) return;

    const saved = pruneToolResults(this.messages, force ? { keepLast: 2, clipKept: 4_000 } : {});
    if (saved > 0) {
      this.measured = undefined;
      this.emit("context.pruned", { savedChars: saved });
      if (!force && !shouldCompact(this.usage(tools), threshold)) return;
    }
    if (!force && this.messages.length < this.nextCompactionAt) return;
    try {
      const { summary, costUsd } = await compactInPlace(this.opts, this.messages, { task: this.task, limit: this.limit });
      this.total.costUsd += costUsd;
      if (summary) this.measured = undefined;
      this.nextCompactionAt = this.messages.length + (summary ? 2 : 6);
    } catch (err) {
      this.throwIfAborted();
      // A failed summary must not end the run: the request itself may still fit.
      this.nextCompactionAt = this.messages.length + 6;
      this.emit("context.compact_failed", { reason: err instanceof Error ? err.message : String(err) });
    }
  }

  private prepare(call: RawToolCall, cutOff: boolean): PreparedCall {
    // Some providers send no id, or the same id every time. Results are matched by id, so make each one unique.
    let id = call.id || "call";
    for (let n = 2; this.usedIds.has(id); n += 1) id = `${call.id || "call"}_${n}`;
    this.usedIds.add(id);
    const parsed = parseToolArguments(call.arguments, cutOff);
    return { id, name: call.name, args: parsed.args ?? {}, error: parsed.error };
  }

  private async runTools(turn: GateTurn): Promise<void> {
    const calls = turn.toolCalls.map((call) => this.prepare(call, turn.finishReason === "length"));
    this.messages.push({
      role: "assistant",
      content: turn.content || null,
      // Re-serialised, so broken JSON from the model is never sent back to the provider.
      tool_calls: calls.map((call) => ({ id: call.id, type: "function", function: { name: call.name, arguments: JSON.stringify(call.args) } })),
    });
    for (let i = 0; i < calls.length; ) {
      this.throwIfAborted();
      // Neighbours of the same kind: subagents with subagents, reads with reads. Everything else runs in order.
      let end = i + 1;
      const most = SIDE_BY_SIDE[calls[i].name] ?? 1;
      while (end < calls.length && end - i < most && SIDE_BY_SIDE[calls[end].name] === most) end += 1;
      const batch = calls.slice(i, end);
      const outputs = await Promise.all(batch.map((call) => this.runTool(call)));
      batch.forEach((call, n) => this.messages.push({ role: "tool", tool_call_id: call.id, content: outputs[n] }));
      i = end;
    }
  }

  private async runTool(call: PreparedCall): Promise<string> {
    this.emit("tool.requested", { id: call.id, name: call.name, arguments: call.args });
    const refusal = call.error ?? this.guard.refuse(call.name, call.args);
    const result: ToolResult = refusal
      ? { ok: false, output: refusal }
      : await this.host.run({ id: call.id, name: call.name, arguments: call.args });
    const note = refusal ? undefined : this.guard.observe(call.name, call.args, result);
    let output = headTail(result.output, this.toolOutputMax);
    let logged = headTail(result.output, 8_000);
    if (output !== result.output && !result.output.includes(SAVED_NOTE)) {
      const saved = this.opts.saveOutput?.(result.output);
      if (saved) {
        output += `\n${savedNote(saved)}`;
        logged += `\n${savedNote(saved)}`;
      }
    }
    const late = await this.host.late?.(0);
    if (late) {
      output += `\n\n${late}`;
      logged += `\n\n${late}`;
    }
    this.emit("tool.finished", { id: call.id, name: call.name, ok: result.ok, output: logged });
    return note ? `${output}\n\n${note}` : output;
  }

  private throwIfAborted(): void {
    if (this.opts.signal.aborted) throw new Error("aborted");
  }

  private emit(type: string, payload: unknown): void {
    this.opts.emit(createEvent(type, payload, { sessionId: this.opts.sessionId, agentId: this.opts.agentId }));
  }
}
