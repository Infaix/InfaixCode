// Models that run on this computer, through LM Studio or Ollama: finding the app, enough room for a conversation,
// and downloads. Everything here is free, and only ever talks to the address of that app and to Hugging Face.
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import type { DatabaseSync } from "node:sqlite";
import { ApiError, ErrorCodes } from "#contracts";
import { localProgram, randomToken, waitFor } from "#platform";
import { DEFAULT_BASE_URLS, isNearby } from "./providers.ts";
import type { AccountContext } from "./providers.ts";
import { addProvider, listProviders } from "./registry.ts";

export type LocalKind = "lmstudio" | "ollama";
export const LOCAL_APPS: Record<LocalKind, { name: string; link: string }> = {
  lmstudio: { name: "LM Studio", link: "https://lmstudio.ai/download" },
  ollama: { name: "Ollama", link: "https://ollama.com/download" },
};

/** Tokens a local model gets. More would fit more files, but this memory comes on top of the model's own size. */
export const ROOM = 32_768;
/** With less, the agent's own instructions and tools leave nothing for the work. */
const LEAST_ROOM = 12_000;

export function isLocalKind(kind: string): kind is LocalKind {
  return Object.hasOwn(LOCAL_APPS, kind);
}

const root = (baseUrl: string) => baseUrl.replace(/\/+$/, "").replace(/\/v1$/, "");

async function ask(url: string, init: { method?: string; body?: unknown; signal?: AbortSignal; timeoutMs?: number } = {}): Promise<any> {
  const limit = AbortSignal.timeout(init.timeoutMs ?? 5_000);
  const response = await fetch(url, {
    method: init.method ?? (init.body === undefined ? "GET" : "POST"),
    headers: { "content-type": "application/json" },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
    signal: init.signal ? AbortSignal.any([init.signal, limit]) : limit,
    redirect: "error",
  });
  const text = await response.text();
  if (!response.ok) throw new Error(ownError(text) || `it answered ${response.status}`);
  return JSON.parse(text);
}

function ownError(text: string): string {
  try {
    const { error } = JSON.parse(text);
    return String(typeof error === "string" ? error : (error?.message ?? "")).slice(0, 300);
  } catch {
    return text.slice(0, 200);
  }
}

// ---------- LM Studio ----------

export interface LmModel {
  type?: string;
  key: string;
  max_context_length?: number;
  capabilities?: { trained_for_tool_use?: boolean; vision?: boolean; reasoning?: { allowed_options?: unknown; default?: unknown } };
  loaded_instances?: Array<{ id: string; config?: { context_length?: number } }>;
}

export async function lmModels(baseUrl: string, signal?: AbortSignal): Promise<LmModel[]> {
  const body = await ask(`${root(baseUrl)}/api/v1/models`, { signal });
  // "vlm" is a language model that also reads pictures: it is listed like the others.
  return (Array.isArray(body.models) ? body.models : []).filter((row: any) => typeof row?.key === "string" && (row.type === "llm" || row.type === "vlm"));
}

/** LM Studio says a model reads pictures with `capabilities.vision`, or by the type "vlm". Undefined when it does not say. */
export function lmSees(row: LmModel): boolean | undefined {
  if (row.type === "vlm") return true;
  const vision = row.capabilities?.vision;
  return typeof vision === "boolean" ? vision : undefined;
}

function mostRoom(row: LmModel | undefined): { id: string; tokens: number } | undefined {
  const loaded = (row?.loaded_instances ?? []).map((one) => ({ id: one.id, tokens: Number(one.config?.context_length) || 0 }));
  return loaded.sort((a, b) => b.tokens - a.tokens)[0];
}

const roomOf = (max: number | undefined) => Math.min(ROOM, max || ROOM);

/** What a listed model can hold: as it is loaded now, or as this app would load it. */
export function lmRoom(row: LmModel | undefined): number {
  return mostRoom(row)?.tokens || roomOf(row?.max_context_length);
}

// ---------- room for a conversation ----------

interface Ready {
  /** The name to ask for, which can differ from the listed one. */
  model: string;
  tokens?: number;
}

const working = new Map<string, Promise<Ready>>();
/** Models this app loaded in LM Studio, by address. Yours are never unloaded. */
const loadedByUs = new Map<string, { model: string; id: string }>();
const inUse = new Map<string, number>();

