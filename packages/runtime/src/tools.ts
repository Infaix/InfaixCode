import { changePreview, visibleText } from "./approval-text.ts";
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { shellCommand, killTree } from "#platform";
import { evaluateTool, resolveWithin } from "#security";
import { createEvent } from "#contracts";
import { replaceExact } from "./edit-text.ts";
import { HeadTailBuffer } from "./output.ts";
import { checkToolArguments } from "./tool-args.ts";
import type { ToolCallRequest, ToolContext, ToolHost, ToolResult, ToolSpec } from "./types.ts";
import * as lsTool from "./tools/ls.ts";
import * as multiEditTool from "./tools/multi-edit.ts";
import * as notebookEditTool from "./tools/notebook-edit.ts";
import * as todoWriteTool from "./tools/todo-write.ts";
import { webFetch, webFetchSpec } from "./tools/web.ts";

const MUTATING_TOOLS = new Set(["write", "edit", "multi_edit", "notebook_edit"]);

const exitPlanSpec: ToolSpec = {
  type: "function",
  function: {
    name: "exit_plan",
    description:
      "Plan mode only: present your implementation plan to the user. If they approve, plan mode ends and you may make the changes; if not, revise the plan.",
    parameters: {
      type: "object",
      properties: { plan: { type: "string", description: "The plan, as concise markdown steps." } },
      required: ["plan"],
    },
  },
};

const SKIP_DIRS = new Set([".git", "node_modules", ".infaix", "dist", "build", "target", ".venv", "venv", "__pycache__"]);
const MAX_READ_BYTES = 5 * 1024 * 1024;
const MAX_SEARCH_BYTES = 256 * 1024;
const MAX_OUTPUT = 64 * 1024;
/** One read returns at most this much; the model asks for the next part with offset. */
const MAX_READ_CHARS = 32 * 1024;

function truncate(text: string, max = MAX_OUTPUT): string {
  return text.length > max ? `${text.slice(0, max)}\n...[truncated ${text.length - max} chars]` : text;
}

function walk(root: string, dir: string, visit: (file: string) => void, depth = 0): void {
  if (depth > 12) return;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.name.startsWith(".") && entry.name !== ".env.example") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walk(root, full, visit, depth + 1);
    } else if (entry.isFile()) {
      visit(full);
    }
  }
}

function relative(root: string, file: string): string {
  return path.relative(root, file).split(path.sep).join("/");
}

