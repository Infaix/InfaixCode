// Search and replace over the whole project, plus the file actions of the Explorer.
import fs from "node:fs";
import path from "node:path";
import { Worker } from "node:worker_threads";
import { ApiError, ErrorCodes } from "#contracts";
import { ensureDir, toPosix } from "#platform";
import { resolveWithin } from "#security";
import { assertNotKeysFolder, isGitPath, openProjectFile, requireProjectDir, saveProjectFile } from "./files.ts";
import { keepCopies, noteLeft, restoreCopies } from "./git.ts";
import { isTrusted } from "./harness.ts";

const LIMIT = 2000;
const TIME_MS = 15_000;
const MAX_FILES = 60_000;
/** Folders that hold downloads and build results. Nobody searches them on purpose. */
const SKIP = new Set([".git", "node_modules", "target", "dist", "build", "out", ".next", ".venv", "venv", "__pycache__", ".turbo", ".cache", "coverage"]);

export interface SearchHit {
  path: string;
  lines: Array<{ line: number; text: string; marks: Array<[number, number]> }>;
}

export interface SearchJob {
  root: string;
  files: string[];
  pattern: string;
  flags: string;
  limit: number;
}

function bad(message: string, status = 400): ApiError {
  return new ApiError(status === 409 ? ErrorCodes.CONFLICT : ErrorCodes.BAD_REQUEST, message, status);
}

