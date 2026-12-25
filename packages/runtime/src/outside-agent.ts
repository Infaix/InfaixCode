// Runs another agent that is installed on this computer (Claude Code, Codex, OpenCode and others) inside a chat. It works
// with its own login, model and tools. What it wants to do goes through our permission rules and questions, and its steps
// become our events, so the apps, undo and Stop work as with our own agent. The idea is from Void.
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { createEvent } from "#contracts";
import type { HistoryMessage, OutsideAgent } from "#contracts";
import { isSecretPath, isWindows, killTree, startable, VERSION } from "#platform";
import { evaluateTool, redactSecrets, resolveWithin } from "#security";
import { visibleText } from "./approval-text.ts";
import type { AgentRunOptions } from "./types.ts";

type Json = Record<string, any>;
type Options = Pick<AgentRunOptions, "projectRoot" | "sessionId" | "mode" | "policy" | "text" | "signal" | "emit" | "requestApproval" | "beforeMutation" | "preToolUse"> & { agentId?: string };

const START_MS = 60_000;
const STOP_MS = 2_500;
const MAX_LINE = 32_000_000;
const MAX_OUTPUT = 16_000;
const MAX_CHANGE = 20_000;

/** One JSON message per line, both ways. */
class Lines {
  failure?: string;
  readonly ended: Promise<void>;
  onMessage: (message: Json) => void = () => {};
  private child: ChildProcess;
  private next = 1;
  private pending = new Map<number, { resolve: (value: any) => void; reject: (err: Error) => void }>();
  private said = "";
  private agent: OutsideAgent;

  constructor(agent: OutsideAgent, args: string[], cwd: string) {
    this.agent = agent;
    const start = startable(agent.file, args);
    this.child = spawn(start.file, start.args, { cwd, env: { ...process.env, ...agent.env }, windowsHide: true, windowsVerbatimArguments: start.windowsVerbatimArguments, stdio: ["pipe", "pipe", "pipe"], detached: !isWindows() });
    this.child.stdin!.on("error", () => {});
    this.child.stderr!.setEncoding("utf8").on("data", (text: string) => (this.said = (this.said + text).slice(-2_000)));
    let buffer = "";
    this.child.stdout!.setEncoding("utf8").on("data", (chunk: string) => {
      buffer += chunk;
      if (buffer.length > MAX_LINE) return this.stop();
      if (!chunk.includes("\n")) return;
      const lines = buffer.split("\n");
      buffer = lines.pop()!;
      for (const line of lines) {
        let message: Json;
        try {
          message = JSON.parse(line);
        } catch {
          continue; // a notice of the program itself
        }
        if (message && typeof message === "object") this.take(message);
      }
    });
    this.ended = new Promise((resolve) => {
      const end = (why?: string) => {
        this.failure ??= why;
        for (const { reject } of this.pending.values()) reject(new Error(this.failure ?? `${agent.name} ended`));
        this.pending.clear();
        resolve();
      };
      this.child.on("error", (err) => end(`${agent.name} did not start: ${err.message}`));
      this.child.on("close", (code) => end(code ? `${agent.name} ended with code ${code}${this.said.trim() ? `: ${redactSecrets(this.said.trim()).slice(-600)}` : ""}` : undefined));
    });
  }

  private take(message: Json): void {
    const waits = typeof message.method !== "string" && message.id !== undefined ? this.pending.get(message.id) : undefined;
    if (!waits) return this.onMessage(message);
    this.pending.delete(message.id);
    if (message.error) waits.reject(new Error(String(message.error.data?.message ?? message.error.message ?? "refused")));
    else waits.resolve(message.result ?? {});
  }

  send(message: Json): void {
    if (this.child.stdin!.writable) this.child.stdin!.write(`${JSON.stringify(message)}\n`);
  }
  notify(method: string, params: Json): void {
    this.send({ jsonrpc: "2.0", method, params });
  }
  answer(id: unknown, result: Json): void {
    this.send({ jsonrpc: "2.0", id, result });
  }
  request(method: string, params: Json, limitMs?: number): Promise<any> {
    const id = this.next++;
    return new Promise((resolve, reject) => {
      const timer = limitMs ? setTimeout(() => (this.pending.delete(id), reject(new Error(`${this.agent.name} does not answer`))), limitMs) : undefined;
      const settled = <T>(done: (value: T) => void) => (value: T) => (clearTimeout(timer), done(value));
      this.pending.set(id, { resolve: settled(resolve), reject: settled(reject) });
      this.send({ jsonrpc: "2.0", id, method, params });
    });
  }
  close(): void {
    this.child.stdin!.end();
  }
  stop(): void {
    killTree(this.child);
  }
}