const specs: ToolSpec[] = [
  {
    type: "function",
    function: {
      name: "read",
      description: "Read a UTF-8 text file from the workspace. Long files come in parts: offset is the first line (from 1), limit the number of lines (default 400).",
      parameters: {
        type: "object",
        properties: { path: { type: "string" }, offset: { type: "number" }, limit: { type: "number" } },
        required: ["path"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "write",
      description: "Create a file, or replace a whole file you have already read in this run.",
      parameters: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } }, required: ["path", "content"] },
    },
  },
  {
    type: "function",
    function: {
      name: "edit",
      description: "Replace an exact string in one workspace file.",
      parameters: {
        type: "object",
        properties: { path: { type: "string" }, oldString: { type: "string" }, newString: { type: "string" }, replaceAll: { type: "boolean" } },
        required: ["path", "oldString", "newString"],
      },
    },
  },
  lsTool.spec,
  multiEditTool.spec,
  notebookEditTool.spec,
  todoWriteTool.spec,
  webFetchSpec,
  {
    type: "function",
    function: {
      name: "grep",
      description: "Search workspace file contents with a regular expression.",
      parameters: { type: "object", properties: { pattern: { type: "string" }, path: { type: "string" } }, required: ["pattern"] },
    },
  },
  {
    type: "function",
    function: {
      name: "glob",
      description: "Find workspace files by glob pattern, e.g. '**/*.ts'.",
      parameters: { type: "object", properties: { pattern: { type: "string" } }, required: ["pattern"] },
    },
  },
  {
    type: "function",
    function: {
      name: "bash",
      description: "Run a shell command in the workspace directory.",
      parameters: { type: "object", properties: { command: { type: "string" }, timeoutMs: { type: "number" } }, required: ["command"] },
    },
  },
];

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function execute(request: ToolCallRequest, ctx: ToolContext): ToolResult {
  const args = request.arguments;
  switch (request.name) {
    case "read": {
      const file = resolveWithin(ctx.projectRoot, asString(args.path));
      const stat = fs.statSync(file);
      if (!stat.isFile()) return { ok: false, output: `not a file: ${asString(args.path)}` };
      if (stat.size > MAX_READ_BYTES) return { ok: false, output: `file too large (${stat.size} bytes > ${MAX_READ_BYTES})` };
      const text = fs.readFileSync(file, "utf8");
      if (text.slice(0, 8_000).includes("\0")) return { ok: false, output: `${asString(args.path)} is a binary file` };
      return readWindow(text, Number(args.offset ?? 1), Number(args.limit ?? 400));
    }
    case "write": {
      const file = resolveWithin(ctx.projectRoot, asString(args.path));
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, asString(args.content), "utf8");
      return { ok: true, output: `wrote ${asString(args.content).length} chars to ${relative(ctx.projectRoot, file)}` };
    }
    case "edit": {
      const file = resolveWithin(ctx.projectRoot, asString(args.path));
      const text = fs.readFileSync(file, "utf8");
      const edit = replaceExact(text, asString(args.oldString), asString(args.newString), args.replaceAll === true);
      if (edit.error !== undefined) return { ok: false, output: edit.error };
      const { count } = edit;
      fs.writeFileSync(file, edit.text, "utf8");
      return { ok: true, output: `edited ${relative(ctx.projectRoot, file)} (${count} occurrence${count === 1 ? "" : "s"})` };
    }
    case "ls":
      return lsTool.run(args, ctx);
    case "multi_edit":
      return multiEditTool.run(args, ctx);
    case "notebook_edit":
      return notebookEditTool.run(args, ctx);
    case "todo_write":
      return todoWriteTool.run(args, { emit: (type, payload) => ctx.emit(createEvent(type, payload, { sessionId: ctx.sessionId })) });
    case "grep": {
      const pattern = new RegExp(asString(args.pattern), "i");
      const target = args.path ? resolveWithin(ctx.projectRoot, asString(args.path)) : ctx.projectRoot;
      const hits: string[] = [];
      try {
        const stat = fs.statSync(target);
        if (stat.isFile()) {
          if (stat.size > MAX_SEARCH_BYTES) return { ok: false, output: `file too large to search (${stat.size} bytes); read it in parts` };
          const text = fs.readFileSync(target, "utf8");
          text.split(/\r?\n/).forEach((line, index) => {
            if (hits.length < 200 && pattern.test(line)) hits.push(`${relative(ctx.projectRoot, target)}:${index + 1}: ${line.trim()}`);
          });
        } else {
          walk(ctx.projectRoot, target, (file) => {
            if (hits.length >= 200) return;
            try {
              if (fs.statSync(file).size > MAX_SEARCH_BYTES) return;
              const text = fs.readFileSync(file, "utf8");
              text.split(/\r?\n/).forEach((line, index) => {
                if (hits.length < 200 && pattern.test(line)) hits.push(`${relative(ctx.projectRoot, file)}:${index + 1}: ${line.trim()}`);
              });
            } catch {
              // ignore
            }
          });
        }
      } catch {
        return { ok: false, output: "path not found" };
      }
      return { ok: true, output: hits.length > 0 ? truncate(hits.join("\n")) : "no matches" };
    }
    case "glob": {
      return globWorkspace(fs.realpathSync(ctx.projectRoot), asString(args.pattern));
    }
    case "bash": {
      return { ok: false, output: "bash is asynchronous; handled by the host" };
    }
    default:
      return { ok: false, output: `unknown tool: ${request.name}` };
  }
}

function readWindow(text: string, offsetArg: number, limitArg: number): ToolResult {
  const lines = text.split(/\r?\n/);
  const offset = Math.max(Math.floor(offsetArg), 1);
  const limit = Math.min(Math.max(Math.floor(limitArg), 1), 2000);
  if (offset > lines.length) return { ok: false, output: `offset ${offset} is past the end; the file has ${lines.length} lines` };
  let end = offset - 1;
  let chars = 0;
  while (end < lines.length && end - offset + 1 < limit) {
    chars += lines[end].length + 1;
    if (chars > MAX_READ_CHARS && end > offset - 1) break;
    end += 1;
  }
  const body = truncate(lines.slice(offset - 1, end).join("\n"));
  if (offset === 1 && end === lines.length) return { ok: true, output: body };
  const more = end < lines.length ? `; read again with offset ${end + 1} for more` : "";
  return { ok: true, output: `${body}\n[lines ${offset} to ${end} of ${lines.length}${more}]` };
}

