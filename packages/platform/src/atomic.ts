import fs from "node:fs";
import path from "node:path";
import { ensureDir } from "./paths.ts";

export interface WriteOptions {
  mode?: number;
}

/** Temp file + rename. Mode 0600 is a shortcut for user-only ACLs (Windows chmod is advisory). */
export function writeFileAtomic(file: string, data: string, opts: WriteOptions = {}): void {
  ensureDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  // Flushed before the rename: a power cut must not leave an empty file where a good one was.
  fs.writeFileSync(tmp, data, { encoding: "utf8", mode: opts.mode ?? 0o600, flush: true });
  try {
    fs.chmodSync(tmp, opts.mode ?? 0o600);
  } catch {
    // Windows may refuse POSIX modes; the file still exists and is not world-readable by default.
  }
  fs.renameSync(tmp, file);
}

export function readJson<T>(file: string): T | undefined {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as T;
  } catch {
    return undefined;
  }
}

/** For files that are written back whole: one that cannot be read is moved aside first, so saving never destroys it. */
export function readJsonOrSetAside<T>(file: string): T | undefined {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
  try {
    return JSON.parse(text) as T;
  } catch {
    fs.renameSync(file, `${file}.damaged-${Date.now()}`);
    return undefined;
  }
}

/**
 * The entries of each list that have the right shape. When something does not, the file is copied first, so saving
 * the rest never loses it.
 */
export function keepWhole<T extends object>(file: string, saved: unknown, lists: unknown[], whole: (entry: T) => boolean): T[][] {
  let damaged = saved !== undefined && (typeof saved !== "object" || saved === null || Array.isArray(saved));
  const kept = lists.map((list) => {
    if (list === undefined) return [];
    if (!Array.isArray(list)) return (damaged = true), [];
    const good = list.filter((entry) => entry !== null && typeof entry === "object" && whole(entry as T)) as T[];
    if (good.length !== list.length) damaged = true;
    return good;
  });
  if (damaged) fs.copyFileSync(file, `${file}.damaged-${Date.now()}`);
  return kept;
}

export function writeJson(file: string, value: unknown, opts: WriteOptions = {}): void {
  writeFileAtomic(file, JSON.stringify(value, null, 2), opts);
}