/** The size to plan a conversation for. Loads nothing. */
export async function localRoom(kind: string, baseUrl: string, model: string): Promise<number | undefined> {
  if (!isLocalKind(kind) || !isNearby(baseUrl)) return undefined;
  try {
    if (kind === "lmstudio") return lmRoom((await lmModels(baseUrl)).find((row) => row.key === model));
    return (await ollamaVariant(baseUrl, model, false)).tokens;
  } catch {
    return undefined;
  }
}

/** Makes sure the model is loaded with enough room, and says which name to ask for. Call `done` after the request. */
export async function readyLocal(account: AccountContext, model: string, signal: AbortSignal): Promise<Ready & { done: () => void }> {
  const at = `${account.kind} ${account.baseUrl} ${model}`;
  if (!isLocalKind(account.kind) || !isNearby(account.baseUrl)) return { model, done: () => undefined };
  inUse.set(at, (inUse.get(at) ?? 0) + 1);
  const done = () => void inUse.set(at, Math.max(0, (inUse.get(at) ?? 1) - 1));
  try {
    // Several subagents can start at once: they share one load.
    let job = working.get(at);
    if (!job) {
      job = (account.kind === "lmstudio" ? inTurn(account.baseUrl, () => loadLm(account.baseUrl, model)) : ollamaVariant(account.baseUrl, model, true)).finally(() => working.delete(at));
      working.set(at, job);
    }
    const stopped = new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    return { ...(await Promise.race([job, stopped])), done };
  } catch (err) {
    done();
    if (signal.aborted || err instanceof ApiError) throw err;
    const reason = err instanceof Error && !/fetch failed/.test(err.message) ? `: ${err.message}` : ". Is it running?";
    throw new ApiError(ErrorCodes.PROVIDER_ERROR, `${LOCAL_APPS[account.kind].name} could not get ${model} ready${reason}`, 502, { why: "down" });
  }
}

/** One load or unload at a time, or a model could be taken away between finding it and asking it. */
const queue = new Map<string, Promise<unknown>>();
function inTurn<T>(baseUrl: string, job: () => Promise<T>): Promise<T> {
  const next = (queue.get(baseUrl) ?? Promise.resolve()).then(job, job);
  queue.set(baseUrl, next.catch(() => undefined));
  return next;
}

async function loadLm(baseUrl: string, model: string): Promise<Ready> {
  const rows = await lmModels(baseUrl);
  const row = rows.find((one) => one.key === model);
  if (!row) throw new ApiError(ErrorCodes.PROVIDER_ERROR, `LM Studio no longer has ${model}`, 502, { why: "gone" });
  const loaded = mostRoom(row);
  if (loaded) {
    if (loaded.tokens && loaded.tokens < LEAST_ROOM && loaded.tokens < (row.max_context_length ?? Infinity)) {
      throw new ApiError(ErrorCodes.PROVIDER_ERROR, `${model} is loaded in LM Studio with room for only ${loaded.tokens} tokens, and an agent needs more. Eject it there and send again: it is then loaded with enough`, 502, { why: "down" });
    }
    return { model: loaded.id, tokens: loaded.tokens || undefined };
  }
  // Two big models rarely fit at once, so the last one this app loaded makes way, unless it is answering somebody.
  const last = loadedByUs.get(baseUrl);
  if (last && !inUse.get(`lmstudio ${baseUrl} ${last.model}`)) {
    loadedByUs.delete(baseUrl);
    await ask(`${root(baseUrl)}/api/v1/models/unload`, { body: { instance_id: last.id }, timeoutMs: 30_000 }).catch(() => undefined);
  }
  const tokens = roomOf(row.max_context_length);
  const body = await ask(`${root(baseUrl)}/api/v1/models/load`, { body: { model, context_length: tokens }, timeoutMs: 280_000 });
  const id = typeof body.instance_id === "string" ? body.instance_id : model;
  loadedByUs.set(baseUrl, { model, id });
  return { model: id, tokens };
}

const VARIANT = "infaix-room/";
export const isVariant = (name: string) => name.startsWith(VARIANT);

function variantOf(model: string): string {
  const plain = model.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^[^a-z0-9]+/, "").slice(-50);
  return `${VARIANT}${plain}-${createHash("sha256").update(model).digest("hex").slice(0, 6)}`;
}

