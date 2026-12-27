// The Stats page: tokens per day, tool, provider and model, what they would cost at API prices, skills and achievements.
import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { Worker } from "node:worker_threads";
import { ApiError, ErrorCodes } from "#contracts";
import { dataPath, ensureDir, readJsonOrSetAside, writeJson } from "#platform";
import { download } from "./extensions.ts";
import { SLOT_MS, SOURCES, allowSource, forgetSource, openStats } from "./stats-read.ts";

/** One row of the gate's own bookkeeping. */
export interface GateRow {
  slot: number;
  provider: string;
  model: string;
  requests: number;
  input: number;
  cached: number;
  output: number;
  estimated: number;
}

/** US dollars for a million tokens. */
export interface Price {
  input: number;
  output: number;
  read?: number;
  write?: number;
  writeLong?: number;
}

interface Settings {
  sources: Record<string, boolean>;
  prices: Record<string, Price>;
  /** You have answered whether other tools may be counted. */
  asked: boolean;
}

interface PriceList {
  at: string;
  models: Record<string, [number, number, number | null, number | null, number | null]>;
}

const PRICE_URL = "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json";
const PRICE_NAME = "LiteLLM's public price list";
const DAY = 86_400_000;
/** Dollars for a million tokens. More than this is a mistake in the list. */
const MAX_PRICE = 10_000;
/** They run on this computer, so nobody bills them. */
const LOCAL = new Set(["ollama", "lmstudio", "llamacpp", "local", "echo"]);

const settingsFile = () => dataPath("stats", "settings.json");
const priceFile = () => dataPath("stats", "prices.json");
const bad = (message: string) => new ApiError(ErrorCodes.BAD_REQUEST, message);

function settings(): Settings {
  const read = readJsonOrSetAside<Partial<Settings>>(settingsFile());
  const sources = Object.fromEntries(Object.entries(read?.sources ?? {}).filter(([id, on]) => typeof on === "boolean" && SOURCES.some((source) => source.id === id && !source.no)));
  const prices = Object.fromEntries(Object.entries(read?.prices ?? {}).filter(([, price]) => Number.isFinite(price?.input) && Number.isFinite(price?.output)));
  return { sources, prices, asked: read?.asked === true };
}

function save(next: Settings): void {
  ensureDir(path.dirname(settingsFile()));
  writeJson(settingsFile(), next);
}

let db: DatabaseSync | undefined;
let openAt = "";
function stats(): DatabaseSync {
  const file = dataPath("stats", "usage.db");
  if (!db || openAt !== file) {
    ensureDir(path.dirname(file));
    db = openStats(file);
    openAt = file;
  }
  return db;
}

// ---- prices ----

let list: PriceList | undefined;
let listAt = "";
let priceError = "";
let fetching: Promise<void> | undefined;
let triedAt = 0;

function prices(): PriceList | undefined {
  if (listAt !== priceFile()) {
    list = undefined;
    listAt = priceFile();
    try {
      const read = JSON.parse(fs.readFileSync(priceFile(), "utf8")) as PriceList;
      const right = (value: unknown, needed: boolean) => (value === null ? !needed : typeof value === "number" && value >= 0 && value <= MAX_PRICE);
      const models = Object.entries(read.models).filter(([, row]) => Array.isArray(row) && row.length === 5 && row.every((value, at) => right(value, at < 2)));
      if (Number.isFinite(Date.parse(read.at)) && models.length) list = { at: read.at, models: Object.fromEntries(models) };
    } catch {
      // None yet, or damaged. The next one replaces it.
    }
  }
  return list;
}

