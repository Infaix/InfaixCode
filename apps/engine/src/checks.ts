// Tells a working agent which errors its change brought in, from the language servers on this computer. How it is done
// follows Hermes: only errors that were not there before count, silence is no verdict, and an edit never waits long.
// The servers read and build the project's code, so they start only in a folder the user trusts.
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { findCommand, isWindows, killTree, startable } from "#platform";
import { cleanEnv } from "./supervisor.ts";

interface ServerKind {
  /** Programs to try, best first. */
  programs: Array<[string, ...string[]]>;
  /** File endings and the language id each has. */
  files: Record<string, string>;
  /** A folder with one of these is the project the server opens. */
  markers: string[];
  options?: unknown;
  /** Files that name a program for the server to start. With one of these in the project it is not used. */
  starts?: string[];
  /** Options that depend on where the server is. Undefined when it cannot be used safely. */
  optionsAt?: (file: string) => unknown;
}

/** The compiler installed beside the server. The one in the project's node_modules is a program an agent may have changed. */
function ownTypescript(file: string): unknown {
  const dir = path.dirname(fs.realpathSync(file));
  const at = ["node_modules", "../lib/node_modules", "../..", "../../.."].map((way) => path.join(dir, way, "typescript/lib/tsserver.js")).find((script) => fs.existsSync(script));
  return at && { tsserver: { path: at }, disableAutomaticTypingAcquisition: true };
}

const KINDS: Record<string, ServerKind> = {
  // Without what runs code of the project (build scripts, macros, cargo check): an agent may have written that code, and
  // nobody was asked. So it finds fewer errors than a build, which the agent can run as a command.
  rust: { programs: [["rust-analyzer"]], files: { ".rs": "rust" }, markers: ["Cargo.toml"], starts: [".cargo/config.toml", ".cargo/config", "rust-toolchain", "rust-toolchain.toml", "rust-analyzer.toml", ".rust-analyzer.toml"], options: { cargo: { buildScripts: { enable: false } }, procMacro: { enable: false }, checkOnSave: false } },
  typescript: { programs: [["typescript-language-server", "--stdio"]], files: { ".ts": "typescript", ".tsx": "typescriptreact", ".js": "javascript", ".jsx": "javascriptreact", ".mts": "typescript", ".cts": "typescript", ".mjs": "javascript", ".cjs": "javascript" }, markers: ["tsconfig.json", "jsconfig.json", "package.json"], optionsAt: ownTypescript },
  python: { programs: [["pyright-langserver", "--stdio"], ["basedpyright-langserver", "--stdio"]], files: { ".py": "python" }, markers: ["pyproject.toml", "setup.py", "pyrightconfig.json"] },
  go: { programs: [["gopls"]], files: { ".go": "go" }, markers: ["go.mod"] },
  c: { programs: [["clangd"]], files: { ".c": "c", ".h": "c", ".cpp": "cpp", ".cc": "cpp", ".hpp": "cpp" }, markers: ["compile_commands.json", "CMakeLists.txt"] },
};

interface Found {
  line: number;
  text: string;
}
interface Told {
  file: string;
  /** The text it is about. */
  text?: string;
  at: number;
  version?: number;
  errors: Found[];
}

const MAX_MESSAGE = 64_000_000;
const QUIET_MS = 400;
const IDLE_MS = 10 * 60_000;
const LIMIT_MS = 45_000;
/** A large project can keep a server silent at first, so it gets another chance. */
const REST_MS = 10 * 60_000;
const MAX_LINES = 20;
const MAX_CHARS = 4_000;

/** One spelling per file: servers write drive letters and signs in their own ways. */
function keyOf(uri: string): string {
  try {
    const file = path.normalize(fileURLToPath(uri));
    return isWindows() ? file.toLowerCase() : file;
  } catch {
    return uri;
  }
}

function fileOf(uri: string): string {
  try {
    return path.normalize(fileURLToPath(uri));
  } catch {
    return uri;
  }
}

const plain = (text: string) => text.replace(/^\ufeff/, "").replace(/\r\n/g, "\n");
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

