import fs from "node:fs";
import path from "node:path";
import type { ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { ApiError, ErrorCodes, createEvent } from "#contracts";
import type { Failure, InfaixEvent, RunRequest, Why, WorkerLine } from "#contracts";
import { killTree, logPath, spawnNode, ensureDir } from "#platform";
import { createApproval, decideApproval, expireApprovals, getApproval, markBashAfter, mirrorUsage, recordCheckpointFile, saveTodos, updateSessionStatus } from "#store";
import type { Db } from "#store";
import { redactSecrets, resolveWithin } from "#security";

const WORKER_PATH = fileURLToPath(new URL("../../worker/src/main.ts", import.meta.url));

export interface SupervisorDeps {
  db: Db;
  broadcast: (event: InfaixEvent) => void;
  revokeRoute: (token: string) => Promise<void>;
  gateUrl: string;
  /** Run a subagent for a worker's task tool call (HF-08). */
  /** Calls a tool server. Never rejects. */
  callTool?: (server: string, tool: string, args: unknown, request: RunRequest) => Promise<{ ok: boolean; output: string }>;
  /** Takes over a command the user allowed to run in the background. */
  startJob?: (request: RunRequest, command: string) => { ok: boolean; output: string };
  /** New errors after a change, for the agent. */
  checkFile?: (request: RunRequest, file: string, before: string | undefined, after: string) => Promise<string | undefined>;
  runTask?: (parent: RunRequest, task: { subagent: string; prompt: string }) => Promise<{ ok: boolean; output: string }>;
  /** Notification hook point: the agent is waiting on the user (HF-07). */
  onApprovalRequested?: (request: RunRequest, approval: unknown) => void;
  /** A model answered, or said why it cannot. */
  onModel?: (model: string, failure?: Failure) => void;
}

export type RunOutcome = { ok: boolean; text?: string; error?: string; aborted?: boolean; /** Ended at the step limit, not because it was done. */ cut?: boolean; /** What the user wrote during the run and the agent never read. */ unread?: string[]; model?: string; why?: Why; retryAt?: string };

interface RunState {
  sessionId: string;
  /** The session the user is looking at: this one, or the one that started this subagent. */
  root: string;
  child: ChildProcess;
  routeToken: string;
  finished: boolean;
  aborting: boolean;
  /** Only summarises older messages: nobody reads new ones. */
  deaf: boolean;
  /** Written by the user during the run and not read by the agent yet, by id. */
  unread: Map<string, string>;
  /** Words the user wants back: called with whether the agent had not read them yet. */
  asked: Map<string, (taken: boolean) => void>;
  /** Sessions of subagents started by this run. Stopping the run stops them too. */
  children: Set<string>;
  finish: (result: RunOutcome) => void;
}

const runs = new Map<string, RunState>();

/** Is an agent working right now, in any session? */
export const anyRun = () => runs.size > 0;

export function cleanEnv(): Record<string, string | undefined> {
  const allowed = [
    "PATH",
    "Path",
    "SystemRoot",
    "windir",
    "TEMP",
    "TMP",
    "HOME",
    "USERPROFILE",
    "APPDATA",
    "LOCALAPPDATA",
    "ComSpec",
    "SHELL",
    "LANG",
    "TERM",
  ];
  const env: Record<string, string | undefined> = {};
  for (const key of allowed) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return env;
}

export function logLine(message: string): void {
  try {
    ensureDir(path.dirname(logPath("worker")));
    fs.appendFileSync(logPath("worker"), `${new Date().toISOString()} ${redactSecrets(message)}\n`, "utf8");
  } catch {
    // logging must never break a run
  }
}

export function getRun(sessionId: string): RunState | undefined {
  return runs.get(sessionId);
}

export function startRun(
  deps: SupervisorDeps,
  request: RunRequest,
  onFinish?: (result: RunOutcome) => void,
  parentSessionId?: string,
): boolean {
  if (runs.has(request.sessionId)) return false;
  const parent = parentSessionId ? runs.get(parentSessionId) : undefined;
  // The parent was stopped while this subagent was being prepared.
  if (parentSessionId && (!parent || parent.finished || parent.aborting)) return false;

  const child = spawnNode(WORKER_PATH, {
    cwd: request.projectRoot,
    // Where our own folder is: the worker keeps agents out of the keys in there.
    env: { ...cleanEnv(), INFAIX_HOME: process.env.INFAIX_HOME },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const run: RunState = { sessionId: request.sessionId, root: parent?.root ?? request.sessionId, child, routeToken: request.routeToken, finished: false, aborting: false, children: new Set(), deaf: Boolean(request.compactOnly), unread: new Map(), asked: new Map(), finish: () => {} };
  runs.set(request.sessionId, run);
  parent?.children.add(request.sessionId);

  const finish = (run.finish = (result: RunOutcome) => {
    if (run.finished) return;
    run.finished = true;
    for (const answer of run.asked.values()) answer(false);
    const unread = [...run.unread.values()];
    // Whatever goes wrong in there, this run has ended: a chat that still counted as working could never be used again.
    try {
      onFinish?.(unread.length ? { ...result, unread } : result);
    } catch (err) {
      logLine(`[supervisor] after the turn: ${redactSecrets(err instanceof Error ? err.message : String(err))}`);
    }
    if (runs.get(request.sessionId) === run) runs.delete(request.sessionId);
    parent?.children.delete(request.sessionId);
    for (const child of run.children) abortRun(deps, child);
    updateSessionStatus(deps.db, request.sessionId, "idle");
    closeApprovals(deps, request.sessionId, run.root);
    deps.broadcast(
      createEvent(
        "agent.settled",
        {
          ok: result.ok,
          text: result.text ?? "",
          error: result.error ? redactSecrets(result.error) : undefined,
          aborted: result.aborted ?? false,
          model: result.model,
          why: result.why,
          retryAt: result.retryAt,
        },
        { sessionId: request.sessionId },
      ),
    );
    void deps.revokeRoute(run.routeToken);
    try {
      child.stdin?.end();
    } catch {
      // already closed
    }
    setTimeout(() => killTree(child), 1500).unref?.();
  });

  let buffer = "";
  // Decode as a text stream, so a character split across two chunks survives.
  child.stdout?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => {
    buffer += chunk;
    let newline = buffer.indexOf("\n");
    while (newline >= 0) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (line) handleLine(deps, request, line, finish, child);
      newline = buffer.indexOf("\n");
    }
  });
  child.stderr?.on("data", (chunk: Buffer) => logLine(`[worker stderr] ${chunk.toString().trim()}`));
  // Writing to a worker that has just ended fails later, as an event. Unhandled, it would take the whole engine down.
  child.stdin?.on("error", (err) => logLine(`[supervisor] worker stdin: ${err.message}`));
  child.on("error", (err) => finish({ ok: false, error: `worker failed to start: ${err.message}` }));
  child.on("exit", (code) => {
    if (!run.finished) finish({ ok: false, error: `worker exited with code ${code}` });
  });

  try {
    child.stdin?.write(`${JSON.stringify(request)}\n`);
  } catch (err) {
    finish({ ok: false, error: err instanceof Error ? err.message : String(err) });
  }
  return true;
}

function handleLine(
  deps: SupervisorDeps,
  request: RunRequest,
  line: string,
  finish: (result: RunOutcome) => void,
  child: ChildProcess,
): void {
  let message: WorkerLine;
  try {
    message = JSON.parse(line) as WorkerLine;
  } catch {
    logLine(`[worker] non-JSON line: ${line.slice(0, 300)}`);
    return;
  }
  if (message.type === "event") {
    deps.broadcast(message.event);
    const during = message.event.type === "message.user" ? (message.event.payload as { during?: string }).during : undefined;
    if (during) runs.get(request.sessionId)?.unread.delete(during);
    recordSideEffects(deps.db, request, message.event);
    if (message.event.type === "model.switched") {
      const { from, why, retryAt } = message.event.payload as { from: string; why: Why; retryAt?: string };
      deps.onModel?.(from, { why, retryAt });
    }
    if (message.event.type === "usage.recorded") {
      const payload = message.event.payload as Record<string, unknown>;
      deps.onModel?.(`${payload.provider}/${payload.model}`);
      mirrorUsage(deps.db, {
        id: message.event.id,
        ts: message.event.ts,
        sessionId: message.event.sessionId,
        provider: String(payload.provider ?? "unknown"),
        model: String(payload.model ?? request.model),
        inputTokens: Number(payload.inputTokens ?? 0),
        outputTokens: Number(payload.outputTokens ?? 0),
        costUsd: Number(payload.costUsd ?? 0),
        estimated: Boolean(payload.estimated),
      });
    }
    return;
  }
  const root = runs.get(request.sessionId)?.root ?? request.sessionId;
  if (message.type === "approval.request") {
    const asked = message.approval.request as { reason?: string };
    const approval = createApproval(deps.db, {
      id: message.approval.id,
      kind: "tool",
      sessionId: message.approval.sessionId ?? request.sessionId,
      request: root === request.sessionId ? asked : { ...asked, reason: `asked by a subagent: ${asked.reason ?? ""}` },
    });
    deps.broadcast(createEvent("approval.requested", approval, { sessionId: root }));
    deps.onApprovalRequested?.(request, approval);
    return;
  }
  if (message.type === "unsteered") {
    runs.get(request.sessionId)?.asked.get(String(message.id))?.(message.taken === true);
    return;
  }
  if (message.type === "approval.expired") {
    closeApprovals(deps, request.sessionId, root, String(message.id));
    return;
  }
  if (message.type === "task.request" || message.type === "mcp.request" || message.type === "job.request" || message.type === "check.request") {
    const { id } = message;
    const reply = (ok: boolean, output: string) => {
      try {
        child.stdin?.write(`${JSON.stringify({ type: "task.result", id, ok, output })}
`);
      } catch {
        // worker gone
      }
    };
    if (message.type === "check.request") {
      const { before, after } = message;
      try {
        const file = resolveWithin(request.projectRoot, String(message.path));
        if (!request.checks?.includes(path.extname(file).toLowerCase()) || !deps.checkFile) return reply(false, "");
        deps.checkFile(request, file, before, String(after)).then((said) => reply(true, said ?? ""), () => reply(false, ""));
      } catch {
        reply(false, "");
      }
      return;
    }
    if (message.type === "job.request") {
      try {
        const started = request.background ? deps.startJob?.(request, String(message.command)) : undefined;
        return reply(started?.ok ?? false, started?.output ?? "commands cannot run in the background here");
      } catch (err) {
        return reply(false, err instanceof Error ? err.message : String(err));
      }
    }
    if (message.type === "mcp.request") {
      // Only what this run was offered.
      const tool = request.mcpTools?.find((other) => other.name === message.name);
      if (!tool || !deps.callTool) return reply(false, "this tool is not available");
      deps.callTool(tool.server, tool.tool, message.arguments, request).then((result) => reply(result.ok, result.output));
      return;
    }
    const { subagent, prompt } = message;
    if (!deps.runTask) {
      reply(false, "subagents are not available");
      return;
    }
    deps.runTask(request, { subagent, prompt }).then(
      (result) => reply(result.ok, result.output),
      (err: unknown) => reply(false, err instanceof Error ? err.message : String(err)),
    );
    return;
  }
  if (message.type === "done") {
    finish({ ok: true, text: message.result.text, aborted: message.result.aborted, cut: message.result.stopReason === "max_turns" });
    return;
  }
  if (message.type === "error") {
    if (message.model && message.why) deps.onModel?.(message.model, { why: message.why, retryAt: message.retryAt });
    finish({ ok: false, error: message.message, model: message.model, why: message.why, retryAt: message.retryAt });
  }
}

/** Engine-side bookkeeping for worker events: checkpoint rows, bash side-effect flag, todo list. */
function recordSideEffects(db: Db, request: RunRequest, event: InfaixEvent): void {
  const payload = (event.payload ?? {}) as Record<string, unknown>;
  try {
    if (event.type === "checkpoint.file") {
      // Rewind later writes to these paths: only accept this run's checkpoint and paths inside its project.
      if (payload.checkpointId !== request.checkpoint?.id || typeof payload.path !== "string") return;
      resolveWithin(request.projectRoot, payload.path);
      recordCheckpointFile(db, payload.checkpointId, payload.path, (payload.blobSha as string | null) ?? null, Boolean(payload.existed));
    } else if (event.type === "tool.finished" && payload.name === "bash" && event.sessionId) {
      markBashAfter(db, event.sessionId);
    } else if (event.type === "todo.updated" && event.sessionId) {
      saveTodos(db, event.sessionId, payload.todos);
    }
  } catch (err) {
    logLine(`[supervisor] side effect for ${event.type} failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Hands words to a run that is going on. False when there is none that can still read them. */
export function steerRun(sessionId: string, id: string, text: string, context?: string): boolean {
  const run = runs.get(sessionId);
  if (run?.deaf) throw new ApiError(ErrorCodes.CONFLICT, "The conversation is being summarised. Send it again in a moment.", 409);
  if (!run || run.finished || run.aborting || !run.child.stdin?.writable) return false;
  if (run.unread.size >= 20) throw new ApiError(ErrorCodes.CONFLICT, "20 messages are waiting already. Let the agent read them first.", 409);
  run.unread.set(id, text);
  run.child.stdin.write(`${JSON.stringify({ type: "steer", id, text, context })}\n`);
  return true;
}

/** What a working agent has not read yet, oldest first. */
export const waitingFor = (sessionId: string) => [...(runs.get(sessionId)?.unread ?? [])].map(([id, text]) => ({ id, text }));

/** Takes words back that the agent has not read. Their text, or undefined when it was too late. */
export function unsteerRun(sessionId: string, id: string): Promise<string | undefined> {
  const run = runs.get(sessionId);
  const text = run?.unread.get(id);
  if (!run || text === undefined || run.finished || !run.child.stdin?.writable) return Promise.resolve(undefined);
  if (run.asked.has(id)) throw new ApiError(ErrorCodes.CONFLICT, "It is being taken back already.", 409);
  return new Promise((resolve) => {
    const done = (taken: boolean) => {
      clearTimeout(timer);
      run.asked.delete(id);
      if (taken) run.unread.delete(id);
      resolve(taken ? text : undefined);
    };
    const timer = setTimeout(() => done(false), 15_000);
    run.asked.set(id, done);
    run.child.stdin!.write(`${JSON.stringify({ type: "unsteer", id })}\n`);
  });
}

export function abortRun(deps: SupervisorDeps, sessionId: string): boolean {
  const run = runs.get(sessionId);
  if (!run) return false;
  run.aborting = true;
  for (const child of run.children) abortRun(deps, child);
  try {
    run.child.stdin?.write(`${JSON.stringify({ type: "abort" })}\n`);
  } catch {
    killTree(run.child);
  }
  setTimeout(() => {
    // Check this run, not the session: a new run may have started in it since.
    if (run.finished) return;
    killTree(run.child);
    run.finish({ ok: false, aborted: true, text: "" });
  }, 5000).unref?.();
  return true;
}

/** Takes requests that can no longer be answered off every screen. */
function closeApprovals(deps: SupervisorDeps, sessionId: string, root: string, id?: string): void {
  for (const closed of expireApprovals(deps.db, { sessionId, id })) {
    deps.broadcast(createEvent("approval.decided", { id: closed, approved: false, expired: true }, { sessionId: root }));
  }
}

/** "closed" when it was answered before, timed out, or its run is over: saying yes would do nothing. */
export function decideToolApproval(deps: SupervisorDeps, approvalId: string, approved: boolean): "decided" | "closed" | "unknown" {
  const known = getApproval(deps.db, approvalId);
  if (!known) return "unknown";
  if (known.status !== "pending") return "closed";
  const run = known.sessionId ? runs.get(known.sessionId) : undefined;
  if (known.sessionId && !run) {
    closeApprovals(deps, known.sessionId, known.sessionId, approvalId);
    return "closed";
  }
  const approval = decideApproval(deps.db, approvalId, approved)!;
  if (run) {
    try {
      run.child.stdin?.write(`${JSON.stringify({ type: "approval.decide", id: approvalId, approved })}\n`);
    } catch {
      // worker gone; decision stays recorded
    }
  }
  deps.broadcast(createEvent("approval.decided", { id: approvalId, approved }, { sessionId: run?.root ?? approval.sessionId ?? undefined }));
  return "decided";
}

export function shutdownRuns(deps: SupervisorDeps): void {
  for (const [sessionId, run] of runs) {
    killTree(run.child);
    runs.delete(sessionId);
    try {
      updateSessionStatus(deps.db, sessionId, "idle");
    } catch {
      // shutting down
    }
  }
}