/** Keeps only what is needed here from the public list. */
export function shortList(data: Record<string, Record<string, unknown>>): PriceList["models"] {
  const million = (value: unknown) => (typeof value === "number" && value >= 0 && value * 1e6 <= MAX_PRICE ? Math.round(value * 1e12) / 1e6 : null);
  const out: PriceList["models"] = {};
  for (const [model, row] of Object.entries(data)) {
    if (model === "sample_spec" || typeof row !== "object" || row === null) continue;
    const [input, output] = [million(row.input_cost_per_token), million(row.output_cost_per_token)];
    if (input === null || output === null) continue;
    out[model.toLowerCase()] = [input, output, million(row.cache_read_input_token_cost), million(row.cache_creation_input_token_cost), million(row.cache_creation_input_token_cost_above_1hr)];
  }
  return out;
}

export function refreshPrices(): Promise<void> {
  triedAt = Date.now();
  return (fetching ??= (async () => {
    try {
      const data = JSON.parse((await download(PRICE_URL, 40_000_000, ["raw.githubusercontent.com"])).toString("utf8")) as Record<string, Record<string, unknown>>;
      const models = shortList(data);
      if (Object.keys(models).length < 50) throw bad("the price list is empty");
      list = { at: new Date().toISOString(), models };
      listAt = priceFile();
      ensureDir(path.dirname(priceFile()));
      writeJson(priceFile(), list);
      priceError = "";
    } catch (err) {
      priceError = err instanceof ApiError ? err.message : "the price list could not be read";
    }
  })().finally(() => (fetching = undefined)));
}

export type PriceFrom = "yours" | "list" | "free" | "none";

/** Your own price first, then the public list under the names a model goes by. */
export function priceOf(provider: string, model: string, own: Record<string, Price>, known: PriceList["models"]): { price?: Price; from: PriceFrom } {
  const id = `${provider}/${model}`;
  if (Object.hasOwn(own, id)) return { price: own[id], from: "yours" };
  if (LOCAL.has(provider)) return { price: { input: 0, output: 0 }, from: "free" };
  const low = model.toLowerCase();
  if (/(:free|-free)$/.test(low)) return { price: { input: 0, output: 0 }, from: "free" };
  const last = low.split("/").pop()!;
  const plain = last.replace(/[-@](20\d{6}|\d{4}-\d{2}-\d{2}|latest)$/, "");
  for (const key of [`${provider.toLowerCase()}/${low}`, low, last, plain, `openrouter/${low}`]) {
    if (!Object.hasOwn(known, key)) continue;
    const [input, output, read, write, writeLong] = known[key];
    return { price: { input, output, read: read ?? undefined, write: write ?? undefined, writeLong: writeLong ?? undefined }, from: "list" };
  }
  return { from: "none" };
}

interface Tokens {
  input: number;
  cached: number;
  written: number;
  writtenLong: number;
  output: number;
}

/** Without a price of its own, cached text counts like new text: better a little too high than too low. */
export function costOf(count: Tokens, price: Price): number {
  const write = price.write ?? price.input;
  return (count.input * price.input + count.cached * (price.read ?? price.input) + count.written * write + count.writtenLong * (price.writeLong ?? write) + count.output * price.output) / 1e6;
}

// ---- reading other tools ----

let reading: { worker: Worker; id: string; done: number; total: number } | undefined;
let lastRead = 0;
let stopped = false;
const failed = new Map<string, number>();

function readTools(): void {
  const sources = Object.entries(settings().sources).filter(([, on]) => on).map(([id]) => id);
  if (reading || !sources.length) return;
  for (const id of sources) allowSource(stats(), id);
  const worker = new Worker(new URL("./stats-worker.ts", import.meta.url), { workerData: { file: openAt, sources } });
  const now = { worker, id: sources[0], done: 0, total: 0 };
  reading = now;
  const over = () => {
    if (reading === now) reading = undefined;
    lastRead = Date.now();
    // Another tool was switched on meanwhile.
    if (!stopped && reading === undefined && Object.entries(settings().sources).some(([id, on]) => on && !sources.includes(id))) readTools();
  };
  worker.on("message", (message: { id: string; done?: number; total?: number; finished?: boolean; failed?: number }) => {
    if (message.finished) failed.set(message.id, message.failed ?? 0);
    else Object.assign(now, { id: message.id, done: message.done, total: message.total });
  });
  worker.on("error", over);
  worker.on("exit", over);
  worker.unref();
}