/** What an agent wants to do, in our words. */
interface Wish {
  tool: "bash" | "edit" | "read" | "web_fetch" | "other";
  name: string;
  /** The name of our own tool that does this, when it is known. */
  ours?: string;
  paths?: string[];
  command?: string;
  url?: string;
  change?: string;
  why?: string;
  /** Looks around in the project and names no single file. */
  harmless?: boolean;
}

/** What all agents share: words, steps, and asking before something happens. */
class Turn {
  text = "";
  private streamed = "";
  private open = new Map<string, string>();
  readonly agent: OutsideAgent;
  readonly options: Options;

  constructor(agent: OutsideAgent, options: Options) {
    this.agent = agent;
    this.options = options;
  }

  emit(type: string, payload: unknown): void {
    this.options.emit(createEvent(type, payload, { sessionId: this.options.sessionId, agentId: this.options.agentId }));
  }
  session(id: string): void {
    // It comes back as an argument of a program.
    if (!/^[A-Za-z0-9][\w-]{0,99}$/.test(id)) return;
    this.emit("agent.session", { agent: this.agent.id, id });
  }
  delta(text: string): void {
    if (!text) return;
    this.streamed += text;
    this.emit("message.assistant.delta", { text });
  }
  /** The end of a piece of text. `whole` when the agent says it again complete. */
  endText(whole?: string): void {
    const text = whole || this.streamed;
    this.streamed = "";
    if (!text.trim()) return;
    this.text = text;
    this.emit("message.assistant.final", { content: text, toolCalls: [] });
  }
  begin(id: string, name: string, args: unknown): void {
    if (this.open.has(id)) return;
    this.endText();
    this.open.set(id, name);
    // Long paths of this project get shorter, as our own agent writes them.
    const short = (value: unknown) =>
      typeof value !== "string" ? value : value.split(", ").map((file) => {
        const way = path.isAbsolute(file) ? path.relative(this.options.projectRoot, file) : file;
        return way.startsWith("..") || path.isAbsolute(way) ? file : way.replaceAll("\\", "/");
      }).join(", ");
    this.emit("tool.requested", { id, name, arguments: args && typeof args === "object" ? Object.fromEntries(Object.entries(args).map(([key, value]) => [key, key === "path" ? short(value) : value])) : args });
  }
  end(id: string, ok: boolean, output: string): void {
    const name = this.open.get(id);
    if (!name) return;
    this.open.delete(id);
    this.emit("tool.finished", { id, name, ok, output: redactSecrets(output.length > MAX_OUTPUT ? `${output.slice(0, MAX_OUTPUT)}\n...[${output.length - MAX_OUTPUT} more characters]` : output) });
  }
  /** Steps that never got their end, because the run was stopped. */
  settle(): void {
    this.endText();
    for (const id of [...this.open.keys()]) this.end(id, false, "stopped");
  }

  /** Keeps a file as it was, so undo can bring it back. */
  keep(paths: string[]): void {
    for (const file of paths) {
      try {
        this.options.beforeMutation?.(resolveWithin(this.options.projectRoot, file));
      } catch {
        // outside the project: undo does not reach there
      }
    }
  }

