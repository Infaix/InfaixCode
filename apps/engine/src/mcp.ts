// Tool servers (Model Context Protocol over stdio). They run next to the engine, so a browser stays open between turns.
// You add them, in the app: a server list inside a project would let that project start programs here.
// (A command you approved for an agent runs as you, so it could add one too. See OD-30.)
// Everything a server says (tool names, descriptions, results) is outside text. It never decides what may run:
// each call goes through the same approval rules as every other tool.
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { ApiError, ErrorCodes, createEvent } from "#contracts";
import type { InfaixEvent, McpTool } from "#contracts";
import { dataPath, isWindows, killTree, keepWhole, readJsonOrSetAside, shellCommand, writeJson, VERSION, findCommand } from "#platform";
import { redactSecrets } from "#security";
import { cleanEnv } from "./supervisor.ts";

export interface ServerConfig {
  name: string;
  command: string;
  args: string[];
  enabled: boolean;
  /** Ask before every call. Off means its tools run without asking. */
  askFirst: boolean;
}

export interface ServerView extends ServerConfig {
  state: "off" | "starting" | "ready" | "failed";
  error?: string;
  tools: Array<{ name: string; description: string }>;
  preset?: string;
}

/** Kept to an exact version: a new release must not change what runs here by itself. */
const PLAYWRIGHT = "@playwright/mcp@0.0.88";
export const PRESETS: Record<string, { title: string; about: string; command: string; args: () => string[] }> = {
  playwright: {
    title: "Browser (Playwright)",
    about: "Lets agents open pages, click, type and take screenshots in a browser of their own. Your own browser and logins are not used.",
    command: "npx",
    // Isolated: nothing it logs into is kept after it closes.
    args: () => ["-y", PLAYWRIGHT, "--isolated", "--output-dir", dataPath("playwright"), "--output-max-size", "50000000"],
  },
};

const PROTOCOL = "2025-06-18";
/** The first start may have to download the server. */
const START_MS = 180_000;
const CALL_MS = 120_000;
const MAX_RESULT = 48_000;
const MAX_LINE = 8_000_000;
const MAX_TOOLS = 60;
const NAME = /^[a-z][a-z0-9-]{0,23}$/;

type Pending = { resolve: (value: Record<string, unknown>) => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> };

