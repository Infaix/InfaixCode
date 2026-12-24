import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { ApiError, ErrorCodes } from "#contracts";
import { dataPath, keysFolder, toPosix, writeFileAtomic } from "#platform";
import { resolveWithin } from "#security";

const SKIP_DIRS = new Set([".git", "node_modules"]);
const MAX_READ = 200_000;
/** What the editor opens and saves. */
const MAX_EDIT = 2_000_000;
const MAX_LIST = 400;
const MAX_MENTIONS = 20;

export interface FileEntry {
  name: string;
  path: string;
  type: "dir" | "file";
}

function requireRoot(root: string): string {
  if (!root || !path.isAbsolute(root)) {
    throw new ApiError(ErrorCodes.BAD_REQUEST, "project root must be an absolute folder path");
  }
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
    throw new ApiError(ErrorCodes.BAD_REQUEST, `folder not found: ${root}`);
  }
  const real = fs.realpathSync.native(root);
  assertNotKeysFolder(real);
  return real;
}

/** Keys and access tokens stay out of the editor, also when the project is your whole home folder. */
export function assertNotKeysFolder(target: string): void {
  const real = realPath(target);
  for (const secret of [keysFolder(), dataPath("run"), dataPath("secrets.json")]) {
    const relative = path.relative(realPath(secret), real);
    if (relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))) {
      throw new ApiError(ErrorCodes.BAD_REQUEST, "the keys folder and access tokens cannot be opened here");
    }
  }
  if (fs.existsSync(real)) assertNotLinkedSecret(real);
}

/** A hard link is a second name for the same file, so no path gives it away. */
function assertNotLinkedSecret(target: string): void {
  const stat = fs.statSync(target, { bigint: true });
  if (!stat.isFile() || stat.nlink < 2n) return;
  const inside = (folder: string) => (fs.existsSync(folder) ? fs.readdirSync(folder).map((name) => path.join(folder, name)) : []);
  for (const secret of [...inside(keysFolder()), ...inside(dataPath("run")), dataPath("secrets.json")]) {
    const other = fs.statSync(secret, { bigint: true, throwIfNoEntry: false });
    if (other && other.ino === stat.ino && other.dev === stat.dev) throw new ApiError(ErrorCodes.BAD_REQUEST, "the keys folder and access tokens cannot be opened here");
  }
}

/** The native call also expands short Windows names such as CEWET~1. For a new file, its folder is what counts. */
function realPath(target: string): string {
  const parent = path.dirname(target);
  return fs.existsSync(target) || parent === target ? fs.realpathSync.native(target) : path.join(realPath(parent), path.basename(target));
}

export function requireProjectDir(root: string): string {
  return requireRoot(root);
}