/** Ollama also lists models that run on its own servers. Those are neither free nor private. */
export function runsElsewhere(row: { name?: string; remote_host?: unknown; remote_model?: unknown }): boolean {
  return Boolean(row.remote_host || row.remote_model) || /[:-]cloud$/i.test(row.name ?? "");
}

/** A variant keeps the file of its model on the disk, so it goes when that model is gone. */
export async function tidyVariants(baseUrl: string, names: string[]): Promise<void> {
  const wanted = new Set(names.filter((name) => !isVariant(name)).map((name) => variantOf(name)));
  for (const name of names.filter((one) => isVariant(one) && !wanted.has(one.replace(/:latest$/, "")))) {
    await ask(`${root(baseUrl)}/api/delete`, { method: "DELETE", body: { model: name } }).catch(() => undefined);
  }
}

const roomIn = (info: any) => Number(/^num_ctx\s+(\d+)/m.exec(String(info?.parameters ?? ""))?.[1]) || undefined;

/**
 * Ollama gives a model as little as 4,096 tokens on most graphics cards, cuts off the rest without a word, and takes no
 * size on the address chat goes to. A variant of the model that shares its file and only sets the size gets around that.
 */
async function ollamaVariant(baseUrl: string, model: string, make: boolean): Promise<Ready> {
  let info: any;
  if (runsElsewhere({ name: model })) return { model };
  try {
    info = await ask(`${root(baseUrl)}/api/show`, { body: { model } });
  } catch (err) {
    if (/fetch failed/.test(String(err))) throw err;
    return { model };
  }
  // Something that only looks like Ollama is used as it is.
  if (typeof info?.model_info !== "object") return { model };
  const own = roomIn(info);
  if (own) return { model, tokens: own };
  const sizes = Object.entries(info.model_info ?? {}).filter(([key]) => key.endsWith(".context_length"));
  const want = roomOf(Number(sizes[0]?.[1]) || undefined);
  const running = await ask(`${root(baseUrl)}/api/ps`).catch(() => ({}));
  const now = (Array.isArray(running.models) ? running.models : []).find((row: any) => row?.name === model || row?.model === model);
  if (Number(now?.context_length) >= want) return { model, tokens: Number(now.context_length) };
  const name = variantOf(model);
  // Checked by the model it was made from, so an updated one is followed.
  const made = make ? await ask(`${root(baseUrl)}/api/show`, { body: { model: name } }).catch(() => undefined) : undefined;
  const current = made && roomIn(made) === want && made.modified_at && info.modified_at && Date.parse(made.modified_at) >= Date.parse(info.modified_at);
  if (make && !current) await ask(`${root(baseUrl)}/api/create`, { body: { model: name, from: model, parameters: { num_ctx: want }, stream: false }, timeoutMs: 60_000 });
  return { model: name, tokens: want };
}

// ---------- the apps ----------

export interface Pick {
  id: string;
  name: string;
  /** Bytes to download. */
  size: number;
  about: string;
  repo?: string;
  quant?: string;
  /** A name in Ollama's own library, when that is the better source. */
  ollama?: string;
  only?: LocalKind;
}

/** Sizes and licences read from Hugging Face and Ollama on 2026-12-24. All of them may be used commercially. */
export const PICKS: Pick[] = [
  { id: "qwen25-coder-1.5b", name: "Qwen2.5 Coder 1.5B", size: 986_000_000, about: "For suggestions while you type. Not for agents.", ollama: "qwen2.5-coder:1.5b", only: "ollama" },
  { id: "iteracoder-2b", name: "IteraCoder 2B v2", size: 1_322_981_536, about: "Very small and quick. Fine for short questions and simple steps, weak at real coding.", repo: "IteraCompute/IteraCoder-2B-v2-GGUF", quant: "Q4_K_M" },
  { id: "qwen35-4b", name: "Qwen3.5 4B", size: 2_710_000_000, about: "Small all-rounder for a laptop.", repo: "lmstudio-community/Qwen3.5-4B-GGUF", quant: "Q4_K_M" },
  { id: "iteracoder-9b", name: "IteraCoder 9B v2", size: 5_830_000_000, about: "Made for coding and tools. A good first try with 8 GB of graphics memory or more.", repo: "IteraCompute/IteraCoder-9B-v2-GGUF", quant: "Q4_K_M" },
  { id: "qwen35-9b", name: "Qwen3.5 9B", size: 5_630_000_000, about: "All-rounder of the same size.", repo: "lmstudio-community/Qwen3.5-9B-GGUF", quant: "Q4_K_M" },
  { id: "gemma4-12b", name: "Gemma 4 12B", size: 6_980_000_000, about: "Google's mid-size model. Wants about 12 GB of graphics memory.", repo: "lmstudio-community/gemma-4-12B-it-QAT-GGUF", quant: "Q4_0" },
  { id: "gpt-oss-20b", name: "gpt-oss 20B", size: 12_110_000_000, about: "OpenAI's open model. Wants about 16 GB of graphics memory.", repo: "lmstudio-community/gpt-oss-20b-GGUF", quant: "MXFP4", ollama: "gpt-oss:20b" },
];

