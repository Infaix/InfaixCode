// Updates this checkout from its own GitHub remote and rebuilds the apps.
// It never deletes or rewrites anything in the InfaixCode home (~/.infaix): the only thing it does there is add a backup.
// It never discards local edits: git refuses first, and a version that does not build is undone.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { engineDbPath, ensureDir, gateDbPath, dataPath, isAlive, isWindows, killTree, readJson, settingsPath, stopProcess, writeJson } from "#platform";

export interface UpdateState {
  /** What the button should say and do. */
  state: "current" | "available" | "blocked";
  reason?: string;
  branch: string;
  current: string;
  latest?: string;
  commits: Array<{ id: string; title: string }>;
  /** Files you changed that stay as they are. */
  localEdits: number;
  /** An installed update did not finish. Told once. */
  failed?: boolean;
}

export type Report = (step: string, detail?: string) => void;
type Run = { code: number; out: string };

const KEEP_BACKUPS = 5;

export function run(cwd: string, file: string, args: string[], timeoutMs: number, onLine?: (line: string) => void): Promise<Run> {
  return new Promise((resolve) => {
    const child = spawn(file, args, { cwd, windowsHide: true, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
    let out = "";
    const take = (chunk: string) => {
      // Lists of files are read from this, so only something absurd is cut.
      out += chunk;
      if (out.length > 50_000_000) out = out.slice(-25_000_000);
      for (const line of chunk.split(/\r?\n/)) if (line.trim()) onLine?.(line.trim());
    };
    child.stdout.setEncoding("utf8").on("data", take);
    child.stderr.setEncoding("utf8").on("data", take);
    const timer = setTimeout(() => killTree(child), timeoutMs);
    child.on("error", (err) => (clearTimeout(timer), resolve({ code: -1, out: err.message })));
    child.on("close", (code) => (clearTimeout(timer), resolve({ code: code ?? -1, out })));
  });
}

async function git(repo: string, args: string[], timeoutMs = 60_000): Promise<string> {
  const result = await run(repo, "git", args, timeoutMs);
  if (result.code !== 0) throw new Error(lastWords(result.out) || `git ${args[0]} failed`);
  // Warnings go to the same stream; they never look like the values read below.
  return result.out.split(/\r?\n/).filter((line) => !/^(warning|hint):/.test(line)).join("\n").trim();
}

const lastWords = (out: string) => out.trim().split(/\r?\n/).slice(-3).join(" ").slice(0, 400);

/** What an update is doing right now, kept inside .git. It is also the lock: one update at a time. */
interface Journal {
  /** 0 when nobody works on it any more. */
  pid: number;
  startedAt: number;
  before?: string;
  to?: string;
  /** Programs and where the old one of each was put. */
  moved?: Array<[string, string]>;
}

/** Longer than both builds may take. After that the process id belongs to something else. */
const LONGEST_MS = 2 * 60 * 60_000;
const BUSY = "An update is already being installed.";

const journalPath = async (repo: string) => path.resolve(repo, await git(repo, ["rev-parse", "--git-path", "infaix-update.json"]));

/** Cleans up after an update that was cut off. Returns why nothing can be updated now, if so. */
async function recover(repo: string): Promise<string | undefined> {
  const file = await journalPath(repo);
  if (!fs.existsSync(file)) return undefined;
  // The app and the command line may look at the same time. Only one of them may move files back.
  const turn = `${file}.undo`;
  if (Date.now() - (fs.statSync(turn, { throwIfNoEntry: false })?.mtimeMs ?? Date.now()) > 2 * 60_000) fs.rmSync(turn, { force: true });
  try {
    fs.writeFileSync(turn, "", { flag: "wx" });
  } catch {
    return BUSY;
  }
  try {
    return await cleanUp(repo, file);
  } finally {
    fs.rmSync(turn, { force: true });
  }
}

async function cleanUp(repo: string, file: string): Promise<string | undefined> {
  const age = Date.now() - (fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? 0);
  const journal = readJson<Journal>(file);
  if (!journal) {
    if (!fs.existsSync(file)) return undefined;
    if (age < 10_000) return BUSY; // it is being written
  } else if (journal.pid && Date.now() - journal.startedAt < LONGEST_MS && isAlive(journal.pid)) return BUSY;
  const problem = journal && (await undo(repo, journal));
  if (problem) return `An earlier update did not finish, and the source files could not go back: ${problem}`;
  fs.rmSync(file, { force: true });
  return undefined;
}

/** Puts the old programs and the old source back. Safe to run again. Returns what is still wrong, if anything. */
async function undo(repo: string, journal: Journal): Promise<string | undefined> {
  const problems: string[] = [];
  // The programs first: whatever git says next, the app must still start.
  for (const [file, aside] of journal.moved ?? []) {
    if (!fs.existsSync(aside)) continue;
    try {
      fs.rmSync(file, { force: true });
      fs.renameSync(aside, file);
    } catch (err) {
      problems.push((err as Error).message);
    }
  }
  try {
    // --keep moves back without touching local edits. It stops instead of overwriting one.
    if (journal.before && journal.to && (await git(repo, ["rev-parse", "HEAD"])) === journal.to) await git(repo, ["reset", "--keep", journal.before]);
  } catch (err) {
    problems.push((err as Error).message);
  }
  return problems.length ? problems.join(" ") : undefined;
}

/** Looks at the remote, after cleaning up an update that was cut off. Changes nothing else. */
export async function check(repo: string): Promise<UpdateState> {
  let stuck: string | undefined;
  try {
    stuck = await recover(repo);
  } catch {
    // not a git folder: look says so
  }
  const found = await look(repo);
  return stuck ? { ...found, state: "blocked", reason: stuck } : found;
}

async function look(repo: string): Promise<UpdateState> {
  const none = { branch: "", current: "", commits: [], localEdits: 0 };
  let branch: string;
  try {
    branch = await git(repo, ["rev-parse", "--abbrev-ref", "HEAD"]);
  } catch (err) {
    return { ...none, state: "blocked", reason: `This copy cannot update itself: ${(err as Error).message}` };
  }
  const current = await git(repo, ["rev-parse", "--short", "HEAD"]);
  const base = { ...none, branch, current };
  let upstream: string;
  try {
    upstream = await git(repo, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"]);
  } catch {
    return { ...base, state: "blocked", reason: `The branch ${branch} is not linked to a branch on GitHub.` };
  }
  try {
    await git(repo, ["fetch", "--quiet", upstream.split("/")[0]], 120_000);
  } catch (err) {
    return { ...base, state: "blocked", reason: `GitHub could not be reached: ${(err as Error).message}` };
  }
  const latest = await git(repo, ["rev-parse", "--short", upstream]);
  const log = await git(repo, ["log", "--format=%h%x09%s", "-n", "50", `HEAD..${upstream}`]);
  const commits = log ? log.split("\n").map((line) => ({ id: line.split("\t")[0], title: line.split("\t").slice(1).join(" ") })) : [];
  const edited = await changedHere(repo);
  const found = { ...base, latest, commits, localEdits: edited.length };
  if (!commits.length) return { ...found, state: "current" };
  if (Number(await git(repo, ["rev-list", "--count", `${upstream}..HEAD`])) > 0) {
    return { ...found, state: "blocked", reason: `You have commits on ${branch} that GitHub does not have. Push or merge them first.` };
  }
  const incoming = new Set((await git(repo, ["diff", "--name-only", "--no-renames", "-z", "HEAD", upstream])).split("\0").filter(Boolean));
  // Git overwrites a file it was told to ignore without asking, so files the update adds are looked for on disk.
  const added = (await git(repo, ["diff", "--name-only", "--no-renames", "--diff-filter=A", "-z", "HEAD", upstream])).split("\0").filter(Boolean);
  const clash = [...new Set([...edited.filter((file) => incoming.has(file)), ...added.filter((file) => fs.lstatSync(path.join(repo, file), { throwIfNoEntry: false }))])];
  if (clash.length) {
    return { ...found, state: "blocked", reason: `The update changes files you have edited: ${clash.slice(0, 3).join(", ")}${clash.length > 3 ? ` and ${clash.length - 3} more` : ""}. Commit or undo those edits first.` };
  }
  return { ...found, state: "available" };
}

async function changedHere(repo: string): Promise<string[]> {
  const result = await run(repo, "git", ["status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all"], 60_000);
  return result.out.split("\0").map((row) => row.replace(/^warning:.*\n/gm, "")).filter((row) => /^.{2} /.test(row)).map((row) => row.slice(3));
}

/** The programs people start. A running one cannot be overwritten on Windows, but it can be moved aside. */
function programs(repo: string): string[] {
  const exe = isWindows() ? ".exe" : "";
  return [path.join(repo, "apps/desktop-gpui/target/release", `infaix-desktop${exe}`), path.join(repo, "apps/cli-rs/target/release", `infaix${exe}`)];
}

const BUILDS = [
  { name: "desktop app", manifest: "apps/desktop-gpui/Cargo.toml" },
  { name: "command line app", manifest: "apps/cli-rs/Cargo.toml" },
];

export type Build = (repo: string, manifest: string, onLine: (line: string) => void) => Promise<Run>;

const cargoBuild: Build = (repo, manifest, onLine) => run(repo, "cargo", ["build", "--release", "--locked", "--manifest-path", manifest], 45 * 60_000, onLine);

/** Fetches, moves to the new version and builds it. On any failure the old version is back in place. */
export async function apply(repo: string, report: Report, build: Build = cargoBuild): Promise<UpdateState> {
  report("check", "Looking for a new version");
  const first = await check(repo);
  if (first.state !== "available") return first;
  const file = await journalPath(repo);
  const journal: Journal = { pid: process.pid, startedAt: Date.now() };
  try {
    fs.writeFileSync(file, JSON.stringify(journal), { flag: "wx" });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    return { ...first, state: "blocked", reason: BUSY };
  }
  try {
    return await install(repo, report, build, journal, () => writeJson(file, journal));
  } finally {
    // One that could not be undone stays on record, so the next check tries again.
    if (journal.pid) fs.rmSync(file, { force: true });
    else writeJson(file, journal);
  }
}

async function install(repo: string, report: Report, build: Build, journal: Journal, save: () => void): Promise<UpdateState> {
  // Once more, now that no other update can change the answer.
  const found = await look(repo);
  if (found.state !== "available") return found;
  journal.before = await git(repo, ["rev-parse", "HEAD"]);
  journal.to = await git(repo, ["rev-parse", found.latest!]);
  save();
  report("download", `${found.commits.length} change${found.commits.length === 1 ? "" : "s"}`);
  await git(repo, ["merge", "--ff-only", "--quiet", journal.to], 120_000);
  const moved = programs(repo).filter((file) => fs.existsSync(file)).map((file): [string, string] => [file, `${file}.old`]);
  try {
    // Leftovers go before the record is written, so a file at that place is always the program of this update.
    for (const [, aside] of moved) clearOld(aside);
    journal.moved = moved;
    save();
    for (const [file, aside] of moved) {
      fs.renameSync(file, aside);
      // A program that starts stays in place while the new one builds.
      fs.copyFileSync(aside, file);
    }
    for (const { name, manifest } of BUILDS) {
      if (!fs.existsSync(path.join(repo, manifest))) continue;
      report("build", `Building the ${name}`);
      const built = await build(repo, manifest, (line) => /^(Compiling|Finished|error)/.test(line) && report("build", line));
      if (built.code !== 0) throw new Error(`the ${name} did not build: ${lastWords(built.out)}`);
    }
  } catch (err) {
    report("undo", "Going back to the version you had");
    const why = (err as Error).message;
    const problem = await undo(repo, journal);
    if (problem) {
      journal.pid = 0;
      const works = moved.every(([file]) => fs.existsSync(file)) ? "Your app still works, but not" : "Not";
      throw new Error(`The update failed, because ${why}. ${works} everything could go back: ${problem}`);
    }
    throw new Error(`The update was undone, because ${why}`);
  }
  // cargo skips linking when nothing in a program changed, so a program can be missing here: the old one is the new one.
  for (const [file, aside] of moved) if (!fs.existsSync(file)) fs.renameSync(aside, file);
  report("ready", "Restart to finish");
  return { ...found, state: "current", current: found.latest!, commits: found.commits };
}

function clearOld(aside: string): void {
  if (!fs.existsSync(aside)) return;
  try {
    fs.rmSync(aside);
  } catch {
    // An older copy is still running. Move it once more; the next update clears it.
    fs.renameSync(aside, `${aside}-${Date.now()}`);
  }
}

/** Copies your sessions, settings and spend record before a new version opens them. Keys stay where they are. */
export function backup(label: string): string {
  const root = ensureDir(dataPath("backups"));
  const folder = ensureDir(path.join(root, `${new Date().toISOString().replace(/[:.]/g, "-")}-${label}`));
  for (const file of [engineDbPath(), gateDbPath()]) if (fs.existsSync(file)) copyDatabase(file, path.join(folder, path.basename(file)));
  if (fs.existsSync(settingsPath())) fs.copyFileSync(settingsPath(), path.join(folder, path.basename(settingsPath())));
  // Only folders this function made, oldest first.
  const mine = fs.readdirSync(root).filter((name) => /^\d{4}-\d\d-\d\dT[\d-]+Z-/.test(name)).sort();
  for (const old of mine.slice(0, -KEEP_BACKUPS)) fs.rmSync(path.join(root, old), { recursive: true, force: true });
  return folder;
}

/** A whole copy even while something still writes to it. */
function copyDatabase(file: string, target: string): void {
  try {
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      db.prepare("VACUUM INTO ?").run(target);
    } finally {
      db.close();
    }
  } catch {
    // Damaged or not readable as a database: keep the bytes as they are.
    fs.rmSync(target, { force: true });
    for (const end of ["", "-wal"]) if (fs.existsSync(file + end)) fs.copyFileSync(file + end, target + end);
  }
  fs.chmodSync(target, 0o600);
}

export function recorded(name: string): { pid?: number; port?: number; token?: string; root?: string } {
  try {
    return JSON.parse(fs.readFileSync(dataPath("run", name), "utf8"));
  } catch {
    return {};
  }
}

/**
 * Stops the engine and gate of this InfaixCode home. An engine from before it could be asked to stop answers "old" and
 * keeps running, because it cannot say whether an agent is working; `force` ends that one anyway.
 */
export async function stopEngine(report: Report, force = false): Promise<"stopped" | "working" | "refused" | "old"> {
  report("stop", "Stopping the engine");
  const engine = recorded("engine.json");
  const gate = recorded("gate.json");
  // Both are asked before either is stopped, so a refusal leaves everything running.
  // Something that takes the connection and never answers hangs. Only force ends that; the port shows that it still runs.
  const up = (at: { port?: number }, service: string) => answers(at.port, service).catch((err: unknown) => {
    if (force) return "hangs" as const;
    throw err;
  });
  const [engineUp, gateUp] = await Promise.all([up(engine, "infaix-engine"), up(gate, "infaix-gate")]);
  if (engineUp === "hangs") await stopProcess(engine.pid);
  else if (engineUp) {
    let status = 0;
    try {
      const reply = await fetch(`http://127.0.0.1:${engine.port}/v1/shutdown`, { method: "POST", headers: { authorization: `Bearer ${engine.token}` }, signal: AbortSignal.timeout(5000) });
      status = reply.status;
    } catch {
      // It may close before it answers. One that is still there did not agree.
      if (await answers(engine.port, "infaix-engine")) status = -1;
    }
    if (status === 409) return "working";
    if (status === 404 && !force) return "old";
    if (status !== 0 && status !== 200 && status !== 404) return "refused";
    // A recorded id is only trusted while that engine answers: the number may belong to another program by now.
    await stopProcess(engine.pid);
  }
  if (gateUp) await stopProcess(gate.pid);
  return "stopped";
}

/** Stops the engine and gate of this InfaixCode home, then takes a backup. The next app start runs the new version. */
export async function finish(label: string, report: Report): Promise<string> {
  const answer = await stopEngine(report);
  if (answer === "working") throw new Error("The new version is ready, but an agent is still working. Let it finish or stop it, then close InfaixCode and open it again.");
  if (answer !== "stopped") throw new Error("The new version is ready, but the engine did not agree to stop. Close InfaixCode and its engine, then open it again.");
  report("backup", "Backing up your data");
  return backup(label);
}

/** Is our own program there? Another one on the same port does not count. Too busy to say so is a reason to stop, not to guess. */
export async function answers(port: number | undefined, service: string, tries = 4): Promise<boolean> {
  if (port === undefined) return false;
  for (let left = tries; left > 0; left--) {
    try {
      const reply = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(3000) });
      return reply.ok && ((await reply.json()) as { service?: string }).service === service;
    } catch (err) {
      if ((err as Error).name !== "TimeoutError") return false;
    }
  }
  throw new Error("InfaixCode is busy and does not answer. Close it, then try again. Nothing was changed.");
}
