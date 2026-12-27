// Reads how many tokens other coding tools used, from the records they keep on this computer. Only token counts, model
// names, skill names and times are taken. What was said is never kept, and nothing is written to those tools' folders.
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

/** Times are kept in steps of half an hour, so a day can be a local day everywhere. */
export const SLOT_MS = 1_800_000;

export interface Count {
  source: string;
  provider: string;
  model: string;
  ts: number;
  /** Not from a cache. */
  input: number;
  cached: number;
  /** Written to a cache for some minutes, and for an hour. */
  written: number;
  writtenLong: number;
  /** Thinking included. */
  output: number;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS wanted (source TEXT PRIMARY KEY) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS files (file BLOB PRIMARY KEY, source TEXT NOT NULL, size INTEGER, mtime REAL, offset INTEGER, state TEXT);
CREATE TABLE IF NOT EXISTS seen (source TEXT, key BLOB, output INTEGER, PRIMARY KEY (source, key)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS counts (
  slot INTEGER, source TEXT, provider TEXT, model TEXT, requests INTEGER, input INTEGER, cached INTEGER, written INTEGER, written_long INTEGER, output INTEGER,
  PRIMARY KEY (slot, source, provider, model)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS skills (source TEXT, name TEXT, uses INTEGER, last INTEGER, PRIMARY KEY (source, name)) WITHOUT ROWID;
`;

export function openStats(file: string): DatabaseSync {
  const db = new DatabaseSync(file);
  db.exec("PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; PRAGMA synchronous=NORMAL; PRAGMA secure_delete=ON;");
  db.exec(SCHEMA);
  return db;
}

const num = (value: unknown) => (typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.min(Math.round(value), 1e12) : 0);
const when = (value: unknown) => {
  const ts = typeof value === "number" ? value : typeof value === "string" ? Date.parse(value) : Number.NaN;
  return Number.isFinite(ts) && ts > 1.5e12 && ts < Date.now() + 86_400_000 ? ts : 0;
};
const name = (value: unknown) => (typeof value === "string" ? value.replace(/[^\w.:/@+-]/g, "").slice(0, 120) : "");
type Json = Record<string, any>;

export class Book {
  private readonly db: DatabaseSync;
  private readonly source: string;
  constructor(db: DatabaseSync, source: string) {
    this.db = db;
    this.source = source;
  }

  /** Adds one request. The same key again adds only what its answer grew by: tools repeat a request while it runs. */
  add(key: string, count: Omit<Count, "source">): void {
    if (!count.ts || !count.model) return;
    const id = createHash("sha256").update(key).digest().subarray(0, 16);
    const known = this.db.prepare("SELECT output FROM seen WHERE source = ? AND key = ?").get(this.source, id) as { output: number } | undefined;
    if (known && count.output <= known.output) return;
    if (!known && count.input + count.cached + count.written + count.writtenLong + count.output === 0) return;
    this.db.prepare("INSERT INTO seen VALUES (?, ?, ?) ON CONFLICT(source, key) DO UPDATE SET output = excluded.output").run(this.source, id, count.output);
    const part = known ? { requests: 0, input: 0, cached: 0, written: 0, long: 0, output: count.output - known.output } : { requests: 1, input: count.input, cached: count.cached, written: count.written, long: count.writtenLong, output: count.output };
    this.db
      .prepare(
        `INSERT INTO counts VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(slot, source, provider, model) DO UPDATE SET
         requests = requests + excluded.requests, input = input + excluded.input, cached = cached + excluded.cached, written = written + excluded.written,
         written_long = written_long + excluded.written_long, output = output + excluded.output`,
      )
      .run(Math.floor(count.ts / SLOT_MS), this.source, count.provider, count.model, part.requests, part.input, part.cached, part.written, part.long, part.output);
  }

  skill(key: string, skill: string, ts: number): void {
    if (!skill || !ts) return;
    const id = createHash("sha256").update(`skill\n${key}`).digest().subarray(0, 16);
    if (this.db.prepare("INSERT OR IGNORE INTO seen VALUES (?, ?, 0)").run(this.source, id).changes === 0) return;
    this.db.prepare("INSERT INTO skills VALUES (?, ?, 1, ?) ON CONFLICT(source, name) DO UPDATE SET uses = uses + 1, last = MAX(last, excluded.last)").run(this.source, skill, ts);
  }
}

/** Who made a model, for tools that do not say. */
export function makerOf(model: string, usual: string): string {
  if (model.includes("/")) return model.split("/")[0];
  const makers: Array<[RegExp, string]> = [[/^claude/i, "anthropic"], [/^(gpt|o\d|codex)/i, "openai"], [/^gemini/i, "google"], [/^deepseek/i, "deepseek"], [/^grok/i, "xai"], [/^(qwen|qwq)/i, "qwen"], [/^glm/i, "zai"], [/^kimi/i, "moonshot"]];
  return makers.find(([rule]) => rule.test(model))?.[1] ?? usual;
}

// ---- one line of a log. Each returns its state, which goes on in the next line and the next reading. ----

export type LineReader = (line: Json, book: Book, state: Json) => void;

/** Claude Code writes a reply once per part, each time with the usage of the whole request. */
export const claudeLine: LineReader = (line, book) => {
  const message = line.message;
  if (line.type !== "assistant" || typeof message !== "object" || message === null) return;
  const ts = when(line.timestamp);
  for (const part of Array.isArray(message.content) ? message.content : []) {
    if (part?.type === "tool_use" && part.name === "Skill") book.skill(String(part.id), name(part.input?.skill), ts);
  }
  const usage = message.usage;
  const model = name(message.model);
  if (!usage || line.message.model === "<synthetic>") return;
  const long = num(usage.cache_creation?.ephemeral_1h_input_tokens);
  book.add(`${message.id}|${line.requestId ?? ""}`, {
    provider: makerOf(model, "anthropic"), model, ts, input: num(usage.input_tokens), cached: num(usage.cache_read_input_tokens),
    written: Math.max(0, num(usage.cache_creation_input_tokens) - long), writtenLong: long, output: num(usage.output_tokens),
  });
};

/** Codex writes running totals. A total that was there already, also in a copied session, is the same request. */
export const codexLine: LineReader = (line, book, state) => {
  const info = line.payload;
  if (line.type === "turn_context" && typeof info?.model === "string") state.model = name(info.model);
  if (line.type === "session_meta" && typeof info?.model_provider === "string") state.provider = name(info.model_provider);
  if (line.type !== "event_msg" || info?.type !== "token_count" || !info.info?.last_token_usage) return;
  const { total_token_usage: total, last_token_usage: last } = info.info;
  const tuple = (usage: Json) => [usage?.input_tokens, usage?.cached_input_tokens, usage?.output_tokens, usage?.reasoning_output_tokens].join(",");
  const cached = Math.min(num(last.cached_input_tokens), num(last.input_tokens));
  const written = Math.min(num(last.cache_write_input_tokens), num(last.input_tokens) - cached);
  const model = state.model || "unknown";
  book.add(`${tuple(total)}|${tuple(last)}`, {
    provider: state.provider && state.provider !== "openai" ? state.provider : makerOf(model, "openai"), model, ts: when(line.timestamp),
    input: num(last.input_tokens) - cached - written, cached, written, writtenLong: 0, output: num(last.output_tokens),
  });
};

function geminiMessage(message: Json, book: Book): void {
  const tokens = message?.tokens;
  if (message?.type !== "gemini" || !tokens) return;
  const model = name(message.model) || "unknown";
  const cached = Math.min(num(tokens.cached), num(tokens.input));
  book.add(typeof message.id === "string" ? message.id : [message.timestamp, model, tokens.input, tokens.output].join("|"), { provider: "google", model, ts: when(message.timestamp), input: num(tokens.input) - cached, cached, written: 0, writtenLong: 0, output: num(tokens.output) + num(tokens.thoughts) });
}

function openCodeReply(id: string, data: Json, book: Book): void {
  const tokens = data.tokens;
  if (!tokens || !data.time?.completed) return;
  const provider = name(data.model?.providerID ?? data.providerID);
  const model = name(data.model?.id ?? data.modelID);
  // A forked chat copies its messages under new names. Time and size stay the same.
  const key = [data.time.created, provider, model, tokens.input, tokens.output, tokens.cache?.read].join("|");
  book.add(key || id, { provider, model, ts: when(data.time.created), input: num(tokens.input), cached: num(tokens.cache?.read), written: num(tokens.cache?.write), writtenLong: 0, output: num(tokens.output) + num(tokens.reasoning) });
}

// ---- where each tool keeps its records ----

const home = () => os.homedir();
const first = (...folders: Array<string | undefined>) => folders.find((folder): folder is string => Boolean(folder)) as string;

export interface Source {
  id: string;
  name: string;
  folders: () => string[];
  /** Nothing to read here, and why. */
  no?: string;
  note?: string;
}

export const SOURCES: Source[] = [
  { id: "claude", name: "Claude Code", folders: () => (process.env.CLAUDE_CONFIG_DIR ? process.env.CLAUDE_CONFIG_DIR.split(",").map((dir) => path.join(dir.trim(), "projects")) : [path.join(home(), ".claude", "projects"), path.join(home(), ".config", "claude", "projects")]), note: "Exact counts. Chats that Claude Code has already deleted are missing." },
  { id: "codex", name: "Codex", folders: () => ["sessions", "archived_sessions"].map((dir) => path.join(first(process.env.CODEX_HOME, path.join(home(), ".codex")), dir)), note: "Exact counts." },
  { id: "opencode", name: "OpenCode", folders: () => [path.join(first(process.env.XDG_DATA_HOME, path.join(home(), ".local", "share")), "opencode")], note: "Exact counts. The titles it makes for chats are counted under the chat's model." },
  { id: "gemini", name: "Gemini CLI", folders: () => [path.join(home(), ".gemini", "tmp")], note: "Exact counts from saved chats." },
  { id: "cursor", name: "Cursor", folders: () => [path.join(home(), ".cursor")], no: "Cursor keeps its token counts online, not on this computer. See its own dashboard." },
  { id: "antigravity", name: "Antigravity", folders: () => [path.join(home(), ".gemini", "antigravity"), path.join(home(), ".gemini", "antigravity-cli")], no: "InfaixCode cannot read its records yet." },
  { id: "grok", name: "Grok", folders: () => [path.join(home(), ".grok")], no: "It saves only a running total without input and output, so exact counts are not possible." },
];

export function* walk(folder: string, wanted: (file: string) => boolean, depth = 0): Generator<string> {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(folder, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = path.join(folder, entry.name);
    // No links: they can lead in a circle or out of the folder.
    if (entry.isDirectory() && depth < 12) yield* walk(full, wanted, depth + 1);
    else if (entry.isFile() && wanted(full)) yield full;
  }
}

interface Known {
  size: number;
  mtime: number;
  offset: number;
  state: string;
}

const CHUNK = 4 << 20;
/** What was read so far is kept after this much, so a large file goes on where it was stopped. */
const KEEP = 16 << 20;

/** Paths hold names of projects and people, so only their hash is kept. */
const idOf = (file: string) => createHash("sha256").update(file).digest().subarray(0, 16);

/** Begins a change, if this tool may still be counted. Another window can have switched it off a moment ago. */
function begin(db: DatabaseSync, source: string): boolean {
  db.exec("BEGIN IMMEDIATE");
  if (db.prepare("SELECT 1 FROM wanted WHERE source = ?").get(source)) return true;
  db.exec("ROLLBACK");
  return false;
}

export function allowSource(db: DatabaseSync, id: string): void {
  db.prepare("INSERT OR IGNORE INTO wanted VALUES (?)").run(id);
}
const MAX_LINE = 64 << 20;

/** Reads what was added to a log since the last time. A line that is still being written waits for the next time. */
export function readLines(db: DatabaseSync, source: string, file: string, marks: string[], reader: LineReader): void {
  const stat = fs.statSync(file);
  const known = db.prepare("SELECT size, mtime, offset, state FROM files WHERE file = ?").get(idOf(file)) as Known | undefined;
  if (known && known.size === stat.size && known.mtime === stat.mtimeMs) return;
  // Shorter than before: written anew. What was counted already is known by its key.
  const again = !known || stat.size < known.offset;
  let offset = again ? 0 : known.offset;
  const state = again ? {} : (JSON.parse(known.state) as Json);
  const book = new Book(db, source);
  const needles = marks.map((mark) => Buffer.from(mark));
  const save = db.prepare("INSERT INTO files VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(file) DO UPDATE SET size = excluded.size, mtime = excluded.mtime, offset = excluded.offset, state = excluded.state");
  // First, because it can fail, and that would leave the database waiting.
  const fd = fs.openSync(file, "r");
  try {
    if (!begin(db, source)) return void fs.closeSync(fd);
  } catch (err) {
    fs.closeSync(fd);
    throw err;
  }
  let kept = offset;
  try {
    let rest = Buffer.alloc(0);
    let at = offset;
    const chunk = Buffer.allocUnsafe(CHUNK);
    for (;;) {
      const got = fs.readSync(fd, chunk, 0, CHUNK, at);
      if (got === 0) break;
      at += got;
      const data = rest.length ? Buffer.concat([rest, chunk.subarray(0, got)]) : chunk.subarray(0, got);
      let from = 0;
      for (let end = data.indexOf(10); end !== -1; end = data.indexOf(10, from)) {
        const line = data.subarray(from, end);
        from = end + 1;
        offset += line.length + 1;
        if (!needles.some((needle) => line.includes(needle))) continue;
        try {
          reader(JSON.parse(line.toString("utf8")), book, state);
        } catch {
          // A damaged line. The others still count.
        }
      }
      rest = Buffer.from(data.subarray(from));
      if (rest.length > MAX_LINE) {
        offset += rest.length;
        rest = Buffer.alloc(0);
      }
      if (offset - kept > KEEP) {
        // No size yet: the file is not done.
        save.run(idOf(file), source, -1, 0, offset, JSON.stringify(state));
        db.exec("COMMIT");
        if (!begin(db, source)) return;
        kept = offset;
      }
    }
    save.run(idOf(file), source, stat.size, stat.mtimeMs, offset, JSON.stringify(state));
    db.exec("COMMIT");
  } catch (err) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw err;
  } finally {
    fs.closeSync(fd);
  }
}

/** Files that are one JSON text and change as a whole. */
function readWhole(db: DatabaseSync, source: string, file: string, take: (data: Json, book: Book) => void): void {
  const stat = fs.statSync(file);
  const known = db.prepare("SELECT size, mtime FROM files WHERE file = ?").get(idOf(file)) as Known | undefined;
  if ((known && known.size === stat.size && known.mtime === stat.mtimeMs) || stat.size > 200 << 20) return;
  let data: Json;
  try {
    data = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return; // being written right now
  }
  if (!begin(db, source)) return;
  try {
    take(data, new Book(db, source));
    db.prepare("INSERT INTO files VALUES (?, ?, ?, ?, 0, '{}') ON CONFLICT(file) DO UPDATE SET size = excluded.size, mtime = excluded.mtime").run(idOf(file), source, stat.size, stat.mtimeMs);
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

/** Each chat's own total is a little more than its replies: OpenCode also asks a model for a title. That part has no
 *  reply of its own, so it is what is left over, counted once when a chat has been quiet for an hour. */
function addTitles(theirs: DatabaseSync, book: Book, state: Record<string, number>): void {
  const quiet = Date.now() - 3_600_000;
  const chats = theirs
    .prepare(
      `SELECT s.id, s.model, s.time_created AS created, s.time_updated AS updated, s.tokens_input AS input, s.tokens_output + s.tokens_reasoning AS output, s.tokens_cache_read AS cached, s.tokens_cache_write AS written,
       (SELECT json_group_array(json_extract(m.data, '$.tokens')) FROM session_message m WHERE m.session_id = s.id AND m.data LIKE '%"tokens"%') AS replies
       FROM session_v2 s WHERE s.time_updated >= ? AND s.time_updated < ? AND s.fork_session_id IS NULL AND s.tokens_input + s.tokens_output > 0`,
    )
    .all(state.titles ?? 0, quiet) as Array<Record<string, any>>;
  for (const chat of chats) {
    const rest = { input: num(chat.input), cached: num(chat.cached), written: num(chat.written), output: num(chat.output) };
    for (const raw of JSON.parse(chat.replies) as Array<string | Json | null>) {
      const tokens = typeof raw === "string" ? (JSON.parse(raw) as Json) : raw;
      rest.input -= num(tokens?.input);
      rest.cached -= num(tokens?.cache?.read);
      rest.written -= num(tokens?.cache?.write);
      rest.output -= num(tokens?.output) + num(tokens?.reasoning);
    }
    const model = typeof chat.model === "string" && chat.model.startsWith("{") ? (JSON.parse(chat.model) as Json) : {};
    const part = (value: number) => Math.max(0, value);
    book.add(`rest|${chat.id}`, { provider: name(model.providerID) || "unknown", model: name(model.id) || "unknown", ts: when(chat.created), input: part(rest.input), cached: part(rest.cached), written: part(rest.written), writtenLong: 0, output: part(rest.output) });
  }
  state.titles = quiet;
}

/** OpenCode has a database. Older versions keep replies in "message", newer ones in "session_message". */
function readOpenCode(db: DatabaseSync, file: string): void {
  const theirs = new DatabaseSync(file, { readOnly: true });
  try {
    const tables = new Set((theirs.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((row) => row.name));
    const known = db.prepare("SELECT state FROM files WHERE file = ?").get(idOf(file)) as Known | undefined;
    const state = (known ? JSON.parse(known.state) : {}) as Record<string, number>;
    const book = new Book(db, "opencode");
    if (!begin(db, "opencode")) return;
    try {
      for (const table of ["message", "session_message"].filter((table) => tables.has(table))) {
        // One minute again, for replies that ended at the same moment as the last reading.
        const rows = theirs.prepare(`SELECT id, time_updated AS updated, data FROM ${table} WHERE time_updated >= ? AND data LIKE '%"tokens"%' ORDER BY time_updated`).iterate((state[table] ?? 60_000) - 60_000);
        for (const row of rows as Iterable<{ id: string; updated: number; data: string }>) {
          state[table] = row.updated;
          try {
            openCodeReply(row.id, JSON.parse(row.data), book);
          } catch {
            // A damaged row.
          }
        }
      }
      if (tables.has("session_v2") && tables.has("session_message")) addTitles(theirs, book, state);
      db.prepare("INSERT INTO files VALUES (?, 'opencode', 0, 0, 0, ?) ON CONFLICT(file) DO UPDATE SET state = excluded.state").run(idOf(file), JSON.stringify(state));
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  } finally {
    theirs.close();
  }
}

/** Reads everything new of one tool. `step` hears how many files are done. */
export function readSource(db: DatabaseSync, id: string, step: (done: number, total: number) => void, folders = SOURCES.find((source) => source.id === id)?.folders() ?? []): number {
  const jsonl = (file: string) => file.endsWith(".jsonl");
  const jobs: Array<() => void> = [];
  for (const folder of folders) {
    if (id === "claude") for (const file of walk(folder, jsonl)) jobs.push(() => readLines(db, id, file, ['"usage"', '"Skill"'], claudeLine));
    if (id === "codex") for (const file of walk(folder, jsonl)) jobs.push(() => readLines(db, id, file, ['"token_count"', '"turn_context"', '"session_meta"'], codexLine));
    if (id === "opencode") {
      const file = path.join(folder, "opencode.db");
      if (fs.existsSync(file)) jobs.push(() => readOpenCode(db, file));
      else for (const old of walk(path.join(folder, "storage", "message"), (name) => name.endsWith(".json"))) jobs.push(() => readWhole(db, id, old, (data, book) => openCodeReply(old, data, book)));
    }
    if (id === "gemini") {
      for (const file of walk(folder, (name) => /[\\/]chats[\\/].*\.jsonl?$/.test(name))) {
        if (jsonl(file)) jobs.push(() => readLines(db, id, file, ['"tokens"'], (line, book) => geminiMessage(line, book)));
        else jobs.push(() => readWhole(db, id, file, (data, book) => (Array.isArray(data.messages) ? data.messages : []).forEach((message: Json) => geminiMessage(message, book))));
      }
    }
  }
  let failed = 0;
  jobs.forEach((job, at) => {
    try {
      job();
    } catch {
      failed++; // locked or gone. The next reading tries again.
    }
    if (at % 10 === 9 || at + 1 === jobs.length) step(at + 1, jobs.length);
  });
  return failed;
}

/** Forgets what was read from a tool, and stops every reader of it, also one of another window. */
export function forgetSource(db: DatabaseSync, id: string): void {
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const table of ["wanted", "files", "seen", "counts", "skills"]) db.prepare(`DELETE FROM ${table} WHERE source = ?`).run(id);
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
  // The log beside the database still holds the old pages.
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
}
