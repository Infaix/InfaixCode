import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import readline from "node:readline";
import { spawn } from "node:child_process";
import type { InfaixEvent, Session, Settings } from "#contracts";
import type { EngineClient } from "./client.ts";
import { classifyInput, continueLine, mentionCandidates, trimHistory } from "./input.ts";
import { infaixHome, ensureDir, shellCommand } from "#platform";

function paint(code: string, text: string): string {
  return process.stdout.isTTY ? `\x1b[${code}m${text}\x1b[0m` : text;
}

const cyan = (text: string) => paint("36", text);
const dim = (text: string) => paint("2", text);
const amber = (text: string) => paint("33", text);
const red = (text: string) => paint("31", text);
const green = (text: string) => paint("32", text);

/** Runtime emits used/limit (0-1+). Values already above 1.5 are treated as percent. */
export function ctxPctFromUsage(pct: unknown): number | undefined {
  if (typeof pct !== "number" || !Number.isFinite(pct) || pct < 0) return undefined;
  const n = pct <= 1.5 ? pct * 100 : pct;
  return Math.round(n);
}

export function formatStatusLine(opts: { model: string; mode: string; ctxPct?: number | null }): string {
  const parts = [opts.model, opts.mode];
  if (typeof opts.ctxPct === "number" && Number.isFinite(opts.ctxPct)) {
    parts.push(`ctx ${Math.round(opts.ctxPct)}%`);
  }
  return parts.join(" · ");
}

export function formatBanner(opts: {
  cwd: string;
  sessionId: string;
  model: string;
  mode: string;
}): string {
  return [
    "InfaixCode",
    `cwd      ${opts.cwd}`,
    `session  ${opts.sessionId}`,
    `model    ${opts.model}`,
    `mode     ${opts.mode}`,
  ].join("\n");
}

export function briefToolArgs(args: unknown, max = 120): string {
  if (args == null || args === "") return "";
  if (typeof args === "string") return shortPlain(args, max);
  if (typeof args === "object") {
    const row = args as Record<string, unknown>;
    const pick = row.path ?? row.command ?? row.file ?? row.query ?? row.pattern ?? row.url;
    if (typeof pick === "string" && pick) return shortPlain(pick, max);
  }
  return shortPlain(typeof args === "string" ? args : JSON.stringify(args ?? ""), max);
}

export function formatToolRequested(name: unknown, args: unknown): string {
  const label = String(name ?? "tool");
  const brief = briefToolArgs(args);
  return brief ? `  ${label}  ${brief}` : `  ${label}`;
}

export function formatToolFinished(ok: boolean, name: unknown, output: unknown, max = 400): string {
  const label = String(name ?? "tool");
  const body = shortPlain(typeof output === "string" ? output : JSON.stringify(output ?? ""), max);
  return body ? `  ${ok ? "ok" : "fail"}  ${label}  ${body}` : `  ${ok ? "ok" : "fail"}  ${label}`;
}

/** One waiting request, in full: what it would act on, why it asks, and what it would change. */
export function formatApproval(request: Record<string, unknown>): string {
  const target = [request.command, request.path, request.url, request.query].filter(Boolean).join("\n") || "(the tool named no target)";
  const change = request.change ? `\n${String(request.change).replace(/^/gm, "    ")}` : "";
  return formatApprovalDetail(request.tool, target, request.reason) + change;
}

export function formatApprovalDetail(tool: unknown, target: unknown, reason: unknown): string {
  const bits = [String(tool ?? "tool"), String(target ?? "").trim(), String(reason ?? "").trim()].filter(Boolean);
  // Later lines are indented, so a line break in a command cannot pass for a line of ours.
  return bits.join(", ").replace(/\n/g, "\n      ");
}

