import fs from "node:fs";
import readline from "node:readline";
import type { InfaixEvent, Session, Settings } from "#contracts";
import type { EngineClient } from "./client.ts";

const cyan = (text: string) => `\x1b[36m${text}\x1b[0m`;
const dim = (text: string) => `\x1b[2m${text}\x1b[0m`;
const amber = (text: string) => `\x1b[33m${text}\x1b[0m`;
const red = (text: string) => `\x1b[31m${text}\x1b[0m`;
const green = (text: string) => `\x1b[32m${text}\x1b[0m`;

const HELP = [
  "/help               this list",
  "/new                start a new session",
  "/sessions           list sessions",
  "/open <id>          switch session",
  "/model [route]      show or set the model route",
  "/mode [mode]        default | accept-edits | plan | bypass",
  "/cost               usage for this session",
  "/context            model, mode, session",
  "/approvals          pending approvals",
  "approve <id>        approve a tool call",
  "deny <id>           deny a tool call",
  "/abort              stop the active run",
  "/compact            not implemented in v0",
  "/init               write an INFAIX.md starter in the current folder",
  "/clear              clear the screen",
  "/exit               quit (engine keeps running)",
].join("\n");

function payloadOf(event: InfaixEvent): Record<string, unknown> {
  return (event.payload ?? {}) as Record<string, unknown>;
}

