// Speech models for voice input: which there are, which you have, and getting one. The engine (transcribe.cpp, MIT) and
// the models come from fixed addresses with a known checksum. Nothing here runs them: the desktop app does.
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import { dataPath, ensureDir, platformName } from "#platform";
import { ApiError, ErrorCodes } from "#contracts";

interface Model {
  id: string;
  name: string;
  about: string;
  languages: string;
  /** Wrong words in 100 on LibriSpeech test-clean, as published by transcribe.cpp for this file or a larger one. */
  wrong: number;
  license: string;
  /** From huggingface.co/handy-computer. */
  repo: string;
  commit: string;
  file: string;
  size: number;
  sha256: string;
}

export const MODELS: Model[] = [
  { id: "parakeet-ultra", name: "Parakeet Ultra", about: "The best choice for most people. Writes full stops and capitals, fast also without a graphics card.", languages: "25 European languages, found by itself", wrong: 1.8, license: "CC-BY-4.0", repo: "parakeet-ultra-gguf", commit: "a1539be1b849ea7463b88343e5277b373d0c4ea9", file: "parakeet-ultra-Q8_0.gguf", size: 740363168, sha256: "007a59761e9258779f189df396b50d12b83bb5b79e66df4b955c230d2f2a0a59" },
  { id: "whisper-turbo", name: "Whisper Large v3 Turbo", about: "For languages that Parakeet does not know. Slow without a graphics card.", languages: "100 languages", wrong: 2.0, license: "MIT", repo: "whisper-large-v3-turbo-gguf", commit: "18ada752005f5fddef499256f9a458d0b37a203a", file: "whisper-large-v3-turbo-Q5_K_M.gguf", size: 619628096, sha256: "06fc9923c09fb3ae878ea12c34d1be3ed18fad039ab14b4b045c7b6c40af56b2" },
  { id: "whisper-small-en", name: "Whisper Small", about: "Middle size, English only.", languages: "English", wrong: 3.1, license: "Apache-2.0", repo: "whisper-small.en-gguf", commit: "ab86448a84fcc15a96a9a2216d93a8dac8427da3", file: "whisper-small.en-Q8_0.gguf", size: 269674144, sha256: "9614e6b7fda2d26018e4f268aece8ca25a83296ea0b534169a585b740bfd71ef" },
  { id: "moonshine-base", name: "Moonshine Base", about: "The smallest one, for slow computers.", languages: "English", wrong: 3.3, license: "MIT", repo: "moonshine-base-gguf", commit: "124f8cf8d3c1c56ad0f6ebc44aaafc0622e62d97", file: "moonshine-base-Q8_0.gguf", size: 77476480, sha256: "7f0027dfd857d310b63a85ef57cadf183da712cc374f85a648f8bc18aaa2efc8" },
];

const VERSION = "0.6.0";
interface Package { name: string; size: number; sha256: string }
const ENGINES: Record<string, Package> = {
  "win32-x64": { name: "windows-x86_64-cpu-vulkan", size: 18_000_000, sha256: "d30604227513b5b6545544940806379b5d4e2349efd47265d4db6611cdab453f" },
  "darwin-arm64": { name: "macos-arm64-metal", size: 2_800_000, sha256: "fd0449374270bf29e38669dbb503d9ab646b0ee6f04a6fff208f2e76c41bde2a" },
  "darwin-x64": { name: "macos-x86_64-cpu", size: 1_900_000, sha256: "0b5382a82b973c6d2bed58a6fb309af0eb863fc3296a220d5f548dc2c7c3967f" },
  "linux-x64": { name: "linux-x86_64-cpu-vulkan", size: 22_600_000, sha256: "6c5825c73f98f7413c66450fabb31e9c3213434f9491356aa78e09ea8964da6d" },
  "linux-arm64": { name: "linux-aarch64-cpu-vulkan", size: 18_300_000, sha256: "22f68478b923c78cb3a9bd2e7a014dc3f978397db81cffc379d47c53299184f4" },
};
const HOSTS = ["huggingface.co", "hf.co", "github.com", "githubusercontent.com"];
const LIBRARIES = ["transcribe.dll", "libtranscribe.dylib", "libtranscribe.so"];

const bad = (text: string, status = 400) => new ApiError(ErrorCodes.BAD_REQUEST, text, status);
const folder = (...parts: string[]) => dataPath("voice", ...parts);
const isFile = (file: string, size?: number) => {
  const stat = fs.statSync(file, { throwIfNoEntry: false });
  return Boolean(stat?.isFile()) && (size === undefined || stat!.size === size);
};

