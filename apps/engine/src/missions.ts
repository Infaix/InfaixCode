// Cowork missions: a goal that keeps running agent turns until a check proves it is done.
// Patterns borrowed (not code): MausBot's board lease (an unsettled turn goes back on the loop,
// repeated failure stops it), open-cowork's loop guard (identical results in a row mean stuck),
// DS-Bot's bounded transient retry with the retry time stored on the record so it survives restart.
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import { ApiError, ErrorCodes, createEvent, ulid } from "#contracts";
import type { InfaixEvent } from "#contracts";
import { dataPath, killTree, readJson, shellCommand, writeJson, isWindows } from "#platform";
import { redactSecrets } from "#security";
import { cleanEnv } from "./supervisor.ts";

export type MissionStatus = "running" | "waiting" | "done" | "stuck" | "exhausted" | "paused" | "stopped" | "failed";

export interface MissionRound {
  n: number;
  at: string;
  ok: boolean;
  checkPassed: boolean;
  summary: string;
}

export interface Mission {
  id: string;
  sessionId: string;
  goal: string;
  check?: string;
  model?: string;
  skills: string[];
  maxRounds: number;
  round: number;
  status: MissionStatus;
  reason?: string;
  retryAt?: string;
  createdAt: string;
  updatedAt: string;
  rounds: MissionRound[];
}

export interface TurnOutcome {
  ok: boolean;
  text?: string;
  error?: string;
  aborted?: boolean;
}

export interface MissionDeps {
  /** Starts one turn; resolves once it is accepted, calls onSettled when it ends. Throws ApiError 409 when busy. */
  startTurn: (sessionId: string, text: string, skills: string[], model: string | undefined, onSettled: (o: TurnOutcome) => void) => Promise<void>;
  projectRootOf: (sessionId: string) => string | undefined;
  /** Stops the session's running turn, if any. */
  abort: (sessionId: string) => void;
  trusted: (root: string) => boolean;
  broadcast: (event: InfaixEvent) => void;
  file?: string;
  /** Injected for tests. */
  delay?: (ms: number) => Promise<void>;
}

export const DONE_MARKER = "MISSION COMPLETE";
const STUCK_REPEATS = 3;
const RETRY_MS = [2_000, 4_000, 8_000];
const BUSY_WAIT_MS = 3_000;
const CHECK_TIMEOUT_MS = 120_000;
const MAX_ROUNDS = 50;
/** One turn may not hold the loop longer than this (a hung run, or an approval nobody answers). */
const TURN_TIMEOUT_MS = 30 * 60_000;
/** How long a loop waits for a session someone else is using before it pauses. */
const BUSY_LIMIT_MS = 30 * 60_000;
const ACTIVE: MissionStatus[] = ["running", "waiting"];

export class MissionRunner {
  private missions = new Map<string, Mission>();
  private stopping = new Set<string>();
  private loops = new Set<string>();
  private file: string;
  private delay: (ms: number) => Promise<void>;

  private deps: MissionDeps;

  constructor(deps: MissionDeps) {
    this.deps = deps;
    this.file = deps.file ?? dataPath("missions.json");
    this.delay = deps.delay ?? ((ms) => new Promise((r) => setTimeout(r, ms).unref?.()));
    for (const m of readJson<Mission[]>(this.file) ?? []) this.missions.set(m.id, m);
  }

  /** Persistent: missions that were active when the engine stopped pick up where they left off. */
  resumeAll() {
    for (const m of this.missions.values()) if (ACTIVE.includes(m.status)) this.loop(m.id);
  }