class Server {
  readonly name: string;
  used = Date.now();
  gone = false;
  /** It has judged something before, so what it says about other files now is news. */
  settled = false;
  /** How often in a row it had nothing to say in time. */
  silent = 0;
  readonly told = new Map<string, Told>();
  private child: ChildProcess;
  private buffer = Buffer.alloc(0);
  private next = 1;
  private waiting = new Map<number, (result: unknown) => void>();
  private open = new Map<string, { version: number; uri: string }>();
  private working = new Set<string>();
  private ready: Promise<unknown>;

  constructor(file: string, args: string[], root: string, options: unknown) {
    this.name = path.basename(file).replace(/\.(exe|cmd|bat)$/i, "");
    const start = startable(file, args);
    this.child = spawn(start.file, start.args, { cwd: root, env: { ...cleanEnv(), NoDefaultCurrentDirectoryInExePath: "1", RUSTC_WRAPPER: "", RUSTC_WORKSPACE_WRAPPER: "" } as NodeJS.ProcessEnv, windowsHide: true, windowsVerbatimArguments: start.windowsVerbatimArguments, stdio: ["pipe", "pipe", "ignore"], detached: !isWindows() });
    this.child.stdin!.on("error", () => {});
    this.child.on("error", () => this.end());
    this.child.on("exit", () => this.end());
    this.child.stdout!.on("data", (chunk: Buffer) => this.read(chunk));
    const uri = pathToFileURL(root).href;
    this.ready = this.request("initialize", {
      processId: process.pid,
      rootUri: uri,
      rootPath: root,
      workspaceFolders: [{ uri, name: path.basename(root) }],
      initializationOptions: options,
      capabilities: {
        general: { positionEncodings: ["utf-16"] },
        window: { workDoneProgress: true },
        workspace: { configuration: true, workspaceFolders: true },
        textDocument: { synchronization: { didSave: true }, publishDiagnostics: { versionSupport: true } },
      },
    }).then(() => this.notify("initialized", {}));
  }

  private end(): void {
    if (this.gone) return;
    this.gone = true;
    for (const answer of this.waiting.values()) answer(undefined);
    this.waiting.clear();
  }

  close(): void {
    this.end();
    killTree(this.child);
  }

  private read(chunk: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    for (;;) {
      const head = this.buffer.indexOf("\r\n\r\n");
      if (head < 0) return void (this.buffer.length > 65_536 && this.close());
      const size = Number(/content-length:\s*(\d+)/i.exec(this.buffer.toString("latin1", 0, head))?.[1]);
      if (!Number.isFinite(size) || size > MAX_MESSAGE) return this.close();
      if (this.buffer.length < head + 4 + size) return;
      const body = this.buffer.toString("utf8", head + 4, head + 4 + size);
      this.buffer = this.buffer.subarray(head + 4 + size);
      try {
        this.take(JSON.parse(body));
      } catch {
        // one broken message is no reason to stop
      }
    }
  }

  private take(message: any): void {
    if (typeof message.method !== "string") {
      this.waiting.get(message.id)?.(message.result);
      this.waiting.delete(message.id);
      return;
    }
    const { params } = message;
    if (message.method === "textDocument/publishDiagnostics" && typeof params?.uri === "string") {
      const errors = (Array.isArray(params.diagnostics) ? params.diagnostics : [])
        .filter((row: any) => (row?.severity ?? 1) === 1)
        .slice(0, 500)
        .map((row: any) => ({ line: Number(row.range?.start?.line) || 0, text: String(typeof row.message === "string" ? row.message : (row.message?.value ?? "")).split("\n").slice(0, 4).join(" ").slice(0, 300) }));
      if (this.told.size < 5_000 || this.told.has(keyOf(params.uri))) this.told.set(keyOf(params.uri), { file: fileOf(params.uri), at: Date.now(), version: typeof params.version === "number" ? params.version : undefined, errors });
    } else if (message.method === "$/progress") {
      const token = String(params?.token);
      if (params?.value?.kind === "begin") this.working.add(token);
      if (params?.value?.kind === "end") this.working.delete(token);
    }
    if (message.id !== undefined) this.send({ id: message.id, result: message.method === "workspace/configuration" ? (params?.items ?? []).map(() => null) : null });
  }