function engineFolder(): string | undefined {
  const own = [process.env.INFAIX_VOICE_ENGINE, folder(`engine-${VERSION}`)].filter((dir): dir is string => Boolean(dir));
  return own.find((dir) => LIBRARIES.some((name) => isFile(path.join(dir, name))));
}

/** Where Handy and other tools keep models from Hugging Face. Only looked at: nothing there is changed. */
function shared(model: Model): string | undefined {
  const hub = process.env.HF_HUB_CACHE ?? path.join(process.env.HF_HOME ?? path.join(os.homedir(), ".cache/huggingface"), "hub");
  const dir = path.join(hub, `models--handy-computer--${model.repo}`, "snapshots");
  try {
    return fs.readdirSync(dir).map((name) => path.join(dir, name, model.file)).find((file) => isFile(file, model.size));
  } catch {
    return undefined;
  }
}

function where(model: Model): { path: string; mine: boolean } | undefined {
  const own = folder("models", model.file);
  if (isFile(own, model.size)) return { path: own, mine: true };
  const other = shared(model);
  return other ? { path: other, mine: false } : undefined;
}

interface Job { id: string; done: number; total: number; state: "running" | "failed"; error: string; stop: AbortController }
const jobs = new Map<string, Job>();

export function listVoice() {
  const engine = engineFolder();
  const pack = ENGINES[platformName()];
  return {
    engine: { path: engine ?? "", size: engine || !pack ? 0 : pack.size, works: Boolean(engine || pack) },
    models: MODELS.map((model) => {
      const found = where(model);
      const job = jobs.get(model.id);
      const { id, name, about, languages, wrong, license, size } = model;
      return { id, name, about, languages, wrong, license, size, path: found?.path ?? "", mine: found?.mine ?? false, from: `huggingface.co/handy-computer/${model.repo}`, ...(job ? { job: { done: job.done, total: job.total, state: job.state, error: job.error } } : {}) };
    }),
  };
}

const find = (id: unknown): Model => {
  const model = MODELS.find((one) => one.id === id);
  if (!model) throw bad("that speech model is not on the list", 404);
  return model;
};

/** Downloads to `file`, going on where an earlier try stopped, and keeps it only if it is exactly what was expected. */
export async function fetchFile(url: string, file: string, want: { size?: number; sha256: string }, on: (bytes: number) => void, signal: AbortSignal, hosts = HOSTS): Promise<void> {
  ensureDir(path.dirname(file));
  const part = `${file}.part`;
  let have = fs.statSync(part, { throwIfNoEntry: false })?.size ?? 0;
  if (want.size !== undefined && have >= want.size) have = 0;
  let target = new URL(url);
  let response: Response | undefined;
  for (let hop = 0; hop < 6 && !response; hop++) {
    const local = target.hostname === "127.0.0.1" && hosts.includes("127.0.0.1");
    if (!local && (target.protocol !== "https:" || !hosts.some((host) => target.hostname === host || target.hostname.endsWith(`.${host}`)))) throw bad(`the download pointed to an unexpected address: ${target.hostname}`, 502);
    const answer = await fetch(target, { redirect: "manual", signal, headers: { "user-agent": "speech-model-client", ...(have ? { range: `bytes=${have}-` } : {}) } });
    if (answer.status >= 300 && answer.status < 400) target = new URL(answer.headers.get("location") ?? "", target);
    else response = answer;
  }
  if (!response) throw bad("too many redirects", 502);
  if (!response.ok || !response.body) throw bad(`${target.hostname} answered ${response.status}`, 502);
  if (response.status !== 206) have = 0;
  const hash = createHash("sha256");
  if (have) for await (const chunk of fs.createReadStream(part, { end: have - 1 })) hash.update(chunk as Buffer);
  const out = fs.openSync(part, have ? "r+" : "w");
  try {
    // A connection that sends nothing for a minute is over. What came so far is kept.
    const reader = response.body.getReader();
    for (;;) {
      let timer: NodeJS.Timeout | undefined;
      const late = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(bad("the download stopped. Try again to go on where it was", 502)), 60_000)));
      const { done, value } = await Promise.race([reader.read(), late]).finally(() => clearTimeout(timer));
      if (done) break;
      if (want.size !== undefined && have + value.length > want.size) throw bad("the file is larger than expected", 502);
      fs.writeSync(out, value, 0, value.length, have);
      hash.update(value);
      have += value.length;
      on(have);
    }
  } finally {
    fs.closeSync(out);
  }
  if (want.size !== undefined && have < want.size) throw bad("the download ended early. Try again to go on where it was", 502);
  if (hash.digest("hex") !== want.sha256) {
    fs.rmSync(part, { force: true });
    throw bad("the file is not what it should be, so it was deleted. Try again", 502);
  }
  fs.renameSync(part, file);
}

