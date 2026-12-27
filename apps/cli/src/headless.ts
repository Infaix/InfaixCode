import type { InfaixEvent, Session } from "#contracts";
import type { EngineClient } from "./client.ts";

export interface HeadlessOptions {
  prompt?: string;
  outputFormat: "text" | "json" | "stream-json";
  inputFormat: "text" | "stream-json";
  maxTurns?: number;
  allowedTools?: string[];
  permissionMode?: "default" | "accept-edits" | "plan" | "bypass";
  model?: string;
  projectRoot?: string;
  continue: boolean;
  resume?: string;
}

export interface StreamLineEvent extends InfaixEvent {
  durable: boolean;
  id: string;
  type: string;
  ts: string;
  payload: unknown;
}

export function validateStreamLine(obj: unknown): boolean {
  if (typeof obj !== "object" || obj === null) return false;
  const e = obj as Record<string, unknown>;
  return (
    typeof e.id === "string" &&
    typeof e.type === "string" &&
    typeof e.ts === "string" &&
    typeof e.durable === "boolean" &&
    e.payload !== undefined
  );
}

export function exitCodeFor(settled: { ok?: boolean; error?: string; aborted?: boolean } | undefined): number {
  if (!settled) return 1;
  if (settled.aborted) return 130;
  if (settled.error) {
    if (settled.error.includes("denied") || settled.error.includes("blocked")) return 3;
    return 1;
  }
  return 0;
}