/** How to start a command. npx is a script on Windows, so Node runs it directly instead of going through a shell. */
function program(command: string, args: string[]): { file: string; args: string[]; windowsVerbatimArguments?: boolean } {
  if (command === "npx") {
    const base = path.dirname(process.execPath);
    const cli = [path.join(base, "node_modules/npm/bin/npx-cli.js"), path.join(base, "../lib/node_modules/npm/bin/npx-cli.js")].find((file) => fs.existsSync(file));
    if (cli) return { file: process.execPath, args: [cli, ...args] };
    // An installed copy brings Node, but not npm with it.
    if (!findCommand("npx")) throw new Error("This tool server is downloaded with npm, which is not on this computer. Install Node.js from nodejs.org, then turn it on again.");
  }
  if (isWindows() && !/\.(exe|com)$/i.test(command)) {
    // cmd reads these characters as its own, even inside quotes.
    const odd = [command, ...args].find((part) => /["%!^&|<>\r\n]/.test(part));
    if (odd) throw new Error(`"${odd.slice(0, 60)}" has a character Windows commands cannot take here`);
    return shellCommand([command, ...args].map((part) => (/\s/.test(part) ? `"${part}"` : part)).join(" "));
  }
  return { file: command, args };
}

/** One running server and the conversation with it: one JSON message per line. */
class Connection {
  tools: Array<{ name: string; description: string; schema: Record<string, unknown> }> = [];
  private child: ChildProcess;
  private pending = new Map<number, Pending>();
  private next = 1;
  private buffer = "";
  private log = "";
  private closed = false;
  private onClose: (reason: string) => void;

  constructor(config: ServerConfig, onClose: (reason: string) => void) {
    this.onClose = onClose;
    const start = program(config.command, config.args);
    // The trimmed environment: no provider keys and no engine tokens reach the server.
    this.child = spawn(start.file, start.args, { cwd: dataPath(), env: cleanEnv() as NodeJS.ProcessEnv, windowsHide: true, windowsVerbatimArguments: start.windowsVerbatimArguments, stdio: ["pipe", "pipe", "pipe"], detached: !isWindows() });
    this.child.stdout!.setEncoding("utf8").on("data", (chunk: string) => this.read(chunk));
    this.child.stderr!.setEncoding("utf8").on("data", (chunk: string) => (this.log = (this.log + chunk).slice(-2000)));
    this.child.stdin!.on("error", () => {});
    this.child.on("error", (err) => this.end(err.message));
    const stopped = (code: number | null) => this.end(redactSecrets(this.log.trim().split(/\r?\n/).slice(-3).join(" ")) || `it stopped with code ${code}`);
    this.child.on("close", stopped);
    // Something it started may hold its output open, and then "close" never comes. The last lines get a moment to arrive.
    this.child.on("exit", (code) => setTimeout(stopped, 500, code).unref());
  }

  private read(chunk: string): void {
    this.buffer += chunk;
    if (this.buffer.length > MAX_LINE) return this.close("it sent more than this app can take");
    let at: number;
    while ((at = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, at).trim();
      this.buffer = this.buffer.slice(at + 1);
      if (!line) continue;
      let message: Record<string, unknown>;
      try {
        message = JSON.parse(line);
      } catch {
        continue; // some servers print notes here
      }
      this.take(message);
    }
  }

  private take(message: Record<string, unknown>): void {
    if (typeof message.method === "string") {
      // It asks us something. We offer nothing beyond an answer to ping.
      if (message.id !== undefined) this.write({ jsonrpc: "2.0", id: message.id, ...(message.method === "ping" ? { result: {} } : { error: { code: -32601, message: "not supported" } }) });
      return;
    }
    const waiting = this.pending.get(Number(message.id));
    if (!waiting) return;
    this.pending.delete(Number(message.id));
    clearTimeout(waiting.timer);
    const error = message.error as { message?: unknown } | undefined;
    if (error) waiting.reject(new Error(redactSecrets(String(error.message ?? "the server answered with an error")).slice(0, 1000)));
    else waiting.resolve((message.result ?? {}) as Record<string, unknown>);
  }

  private write(message: unknown): void {
    if (this.closed) return;
    // A server that asks and asks without reading the answers would fill our memory.
    if (this.child.stdin!.writableLength > MAX_LINE) return this.close("it stopped reading");
    this.child.stdin!.write(`${JSON.stringify(message)}\n`);
  }

  request(method: string, params: unknown, timeoutMs: number): Promise<Record<string, unknown>> {
    if (this.closed) return Promise.reject(new Error("the tool server is not running"));
    const id = this.next++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        this.write({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: id, reason: "timeout" } });
        reject(new Error(`no answer within ${Math.round(timeoutMs / 1000)} seconds`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.write({ jsonrpc: "2.0", id, method, params });
    });
  }

  async open(): Promise<void> {
    await this.request("initialize", { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: "infaixcode", version: VERSION } }, START_MS);
    this.write({ jsonrpc: "2.0", method: "notifications/initialized" });
    let cursor: unknown;
    let pages = 0;
    do {
      const page = await this.request("tools/list", cursor ? { cursor } : {}, CALL_MS);
      for (const raw of Array.isArray(page.tools) ? (page.tools as Array<Record<string, unknown>>) : []) {
        if (typeof raw?.name !== "string" || !/^[\w.-]{1,64}$/.test(raw.name) || this.tools.length >= MAX_TOOLS) continue;
        const schema = raw.inputSchema && typeof raw.inputSchema === "object" ? (raw.inputSchema as Record<string, unknown>) : { type: "object", properties: {} };
        this.tools.push({ name: raw.name, description: String(raw.description ?? "").slice(0, 1000), schema });
      }
      cursor = page.nextCursor;
    } while (cursor && this.tools.length < MAX_TOOLS && ++pages < 20);
  }

  private end(reason: string): void {
    if (this.closed) return;
    this.closed = true;
    for (const waiting of this.pending.values()) {
      clearTimeout(waiting.timer);
      waiting.reject(new Error(reason));
    }
    this.pending.clear();
    this.onClose(reason);
  }

  close(reason = "it was turned off"): void {
    this.end(reason);
    killTree(this.child);
  }
}

export class McpHub {
  private file: string;
  private configs: ServerConfig[];
  private live = new Map<string, { connection: Connection; ready: Promise<void>; state: "starting" | "ready" }>();
  private errors = new Map<string, string>();
  private broadcast: (event: InfaixEvent) => void;

  constructor(broadcast: (event: InfaixEvent) => void, file = dataPath("mcp.json")) {
    this.broadcast = broadcast;
    this.file = file;
    const saved = readJsonOrSetAside<{ servers: ServerConfig[] }>(file);
    this.configs = keepWhole(file, saved, [saved?.servers], (server: ServerConfig) => NAME.test(server.name ?? "") && typeof server.command === "string" && Array.isArray(server.args) && server.args.every((arg) => typeof arg === "string"))[0];
  }

  list(): ServerView[] {
    const missing = Object.entries(PRESETS).filter(([name]) => !this.configs.some((config) => config.name === name));
    const all: ServerConfig[] = [...missing.map(([name, preset]) => ({ name, command: preset.command, args: preset.args(), enabled: false, askFirst: true })), ...this.configs];
    return all.map((config) => {
      const live = this.live.get(config.name);
      const error = this.errors.get(config.name);
      return {
        ...config,
        state: live?.state ?? (config.enabled && error ? "failed" : "off"),
        error: live ? undefined : error,
        tools: live?.state === "ready" ? live.connection.tools.map(({ name, description }) => ({ name, description })) : [],
        preset: PRESETS[config.name]?.title,
      };
    });
  }

