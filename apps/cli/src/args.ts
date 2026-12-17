import { stdin } from "node:process";

export interface SessionArgs {
  mode: "new" | "continue" | "resume";
  sessionId?: string;
  rest: string[];
}

export interface HeadlessArgs {
  prompt?: string;
  outputFormat: "text" | "json" | "stream-json";
  inputFormat: "text" | "stream-json";
  maxTurns?: number;
  allowedTools?: string[];
  permissionMode?: "default" | "accept-edits" | "plan" | "bypass";
  model?: string;
  projectRoot?: string;
  continue: boolean;
  resume?: string;
  error?: string;
}

export function parseSessionArgs(argv: string[]): SessionArgs {
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-c" || a === "--continue") {
      return { mode: "continue", rest: argv.slice(i + 1) };
    }
    if (a === "-r" || a === "--resume") {
      const sessionId = argv[i + 1] && !argv[i + 1].startsWith("-") ? argv[i + 1] : undefined;
      const restStart = sessionId ? i + 2 : i + 1;
      return { mode: "resume", sessionId, rest: argv.slice(restStart) };
    }
  }
  return { mode: "new", rest: argv };
}

export function parseHeadlessArgs(argv: string[], stdinIsTTY: boolean = Boolean(stdin.isTTY)): HeadlessArgs | { error: string } {
  let prompt: string | undefined;
  let outputFormat: "text" | "json" | "stream-json" = "text";
  let inputFormat: "text" | "stream-json" = "text";
  let maxTurns: number | undefined;
  let allowedTools: string[] | undefined;
  let permissionMode: "default" | "accept-edits" | "plan" | "bypass" | undefined;
  let model: string | undefined;
  let projectRoot: string | undefined;
  let continueSession = false;
  let resume: string | undefined;
  let positional: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];

    if (arg === "-p" || arg === "--print") {
      if (i + 1 >= argv.length) return { error: `${arg} requires an argument` };
      prompt = argv[++i];
    } else if (arg === "-c" || arg === "--continue") {
      continueSession = true;
    } else if (arg === "-r" || arg === "--resume") {
      if (i + 1 >= argv.length) return { error: `${arg} requires an argument` };
      resume = argv[++i];
    } else if (arg === "--output-format") {
      if (i + 1 >= argv.length) return { error: `${arg} requires an argument` };
      const fmt = argv[++i];
      if (!["text", "json", "stream-json"].includes(fmt)) {
        return { error: `invalid output format: ${fmt}` };
      }
      outputFormat = fmt as "text" | "json" | "stream-json";
    } else if (arg === "--json") {
      outputFormat = "json";
    } else if (arg === "--input-format") {
      if (i + 1 >= argv.length) return { error: `${arg} requires an argument` };
      const fmt = argv[++i];
      if (!["text", "stream-json"].includes(fmt)) {
        return { error: `invalid input format: ${fmt}` };
      }
      inputFormat = fmt as "text" | "stream-json";
    } else if (arg === "--max-turns") {
      if (i + 1 >= argv.length) return { error: `${arg} requires an argument` };
      const val = parseInt(argv[++i], 10);
      if (isNaN(val) || val <= 0) return { error: `invalid max-turns: ${argv[i]}` };
      maxTurns = val;
    } else if (arg === "--allowed-tools") {
      if (i + 1 >= argv.length) return { error: `${arg} requires an argument` };
      allowedTools = argv[++i].split(",").map((s) => s.trim());
    } else if (arg === "--permission-mode") {
      if (i + 1 >= argv.length) return { error: `${arg} requires an argument` };
      const mode = argv[++i];
      if (!["default", "accept-edits", "plan", "bypass"].includes(mode)) {
        return { error: `invalid permission mode: ${mode}` };
      }
      permissionMode = mode as "default" | "accept-edits" | "plan" | "bypass";
    } else if (arg === "--model") {
      if (i + 1 >= argv.length) return { error: `${arg} requires an argument` };
      model = argv[++i];
    } else if (arg === "--project") {
      if (i + 1 >= argv.length) return { error: `${arg} requires an argument` };
      projectRoot = argv[++i];
    } else if (!arg.startsWith("-")) {
      positional.push(arg);
    } else {
      return { error: `unknown flag: ${arg}` };
    }
  }

  // If no prompt from flags, use first positional or read from stdin
  if (!prompt && positional.length > 0) {
    prompt = positional.join(" ");
  } else if (!prompt && (continueSession || resume)) {
    // OK, will continue/resume a session without a new prompt
  } else if (!prompt) {
    // Try to read from stdin if not a TTY
    if (!stdinIsTTY) {
      // Will be read later in runHeadless
    } else {
      return { error: "no prompt provided" };
    }
  }

  return {
    prompt,
    outputFormat,
    inputFormat,
    maxTurns,
    allowedTools,
    permissionMode,
    model,
    projectRoot,
    continue: continueSession,
    resume,
  };
}