export function listProjectFiles(root: string, relative = ""): { root: string; path: string; entries: FileEntry[] } {
  const realRoot = requireRoot(root);
  const target = resolveWithin(realRoot, relative || ".");
  assertNotKeysFolder(target);
  if (!fs.existsSync(target) || !fs.statSync(target).isDirectory()) {
    throw new ApiError(ErrorCodes.BAD_REQUEST, "path is not a folder");
  }
  const entries: FileEntry[] = [];
  for (const entry of fs.readdirSync(target, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const abs = path.join(target, entry.name);
    let type: "dir" | "file" = entry.isDirectory() ? "dir" : "file";
    try {
      const resolved = resolveWithin(realRoot, abs);
      if (fs.statSync(resolved).isDirectory()) type = "dir";
    } catch {
      continue;
    }
    const rel = toPosix(path.relative(realRoot, abs));
    entries.push({ name: entry.name, path: rel, type });
    if (entries.length >= MAX_LIST) break;
  }
  entries.sort((a, b) => {
    if (a.type !== b.type) return a.type === "dir" ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
  return { root: realRoot, path: toPosix(path.relative(realRoot, target)), entries };
}

export function readProjectFile(root: string, relative: string): { root: string; path: string; text: string; truncated: boolean } {
  if (!relative) throw new ApiError(ErrorCodes.BAD_REQUEST, "path is required");
  const realRoot = requireRoot(root);
  const target = resolveWithin(realRoot, relative);
  assertNotKeysFolder(target);
  if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
    throw new ApiError(ErrorCodes.BAD_REQUEST, "path is not a file");
  }
  const stat = fs.statSync(target);
  const fd = fs.openSync(target, "r");
  try {
    const size = Math.min(stat.size, MAX_READ);
    const buf = Buffer.alloc(size);
    fs.readSync(fd, buf, 0, size, 0);
    if (buf.includes(0)) throw new ApiError(ErrorCodes.BAD_REQUEST, "binary files are not previewed");
    return {
      root: realRoot,
      path: toPosix(path.relative(realRoot, target)),
      text: buf.toString("utf8"),
      truncated: stat.size > MAX_READ,
    };
  } finally {
    fs.closeSync(fd);
  }
}

export interface EditableFile {
  path: string;
  text: string;
  /** Identifies the bytes on disk. A save must name the version it started from. */
  version: string;
  /** Why the editor must not save this file. */
  readOnly?: string;
}

const versionOf = (data: Buffer) => createHash("sha256").update(data).digest("hex");

/**
 * Whether a path inside a project goes through Git's own folder. Windows opens it under other names too: with dots or
 * spaces after it, as a stream (".git::$DATA"), or by its short name (GIT~1).
 */
export function isGitPath(relative: string): boolean {
  return relative.split(/[\\/]/).some((part) => {
    const name = part.split(":")[0].replace(/[. ]+$/, "").toLowerCase();
    return name === ".git" || /^git~\d+$/.test(name);
  });
}

/** The whole file for the editor, or a clear reason why it can only be looked at. */
export function openProjectFile(root: string, relative: string): EditableFile {
  const preview = readProjectFile(root, relative);
  const target = path.join(preview.root, preview.path);
  if (isGitPath(preview.path)) return { path: preview.path, text: preview.text, version: "", readOnly: "Git keeps this file itself, so it cannot be changed here." };
  if (fs.statSync(target).size > MAX_EDIT) {
    return { path: preview.path, text: preview.text, version: "", readOnly: "This file is over 2 MB, so only its start is shown." };
  }
  const data = fs.readFileSync(target);
  if (data.includes(0)) throw new ApiError(ErrorCodes.BAD_REQUEST, "binary files are not previewed");
  const text = data.toString("utf8");
  // Saving text that did not decode cleanly would damage it.
  const readOnly = Buffer.from(text, "utf8").equals(data) ? undefined : "This file is not UTF-8 text, so it cannot be saved here.";
  return { path: preview.path, text, version: versionOf(data), readOnly };
}

/**
 * Saves what you typed. `version` is the one the file was opened with, or null for a new file. A file that changed in
 * the meantime is refused with 409, so nobody's edit is lost without being asked.
 */
export function saveProjectFile(root: string, relative: unknown, text: unknown, version: unknown): { path: string; version: string } {
  if (typeof relative !== "string" || !relative.trim()) throw new ApiError(ErrorCodes.BAD_REQUEST, "path is required");
  if (typeof text !== "string") throw new ApiError(ErrorCodes.BAD_REQUEST, "text is required");
  if (version !== null && typeof version !== "string") throw new ApiError(ErrorCodes.BAD_REQUEST, "version is required");
  const data = Buffer.from(text, "utf8");
  if (data.length > MAX_EDIT) throw new ApiError(ErrorCodes.BAD_REQUEST, "files over 2 MB cannot be saved here");
  const realRoot = requireRoot(root);
  const target = resolveWithin(realRoot, relative);
  assertNotKeysFolder(target);
  // Its settings and hooks decide which programs Git runs.
  if (isGitPath(relative) || isGitPath(path.relative(realRoot, target))) throw new ApiError(ErrorCodes.BAD_REQUEST, "Git keeps this file itself, so it cannot be changed here");
  const stat = fs.existsSync(target) ? fs.statSync(target) : undefined;
  if (stat && !stat.isFile()) throw new ApiError(ErrorCodes.BAD_REQUEST, "path is not a file");
  if (version === null) {
    if (stat) throw new ApiError(ErrorCodes.CONFLICT, "a file with that name already exists", 409);
  } else if (!stat) {
    throw new ApiError(ErrorCodes.CONFLICT, "the file was deleted or moved since you opened it", 409);
  } else if (versionOf(fs.readFileSync(target)) !== version) {
    throw new ApiError(ErrorCodes.CONFLICT, "the file changed on disk since you opened it", 409);
  }
  writeFileAtomic(target, text, { mode: stat ? stat.mode & 0o777 : 0o644 });
  return { path: toPosix(path.relative(realRoot, target)), version: versionOf(data) };
}

export function mentionProjectFiles(root: string, query: string, limit = MAX_MENTIONS): string[] {
  const realRoot = requireRoot(root);
  const needle = query.replace(/^@/, "").replace(/\\/g, "/").toLowerCase();
  const found: string[] = [];
  walk(realRoot, realRoot, needle, found, limit, 0);
  return found;
}

function walk(realRoot: string, dir: string, needle: string, found: string[], limit: number, depth: number): void {
  if (found.length >= limit || depth > 8) return;
  let entries: fs.Dirent[] = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (found.length >= limit) return;
    if (SKIP_DIRS.has(entry.name)) continue;
    const abs = path.join(dir, entry.name);
    let resolved: string;
    try {
      resolved = resolveWithin(realRoot, abs);
    } catch {
      continue;
    }
    const rel = toPosix(path.relative(realRoot, resolved));
    if (entry.isDirectory()) {
      walk(realRoot, resolved, needle, found, limit, depth + 1);
      continue;
    }
    if (!needle || rel.toLowerCase().includes(needle)) found.push(rel);
  }
}
