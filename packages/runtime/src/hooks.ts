import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { shellCommand, killTree } from "#platform";

export type HookEvent = "SessionStart" | "UserPromptSubmit" | "PreToolUse" | "PostToolUse" | "Notification" | "PreCompact" | "Stop" | "SubagentStop";

export interface HookSpec {
  matcher?: string;
  command: string;
  timeoutMs?: number;
}

export type HookConfig = Partial<Record<HookEvent, HookSpec[]>>;

export interface HookRunResult {
  blocked: boolean;
  reason?: string;
  input: unknown;
  additionalContext: string[];
  ran: Array<{
    command: string;
    exitCode: number | null;
    durationMs: number;
    timedOut: boolean;
    error?: string;
  }>;
}

/**
 * Remove secret-shaped environment variables.
 * Drop names matching /KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|AUTH/i
 * and anything the existing scrub drops (see supervisor cleanEnv).
 * Also preserve system PATH/PATH to allow spawning processes.
 */
export function scrubEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const allowed = [
    "PATH",
    "Path",
    "SystemRoot",
    "windir",
    "TEMP",
    "TMP",
    "HOME",
    "USERPROFILE",
    "APPDATA",
    "LOCALAPPDATA",
    "ComSpec",
    "SHELL",
    "LANG",
    "TERM",
  ];
  const secretPattern = /KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|AUTH/i;
  const result: Record<string, string> = {};

  // Env names are case-insensitive on Windows: match the allowlist case-insensitively and keep one key per name.
  const wanted = new Set(allowed.map((k) => k.toUpperCase()));
  const seen = new Set<string>();
  for (const [key, value] of Object.entries(env)) {
    const upper = key.toUpperCase();
    if (value === undefined || !wanted.has(upper) || seen.has(upper) || secretPattern.test(key)) continue;
    seen.add(upper);
    result[key] = String(value);
  }

  return result;
}

function matchesPattern(matcher: string | undefined, toolName: string | undefined): boolean {
  // "*" or missing = all
  if (!matcher || matcher === "*") return true;
  if (!toolName) return false;
  // Anchored regex: ^...$
  try {
    const regex = new RegExp(`^${matcher}$`);
    return regex.test(toolName);
  } catch {
    return false;
  }
}

async function runHook(
  spec: HookSpec,
  event: HookEvent,
  payload: { toolName?: string; input?: unknown; [k: string]: unknown },
  currentInput: unknown,
  cwd: string,
  env: Record<string, string>,
  defaultTimeoutMs: number,
): Promise<{
  exitCode: number | null;
  durationMs: number;
  timedOut: boolean;
  error?: string;
  input?: unknown;
  additionalContext?: string;
  decision?: string;
  reason?: string;
}> {
  const startMs = Date.now();
  const timeoutMs = spec.timeoutMs ?? defaultTimeoutMs;
  const env_with_event = { ...env, INFAIX_HOOK_EVENT: event };
  const { file, args, windowsVerbatimArguments } = shellCommand(spec.command);

  let child: ChildProcess | undefined;
  let timedOut = false;
  let exitCode: number | null = null;
  let error: string | undefined;
  let stdout = "";
  let stderr = "";

  return new Promise((resolve) => {
    const timeout = setTimeout(() => {
      timedOut = true;
      killTree(child);
    }, timeoutMs);

    try {
      child = spawn(file, args, {
        cwd,
        env: env_with_event as NodeJS.ProcessEnv,
        windowsVerbatimArguments,
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
      });

      child.stdin?.write(JSON.stringify({ event, ...payload, input: currentInput }));
      child.stdin?.end();

      child.stdout?.on("data", (chunk: Buffer) => {
        const s = chunk.toString();
        if (stdout.length + s.length <= 65536) stdout += s;
      });

      child.stderr?.on("data", (chunk: Buffer) => {
        const s = chunk.toString();
        if (stderr.length + s.length <= 65536) stderr += s;
      });

      child.on("error", (err) => {
        error = err.message;
      });

      child.on("exit", (code) => {
        clearTimeout(timeout);
        exitCode = code;
        const durationMs = Date.now() - startMs;

        if (timedOut) {
          resolve({ exitCode: null, durationMs, timedOut: true, error: "timeout" });
          return;
        }

        if (error) {
          resolve({ exitCode: null, durationMs, timedOut: false, error });
          return;
        }

        // Try to parse stdout as JSON
        let decision, input, additionalContext, reason;
        try {
          const json = JSON.parse(stdout.trim());
          if (typeof json === "object" && json !== null) {
            decision = json.decision;
            input = json.input;
            additionalContext = json.additionalContext;
            reason = json.reason;
          }
        } catch {
          // not JSON; that's ok
        }

        resolve({
          exitCode,
          durationMs,
          timedOut: false,
          decision,
          input,
          additionalContext,
          reason: reason || stderr.trim() || undefined,
        });
      });
    } catch (err) {
      clearTimeout(timeout);
      resolve({
        exitCode: null,
        durationMs: Date.now() - startMs,
        timedOut: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });
}

export async function runHooks(
  event: HookEvent,
  payload: { toolName?: string; input?: unknown; [k: string]: unknown },
  config: HookConfig | undefined,
  opts: { cwd: string; trusted: boolean; env?: NodeJS.ProcessEnv; defaultTimeoutMs?: number },
): Promise<HookRunResult> {
  // If untrusted or no config, return early
  if (!opts.trusted || !config) {
    return {
      blocked: false,
      input: payload.input,
      additionalContext: [],
      ran: [],
    };
  }

  const hooks = config[event] ?? [];
  if (hooks.length === 0) {
    return {
      blocked: false,
      input: payload.input,
      additionalContext: [],
      ran: [],
    };
  }

  const scrubbed = scrubEnv(opts.env ?? process.env);
  const defaultTimeoutMs = opts.defaultTimeoutMs ?? 60_000;
  const additionalContext: string[] = [];
  const ran: HookRunResult["ran"] = [];
  let currentInput = payload.input;
  let blocked = false;
  let blockReason: string | undefined;

  for (const spec of hooks) {
    // Skip if matcher doesn't match (only applies to PreToolUse/PostToolUse)
    if (event === "PreToolUse" || event === "PostToolUse") {
      if (!matchesPattern(spec.matcher, payload.toolName as string)) {
        continue;
      }
    }

    const result = await runHook(spec, event, payload, currentInput, opts.cwd, scrubbed, defaultTimeoutMs);
    ran.push({
      command: spec.command,
      exitCode: result.exitCode,
      durationMs: result.durationMs,
      timedOut: result.timedOut,
      error: result.error,
    });

    // Handle exit 2: block with reason
    if (result.exitCode === 2) {
      blocked = true;
      blockReason = result.reason || "blocked by hook";
      break; // Stop running further hooks
    }

    // Handle exit 0: process output
    if (result.exitCode === 0) {
      // Check if decision is "block"
      if (result.decision === "block") {
        blocked = true;
        blockReason = result.reason;
        break; // Stop running further hooks
      }
      // Any other decision value is IGNORED (can't approve, can't escalate)

      // Update currentInput for PreToolUse/UserPromptSubmit only
      if ((event === "PreToolUse" || event === "UserPromptSubmit") && result.input !== undefined) {
        currentInput = result.input;
      }

      // Append additionalContext
      if (result.additionalContext) {
        additionalContext.push(result.additionalContext);
      }
    }

    // Other exit codes / spawn error: record but continue (non-blocking)
  }

  return {
    blocked,
    reason: blockReason,
    input: currentInput,
    additionalContext,
    ran,
  };
}
