import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { shellCommand, killTree } from "#platform";
import { evaluateTool, resolveWithin } from "#security";
import { createEvent } from "#contracts";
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
const MAX_READ_BYTES = 256 * 1024;
const MAX_OUTPUT = 64 * 1024;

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
      description: "Read a UTF-8 text file from the workspace.",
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
      description: "Create or overwrite a file in the workspace.",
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
      const lines = text.split(/\r?\n/);
      const offset = Math.max(Number(args.offset ?? 1), 1);
      const limit = Math.min(Number(args.limit ?? 400), 2000);
      return { ok: true, output: truncate(lines.slice(offset - 1, offset - 1 + limit).join("\n")) };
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
      const oldString = asString(args.oldString);
      const newString = asString(args.newString);
      if (!oldString) return { ok: false, output: "oldString is required" };
      const count = text.split(oldString).length - 1;
      if (count === 0) return { ok: false, output: "oldString not found" };
      if (count > 1 && !args.replaceAll) return { ok: false, output: `oldString occurs ${count} times; pass replaceAll` };
      const next = text.split(oldString).join(newString);
      fs.writeFileSync(file, next, "utf8");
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
          if (stat.size > MAX_READ_BYTES) return { ok: false, output: "file too large" };
          const text = fs.readFileSync(target, "utf8");
          text.split(/\r?\n/).forEach((line, index) => {
            if (hits.length < 200 && pattern.test(line)) hits.push(`${relative(ctx.projectRoot, target)}:${index + 1}: ${line.trim()}`);
          });
        } else {
          walk(ctx.projectRoot, target, (file) => {
            if (hits.length >= 200) return;
            try {
              if (fs.statSync(file).size > MAX_READ_BYTES) return;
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
      const pattern = asString(args.pattern);
      const fsAny = fs as unknown as { globSync?: (p: string, o: { cwd: string }) => string[] };
      if (typeof fsAny.globSync === "function") {
        const matches = fsAny.globSync(pattern, { cwd: ctx.projectRoot }).slice(0, 500);
        return { ok: true, output: matches.length > 0 ? matches.join("\n") : "no matches" };
      }
      return { ok: false, output: "glob is unavailable in this Node build" };
    }
    case "bash": {
      return { ok: false, output: "bash is asynchronous; handled by the host" };
    }
    default:
      return { ok: false, output: `unknown tool: ${request.name}` };
  }
}

function runBash(command: string, timeoutMs: number, cwd: string, signal: AbortSignal): Promise<ToolResult> {
  return new Promise((resolve) => {
    const shell = shellCommand(command);
    const child = spawn(shell.file, shell.args, { cwd, windowsHide: true, windowsVerbatimArguments: shell.windowsVerbatimArguments, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (result: ToolResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      killTree(child);
      finish({ ok: false, output: truncate(`command timed out after ${timeoutMs} ms\n${stdout}\n${stderr}`) });
    }, timeoutMs);
    const onAbort = () => {
      killTree(child);
      finish({ ok: false, output: "aborted" });
    };
    signal.addEventListener("abort", onAbort, { once: true });
    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdout.length < MAX_OUTPUT) stdout += chunk.toString();
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < MAX_OUTPUT) stderr += chunk.toString();
    });
    child.on("error", (err) => finish({ ok: false, output: `spawn failed: ${err.message}` }));
    child.on("close", (code) => {
      signal.removeEventListener("abort", onAbort);
      const combined = [stdout, stderr].filter(Boolean).join("\n");
      finish({ ok: code === 0, output: truncate(`exit ${code}\n${combined}`) });
    });
  });
}

