import fs from "node:fs";
import { discoveryPath, ensureDir, lockPath, readJson, writeJson } from "#platform";

/** An engine that is starting has the lock but has not said yet where it listens. */
const STARTING_MS = 90_000;

export interface Discovery {
  pid: number;
  port: number;
  token: string;
  version: string;
  /** Where this engine runs from. A checkout and an installed copy share one home, so an app has to tell them apart. */
  root?: string;
  startedAt: string;
}

export function readDiscovery(): Discovery | undefined {
  return readJson<Discovery>(discoveryPath());
}

export function writeDiscovery(value: Discovery): void {
  ensureDir(discoveryPath().replace(/[\\/][^\\/]+$/, ""));
  writeJson(discoveryPath(), value, { mode: 0o600 });
}

export function removeDiscovery(): void {
  try {
    fs.unlinkSync(discoveryPath());
  } catch {
    // absent
  }
}

/** Exclusive single-instance lock; a stale lock (dead pid) is replaced. */
export function acquireLock(): { acquired: boolean; alreadyRunning: boolean } {
  ensureDir(discoveryPath().replace(/[\\/][^\\/]+$/, ""));
  try {
    fs.writeFileSync(lockPath(), String(process.pid), { flag: "wx", mode: 0o600 });
    return { acquired: true, alreadyRunning: false };
  } catch {
    const discovery = readDiscovery();
    if (discovery && isAlive(discovery.pid)) return { acquired: false, alreadyRunning: true };
    try {
      const holder = Number(fs.readFileSync(lockPath(), "utf8"));
      // Not for ever: after a crash Windows can give the same number to another program.
      if (holder !== process.pid && isAlive(holder) && Date.now() - fs.statSync(lockPath()).mtimeMs < STARTING_MS) return { acquired: false, alreadyRunning: true };
    } catch {
      // gone or unreadable: it holds nobody back
    }
    try {
      fs.unlinkSync(lockPath());
    } catch {
      // raced
    }
    try {
      fs.writeFileSync(lockPath(), String(process.pid), { flag: "wx", mode: 0o600 });
      return { acquired: true, alreadyRunning: false };
    } catch {
      return { acquired: false, alreadyRunning: true };
    }
  }
}

export function releaseLock(): void {
  try {
    if (Number(fs.readFileSync(lockPath(), "utf8")) === process.pid) fs.unlinkSync(lockPath());
  } catch {
    // absent
  }
}

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
