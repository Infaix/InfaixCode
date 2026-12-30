// Source control for the project on screen: what Git says, and the actions behind the buttons.
// A repository can name programs to run in its own config and hooks, so nothing here runs until the folder is trusted.
// Text that Git needs as a name (branch, path, commit) is checked or passed after "--", never read as an option.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { ApiError, ErrorCodes, ulid } from "#contracts";
import { dataPath, ensureDir, findProgram, isWindows, killTree, toPosix } from "#platform";
import { redactSecrets, resolveWithin } from "#security";
import { isPrivate } from "./complete.ts";
import { isGitPath, requireProjectDir } from "./files.ts";
import { isTrusted } from "./harness.ts";
import { cleanEnv } from "./supervisor.ts";

const READ_MS = 30_000;
/** A commit can run the project's own checks, and a push can wait for a sign-in window. */
export const WRITE_MS = 10 * 60_000;
const MAX_OUT = 24_000_000;
const MAX_ROWS = 3000;
const MAX_SIDE = 400_000;
const MAX_KEEP = 100_000_000;
const LOG_PAGE = 200;

export interface GitChange {
  path: string;
  /** Where a renamed file was before. */
  from?: string;
  state: "modified" | "added" | "deleted" | "renamed" | "untracked" | "conflict";
}

export interface GitStatus {
  repo: boolean;
  /** Path from the repository's top folder to the open project, "" when they are the same. */
  prefix: string;
  branch: string;
  detached: boolean;
  empty: boolean;
  upstream?: string;
  ahead: number;
  behind: number;
  stashes: number;
  busy?: "merge" | "rebase" | "cherry-pick" | "revert";
  staged: GitChange[];
  changes: GitChange[];
  conflicts: GitChange[];
  cut: boolean;
  remotes: Array<{ name: string; url: string; web?: string }>;
}

export interface Ran {
  code: number;
  out: string;
  err: string;
}

function bad(message: string, status = 400): ApiError {
  return new ApiError(status === 409 ? ErrorCodes.CONFLICT : ErrorCodes.BAD_REQUEST, message, status);
}

/** Passwords and tokens inside an address stay out of the app. */
export function publicUrl(url: string): string {
  // Up to the last "@" before the path. A password with an unescaped "/" in it is taken out as well.
  return url.replace(/^([a-z][a-z0-9+.-]*:\/\/)(?:[^/\s]*@|[^/@:\s.]+:[^@\s]*@|[^/@:\s]+:(?!\d+\/)[^@\s]*@)/i, "$1");
}

/** The web page of a remote, for "open on GitHub". Only http(s) pages are ever returned. */
export function webUrl(url: string): string | undefined {
  const clean = publicUrl(url.trim());
  const ssh = /^(?:ssh:\/\/)?(?:[\w.-]+@)?([\w.-]+)(?::\d+)?[:/]([\w./~-]+?)(?:\.git)?\/?$/.exec(url.trim());
  const http = /^https?:\/\/([\w.-]+(?::\d+)?)\/([\w./~-]+?)(?:\.git)?\/?$/.exec(clean);
  const found = http ?? (/^https?:/i.test(clean) || /^[a-z]:[\\/]/i.test(clean) || clean.startsWith("/") || clean.startsWith("file:") ? null : ssh);
  return found ? `https://${found[1]}/${found[2]}` : undefined;
}

