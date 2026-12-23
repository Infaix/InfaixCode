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
  fs.writeFileSync(tmp, data, { encoding: "utf8", mode: opts.mode ?? 0o600 });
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

export function writeJson(file: string, value: unknown, opts: WriteOptions = {}): void {
  writeFileAtomic(file, JSON.stringify(value, null, 2), opts);
}