/** Every pattern a {a,b} pattern stands for, or undefined when it is malformed or too large to check. */
function expandBraces(pattern: string): string[] | undefined {
  const done: string[] = [];
  const todo = [pattern];
  while (todo.length > 0) {
    if (done.length + todo.length > 200) return undefined;
    const next = todo.pop()!;
    const group = /\{([^{}]*)\}/.exec(next); // innermost first
    if (!group) {
      if (/[{}]/.test(next)) return undefined;
      done.push(next);
      continue;
    }
    const range = /^(\d+\.\.\d+|[a-z]\.\.[a-z]|[A-Z]\.\.[A-Z])$/.test(group[1]);
    if (!range && !group[1].includes(",")) return undefined;
    for (const option of range ? ["x"] : group[1].split(",")) {
      todo.push(next.slice(0, group.index) + option + next.slice(group.index + group[0].length));
    }
  }
  return done;
}

/** Glob inside the workspace only. Patterns that climb out, and links that lead out, return nothing. */
function globWorkspace(root: string, pattern: string): ToolResult {
  // Checked after expanding braces: "{/,}**" and "{.,}./*" only climb out once expanded.
  const expanded = expandBraces(pattern);
  if (!expanded || expanded.some((p) => /^([\\/]|[a-z]:)/i.test(p) || p.split(/[\\/]/).includes(".."))) {
    return { ok: false, output: "glob patterns must stay inside the workspace (no absolute paths or '..')" };
  }
  const found = fs.globSync(pattern, { cwd: root, exclude: (name: string) => SKIP_DIRS.has(path.basename(name)) }) as string[];
  const inside: string[] = [];
  for (const match of found.sort()) {
    if (inside.length >= 500) break;
    try {
      resolveWithin(root, match);
      inside.push(match.split(path.sep).join("/"));
    } catch {
      // leads outside the workspace
    }
  }
  if (inside.length === 0) return { ok: true, output: "no matches" };
  const note = found.length > inside.length && inside.length >= 500 ? `\n[first 500 of ${found.length}; use a narrower pattern]` : "";
  return { ok: true, output: inside.join("\n") + note };
}

/** Kept of a command's output for saving. More than this is a log file, not an answer. */
const MAX_SAVED = 4 * 1024 * 1024;
export const SAVED_NOTE = "[Full output saved as ";

export function savedNote(id: string): string {
  return `${SAVED_NOTE}${id}. Read the part you need with read_output, by line or by a word to look for.]`;
}

function runBash(command: string, timeoutMs: number, ctx: ToolContext): Promise<ToolResult> {
  const cwd = ctx.projectRoot;
  const signal = ctx.signal ?? new AbortController().signal;
  return new Promise((resolve) => {
    const shell = shellCommand(command);
    const child = spawn(shell.file, shell.args, { cwd, windowsHide: true, windowsVerbatimArguments: shell.windowsVerbatimArguments, stdio: ["ignore", "pipe", "pipe"] });
    const stdout = new HeadTailBuffer(8 * 1024, 24 * 1024);
    const stderr = new HeadTailBuffer(8 * 1024, 24 * 1024);
    // Decode as text streams, so a character split across two chunks survives.
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    let whole = "";
    const keep = (chunk: string) => {
      if (ctx.saveOutput && whole.length < MAX_SAVED) whole += chunk;
    };
    const combined = () => {
      const saved = stdout.cut || stderr.cut ? ctx.saveOutput?.(whole) : undefined;
      return [stdout.text(), stderr.text(), saved ? savedNote(saved) : ""].filter(Boolean).join("\n");
    };
    let settled = false;
    const finish = (result: ToolResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      resolve(result);
    };
    const timer = setTimeout(() => {
      killTree(child);
      finish({ ok: false, output: `command timed out after ${timeoutMs} ms${ctx.startBackground ? ". If it is meant to keep running, start it with background: true" : ""}\n${combined()}` });
    }, timeoutMs);
    const onAbort = () => {
      killTree(child);
      finish({ ok: false, output: "aborted" });
    };
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
    child.stdout?.on("data", (chunk: string) => {
      stdout.push(chunk);
      keep(chunk);
    });
    child.stderr?.on("data", (chunk: string) => {
      stderr.push(chunk);
      keep(chunk);
    });
    child.on("error", (err) => finish({ ok: false, output: `spawn failed: ${err.message}` }));
    child.on("close", (code) => {
      if (settled) return;
      finish({ ok: code === 0, output: `exit ${code}\n${combined()}` });
    });
  });
}

function fileHash(file: string): string | undefined {
  try {
    return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
  } catch {
    return undefined; // no such file yet, or not a file
  }
}