/** A name Git may take as a branch. A leading dash would be read as an option. */
export function branchName(value: unknown): string {
  const name = typeof value === "string" ? value.trim() : "";
  const ok = name.length > 0 && name.length <= 200 && !/^[-/.]|[\x00-\x20\x7f~^:?*[\\]|\.\.|@\{|\/\/|\/\.|[/.]$|\.lock(\/|$)/.test(name) && name !== "@" && name !== "HEAD";
  if (!ok) throw bad(`"${name.slice(0, 60)}" cannot be a branch name`);
  return name;
}

function commitId(value: unknown): string {
  if (typeof value !== "string" || !/^[0-9a-f]{7,64}$/.test(value)) throw bad("that is not a commit");
  return value;
}

export function parseStatus(text: string): Omit<GitStatus, "repo" | "prefix" | "remotes" | "busy"> {
  const status = { branch: "", detached: false, empty: false, ahead: 0, behind: 0, stashes: 0, staged: [], changes: [], conflicts: [], cut: false } as Omit<GitStatus, "repo" | "prefix" | "remotes" | "busy">;
  const parts = text.split("\0");
  const kind = (letter: string): GitChange["state"] => (letter === "A" ? "added" : letter === "D" ? "deleted" : letter === "R" || letter === "C" ? "renamed" : "modified");
  let count = 0;
  for (let at = 0; at < parts.length; at++) {
    const row = parts[at];
    if (row.startsWith("# ")) {
      const [, key, ...rest] = row.split(" ");
      const value = rest.join(" ");
      if (key === "branch.oid") status.empty = value === "(initial)";
      else if (key === "branch.head") {
        status.detached = value === "(detached)";
        status.branch = status.detached ? "" : value;
      } else if (key === "branch.upstream") status.upstream = value;
      else if (key === "branch.ab") {
        status.ahead = Number(rest[0]) || 0;
        status.behind = Math.abs(Number(rest[1])) || 0;
      } else if (key === "stash") status.stashes = Number(value) || 0;
      continue;
    }
    if (!row) continue;
    if (++count > MAX_ROWS) {
      status.cut = true;
      break;
    }
    if (row[0] === "?") status.changes.push({ path: row.slice(2), state: "untracked" });
    else if (row[0] === "1" || row[0] === "2") {
      // "1 XY sub mH mI mW hH hI path", and for "2" a score before the path and the old path in the next part.
      const fields = row.split(" ");
      const file = fields.slice(row[0] === "1" ? 8 : 9).join(" ");
      const from = row[0] === "2" ? parts[++at] : undefined;
      const [x, y] = fields[1];
      if (x !== ".") status.staged.push({ path: file, state: kind(x), ...(from && (x === "R" || x === "C") ? { from } : {}) });
      if (y !== ".") status.changes.push({ path: file, state: kind(y), ...(from && (y === "R" || y === "C") ? { from } : {}) });
    } else if (row[0] === "u") status.conflicts.push({ path: row.split(" ").slice(10).join(" "), state: "conflict" });
  }
  return status;
}

export interface GraphRow {
  hash: string;
  parents: string[];
  author: string;
  when: string;
  refs: string[];
  subject: string;
  /** Column of this commit's dot. */
  lane: number;
  /** Lines from the top of this row to its bottom: [from column, to column]. The dot sits where its own lines meet. */
  lines: Array<[number, number]>;
}

/** Puts commits into columns so each line of work stays in one, like `git log --graph`. */
export function graph(commits: Array<Omit<GraphRow, "lane" | "lines">>): GraphRow[] {
  let lanes: Array<string | undefined> = [];
  return commits.map((commit) => {
    let lane = lanes.indexOf(commit.hash);
    const fresh = lane < 0;
    if (fresh) {
      lane = lanes.indexOf(undefined);
      if (lane < 0) lane = lanes.length;
    }
    const next = [...lanes];
    // Everything that waited for this commit ends here.
    for (let at = 0; at < next.length; at++) if (next[at] === commit.hash) next[at] = undefined;
    const lines: Array<[number, number]> = [];
    const targets: number[] = [];
    let moved = -1;
    commit.parents.forEach((parent, index) => {
      let to = next.indexOf(parent);
      if (to < 0) {
        to = index === 0 && next[lane] === undefined ? lane : next.indexOf(undefined);
        if (to < 0 || (index > 0 && to === lane)) to = next.length;
        next[to] = parent;
      }
      // The main line runs straight on. A side line that waits for the same commit joins it here.
      if (index === 0 && to > lane && next[lane] === undefined) {
        next[to] = undefined;
        next[lane] = parent;
        moved = to;
        to = lane;
      }
      targets.push(to);
    });
    lanes.forEach((waiting, from) => {
      if (waiting === undefined) return;
      if (waiting === commit.hash) {
        if (from !== lane) lines.push([from, lane]);
      } else lines.push([from, from === moved ? lane : from]);
    });
    for (const to of targets) if (!lines.some(([from, end]) => from === lane && end === to)) lines.push([lane, to]);
    while (next.length && next[next.length - 1] === undefined) next.pop();
    lanes = next;
    return { ...commit, lane, lines };
  });
}

const waiting = new Map<string, Promise<unknown>>();

/** Two Git commands that change the same repository would trip over its lock file, so they take turns. */
export function inTurn<T>(key: string, work: () => Promise<T>): Promise<T> {
  const before = waiting.get(key) ?? Promise.resolve();
  const mine = before.catch(() => undefined).then(work);
  waiting.set(key, mine);
  const done = () => {
    if (waiting.get(key) === mine) waiting.delete(key);
  };
  mine.then(done, done);
  return mine;
}

function environment(reading: boolean): NodeJS.ProcessEnv {
  const extra: Record<string, string | undefined> = {};
  // What signing in to a server needs: the agent that holds SSH keys, and the folders the credential helper uses.
  for (const key of ["SSH_AUTH_SOCK", "ProgramData", "ProgramFiles", "XDG_CONFIG_HOME", "DISPLAY", "WAYLAND_DISPLAY", "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS", "USERNAME", "USER"]) {
    if (process.env[key] !== undefined) extra[key] = process.env[key];
  }
  return {
    ...cleanEnv(),
    ...extra,
    LC_ALL: "C",
    // Never wait for an answer in a terminal nobody sees. A sign-in window may still open.
    GIT_TERMINAL_PROMPT: "0",
    GIT_EDITOR: "true",
    GIT_SEQUENCE_EDITOR: "true",
    GIT_MERGE_AUTOEDIT: "no",
    GH_PROMPT_DISABLED: "1",
    ...(reading ? { GIT_OPTIONAL_LOCKS: "0" } : {}),
  } as NodeJS.ProcessEnv;
}

/** How long the rest of the output may take once Git itself has ended. */
const HELD_MS = 5_000;

export function start(program: string, cwd: string, args: string[], opts: { input?: string; ms: number; reading: boolean }): Promise<Ran> {
  const file = findProgram(program);
  if (!file) return Promise.reject(bad(program === "git" ? "Git is not installed on this computer. Get it from git-scm.com, then try again." : `${program} is not installed on this computer`));
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { cwd, env: environment(opts.reading), windowsHide: true, stdio: ["pipe", "pipe", "pipe"], detached: !isWindows() });
    const out: Buffer[] = [];
    let size = 0;
    let err = "";
    let failed: ApiError | undefined;
    const stop = (why: ApiError) => {
      failed ??= why;
      killTree(child);
    };
    const timer = setTimeout(() => stop(bad(`${program} took longer than ${Math.round(opts.ms / 1000)} seconds and was stopped`, 504)), opts.ms);
    child.stdout.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_OUT) stop(bad("Git sent more than this app can show"));
      else out.push(chunk);
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (err = (err + chunk).slice(-8000)));
    child.stdin.on("error", () => {});
    child.stdin.end(opts.input ?? "");
    child.on("error", (cause) => {
      clearTimeout(timer);
      reject(bad(`${program} did not start: ${cause.message}`));
    });
    // A sign-in helper that Git started can live on and hold the pipes. Without this the next Git command would wait for ever.
    child.on("exit", () => {
      // In two steps: when the engine itself stood still, what waits in the pipes is read between them.
      setTimeout(() => setTimeout(() => (child.stdout.destroy(), child.stderr.destroy()), 250), HELD_MS).unref();
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (failed) reject(failed);
      else resolve({ code: code ?? 1, out: Buffer.concat(out).toString("utf8"), err });
    });
  });
}