  private send(message: Record<string, unknown>): void {
    if (this.gone || this.child.stdin!.writableLength > MAX_MESSAGE) return;
    const body = JSON.stringify({ jsonrpc: "2.0", ...message });
    this.child.stdin!.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
  }
  private notify(method: string, params: unknown): void {
    this.send({ method, params });
  }
  private request(method: string, params: unknown): Promise<unknown> {
    const id = this.next++;
    return new Promise((resolve) => {
      if (this.gone) return resolve(undefined);
      this.waiting.set(id, resolve);
      this.send({ id, method, params });
    });
  }

  /** Whether the server has this very text of the file, and what it said about it. */
  has(file: string, text: string): Told | undefined {
    const told = this.told.get(keyOf(pathToFileURL(file).href));
    return told?.text === text ? told : undefined;
  }

  /** Shows the server a text and waits for its verdict. Undefined when it says nothing in time. */
  async judge(file: string, language: string, text: string, saved: boolean, until: number): Promise<Told | undefined> {
    let timer: NodeJS.Timeout | undefined;
    const ready = await Promise.race([this.ready.then(() => true), new Promise<boolean>((resolve) => (timer = setTimeout(resolve, until - Date.now(), false)))]);
    clearTimeout(timer);
    if (!ready) {
      this.silent += 1;
      return undefined;
    }
    const uri = pathToFileURL(file).href;
    const key = keyOf(uri);
    const since = Date.now();
    const known = this.open.get(key);
    const version = (known?.version ?? 0) + 1;
    this.open.delete(key);
    this.open.set(key, { version, uri });
    if (known) this.notify("textDocument/didChange", { textDocument: { uri, version }, contentChanges: [{ text }] });
    else this.notify("textDocument/didOpen", { textDocument: { uri, languageId: language, version, text } });
    if (saved) this.notify("textDocument/didSave", { textDocument: { uri }, text });
    for (const [oldest, doc] of this.open) {
      if (this.open.size <= 64) break;
      this.open.delete(oldest);
      this.notify("textDocument/didClose", { textDocument: { uri: doc.uri } });
    }
    let idle = Date.now();
    while (!this.gone && Date.now() < until) {
      await pause(50);
      const told = this.told.get(key);
      const fresh = told && told.at >= since && (told.version === undefined || told.version >= version);
      if (this.working.size) idle = Date.now();
      // Some compile after the first answer, so the last word counts, not the first.
      if (fresh && Date.now() - Math.max(told.at, idle) >= QUIET_MS && Date.now() - since >= (saved && language === "rust" ? 1_500 : 0)) {
        this.settled = true;
        this.silent = 0;
        told.text = text;
        return told;
      }
    }
    this.silent += 1;
    return undefined;
  }
}

