// Updates an installed copy from the newest GitHub release. A git checkout uses update.ts instead.
// Nothing is trusted because of where it came from: update.json has to be signed with the InfaixCode update key, and the
// installer has to be exactly the file that update.json describes. The installer then swaps the program folder.
// It writes only to <home>/updates, <home>/backups and <home>/logs. Sessions, settings and keys are never part of it.
import { execFile, spawn } from "node:child_process";
import { createHash, createPublicKey, verify } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { APP_ROOT, VERSION, dataPath, ensureDir, isAlive, isWindows, logPath, stopProcess, waitFor, writeFileAtomic } from "#platform";
import { answers, backup, recorded, stopEngine } from "./update.ts";
import type { Report, UpdateState } from "./update.ts";

export interface Manifest {
  version: string;
  file: string;
  size: number;
  sha256: string;
  minWindowsBuild: number;
  notes: string[];
}

export interface Source {
  /** Folder of update.json and update.json.sig. */
  latest: string;
  /** Folder of the installer of one version. */
  files: (version: string) => string;
  /** The public half of the update key, as PEM. */
  key?: string;
  current: string;
  windowsBuild: number;
  /** Tests start something harmless instead. */
  start?: (file: string, args: string[]) => Promise<void>;
  /** How many windows and terminals run from the program folder. Undefined when Windows does not say. */
  open?: () => Promise<{ apps: number; terminals: number } | undefined>;
  /** How long a download may stand still. */
  stallMs?: number;
}

const GITHUB = "https://github.com/Infaix/InfaixCode/releases";
const KEY_FILE = path.join(APP_ROOT, "apps/updater/update-key.pub");
const BUSY = "An update is already being installed.";
const OFFLINE = "GitHub could not be reached. Check your internet connection and try again. Your version keeps working.";
const FORGED = "The release on GitHub does not carry the InfaixCode signature, so it will not be installed. Your version keeps working.";
/** Bigger than any release so far, small enough to stop nonsense before it fills the disk. */
const MOST_BYTES = 1_000_000_000;
const TRIES = 4;

export function source(): Source {
  // For trying out an update before it is published. Files from there need the same signature.
  const other = process.env.INFAIX_UPDATE_FEED;
  if (other && !/^(https:\/\/|http:\/\/127\.0\.0\.1:)/.test(other)) throw new Error("INFAIX_UPDATE_FEED has to be an https address");
  const base = other?.replace(/\/+$/, "");
  return {
    latest: base ?? `${GITHUB}/latest/download`,
    files: (version) => base ?? `${GITHUB}/download/v${version}`,
    key: fs.existsSync(KEY_FILE) ? fs.readFileSync(KEY_FILE, "utf8") : undefined,
    current: VERSION,
    windowsBuild: isWindows() ? Number(os.release().split(".")[2]) : 0,
  };
}

/** Above zero when left is newer. */
export function compareVersions(left: string, right: string): number {
  const [a, b] = [left, right].map((version) => version.split(".").map(Number));
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}

/** The manifest, or an error in plain words. Checked before anything in it is used. */
export function readManifest(text: Buffer, signature: string, key: string): Manifest {
  let genuine = false;
  try {
    genuine = verify(null, text, createPublicKey(key), Buffer.from(signature.trim(), "base64"));
  } catch {
    // a broken signature is no signature
  }
  if (!genuine) throw new Error(FORGED);
  const said = JSON.parse(text.toString("utf8")) as Record<string, unknown>;
  const { version, file, size, sha256, minWindowsBuild, notes } = said;
  const plain = typeof version === "string" && /^\d{1,4}\.\d{1,4}\.\d{1,4}$/.test(version);
  if (said.format !== 1 || !plain || file !== `InfaixCode-Setup-${version}.exe` || typeof sha256 !== "string" || !/^[0-9a-f]{64}$/.test(sha256) || !Number.isInteger(size) || (size as number) <= 0 || (size as number) > MOST_BYTES || !Number.isInteger(minWindowsBuild)) {
    throw new Error("This release needs a newer updater than yours. Download InfaixCode once from its GitHub page. Your data stays.");
  }
  const lines = Array.isArray(notes) ? notes.filter((line): line is string => typeof line === "string" && line.trim() !== "").slice(0, 20).map((line) => line.replace(/\s+/g, " ").slice(0, 200)) : [];
  return { version, file, size: size as number, sha256, minWindowsBuild: minWindowsBuild as number, notes: lines.length ? lines : [`InfaixCode ${version}`] };
}

const folder = () => ensureDir(dataPath("updates"));