/** Off for every command: a file watcher the repository names, and pagers. */
export const ALWAYS = ["-c", "core.fsmonitor=false", "-c", "core.quotePath=false", "-c", "color.ui=false", "--no-pager"];

const read = (cwd: string, ...args: string[]) => start("git", cwd, [...ALWAYS, ...args], { ms: READ_MS, reading: true });

export async function readOk(cwd: string, ...args: string[]): Promise<string> {
  const ran = await read(cwd, ...args);
  if (ran.code !== 0) throw failure(ran);
  return ran.out;
}

/** Git's own words, without the noise, plus what to do about the common ones. */
export function failure(ran: Ran): ApiError {
  const text = redactSecrets(`${ran.err}\n${ran.out}`.split("\n").map((line) => publicUrl(line.trim())).filter((line) => line && !/^hint:/.test(line)).join("\n")).trim();
  const advice: Array<[RegExp, string, number]> = [
    [/Please tell me who you are|empty ident|unable to auto-detect email/i, "Git does not know your name and email yet. Set them once in a terminal: git config --global user.name \"Your name\" and git config --global user.email \"you@example.com\"", 400],
    [/non-fast-forward|fetch first|Updates were rejected/i, "The remote branch has commits you do not have yet. Pull first, then push.", 409],
    [/Not possible to fast-forward|Diverging branches|divergent branches/i, "Your branch and the remote both have new commits. Choose Merge or Rebase to bring them together.", 409],
    [/CONFLICT|fix conflicts|needs merge|unmerged/i, "Some files have changes on both sides. Fix the files under Conflicts, stage them, then commit.", 409],
    [/could not read Username|Authentication failed|terminal prompts disabled|Permission denied \(publickey/i, "The server did not accept your sign-in. Sign in to GitHub from the Source control menu, then try again.", 401],
    [/would be overwritten/i, "This would overwrite edits you have not committed. Commit or stash them first.", 409],
    [/nothing to commit|nothing added to commit|no changes added/i, "There is nothing staged to commit.", 409],
    [/index\.lock/i, "Another Git command is running in this repository. Try again when it is done.", 409],
  ];
  for (const [pattern, message, status] of advice) {
    if (pattern.test(text)) {
      const lines = text.split("\n").filter((line) => pattern.test(line) || /^(error|fatal|CONFLICT)/.test(line));
      return bad(`${message}${lines.length ? `\n\n${lines.slice(0, 6).join("\n").slice(0, 600)}` : ""}`, status === 401 ? 409 : status);
    }
  }
  return bad(text.slice(0, 1200) || `Git stopped with code ${ran.code}`);
}

export interface Repo {
  top: string;
  project: string;
  prefix: string;
}

function project(root: unknown): string {
  const asked = typeof root === "string" ? root : "";
  const real = requireProjectDir(asked);
  if (!isTrusted(real) && !isTrusted(asked)) {
    throw new ApiError(ErrorCodes.BAD_REQUEST, "Trust this folder to use Git here. A repository can run its own programs.", 403);
  }
  return real;
}

async function repoOf(root: unknown): Promise<Repo | undefined> {
  const real = project(root);
  const ran = await read(real, "rev-parse", "--show-toplevel", "--show-prefix");
  if (ran.code !== 0) {
    if (/not a git repository/i.test(ran.err)) return undefined;
    throw failure(ran);
  }
  const [top, prefix = ""] = ran.out.split("\n");
  return { top: path.resolve(top), project: real, prefix: prefix.trim() };
}

export async function needRepo(root: unknown): Promise<Repo> {
  const repo = await repoOf(root);
  if (!repo) throw bad("This folder is not a Git repository yet", 409);
  return repo;
}

function busyWith(gitDir: string): GitStatus["busy"] {
  const has = (name: string) => fs.existsSync(path.join(gitDir, name));
  if (has("rebase-merge") || has("rebase-apply")) return "rebase";
  if (has("MERGE_HEAD")) return "merge";
  if (has("CHERRY_PICK_HEAD")) return "cherry-pick";
  if (has("REVERT_HEAD")) return "revert";
  return undefined;
}

export async function gitStatus(root: unknown): Promise<GitStatus> {
  const none: GitStatus = { repo: false, prefix: "", branch: "", detached: false, empty: true, ahead: 0, behind: 0, stashes: 0, staged: [], changes: [], conflicts: [], cut: false, remotes: [] };
  const repo = await repoOf(root);
  if (!repo) return none;
  const [text, remotes, gitDir] = await Promise.all([
    readOk(repo.top, "status", "--porcelain=v2", "--branch", "--show-stash", "--untracked-files=all", "-z"),
    readOk(repo.top, "remote", "-v"),
    readOk(repo.top, "rev-parse", "--absolute-git-dir"),
  ]);
  const list = remotes.split("\n").map((line) => /^(\S+)\t(.+) \(push\)$/.exec(line)).filter((found) => found !== null);
  return {
    repo: true,
    prefix: repo.prefix,
    ...parseStatus(text),
    busy: busyWith(gitDir.trim()),
    remotes: list.map(([, name, url]) => ({ name, url: publicUrl(url), web: webUrl(url) })),
  };
}

const LOG_FORMAT = "%H%x1f%P%x1f%an%x1f%aI%x1f%D%x1f%s";

export async function gitLog(root: unknown, opts: { limit?: number; all?: boolean; file?: string }): Promise<{ commits: GraphRow[]; more: boolean }> {
  const repo = await needRepo(root);
  if ((await read(repo.top, "rev-parse", "--verify", "-q", "HEAD")).code !== 0) return { commits: [], more: false };
  const limit = Math.min(Math.max(Math.floor(opts.limit ?? LOG_PAGE) || LOG_PAGE, 1), 2000);
  const args = ["log", "--topo-order", `--max-count=${limit + 1}`, `--format=${LOG_FORMAT}`, "-z"];
  if (opts.all && !opts.file) args.push("--branches", "--remotes", "--tags", "HEAD");
  if (opts.file) args.push("--follow", "--", inRepo(repo, opts.file));
  const rows = (await readOk(repo.top, ...args)).split("\0").filter(Boolean).map((row) => {
    const [hash, parents, author, when, refs, subject = ""] = row.split("\x1f");
    return { hash, parents: parents ? parents.split(" ") : [], author, when, refs: refs ? refs.split(", ") : [], subject };
  });
  const shown = rows.slice(0, limit);
  return { commits: opts.file ? shown.map((row) => ({ ...row, lane: 0, lines: [] })) : graph(shown), more: rows.length > limit };
}

export async function gitCommitFiles(root: unknown, id: unknown): Promise<{ hash: string; message: string; files: GitChange[] }> {
  const repo = await needRepo(root);
  const hash = commitId(id);
  const message = await readOk(repo.top, "show", "-s", "--format=%B", hash, "--");
  // Against the first parent, so a merge shows what it brought in.
  const text = await readOk(repo.top, "diff-tree", "--root", "-r", "-m", "--first-parent", "-M", "--no-commit-id", "--name-status", "-z", hash, "--");
  const parts = text.split("\0");
  const files: GitChange[] = [];
  for (let at = 0; at + 1 < parts.length && files.length < MAX_ROWS; at += 2) {
    const letter = parts[at][0];
    if (letter === "R" || letter === "C") {
      files.push({ state: "renamed", from: parts[at + 1], path: parts[at + 2] });
      at += 1;
    } else files.push({ state: letter === "A" ? "added" : letter === "D" ? "deleted" : "modified", path: parts[at + 1] });
  }
  return { hash, message: message.trim(), files };
}

/** A path from the client, relative to the repository's top folder. It must stay inside. */
function inRepo(repo: Repo, file: unknown): string {
  if (typeof file !== "string" || !file || file.includes("\0")) throw bad("a file path is required");
  const target = path.resolve(repo.top, file);
  const relative = path.relative(repo.top, target);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative) || isGitPath(relative)) throw bad(`path is outside the repository: ${file.slice(0, 200)}`);
  return toPosix(relative);
}

