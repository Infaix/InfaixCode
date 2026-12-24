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
  { re: /(^|[;&|]\s*)rm\s+-(?:[a-z]*r[a-z]*f|[a-z]*f[a-z]*r)\s+\/(?:\s|$)/i, reason: "recursive delete of /" },
  { re: /(^|[;&|]\s*)mkfs(?:\.|\s)/i, reason: "filesystem format" },
  { re: /dd\s+[^;&|]*of=\/dev\//i, reason: "raw device write" },
  { re: /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/, reason: "fork bomb" },
  { re: /(^|[;&|]\s*)(shutdown|reboot|halt)\b/i, reason: "host shutdown" },
  { re: /\bformat\s+[a-z]:/i, reason: "drive format" },
  { re: /\bdiskpart\b/i, reason: "disk partitioning" },
  { re: /Remove-Item[^;|]*-(?:Recurse|Force)[^;|]*[a-z]:\\/i, reason: "recursive delete of a drive root" },
];

/**
 * Files that decide what runs without asking: project settings, hooks and commands (.infaix) and git's own config and
 * hooks (.git). `~1` style segments are Windows short names, which can stand for either.
 */
export function isProtectedPath(file: string): boolean {
  return file.split(/[\\/]/).some((part) => /^\.(infaix|git)$/i.test(part.replace(/[. ]+$/, "").split(":")[0]) || /~\d/.test(part));
}

export function isHardlineCommand(command: string): string | undefined {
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
