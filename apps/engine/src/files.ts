import fs from "node:fs";
import path from "node:path";
import { ApiError, ErrorCodes } from "#contracts";
import { keysFolder, toPosix } from "#platform";
import { resolveWithin } from "#security";

const SKIP_DIRS = new Set([".git", "node_modules"]);
const MAX_READ = 200_000;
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
  const real = fs.realpathSync(root);
  assertNotKeysFolder(real);
  return real;
}

function assertNotKeysFolder(target: string): void {
  const folder = keysFolder();
  if (!fs.existsSync(folder)) return;
  const keys = fs.realpathSync(folder);
  const relative = path.relative(keys, target);
  const inside = relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
  if (inside) {
    throw new ApiError(ErrorCodes.BAD_REQUEST, "the keys folder is not a project workspace");
  }
}

export function requireProjectDir(root: string): string {
  return requireRoot(root);
}

export function listProjectFiles(root: string, relative = ""): { root: string; path: string; entries: FileEntry[] } {
  const realRoot = requireRoot(root);
  const target = resolveWithin(realRoot, relative || ".");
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
