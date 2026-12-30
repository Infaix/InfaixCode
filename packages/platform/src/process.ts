import { spawn } from "node:child_process";
import type { ChildProcess, StdioOptions } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface SpawnOptions {
  cwd?: string;
  env?: Record<string, string | undefined>;
  stdio?: StdioOptions;
  detached?: boolean;
}

/** Such as "win32-x64" or "darwin-arm64": what downloads for this computer are named after. */
export function platformName(): string {
  return `${process.platform}-${process.arch}`;
}

export function isWindows(): boolean {
  return process.platform === "win32";
}

export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString("hex");
}

export function spawnNode(script: string, opts: SpawnOptions = {}): ChildProcess {
  return spawn(process.execPath, [script], {
    cwd: opts.cwd,
    env: opts.env as NodeJS.ProcessEnv,
    stdio: opts.stdio ?? ["pipe", "pipe", "pipe"],
    windowsHide: true,
    detached: opts.detached ?? false,
  });
}

/** Spawn args for running a command line through the OS shell. Spread `windowsVerbatimArguments` into spawn options. */
export function shellCommand(command: string): { file: string; args: string[]; windowsVerbatimArguments: boolean } {
  if (isWindows()) {
    // cmd /s /c strips one outer quote pair; verbatim args stop Node from re-escaping inner quotes.
    return { file: process.env.ComSpec ?? "cmd.exe", args: ["/d", "/s", "/c", `"${command}"`], windowsVerbatimArguments: true };
  }
  return { file: "/bin/sh", args: ["-c", command], windowsVerbatimArguments: false };
}

/** The command of a local model app: on PATH, or where its installer puts it (apps on a Mac start with a short PATH). */
export function localProgram(kind: "lmstudio" | "ollama"): string | undefined {
  const home = os.homedir();
  if (kind === "lmstudio") return findProgram("lms", [process.env.PATH ?? process.env.Path ?? "", path.join(home, ".lmstudio", "bin")].join(path.delimiter));
  const usual = isWindows() ? [path.join(process.env.LOCALAPPDATA ?? home, "Programs", "Ollama")] : ["/opt/homebrew/bin", "/usr/local/bin", "/Applications/Ollama.app/Contents/Resources"];
  return findProgram("ollama", [process.env.PATH ?? process.env.Path ?? "", ...usual].join(path.delimiter));
}

/**
 * Full path of a program on PATH. Starting it by bare name would let Windows take one from the folder it runs in,
 * and that folder can be a project someone else wrote.
 */
export function findProgram(name: string, envPath = process.env.PATH ?? process.env.Path ?? ""): string | undefined {
  const endings = isWindows() ? [".exe", ".com"] : [""];
  for (const dir of envPath.split(path.delimiter)) {
    if (!path.isAbsolute(dir)) continue;
    for (const ending of endings) {
      const file = path.join(dir, name + ending);
      try {
        if (fs.statSync(file).isFile()) return file;
      } catch {
        // not here
      }
    }
  }
  return undefined;
}

/** How to start a program, also one that is a script on Windows. Its arguments must be ours, never someone's text. */
export function startable(file: string, args: string[]): { file: string; args: string[]; windowsVerbatimArguments?: boolean } {
  if (!isWindows() || /\.(exe|com)$/i.test(file)) return { file, args };
  // cmd reads these characters as its own, even inside quotes.
  const odd = [file, ...args].find((part) => /["%!^&|<>\r\n]/.test(part));
  if (odd !== undefined) throw new Error(`"${odd.slice(0, 60)}" has a character Windows commands cannot take here`);
  return shellCommand([file, ...args].map((part) => `"${part}"`).join(" "));
}

/** Like findProgram, and also finds the ".cmd" files that npm puts on PATH. Those have to be started through the shell. */
export function findCommand(name: string, envPath = process.env.PATH ?? process.env.Path ?? ""): string | undefined {
  const exe = findProgram(name, envPath);
  if (exe || !isWindows()) return exe;
  return envPath
    .split(path.delimiter)
    .filter((dir) => path.isAbsolute(dir) && !/["%!^&|<>]/.test(dir))
    .map((dir) => path.join(dir, `${name}.cmd`))
    .find((file) => fs.existsSync(file));
}

export function killTree(child: ChildProcess | undefined): void {
  if (!child || child.pid === undefined || child.killed) return;
  if (isWindows()) {
    // One that has ended has no tree any more, and Windows may have given its number to another program.
    if (child.exitCode !== null || child.signalCode !== null) return;
    try {
      spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" }).on("error", () => child.kill());
    } catch {
      child.kill();
    }
    return;
  }
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {
    try {
      child.kill("SIGKILL");
    } catch {
      // already gone
    }
  }
}

/** A process we may not signal is still there. */
export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Ends a process and waits until it is gone, so its files can be copied. */
export async function stopProcess(pid: number | undefined): Promise<void> {
  if (!pid || pid === process.pid) return;
  const gone = () => !isAlive(pid);
  if (await waitFor(gone, 3000, 100)) return;
  try {
    process.kill(pid, isWindows() ? "SIGKILL" : "SIGTERM");
  } catch {
    // gone already, or not ours to stop: the wait below tells which
  }
  if (!(await waitFor(gone, 5000, 100))) throw new Error(`process ${pid} did not stop`);
}

export async function waitFor(check: () => Promise<boolean> | boolean, timeoutMs = 10_000, intervalMs = 100): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if (await check()) return true;
    } catch {
      // keep waiting
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  return false;
}