function filesOf(repo: Repo, value: unknown): string[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_ROWS) throw bad("'files' must name the files");
  return value.map((file) => inRepo(repo, file));
}

export interface GitSides {
  path: string;
  before: string | null;
  after: string | null;
  /** Why there is no text to compare. */
  note?: string;
}

/** Both versions of one file. `commit`: that commit against its parent; `staged`: the next commit against the last one. */
export async function gitSides(root: unknown, file: unknown, opts: { staged?: boolean; head?: boolean; commit?: string; from?: string }): Promise<GitSides> {
  const repo = await needRepo(root);
  const name = inRepo(repo, file);
  const old = opts.from ? inRepo(repo, opts.from) : name;
  const blob = async (spec: string): Promise<Buffer | null> => {
    const ran = await read(repo.top, "cat-file", "-s", spec);
    if (ran.code !== 0) return null;
    if (Number(ran.out) > MAX_SIDE) return Buffer.alloc(MAX_SIDE + 1);
    return Buffer.from((await read(repo.top, "cat-file", "blob", spec)).out, "utf8");
  };
  const disk = (): Buffer | null => {
    // Follows no link out of the project: this text is shown and can be sent to a model.
    const target = path.join(repo.top, name);
    if (!fs.existsSync(target)) return null;
    const real = resolveWithin(repo.top, target);
    const stat = fs.statSync(real);
    if (!stat.isFile()) return null;
    return stat.size > MAX_SIDE ? Buffer.alloc(MAX_SIDE + 1) : fs.readFileSync(real);
  };
  let before: Buffer | null;
  let after: Buffer | null;
  if (opts.commit) {
    const hash = commitId(opts.commit);
    [before, after] = await Promise.all([blob(`${hash}^:${old}`), blob(`${hash}:${name}`)]);
  } else if (opts.staged) [before, after] = await Promise.all([blob(`HEAD:${old}`), blob(`:0:${name}`)]);
  else if (opts.head) [before, after] = [await blob(`HEAD:${old}`), disk()];
  else {
    // During a conflict there is no plain staged version, so "ours" stands in.
    before = (await blob(`:0:${old}`)) ?? (await blob(`:2:${old}`));
    after = disk();
  }
  const sides = [before, after];
  if (sides.some((side) => side && side.length > MAX_SIDE)) return { path: name, before: null, after: null, note: "This file is too large to compare here." };
  if (sides.some((side) => side?.includes(0))) return { path: name, before: null, after: null, note: "This is not a text file." };
  const text = (side: Buffer | null) => (side === null ? null : side.toString("utf8").replaceAll("\r\n", "\n"));
  return { path: name, before: text(before), after: text(after) };
}