  async allowed(id: string, wish: Wish): Promise<boolean> {
    const { projectRoot, mode, policy } = this.options;
    let outside = false;
    const shown = (wish.paths ?? []).map((file) => {
      try {
        return path.relative(fs.realpathSync(projectRoot), resolveWithin(projectRoot, file)).replaceAll("\\", "/");
      } catch {
        outside = true;
        return file;
      }
    });
    const no = (reason: string) => {
      this.emit("tool.denied", { id, name: wish.name, reason });
      return false;
    };
    if (this.options.signal.aborted) return no("stopped");
    if ((wish.paths ?? []).some((file) => isSecretPath(path.resolve(projectRoot, file)))) return no("the keys folder and access tokens cannot be opened here");
    // Your hook sees every file, not only the first.
    // Rules go by the names our own tools have. One about "edit" or "read" means every tool of that kind, and an agent
    // that only says "edit" may well write a whole file.
    const names = wish.tool === "other" ? [wish.name] : [...new Set([wish.ours ?? wish.tool, wish.tool, ...(wish.tool === "edit" && !wish.ours ? ["write"] : [])])];
    for (const file of shown.length ? shown : [undefined]) {
      const input = { command: wish.command, path: file, url: wish.url, ...(wish.tool === "edit" ? { content: wish.change } : {}) };
      const pre = await this.options.preToolUse?.({ id, name: names[0], arguments: input }, names.slice(1));
      if (pre?.blocked) return no(`hook: ${pre.reason ?? "blocked"}`);
      // We cannot make another program do something else than it asked for. Most hooks give the same back, which is fine.
      if (pre?.input && JSON.stringify(pre.input) !== JSON.stringify(input)) return no("hook: it changed this step, which is not possible for another agent");
    }
    // Each file is judged, and the strictest answer counts. For one file a no to any of its names is a no, a yes to one is enough.
    const verdicts = (shown.length ? shown : [""]).map((file) => {
      const each = names.map((name) => evaluateTool({ tool: wish.tool === "other" ? `${this.agent.id}:${name}` : name, path: file, command: wish.command, url: wish.url }, { mode, policy }));
      return each.find((one) => one.decision === "deny") ?? each.find((one) => one.decision === "allow") ?? each[0];
    });
    const verdict = verdicts.find((one) => one.decision === "deny") ?? verdicts.find((one) => one.decision === "ask") ?? verdicts[0];
    if (verdict.decision === "deny") return no(verdict.reason);
    // Without a file we cannot tell what would change, so that is never waved through.
    if (verdict.decision === "ask" || outside || ((wish.tool === "edit" || wish.tool === "read") && !shown.length && !wish.harmless)) {
      const reason = outside ? "this is outside the project" : verdict.decision === "ask" ? verdict.reason : "it does not say which file it changes";
      const full = visibleText(wish.change ?? "");
      const yes = await this.options.requestApproval?.({
        tool: wish.tool === "other" ? visibleText(wish.name) : wish.tool,
        path: visibleText(shown.join("\n")),
        command: visibleText(wish.command ?? ""),
        url: visibleText(wish.url ?? ""),
        query: "",
        change: full.length > MAX_CHANGE ? `[Only the first ${MAX_CHANGE} of ${full.length} characters are shown]\n${full.slice(0, MAX_CHANGE)}` : full,
        // The question above it already says what is asked, so only what is special is added.
        reason: visibleText([`${this.agent.name} asks this.`, full.length > MAX_CHANGE ? "The change is too long to show whole." : wish.tool === "edit" && !full ? "It does not show what would change." : "", reason.endsWith("needs approval") ? "" : `${reason[0].toUpperCase()}${reason.slice(1)}.`, wish.why ? `Its reason: ${wish.why.slice(0, 500)}` : ""].filter(Boolean).join(" ")),
      });
      if (!yes) return no("not approved");
      // Stopped while the question was open: a yes that comes now is too late.
      if (this.options.signal.aborted) return no("stopped");
      this.emit("tool.approved", { id, name: wish.name });
    }
    if (wish.tool === "edit") this.keep(wish.paths ?? []);
    return true;
  }
}

/** Runs until the conversation is over or the user stops it: first asked to end, then ended. */
async function untilStopped(lines: Lines, signal: AbortSignal, cancel: () => void, work: Promise<void>): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const stop = () => {
    cancel();
    timer = setTimeout(() => lines.stop(), STOP_MS);
  };
  signal.addEventListener("abort", stop, { once: true });
  if (signal.aborted) stop();
  try {
    await Promise.race([work, lines.ended.then(() => {
      if (!signal.aborted) throw new Error(lines.failure ?? "the agent ended in the middle of its work");
    })]);
  } catch (err) {
    if (!signal.aborted) throw err;
  } finally {
    signal.removeEventListener("abort", stop);
    clearTimeout(timer);
    lines.close();
    // It has had its chance to end by itself.
    setTimeout(() => lines.stop(), 800).unref();
  }
}

const words = (content: unknown): string =>
  typeof content === "string" ? content : Array.isArray(content) ? content.map((part) => (typeof part === "string" ? part : typeof part?.text === "string" ? part.text : typeof part?.content === "object" ? words([part.content]) : "")).filter(Boolean).join("\n") : "";
