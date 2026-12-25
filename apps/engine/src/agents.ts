// Other agents that are installed on this computer. They run with their own login and limits, never with a key from here,
// and only after the user turned them on: our spending caps cannot stop them.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ApiError, ErrorCodes } from "#contracts";
import type { OutsideAgent, Settings } from "#contracts";
import { findCommand } from "#platform";

interface Known {
  id: string;
  name: string;
  program: string;
  protocol: OutsideAgent["protocol"];
  args?: string[];
  /** What pays for it. */
  plan: string;
  login: string;
  link: string;
  models?: string[];
  env?: Record<string, string>;
  /** Keeps it from obeying the settings of a folder you do not trust. Without this it does not run there. */
  careful?: string[];
  carefulEnv?: Record<string, string>;
  /** Modes it cannot keep to. */
  noPlan?: boolean;
}

/** OpenCode allows everything unless told otherwise. This makes it ask, and InfaixCode answers by its own rules. */
const OPENCODE_ASKS = JSON.stringify({ permission: { edit: "ask", bash: "ask", webfetch: "ask", external_directory: "ask" } });

const KNOWN: Known[] = [
  { id: "claude", name: "Claude Code", program: "claude", protocol: "claude", plan: "your Claude plan", login: "claude", link: "https://code.claude.com/docs/en/overview", models: ["opus", "sonnet", "haiku"], careful: ["--setting-sources", "user"] },
  { id: "codex", name: "Codex", program: "codex", protocol: "codex", plan: "your ChatGPT plan", login: "codex login", link: "https://github.com/openai/codex" },
  { id: "opencode", name: "OpenCode", program: "opencode", protocol: "acp", args: ["acp"], plan: "the providers you set up in OpenCode", login: "opencode auth login", link: "https://opencode.ai/docs", env: { OPENCODE_CONFIG_CONTENT: OPENCODE_ASKS }, carefulEnv: { OPENCODE_CONFIG_PROJECT_DISABLE: "1", OPENCODE_DISABLE_PROJECT_CONFIG: "1" } },
  { id: "antigravity", name: "Antigravity", program: "agy", protocol: "acp", args: ["acp"], plan: "your Google AI plan", login: "agy", link: "https://antigravity.google/docs/cli/acp", noPlan: true },
  { id: "gemini", name: "Gemini CLI", program: "gemini", protocol: "acp", args: ["--acp"], plan: "your Google login", login: "gemini", link: "https://github.com/google-gemini/gemini-cli", noPlan: true },
  { id: "cursor", name: "Cursor", program: "cursor-agent", protocol: "acp", args: ["acp"], plan: "your Cursor plan", login: "cursor-agent login", link: "https://cursor.com/docs/cli/acp", noPlan: true },
  { id: "copilot", name: "GitHub Copilot", program: "copilot", protocol: "acp", args: ["--acp"], plan: "your GitHub Copilot plan", login: "copilot", link: "https://github.com/github/copilot-cli", noPlan: true },
  { id: "hermes", name: "Hermes", program: "hermes", protocol: "acp", args: ["acp"], plan: "the providers you set up in Hermes", login: "hermes setup", link: "https://github.com/NousResearch/hermes-agent", noPlan: true },
];

/** Values without secrets that programs on Windows and Linux expect. */
const PLAIN = ["PATHEXT", "ProgramFiles", "ProgramFiles(x86)", "ProgramW6432", "ProgramData", "SystemDrive", "HOMEDRIVE", "HOMEPATH", "USERNAME", "USER", "LOGNAME", "PUBLIC", "OS", "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_RUNTIME_DIR", "CLAUDE_CODE_GIT_BASH_PATH", "CLAUDE_CONFIG_DIR", "CODEX_HOME"];

function find(program: string): string | undefined {
  const places = [path.join(os.homedir(), ".local", "bin"), path.join(os.homedir(), ".bun", "bin"), "/opt/homebrew/bin", "/usr/local/bin"].filter((dir) => path.isAbsolute(dir) && fs.existsSync(dir));
  return findCommand(program, [process.env.PATH ?? process.env.Path ?? "", ...places].filter(Boolean).join(path.delimiter));
}

export const isAgentRoute = (model: string) => model.startsWith("agent/");

/** For the settings page: what is here, and what is turned on. */
export function agentList(settings: Settings, look = find) {
  return KNOWN.map(({ id, name, plan, login, link, program }) => ({ id, name, plan, login, link, program, installed: Boolean(look(program)), on: settings.agents.includes(id) }));
}

/** Rows for the model menu. */
export function agentModels(settings: Settings, look = find) {
  return KNOWN.filter((agent) => settings.agents.includes(agent.id) && look(agent.program)).flatMap((agent) =>
    [undefined, ...(agent.models ?? [])].map((model) => ({
      provider: "agent", providerName: "Other agents", providerId: "agent",
      model: model ? `${agent.name}, ${model}` : agent.name,
      route: `agent/${agent.id}${model ? `:${model}` : ""}`,
      free: false, classification: "own_plan", priceIn: null, priceOut: null,
    })),
  );
}

/** The agent behind a row of the model menu, ready to run. */
export function agentFor(route: string, settings: Settings, mode: Settings["mode"], trusted: boolean, look = find): OutsideAgent {
  const [id, model] = route.slice("agent/".length).split(":");
  const known = KNOWN.find((agent) => agent.id === id);
  if (!known || (model && !known.models?.includes(model))) throw new ApiError(ErrorCodes.NOT_FOUND, `there is no agent '${route}'`);
  if (!settings.agents.includes(id)) throw new ApiError(ErrorCodes.BAD_REQUEST, `${known.name} is turned off. Turn it on in Settings, Other agents`);
  if (known.noPlan && mode === "plan") throw new ApiError(ErrorCodes.BAD_REQUEST, `${known.name} cannot promise to only plan. Choose another mode or agent`);
  if (!trusted && !known.careful && !known.carefulEnv) throw new ApiError(ErrorCodes.BAD_REQUEST, `${known.name} obeys settings it finds in this folder. Trust the folder first, in Settings, Trust and Git`);
  const file = look(known.program);
  if (!file) throw new ApiError(ErrorCodes.BAD_REQUEST, `${known.name} is not installed on this computer`);
  const env = Object.fromEntries(PLAIN.flatMap((name) => (process.env[name] ? [[name, process.env[name]!]] : [])));
  return { id, name: known.name, protocol: known.protocol, file, args: [...(known.args ?? []), ...(trusted ? [] : (known.careful ?? []))], model, login: known.login, env: { ...env, ...known.env, ...(trusted ? {} : known.carefulEnv) } };
}