function short(text: unknown, max = 700): string {
  const value = typeof text === "string" ? text : JSON.stringify(text ?? "");
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

function renderTranscript(events: InfaixEvent[]): void {
  for (const event of events) {
    const payload = payloadOf(event);
    if (event.type === "message.user") {
      console.log(`\n${cyan("you")} ${short(payload.text, 2000)}`);
    } else if (event.type === "message.assistant.final") {
      const content = String(payload.content ?? "");
      if (content) console.log(`\n${green("infaix")} ${short(content, 4000)}`);
    } else if (event.type === "tool.finished") {
      console.log(dim(`[tool ${payload.ok ? "ok" : "fail"}] ${payload.name} ${short(payload.output, 200)}`));
    } else if (event.type === "tool.denied") {
      console.log(dim(`[tool denied] ${payload.name}: ${payload.reason}`));
    } else if (event.type === "agent.settled" && payload.error) {
      console.log(red(`run failed: ${payload.error}`));
    }
  }
}

export interface HeadlessOptions {
  json?: boolean;
  model?: string;
  mode?: Settings["mode"];
  maxTurns?: number;
  projectRoot?: string;
}

export async function runHeadless(client: EngineClient, prompt: string, options: HeadlessOptions): Promise<number> {
  const session = await client.api<Session>("/v1/sessions", {
    method: "POST",
    body: { projectRoot: options.projectRoot ?? process.cwd(), title: prompt.slice(0, 60) },
  });
  const transcript = await client.api<{ events: InfaixEvent[] }>(`/v1/sessions/${session.id}/transcript`);
  const lastId = transcript.events.at(-1)?.id;
  const controller = new AbortController();
  const collected: InfaixEvent[] = [];
  let finalText = "";
  let sawDelta = false;
  let settledResolve: (() => void) | null = null;
  const settled = new Promise<void>((resolve) => {
    settledResolve = resolve;
  });
  const timeout = new Promise<void>((resolve) => setTimeout(resolve, 30 * 60_000));
  timeout.then(() => settledResolve?.());

  const pump = client
    .streamEvents(
      (event) => {
        if (event.sessionId && event.sessionId !== session.id) return;
        collected.push(event);
        const payload = payloadOf(event);
        switch (event.type) {
          case "message.assistant.delta":
            sawDelta = true;
            if (!options.json) process.stdout.write(String(payload.text ?? ""));
            break;
          case "message.assistant.final": {
            finalText = String(payload.content ?? finalText);
            if (!options.json) {
              if (sawDelta) process.stdout.write("\n");
              else if (finalText) console.log(finalText);
              sawDelta = false;
            }
            break;
          }
          case "tool.requested":
            if (!options.json) console.error(dim(`[tool] ${payload.name}`));
            break;
          case "tool.finished":
            if (!options.json) console.error(dim(`[tool ${payload.ok ? "ok" : "fail"}] ${payload.name} ${short(payload.output, 160)}`));
            break;
          case "tool.denied":
            if (!options.json) console.error(dim(`[tool denied] ${payload.name}: ${payload.reason}`));
            break;
          case "approval.requested":
            if (!options.json) console.error(amber(`[approval auto-denied: ${(payload.request as Record<string, unknown> | undefined)?.tool ?? "tool"}]`));
            void client.api(`/v1/approvals/${String(payload.id)}/decide`, { method: "POST", body: { approved: false } }).catch(() => {});
            break;
          case "agent.settled":
            if (payload.error && !options.json) console.error(red(`run failed: ${payload.error}`));
            settledResolve?.();
            break;
          default:
            break;
        }
      },
      { since: lastId, signal: controller.signal },
    )
    .catch(() => {});

  await client.api(`/v1/sessions/${session.id}/messages`, {
    method: "POST",
    body: { text: prompt, model: options.model, mode: options.mode, maxTurns: options.maxTurns },
  });
  await Promise.race([settled, timeout]);
  controller.abort();
  await pump;

  // Check if agent settled with error
  const settledEvent = collected.find((e) => e.type === "agent.settled");
  const hasError = settledEvent && (settledEvent.payload as Record<string, unknown>)?.error;
  const exitCode = hasError ? 1 : 0;

  if (options.json) {
    console.log(JSON.stringify({ sessionId: session.id, text: finalText, events: collected.filter((event) => event.durable) }, null, 2));
  } else if (!finalText) {
    console.log(dim("(no assistant text)"));
  }
  return exitCode;
}

export async function runRepl(client: EngineClient): Promise<void> {
  const settings = await client.api<Settings>("/v1/settings");
  const sessions = await client.api<Session[]>("/v1/sessions");
  let current: Session =
    sessions[0] ??
    (await client.api<Session>("/v1/sessions", { method: "POST", body: { projectRoot: process.cwd() } }));

  const pending = new Map<string, unknown>();
  let running = false;
  let sawDelta = false;
  let settleWait: (() => void) | null = null;
  let lastEventId: string | undefined;
  let closed = false;

  const transcript = await client.api<{ events: InfaixEvent[] }>(`/v1/sessions/${current.id}/transcript`);
  lastEventId = transcript.events.at(-1)?.id;

  console.log(`\n${cyan("InfaixCode")} ${dim("0.1.0")}  ${dim(client.baseUrl)}`);
  console.log(`${dim("session")} ${current.id}  ${dim("model")} ${settings.model}  ${dim("mode")} ${settings.mode}`);
  console.log(dim("Type /help. Enter sends; Shift+Enter is not available in this prompt."));
  if (transcript.events.length > 0) renderTranscript(transcript.events);

  const controller = new AbortController();
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  const prompt = () => {
    if (closed) return;
    rl.setPrompt(running ? dim("… ") : "› ");
    rl.prompt();
  };

  const onEvent = (event: InfaixEvent) => {
    if (event.sessionId && event.sessionId !== current.id) return;
    const payload = payloadOf(event);
    switch (event.type) {
      case "message.assistant.delta":
        sawDelta = true;
        process.stdout.write(String(payload.text ?? ""));
        break;
      case "message.assistant.final": {
        const content = String(payload.content ?? "");
        if (sawDelta) process.stdout.write("\n");
        else if (content) console.log(content);
        sawDelta = false;
        break;
      }
      case "tool.requested": {
        console.log(dim(`\n[tool] ${payload.name} ${short(payload.arguments, 200)}`));
        break;
      }
      case "tool.finished":
        console.log(dim(`[tool ${payload.ok ? "ok" : "fail"}] ${payload.name} ${short(payload.output, 400)}`));
        break;
      case "tool.denied":
        console.log(dim(`[tool denied] ${payload.name}: ${payload.reason}`));
        break;
      case "approval.requested": {
        pending.set(String(payload.id), payload);
        const request = (payload.request ?? {}) as Record<string, unknown>;
        const target = request.path ?? request.command ?? "";
        console.log(amber(`\n! approval needed: ${payload.id}`));
        console.log(amber(`  ${request.tool ?? "tool"} ${target} — ${request.reason ?? ""}`));
        console.log(amber(`  type: approve ${payload.id}  (or deny ${payload.id})`));
        break;
      }
      case "approval.decided":
        pending.delete(String(payload.id));
        console.log(dim(`[approval ${payload.approved ? "granted" : "denied"}] ${payload.id}`));
        break;
      case "usage.recorded":
        break;
      case "agent.settled": {
        running = false;
        if (payload.error) console.log(red(`\nrun failed: ${payload.error}`));
        else if (payload.aborted) console.log(amber("\naborted"));
        else console.log(dim(`\n— done · ${settings.model}`));
        settleWait?.();
        settleWait = null;
        prompt();
        break;
      }
      default:
        break;
    }
  };

  const pump = client
    .streamEvents(onEvent, { since: lastEventId, signal: controller.signal })
    .catch((err) => {
      if (!closed) console.log(red(`event stream ended: ${err instanceof Error ? err.message : String(err)}`));
    });

  const sendPrompt = async (text: string) => {
    running = true;
    const done = new Promise<void>((resolve) => {
      settleWait = resolve;
    });
    try {
      await client.api(`/v1/sessions/${current.id}/messages`, { method: "POST", body: { text } });
      await Promise.race([done, new Promise<void>((resolve) => setTimeout(resolve, 30 * 60_000))]);
    } catch (err) {
      console.log(red(`send failed: ${err instanceof Error ? err.message : String(err)}`));
    } finally {
      running = false;
      settleWait = null;
    }
  };

  const decide = async (id: string, approved: boolean) => {
    if (!pending.has(id) && !id) {
      console.log(red("usage: approve <approval-id>"));
      return;
    }
    await client.api(`/v1/approvals/${id}/decide`, { method: "POST", body: { approved } });
    pending.delete(id);
    console.log(dim(`[${approved ? "approved" : "denied"}] ${id}`));
  };

  const command = async (line: string): Promise<boolean> => {
    const [name, ...rest] = line.split(/\s+/);
    switch (name) {
      case "/help":
        console.log(HELP);
        return true;
      case "/new": {
        current = await client.api<Session>("/v1/sessions", { method: "POST", body: { projectRoot: process.cwd() } });
        console.log(dim(`new session ${current.id}`));
        return true;
      }
      case "/sessions": {
        const list = await client.api<Session[]>("/v1/sessions");
        for (const session of list) {
          const marker = session.id === current.id ? "*" : " ";
          console.log(`${marker} ${session.id}  ${session.status.padEnd(6)}  ${session.title}`);
        }
        return true;
      }
      case "/open": {
        if (!rest[0]) {
          console.log(red("usage: /open <session-id>"));
          return true;
        }
        const session = await client.api<Session>(`/v1/sessions/${rest[0]}`);
        const data = await client.api<{ events: InfaixEvent[] }>(`/v1/sessions/${session.id}/transcript`);
        current = session;
        process.stdout.write("\x1b[2J\x1b[H");
        console.log(`${dim("session")} ${current.id}  ${dim("model")} ${settings.model}  ${dim("mode")} ${settings.mode}`);
        renderTranscript(data.events);
        return true;
      }
      case "/model": {
        if (!rest[0]) {
          const models = await client.api<Array<{ route: string; classification: string }>>("/v1/models");
          for (const model of models) console.log(`${model.route}  ${dim(model.classification)}`);
          console.log(dim(`current: ${settings.model}`));
          return true;
        }
        const next = await client.api<Settings>("/v1/settings", { method: "PUT", body: { model: rest[0] } });
        settings.model = next.model;
        console.log(dim(`model → ${settings.model}`));
        return true;
      }
      case "/mode": {
        if (!rest[0]) {
          console.log(dim(`current mode: ${settings.mode}`));
          return true;
        }
        if (!["default", "accept-edits", "plan", "bypass"].includes(rest[0])) {
          console.log(red("mode must be default | accept-edits | plan | bypass"));
          return true;
        }
        const next = await client.api<Settings>("/v1/settings", { method: "PUT", body: { mode: rest[0] } });
        settings.mode = next.mode;
        console.log(dim(`mode → ${settings.mode}`));
        return true;
      }
      case "/cost": {
        const rows = await client.api<Array<Record<string, unknown>>>(`/v1/usage?sessionId=${current.id}`);
        const cost = rows.reduce((sum, row) => sum + Number(row.cost_usd ?? 0), 0);
        const tokens = rows.reduce((sum, row) => sum + Number(row.input_tokens ?? 0) + Number(row.output_tokens ?? 0), 0);
        console.log(`${rows.length} request(s) · ${tokens} tokens · $${cost.toFixed(6)}`);
        return true;
      }
      case "/context":
        console.log(`session ${current.id}\nmodel   ${settings.model}\nmode    ${settings.mode}\nhome    ${client.baseUrl}`);
        return true;
      case "/approvals": {
        const approvals = await client.api<Array<Record<string, unknown>>>("/v1/approvals?status=pending");
        if (approvals.length === 0) console.log(dim("no pending approvals"));
        for (const approval of approvals) {
          const request = (approval.request ?? {}) as Record<string, unknown>;
          console.log(`${approval.id}  ${request.tool ?? "tool"} ${request.path ?? request.command ?? ""}`);
        }
        return true;
      }
      case "/abort": {
        await client.api(`/v1/sessions/${current.id}/abort`, { method: "POST" });
        console.log(dim("abort requested"));
        return true;
      }
      case "/compact":
        console.log(dim("compaction is not implemented in v0"));
        return true;
      case "/init": {
        if (fs.existsSync("INFAIX.md")) {
          console.log(dim("INFAIX.md already exists"));
          return true;
        }
        fs.writeFileSync(
          "INFAIX.md",
          "# INFAIX.md\n\nProject instructions for InfaixCode.\n\n## Build and test\n\n- \n\n## Conventions\n\n- \n",
          "utf8",
        );
        console.log(dim("wrote INFAIX.md"));
        return true;
      }
      case "/clear":
        process.stdout.write("\x1b[2J\x1b[H");
        return true;
      case "/exit":
      case "/quit":
        return false;
      default:
        console.log(red(`unknown command: ${name} (try /help)`));
        return true;
    }
  };

  let queue = Promise.resolve();
  const handle = async (line: string) => {
    if (!line) return;
    const approval = /^(approve|deny)\s+(\S+)$/.exec(line);
    if (approval) {
      await decide(approval[2], approval[1] === "approve");
      return;
    }
    if (line.startsWith("/")) {
      const keepGoing = await command(line);
      if (!keepGoing) {
        closed = true;
        controller.abort();
        rl.close();
      }
      return;
    }
    if (running) {
      console.log(dim("a run is active; use /abort or answer an approval"));
      return;
    }
    await sendPrompt(line);
  };

  rl.on("line", (line) => {
    queue = queue
      .then(() => handle(line.trim()))
      .catch((err) => console.log(red(err instanceof Error ? err.message : String(err))))
      .then(() => prompt());
  });
  rl.on("SIGINT", () => {
    if (running) {
      void client.api(`/v1/sessions/${current.id}/abort`, { method: "POST" }).catch(() => {});
      console.log(amber("\nabort requested"));
      prompt();
    } else {
      closed = true;
      controller.abort();
      rl.close();
    }
  });
  rl.on("close", () => {
    closed = true;
    controller.abort();
  });

  prompt();
  await pump;
}