const text = (value: unknown): string | undefined => (typeof value === "string" && value ? value : undefined);

// ---- Claude Code: its own stream of JSON lines, with permission questions over the same pipe ----

/** Its tools under the names ours have, so the apps say the same words about them. */
const CLAUDE_NAMES: Record<string, string> = { Bash: "bash", PowerShell: "bash", Edit: "edit", MultiEdit: "multi_edit", Write: "write", NotebookEdit: "notebook_edit", Read: "read", Glob: "glob", Grep: "grep", LS: "ls", WebFetch: "web_fetch", WebSearch: "web_search", Task: "task", Agent: "task", TodoWrite: "todo_write" };

function claudeWish(name: string, input: Json): Wish {
  const file = text(input.file_path) ?? text(input.notebook_path) ?? text(input.path);
  if (name === "Bash" || name === "PowerShell") return { tool: "bash", name, command: text(input.command) ?? "", why: text(input.description) };
  if (/^(Edit|Write|MultiEdit|NotebookEdit)$/.test(name)) {
    const edits = Array.isArray(input.edits) ? input.edits : [input];
    const change = text(input.content) ?? text(input.new_source) ?? edits.map((edit: Json) => `- ${String(edit.old_string ?? "").replaceAll("\n", "\n- ")}\n+ ${String(edit.new_string ?? "").replaceAll("\n", "\n+ ")}`).join("\n\n");
    return { tool: "edit", name, ours: CLAUDE_NAMES[name], paths: file ? [file] : [], change };
  }
  if (/^(Read|Glob|Grep|LS)$/.test(name)) return { tool: "read", name, ours: CLAUDE_NAMES[name], paths: file ? [file] : [], harmless: name !== "Read" };
  if (name === "WebFetch") return { tool: "web_fetch", name, url: text(input.url) };
  return { tool: "other", name, change: JSON.stringify(input, null, 2) };
}

async function claude(turn: Turn, prompt: string): Promise<void> {
  const { agent, options } = turn;
  const args = ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--include-partial-messages", "--permission-prompt-tool", "stdio", "--permission-mode", options.mode === "plan" ? "plan" : "default"];
  if (agent.model) args.push("--model", agent.model);
  if (agent.resume) args.push(`--resume=${agent.resume}`);
  args.push(...agent.args);
  const lines = new Lines(agent, args, options.projectRoot);
  let known = false;
  const work = new Promise<void>((resolve, reject) => {
    lines.onMessage = (message) => {
      // Its subagents talk in the same stream. Their steps are shown, their words are not for the user.
      const own = !message.parent_tool_use_id;
      if (message.type === "system" && message.subtype === "init" && !known && text(message.session_id)) {
        known = true;
        turn.session(message.session_id);
      } else if (message.type === "stream_event" && own && message.event?.delta?.type === "text_delta") {
        turn.delta(String(message.event.delta.text ?? ""));
      } else if (message.type === "assistant") {
        for (const part of Array.isArray(message.message?.content) ? message.message.content : []) {
          if (part.type === "text" && own) turn.endText(String(part.text ?? ""));
          if (part.type !== "tool_use") continue;
          const wish = claudeWish(String(part.name), part.input ?? {});
          // Rules in its own settings can let an edit through without asking us, so the file is kept already here.
          if (wish.tool === "edit") turn.keep(wish.paths ?? []);
          const { file_path: file, ...rest } = part.input ?? {};
          turn.begin(String(part.id), CLAUDE_NAMES[part.name] ?? String(part.name), file ? { path: file, ...rest } : rest);
        }
      } else if (message.type === "user") {
        for (const part of Array.isArray(message.message?.content) ? message.message.content : []) if (part.type === "tool_result") turn.end(String(part.tool_use_id), !part.is_error, words(part.content));
      } else if (message.type === "control_request") {
        const { request_id: id, request = {} } = message;
        const reply = (response: Json) => lines.send({ type: "control_response", response: { subtype: "success", request_id: id, response } });
        if (request.subtype !== "can_use_tool") return lines.send({ type: "control_response", response: { subtype: "error", request_id: id, error: "not supported here" } });
        const name = String(request.tool_name);
        if (name === "AskUserQuestion" || name === "ExitPlanMode") return reply({ behavior: "deny", message: name === "ExitPlanMode" ? "Give the plan as your answer and stop. The user reads it and then decides." : "Ask in your answer and stop. The user replies in the chat." });
        turn.allowed(String(request.tool_use_id ?? id), claudeWish(name, request.input ?? {})).then((yes) => reply(yes ? { behavior: "allow", updatedInput: request.input ?? {} } : { behavior: "deny", message: "The user said no." }), reject);
      } else if (message.type === "result") {
        turn.endText();
        const usage = message.usage ?? {};
        usageOf(turn, Number(usage.input_tokens ?? 0) + Number(usage.cache_read_input_tokens ?? 0) + Number(usage.cache_creation_input_tokens ?? 0), Number(usage.output_tokens ?? 0));
        if (message.is_error) reject(new Error(text(message.result) || words(message.errors) || `${agent.name} stopped: ${message.subtype}`));
        else resolve();
      }
    };
  });
  lines.send({ type: "control_request", request_id: "start", request: { subtype: "initialize" } });
  lines.send({ type: "user", session_id: "", parent_tool_use_id: null, message: { role: "user", content: [{ type: "text", text: prompt }] } });
  await untilStopped(lines, options.signal, () => lines.send({ type: "control_request", request_id: "stop", request: { subtype: "interrupt" } }), work);
}