  save(name: string, input: Record<string, unknown>): ServerView {
    if (!NAME.test(name)) throw new ApiError(ErrorCodes.BAD_REQUEST, "use a short name: small letters, digits and dashes");
    const old = this.configs.find((config) => config.name === name);
    const preset = PRESETS[name];
    const command = preset?.command ?? (typeof input.command === "string" ? input.command.trim() : (old?.command ?? ""));
    if (!command) throw new ApiError(ErrorCodes.BAD_REQUEST, "'command' is required");
    const args = preset?.args() ?? (Array.isArray(input.args) ? input.args.filter((arg): arg is string => typeof arg === "string").slice(0, 40) : (old?.args ?? []));
    const changed = !old || old.command !== command.slice(0, 500) || old.args.join("\0") !== args.map((arg) => arg.slice(0, 1000)).join("\0");
    const config: ServerConfig = {
      name,
      command: command.slice(0, 500),
      args: args.map((arg) => arg.slice(0, 1000)),
      enabled: typeof input.enabled === "boolean" ? input.enabled : (old?.enabled ?? false),
      // "Don't ask" was said about one program. Another program under the same name asks again.
      askFirst: typeof input.askFirst === "boolean" ? input.askFirst : changed || old.askFirst,
    };
    const restart = changed || !config.enabled;
    this.configs = [...this.configs.filter((other) => other !== old), config];
    this.write();
    if (restart) this.halt(name);
    this.errors.delete(name);
    if (config.enabled) void this.connect(config).catch(() => undefined);
    this.changed();
    return this.list().find((view) => view.name === name)!;
  }

  remove(name: string): void {
    this.halt(name);
    this.configs = this.configs.filter((config) => config.name !== name);
    this.write();
    this.changed();
  }

  /** The tools an agent gets for a turn. A server that does not start leaves the agent without its tools, not without an answer. */
  async tools(waitMs = 20_000): Promise<{ tools: McpTool[]; allow: string[] }> {
    const tools: McpTool[] = [];
    const allow: string[] = [];
    const wanted = this.configs.filter((config) => config.enabled);
    await Promise.all(
      wanted.map(async (config) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([this.connect(config), new Promise((_, reject) => ((timer = setTimeout(() => reject(new Error("slow")), waitMs)), timer.unref?.()))]);
        } catch {
          return;
        } finally {
          clearTimeout(timer);
        }
        for (const tool of this.live.get(config.name)?.connection.tools ?? []) {
          const name = `mcp__${config.name}__${tool.name}`.replace(/[^\w-]/g, "_").slice(0, 64);
          if (tools.some((other) => other.name === name)) continue;
          tools.push({ name, server: config.name, tool: tool.name, description: tool.description, schema: tool.schema });
          if (!config.askFirst) allow.push(name);
        }
      }),
    );
    return { tools, allow };
  }

  async call(server: string, tool: string, args: unknown): Promise<{ ok: boolean; output: string }> {
    const config = this.configs.find((other) => other.name === server && other.enabled);
    if (!config) return { ok: false, output: `The tool server "${server}" is turned off.` };
    try {
      await this.connect(config);
      const result = await this.live.get(server)!.connection.request("tools/call", { name: tool, arguments: args }, CALL_MS);
      return { ok: result.isError !== true, output: resultText(result) };
    } catch (err) {
      return { ok: false, output: `${server}: ${err instanceof Error ? err.message : String(err)}` };
    }
  }

  private connect(config: ServerConfig): Promise<void> {
    const live = this.live.get(config.name);
    if (live) return live.ready;
    let connection: Connection;
    const gone = (reason: string) => {
      if (this.live.get(config.name)?.connection !== connection) return;
      this.live.delete(config.name);
      this.errors.set(config.name, reason);
      this.changed();
    };
    try {
      connection = new Connection(config, gone);
    } catch (err) {
      this.errors.set(config.name, (err as Error).message);
      this.changed();
      return Promise.reject(err);
    }
    const ready = connection.open().then(
      () => {
        const entry = this.live.get(config.name);
        if (entry?.connection === connection) entry.state = "ready";
        this.errors.delete(config.name);
        this.changed();
      },
      (err: Error) => {
        connection.close(err.message);
        throw err;
      },
    );
    this.live.set(config.name, { connection, ready, state: "starting" });
    return ready;
  }

  private halt(name: string): void {
    const live = this.live.get(name);
    this.live.delete(name);
    live?.ready.catch(() => undefined);
    live?.connection.close();
  }

  close(): void {
    for (const name of [...this.live.keys()]) this.halt(name);
  }

  private write(): void {
    writeJson(this.file, { servers: this.configs });
  }

  private changed(): void {
    this.broadcast(createEvent("mcp.updated", { servers: this.list() }, {}));
  }
}

function resultText(result: Record<string, unknown>): string {
  const parts = Array.isArray(result.content) ? (result.content as Array<Record<string, unknown>>) : [];
  const text = parts.map((part) => (part?.type === "text" ? String(part.text ?? "") : `[${String(part?.type ?? "part")} left out]`)).join("\n");
  const full = redactSecrets(text || (result.structuredContent ? JSON.stringify(result.structuredContent) : "(no output)"));
  return full.length > MAX_RESULT ? `${full.slice(0, MAX_RESULT)}\n...[${full.length - MAX_RESULT} more characters left out]` : full;
}
