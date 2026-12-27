import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { ADDED, createEvent, ulid } from "#contracts";
import type { RunRequest } from "#contracts";
import { picturePath, replacePictures } from "#platform";
import { ModelError, buildSystemPrompt, compactHistory, conversationText, runAgent, runHooks, runOutsideAgent } from "#runtime";
import type { AgentRunOptions, ApprovalRequest, ExtraTool, HookConfig, HookEvent, ToolHookOutcome } from "#runtime";
import { redactSecrets } from "#security";
import { writeBlob } from "#store";

// Worker process: one agent run, JSONL over stdio (Doc 03 §5.2). Never receives provider keys or the engine token.
const pendingApprovals = new Map<string, (approved: boolean) => void>();
const pendingTasks = new Map<string, (result: { ok: boolean; output: string }) => void>();
let activeController: AbortController | undefined;

function send(line: unknown): void {
  process.stdout.write(`${JSON.stringify(line)}\n`);
}

/** What the user wrote while the agent works. */
const waiting: Array<{ id: string; text: string; context?: string }> = [];

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on("line", (line) => {
  if (!line.trim()) return;
  let message: Record<string, unknown>;
  try {
    message = JSON.parse(line) as Record<string, unknown>;
  } catch {
    return;
  }
  if (message.type === "abort") {
    activeController?.abort();
    // Nobody will answer these now; settle them so the run ends at once instead of being killed.
    for (const resolve of pendingApprovals.values()) resolve(false);
    pendingApprovals.clear();
    for (const resolve of pendingTasks.values()) resolve({ ok: false, output: "aborted" });
    pendingTasks.clear();
    return;
  }
  if (message.type === "steer") {
    waiting.push({ id: String(message.id), text: String(message.text), context: message.context ? String(message.context) : undefined });
    return;
  }
  if (message.type === "unsteer") {
    const at = waiting.findIndex((words) => words.id === String(message.id));
    if (at >= 0) waiting.splice(at, 1);
    send({ type: "unsteered", id: String(message.id), taken: at >= 0 });
    return;
  }
  if (message.type === "approval.decide") {
    const resolve = pendingApprovals.get(String(message.id));
    if (resolve) {
      pendingApprovals.delete(String(message.id));
      resolve(Boolean(message.approved));
    }
    return;
  }
  if (message.type === "task.result") {
    const resolve = pendingTasks.get(String(message.id));
    if (resolve) {
      pendingTasks.delete(String(message.id));
      resolve({ ok: Boolean(message.ok), output: String(message.output ?? "") });
    }
    return;
  }
  if (message.type === "run") {
    void start(message as unknown as RunRequest);
  }
});

/** Long output goes to a file with keys taken out. Not being able to save it must not fail the tool. */
function saveOutput(dir: string, text: string): string | undefined {
  const id = `out_${ulid().slice(-12).toLowerCase()}`;
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    // At most 40 for a chat, the newest ones: a command that repeats must not fill the disk.
    const old = fs.readdirSync(dir).map((name) => ({ file: path.join(dir, name), at: fs.statSync(path.join(dir, name)).mtimeMs }));
    for (const { file } of old.sort((a, b) => b.at - a.at).slice(39)) fs.rmSync(file, { force: true });
    fs.writeFileSync(path.join(dir, `${id}.txt`), redactSecrets(text), { mode: 0o600, flag: "wx" });
    return id;
  } catch {
    return undefined;
  }
}