/** It is paid by the agent's own plan, so only the size is recorded. */
function usageOf(turn: Turn, inputTokens: number, outputTokens: number): void {
  if (inputTokens || outputTokens) turn.emit("usage.recorded", { provider: "agent", model: turn.agent.id, inputTokens, outputTokens, costUsd: 0, estimated: false });
}

// ---- Codex: "codex app-server" ----

async function codex(turn: Turn, prompt: string): Promise<void> {
  const { agent, options } = turn;
  const lines = new Lines(agent, ["app-server"], options.projectRoot);
  let thread = "";
  let current = "";
  const edits = new Map<string, Array<{ path: string; diff?: string }>>();
  const work = async () => {
    let done = () => {};
    let fail = (_: Error) => {};
    const over = new Promise<void>((resolve, reject) => ([done, fail] = [resolve, reject]));
    over.catch(() => {});
    let problem = "";
    const begin = (item: Json) => {
      if (item.type === "commandExecution") turn.begin(item.id, "bash", { command: item.command });
      if (item.type === "mcpToolCall") turn.begin(item.id, `${item.server}: ${item.tool}`, item.arguments);
      if (item.type === "webSearch") turn.begin(item.id, "web_search", { query: item.query });
      if (item.type === "fileChange" && Array.isArray(item.changes)) {
        edits.set(item.id, item.changes);
        turn.keep(item.changes.map((change: Json) => String(change.path)));
        turn.begin(item.id, "edit", { path: item.changes.map((change: Json) => change.path).join(", ") });
      }
    };
    lines.onMessage = (message) => {
      const { method, params = {}, id } = message;
      if (id !== undefined && method) {
        const reply = (yes: boolean) => lines.answer(id, { decision: yes ? "accept" : "decline" });
        const item = String(params.itemId ?? id);
        if (method === "item/commandExecution/requestApproval") return void turn.allowed(item, { tool: "bash", name: "bash", command: text(params.command) ?? "a command it did not name", why: text(params.reason) }).then(reply, fail);
        if (method === "item/fileChange/requestApproval") {
          const changes = edits.get(item) ?? [];
          return void turn.allowed(item, { tool: "edit", name: "edit", paths: [...changes.map((change) => change.path), ...(text(params.grantRoot) ? [params.grantRoot] : [])], change: changes.map((change) => change.diff ?? "").join("\n"), why: text(params.reason) }).then(reply, fail);
        }
        // More room for the whole session, or a form to fill in: not something one click should give.
        return lines.send({ id, error: { code: -32601, message: "not supported here" } });
      }
      // Its subagents have threads of their own.
      if (params.threadId && params.threadId !== thread) return;
      if (method === "item/agentMessage/delta") turn.delta(String(params.delta ?? ""));
      else if (method === "item/started" && params.item) begin(params.item);
      else if (method === "item/completed" && params.item) {
        const { item } = params;
        begin(item);
        if (item.type === "agentMessage") turn.endText(item.text);
        else turn.end(item.id, item.status === "completed" && !item.exitCode, text(item.aggregatedOutput) ?? words(item.result?.content) ?? String(item.status ?? ""));
      } else if (method === "error" && !params.willRetry) problem = String(params.error?.message ?? "");
      else if (method === "thread/tokenUsage/updated") usageOf(turn, Number(params.tokenUsage?.last?.inputTokens ?? 0), Number(params.tokenUsage?.last?.outputTokens ?? 0));
      else if (method === "turn/completed") params.turn?.status === "failed" ? fail(new Error(text(params.turn.error?.message) ?? (problem || "Codex could not finish"))) : done();
    };
    await lines.request("initialize", { clientInfo: { name: "infaixcode", title: "InfaixCode", version: VERSION } }, START_MS);
    lines.notify("initialized", {});
    const settings = { cwd: options.projectRoot, model: agent.model ?? null, approvalPolicy: "untrusted", sandbox: options.mode === "plan" ? "read-only" : "workspace-write" };
    const started = agent.resume ? await lines.request("thread/resume", { threadId: agent.resume, ...settings }, START_MS).catch(() => undefined) : undefined;
    thread = String((started ?? (await lines.request("thread/start", settings, START_MS))).thread?.id ?? "");
    if (!thread) throw new Error("Codex did not open a conversation");
    turn.session(thread);
    current = String((await lines.request("turn/start", { threadId: thread, input: [{ type: "text", text: started || !agent.resume ? prompt : agent.whole ?? prompt, text_elements: [] }] }, START_MS)).turn?.id ?? "");
    await over;
  };
  await untilStopped(lines, options.signal, () => void (thread && current ? lines.request("turn/interrupt", { threadId: thread, turnId: current }).catch(() => {}) : lines.stop()), work());
}