/** The files of a tar archive: only plain files, one folder deep, with names that stay in it. */
export function readTar(tar: Buffer): Map<string, Buffer> {
  const files = new Map<string, Buffer>();
  for (let at = 0; at + 512 <= tar.length; ) {
    const text = (from: number, length: number) => tar.toString("utf8", at + from, at + from + length).replace(/\0.*$/s, "");
    const name = (text(257, 5) === "ustar" && text(345, 155) ? `${text(345, 155)}/` : "") + text(0, 100);
    if (!name) break;
    const size = Number.parseInt(text(124, 12).trim() || "0", 8);
    if (!Number.isFinite(size) || at + 512 + size > tar.length) throw bad("the engine package is damaged", 502);
    const parts = name.split("/").slice(1);
    if ((text(156, 1) || "0") === "0" && parts.length === 1 && /^[\w][\w.+-]*$/.test(parts[0])) files.set(parts[0], tar.subarray(at + 512, at + 512 + size));
    at += 512 + Math.ceil(size / 512) * 512;
  }
  return files;
}

/** Two models at once need one engine: the second waits for the first. */
let turn: Promise<unknown> = Promise.resolve();
function getEngine(signal: AbortSignal): Promise<void> {
  const mine = turn.then(() => fetchEngine(signal));
  turn = mine.catch(() => {});
  return mine;
}

async function fetchEngine(signal: AbortSignal): Promise<void> {
  if (engineFolder()) return;
  const pack = ENGINES[platformName()];
  if (!pack) throw bad("there is no speech engine for this kind of computer yet");
  const file = folder(`engine-${VERSION}.tar.gz`);
  await fetchFile(`https://github.com/handy-computer/transcribe.cpp/releases/download/v${VERSION}/transcribe-native-${VERSION}-${pack.name}.tar.gz`, file, { sha256: pack.sha256 }, () => {}, signal);
  const fresh = folder(`engine-${VERSION}.new`);
  fs.rmSync(fresh, { recursive: true, force: true });
  ensureDir(fresh);
  const files = readTar(gunzipSync(fs.readFileSync(file), { maxOutputLength: 400_000_000 }));
  if (!LIBRARIES.some((name) => files.has(name))) throw bad("the engine package has no engine in it", 502);
  for (const [name, data] of files) fs.writeFileSync(path.join(fresh, name), data, { mode: 0o755 });
  fs.rmSync(folder(`engine-${VERSION}`), { recursive: true, force: true });
  fs.renameSync(fresh, folder(`engine-${VERSION}`));
  fs.rmSync(file, { force: true });
}

/** Gets a model, and the engine when it is missing. It goes on in the background; `listVoice` tells how far it is. */
export function installVoice(id: unknown) {
  const model = find(id);
  if (jobs.get(model.id)?.state === "running") return listVoice();
  const job: Job = { id: model.id, done: 0, total: model.size, state: "running", error: "", stop: new AbortController() };
  jobs.set(model.id, job);
  const url = `https://huggingface.co/handy-computer/${model.repo}/resolve/${model.commit}/${model.file}`;
  void (async () => {
    await getEngine(job.stop.signal);
    if (!where(model)) await fetchFile(url, folder("models", model.file), model, (bytes) => (job.done = bytes), job.stop.signal);
  })().then(
    () => jobs.delete(model.id),
    (err: Error) => {
      if (job.stop.signal.aborted) return void jobs.delete(model.id);
      job.state = "failed";
      job.error = err instanceof ApiError ? err.message : /ENOSPC/.test(String(err)) ? "the disk is full" : "no connection. Try again to go on where it was";
    },
  );
  return listVoice();
}

export function stopVoice(id: unknown) {
  const model = find(id);
  jobs.get(model.id)?.stop.abort();
  if (jobs.get(model.id)?.state === "failed") jobs.delete(model.id);
  return listVoice();
}

export function removeVoice(id: unknown) {
  const model = find(id);
  jobs.get(model.id)?.stop.abort();
  const found = where(model);
  if (found && !found.mine) throw bad("another program downloaded this model, so remove it there");
  for (const end of ["", ".part"]) {
    try {
      fs.rmSync(folder("models", model.file) + end, { force: true });
    } catch {
      throw bad("the model is in use. Stop voice input and dictation first", 409);
    }
  }
  return listVoice();
}