export function createToolHost(ctx: ToolContext): ToolHost {
  const emit = (type: string, payload: unknown) => ctx.emit(createEvent(type, payload, { sessionId: ctx.sessionId }));
  const extra = new Map((ctx.extraTools ?? []).map((tool) => [tool.spec.function.name, tool]));
  const snapshotted = new Set<string>();
  // Mode can change inside a run only through an approved exit_plan (HF-09).
  let mode = ctx.mode;

  async function exitPlan(call: ToolCallRequest): Promise<ToolResult> {
    if (mode !== "plan") return { ok: false, output: "exit_plan is only available in plan mode" };
    const plan = asString(call.arguments.plan).trim();
    if (!plan) return { ok: false, output: "exit_plan needs a non-empty plan" };
    emit("plan.proposed", { id: call.id, plan });
    const approved = ctx.requestApproval ? await ctx.requestApproval({ tool: "exit_plan", reason: plan }) : false;
    if (!approved) return { ok: false, output: "The user did not approve the plan. Stay in plan mode and revise it." };
    mode = "default";
    emit("mode.changed", { mode, reason: "plan approved" });
    return { ok: true, output: "Plan approved. Plan mode is over; carry out the plan (edits still follow the default permission rules)." };
  }

  async function dispatch(call: ToolCallRequest): Promise<ToolResult> {
    if (call.name === "bash") {
      const timeoutMs = Math.min(Math.max(Number(call.arguments.timeoutMs ?? 120_000), 1_000), 600_000);
      // shortcut: commands run unsandboxed in the project cwd; wrap with sandbox-runtime when available.
      return runBash(asString(call.arguments.command), timeoutMs, ctx.projectRoot, ctx.signal ?? new AbortController().signal);
    }
    if (call.name === "web_fetch") {
      return webFetch({ url: asString(call.arguments.url), maxBytes: Number(call.arguments.maxBytes) || undefined });
    }
    const tool = extra.get(call.name);
    if (tool) return tool.run(call.arguments);
    if (MUTATING_TOOLS.has(call.name) && ctx.beforeMutation) {
      const abs = resolveWithin(ctx.projectRoot, asString(call.arguments.path));
      if (!snapshotted.has(abs)) {
        snapshotted.add(abs);
        await ctx.beforeMutation(abs);
      }
    }
    return execute(call, ctx);
  }

  return {
    specs: [...specs, ...(ctx.mode === "plan" ? [exitPlanSpec] : []), ...[...extra.values()].map((tool) => tool.spec)].filter(
      (spec) => !ctx.allowedTools || ctx.allowedTools.includes(spec.function.name),
    ),
    async run(original: ToolCallRequest): Promise<ToolResult> {
      let call = original;
      if (ctx.allowedTools && !ctx.allowedTools.includes(call.name)) {
        emit("tool.denied", { id: call.id, name: call.name, reason: "tool not available to this agent" });
        return { ok: false, output: `denied: tool '${call.name}' is not available to this agent` };
      }
      const context: string[] = [];
      if (ctx.preToolUse) {
        const pre = await ctx.preToolUse(call);
        if (pre.blocked) {
          emit("tool.denied", { id: call.id, name: call.name, reason: `hook: ${pre.reason ?? "blocked"}` });
          return { ok: false, output: `blocked by hook: ${pre.reason ?? "no reason given"}` };
        }
        if (pre.input) call = { ...call, arguments: pre.input };
        context.push(...(pre.additionalContext ?? []));
      }
      if (call.name === "exit_plan") return exitPlan(call);
      // Permission check runs on the (possibly hook-rewritten) input; hooks can never grant permission.
      const request = { tool: call.name, path: asString(call.arguments.path), command: asString(call.arguments.command) };
      const verdict = evaluateTool(request, { mode, policy: ctx.policy });
      if (verdict.decision === "deny") {
        emit("tool.denied", { id: call.id, name: call.name, reason: verdict.reason });
        return { ok: false, output: `denied: ${verdict.reason}` };
      }
      if (verdict.decision === "ask") {
        const approved = ctx.requestApproval
          ? await ctx.requestApproval({ ...request, reason: verdict.reason })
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