function canonicalName(name: string, known: Map<string, unknown>): string {
  if (known.has(name)) return name;
  const guess = name.trim().replace(/^functions\./, "").toLowerCase().replace(/[-\s]/g, "_");
  return known.has(guess) ? guess : name;
}

function withBackground(spec: ToolSpec): ToolSpec {
  const parameters = spec.function.parameters as { properties: Record<string, unknown> };
  return {
    ...spec,
    function: {
      ...spec.function,
      description: `${spec.function.description} For something that keeps running, such as a dev server or a watcher, set background to true: it keeps running after your reply.`,
      parameters: { ...parameters, properties: { ...parameters.properties, background: { type: "boolean" } } },
    },
  };
}

export function createToolHost(ctx: ToolContext): ToolHost {
  const emit = (type: string, payload: unknown) => ctx.emit(createEvent(type, payload, { sessionId: ctx.sessionId }));
  const extra = new Map((ctx.extraTools ?? []).map((tool) => [tool.spec.function.name, tool]));
  const own = specs.map((spec) => (spec.function.name === "bash" && ctx.startBackground ? withBackground(spec) : spec));
  const allSpecs = [...own, exitPlanSpec, ...[...extra.values()].map((tool) => tool.spec)];
  const schemas = new Map(allSpecs.map((spec) => [spec.function.name, spec.function.parameters]));
  const offered = allSpecs.filter(
    (spec) => (spec !== exitPlanSpec || ctx.mode === "plan") && (!ctx.allowedTools || ctx.allowedTools.includes(spec.function.name)),
  );
  const snapshotted = new Set<string>();
  /** Files this run has read or written, with a hash of what it saw (read-before-overwrite, from DeepSeek Harness). */
  const observed = new Map<string, string>();
  // Mode can change inside a run only through an approved exit_plan (HF-09).
  let mode = ctx.mode;

  async function exitPlan(call: ToolCallRequest): Promise<ToolResult> {
    if (mode !== "plan") return { ok: false, output: "exit_plan is only available in plan mode" };
    const plan = asString(call.arguments.plan).trim();
    if (!plan) return { ok: false, output: "exit_plan needs a non-empty plan" };
    emit("plan.proposed", { id: call.id, plan });
    const approved = ctx.requestApproval ? await ctx.requestApproval({ tool: "exit_plan", reason: visibleText(plan) }) : false;
    if (!approved) return { ok: false, output: "The user did not approve the plan. Stay in plan mode and revise it." };
    mode = "default";
    emit("mode.changed", { mode, reason: "plan approved" });
    return { ok: true, output: "Plan approved. Plan mode is over; carry out the plan (edits still follow the default permission rules)." };
  }

  /** Why a file change would lose work the model has not seen, or undefined when it is safe. */
  function unseenChange(name: string, abs: string, shown: string): string | undefined {
    const now = fileHash(abs);
    if (now === undefined) return undefined;
    const seen = observed.get(abs);
    if (seen === undefined) {
      return name === "write" && fs.statSync(abs).size > 0
        ? `${shown} already exists and you have not read it in this run. Read it first, or change part of it with edit.`
        : undefined;
    }
    return seen === now ? undefined : `${shown} changed after you read it. Read it again before changing it.`;
  }

  async function dispatch(call: ToolCallRequest): Promise<ToolResult> {
    const touchesFile = call.name === "read" || MUTATING_TOOLS.has(call.name);
    const abs = touchesFile ? resolveWithin(ctx.projectRoot, asString(call.arguments.path)) : "";
    if (MUTATING_TOOLS.has(call.name)) {
      const unseen = unseenChange(call.name, abs, asString(call.arguments.path));
      if (unseen) return { ok: false, output: unseen };
    }
    const result = await perform(call, abs);
    if (touchesFile && result.ok) {
      const hash = fileHash(abs);
      if (hash) observed.set(abs, hash);
    }
    return result;
  }

  async function perform(call: ToolCallRequest, abs: string): Promise<ToolResult> {
    if (call.name === "bash") {
      const timeoutMs = Math.min(Math.max(Number(call.arguments.timeoutMs ?? 120_000), 1_000), 600_000);
      if (call.arguments.background === true && ctx.startBackground) return ctx.startBackground(asString(call.arguments.command));
      // shortcut: commands run unsandboxed in the project cwd; wrap with sandbox-runtime when available.
      return runBash(asString(call.arguments.command), timeoutMs, ctx);
    }
    if (call.name === "web_fetch") {
      return webFetch({ url: asString(call.arguments.url), maxBytes: Number(call.arguments.maxBytes) || undefined }, { signal: ctx.signal });
    }
    const tool = extra.get(call.name);
    if (tool) return tool.run(call.arguments);
    if (MUTATING_TOOLS.has(call.name) && ctx.beforeMutation && !snapshotted.has(abs)) {
      snapshotted.add(abs);
      await ctx.beforeMutation(abs);
    }
    return execute(call, ctx);
  }

  return {
    specs: offered,
    async run(original: ToolCallRequest): Promise<ToolResult> {
      // Fix the spelling first ("Read", "multi-edit"), so every check below sees the tool that would really run.
      let call = { ...original, name: canonicalName(original.name, schemas) };
      if (ctx.allowedTools && !ctx.allowedTools.includes(call.name)) {
        emit("tool.denied", { id: call.id, name: call.name, reason: "tool not available to this agent" });
        return { ok: false, output: `denied: tool '${call.name}' is not available to this agent` };
      }
      const schema = schemas.get(call.name);
      if (!schema) {
        return { ok: false, output: `there is no tool named '${call.name.slice(0, 80)}'. Available: ${offered.map((s) => s.function.name).join(", ")}` };
      }
      const checked = checkToolArguments(schema, call.arguments);
      if (checked.error !== undefined) return { ok: false, output: checked.error };
      call = { ...call, arguments: checked.args };
      const context: string[] = [];
      if (ctx.preToolUse) {
        const pre = await ctx.preToolUse(call);
        if (pre.blocked) {
          emit("tool.denied", { id: call.id, name: call.name, reason: `hook: ${pre.reason ?? "blocked"}` });
          return { ok: false, output: `blocked by hook: ${pre.reason ?? "no reason given"}` };
        }
        if (pre.input) {
          const rewritten = checkToolArguments(schema, pre.input);
          if (rewritten.error !== undefined) return { ok: false, output: `a hook rewrote this call: ${rewritten.error}` };
          call = { ...call, arguments: rewritten.args };
        }
        context.push(...(pre.additionalContext ?? []));
      }
      if (call.name === "exit_plan") return exitPlan(call);
      // Permission check runs on the (possibly hook-rewritten) input; hooks can never grant permission.
      // Only declared arguments count: a made-up `path` on a shell command must not be what the user is asked about.
      const properties = (schema.properties ?? {}) as Record<string, unknown>;
      const shown = (key: string) => (Object.hasOwn(properties, key) ? asString(call.arguments[key]) : "");
      const request = { tool: call.name, path: shown("path"), command: shown("command"), url: shown("url"), query: shown("query") };
      if (MUTATING_TOOLS.has(call.name)) {
        // Judge and show the file that would really change, not a path that reaches it through a link.
        try {
          request.path = relative(fs.realpathSync(ctx.projectRoot), resolveWithin(ctx.projectRoot, request.path));
        } catch (err) {
          return { ok: false, output: err instanceof Error ? err.message : String(err) };
        }
      }
      const verdict = evaluateTool(request, { mode, policy: ctx.policy });
      if (verdict.decision === "deny") {
        emit("tool.denied", { id: call.id, name: call.name, reason: verdict.reason });
        return { ok: false, output: `denied: ${verdict.reason}` };
      }
      if (verdict.decision === "ask") {
        const approved = ctx.requestApproval
          ? await ctx.requestApproval({
              tool: visibleText(request.tool),
              path: visibleText(request.path),
              command: visibleText(request.command),
              url: visibleText(request.url),
              query: visibleText(request.query),
              change: visibleText(changePreview(call.name, call.arguments, properties)),
              reason: visibleText(call.name === "bash" && call.arguments.background === true ? `${verdict.reason}. It keeps running after the answer, until you or the agent stop it` : verdict.reason),
            })
          : false;
        if (!approved) {
          emit("tool.denied", { id: call.id, name: call.name, reason: "not approved" });
          return { ok: false, output: `denied: ${verdict.reason}` };
        }
        emit("tool.approved", { id: call.id, name: call.name });
      }
      let result: ToolResult;
      try {
        result = await dispatch(call);
      } catch (err) {
        result = { ok: false, output: err instanceof Error ? err.message : String(err) };
      }
      if (ctx.postToolUse) {
        const post = await ctx.postToolUse(call, result);
        context.push(...(post.additionalContext ?? []));
      }
      return context.length ? { ...result, output: `${result.output}\n\n[hook context]\n${context.join("\n")}` } : result;
    },
  };
}