/** What happened, for when an update does not work. Addresses, versions and errors only: no keys, no file contents. */
export function log(text: string): void {
  try {
    const file = logPath("update");
    ensureDir(path.dirname(file));
    if ((fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0) > 1_000_000) fs.renameSync(file, `${file}.old`);
    fs.appendFileSync(file, `${new Date().toISOString()} ${text.replace(/[\r\n]+/g, " ")}\n`);
  } catch {
    // an update must not fail because of its log
  }
}

async function small(url: string): Promise<{ status: number; body: Buffer }> {
  const reply = await fetch(url, { signal: AbortSignal.timeout(20_000), headers: { "cache-control": "no-cache" } });
  const body = Buffer.from(await reply.arrayBuffer());
  if (body.length > 200_000) throw new Error("the answer is too long");
  return { status: reply.status, body };
}

/** update.json and its signature are two files. A release that comes out in between makes them differ, so there is a second try. */
async function fetchManifest(from: Source, key: string): Promise<{ manifest: Manifest; text: Buffer; signature: string } | undefined> {
  for (let left = 1; ; left -= 1) {
    const [text, signature] = await Promise.all([small(`${from.latest}/update.json`), small(`${from.latest}/update.json.sig`)]);
    if (text.status === 404) return undefined;
    if (text.status !== 200) throw new Error(`the server answered ${text.status}`);
    try {
      const sig = signature.status === 200 ? signature.body.toString("utf8") : "";
      return { manifest: readManifest(text.body, sig, key), text: text.body, signature: sig };
    } catch (err) {
      if (left <= 0) throw err;
    }
  }
}

/** What the installer left when it could not finish. Told once. */
function lastFailure(): string | undefined {
  const file = path.join(folder(), "failed.txt");
  if (!fs.existsSync(file)) return undefined;
  const why = fs.readFileSync(file, "utf8").trim().slice(0, 300);
  fs.rmSync(file, { force: true });
  return why;
}

export async function check(from: Source = source()): Promise<UpdateState> {
  const base = { branch: "release", current: from.current, commits: [], localEdits: 0 };
  const blocked = (reason: string): UpdateState => (log(`check: ${reason}`), { ...base, state: "blocked", reason });
  tidy(from.current);
  const failed = lastFailure();
  // "failed" makes the app show it at once: people just saw it close and come back.
  if (failed) return { ...blocked(`The last update did not finish: ${failed} Your version keeps working. Check for updates to try again.`), failed: true };
  if (!from.key) return blocked("This is a test copy without an update key, so it cannot update itself. Install a released version over it to get updates. Your data stays.");
  let found: Awaited<ReturnType<typeof fetchManifest>>;
  try {
    found = await fetchManifest(from, from.key);
  } catch (err) {
    const why = (err as Error).message;
    log(`check failed: ${why}`);
    return { ...base, state: "blocked", reason: err instanceof TypeError || (err as Error).name === "TimeoutError" || /server answered|too long/.test(why) ? OFFLINE : why };
  }
  if (!found) return { ...base, state: "current", reason: "There is no release on GitHub yet, so there is nothing newer." };
  const { manifest } = found;
  if (compareVersions(manifest.version, from.current) <= 0) return { ...base, state: "current" };
  if (from.windowsBuild < manifest.minWindowsBuild) return blocked(`InfaixCode ${manifest.version} needs a newer Windows (build ${manifest.minWindowsBuild}, yours is ${from.windowsBuild}). Your version keeps working.`);
  log(`check: ${manifest.version} is there, this is ${from.current}`);
  return { ...base, state: "available", latest: manifest.version, commits: manifest.notes.map((title) => ({ id: manifest.version, title })) };
}

/** Old installers, and pieces of versions that are no longer the newest. */
function tidy(current: string, keep?: string): void {
  for (const name of fs.readdirSync(folder())) {
    const version = /^InfaixCode-Setup-(\d+\.\d+\.\d+)\.exe(\.part)?$/.exec(name)?.[1];
    if (!version || version === keep || (!keep && compareVersions(version, current) > 0)) continue;
    try {
      fs.rmSync(path.join(folder(), name));
    } catch {
      // still running: it goes next time
    }
  }
}