// ---- All others: the Agent Client Protocol ----

const KINDS: Record<string, Wish["tool"]> = { edit: "edit", delete: "edit", move: "edit", execute: "bash", read: "read", search: "read", fetch: "web_fetch" };

function acpWish(call: Json): Wish {
  const raw = call.rawInput ?? {};
  const diffs = (Array.isArray(call.content) ? call.content : []).filter((part: Json) => part?.type === "diff");
  const paths = [...new Set([...diffs.map((part: Json) => part.path), ...(call.locations ?? []).map((place: Json) => place?.path)].filter((file): file is string => typeof file === "string"))];
  // The kind is only a word the agent chose. What it hands over counts more.
  const kind = raw.command ? "bash" : (KINDS[call.kind] ?? "other");
  // Reading takes a place and words to look for. Anything else it hands over is shown to the user.
  const tool = kind === "read" && Object.keys(raw).some((key) => !/^(file_?path|path|paths|file|dir|directory|cwd|pattern|query|regex|glob|include|exclude|limit|offset|line|start_?line|end_?line|recursive|case_?sensitive|description|title)$/i.test(key)) ? "other" : kind;
  const command = tool === "bash" ? (text(raw.command) ?? (Array.isArray(raw.command) ? raw.command.join(" ") : undefined) ?? text(call.title) ?? "a command it did not name") : undefined;
  const change = diffs.length ? diffs.map((part: Json) => `${part.path}\n${part.oldText ? `- ${String(part.oldText).replaceAll("\n", "\n- ")}\n` : ""}+ ${String(part.newText ?? "").replaceAll("\n", "\n+ ")}`).join("\n\n") : tool === "other" ? JSON.stringify(raw, null, 2) : undefined;
  return { tool, name: text(call.title) ?? text(call.name) ?? "a step", paths, command, url: text(raw.url), change };
}