/** For tests and a clean end. */
export async function stopStats(): Promise<void> {
  stopped = true;
  await reading?.worker.terminate();
  reading = undefined;
  db?.close();
  db = undefined;
}

export async function setSource(id: unknown, on: unknown): Promise<void> {
  if (on !== true) {
    // It may be in the middle of reading just that one. Before the settings are read: they can change while this waits.
    await reading?.worker.terminate();
    reading = undefined;
  }
  const now = settings();
  if (id === "all") {
    for (const source of SOURCES) if (!source.no && source.folders().some((dir) => fs.existsSync(dir))) now.sources[source.id] = on === true;
  } else {
    if (!SOURCES.some((source) => source.id === id && !source.no)) throw bad("there is no such tool to count");
    now.sources[id as string] = on === true;
  }
  now.asked = true;
  if (on !== true) {
    for (const source of SOURCES) if (id === "all" || id === source.id) forgetSource(stats(), source.id);
  }
  save(now);
  lastRead = 0;
  readTools();
}

export function setPrice(provider: unknown, model: unknown, price: unknown): void {
  if (typeof provider !== "string" || typeof model !== "string" || !model || provider.length + model.length > 300) throw bad("'provider' and 'model' are required");
  const now = settings();
  const id = `${provider}/${model}`;
  if (price === null) delete now.prices[id];
  else {
    const row = (price ?? {}) as Record<string, unknown>;
    const read = (key: string, needed: boolean) => {
      const value = row[key];
      if (value === undefined || value === null || value === "") {
        if (needed) throw bad("Give a price for input and for output, in dollars for a million tokens");
        return undefined;
      }
      const number = Number(value);
      if (!Number.isFinite(number) || number < 0 || number > MAX_PRICE) throw bad("A price is a number from 0 to 10,000, in dollars for a million tokens");
      return number;
    };
    now.prices[id] = { input: read("input", true)!, output: read("output", true)!, read: read("read", false) };
  }
  save(now);
}

// ---- the report ----

export interface Sum extends Tokens {
  tokens: number;
  requests: number;
  costUsd: number;
  /** Tokens of models without a known price. They are not in the cost. */
  unpriced: number;
  /** Tokens that were counted by InfaixCode itself, because the provider sent no count. */
  estimated: number;
}

export interface StatRow extends Tokens {
  slot: number;
  source: string;
  provider: string;
  model: string;
  requests: number;
  estimated: number;
}

const empty = (): Sum => ({ input: 0, cached: 0, written: 0, writtenLong: 0, output: 0, tokens: 0, requests: 0, costUsd: 0, unpriced: 0, estimated: 0 });

function put(sum: Sum, row: StatRow, price?: Price): void {
  const tokens = row.input + row.cached + row.written + row.writtenLong + row.output;
  sum.input += row.input;
  sum.cached += row.cached;
  sum.written += row.written;
  sum.writtenLong += row.writtenLong;
  sum.output += row.output;
  sum.tokens += tokens;
  sum.requests += row.requests;
  sum.estimated += row.estimated;
  if (price) sum.costUsd += costOf(row, price);
  else sum.unpriced += tokens;
}

