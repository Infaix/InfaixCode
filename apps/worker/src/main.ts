import readline from "node:readline";
import { ulid } from "#contracts";
import type { RunRequest } from "#contracts";
import { runAgent } from "#runtime";

// Worker process: one agent run, JSONL over stdio (Doc 03 §5.2). Never receives provider keys or the engine token.
const pendingApprovals = new Map<string, (approved: boolean) => void>();
let activeController: AbortController | undefined;

function send(line: unknown): void {
  process.stdout.write(`${JSON.stringify(line)}\n`);
}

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
  if (message.type === "run") {
    void start(message as unknown as RunRequest);
  }
});

async function start(req: RunRequest): Promise<void> {
  activeController = new AbortController();
  const signal = activeController.signal;
  const agentId = `agent_${ulid().slice(-10)}`;
  const emit = (event: unknown) => send({ type: "event", event });

  const requestApproval = (request: { tool: string; path?: string; command?: string; reason: string }) =>
    new Promise<boolean>((resolve) => {
      const id = ulid();
      pendingApprovals.set(id, resolve);
      send({
        type: "approval.request",
        approval: { id, kind: "tool", sessionId: req.sessionId, request, requestedAt: new Date().toISOString() },
      });
      const timer = setTimeout(() => {
        if (pendingApprovals.delete(id)) resolve(false);
      }, 300_000);
      timer.unref?.();
    });

  const systemPrompt = [
    req.instructions,
    "You are InfaixCode, a focused coding agent working inside one workspace.",
    "Use the provided tools to inspect and change files. Prefer small, verifiable changes.",
    `Workspace root: ${req.projectRoot}`,
    `Permission mode: ${req.mode}`,
  ]
    .filter(Boolean)
    .join("\n\n");

  try {
    const result = await runAgent({
      projectRoot: req.projectRoot,
      sessionId: req.sessionId,
      agentId,
      gateUrl: req.gateUrl,
      routeToken: req.routeToken,
      model: req.model,
      mode: req.mode,
      policy: {},
      maxTurns: req.maxTurns,
      systemPrompt,
      history: req.history,
      text: req.text,
      signal,
      emit,
      requestApproval,
    });
    send({ type: "done", result });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (signal.aborted || message === "aborted") {
      send({ type: "done", result: { text: "", aborted: true } });
    } else {
      send({ type: "error", message });
    }
  }
}