export async function gitBranches(root: unknown): Promise<{ current: string; local: Array<{ name: string; upstream?: string; when: string }>; remote: string[]; tags: string[]; stashes: Array<{ id: string; label: string }> }> {
  const repo = await needRepo(root);
  const [local, remote, tags, stash, head] = await Promise.all([
    readOk(repo.top, "for-each-ref", "--sort=-committerdate", "--count=500", "--format=%(refname:short)%1f%(upstream:short)%1f%(committerdate:iso-strict)", "refs/heads"),
    readOk(repo.top, "for-each-ref", "--sort=-committerdate", "--count=500", "--format=%(refname:short)%1f%(symref)", "refs/remotes"),
    readOk(repo.top, "for-each-ref", "--sort=-creatordate", "--count=100", "--format=%(refname:short)", "refs/tags"),
    readOk(repo.top, "stash", "list", "--format=%gd%x1f%gs"),
    read(repo.top, "symbolic-ref", "--short", "-q", "HEAD"),
  ]);
  const lines = (text: string) => text.split("\n").filter(Boolean);
  return {
    current: head.out.trim(),
    local: lines(local).map((line) => line.split("\x1f")).map(([name, upstream, when]) => ({ name, upstream: upstream || undefined, when })),
    remote: lines(remote).map((line) => line.split("\x1f")).filter(([, link]) => !link).map(([name]) => name),
    tags: lines(tags),
    stashes: lines(stash).map((line) => line.split("\x1f")).map(([id, label]) => ({ id, label })),
  };
}

/** Lines of the file on disk that differ from the last commit, for the marks beside the line numbers. */
export async function gitLines(root: unknown, file: unknown): Promise<{ marks: Array<{ kind: "added" | "changed" | "removed"; from: number; to: number }> }> {
  const repo = await repoOf(root);
  if (!repo) return { marks: [] };
  const name = inRepo(repo, file);
  const ran = await read(repo.top, "diff", "--no-ext-diff", "--no-textconv", "--no-color", "-U0", "HEAD", "--", name);
  if (ran.code !== 0) return { marks: [] };
  return { marks: parseHunks(ran.out) };
}

export function parseHunks(diff: string): Array<{ kind: "added" | "changed" | "removed"; from: number; to: number }> {
  return [...diff.matchAll(/^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)].map((hunk) => {
    const [gone, at, came] = [Number(hunk[1] ?? 1), Number(hunk[2]), Number(hunk[3] ?? 1)];
    if (came === 0) return { kind: "removed" as const, from: at, to: at };
    return { kind: gone === 0 ? ("added" as const) : ("changed" as const), from: at, to: at + came - 1 };
  });
}

// ---------- kept copies, so discarding and deleting can be undone ----------

const print = (data: Buffer) => createHash("sha256").update(data).digest("hex");
const keepDir = () => dataPath("discarded");