function addressOf(db: DatabaseSync, kind: LocalKind): { baseUrl: string; id?: string } {
  const row = listProviders(db).find((one) => one.kind === kind && isNearby(one.base_url));
  return row ? { baseUrl: row.base_url, id: row.id } : { baseUrl: DEFAULT_BASE_URLS[kind] };
}

/** The names the app has, or undefined when it does not answer. */
async function namesIn(kind: LocalKind, baseUrl: string): Promise<string[] | undefined> {
  try {
    if (kind === "lmstudio") return (await lmModels(baseUrl)).map((row) => row.key);
    const body = await ask(`${root(baseUrl)}/api/tags`, { timeoutMs: 3_000 });
    return Array.isArray(body.models) ? body.models.filter((row: any) => row && !runsElsewhere(row)).map((row: any) => String(row.name ?? "")).filter((name: string) => name && !isVariant(name)) : undefined;
  } catch {
    return undefined;
  }
}

function sourceFor(kind: LocalKind, pick: Pick): string {
  return kind === "ollama" ? (pick.ollama ?? `hf.co/${pick.repo}:${pick.quant}`) : `https://huggingface.co/${pick.repo}`;
}

function has(kind: LocalKind, names: string[], pick: Pick): boolean {
  if (pick.only && pick.only !== kind) return false;
  const wanted = kind === "ollama" ? sourceFor(kind, pick).toLowerCase() : String(pick.repo).split("/")[1].replace(/-gguf$/i, "").toLowerCase();
  return names.some((name) => (kind === "ollama" ? name.toLowerCase() === wanted : name.toLowerCase().split("/").pop()!.split("@")[0] === wanted));
}

export async function localView(db: DatabaseSync) {
  const kinds = Object.keys(LOCAL_APPS) as LocalKind[];
  const found = await Promise.all(kinds.map(async (kind) => ({ kind, ...addressOf(db, kind), names: await namesIn(kind, addressOf(db, kind).baseUrl) })));
  return {
    apps: found.map(({ kind, id, names }) => ({ kind, ...LOCAL_APPS[kind], running: names !== undefined, connected: id !== undefined, installed: names !== undefined || localProgram(kind) !== undefined, models: names?.length ?? 0 })),
    picks: PICKS.map(({ id, name, size, about, only }) => ({ id, name, size, about, only, in: found.filter((app) => app.names && has(app.kind, app.names, PICKS.find((pick) => pick.id === id)!)).map((app) => app.kind) })),
    jobs: [...jobs.values()].map(({ stop: _stop, ...job }) => job),
  };
}

/** What an app we start gets from our environment: its own settings and the system's, never our tokens or anyone's keys. */
export function appEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !/^INFAIX_|KEY|TOKEN|SECRET|PASS|CREDENTIAL|AUTH/i.test(name)));
}

/** Starts the app when it is installed but not running, and adds it. The caller reads its models. */
export async function connectLocal(db: DatabaseSync, kind: LocalKind): Promise<string> {
  const { baseUrl, id } = addressOf(db, kind);
  const { name } = LOCAL_APPS[kind];
  if (!(await namesIn(kind, baseUrl))) {
    const program = localProgram(kind);
    if (!program) throw new ApiError(ErrorCodes.NOT_FOUND, `${name} is not on this computer yet`, 404);
    // Stays when this app closes, like one you started yourself.
    const child = spawn(program, kind === "ollama" ? ["serve"] : ["server", "start"], { env: appEnv(), detached: true, stdio: "ignore", windowsHide: true });
    child.on("error", () => undefined);
    child.unref();
    if (!(await waitFor(async () => (await namesIn(kind, baseUrl)) !== undefined, 40_000, 700))) {
      throw new ApiError(ErrorCodes.PROVIDER_ERROR, kind === "lmstudio" ? "LM Studio did not start its server. Open it, go to Developer and switch the server on" : "Ollama did not start. Open it yourself, then connect again", 502);
    }
  }
  return id ?? addProvider(db, { kind, name: kind, baseUrl }).id;
}

