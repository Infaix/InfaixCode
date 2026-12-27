import os from "node:os";
import path from "node:path";
export type PermissionMode = "default" | "accept-edits" | "plan" | "bypass";
export type Decision = "allow" | "ask" | "deny";

export interface ToolPolicy {
  allow?: string[];
  deny?: string[];
}

export interface ToolRequest {
  tool: string;
  path?: string;
  command?: string;
}

export interface PolicyContext {
  mode: PermissionMode;
  policy?: ToolPolicy;
}

export interface PolicyResult {
  decision: Decision;
  reason: string;
}

// The last four are answered by the engine and only read: earlier chats, skills and saved output.
const READ_TOOLS = new Set(["read", "ls", "grep", "glob", "search_sessions", "find_skills", "load_skill", "read_output"]);
const EDIT_TOOLS = new Set(["write", "edit", "multi_edit", "notebook_edit"]);
// No workspace or network side effects: todo list state, read-only subagent delegation (budget enforced by the gate).
const SAFE_TOOLS = new Set(["todo_write", "task"]);
const NETWORK_TOOLS = new Set(["web_fetch", "web_search"]);

// Hardline: always denied, in every mode, even bypass (Doc 04 §6.1).
const HARDLINE: Array<{ re: RegExp; reason: string }> = [
  { re: /(^|[;&|]\s*)mkfs(?:\.|\s)/i, reason: "filesystem format" },
  { re: /\bdd\s[^;&|]*of=\/dev\/(?!null\b|zero\b|stdout\b|stderr\b)/i, reason: "raw device write" },
  { re: /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/, reason: "fork bomb" },
  { re: /(^|[;&|]\s*)(shutdown|reboot|halt)\b/i, reason: "host shutdown" },
  { re: /\bformat(?:\.com)?\s+(?:\/\S+\s+)*[a-z]:/i, reason: "drive format" },
  { re: /\bdiskpart\b/i, reason: "disk partitioning" },
];

/**
 * Files that decide what runs without asking: project settings, hooks and commands (.infaix), git's own config and
 * hooks (.git), and the settings of other agents, which InfaixCode can start. `~1` style segments are Windows short names, which can stand for either.
 */
export function isProtectedPath(file: string): boolean {
  return file.split(/[\\/]/).some((part) => /^(\.(infaix|git|claude|codex|opencode|cursor|gemini|mcp\.json|npmrc|yarnrc(\.yml)?|pnpmfile\.cjs|bunfig\.toml|envrc|husky|githooks|cargo|vscode|rust-analyzer\.toml)|opencode\.jsonc?|bunfig\.toml|\.?lefthook(-local)?\.(ya?ml|toml|jsonc?)|\.pre-commit-config\.yaml|rust-toolchain(\.toml)?|rust-analyzer\.toml)$/i.test(part.replace(/[. ]+$/, "").split(":")[0]) || /~\d/.test(part));
}

/** The home folder written out, or the folder that holds everyone's. */
function isHome(words: string): boolean {
  const text = words.replace(/[\\/]+/g, "/").toLowerCase();
  const home = os.homedir().replace(/[\\/]+/g, "/").toLowerCase();
  return [home, path.posix.dirname(home)].some((folder) => folder.length > 1 && new RegExp(`(^|\\s)${folder.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(/\\*?(\\.\\*)?)?(\\s|$)`).test(text));
}

/** Whether a command deletes a whole disk or home folder. Words, not one pattern: quotes, "sudo" and "then" change nothing about it. */
function deletesEverything(command: string): boolean {
  const parts = command.replace(/["'`(){}]/g, " ").split(/[;&|\r\n]+|\s(?:-c|-Command|\/c|\/k)\s/i);
  return parts.some((part) => {
    const words = part.trim().split(/\s+/);
    while (words.length > 1 && /^(sudo|doas|xargs|exec|then|do|else|time|nohup|command|env|if|\w+=\S*)$/i.test(words[0])) words.shift();
    const [first, ...rest] = words;
    const name = first.toLowerCase().replace(/^.*[\\/]/, "").replace(/\.exe$/, "");
    const root = (word: string) => /^(\/+\*?|~[\\/]?\*?|\$HOME\/?\*?|\$env:USERPROFILE\\?\*?|%USERPROFILE%\\?\*?|[a-z]:[\\/]*(\*(\.\*)?)?)$/i.test(word);
    const deep = name === "rm" || name === "remove-item" || name === "ri" ? rest.some((word) => /^-(-recursive|r|rec\w*|[a-z]*r[a-z]*)$/i.test(word) && !/^-force$/i.test(word)) : /^(rd|rmdir|del|erase)$/.test(name) && rest.some((word) => /^\/s/i.test(word));
    return deep && (rest.some(root) || isHome(rest.join(" ")));
  });
}

export function isHardlineCommand(command: string): string | undefined {
  if (deletesEverything(command)) return "recursive delete of a whole disk or home folder";
  for (const rule of HARDLINE) {
    if (rule.re.test(command)) return rule.reason;
  }
  return undefined;
}

export function evaluateTool(request: ToolRequest, context: PolicyContext): PolicyResult {
  const policy = context.policy ?? {};
  const deny = policy.deny ?? [];
  const allow = policy.allow ?? [];

  if (request.command) {
    const hardline = isHardlineCommand(request.command);
    if (hardline) return { decision: "deny", reason: `hardline: ${hardline}` };
  }
  if (deny.includes(request.tool)) {
    return { decision: "deny", reason: `tool '${request.tool}' is on the deny list` };
  }
  if (SAFE_TOOLS.has(request.tool)) {
    return { decision: "allow", reason: "no side effects" };
  }
  if (context.mode === "plan" && !READ_TOOLS.has(request.tool)) {
    return { decision: "deny", reason: "plan mode is read-only" };
  }
  if (EDIT_TOOLS.has(request.tool) && isProtectedPath(request.path ?? "")) {
    return { decision: "ask", reason: "this file controls what runs without asking, so changing it always needs approval" };
  }
  if (context.mode === "bypass") {
    return { decision: "allow", reason: "bypass mode (inside workspace)" };
  }
  if (allow.includes(request.tool)) {
    return { decision: "allow", reason: "allow list" };
  }
  if (READ_TOOLS.has(request.tool)) {
    return { decision: "allow", reason: "read-only tool" };
  }
  if (context.mode === "accept-edits" && EDIT_TOOLS.has(request.tool)) {
    return { decision: "allow", reason: "accept-edits mode" };
  }
  if (request.tool === "bash") {
    return { decision: "ask", reason: "shell command needs approval" };
  }
  if (EDIT_TOOLS.has(request.tool)) {
    return { decision: "ask", reason: "file mutation needs approval" };
  }
  if (NETWORK_TOOLS.has(request.tool)) {
    return { decision: "ask", reason: "network egress needs approval" };
  }
  return { decision: "ask", reason: `unknown tool '${request.tool}'` };
}