/** A local day as 2026-12-26. */
export function dayOf(ts: number): string {
  const date = new Date(ts);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

const DAY_NAME = /^\d{4}-\d{2}-\d{2}$/;

export interface Ask {
  from?: string;
  to?: string;
  source?: string;
}

export function summarize(rows: StatRow[], ask: Ask, own: Record<string, Price>, known: PriceList["models"], now = Date.now()) {
  const today = new Date(now);
  const start = (days: number) => new Date(today.getFullYear(), today.getMonth(), today.getDate() - days).getTime();
  const weekday = (today.getDay() + 6) % 7; // Monday is the first
  const week = start(weekday);
  const month = new Date(today.getFullYear(), today.getMonth(), 1).getTime();
  const starts = { today: start(0), week, month };
  // The period before, up to the same moment, so half a week is not measured against a whole one.
  const before = { today: start(1), week: start(weekday + 7), month: new Date(today.getFullYear(), today.getMonth() - 1, 1).getTime() };
  const totals = { today: empty(), week: empty(), month: empty(), all: empty() };
  const earlier = { today: 0, week: 0, month: 0 };
  const chosen = empty();
  const days = new Map<string, Sum>();
  const models = new Map<string, Sum & { provider: string; model: string; price?: Price; priceFrom: PriceFrom }>();
  const tools = new Map<string, Sum & { source: string }>();
  const found = new Map<string, ReturnType<typeof priceOf>>();
  const from = ask.from && DAY_NAME.test(ask.from) ? ask.from : "";
  const to = ask.to && DAY_NAME.test(ask.to) ? ask.to : "9999";
  for (const row of rows) {
    if (ask.source && row.source !== ask.source) continue;
    const ts = row.slot * SLOT_MS;
    const id = `${row.provider}/${row.model}`;
    let price = found.get(id);
    if (!price) found.set(id, (price = priceOf(row.provider, row.model, own, known)));
    put(totals.all, row, price.price);
    for (const key of ["today", "week", "month"] as const) {
      if (ts >= starts[key]) put(totals[key], row, price.price);
      else if (ts >= before[key] && ts < before[key] + (now - starts[key])) earlier[key] += row.input + row.cached + row.written + row.writtenLong + row.output;
    }
    const day = dayOf(ts);
    let sum = days.get(day);
    if (!sum) days.set(day, (sum = empty()));
    put(sum, row, price.price);
    if (day < from || day > to) continue;
    put(chosen, row, price.price);
    let model = models.get(id);
    if (!model) models.set(id, (model = { ...empty(), provider: row.provider, model: row.model, price: price.price, priceFrom: price.from }));
    put(model, row, price.price);
    let tool = tools.get(row.source);
    if (!tool) tools.set(row.source, (tool = { ...empty(), source: row.source }));
    put(tool, row, price.price);
  }
  const most = <T extends Sum>(all: Map<string, T>) => [...all.values()].sort((a, b) => b.tokens - a.tokens);
  return { totals, earlier, chosen, days: [...days].map(([day, sum]) => ({ day, ...sum })).sort((a, b) => (a.day < b.day ? -1 : 1)), models: most(models), tools: most(tools) };
}

export interface Track {
  id: string;
  name: string;
  about: string;
  value: number;
  unit: string;
  levels: number[];
}

/** For looking back, not for using more: none counts tokens, money or days in a row. */
export function achievements(all: StatRow[], more: { chats: number; projects: number; skills: number }): Track[] {
  // The offline demo is no model, and a request that was cut off by a crash has no provider.
  const rows = all.filter((row) => row.provider !== "echo" && row.provider !== "unknown");
  const count = (of: (row: StatRow) => string) => new Set(rows.map(of)).size;
  let [input, cached, free] = [0, 0, 0];
  for (const row of rows) {
    input += row.input + row.cached + row.written + row.writtenLong;
    cached += row.cached;
    if (LOCAL.has(row.provider) || /(:free|-free)$/i.test(row.model)) free += row.requests;
  }
  return [
    { id: "days", name: "Regular", about: "Days on which you worked with an agent", value: count((row) => dayOf(row.slot * SLOT_MS)), unit: "days", levels: [1, 7, 30, 100, 365] },
    { id: "tools", name: "Toolbox", about: "Coding tools that are counted here", value: count((row) => row.source), unit: "tools", levels: [1, 2, 3, 4] },
    { id: "models", name: "Curious", about: "Different models you have worked with", value: count((row) => row.model), unit: "models", levels: [1, 5, 15, 40] },
    { id: "providers", name: "Independent", about: "Providers you have used, so no single one can stop you", value: count((row) => row.provider), unit: "providers", levels: [1, 3, 5, 8] },
    { id: "skills", name: "Well read", about: "Different skills your agents have used", value: more.skills, unit: "skills", levels: [1, 5, 15, 40] },
    { id: "projects", name: "Builder", about: "Folders you have worked on in InfaixCode", value: more.projects, unit: "projects", levels: [1, 3, 10, 25] },
    { id: "chats", name: "In conversation", about: "Chats in InfaixCode", value: more.chats, unit: "chats", levels: [1, 25, 100, 500] },
    { id: "cache", name: "Thrifty", about: "How much of what models read came from a cache, which is cheaper", value: input > 0 ? Math.round((cached / input) * 100) : 0, unit: "percent", levels: [25, 50, 75, 90] },
    { id: "free", name: "Free spirit", about: "Requests to free models, or to models on this computer", value: free, unit: "requests", levels: [1, 50, 500, 5000] },
  ];
}

export interface SkillUse {
  source: string;
  name: string;
  uses: number;
  last: string;
  /** The last InfaixCode chats it was used in. */
  chats?: Array<{ id: string; title: string }>;
}

interface Uses {
  /** The last event that was looked at. */
  upTo: string;
  all: Map<string, { uses: number; last: string; sessions: string[] }>;
}
const useOf = new WeakMap<DatabaseSync, Uses>();
const EVENTS = 2000;

/** Which skills were used in InfaixCode: pinned to a message, or loaded by the agent. The events of a year are many, so
 *  each call looks at the new ones for a moment only, and goes on the next time. */
export function ownSkills(engine: DatabaseSync, budgetMs = 60): { skills: SkillUse[]; done: boolean } {
  let known = useOf.get(engine);
  if (!known) useOf.set(engine, (known = { upTo: "", all: new Map() }));
  const until = Date.now() + budgetMs;
  const next = engine.prepare("SELECT MAX(id) AS id FROM (SELECT id FROM events WHERE id > ? ORDER BY id LIMIT ?)");
  const some = engine.prepare(
    `SELECT type, ts, session_id AS session, payload_json AS payload FROM events
     WHERE id > ? AND id <= ? AND ((type = 'tool.requested' AND payload_json LIKE '%"load_skill"%') OR (type = 'message.user' AND payload_json LIKE '%"skills":[%')) ORDER BY id`,
  );
  let done = false;
  while (!done) {
    const to = (next.get(known.upTo, EVENTS) as { id: string | null }).id;
    if (to === null) {
      done = true;
      break;
    }
    for (const row of some.all(known.upTo, to) as Array<{ type: string; ts: string; session: string; payload: string }>) {
      let ids: unknown[] = [];
      try {
        const payload = JSON.parse(row.payload);
        if (row.type === "message.user") ids = Array.isArray(payload.skills) ? payload.skills : [];
        // Its later parts and pages are the same use.
        else if (payload.name === "load_skill" && !(Number(payload.arguments?.part) > 1) && !payload.arguments?.file) ids = [payload.arguments?.id];
      } catch {
        continue;
      }
      for (const id of ids) {
        if (typeof id !== "string" || !id || id.length > 120) continue;
        let use = known.all.get(id);
        if (!use) known.all.set(id, (use = { uses: 0, last: row.ts, sessions: [] }));
        use.uses++;
        use.last = row.ts;
        use.sessions = [row.session, ...use.sessions.filter((session) => session !== row.session)].slice(0, 3);
      }
    }
    known.upTo = to;
    if (Date.now() > until) break;
  }
  const title = engine.prepare("SELECT title FROM sessions WHERE id = ?");
  const skills = [...known.all].map(([name, use]) => ({
    source: "infaixcode",
    name,
    uses: use.uses,
    last: use.last,
    // A chat that was deleted is left out.
    chats: use.sessions.flatMap((id) => {
      const row = title.get(id) as { title: string } | undefined;
      return row ? [{ id, title: row.title ?? "" }] : [];
    }),
  }));
  return { skills, done };
}

/** The days of "today", "week" or "month", or the one day that was picked. */
export function daysOf(period: string, day: string, now = new Date()): Pick<Ask, "from" | "to"> {
  if (DAY_NAME.test(day)) return { from: day, to: day };
  const back = period === "today" ? 0 : period === "week" ? (now.getDay() + 6) % 7 : period === "month" ? now.getDate() - 1 : -1;
  return back < 0 ? {} : { from: dayOf(new Date(now.getFullYear(), now.getMonth(), now.getDate() - back).getTime()) };
}

export async function statsReport(engine: DatabaseSync, gate: () => Promise<GateRow[]>, ask: Ask) {
  const now = settings();
  if (Date.now() - lastRead > 60_000) readTools();
  const listed = prices();
  // Once in ten minutes at most, also when it fails.
  if ((!listed || Date.now() - Date.parse(listed.at) > DAY) && Date.now() - triedAt > 600_000) void refreshPrices();
  let gateError = "";
  const own = await gate().catch((err: Error) => {
    gateError = err.message;
    return [] as GateRow[];
  });
  const rows: StatRow[] = own.map((row) => ({ slot: row.slot, source: "infaixcode", provider: row.provider || "unknown", model: row.model || "unknown", requests: row.requests, input: Math.max(0, row.input - row.cached), cached: Math.min(row.cached, row.input), written: 0, writtenLong: 0, output: row.output, estimated: row.estimated }));
  const others = stats().prepare("SELECT slot, source, provider, model, requests, input, cached, written, written_long AS writtenLong, output, 0 AS estimated FROM counts").all() as unknown as StatRow[];
  for (const row of others) if (now.sources[row.source]) rows.push(row);
  const mine = ownSkills(engine);
  const skills = [...mine.skills, ...(stats().prepare("SELECT source, name, uses, last FROM skills").all() as unknown as Array<{ source: string; name: string; uses: number; last: number }>).filter((row) => now.sources[row.source]).map((row) => ({ ...row, last: new Date(row.last).toISOString() }))].sort((a, b) => b.uses - a.uses);
  const known = listed?.models ?? {};
  const report = summarize(rows, ask, now.prices, known);
  const one = (sql: string) => (engine.prepare(sql).get() as { n: number }).n;
  const totals = new Map<string, number>();
  for (const row of rows) totals.set(row.source, (totals.get(row.source) ?? 0) + row.input + row.cached + row.written + row.writtenLong + row.output);
  return {
    ...report,
    today: dayOf(Date.now()),
    asked: now.asked,
    sources: [
      { id: "infaixcode", name: "InfaixCode", state: gateError ? "failed" : "on", note: gateError || "Exact when the provider sends a count, otherwise estimated from the text. Other agents that run inside InfaixCode are counted from their own records.", tokens: totals.get("infaixcode") ?? 0 },
      ...SOURCES.map((source) => {
        const there = source.folders().some((dir) => fs.existsSync(dir));
        const missed = failed.get(source.id) ?? 0;
        return { id: source.id, name: source.name, state: !there ? "missing" : source.no ? "unsupported" : now.sources[source.id] ? "on" : "off", note: source.no ?? `${source.note}${missed ? ` ${missed} files could not be read just now.` : ""}`, tokens: totals.get(source.id) ?? 0 };
      }),
    ],
    reading: reading ? { source: reading.id, done: reading.done, total: reading.total } : null,
    prices: { name: PRICE_NAME, at: listed?.at ?? "", error: priceError, loading: Boolean(fetching), own: Object.keys(now.prices).length },
    skills: skills.slice(0, 300),
    skillsDone: mine.done,
    achievements: achievements(rows, { chats: one("SELECT COUNT(DISTINCT session_id) AS n FROM events WHERE type = 'message.user'"), projects: one("SELECT COUNT(DISTINCT project_id) AS n FROM sessions WHERE project_id IS NOT NULL"), skills: new Set(skills.map((skill) => skill.name)).size }),
  };
}

export function readAgain(): void {
  lastRead = 0;
  readTools();
}