export async function runHeadless(client: EngineClient, opts: HeadlessOptions): Promise<number> {
  const projectRoot = opts.projectRoot ?? process.cwd();
  let sessionId: string | undefined;

  // Determine session: continue/resume/new
  if (opts.resume) {
    sessionId = opts.resume;
  } else if (opts.continue) {
    const last = await client.lastSessionForProject(projectRoot);
    sessionId = last?.id;
  }

  // Create or get session
  let session: Session;
  if (sessionId) {
    session = await client.api<Session>(`/v1/sessions/${sessionId}`);
  } else {
    session = await client.api<Session>("/v1/sessions", {
      method: "POST",
      body: { projectRoot, title: (opts.prompt ?? "").slice(0, 60) },
    });
  }

  // Get last event ID for streaming
  const transcript = await client.api<{ events: InfaixEvent[] }>(`/v1/sessions/${session.id}/transcript`);
  const lastId = transcript.events.at(-1)?.id;

  // Set up streaming
  const collected: InfaixEvent[] = [];
  const controller = new AbortController();
  let finalText = "";
  let sawDelta = false;
  // Count agent.settled events; each sent message waits for the next one.
  let settles = 0;
  let wake: (() => void) | null = null;
  let timedOut = false;
  const deadline = setTimeout(() => {
    timedOut = true;
    wake?.();
  }, 30 * 60_000);
  deadline.unref();
  const waitForSettle = async (target: number) => {
    while (settles < target && !timedOut) await new Promise<void>((resolve) => (wake = resolve));
  };

  let usageData = { inputTokens: 0, outputTokens: 0, costUsd: 0 };
  let settledEvent: { ok?: boolean; error?: string; aborted?: boolean } | null = null;

  const pump = client
    .streamEvents(
      (event) => {
        if (event.sessionId && event.sessionId !== session.id) return;
        collected.push(event);
        const payload = (event.payload ?? {}) as Record<string, unknown>;

        switch (event.type) {
          case "message.assistant.delta":
            sawDelta = true;
            if (opts.outputFormat === "text") process.stdout.write(String(payload.text ?? ""));
            else if (opts.outputFormat === "stream-json") process.stdout.write(`${JSON.stringify(event)}\n`);
            break;
          case "agent.note":
          case "model.switched":
            // Beside the answer, so a script that reads the answer is not disturbed.
            if (opts.outputFormat === "text") process.stderr.write(`${String(payload.text ?? "")}\n`);
            else if (opts.outputFormat === "stream-json") process.stdout.write(`${JSON.stringify(event)}\n`);
            break;
          case "message.assistant.final": {
            finalText = String(payload.content ?? finalText);
            if (opts.outputFormat === "text") {
              if (sawDelta) process.stdout.write("\n");
              else if (finalText) console.log(finalText);
              sawDelta = false;
            } else if (opts.outputFormat === "stream-json") {
              process.stdout.write(`${JSON.stringify(event)}\n`);
            }
            break;
          }
          case "usage.recorded": {
            usageData.inputTokens += Number(payload.inputTokens ?? 0);
            usageData.outputTokens += Number(payload.outputTokens ?? 0);
            usageData.costUsd += Number(payload.costUsd ?? 0);
            if (opts.outputFormat === "stream-json") process.stdout.write(`${JSON.stringify(event)}\n`);
            break;
          }
          case "tool.requested":
            if (opts.outputFormat === "text") process.stderr.write(`[tool] ${payload.name}\n`);
            else if (opts.outputFormat === "stream-json") process.stdout.write(`${JSON.stringify(event)}\n`);
            break;
          case "tool.finished":
            if (opts.outputFormat === "text") process.stderr.write(`[tool ${payload.ok ? "ok" : "fail"}] ${payload.name}\n`);
            else if (opts.outputFormat === "stream-json") process.stdout.write(`${JSON.stringify(event)}\n`);
            break;
          case "tool.denied":
            if (opts.outputFormat === "text") process.stderr.write(`[tool denied] ${payload.name}\n`);
            else if (opts.outputFormat === "stream-json") process.stdout.write(`${JSON.stringify(event)}\n`);
            break;
          case "approval.requested": {
            if (opts.outputFormat === "text") process.stderr.write(`[approval required]\n`);
            else if (opts.outputFormat === "stream-json") process.stdout.write(`${JSON.stringify(event)}\n`);

            // Nobody is here to ask, so deny. What a mode allows never reaches this point.
            void client.api(`/v1/approvals/${String(payload.id)}/decide`, { method: "POST", body: { approved: false } }).catch(() => {});
            break;
          }
          case "agent.settled": {
            settledEvent = {
              ok: Boolean(payload.ok),
              error: String(payload.error ?? ""),
              aborted: Boolean(payload.aborted),
            };
            if (opts.outputFormat === "text" && payload.error) {
              process.stderr.write(`run failed: ${payload.error}\n`);
            } else if (opts.outputFormat === "stream-json") {
              process.stdout.write(`${JSON.stringify(event)}\n`);
            }
            settles += 1;
            wake?.();
            wake = null;
            break;
          }
          default:
            if (opts.outputFormat === "stream-json") {
              // Filter to durable events for stream-json
              if (event.durable) process.stdout.write(`${JSON.stringify(event)}\n`);
            }
            break;
        }
      },
      { since: lastId, signal: controller.signal },
    )
    .catch(() => {});

  const send = (text: string) =>
    client.api(`/v1/sessions/${session.id}/messages`, {
      method: "POST",
      body: { text, model: opts.model, mode: opts.permissionMode, maxTurns: opts.maxTurns, allowedTools: opts.allowedTools },
    });

  let sent = 0;
  // Ctrl+C stops the run in the engine too; left alone it would keep working. A second Ctrl+C just exits.
  const turn = async (text: string) => {
    const started = send(text);
    const stop = () =>
      void started.then(() => client.api(`/v1/sessions/${session.id}/abort`, { method: "POST" })).catch(() => {});
    process.once("SIGINT", stop);
    try {
      await started;
      await waitForSettle(++sent);
    } finally {
      process.off("SIGINT", stop);
    }
  };

  try {
    // `echo "fix the bug" | infaix -p` / `infaix run < prompt.txt`: piped text is the prompt.
    if (!opts.prompt && opts.inputFormat !== "stream-json" && !process.stdin.isTTY) {
      const chunks: string[] = [];
      for await (const chunk of process.stdin) chunks.push(String(chunk));
      opts = { ...opts, prompt: chunks.join("").trim() || undefined };
    }
    if (opts.prompt) {
      await turn(opts.prompt);
    }
    // stream-json input: one {"type":"user","text":...} per line, each waits for the previous turn to settle.
    if (opts.inputFormat === "stream-json" && !process.stdin.isTTY) {
      const raw = await new Promise<string>((resolve) => {
        const chunks: string[] = [];
        process.stdin.on("data", (chunk) => chunks.push(String(chunk)));
        process.stdin.on("end", () => resolve(chunks.join("")));
      });
      for (const line of raw.split("\n")) {
        if (!line.trim()) continue;
        let msg: { type?: string; text?: string };
        try {
          msg = JSON.parse(line) as { type?: string; text?: string };
        } catch {
          continue; // ignore malformed lines
        }
        if (msg.type !== "user" || !msg.text) continue;
        await turn(msg.text);
        if (settledEvent && !settledEvent.ok) break;
      }
    }
  } finally {
    clearTimeout(deadline);
    controller.abort();
    await pump;
  }

  // Output final result based on format
  if (opts.outputFormat === "json") {
    const turns = collected.filter((e) => e.durable).length;
    console.log(
      JSON.stringify({
        sessionId: session.id,
        ok: settledEvent?.ok ?? false,
        text: finalText,
        usage: { inputTokens: usageData.inputTokens, outputTokens: usageData.outputTokens, costUsd: usageData.costUsd },
        turns,
        error: settledEvent?.error || undefined,
      }),
    );
  } else if (opts.outputFormat === "stream-json") {
    // Final result line
    process.stdout.write(
      `${JSON.stringify({
        type: "result",
        ok: settledEvent?.ok ?? false,
        sessionId: session.id,
        error: settledEvent?.error || undefined,
      })}\n`,
    );
  }

  return exitCodeFor(settledEvent);
}