async function sha256(file: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

const matches = async (file: string, manifest: Manifest) => fs.statSync(file, { throwIfNoEntry: false })?.size === manifest.size && (await sha256(file)) === manifest.sha256;

/** One update at a time, also with the app and the command line open together. */
async function alone<T>(work: () => Promise<T>): Promise<T> {
  const lock = path.join(folder(), "lock");
  const about = fs.statSync(lock, { throwIfNoEntry: false });
  if (about && (!isAlive(Number(fs.readFileSync(lock, "utf8"))) || Date.now() - about.mtimeMs > 2 * 60 * 60_000)) fs.rmSync(lock, { force: true });
  try {
    fs.writeFileSync(lock, String(process.pid), { flag: "wx" });
  } catch {
    throw new Error(BUSY);
  }
  try {
    return await work();
  } finally {
    fs.rmSync(lock, { force: true });
  }
}

/** Goes on where an earlier download stopped. The whole file is checked afterwards, so a wrong piece cannot stay. */
async function download(url: string, part: string, size: number, stallMs: number, progress: (percent: number) => void): Promise<void> {
  let problem = "";
  for (let attempt = 0; attempt < TRIES; attempt += 1) {
    if (attempt) await new Promise((resolve) => setTimeout(resolve, Math.min(500 * 2 ** attempt, stallMs)));
    let have = fs.statSync(part, { throwIfNoEntry: false })?.size ?? 0;
    if (have > size) fs.rmSync(part);
    if (have === size) return;
    if (have > size) have = 0;
    const stop = new AbortController();
    let timer = setTimeout(() => stop.abort(), stallMs);
    let out: number | undefined;
    try {
      const reply = await fetch(url, { signal: stop.signal, headers: have ? { range: `bytes=${have}-` } : {} });
      if (reply.status !== 200 && reply.status !== 206) throw new Error(`the server answered ${reply.status}`);
      if (reply.status === 200) have = 0;
      else if (!reply.headers.get("content-range")?.startsWith(`bytes ${have}-`)) throw new Error("the server sent another piece than asked for");
      out = fs.openSync(part, have ? "a" : "w");
      for await (const chunk of reply.body!) {
        clearTimeout(timer);
        timer = setTimeout(() => stop.abort(), stallMs);
        have += (chunk as Uint8Array).length;
        if (have > size) throw new Error("the file is longer than the release says");
        fs.writeSync(out, chunk as Uint8Array);
        progress(Math.floor((have / size) * 100));
      }
      if (have === size) return;
      problem = "the connection ended early";
    } catch (err) {
      problem = stop.signal.aborted ? "the connection stood still" : (err as Error).message;
      if ((err as NodeJS.ErrnoException).code === "ENOSPC") throw new Error("The disk is full. Free some space, then try again. Your version keeps working.");
    } finally {
      clearTimeout(timer);
      if (out !== undefined) fs.closeSync(out);
    }
    log(`download try ${attempt + 1}: ${problem} at ${have} of ${size}`);
  }
  throw new Error(`The download did not finish (${problem}). What is there is kept, so the next try goes on from it. Your version keeps working.`);
}

/** Downloads and checks the new version. Your programs are not touched yet. */
export async function apply(report: Report, from: Source = source()): Promise<UpdateState> {
  report("check", "Looking for a new version");
  const first = await check(from);
  if (first.state !== "available") return first;
  return alone(async () => {
    const found = await fetchManifest(from, from.key!);
    if (!found || compareVersions(found.manifest.version, from.current) <= 0) return { ...first, state: "current" as const, commits: [] };
    const { manifest, text, signature } = found;
    tidy(from.current, manifest.version);
    const file = path.join(folder(), manifest.file);
    if (!(await matches(file, manifest))) {
      const disk = fs.statfsSync(folder());
      // The installer, and beside the old version a whole new one.
      const needs = manifest.size * 8;
      if (disk.bavail * disk.bsize < needs) throw new Error(`The update needs about ${Math.ceil(needs / 1e6)} MB of free space. Free some, then try again.`);
      let shown = -5;
      await download(`${from.files(manifest.version)}/${manifest.file}`, `${file}.part`, manifest.size, from.stallMs ?? 30_000, (percent) => {
        if (percent < shown + 5) return;
        shown = percent;
        report("download", `version ${manifest.version}, ${percent}%`);
      });
      report("verify", "Checking the download");
      if (!(await matches(`${file}.part`, manifest))) {
        fs.rmSync(`${file}.part`, { force: true });
        throw new Error("The download is not the file that was released, so it was thrown away. Try again. Your version keeps working.");
      }
      fs.renameSync(`${file}.part`, file);
    }
    // finish checks everything again from these, because time passes until you restart.
    writeFileAtomic(path.join(folder(), "ready.json"), JSON.stringify({ text: text.toString("base64"), signature }));
    log(`ready: ${manifest.version}`);
    report("ready", "Restart to finish");
    return { ...first, state: "current" as const, latest: manifest.version, commits: manifest.notes.map((title) => ({ id: manifest.version, title })) };
  });
}

/** The installer waits only for the program that asked for the update. Any other one would hold the files. */
function openPrograms(): Promise<{ apps: number; terminals: number } | undefined> {
  if (!isWindows()) return Promise.resolve(undefined);
  const shell = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32/WindowsPowerShell/v1.0/powershell.exe");
  // The folder comes in through the environment, so its name cannot be read as a command.
  const script = "$ErrorActionPreference='SilentlyContinue'; Get-Process InfaixCode,infaix | Where-Object { $_.Path -and (Split-Path $_.Path) -eq $env:INFAIX_APP } | ForEach-Object { $_.Name }; 'end'";
  return new Promise((resolve) => {
    execFile(shell, ["-NoProfile", "-NonInteractive", "-Command", script], { windowsHide: true, timeout: 15_000, env: { ...process.env, INFAIX_APP: APP_ROOT } }, (err, out) => {
      const names = out.split(/\r?\n/).map((line) => line.trim().toLowerCase());
      if (err || !names.includes("end")) return resolve(undefined);
      resolve({ apps: names.filter((name) => name === "infaixcode").length, terminals: names.filter((name) => name === "infaix").length });
    });
  });
}

function startInstaller(file: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    // Its own process in a folder of its own: it replaces the one we run from.
    const child = spawn(file, args, { cwd: path.dirname(file), detached: true, stdio: "ignore" });
    child.once("error", reject);
    child.once("spawn", () => (child.unref(), resolve()));
  });
}