function shortPlain(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

const HELP = [
  "/help               this list",
  "/new                start a new session",
  "/sessions           list sessions",
  "/open <id>          switch session",
  "/resume [id]        resume a session (pick from list if no id)",
  "/fork               fork current session at latest event",
  "/model [route]      show or set the model route",
  "/mode [mode]        default | accept-edits | plan | bypass",
  "/cost               usage for this session",
  "/context            model, mode, session",
  "/approvals          pending approvals",
  "approve <id>        approve a tool call",
  "deny <id>           deny a tool call",
  "/abort              stop the active run",
  "/compact [focus]    compact history (optionally focus on <focus>)",
  "/rewind             rewind to a checkpoint",
  "/todos              list todos",
  "/trust [on|off]     show or set trust for current project",
  "/init               write an INFAIX.md starter in the current folder",
  "/memory             print INFAIX.md path and contents",
  "/hooks              list configured hooks",
  "/agents             list agents; /agents new to create",
  "/config             show settings",
  "/status             show session status",
  "/permissions        show current mode and trust",
  "/doctor             run diagnostics",
  "/bug                show where logs are stored",
  "/clear              clear the screen",
  "/exit               quit (engine keeps running)",
].join("\n");

const OWN_COMMANDS = HELP.split("\n").map((line) => line.split(" ")[0]).filter((name) => name.startsWith("/"));

/** What Tab offers after "/": commands, and after "/model " and "/mode " their values. */
export function completeCommand(partial: string, commands: string[], models: string[]): string[] {
  if (!partial.startsWith("/")) return [];
  const [name, typed] = partial.split(/ (.*)/s);
  if (typed === undefined) return [...new Set([...OWN_COMMANDS, ...commands])].filter((command) => command.startsWith(name));
  const values = name === "/model" ? models : name === "/mode" ? ["default", "accept-edits", "plan"] : [];
  return values.filter((value) => value.toLowerCase().includes(typed.toLowerCase())).map((value) => `${name} ${value}`);
}

function payloadOf(event: InfaixEvent): Record<string, unknown> {
  return (event.payload ?? {}) as Record<string, unknown>;
}

function short(text: unknown, max = 700): string {
  const value = typeof text === "string" ? text : JSON.stringify(text ?? "");
  return shortPlain(value, max);
}

function renderTranscript(events: InfaixEvent[]): void {
  for (const event of events) {
    const payload = payloadOf(event);
    if (event.type === "message.user") {
      console.log(`\n${cyan("you")} ${short(payload.text, 2000)}`);
    } else if (event.type === "message.assistant.final") {
      const content = String(payload.content ?? "");
      if (content) console.log(`\n${green("infaix")} ${short(content, 4000)}`);
    } else if (event.type === "tool.requested") {
      console.log(dim(formatToolRequested(payload.name, payload.arguments)));
    } else if (event.type === "tool.finished") {
      console.log(dim(formatToolFinished(Boolean(payload.ok), payload.name, payload.output, 200)));
    } else if (event.type === "tool.denied") {
      console.log(dim(`  denied  ${payload.name}: ${payload.reason}`));
    } else if (event.type === "agent.settled" && payload.error) {
      console.log(red(`run failed: ${payload.error}`));
    }
  }
}

function printBanner(sessionId: string, model: string, mode: string): void {
  console.log(
    formatBanner({
      cwd: process.cwd(),
      sessionId,
      model,
      mode,
    }),
  );
}

export async function runRepl(client: EngineClient, opts?: { sessionId?: string }): Promise<void> {
  const settings = await client.api<Settings>("/v1/settings");
  let current: Session;
  if (opts?.sessionId) {
    current = await client.api<Session>(`/v1/sessions/${opts.sessionId}`);
  } else {
    const sessions = await client.api<Session[]>("/v1/sessions");
    current =
      sessions[0] ??
      (await client.api<Session>("/v1/sessions", { method: "POST", body: { projectRoot: process.cwd() } }));
  }

  const pending = new Map<string, unknown>();
  let running = false;
  let sawDelta = false;
  let settleWait: (() => void) | null = null;
  let lastEventId: string | undefined;
  let closed = false;
  let lastCtxPct: number | undefined;
  let skipNextPrompt = false;

  const transcript = await client.api<{ events: InfaixEvent[] }>(`/v1/sessions/${current.id}/transcript`);
  lastEventId = transcript.events.at(-1)?.id;

  console.log("");
  printBanner(current.id, settings.model, settings.mode);
  if (transcript.events.length > 0) renderTranscript(transcript.events);

  const controller = new AbortController();
  
  // Load history
  const historyPath = path.join(infaixHome(), "cli-history");
  const historyLines: string[] = [];
  try {
    ensureDir(infaixHome());
    if (fs.existsSync(historyPath)) {
      const content = fs.readFileSync(historyPath, "utf-8");
      historyLines.push(...content.split("\n").filter((l) => l));
    }
  } catch {
    // ignore
  }

  // For Tab. Without them Tab still knows the CLI's own commands.
  let commandNames: string[] = [];
  let modelRoutes: string[] = [];
  void client.api<Array<{ name: string }>>(`/v1/commands?projectRoot=${encodeURIComponent(process.cwd())}`).then((rows) => (commandNames = rows.map((row) => row.name)), () => {});
  void client.api<Array<{ route: string }>>("/v1/models").then((rows) => (modelRoutes = rows.map((row) => row.route)), () => {});

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    terminal: true,
    history: historyLines,
    completer: (partial: string) => {
      // Handle @ mentions for file paths
      const atMatch = /@(\S*)$/.exec(partial);
      if (atMatch) {
        const prefix = partial.slice(0, atMatch.index);
        const filePartial = atMatch[1];
        const candidates = mentionCandidates(process.cwd(), filePartial, 20);
        const completions = candidates.map((c) => `${prefix}@${c}`);
        return [completions, `${prefix}@${filePartial}`];
      }
      return [completeCommand(partial, commandNames, modelRoutes), partial];
    },
  });

  // Handle Esc for abort (single Esc) and rewind (double Esc)
  let lastEscTime = 0;
  readline.emitKeypressEvents(process.stdin);
  if (process.stdin.isTTY) {
    process.stdin.setRawMode(true);
    process.stdin.on("keypress", (_str, key) => {
      if (key?.name === "escape") {
        const now = Date.now();
        if (now - lastEscTime < 300) {
          // Double Esc: rewind picker
          if (!running && !closed) {
            void (async () => {
              const checkpoints = await client.listCheckpoints(current.id);
              if (checkpoints.length === 0) {
                console.log(dim("no checkpoints available"));
                return;
              }
              for (let i = 0; i < checkpoints.length; i++) {
                const c = checkpoints[i];
                const time = new Date(c.createdAt).toLocaleTimeString();
                const files = c.files?.length ? ` (${c.files.length} files)` : "";
                const warn = c.bashSideEffects ? " ⚠ shell side effects" : "";
                console.log(`${i}: ${time}${files}${warn}`);
              }
              const rl2 = readline.createInterface({ input: process.stdin, output: process.stdout });
              const choice = await new Promise<string>((resolve) => rl2.question("choose checkpoint: ", resolve));
              const scope = await new Promise<string>((resolve) => rl2.question("scope [c=code|v=conversation|b=both, default b]: ", resolve));
              rl2.close();
              const idx = parseInt(choice, 10);
              if (idx < 0 || idx >= checkpoints.length) {
                console.error("invalid choice");
                return;
              }
              const scopeMap: Record<string, "code" | "conversation" | "both"> = {
                c: "code",
                v: "conversation",
                b: "both",
                "": "both",
              };
              const result = await client.rewind(current.id, checkpoints[idx].id, scopeMap[scope] ?? "both");
              console.log(dim(`restored ${result.restored.length} · deleted ${result.deleted.length} · ${result.eventsRemoved} events removed`));
              if (result.note) console.log(amber(result.note));
              lastEventId = undefined; // Will re-fetch on rewind
            })().catch(() => {});
          }
        } else if (running) {
          // Single Esc: abort current run
          void client.abort(current.id).catch(() => {});
          console.log(amber("\nabort requested"));
        }
        lastEscTime = now;
      }
    });
  }

  const printStatus = () => {
    if (!process.stdout.isTTY) return;
    console.log(dim(formatStatusLine({ model: settings.model, mode: settings.mode, ctxPct: lastCtxPct })));
  };

  const prompt = () => {
    if (closed) return;
    printStatus();
    rl.setPrompt(running ? dim("… ") : "› ");
    rl.prompt();
  };

  const onEvent = (event: InfaixEvent) => {
    if (event.sessionId && event.sessionId !== current.id) return;
    const payload = payloadOf(event);
    switch (event.type) {
      case "message.assistant.delta":
        if (!sawDelta) {
          process.stdout.write(`\n${green("infaix")} `);
          sawDelta = true;
        }
        process.stdout.write(String(payload.text ?? ""));
        break;
      case "message.assistant.final": {
        const content = String(payload.content ?? "");
        if (sawDelta) process.stdout.write("\n");
        else if (content) console.log(`\n${green("infaix")} ${content}`);
        sawDelta = false;
        break;
      }
      case "tool.requested": {
        console.log(dim(formatToolRequested(payload.name, payload.arguments)));
        break;
      }
      case "tool.finished":
        console.log(dim(formatToolFinished(Boolean(payload.ok), payload.name, payload.output)));
        break;
      case "tool.denied":
        console.log(dim(`  denied  ${payload.name}: ${payload.reason}`));
        break;
      case "approval.requested": {
        pending.set(String(payload.id), payload);
        const request = (payload.request ?? {}) as Record<string, unknown>;
        console.log(amber(`\n! approval needed: ${payload.id}`));
        console.log(amber(`  ${formatApproval(request)}`));
        console.log(amber(`  type: approve ${payload.id}  (or deny ${payload.id})`));
        break;
      }
      case "approval.decided":
        pending.delete(String(payload.id));
        console.log(dim(`  approval ${payload.approved ? "granted" : "denied"}  ${payload.id}`));
        break;
      case "context.usage": {
        const usage = payload as { used?: number; limit?: number; pct?: number };
        const next = ctxPctFromUsage(usage.pct);
        if (next !== undefined) lastCtxPct = next;
        break;
      }
      case "model.switched":
        console.log(dim(`[${String((payload as { text?: string }).text ?? "")}]`));
        break;
      case "context.compacted":
        console.log(dim("[context compacted]"));
        break;
      case "hook.ran": {
        const hook = payload as { event?: string; command?: string; exitCode?: number };
        console.log(dim(`[hook] ${hook.event ?? "?"}${hook.exitCode === 0 ? " ✓" : " ✗"}`));
        break;
      }
      case "plan.proposed": {
        const plan = payload as { plan?: unknown };
        console.log(cyan("\nPlan proposed:"));
        console.log(short(plan.plan ?? "", 2000));
        break;
      }
      case "mode.changed": {
        const mode = payload as { mode?: string };
        console.log(amber(`\nmode → ${mode.mode ?? "?"}`));
        break;
      }
      case "usage.recorded":
        break;
      case "agent.settled": {
        running = false;
        if (payload.error) console.log(red(`\nrun failed: ${payload.error}`));
        else if (payload.aborted) console.log(amber("\naborted"));
        else console.log("");
        settleWait?.();
        settleWait = null;
        prompt();
        skipNextPrompt = true;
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
        if (process.stdout.isTTY) process.stdout.write("\x1b[2J\x1b[H");
        printBanner(current.id, settings.model, settings.mode);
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
          console.log(`${approval.id}  ${formatApproval(request)}`);
        }
        return true;
      }
      case "/abort": {
        await client.api(`/v1/sessions/${current.id}/abort`, { method: "POST" });
        console.log(dim("abort requested"));
        return true;
      }
      case "/compact": {
        const focus = rest[0] ?? undefined;
        await client.compact(current.id, focus);
        console.log(dim("compaction requested; waiting for completion…"));
        return true;
      }
      case "/rewind": {
        const checkpoints = await client.listCheckpoints(current.id);
        if (checkpoints.length === 0) {
          console.log(dim("no checkpoints available"));
          return true;
        }
        for (let i = 0; i < checkpoints.length; i++) {
          const c = checkpoints[i];
          const time = new Date(c.createdAt).toLocaleTimeString();
          const files = c.files?.length ? ` (${c.files.length} files)` : "";
          const warn = c.bashSideEffects ? " ⚠ shell side effects" : "";
          console.log(`${i}: ${time}${files}${warn}`);
        }
        const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
        const choice = await new Promise<string>((resolve) => rl.question("choose checkpoint: ", resolve));
        const scope = await new Promise<string>((resolve) => rl.question("scope [c=code|v=conversation|b=both, default b]: ", resolve));
        rl.close();
        const idx = parseInt(choice, 10);
        if (idx < 0 || idx >= checkpoints.length) {
          console.error("invalid choice");
          return true;
        }
        const scopeMap: Record<string, "code" | "conversation" | "both"> = {
          c: "code",
          v: "conversation",
          b: "both",
          "": "both",
        };
        const result = await client.rewind(current.id, checkpoints[idx].id, scopeMap[scope] ?? "both");
        console.log(dim(`restored ${result.restored.length} · deleted ${result.deleted.length} · ${result.eventsRemoved} events removed`));
        if (result.note) console.log(amber(result.note));
        return true;
      }
      case "/fork": {
        const fork = await client.forkSession(current.id);
        current = await client.api<Session>(`/v1/sessions/${fork.id}`);
        console.log(dim(`forked to ${fork.id}`));
        const data = await client.api<{ events: InfaixEvent[] }>(`/v1/sessions/${current.id}/transcript`);
        lastEventId = data.events.at(-1)?.id;
        return true;
      }
      case "/resume": {
        const sessions = await client.api<Session[]>("/v1/sessions");
        if (sessions.length === 0) {
          console.log("no sessions found");
          return true;
        }
        for (let i = 0; i < sessions.length; i++) {
          console.log(`${i + 1}: ${sessions[i].id}  ${sessions[i].status.padEnd(6)}  ${sessions[i].title}`);
        }
        const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
        const choice = await new Promise<string>((resolve) => rl.question("choose session: ", resolve));
        rl.close();
        const idx = parseInt(choice, 10) - 1;
        if (idx < 0 || idx >= sessions.length) {
          console.error("invalid choice");
          return true;
        }
        current = sessions[idx];
        const data = await client.api<{ events: InfaixEvent[] }>(`/v1/sessions/${current.id}/transcript`);
        lastEventId = data.events.at(-1)?.id;
        if (process.stdout.isTTY) process.stdout.write("\x1b[2J\x1b[H");
        printBanner(current.id, settings.model, settings.mode);
        renderTranscript(data.events);
        return true;
      }
      case "/todos": {
        const todos = await client.listTodos(current.id);
        for (const todo of todos) {
          const mark = todo.done ? "[x]" : "[ ]";
          console.log(`${mark} ${todo.text}`);
        }
        return true;
      }
      case "/trust": {
        const projectRoot = process.cwd();
        if (rest[0] === "on" || rest[0] === "off") {
          const trusted = rest[0] === "on";
          await client.setTrust(projectRoot, trusted);
          console.log(amber(`workspace trust: ${trusted ? "enabled, repo hooks and subagents can run" : "disabled"}`));
        } else {
          const trust = await client.getTrust(projectRoot);
          if (trust.trusted) console.log(amber("workspace trust: enabled, repo hooks and subagents can run"));
          else console.log(dim("workspace trust: disabled"));
        }
        return true;
      }
      case "/init": {
        try {
          const result = await client.init(process.cwd());
          console.log(dim(result.path));
          if (result.written) {
            const lines = result.content.split("\n").slice(0, 20);
            console.log(lines.join("\n"));
          } else {
            console.log(dim("(already exists)"));
          }
        } catch (err) {
          console.log(red(`/init failed: ${err instanceof Error ? err.message : String(err)}`));
        }
        return true;
      }
      case "/memory": {
        try {
          const infaix = path.join(process.cwd(), "INFAIX.md");
          console.log(dim(infaix));
          if (fs.existsSync(infaix)) {
            const content = fs.readFileSync(infaix, "utf-8");
            console.log(content);
          } else {
            console.log(dim("(not found)"));
          }
        } catch (err) {
          console.log(red(err instanceof Error ? err.message : String(err)));
        }
        return true;
      }
      case "/hooks": {
        try {
          const hooks = await client.getHooks(process.cwd());
          console.log(dim(`trusted: ${hooks.trusted}`));
          for (const [event, list] of Object.entries(hooks.hooks)) {
            console.log(`${event}:`);
            for (const hook of list) {
              console.log(`  ${hook.command}${hook.matcher ? ` (${hook.matcher})` : ""}`);
            }
          }
        } catch (err) {
          console.log(red(`/hooks failed: ${err instanceof Error ? err.message : String(err)}`));
        }
        return true;
      }
      case "/agents": {
        try {
          if (rest[0] === "new") {
            const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
            const name = await new Promise<string>((resolve) => rl.question("agent name: ", resolve));
            const description = await new Promise<string>((resolve) => rl.question("description: ", resolve));
            const toolStr = await new Promise<string>((resolve) => rl.question("tools (comma-separated): ", resolve));
            const scope = await new Promise<string>((resolve) => rl.question("scope (project|user): ", resolve));
            const prompt = await new Promise<string>((resolve) => rl.question("prompt: ", resolve));
            rl.close();
            const tools = toolStr ? toolStr.split(",").map((t) => t.trim()) : undefined;
            const result = await client.createAgent(process.cwd(), (scope as "project" | "user") || "project", name, description, tools, undefined, prompt);
            console.log(dim(result.path));
          } else {
            const agents = await client.getAgents(process.cwd());
            for (const agent of agents) {
              console.log(`${agent.name}  ${dim(agent.description ?? "")}  [${agent.scope}]`);
            }
          }
        } catch (err) {
          console.log(red(`/agents failed: ${err instanceof Error ? err.message : String(err)}`));
        }
        return true;
      }
      case "/config": {
        try {
          const cfg = await client.getSettings();
          console.log(`model:  ${cfg.model}`);
          console.log(`mode:   ${cfg.mode}`);
        } catch (err) {
          console.log(red(`/config failed: ${err instanceof Error ? err.message : String(err)}`));
        }
        return true;
      }
      case "/status": {
        console.log(`session:  ${current.id}`);
        console.log(`status:   ${current.status}`);
        console.log(`model:    ${settings.model}`);
        console.log(`mode:     ${settings.mode}`);
        console.log(`running:  ${running}`);
        return true;
      }
      case "/permissions": {
        try {
          const trust = await client.getTrust(process.cwd());
          console.log(`mode:     ${settings.mode}`);
          console.log(`trust:    ${trust.trusted ? "enabled" : "disabled"}`);
        } catch (err) {
          console.log(red(err instanceof Error ? err.message : String(err)));
        }
        return true;
      }
      case "/doctor": {
        try {
          const doc = await client.getDoctor();
          for (const [key, value] of Object.entries(doc)) {
            console.log(`${key}: ${short(value, 200)}`);
          }
        } catch (err) {
          console.log(red(`/doctor failed: ${err instanceof Error ? err.message : String(err)}`));
        }
        return true;
      }
      case "/bug": {
        const logsDir = path.join(infaixHome(), "logs");
        console.log(logsDir);
        try {
          const logs = fs.readdirSync(logsDir);
          for (const log of logs) {
            console.log(`  ${log}`);
          }
        } catch {
          console.log(dim("(directory not found)"));
        }
        return true;
      }
      case "/clear":
        if (process.stdout.isTTY) process.stdout.write("\x1b[2J\x1b[H");
        return true;
      case "/exit":
      case "/quit":
        return false;
      default: {
        // Try to match custom command
        try {
          const commands = await client.getCommands(process.cwd());
          const cmd = commands.find((c) => c.name === name && c.source !== "builtin");
          if (cmd) {
            const result = await client.sendCommand(current.id, name, rest.join(" "));
            console.log(dim(`[command] ${result.text}`));
            return true;
          }
        } catch {
          // ignore
        }
        console.log(red(`unknown command: /${name} (try /help)`));
        return true;
      }
    }
  };

  let queue = Promise.resolve();
  let lastOutput = "";
  let inputBuffer = "";

  const handle = async (line: string) => {
    if (!line && !inputBuffer) return;

    // Check for multiline continuation
    const continuation = continueLine(inputBuffer, line);
    if (!continuation.done) {
      inputBuffer = continuation.buffer;
      return;
    }
    const fullLine = continuation.buffer;
    inputBuffer = "";

    // Classify the input
    const classification = classifyInput(fullLine);

    if (classification.kind === "empty") return;

    const approval = /^(approve|deny)\s+(\S+)$/.exec(fullLine);
    if (approval) {
      await decide(approval[2], approval[1] === "approve");
      return;
    }

    if (classification.kind === "slash") {
      const keepGoing = await command(`/${classification.name} ${classification.args}`);
      if (!keepGoing) {
        closed = true;
        controller.abort();
        rl.close();
      }
      return;
    }

    if (classification.kind === "bang") {
      // Execute shell command locally
      try {
        const opts = shellCommand(classification.command);
        const child = spawn(opts.file, opts.args, {
          cwd: process.cwd(),
          stdio: ["pipe", "pipe", "pipe"],
          ...{ windowsVerbatimArguments: opts.windowsVerbatimArguments },
        });

        let output = "";
        let stderr = "";
        child.stdout?.on("data", (chunk) => {
          output += String(chunk);
          process.stdout.write(chunk);
        });
        child.stderr?.on("data", (chunk) => {
          stderr += String(chunk);
          process.stderr.write(chunk);
        });

        await new Promise<void>((resolve) => {
          child.on("exit", () => resolve());
        });

        // Keep last 20k chars of output for context
        lastOutput = (output + stderr).slice(-20000);
      } catch (err) {
        console.log(red(`command failed: ${err instanceof Error ? err.message : String(err)}`));
        lastOutput = "";
      }
      return;
    }

    if (classification.kind === "memory") {
      try {
        const result = await client.appendMemory(current.id, classification.text);
        console.log(dim(result.path));
      } catch (err) {
        console.log(red(`memory failed: ${err instanceof Error ? err.message : String(err)}`));
      }
      return;
    }

    // Regular prompt
    if (running) {
      if (!classification.text.trim()) return;
      await client.api(`/v1/sessions/${current.id}/steer`, { method: "POST", body: { text: classification.text } });
      console.log(dim("the agent reads this before its next step"));
      return;
    }

    console.log(`\n${cyan("you")} ${classification.text}`);

    // Prepend last command output if available
    let promptText = classification.text;
    if (lastOutput) {
      promptText = `Output of last command:\n\`\`\`\n${lastOutput}\n\`\`\`\n\n${promptText}`;
      lastOutput = "";
    }

    await sendPrompt(promptText);
  };

  rl.on("line", (line) => {
    // Save to history
    if (line.trim()) {
      try {
        const trimmed = trimHistory(historyLines.join("\n") + "\n" + line.trim(), 500);
        fs.writeFileSync(historyPath, trimmed, "utf-8");
      } catch {
        // ignore write errors
      }
    }

    // A turn holds the queue until it ends. Answers to its questions and words for the agent cannot wait for that.
    if (running) {
      void handle(line.trim()).catch((err) => console.log(red(err instanceof Error ? err.message : String(err)))).then(prompt);
      return;
    }

    queue = queue
      .then(() => handle(line.trim()))
      .catch((err) => console.log(red(err instanceof Error ? err.message : String(err))))
      .then(() => {
        if (skipNextPrompt) {
          skipNextPrompt = false;
          return;
        }
        prompt();
      });
  });

  // Shift+Tab to cycle through modes
  rl.on("keypress", (_str, key) => {
    if (key?.name === "tab" && key?.shift) {
      void (async () => {
        const modes = ["default", "accept-edits", "plan"]; // bypass is never cycled into (HF-09)
        const currentIdx = modes.indexOf(settings.mode);
        const nextIdx = (currentIdx + 1) % modes.length;
        try {
          const result = await client.setMode(current.id, modes[nextIdx] as "default" | "accept-edits" | "plan" | "bypass");
          settings.mode = result.mode as "default" | "accept-edits" | "plan" | "bypass";
          console.log(amber(`\nmode → ${settings.mode}`));
          prompt();
        } catch (err) {
          console.log(red(err instanceof Error ? err.message : String(err)));
        }
      })().catch(() => {});
    }
  });

  rl.on("SIGINT", () => {
    if (running) {
      void client.abort(current.id).catch(() => {});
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
    // Save final history
    try {
      const trimmed = trimHistory(historyLines.join("\n"), 500);
      fs.writeFileSync(historyPath, trimmed, "utf-8");
    } catch {
      // ignore
    }
  });

  prompt();
  await pump;
}