/** Copies files aside before they are lost. The id brings them back. */
export function keepCopies(top: string, files: string[]): string {
  const id = ulid();
  const dir = path.join(keepDir(), id);
  const kept: string[] = [];
  let size = 0;
  for (const name of files) {
    const from = path.join(top, name);
    const stat = fs.lstatSync(from, { throwIfNoEntry: false });
    if (!stat?.isFile()) continue;
    size += stat.size;
    if (size > MAX_KEEP) {
      fs.rmSync(dir, { recursive: true, force: true });
      throw bad("These files are over 100 MB together, so a copy to undo this cannot be kept. Do it in a terminal instead.");
    }
    const to = path.join(dir, "files", name);
    ensureDir(path.dirname(to));
    fs.copyFileSync(from, to);
    kept.push(name);
  }
  ensureDir(dir);
  fs.writeFileSync(path.join(dir, "list.json"), JSON.stringify({ top, files: kept, at: new Date().toISOString() }), { mode: 0o600 });
  prune();
  return id;
}

/** Copies older than 30 days, and all but the newest 50, are dropped. */
function prune(): void {
  const old = Date.now() - 30 * 24 * 60 * 60 * 1000;
  const all = fs.readdirSync(keepDir()).filter((name) => /^[0-9A-Z]{26}$/.test(name)).sort().reverse();
  all.forEach((name, at) => {
    const dir = path.join(keepDir(), name);
    if (at >= 50 || (at > 0 && fs.statSync(dir).mtimeMs < old)) fs.rmSync(dir, { recursive: true, force: true });
  });
}

/** Puts kept copies back. A file that exists again is only replaced when it is what the discard left behind. */
export function restoreCopies(root: unknown, id: unknown): { restored: string[]; skipped: string[] } {
  const real = requireProjectDir(typeof root === "string" ? root : "");
  if (typeof id !== "string" || !/^[0-9A-Z]{26}$/.test(id)) throw bad("nothing to undo");
  const dir = path.join(keepDir(), id);
  let saved: { top: string; files: string[]; left?: Record<string, string> };
  try {
    saved = JSON.parse(fs.readFileSync(path.join(dir, "list.json"), "utf8"));
  } catch {
    throw bad("The kept copy is gone", 409);
  }
  const inside = path.relative(saved.top, real);
  const outside = path.relative(real, saved.top);
  if (inside.startsWith("..") && outside.startsWith("..")) throw bad("That copy belongs to another project");
  const [restored, skipped]: [string[], string[]] = [[], []];
  for (const name of saved.files) {
    const to = resolveWithin(saved.top, path.join(saved.top, name));
    const now = fs.existsSync(to) ? print(fs.readFileSync(to)) : null;
    if (now !== null && now !== (saved.left?.[name] ?? null)) skipped.push(name);
    else {
      ensureDir(path.dirname(to));
      fs.copyFileSync(path.join(dir, "files", name), to);
      restored.push(name);
    }
  }
  return { restored, skipped };
}

/** Remembers what a discard left on disk, so an undo can tell later edits apart. */
export function noteLeft(top: string, id: string, only?: string[]): void {
  const file = path.join(keepDir(), id, "list.json");
  const saved = JSON.parse(fs.readFileSync(file, "utf8")) as { files: string[]; left?: Record<string, string> };
  saved.left = {};
  for (const name of only ?? saved.files) {
    const at = path.join(top, name);
    if (fs.existsSync(at)) saved.left[name] = print(fs.readFileSync(at));
  }
  fs.writeFileSync(file, JSON.stringify(saved), { mode: 0o600 });
}

// ---------- actions ----------

const text = (value: unknown) => (typeof value === "string" ? value : "");

/** Runs one action from the Source control view. The answer says what to tell the user. */
export async function gitAction(op: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
  if (op === "init") {
    const real = project(body.root);
    if (await repoOf(body.root)) throw bad("This folder is already in a Git repository", 409);
    const ran = await start("git", real, [...ALWAYS, "init", "-b", "main"], { ms: READ_MS, reading: false });
    if (ran.code !== 0) throw failure(ran);
    return { done: "Git repository created" };
  }
  const repo = await needRepo(body.root);
  return inTurn(repo.top, () => act(op, body, repo));
}