/** Stops the engine, backs up your data and starts the installer. It waits until this program and the app have closed. */
export async function finish(report: Report, openApp: boolean, from: Source = source()): Promise<{ backup: string; installer: true }> {
  return alone(async () => {
    const ready = path.join(folder(), "ready.json");
    if (!fs.existsSync(ready) || !from.key) throw new Error("No downloaded update is waiting. Check for updates first.");
    const said = JSON.parse(fs.readFileSync(ready, "utf8")) as { text: string; signature: string };
    const manifest = readManifest(Buffer.from(said.text, "base64"), said.signature, from.key);
    const file = path.join(folder(), manifest.file);
    const again = (why: string) => {
      fs.rmSync(ready, { force: true });
      fs.rmSync(file, { force: true });
      return new Error(`${why} Check for updates again.`);
    };
    if (compareVersions(manifest.version, from.current) <= 0) throw again("That version is already installed.");
    if (!(await matches(file, manifest))) throw again("The downloaded update was changed or removed.");
    const open = await (from.open ?? openPrograms)();
    if (open && open.apps + open.terminals > 1) throw new Error("The new version is ready. Close the other InfaixCode windows and every terminal that runs infaix, then try again.");
    const answer = await stopEngine(report);
    if (answer === "working") throw new Error("The new version is ready, but an agent is still working. Let it finish or stop it, then try again.");
    if (answer !== "stopped") throw new Error("The new version is ready, but the engine did not agree to stop. Close InfaixCode, open it again and try once more.");
    report("backup", "Backing up your data");
    const saved = backup("update");
    log(`installing ${manifest.version} over ${from.current}`);
    try {
      await (from.start ?? startInstaller)(file, ["/S", "/UPDATE", ...(openApp ? ["/OPEN"] : [])]);
    } catch (err) {
      log(`the installer did not start: ${(err as Error).message}`);
      throw new Error(`Windows did not let the installer start: ${(err as Error).message}. Your version keeps working.`);
    }
    fs.rmSync(ready, { force: true });
    return { backup: saved, installer: true as const };
  });
}

/** Dictation runs beside the app and holds its program file. It ends when asked, after a recording that still runs. */
export async function endDictation(app: string): Promise<boolean> {
  const { pid, exe } = recorded("dictation.json") as { pid?: number; exe?: string };
  const inside = typeof exe === "string" && path.resolve(exe).toLowerCase().startsWith(path.resolve(app).toLowerCase() + path.sep);
  if (!inside || typeof pid !== "number" || !isAlive(pid)) return true;
  fs.writeFileSync(dataPath("run", "dictation.stop"), "");
  return waitFor(() => !isAlive(pid), 8_000, 200);
}

/**
 * The installer asks for this before it replaces or removes a program folder: stops the engine that runs from there. The
 * engine of a checkout, or of another copy, holds no files there and goes on.
 */
export async function release(app: string, report: Report, withBackup: boolean): Promise<"stopped" | "working" | "refused" | "old"> {
  const real = (folder: string) => (fs.existsSync(folder) ? fs.realpathSync.native(folder) : path.resolve(folder)).toLowerCase();
  // An installed engine always says where it runs. One that does not say belongs to an old checkout.
  const runsHere = (name: string) => {
    const { root } = recorded(name);
    return typeof root === "string" && real(root) === real(app);
  };
  let answer: Awaited<ReturnType<typeof stopEngine>> = "stopped";
  if (runsHere("engine.json")) answer = await stopEngine(report);
  else if (runsHere("gate.json")) {
    // Left over from an engine that crashed. It holds our files, and another copy may have taken it over.
    const gate = recorded("gate.json");
    if (await answers(gate.port, "infaix-gate")) await stopProcess(gate.pid);
  }
  if ((answer === "stopped" || answer === "old") && !(await endDictation(app))) return "working"; // still recording
  if (answer === "stopped" && withBackup) backup("install");
  return answer;
}