async function start(req: RunRequest): Promise<void> {
  activeController = new AbortController();
  const signal = activeController.signal;
  const agentId = `agent_${ulid().slice(-10)}`;
  const emit = (event: unknown) => send({ type: "event", event });

  const requestApproval = (request: ApprovalRequest) =>
    new Promise<boolean>((resolve) => {
      const id = ulid();
      pendingApprovals.set(id, resolve);
      send({
        type: "approval.request",
        approval: { id, kind: "tool", sessionId: req.sessionId, request, requestedAt: new Date().toISOString() },
      });
      const timer = setTimeout(() => {
        if (!pendingApprovals.delete(id)) return;
        send({ type: "approval.expired", id });
        resolve(false);
      }, 300_000);
      timer.unref?.();
    });

  const systemPrompt = buildSystemPrompt({ instructions: req.instructions, projectRoot: req.projectRoot, mode: req.mode });

  const ctx = { sessionId: req.sessionId, agentId };
  // Hooks the engine sent are already trust-filtered (HF §5.1).
  const hooks = req.hooks as HookConfig | undefined;
  const hook = async (event: HookEvent, payload: Record<string, unknown>) => {
    const result = await runHooks(event, { sessionId: req.sessionId, ...payload }, hooks, { cwd: req.projectRoot, trusted: true });
    if (result.ran.length) emit(createEvent("hook.ran", { event, blocked: result.blocked, reason: result.reason, ran: result.ran }, ctx));
    return result;
  };
  const toOutcome = (result: Awaited<ReturnType<typeof hook>>): ToolHookOutcome => ({
    blocked: result.blocked,
    reason: result.reason,
    input: result.input && typeof result.input === "object" ? (result.input as Record<string, unknown>) : undefined,
    additionalContext: result.additionalContext,
  });

  const extraTools: ExtraTool[] = [];
  if (req.subagents?.length) {
    extraTools.push({
      spec: {
        type: "function",
        function: {
          name: "task",
          description: `Delegate a self-contained sub-task to a subagent with its own context and budget. Returns its summary. Available: ${req.subagents
            .map((a) => `${a.name} (${a.description})`)
            .join("; ")}`,
          parameters: {
            type: "object",
            properties: {
              subagent: { type: "string", enum: req.subagents.map((a) => a.name) },
              prompt: { type: "string", description: "Complete instructions; the subagent cannot see this conversation." },
              description: { type: "string" },
            },
            required: ["subagent", "prompt"],
          },
        },
      },
      run: (args) =>
        new Promise((resolve) => {
          const id = ulid();
          pendingTasks.set(id, resolve);
          send({ type: "task.request", id, subagent: String(args.subagent ?? ""), prompt: String(args.prompt ?? "") });
        }),
    });
  }

  for (const tool of req.mcpTools ?? []) {
    extraTools.push({
      spec: { type: "function", function: { name: tool.name, description: tool.description, parameters: tool.schema } },
      run: (args) =>
        new Promise((resolve) => {
          const id = ulid();
          pendingTasks.set(id, resolve);
          send({ type: "mcp.request", id, name: tool.name, arguments: args });
        }),
    });
  }

  const options: AgentRunOptions = {
    projectRoot: req.projectRoot,
    sessionId: req.sessionId,
    agentId,
    gateUrl: req.gateUrl,
    routeToken: req.routeToken,
    model: req.model,
    mode: req.mode,
    policy: req.policy ?? {},
    maxTurns: req.maxTurns,
    systemPrompt,
    history: req.history,
    text: req.context ? `${req.text}\n\n${ADDED}\n${req.context}` : req.text,
    heard: () => waiting.splice(0),
    signal,
    emit,
    requestApproval,
    contextLimit: req.contextLimit,
    box: req.box,
    compactThreshold: req.compactAt,
    switched: req.switched,
    fallbacks: req.fallbacks,
    allowedTools: req.tools,
    checkFile: req.checks?.length
      ? async (abs, before, after) => {
          if (!req.checks!.includes(path.extname(abs).toLowerCase())) return undefined;
          const answer = await new Promise<{ ok: boolean; output: string }>((resolve) => {
            const id = ulid();
            pendingTasks.set(id, resolve);
            send({ type: "check.request", id, path: abs, before, after });
          });
          return answer.ok && answer.output ? answer.output : undefined;
        }
      : undefined,
    startBackground: req.background
      ? (command) =>
          new Promise((resolve) => {
            const id = ulid();
            pendingTasks.set(id, resolve);
            send({ type: "job.request", id, command });
          })
      : undefined,
    saveOutput: req.outputDir ? (text) => saveOutput(req.outputDir!, text) : undefined,
    extraTools,
    beforeMutation: req.checkpoint
      ? (absPath) => {
          const { id, blobDir } = req.checkpoint!;
          const { blobSha, existed } = writeBlob(blobDir, absPath);
          emit(createEvent("checkpoint.file", { checkpointId: id, path: absPath, blobSha, existed }, ctx));
        }
      : undefined,
    preToolUse: hooks?.PreToolUse
      ? async (call, alsoNamed) => toOutcome(await hook("PreToolUse", { toolName: call.name, input: call.arguments, ...(alsoNamed?.length ? { alsoNamed } : {}) }))
      : undefined,
    postToolUse: hooks?.PostToolUse
      ? async (call, result) =>
          toOutcome(await hook("PostToolUse", { toolName: call.name, input: call.arguments, ok: result.ok, output: result.output.slice(0, 8000) }))
      : undefined,
    preCompact: hooks?.PreCompact
      ? async () => (await hook("PreCompact", {})).additionalContext.join("\n") || undefined
      : undefined,
  };

  try {
    if (req.compactOnly) {
      const compacted = await compactHistory(options, req.compactOnly.focus);
      send({ type: "done", result: { text: compacted.summary || "Nothing to compact." } });
      return;
    }
    if (req.outside) {
      // It opens files by itself, so it gets to know where the picture is.
      const pointed = (text: string) => replacePictures(text, (name, id) => `\n\n[Picture "${name}": ${picturePath(id)}]`);
      options.text = pointed(options.text);
      const before = pointed(conversationText(req.history));
      const whole = before ? `This is what was said in this chat before you joined it:\n\n${before}\n\nThe user now says:\n\n${options.text}` : options.text;
      send({ type: "done", result: await runOutsideAgent({ ...req.outside, whole }, options) });
      return;
    }
    const result = await runAgent(options);
    send({ type: "done", result });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (signal.aborted || message === "aborted") {
      send({ type: "done", result: { text: "", aborted: true } });
    } else {
      send({ type: "error", message, ...(err instanceof ModelError ? { model: err.model, ...err.failure } : {}) });
    }
  }
}