async function act(op: string, body: Record<string, unknown>, repo: Repo): Promise<Record<string, unknown>> {
  const run = async (args: string[], input?: string, ms = WRITE_MS): Promise<Ran> => {
    const ran = await start("git", repo.top, [...ALWAYS, ...args], { input, ms, reading: false });
    if (ran.code !== 0) throw failure(ran);
    return ran;
  };
  /** File lists go through stdin, because a long one does not fit on a command line. */
  const withFiles = (args: string[], files: string[]) => run([...args, "--pathspec-from-file=-", "--pathspec-file-nul"], files.map((file) => `:(top,literal)${file}`).join("\0"));
  const status = async () => parseStatus(await readOk(repo.top, "status", "--porcelain=v2", "--branch", "--untracked-files=all", "-z"));
  const remote = async (): Promise<string> => {
    const names = (await readOk(repo.top, "remote")).split("\n").filter(Boolean);
    if (!names.length) throw bad("This repository has no remote yet. Publish it to GitHub first.", 409);
    return names.includes("origin") ? "origin" : names[0];
  };
  const pull = async () => {
    const how = text(body.how) || "ff";
    const flag = { ff: "--ff-only", merge: "--no-rebase", rebase: "--rebase" }[how];
    if (!flag) throw bad("unknown way to pull");
    return run(["pull", flag, "--no-edit"]);
  };
  const push = async () => {
    const now = await status();
    if (now.detached) throw bad("You are not on a branch. Create one first, then push.", 409);
    if (now.empty) throw bad("There is no commit to push yet.", 409);
    // Never forced: a push that would drop someone's commits is refused by the server.
    return now.upstream ? run(["push"]) : run(["push", "--set-upstream", await remote(), `refs/heads/${now.branch}`]);
  };

  switch (op) {
    case "stage":
      if (body.all === true) await run(["add", "--all"]);
      else await withFiles(["add", "--all"], filesOf(repo, body.files));
      return { done: "Staged" };
    case "unstage": {
      const now = await status();
      const files = body.all === true ? now.staged.flatMap((row) => [row.path, ...(row.from ? [row.from] : [])]) : filesOf(repo, body.files);
      if (!files.length) return { done: "Nothing was staged" };
      // Before the first commit there is nothing to go back to, so the file just leaves the index.
      if (now.empty) await withFiles(["rm", "--cached", "-r", "-q"], files);
      else await withFiles(["reset", "-q"], files);
      return { done: "Unstaged" };
    }
    case "discard": {
      const files = filesOf(repo, body.files);
      const now = await status();
      const known = new Map(now.changes.map((row) => [row.path, row.state]));
      const wanted = files.filter((file) => known.has(file));
      if (!wanted.length) throw bad("These files have no changes to discard", 409);
      const id = keepCopies(repo.top, wanted);
      const loose = wanted.filter((file) => known.get(file) === "untracked");
      const tracked = wanted.filter((file) => known.get(file) !== "untracked");
      try {
        if (tracked.length) await withFiles(["restore", "--worktree"], tracked);
        for (const file of loose) fs.rmSync(path.join(repo.top, file), { force: true });
      } catch (err) {
        noteLeft(repo.top, id);
        restoreCopies(repo.project, id);
        throw err;
      }
      noteLeft(repo.top, id);
      return { done: wanted.length === 1 ? `Discarded changes in ${wanted[0]}` : `Discarded changes in ${wanted.length} files`, undo: id };
    }
    case "commit": {
      const message = text(body.message).trim();
      const amend = body.amend === true;
      if (!message && !amend) throw bad("Write a commit message first");
      if (body.all === true) await run(["add", "--all"]);
      const args = ["commit", "--quiet", ...(amend ? ["--amend"] : []), ...(message ? ["--cleanup=strip", "-F", "-"] : ["--no-edit"])];
      await run(args, message);
      const subject = (await readOk(repo.top, "log", "-1", "--format=%h %s")).trim();
      if (body.push === true) {
        try {
          await push();
        } catch (err) {
          return { done: `Committed ${subject}`, warning: `The commit is saved, but the push did not work. ${(err as Error).message}` };
        }
        return { done: `Committed and pushed ${subject}` };
      }
      return { done: `Committed ${subject}` };
    }
    case "undo-commit": {
      const now = await status();
      if (now.empty) throw bad("There is no commit to undo", 409);
      if (now.upstream && now.ahead === 0) throw bad("The last commit is already on the remote, so it stays.", 409);
      if ((await read(repo.top, "rev-parse", "--verify", "-q", "HEAD^")).code !== 0) throw bad("The first commit cannot be undone here", 409);
      const message = (await readOk(repo.top, "log", "-1", "--format=%B")).trim();
      await run(["reset", "--soft", "HEAD^"]);
      return { done: "Last commit undone. Its changes are staged.", message };
    }
    case "fetch":
      await remote();
      await run(["fetch", "--prune"]);
      return { done: "Fetched" };
    case "pull":
      await remote();
      await pull();
      return { done: "Pulled" };
    case "push":
      await push();
      return { done: "Pushed" };
    case "sync": {
      await remote();
      const now = await status();
      if (now.upstream) await pull();
      const after = await status();
      if (!after.upstream || after.ahead > 0) await push();
      return { done: "In sync with the remote" };
    }
    case "switch": {
      const name = branchName(body.branch);
      const names = (await readOk(repo.top, "for-each-ref", "--format=%(refname)", "refs/heads", "refs/remotes")).split("\n");
      if (names.includes(`refs/heads/${name}`)) await run(["switch", "--no-guess", name]);
      else if (names.includes(`refs/remotes/${name}`)) await run(["switch", "--track", name]);
      else throw bad(`There is no branch "${name}"`, 409);
      return { done: `Switched to ${name}` };
    }
    case "branch": {
      const name = branchName(body.branch);
      await run(["switch", "--create", name, ...(body.at ? [commitId(body.at)] : [])]);
      return { done: `Created ${name}` };
    }
    case "delete-branch": {
      const name = branchName(body.branch);
      // -d, not -D: Git refuses when commits would be lost.
      await run(["branch", "-d", "--", name]);
      return { done: `Deleted ${name}` };
    }
    case "merge": {
      await run(["merge", "--no-edit", branchName(body.branch)]);
      return { done: `Merged ${text(body.branch)}` };
    }
    case "stash": {
      const message = text(body.message).trim();
      await run(["stash", "push", "--include-untracked", ...(message ? ["-m", message] : [])]);
      return { done: "Changes put aside in a stash" };
    }
    case "stash-pop": {
      const id = text(body.id) || "stash@{0}";
      if (!/^stash@\{\d{1,4}\}$/.test(id)) throw bad("unknown stash");
      await run(["stash", "pop", id]);
      return { done: "Stash brought back" };
    }
    case "abort": {
      const { out } = await read(repo.top, "rev-parse", "--absolute-git-dir");
      const busy = busyWith(out.trim());
      if (!busy) throw bad("Nothing is in progress", 409);
      await run([busy, "--abort"]);
      return { done: `The ${busy} was called off` };
    }
    case "publish": {
      const name = text(body.name).trim();
      if (!/^[\w.-]{1,100}$/.test(name) || name.startsWith("-")) throw bad("Use letters, digits, dots, dashes and underscores for the repository name");
      if ((await status()).empty) throw bad("Commit something first, then publish.", 409);
      const ran = await start("gh", repo.top, ["repo", "create", name, body.public === true ? "--public" : "--private", "--source", ".", "--remote", "origin", "--push"], { ms: WRITE_MS, reading: false });
      if (ran.code !== 0) throw failure(ran);
      return { done: `Published to GitHub as a ${body.public === true ? "public" : "private"} repository`, url: /https:\/\/\S+/.exec(ran.out)?.[0] };
    }
    default:
      throw new ApiError(ErrorCodes.NOT_FOUND, "unknown Git action", 404);
  }
}

