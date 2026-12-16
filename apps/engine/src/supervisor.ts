import fs from "node:fs";
import path from "node:path";
import type { ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createEvent } from "#contracts";
import type { InfaixEvent, RunRequest, WorkerLine } from "#contracts";
import { killTree, logPath, spawnNode, ensureDir } from "#platform";
import { createApproval, decideApproval, mirrorUsage, updateSessionStatus } from "#store";
import type { Db } from "#store";
import { redactSecrets } from "#security";

const WORKER_PATH = fileURLToPath(new URL("../../worker/src/main.ts", import.meta.url));

export interface SupervisorDeps {
  db: Db;
  broadcast: (event: InfaixEvent) => void;
  revokeRoute: (token: string) => Promise<void>;
  gateUrl: string;
}

interface RunState {
  sessionId: string;
  child: ChildProcess;
  routeToken: string;
  finished: boolean;
}

const runs = new Map<string, RunState>();

function cleanEnv(): Record<string, string | undefined> {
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

function logLine(message: string): void {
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

export function startRun(deps: SupervisorDeps, request: RunRequest): boolean {
  if (runs.has(request.sessionId)) return false;

  const child = spawnNode(WORKER_PATH, {
    cwd: request.projectRoot,
    env: cleanEnv(),
    stdio: ["pipe", "pipe", "pipe"],
  });
  const run: RunState = { sessionId: request.sessionId, child, routeToken: request.routeToken, finished: false };
  runs.set(request.sessionId, run);

  const finish = (result: { ok: boolean; text?: string; error?: string; aborted?: boolean }) => {
    if (run.finished) return;
    run.finished = true;
    runs.delete(request.sessionId);
    updateSessionStatus(deps.db, request.sessionId, "idle");
    deps.broadcast(
      createEvent(
        "agent.settled",
        {
          ok: result.ok,
          text: result.text ?? "",
          error: result.error ? redactSecrets(result.error) : undefined,
          aborted: result.aborted ?? false,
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
  };

  let buffer = "";
  child.stdout?.on("data", (chunk: Buffer) => {
    buffer += chunk.toString();
    let newline = buffer.indexOf("\n");
    while (newline >= 0) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (line) handleLine(deps, request, line, finish);
      newline = buffer.indexOf("\n");
    }
  });
  child.stderr?.on("data", (chunk: Buffer) => logLine(`[worker stderr] ${chunk.toString().trim()}`));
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
  finish: (result: { ok: boolean; text?: string; error?: string; aborted?: boolean }) => void,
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
    if (message.event.type === "usage.recorded") {
      const payload = message.event.payload as Record<string, unknown>;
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
  if (message.type === "approval.request") {
    const approval = createApproval(deps.db, {
      id: message.approval.id,
      kind: "tool",
      sessionId: message.approval.sessionId ?? request.sessionId,
      request: message.approval.request,
    });
    deps.broadcast(createEvent("approval.requested", approval, { sessionId: request.sessionId }));
    return;
  }
  if (message.type === "done") {
    finish({ ok: true, text: message.result.text, aborted: message.result.aborted });
    return;
  }
  if (message.type === "error") {
    finish({ ok: false, error: message.message });
  }
}

export function abortRun(deps: SupervisorDeps, sessionId: string): boolean {
  const run = runs.get(sessionId);
  if (!run) return false;
  try {
    run.child.stdin?.write(`${JSON.stringify({ type: "abort" })}\n`);
  } catch {
    killTree(run.child);
  }
  setTimeout(() => {
    if (runs.has(sessionId)) {
      killTree(run.child);
      runs.delete(sessionId);
      updateSessionStatus(deps.db, sessionId, "idle");
      deps.broadcast(createEvent("agent.settled", { ok: false, aborted: true, text: "" }, { sessionId }));
    }
  }, 5000).unref?.();
  return true;
}

export function decideToolApproval(deps: SupervisorDeps, approvalId: string, approved: boolean): boolean {
  const approval = decideApproval(deps.db, approvalId, approved);
  if (!approval) return false;
  const run = approval.sessionId ? runs.get(approval.sessionId) : undefined;
  if (run) {
    try {
      run.child.stdin?.write(`${JSON.stringify({ type: "approval.decide", id: approvalId, approved })}\n`);
    } catch {
      // worker gone; decision stays recorded
    }
  }
  deps.broadcast(createEvent("approval.decided", { id: approvalId, approved }, { sessionId: approval.sessionId ?? undefined }));
  return true;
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