async function acp(turn: Turn, prompt: string): Promise<void> {
  const { agent, options } = turn;
  const lines = new Lines(agent, agent.args, options.projectRoot);
  let session = "";
  let live = false;
  const calls = new Map<string, Json>();
  const failed = (err: Error) => {
    throw new Error(/auth|login|log in|sign in|credential/i.test(err.message) ? `${agent.name} is not signed in. Run ${agent.login ?? "it"} once in a terminal. (${err.message})` : `${agent.name}: ${err.message}`);
  };
  const work = async () => {
    lines.onMessage = (message) => {
      const { method, params = {}, id } = message;
      if (method === "session/request_permission" && id !== undefined) {
        const call = { ...calls.get(params.toolCall?.toolCallId), ...params.toolCall };
        const pick = (yes: boolean) => {
          // Only this once: "always" would be a rule in a place you do not see here.
          const option = (params.options ?? []).find((one: Json) => one.kind === (yes ? "allow_once" : "reject_once"));
          lines.answer(id, { outcome: option && !options.signal.aborted ? { outcome: "selected", optionId: option.optionId } : { outcome: "cancelled" } });
        };
        return void turn.allowed(String(call.toolCallId ?? id), acpWish(call)).then(pick, () => pick(false));
      }
      if (id !== undefined && method) return lines.send({ jsonrpc: "2.0", id, error: { code: -32601, message: "not supported here" } });
      // What it tells before the question was sent is the old conversation.
      if (method !== "session/update" || !live) return;
      const update = params.update ?? {};
      if (update.sessionUpdate === "agent_message_chunk") return turn.delta(String(update.content?.text ?? ""));
      if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") return;
      const key = String(update.toolCallId);
      const call = { ...calls.get(key), ...update };
      calls.set(key, call);
      const wish = acpWish(call);
      if (wish.tool === "edit" && call.status !== "completed") turn.keep(wish.paths ?? []);
      turn.begin(key, wish.tool === "other" ? wish.name : wish.tool, { path: wish.paths?.join(", ") || undefined, command: wish.command, url: wish.url, title: call.title });
      if (call.status === "completed" || call.status === "failed") turn.end(key, call.status === "completed", words(call.content) || (wish.change ?? ""));
    };
    const hello = await lines.request("initialize", { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }, clientInfo: { name: "InfaixCode", title: "InfaixCode", version: VERSION } }, START_MS).catch(failed);
    const can = hello.agentCapabilities ?? {};
    const where = { cwd: options.projectRoot, mcpServers: [] };
    const way = agent.resume ? (can.sessionCapabilities?.resume ? "session/resume" : can.loadSession ? "session/load" : undefined) : undefined;
    const back = way ? await lines.request(way, { sessionId: agent.resume, ...where }, START_MS).catch(() => undefined) : undefined;
    session = back ? agent.resume! : String((await lines.request("session/new", where, START_MS).catch(failed)).sessionId ?? "");
    if (!session) throw new Error(`${agent.name} did not open a conversation`);
    turn.session(session);
    live = true;
    // It has forgotten the conversation: then it gets it as text.
    const result = await lines.request("session/prompt", { sessionId: session, prompt: [{ type: "text", text: back || !agent.resume ? prompt : (agent.whole ?? prompt) }] }).catch(failed);
    turn.endText();
    if (result.stopReason === "refusal") throw new Error(`${agent.name} refused to go on`);
  };
  await untilStopped(lines, options.signal, () => (session ? lines.notify("session/cancel", { sessionId: session }) : lines.stop()), work());
}

/** What was said so far, for an agent that was not there. */
export function conversationText(history: HistoryMessage[], limit = 60_000): string {
  const rows = history.filter((row) => (row.role === "user" || row.role === "assistant") && typeof row.content === "string" && row.content.trim()).map((row) => `${row.role === "user" ? "User" : "Assistant"}: ${row.content}`);
  let size = 0;
  const kept: string[] = [];
  for (const row of rows.reverse()) {
    if ((size += row.length) > limit) break;
    kept.unshift(row);
  }
  return kept.join("\n\n");
}

export async function runOutsideAgent(agent: OutsideAgent, options: Options): Promise<{ text: string; aborted: boolean }> {
  const turn = new Turn(agent, options);
  try {
    // Without a conversation of its own to go on with, it hears what was said here.
    const prompt = agent.resume ? options.text : (agent.whole ?? options.text);
    if (agent.protocol === "claude") {
      await claude(turn, prompt).catch((err: Error) => {
        // Its history was cleaned up meanwhile.
        if (!agent.resume || !/no conversation found/i.test(err.message)) throw err;
        const fresh = new Turn({ ...agent, resume: undefined }, options);
        return claude(fresh, agent.whole ?? options.text).finally(() => {
          fresh.settle();
          turn.text = fresh.text;
        });
      });
    }
    else if (agent.protocol === "codex") await codex(turn, prompt);
    else await acp(turn, prompt);
  } finally {
    turn.settle();
  }
  return { text: turn.text, aborted: options.signal.aborted };
}
