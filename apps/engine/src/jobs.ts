// Commands an agent leaves running, such as a dev server. They belong to a chat, not to one message, so the engine
// owns them. The worker asked for permission before it handed the command over (ideas: DeepSeek Harness jobs, Hermes
// process registry).
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { isWindows, killTree, shellCommand } from "#platform";
import { redactSecrets } from "#security";
import { cleanEnv } from "./supervisor.ts";

const PER_CHAT = 5;
const IN_ALL = 12;
/** Kept in memory for each command: the newest output. */
const KEEP = 256 * 1024;
const FINISHED_KEEP = 64 * 1024;
const MAX_READ = 12_000;
const MAX_WAIT_MS = 120_000;
const REMEMBER_FINISHED = 10;

interface Job {
  id: string;
  sessionId: string;
  command: string;
  startedAt: string;
  child: ChildProcess;
  text: string;
  /** How much output was dropped from the front of `text`. */
  dropped: number;
  /** How far the agent has read, counted from the first character ever printed. */
  read: number;
  exit?: string;
  /** The agent has heard that it ended. */
  told: boolean;
  wake: Set<() => void>;
}

export interface JobView {
  id: string;
  command: string;
  startedAt: string;
  running: boolean;
  exit?: string;
  tail: string;
}

export class Jobs {
  private readonly jobs: Job[] = [];
  private count = 0;
  private readonly changed: (sessionId: string) => void;

  constructor(changed: (sessionId: string) => void) {
    this.changed = changed;
  }

  private of(sessionId: string): Job[] {
    return this.jobs.filter((job) => job.sessionId === sessionId);
  }

  start(sessionId: string, command: string, cwd: string): { ok: boolean; output: string } {
    // Starting a program with a NUL in its arguments throws, and here nobody would catch it.
    if (!command.trim() || command.includes("\0")) return { ok: false, output: "that is not a command that can be started" };
    const running = this.jobs.filter((job) => job.exit === undefined);
    if (running.filter((job) => job.sessionId === sessionId).length >= PER_CHAT || running.length >= IN_ALL) {
      return { ok: false, output: "too many commands are running in the background. Stop one with background_command first." };
    }
    const shell = shellCommand(command);
    const child = spawn(shell.file, shell.args, {
      cwd,
      env: cleanEnv() as NodeJS.ProcessEnv,
      windowsHide: true,
      windowsVerbatimArguments: shell.windowsVerbatimArguments,
      detached: !isWindows(), // its own group, so stopping it also stops what it started
      stdio: ["ignore", "pipe", "pipe"],
    });
    const job: Job = { id: `cmd_${++this.count}`, sessionId, command, startedAt: new Date().toISOString(), child, text: "", dropped: 0, read: 0, told: false, wake: new Set() };
    const wake = () => {
      for (const go of job.wake) go();
      job.wake.clear();
    };
    const take = (chunk: string) => {
      job.text += chunk;
      if (job.text.length > KEEP * 1.5) this.trim(job, KEEP);
      wake();
    };
    const end = (how: string) => {
      if (job.exit !== undefined) return;
      job.exit = how;
      this.trim(job, FINISHED_KEEP);
      wake();
      const old = this.of(sessionId).filter((other) => other.exit !== undefined).slice(0, -REMEMBER_FINISHED);
      for (const gone of old) this.jobs.splice(this.jobs.indexOf(gone), 1);
      this.changed(sessionId);
    };
    for (const stream of [child.stdout, child.stderr]) {
      stream?.setEncoding("utf8");
      stream?.on("data", take);
    }
    child.on("error", (err) => end(`did not start: ${err.message}`));
    child.on("close", (code, signal) => end(code === null ? `stopped (${signal ?? "killed"})` : `exit ${code}`));
    this.jobs.push(job);
    this.changed(sessionId);
    return { ok: true, output: `Started ${job.id} in the background: ${command}\nRead what it prints with background_command (action "output", id "${job.id}"). It keeps running after your answer, until you or the user stop it.` };
  }

  private trim(job: Job, max: number): void {
    const extra = job.text.length - max;
    if (extra <= 0) return;
    job.text = job.text.slice(extra);
    job.dropped += extra;
  }

  /** What it printed since the last read. Waits for the first new output, or the end, for up to `waitMs`. */
  async output(sessionId: string, id: string, waitMs = 0): Promise<{ ok: boolean; output: string }> {
    const job = this.of(sessionId).find((other) => other.id === id);
    if (!job) return { ok: false, output: this.unknown(sessionId, id) };
    const until = Date.now() + Math.min(Math.max(waitMs, 0), MAX_WAIT_MS);
    if (job.exit === undefined && job.dropped + job.text.length <= job.read && until > Date.now()) {
      await new Promise<void>((resolve) => {
        const heard = () => {
          clearTimeout(timer);
          // A moment more, so one read gets a whole burst and not its first line.
          setTimeout(resolve, 200);
        };
        const timer = setTimeout(() => {
          job.wake.delete(heard);
          resolve();
        }, until - Date.now());
        job.wake.add(heard);
      });
    }
    const from = Math.max(job.read - job.dropped, 0);
    let text = job.text.slice(from);
    const missed = Math.max(job.dropped - job.read, 0) + Math.max(text.length - MAX_READ, 0);
    text = text.slice(-MAX_READ);
    job.read = job.dropped + job.text.length;
    if (job.exit !== undefined) job.told = true;
    const state = job.exit === undefined ? "still running" : `ended: ${job.exit}`;
    return { ok: true, output: [`${job.id} is ${state}`, missed ? `[${missed} earlier characters left out]` : "", text.trim() || "(nothing new was printed)"].filter(Boolean).join("\n") };
  }

  stop(sessionId: string, id: string): { ok: boolean; output: string } {
    const job = this.of(sessionId).find((other) => other.id === id);
    if (!job) return { ok: false, output: this.unknown(sessionId, id) };
    if (job.exit !== undefined) return { ok: true, output: `${id} had already ended: ${job.exit}` };
    job.told = true;
    killTree(job.child);
    return { ok: true, output: `Stopped ${id}` };
  }

  private unknown(sessionId: string, id: string): string {
    const known = this.of(sessionId).map((job) => job.id).join(", ");
    return `there is no background command '${id.slice(0, 40)}' in this chat. ${known ? `Known: ${known}` : "None was started."}`;
  }

  list(sessionId: string, tail = 4_000): JobView[] {
    return this.of(sessionId).map((job) => ({ id: job.id, command: job.command, startedAt: job.startedAt, running: job.exit === undefined, exit: job.exit, tail: job.text.slice(-tail) }));
  }

  /** For the next message: what still runs, and what ended since the agent last looked. */
  note(sessionId: string): string {
    const lines = this.of(sessionId)
      .filter((job) => job.exit === undefined || !job.told)
      .map((job) => {
        return `- ${job.id} (${redactSecrets(job.command).slice(0, 200)}): ${job.exit === undefined ? "still running" : `ended by itself, ${job.exit}`}`;
      });
    return lines.length ? `Commands you started in the background in this chat:\n${lines.join("\n")}` : "";
  }

  /** The agent got the note: do not repeat what ended. */
  heard(sessionId: string): void {
    for (const job of this.of(sessionId)) if (job.exit !== undefined) job.told = true;
  }

  stopChat(sessionId: string): void {
    for (const job of this.of(sessionId)) {
      if (job.exit === undefined) killTree(job.child);
      this.jobs.splice(this.jobs.indexOf(job), 1);
    }
  }

  close(): void {
    for (const job of this.jobs) if (job.exit === undefined) killTree(job.child);
  }
}