  list(): Mission[] {
    return [...this.missions.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  /** Whether a loop still uses this session. */
  uses(sessionId: string): boolean {
    return [...this.missions.values()].some((m) => m.sessionId === sessionId && (ACTIVE.includes(m.status) || this.loops.has(m.id)));
  }

  /** Drops the finished missions of a session that is being deleted. */
  forget(sessionId: string): void {
    const mine = [...this.missions.values()].filter((m) => m.sessionId === sessionId);
    if (!mine.length) return;
    for (const m of mine) this.missions.delete(m.id);
    writeJson(this.file, [...this.missions.values()]);
  }

  get(id: string): Mission | undefined {
    return this.missions.get(id);
  }

  create(input: { sessionId: unknown; goal: unknown; check?: unknown; maxRounds?: unknown; skills?: unknown; model?: unknown }): Mission {
    if (typeof input.sessionId !== "string" || !input.sessionId) throw new ApiError(ErrorCodes.BAD_REQUEST, "'sessionId' is required");
    const goal = typeof input.goal === "string" ? input.goal.trim() : "";
    if (!goal) throw new ApiError(ErrorCodes.BAD_REQUEST, "'goal' is required");
    const root = this.deps.projectRootOf(input.sessionId);
    if (!root) throw new ApiError(ErrorCodes.NOT_FOUND, "session not found", 404);
    const check = typeof input.check === "string" && input.check.trim() ? input.check.trim() : undefined;
    // A check is a shell command, so it only runs in a project the user has trusted, like hooks.
    if (check && !this.deps.trusted(root)) throw new ApiError(ErrorCodes.BAD_REQUEST, "a check command needs a trusted project: trust it first", 403);
    // One mission drives a session at a time (DS-Bot's 1:1 claim).
    for (const m of this.missions.values()) {
      if (m.sessionId === input.sessionId && ACTIVE.includes(m.status)) throw new ApiError(ErrorCodes.CONFLICT, "this session already has a running mission", 409);
    }
    const n = typeof input.maxRounds === "number" && Number.isFinite(input.maxRounds) ? Math.floor(input.maxRounds) : 8;
    const now = new Date().toISOString();
    const mission: Mission = {
      id: ulid(),
      sessionId: input.sessionId,
      goal: goal.slice(0, 4000),
      check,
      model: typeof input.model === "string" && input.model ? input.model.slice(0, 200) : undefined,
      skills: Array.isArray(input.skills) ? input.skills.filter((s): s is string => typeof s === "string").slice(0, 4) : [],
      maxRounds: Math.min(Math.max(n, 1), MAX_ROUNDS),
      round: 0,
      status: "running",
      createdAt: now,
      updatedAt: now,
      rounds: [],
    };
    this.missions.set(mission.id, mission);
    this.save(mission);
    this.loop(mission.id);
    return mission;
  }

  /** Stops the check command a mission is waiting for. */
  private commands = new Map<string, AbortController>();

  stop(id: string): Mission {
    const m = this.missions.get(id);
    if (!m) throw new ApiError(ErrorCodes.NOT_FOUND, "mission not found", 404);
    if (ACTIVE.includes(m.status) || m.status === "paused") {
      const wasActive = ACTIVE.includes(m.status) && this.loops.has(id);
      this.stopping.add(id);
      this.set(m, { status: "stopped", reason: "stopped by you", retryAt: undefined });
      // Stopping the loop also stops the turn it is running, so nothing keeps spending.
      if (wasActive) this.deps.abort(m.sessionId);
      this.commands.get(id)?.abort();
    }
    return m;
  }

  /** Paused, stuck or exhausted missions can be given more rounds and run again. */
  resume(id: string, extraRounds = 4): Mission {
    const m = this.missions.get(id);
    if (!m) throw new ApiError(ErrorCodes.NOT_FOUND, "mission not found", 404);
    if (ACTIVE.includes(m.status) || m.status === "done") return m;
    this.stopping.delete(id);
    this.set(m, { status: "running", reason: undefined, retryAt: undefined, maxRounds: Math.min(m.round + extraRounds, MAX_ROUNDS) });
    this.loop(id);
    return m;
  }

  private set(m: Mission, patch: Partial<Mission>) {
    Object.assign(m, patch, { updatedAt: new Date().toISOString() });
    this.save(m);
  }

  private save(m: Mission) {
    // Keep every mission that can still run; trim only the oldest finished ones.
    const all = [...this.missions.values()];
    const finished = all.filter((x) => !ACTIVE.includes(x.status) && x.status !== "paused");
    const drop = new Set(finished.slice(0, Math.max(0, all.length - 200)).map((x) => x.id));
    for (const id of drop) this.missions.delete(id);
    writeJson(this.file, all.filter((x) => !drop.has(x.id)));
    this.deps.broadcast(createEvent("mission.updated", { mission: m }, { sessionId: m.sessionId }));
  }

  private loop(id: string) {
    if (this.loops.has(id)) return;
    this.loops.add(id);
    void this.run(id)
      .catch((err) => {
        const m = this.missions.get(id);
        if (m && ACTIVE.includes(m.status)) this.set(m, { status: "failed", reason: redactSecrets(String((err as Error)?.message ?? err)) });
      })
      .finally(() => this.loops.delete(id));
  }

  private live(m: Mission) {
    return !this.stopping.has(m.id) && ACTIVE.includes(m.status);
  }

  private async run(id: string): Promise<void> {
    const m = this.missions.get(id);
    if (!m) return;
    if (m.retryAt) {
      const wait = Date.parse(m.retryAt) - Date.now();
      if (wait > 0) await this.delay(wait);
      if (!this.live(m)) return;
      this.set(m, { retryAt: undefined, status: "running" });
    }
    let lastFailure = m.rounds.at(-1)?.checkPassed === false ? m.rounds.at(-1)!.summary : "";
    let errors = 0;
    while (this.live(m)) {
      if (m.round >= m.maxRounds) {
        this.set(m, { status: "exhausted", reason: `used all ${m.maxRounds} rounds without ${m.check ? "passing the check" : "meeting the goal"}` });
        return;
      }
      const prompt = m.round === 0 ? firstPrompt(m) : nextPrompt(m, lastFailure);
      const outcome = await this.turn(m, prompt);
      if (!outcome || !this.live(m)) return;
      if (outcome.aborted) {
        this.set(m, { status: "stopped", reason: "the turn was stopped" });
        return;
      }
      if (!outcome.ok) {
        // Transient failure: bounded backoff, retry time on the record so a restart keeps it.
        if (errors >= RETRY_MS.length) {
          this.set(m, { status: "paused", reason: `the model kept failing: ${redactSecrets(outcome.error ?? "unknown error").slice(0, 300)}` });
          return;
        }
        const retryAt = new Date(Date.now() + RETRY_MS[errors]).toISOString();
        errors++;
        this.set(m, { status: "waiting", reason: `turn failed, retrying (${errors}/${RETRY_MS.length})`, retryAt });
        await this.delay(RETRY_MS[errors - 1]);
        if (!this.live(m)) return;
        this.set(m, { status: "running", retryAt: undefined, reason: undefined });
        continue;
      }
      errors = 0;
      const round = m.round + 1;
      const check = await this.check(m, outcome.text ?? "");
      const summary = check.output.slice(-1500);
      m.rounds.push({ n: round, at: new Date().toISOString(), ok: true, checkPassed: check.passed, summary });
      if (m.rounds.length > 60) m.rounds.splice(0, m.rounds.length - 60);
      this.set(m, { round });
      if (check.passed) {
        this.set(m, { status: "done", reason: m.check ? "the check passed" : "the agent reported the goal met" });
        return;
      }
      const tail = m.rounds.slice(-STUCK_REPEATS);
      if (tail.length === STUCK_REPEATS && new Set(tail.map((r) => fingerprint(r.summary))).size === 1) {
        this.set(m, { status: "stuck", reason: `the same result ${STUCK_REPEATS} rounds in a row` });
        return;
      }
      lastFailure = summary;
    }
  }

  /** One turn; waits while the user (or another run) holds the session. */
  private async turn(m: Mission, text: string): Promise<TurnOutcome | undefined> {
    const busySince = Date.now();
    for (;;) {
      if (!this.live(m)) return undefined;
      let settle!: (o: TurnOutcome) => void;
      const settled = new Promise<TurnOutcome>((r) => (settle = r));
      try {
        await this.deps.startTurn(m.sessionId, text, m.skills, m.model, settle);
      } catch (err) {
        if (err instanceof ApiError && err.status === 409) {
          if (Date.now() - busySince > BUSY_LIMIT_MS) {
            this.set(m, { status: "paused", reason: "the session stayed busy for 30 minutes; resume when it is free" });
            return undefined;
          }
          if (m.status !== "waiting") this.set(m, { status: "waiting", reason: "the session is busy, waiting for it to finish" });
          await this.delay(BUSY_WAIT_MS);
          if (m.status === "waiting" && this.live(m)) this.set(m, { status: "running", reason: undefined });
          continue;
        }
        throw err;
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timedOut = new Promise<TurnOutcome>((resolve) => {
        timer = setTimeout(() => resolve({ ok: false, error: "turn timed out", aborted: false }), TURN_TIMEOUT_MS);
        timer.unref?.();
      });
      const outcome = await Promise.race([settled, timedOut]);
      clearTimeout(timer);
      if (outcome.error === "turn timed out") {
        this.deps.abort(m.sessionId);
        this.set(m, { status: "paused", reason: "a turn ran for 30 minutes (maybe waiting for an approval); resume to continue" });
        return undefined;
      }
      return outcome;
    }
  }

  private async check(m: Mission, reply: string): Promise<{ passed: boolean; output: string }> {
    if (!m.check) {
      // Only a reply that ends on the marker line counts, so quoting the instruction does not end the loop.
      const passed = reply.trim().split(/\r?\n/).filter((l) => l.trim()).at(-1)?.trim() === DONE_MARKER;
      return { passed, output: passed ? DONE_MARKER : redactSecrets(reply.slice(-1500)) || "(no reply)" };
    }
    const root = this.deps.projectRootOf(m.sessionId);
    if (!root || !this.deps.trusted(root)) return { passed: false, output: "check skipped: the project is no longer trusted" };
    const command = new AbortController();
    this.commands.set(m.id, command);
    try {
      return await runCheck(m.check, root, command.signal);
    } finally {
      this.commands.delete(m.id);
    }
  }
}

const checks = new Set<ChildProcess>();
export const checksRunning = () => checks.size > 0;
/** The engine is closing: a command must not go on without it. */
export function stopChecks(): void {
  for (const child of checks) killTree(child);
}

export function runCheck(command: string, cwd: string, signal?: AbortSignal, timeoutMs = CHECK_TIMEOUT_MS): Promise<{ passed: boolean; output: string }> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve({ passed: false, output: "stopped" });
    const sh = shellCommand(command);
    // Same trimmed environment as the agent worker: no engine tokens or provider keys reach the check.
    const child = spawn(sh.file, sh.args, { cwd, env: cleanEnv(), windowsHide: true, windowsVerbatimArguments: sh.windowsVerbatimArguments, stdio: ["ignore", "pipe", "pipe"], detached: !isWindows() });
    checks.add(child);
    const stop = () => killTree(child);
    signal?.addEventListener("abort", stop, { once: true });
    const over = () => {
      clearTimeout(timer);
      checks.delete(child);
      signal?.removeEventListener("abort", stop);
    };
    let out = "";
    const add = (b: Buffer) => {
      out += b.toString("utf8");
      if (out.length > 20_000) out = out.slice(-20_000);
    };
    child.stdout?.on("data", add);
    child.stderr?.on("data", add);
    const timer = setTimeout(() => {
      killTree(child);
      out += `\n[check timed out after ${Math.round(timeoutMs / 1000)}s]`;
    }, timeoutMs);
    child.on("error", (err) => {
      over();
      resolve({ passed: false, output: redactSecrets(`check could not start: ${err.message}`) });
    });
    child.on("close", (code) => {
      over();
      resolve({ passed: code === 0, output: redactSecrets(`exit ${code}\n${out.trim()}`) });
    });
  });
}

/** Ignores numbers (timings, counts) so "failed in 1.2s" and "failed in 1.3s" count as the same result. */
function fingerprint(s: string): string {
  return crypto.createHash("sha256").update(s.replace(/\d+(\.\d+)?/g, "#").trim()).digest("hex");
}

function firstPrompt(m: Mission): string {
  const done = m.check
    ? `When you think the goal is met, stop. The command \`${m.check}\` will be run to check it.`
    : `When the goal is fully met, end your reply with the exact line ${DONE_MARKER}. Do not write it otherwise.`;
  return `Mission goal:\n${m.goal}\n\nWork towards this goal now. Keep a todo list. ${done}`;
}

function nextPrompt(m: Mission, failure: string): string {
  const what = m.check ? `The check \`${m.check}\` failed:` : `The goal is not met yet. Your last reply ended with:`;
  return `Mission round ${m.round + 1} of ${m.maxRounds}. Goal:\n${m.goal}\n\n${what}\n\`\`\`\n${failure.slice(-1500)}\n\`\`\`\n\nLook at what went wrong and try a different approach if the same one failed before. Continue.`;
}