/** The errors that are not in the text from before, even when lines moved. */
export function newErrors(before: string, was: Found[], after: string, now: Found[]): Found[] {
  const [a, b] = [before.split("\n"), after.split("\n")];
  let start = 0;
  while (start < Math.min(a.length, b.length) && a[start] === b[start]) start += 1;
  let end = 0;
  while (end < Math.min(a.length, b.length) - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end += 1;
  const place = (line: number, length: number) => (line < start ? line : line >= length - end ? line - length : "changed");
  const old = was.map((row) => `${place(row.line, a.length)} ${row.text}`);
  return now.filter((row) => {
    const at = old.indexOf(`${place(row.line, b.length)} ${row.text}`);
    if (at >= 0) old.splice(at, 1);
    return at < 0;
  });
}

export class Checker {
  private servers = new Map<string, Server>();
  /** Servers that ended or went silent, and when. They rest for a while, or a broken one would start at every edit. */
  private broken = new Map<string, number>();
  private queue = new Map<string, Promise<unknown>>();
  private timer: NodeJS.Timeout;
  private find: (program: string) => string | undefined;
  private limitMs: number;

  constructor(find: (program: string) => string | undefined = findCommand, limitMs = LIMIT_MS) {
    this.find = find;
    this.limitMs = limitMs;
    this.timer = setInterval(() => {
      for (const [key, server] of this.servers) {
        if (Date.now() - server.used < IDLE_MS) continue;
        this.servers.delete(key);
        server.close();
      }
    }, 60_000);
    this.timer.unref();
  }

  close(): void {
    clearInterval(this.timer);
    for (const server of this.servers.values()) server.close();
    this.servers.clear();
  }

  private program(kind: ServerKind): [string, string[], unknown] | undefined {
    for (const [name, ...args] of kind.programs) {
      const file = this.find(name);
      const options = file && kind.optionsAt ? kind.optionsAt(file) : kind.options;
      if (file && (options || !kind.optionsAt)) return [file, args, options];
    }
    return undefined;
  }

  /** File endings that can be checked here. */
  endings(): string[] {
    return Object.values(KINDS).filter((kind) => this.program(kind)).flatMap((kind) => Object.keys(kind.files));
  }

  /** What is new and wrong after a change, as words for the agent. Undefined when nothing is, or nobody could tell. */
  check(root: string, file: string, before: string | undefined, after: string): Promise<string | undefined> {
    const ending = path.extname(file).toLowerCase();
    const found = Object.entries(KINDS).find(([, kind]) => Object.hasOwn(kind.files, ending));
    const program = found && this.program(found[1]);
    if (!found || !program || after.length > 1_000_000) return Promise.resolve(undefined);
    const [name, kind] = found;
    let home = path.dirname(file);
    while (home !== root && home.startsWith(root) && !kind.markers.some((marker) => fs.existsSync(path.join(home, marker)))) home = path.dirname(home);
    const key = `${name} ${home}`;
    // Cargo reads these from every folder on the way up, and an agent may have written them.
    for (let dir = path.dirname(file); kind.starts; dir = path.dirname(dir)) {
      if (kind.starts.some((start) => fs.existsSync(path.join(dir, start)))) {
        this.servers.get(key)?.close();
        this.servers.delete(key);
        return Promise.resolve(undefined);
      }
      if (dir === root || dir === path.dirname(dir)) break;
    }
    if (Date.now() - (this.broken.get(key) ?? 0) < REST_MS) return Promise.resolve(undefined);
    let server = this.servers.get(key);
    if (server && !server.gone && server.silent >= 2) server.close();
    if (server?.gone) {
      this.servers.delete(key);
      this.broken.set(key, Date.now());
      return Promise.resolve(undefined);
    }
    if (!server) {
      server = new Server(program[0], program[1], home, program[2]);
      this.servers.set(key, server);
    }
    // One at a time for each server, so a verdict cannot be about somebody else's change.
    const work = (this.queue.get(key) ?? Promise.resolve()).then(() => this.ask(server, root, file, kind.files[ending], before === undefined ? undefined : plain(before), plain(after))).catch(() => undefined);
    this.queue.set(key, work);
    return work;
  }

  private async ask(server: Server, root: string, file: string, language: string, before: string | undefined, after: string): Promise<string | undefined> {
    server.used = Date.now();
    const until = Date.now() + this.limitMs;
    const others = new Map([...server.told].map(([key, told]) => [key, new Set(told.errors.map((row) => row.text))]));
    const knewOthers = server.settled;
    const was = before === undefined ? { errors: [] } : (server.has(file, before) ?? (await server.judge(file, language, before, false, Math.min(until, Date.now() + (this.limitMs * 2) / 3))));
    const since = Date.now();
    const now = await server.judge(file, language, after, true, until);
    server.used = Date.now();
    // Without a verdict on the text before, old errors would look new.
    if (!now || !was) return undefined;
    const shown = (name: string) => (path.relative(root, name) || name).replaceAll("\\", "/");
    const lines = newErrors(before ?? "", was.errors, after, now.errors).map((row) => `${shown(file)}:${row.line + 1}: ${row.text}`);
    const own = keyOf(pathToFileURL(file).href);
    if (knewOthers) {
      for (const [key, told] of server.told) {
        if (key === own || told.at < since || path.relative(root, key).startsWith("..")) continue;
        for (const row of told.errors) if (!others.get(key)?.has(row.text)) lines.push(`${shown(told.file)}:${row.line + 1}: ${row.text}`);
      }
    }
    if (!lines.length) return undefined;
    const more = lines.length - MAX_LINES;
    const text = lines.slice(0, MAX_LINES).join("\n").slice(0, MAX_CHARS) + (more > 0 ? `\nand ${more} more` : "");
    return `${server.name} reports new errors after your change:\n${text}`;
  }
}