/** "*.ts, src" as one test on a path: a pattern with a star matches names, a plain word matches a folder or file. */
export function globs(text: string): ((file: string) => boolean) | undefined {
  const parts = text.split(",").map((part) => part.trim().replace(/\\/g, "/").replace(/^\.?\//, "").replace(/\/$/, "")).filter(Boolean).slice(0, 30);
  if (!parts.length) return undefined;
  const tests = parts.map((part) => globTest(part.slice(0, 300).toLowerCase()));
  return (file) => {
    const name = file.toLowerCase();
    return tests.some((test) => test(name));
  };
}

/**
 * One pattern as a list of steps that is walked once along the path, so no pattern can make it slow.
 * "*" stays inside a folder, "**" does not. A match starts at any folder and ends at a "/" or the end.
 */
function globTest(part: string): (file: string) => boolean {
  const steps = part.match(/\*\*\/|\*\*|[^]/g) ?? [];
  const end = steps.length;
  return (file) => {
    let now = new Set<number>();
    // Steps that may match nothing let the walk go on to the next one at once.
    const add = (to: Set<number>, at: number, fresh = true) => {
      while (!to.has(at)) {
        to.add(at);
        if (at < end && (steps[at] === "*" || steps[at] === "**" || (steps[at] === "**/" && fresh))) at++;
        else return;
      }
    };
    for (let i = 0; i <= file.length; i++) {
      if (now.has(end) && (i === file.length || file[i] === "/")) return true;
      if (i === file.length) break;
      if (i === 0 || file[i - 1] === "/") add(now, 0);
      if (now.has(end) && file[i] === "/") return true;
      const next = new Set<number>();
      for (const at of now) {
        const step = steps[at];
        if (step === "**") add(next, at);
        else if (step === "**/") {
          add(next, at, false);
          if (file[i] === "/") add(next, at + 1);
        } else if (step === "*") {
          if (file[i] !== "/") add(next, at);
        } else if (step === file[i] || (step === "?" && file[i] !== "/")) add(next, at + 1);
      }
      now = next;
    }
    return false;
  };
}

export function pattern(query: string, opts: { regex?: boolean; exact?: boolean; word?: boolean }): { pattern: string; flags: string } {
  if (!query) throw bad("Type something to search for");
  let source = opts.regex ? query : query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (opts.word) source = `(?<![\\p{L}\\p{N}_])(?:${source})(?![\\p{L}\\p{N}_])`;
  const flags = `gu${opts.exact ? "" : "i"}`;
  try {
    new RegExp(source, flags);
  } catch (err) {
    throw bad(`That pattern does not work: ${(err as Error).message.replace(/^Invalid regular expression: /, "")}`);
  }
  return { pattern: source, flags };
}

/** Project files, without links, build folders and what the top .gitignore names plainly. */
export function projectFiles(root: string): string[] {
  const ignored = new Set<string>();
  try {
    for (const line of fs.readFileSync(path.join(root, ".gitignore"), "utf8").split(/\r?\n/)) {
      const name = line.trim().replace(/^\//, "").replace(/\/$/, "");
      if (name && !/[#!*?[\]]/.test(name)) ignored.add(name);
    }
  } catch {
    // none
  }
  const files: string[] = [];
  const todo = [""];
  while (todo.length && files.length < MAX_FILES) {
    const dir = todo.shift()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(path.join(root, dir), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const name = dir ? `${dir}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (!SKIP.has(entry.name) && !ignored.has(name) && !ignored.has(entry.name)) todo.push(name);
      } else if (entry.isFile() && !ignored.has(name)) files.push(name);
    }
  }
  return files;
}

export interface SearchInput {
  query?: unknown;
  regex?: unknown;
  exact?: unknown;
  word?: unknown;
  include?: unknown;
  exclude?: unknown;
}

function prepared(root: unknown, input: SearchInput): SearchJob {
  const real = requireProjectDir(typeof root === "string" ? root : "");
  const wanted = pattern(typeof input.query === "string" ? input.query.slice(0, 2000) : "", { regex: input.regex === true, exact: input.exact === true, word: input.word === true });
  const only = globs(typeof input.include === "string" ? input.include : "");
  const without = globs(typeof input.exclude === "string" ? input.exclude : "");
  const files = projectFiles(real).filter((file) => {
    if ((only && !only(file)) || without?.(file)) return false;
    try {
      assertNotKeysFolder(path.join(real, file));
      return true;
    } catch {
      return false;
    }
  });
  return { root: real, files, ...wanted, limit: LIMIT };
}

let running: Worker | undefined;

/** A new search replaces the one before: typing on makes its answer useless. */
export async function searchProject(root: unknown, input: SearchInput): Promise<{ hits: SearchHit[]; count: number; cut: boolean; note?: string }> {
  const job = prepared(root, input);
  void running?.terminate();
  const worker = new Worker(new URL("./search-worker.ts", import.meta.url), { workerData: job });
  running = worker;
  const hits: SearchHit[] = [];
  return new Promise((resolve, reject) => {
    const total = () => hits.reduce((sum, hit) => sum + hit.lines.reduce((n, line) => n + line.marks.length, 0), 0);
    const timer = setTimeout(() => {
      void worker.terminate();
      resolve({ hits, count: total(), cut: true, note: "The search took too long and was stopped. These are the results so far." });
    }, TIME_MS);
    worker.on("message", (message: { hit?: SearchHit; done?: boolean; count?: number; cut?: boolean }) => {
      if (message.hit) hits.push(message.hit);
      if (message.done) {
        clearTimeout(timer);
        resolve({ hits, count: message.count ?? 0, cut: message.cut ?? false });
      }
    });
    worker.on("error", (err) => {
      clearTimeout(timer);
      reject(bad(`The search failed: ${err.message}`));
    });
    worker.on("exit", () => {
      clearTimeout(timer);
      if (running === worker) running = undefined;
      resolve({ hits, count: total(), cut: true, note: "A newer search replaced this one." });
    });
  });
}

/** Replaces in the files named. Copies are kept, so it can be undone. */
export function replaceInProject(root: unknown, input: SearchInput & { files?: unknown; with?: unknown }): { done: string; undo: string; files: string[] } {
  const job = prepared(root, input);
  if (typeof input.with !== "string") throw bad("'with' is required");
  if (input.regex === true) throw bad("Replacing works with plain text here. Turn off the pattern option.");
  const allowed = new Set(job.files);
  const files = Array.isArray(input.files) ? input.files.filter((file): file is string => typeof file === "string" && allowed.has(file)) : [];
  if (!files.length || files.length > 1000) throw bad("Choose the files to change first");
  const wanted = new RegExp(job.pattern, job.flags);
  const work: Array<{ file: string; text: string; version: string }> = [];
  let count = 0;
  for (const file of files) {
    const open = openProjectFile(job.root, file);
    if (open.readOnly) continue;
    const text = open.text.replace(wanted, () => (count++, input.with as string));
    if (text !== open.text) work.push({ file, text, version: open.version });
  }
  if (!work.length) throw bad("Nothing left to replace", 409);
  const undo = writeAll(job.root, work, "Nothing was replaced");
  return { done: `Replaced ${count} ${count === 1 ? "match" : "matches"} in ${work.length} ${work.length === 1 ? "file" : "files"}`, undo, files: work.map((row) => row.file) };
}

/** Changes from a language server, such as a rename: places count lines and UTF-16 units from 0. All files or none. */
export function editFiles(root: unknown, input: { files?: unknown; done?: unknown }): { done: string; undo: string; files: string[] } {
  const real = requireProjectDir(typeof root === "string" ? root : "");
  const files = Array.isArray(input.files) ? (input.files as Array<{ path?: unknown; edits?: unknown }>) : [];
  if (!files.length || files.length > 500) throw bad("'files' must name the files to change");
  const work = files.map(({ path: file, edits }) => {
    if (typeof file !== "string" || !Array.isArray(edits)) throw bad("'files' needs a path and edits");
    const open = openProjectFile(real, file);
    if (open.readOnly) throw bad(`${file}: ${open.readOnly}`, 409);
    const starts = [0];
    for (let at = open.text.indexOf("\n"); at >= 0; at = open.text.indexOf("\n", at + 1)) starts.push(at + 1);
    const place = (value: unknown) => {
      const [line, column] = Array.isArray(value) ? value : [];
      if (!Number.isInteger(line) || !Number.isInteger(column) || line < 0 || column < 0 || line >= starts.length) throw bad(`${file} has changed since the language server read it`, 409);
      const end = line + 1 < starts.length ? starts[line + 1] - 1 : open.text.length;
      return Math.min(starts[line] + column, end);
    };
    const sorted = (edits as unknown[][]).map(([from, to, text]) => ({ from: place(from), to: place(to), text: typeof text === "string" ? text : "" })).sort((a, b) => b.from - a.from);
    let text = open.text;
    let last = Infinity;
    for (const edit of sorted) {
      if (edit.to < edit.from || edit.to > last) throw bad(`the changes for ${file} overlap`);
      text = text.slice(0, edit.from) + edit.text + text.slice(edit.to);
      last = edit.from;
    }
    return { file: open.path, text, version: open.version };
  });
  const undo = writeAll(real, work, "Nothing was changed");
  const done = typeof input.done === "string" ? input.done.slice(0, 200) : "Changed";
  return { done: `${done} in ${work.length} ${work.length === 1 ? "file" : "files"}`, undo, files: work.map((row) => row.file) };
}

/** Saves every file, or puts back the ones already written. Returns the id that undoes it. */
function writeAll(root: string, work: Array<{ file: string; text: string; version: string }>, sorry: string): string {
  const undo = keepCopies(root, work.map((row) => row.file));
  const written: string[] = [];
  try {
    for (const row of work) {
      saveProjectFile(root, row.file, row.text, row.version);
      written.push(row.file);
    }
  } catch (err) {
    // One that someone else just changed is left alone.
    noteLeft(root, undo, written);
    restoreCopies(root, undo);
    throw bad(`${sorry}. ${(err as Error).message}`, 409);
  }
  noteLeft(root, undo);
  return undo;
}

// ---------- Explorer actions ----------

function place(root: unknown, name: unknown): { real: string; target: string; relative: string } {
  const real = requireProjectDir(typeof root === "string" ? root : "");
  if (typeof name !== "string" || !name.trim() || name.includes("\0")) throw bad("a name is required");
  const asked = path.resolve(real, name.trim());
  const target = resolveWithin(real, asked);
  assertNotKeysFolder(target);
  const relative = toPosix(path.relative(real, target));
  if (!relative || isGitPath(relative) || isGitPath(path.relative(real, asked))) throw bad("that cannot be changed here");
  // Acting on a link would really change what it points to.
  if (path.relative(target, asked)) throw bad("This is a link to another place. Change it in your file manager.");
  return { real, target, relative };
}

export function makeFolder(root: unknown, name: unknown): { path: string } {
  const { target, relative } = place(root, name);
  if (fs.existsSync(target)) throw bad("something with that name is already there", 409);
  ensureDir(target);
  return { path: relative };
}

export function moveFile(root: unknown, from: unknown, to: unknown): { path: string } {
  const old = place(root, from);
  const next = place(root, to);
  if (!fs.existsSync(old.target)) throw bad("the file is gone", 409);
  // On Windows a.txt and A.txt are the same file, and renaming one to the other is fine.
  if (fs.existsSync(next.target) && old.target.toLowerCase() !== next.target.toLowerCase()) throw bad("something with that name is already there", 409);
  if (next.target.startsWith(old.target + path.sep)) throw bad("a folder cannot move into itself");
  ensureDir(path.dirname(next.target));
  // Not next.target: that has the old spelling when only capitals change.
  fs.renameSync(old.target, path.resolve(next.real, String(to).trim()));
  return { path: next.relative };
}

/** Deletes a file or folder, after keeping a copy. */
export function deleteFile(root: unknown, name: unknown): { done: string; undo: string } {
  const { real, target, relative } = place(root, name);
  const stat = fs.lstatSync(target, { throwIfNoEntry: false });
  if (!stat) throw bad("it is gone already", 409);
  const files: string[] = [];
  const walk = (at: string) => {
    for (const entry of fs.readdirSync(path.join(real, at), { withFileTypes: true })) {
      const inner = `${at}/${entry.name}`;
      if (entry.isDirectory()) walk(inner);
      else if (entry.isFile()) files.push(inner);
      if (files.length > 5000) throw bad("This folder has more than 5000 files, too many to keep a copy of. Delete it in your file manager.");
    }
  };
  if (stat.isDirectory()) {
    if (fs.existsSync(path.join(target, ".git"))) throw bad("This folder is a Git repository of its own. Delete it in your file manager.");
    walk(relative);
  } else files.push(relative);
  const undo = keepCopies(real, files);
  fs.rmSync(target, { recursive: true, force: true });
  return { done: `Deleted ${relative}`, undo };
}

/** What can be run here: scripts and build commands this kind of project usually has. */
export function projectTasks(root: unknown): Array<{ name: string; command: string; from: string }> {
  const real = requireProjectDir(typeof root === "string" ? root : "");
  // These run the project's own code, so a folder you do not trust offers none.
  if (!isTrusted(real)) return [];
  const has = (file: string) => fs.existsSync(path.join(real, file));
  const tasks: Array<{ name: string; command: string; from: string }> = [];
  try {
    const scripts = (JSON.parse(fs.readFileSync(path.join(real, "package.json"), "utf8")) as { scripts?: Record<string, unknown> }).scripts ?? {};
    const tool = has("pnpm-lock.yaml") ? "pnpm" : has("yarn.lock") ? "yarn" : has("bun.lock") || has("bun.lockb") ? "bun" : "npm";
    // Names go onto a command line, so odd ones are left out.
    for (const name of Object.keys(scripts).filter((name) => /^[\w:.-]+$/.test(name) && !name.startsWith("-")).slice(0, 60)) tasks.push({ name, command: `${tool} run ${name}`, from: "package.json" });
  } catch {
    // no package.json
  }
  const add = (from: string, ...commands: string[]) => commands.forEach((command) => tasks.push({ name: command, command, from }));
  if (has("Cargo.toml")) add("Cargo.toml", "cargo run", "cargo build", "cargo test", "cargo clippy");
  if (has("go.mod")) add("go.mod", "go run .", "go build ./...", "go test ./...");
  if (has("pyproject.toml") || has("requirements.txt")) add("Python", "python -m pytest");
  try {
    for (const [, name] of fs.readFileSync(path.join(real, "Makefile"), "utf8").matchAll(/^([A-Za-z][\w-]*):(?!=)/gm)) add("Makefile", `make ${name}`);
  } catch {
    // no Makefile
  }
  return tasks.slice(0, 120);
}