// ---------- downloads ----------

interface Job {
  id: string;
  kind: LocalKind;
  model: string;
  quant: string;
  name: string;
  state: "running" | "done" | "failed" | "stopped";
  done: number;
  total: number;
  error?: string;
  /** Ollama stops when nobody listens. LM Studio has no way to stop from outside. */
  canStop: boolean;
  stop?: () => void;
}
const jobs = new Map<string, Job>();

const NAME = /^[A-Za-z0-9][\w.-]*\/[A-Za-z0-9][\w.-]*$/;

/** A model page on Hugging Face as the user typed it: a link, or owner/name, perhaps with ":Q4_K_M". */
export function readRepo(text: string): { repo: string; quant?: string } | undefined {
  const cut = text.trim().replace(/^(https?:\/\/)?(www\.)?(huggingface\.co|hf\.co)\//i, "").replace(/[?#].*$/, "").replace(/\/+$/, "");
  const [name, quant] = cut.split(":");
  const repo = name.split("/").slice(0, 2).join("/");
  return NAME.test(repo) && (quant === undefined || /^[\w.-]{1,40}$/.test(quant)) ? { repo, quant } : undefined;
}

const QUANT = /(?:^|[-_.])((?:UD-)?I?Q\d[\w]*|MXFP4|BF16|F16)\.gguf$/i;

/** The versions of a model that can be downloaded, smallest first. */
export async function lookUp(text: string): Promise<{ repo: string; files: Array<{ quant: string; size: number }>; best: string }> {
  const asked = readRepo(text);
  if (!asked) throw new ApiError(ErrorCodes.BAD_REQUEST, "Paste a link from huggingface.co, or a name such as IteraCompute/IteraCoder-9B-v2-GGUF");
  let info: any;
  try {
    info = await ask(`https://huggingface.co/api/models/${asked.repo}?blobs=true`, { timeoutMs: 15_000 });
  } catch {
    throw new ApiError(ErrorCodes.NOT_FOUND, `Hugging Face does not show a model called ${asked.repo}`, 404);
  }
  const sizes = new Map<string, number>();
  for (const file of Array.isArray(info.siblings) ? info.siblings : []) {
    const quant = QUANT.exec(String(file?.rfilename ?? ""))?.[1];
    if (quant && !/mmproj/i.test(file.rfilename)) sizes.set(quant, (sizes.get(quant) ?? 0) + (Number(file.size) || 0));
  }
  const files = [...sizes].map(([quant, size]) => ({ quant, size })).sort((a, b) => a.size - b.size);
  if (!files.length) throw new ApiError(ErrorCodes.BAD_REQUEST, `${asked.repo} has no GGUF file, which is the kind LM Studio and Ollama run. Look for a version with GGUF in its name`);
  const like = (wanted: string) => files.find((file) => file.quant.toUpperCase() === wanted.toUpperCase())?.quant;
  return { repo: asked.repo, files, best: (asked.quant && like(asked.quant)) || like("Q4_K_M") || files[Math.floor((files.length - 1) / 2)].quant };
}

/** `pick` is the id of a recommended model; otherwise `repo` and `quant` come from `lookUp`. */
export async function download(db: DatabaseSync, input: { kind: string; pick?: unknown; repo?: unknown; quant?: unknown }, finished: (kind: LocalKind) => void): Promise<{ id: string }> {
  const { kind } = input;
  if (!isLocalKind(kind)) throw new ApiError(ErrorCodes.BAD_REQUEST, "choose LM Studio or Ollama");
  let pick = PICKS.find((one) => one.id === input.pick);
  if (!pick) {
    const asked = readRepo(`${String(input.repo ?? "")}:${String(input.quant ?? "")}`);
    if (!asked?.quant) throw new ApiError(ErrorCodes.BAD_REQUEST, "that is not a model to download");
    pick = { id: "", name: `${asked.repo.split("/")[1]} ${asked.quant}`, size: 0, about: "", repo: asked.repo, quant: asked.quant };
  }
  if (pick.only && pick.only !== kind) throw new ApiError(ErrorCodes.BAD_REQUEST, `${pick.name} works with ${LOCAL_APPS[pick.only].name} only`);
  const { baseUrl } = addressOf(db, kind);
  if (!(await namesIn(kind, baseUrl))) throw new ApiError(ErrorCodes.PROVIDER_ERROR, `${LOCAL_APPS[kind].name} is not running. Connect it first`, 502);
  const model = sourceFor(kind, pick);
  const same = [...jobs.values()].find((job) => job.kind === kind && job.model === model && job.quant === String(pick.quant) && job.state === "running");
  if (same) return { id: same.id };
  const stop = new AbortController();
  const job: Job = { id: randomToken(8), kind, model, quant: String(pick.quant), name: pick.name, state: "running", done: 0, total: pick.size, canStop: kind === "ollama", stop: () => stop.abort() };
  for (const old of [...jobs.values()].filter((one) => one.state !== "running" && one.name === job.name)) jobs.delete(old.id);
  jobs.set(job.id, job);
  void (kind === "ollama" ? pullOllama(baseUrl, job, stop.signal) : pullLm(baseUrl, job, String(pick.quant)))
    .then(() => {
      job.state = "done";
      job.done = job.total;
      finished(kind);
    })
    .catch((err) => {
      job.state = stop.signal.aborted ? "stopped" : "failed";
      job.error = stop.signal.aborted ? undefined : String(err instanceof Error ? err.message : err).slice(0, 300);
    });
  return { id: job.id };
}

export function stopDownload(id: string): void {
  const job = jobs.get(id);
  if (!job) throw new ApiError(ErrorCodes.NOT_FOUND, "that download is gone", 404);
  if (job.state !== "running") return void jobs.delete(id);
  if (!job.canStop) throw new ApiError(ErrorCodes.CONFLICT, "LM Studio downloads by itself. Stop it there, under Downloads", 409);
  job.stop?.();
}

async function pullOllama(baseUrl: string, job: Job, signal: AbortSignal): Promise<void> {
  const response = await fetch(`${root(baseUrl)}/api/pull`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: job.model }), signal, redirect: "error" });
  if (!response.ok || !response.body) throw new Error(ownError(await response.text()) || `Ollama answered ${response.status}`);
  const parts = new Map<string, [number, number]>();
  let rest = "";
  let last = "";
  const decoder = new TextDecoder();
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    rest += decoder.decode(chunk, { stream: true });
    const lines = rest.split("\n");
    rest = lines.pop()!.slice(-10_000);
    for (const line of lines) {
      if (!line.trim()) continue;
      const row = JSON.parse(line);
      if (row.error) throw new Error(String(row.error));
      last = String(row.status ?? last);
      if (typeof row.digest === "string" && Number(row.total)) parts.set(row.digest, [Number(row.completed) || 0, Number(row.total)]);
      const sum = (at: 0 | 1) => [...parts.values()].reduce((all, part) => all + part[at], 0);
      if (parts.size) [job.done, job.total] = [sum(0), Math.max(sum(1), job.total)];
    }
  }
  if (rest.trim()) last = String(JSON.parse(rest).status ?? last);
  if (last !== "success") throw new Error("The download broke off. Start it again and it goes on where it was");
}

const STALLED_MS = 30 * 60_000;

async function pullLm(baseUrl: string, job: Job, quant: string): Promise<void> {
  let row = await ask(`${root(baseUrl)}/api/v1/models/download`, { body: { model: job.model, quantization: quant }, timeoutMs: 60_000 });
  let missed = 0;
  let moved = Date.now();
  while (row.status === "downloading" || row.status === "paused") {
    if (Number(row.total_size_bytes)) job.total = Number(row.total_size_bytes);
    const done = Number(row.downloaded_bytes) || 0;
    if (done !== job.done) [job.done, moved] = [done, Date.now()];
    // Paused or stuck there: this app stops watching, and the download itself is untouched.
    if (Date.now() - moved > STALLED_MS) throw new Error("It has not moved for half an hour. See Downloads in LM Studio");
    await new Promise((resolve) => setTimeout(resolve, 1_000).unref());
    try {
      row = await ask(`${root(baseUrl)}/api/v1/models/download/status/${encodeURIComponent(String(row.job_id))}`);
      missed = 0;
    } catch (err) {
      if (++missed > 20) throw err;
    }
  }
  if (row.status !== "completed" && row.status !== "already_downloaded") throw new Error("LM Studio could not finish the download. See Downloads there");
}
