// Updates this checkout from its own GitHub remote and rebuilds the apps.
// It never deletes or rewrites anything in the InfaixCode home (~/.infaix): the only thing it does there is add a backup.
// It never discards local edits: git refuses first, and a version that does not build is undone.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { engineDbPath, ensureDir, gateDbPath, dataPath, isWindows, settingsPath, stopProcess } from "#platform";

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
}

export type Report = (step: string, detail?: string) => void;
type Run = { code: number; out: string };

const KEEP_BACKUPS = 5;

export function run(cwd: string, file: string, args: string[], timeoutMs: number, onLine?: (line: string) => void): Promise<Run> {
  return new Promise((resolve) => {
    const child = spawn(file, args, { cwd, windowsHide: true, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
    let out = "";
    const take = (chunk: string) => {
      out = (out + chunk).slice(-200_000);
      for (const line of chunk.split(/\r?\n/)) if (line.trim()) onLine?.(line.trim());
    };
    child.stdout.setEncoding("utf8").on("data", take);
    child.stderr.setEncoding("utf8").on("data", take);
    const timer = setTimeout(() => child.kill(), timeoutMs);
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

/** Looks at the remote. Changes nothing except git's own record of what the remote has. */
export async function check(repo: string): Promise<UpdateState> {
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
  const incoming = new Set((await git(repo, ["diff", "--name-only", "-z", "HEAD", upstream])).split("\0").filter(Boolean));
  const clash = edited.filter((file) => incoming.has(file));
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
  const found = await check(repo);
  if (found.state !== "available") return found;
  const before = await git(repo, ["rev-parse", "HEAD"]);
  report("download", `${found.commits.length} change${found.commits.length === 1 ? "" : "s"}`);
  await git(repo, ["merge", "--ff-only", "--quiet", found.latest!], 120_000);
  const moved: Array<[string, string]> = [];
  try {
    for (const file of programs(repo)) {
      if (!fs.existsSync(file)) continue;
      const aside = `${file}.old`;
      clearOld(aside);
      fs.renameSync(file, aside);
      moved.push([file, aside]);
    }
    for (const { name, manifest } of BUILDS) {
      if (!fs.existsSync(path.join(repo, manifest))) continue;
      report("build", `Building the ${name}`);
      const built = await build(repo, manifest, (line) => /^(Compiling|Finished|error)/.test(line) && report("build", line));
      if (built.code !== 0) throw new Error(`the ${name} did not build: ${lastWords(built.out)}`);
    }
  } catch (err) {
    report("undo", "Going back to the version you had");
    // The programs first: whatever git says next, the app must still start.
    for (const [file, aside] of moved) {
      fs.rmSync(file, { force: true });
      fs.renameSync(aside, file);
    }
    const why = (err as Error).message;
    try {
      // --keep moves back without touching local edits. It stops instead of overwriting one.
      await git(repo, ["reset", "--keep", before]);
    } catch (reset) {
      throw new Error(`The update failed, because ${why}. Your app still works, but the source files stayed at the new version: ${(reset as Error).message}`);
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
  for (const file of [engineDbPath(), gateDbPath()].flatMap((db) => [db, `${db}-wal`]).concat(settingsPath())) {
    if (fs.existsSync(file)) fs.copyFileSync(file, path.join(folder, path.basename(file)));
  }
  // Only folders this function made, oldest first.
  const mine = fs.readdirSync(root).filter((name) => /^\d{4}-\d\d-\d\dT[\d-]+Z-/.test(name)).sort();
  for (const old of mine.slice(0, -KEEP_BACKUPS)) fs.rmSync(path.join(root, old), { recursive: true, force: true });
  return folder;
}

function recorded(name: string): { pid?: number; port?: number; token?: string } {
  try {
    return JSON.parse(fs.readFileSync(dataPath("run", name), "utf8"));
  } catch {
    return {};
  }
}

/** Stops the engine and gate of this InfaixCode home, then takes a backup. The next app start runs the new version. */
export async function finish(label: string, report: Report): Promise<string> {
  report("stop", "Stopping the engine");
  const engine = recorded("engine.json");
  const gate = recorded("gate.json");
  if (await answers(engine.port, "infaix-engine")) {
    try {
      await fetch(`http://127.0.0.1:${engine.port}/v1/shutdown`, { method: "POST", headers: { authorization: `Bearer ${engine.token}` }, signal: AbortSignal.timeout(5000) });
    } catch {
      // it may close before it answers
    }
    // A recorded id is only trusted while that engine answers: the number may belong to another program by now.
    await stopProcess(engine.pid);
  }
  if (await answers(gate.port, "infaix-gate")) await stopProcess(gate.pid);
  report("backup", "Backing up your data");
  return backup(label);
}

/** Is our own program there? Another one on the same port does not count. Too busy to say so is a reason to stop, not to guess. */
async function answers(port: number | undefined, service: string, tries = 4): Promise<boolean> {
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