/** Is the GitHub command line tool here and signed in? Asks nothing of the network beyond what `gh` does. */
export async function gitHub(root: unknown): Promise<{ installed: boolean; signedIn: boolean; account?: string; pulls: Array<{ number: number; title: string; branch: string; url: string; draft: boolean }> }> {
  const cwd = project(root);
  if (!findProgram("gh")) return { installed: false, signedIn: false, pulls: [] };
  const who = await start("gh", cwd, ["api", "user", "--jq", ".login"], { ms: READ_MS, reading: true });
  if (who.code !== 0) return { installed: true, signedIn: false, pulls: [] };
  const list = await start("gh", cwd, ["pr", "list", "--limit", "20", "--json", "number,title,headRefName,url,isDraft"], { ms: READ_MS, reading: true });
  let pulls: Array<Record<string, unknown>> = [];
  try {
    pulls = list.code === 0 ? JSON.parse(list.out) : [];
  } catch {
    // no list, no harm
  }
  return {
    installed: true,
    signedIn: true,
    account: who.out.trim(),
    pulls: pulls.map((row) => ({ number: Number(row.number), title: String(row.title), branch: String(row.headRefName), url: String(row.url), draft: Boolean(row.isDraft) })).filter((row) => /^https:\/\//.test(row.url)),
  };
}

/** What will be committed, as text for a model that writes the commit message. */
export async function gitDiffText(root: unknown, max = 24_000): Promise<string> {
  const repo = await needRepo(root);
  const cached = (await read(repo.top, "diff", "--cached", "--quiet")).code === 1;
  const which = cached ? ["--cached"] : ["HEAD"];
  // Lock files say nothing about the change and would fill the room.
  // A renamed key file counts under both names. Rows are "R100", old, new or "M", name.
  const rows = (await readOk(repo.top, "diff", "--name-status", "--find-renames=30%", "--find-copies=30%", "-z", ...which)).split("\0");
  const names: string[] = [];
  for (let at = 0; at < rows.length - 1; ) {
    const pair = /^[RC]/.test(rows[at]) ? rows.slice(at + 1, at + 3) : [rows[at + 1]];
    at += 1 + pair.length;
    names.push(...(pair.some(isPrivate) ? pair.map((name) => (isPrivate(name) ? name : `\0${name}`)) : pair));
  }
  // The same files that suggestions never send.
  const secret = names.filter((name) => name.startsWith("\0") || isPrivate(name)).map((name) => `:(exclude,top,literal)${name.replace("\0", "")}`);
  if (secret.length > 200) throw bad("Too many of these files usually hold keys or passwords. Write this message yourself.", 409);
  const skip = ["--", ".", ":(exclude,glob)**/*.lock", ":(exclude,glob)**/package-lock.json", ...secret];
  const stat = await read(repo.top, "diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--stat=100", ...which, ...skip);
  const diff = await read(repo.top, "diff", "--no-ext-diff", "--no-textconv", "--no-renames", ...which, ...skip);
  const loose = cached ? "" : (await readOk(repo.top, "ls-files", "--others", "--exclude-standard")).split("\n").filter((name) => !isPrivate(name)).slice(0, 60).join("\n");
  const all = redactSecrets(`${stat.out}\n${loose ? `New files:\n${loose}\n` : ""}\n${diff.out}`);
  if (!all.trim()) throw bad("There are no changes to describe", 409);
  return all.length > max ? `${all.slice(0, max)}\n[cut]` : all;
}
