import type { Box } from "#platform";
import type { HistoryMessage, InfaixEvent } from "#contracts";
import type { PermissionMode, ToolPolicy } from "#security";

export interface ToolSpec {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface ToolCallRequest {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface ToolResult {
  ok: boolean;
  output: string;
  /** Something in the middle is missing. */
  cut?: boolean;
}

export interface ToolHost {
  specs: ToolSpec[];
  run(call: ToolCallRequest): Promise<ToolResult>;
  /** What checks of earlier changes found meanwhile, each told once. Waits up to this long for those still going on. */
  late?(waitMs: number): Promise<string | undefined>;
}

/** What the user is shown before saying yes. Only fields the tool really declares are filled. */
export interface ApprovalRequest {
  tool: string;
  path?: string;
  command?: string;
  url?: string;
  query?: string;
  /** What a file tool would write or replace. */
  change?: string;
  reason: string;
}

export interface ToolContext {
  /** Longer results lose their middle before the model gets them. */
  outputMax?: () => number;
  projectRoot: string;
  mode: PermissionMode;
  policy: ToolPolicy;
  sessionId?: string;
  signal?: AbortSignal;
  emit: (event: InfaixEvent) => void;
  requestApproval?: (request: ApprovalRequest) => Promise<boolean>;
  /** Called once per file before a tool mutates it (checkpoints, HF-05). */
  beforeMutation?: (absPath: string) => void | Promise<void>;
  /** PreToolUse hooks (HF-07): may block or rewrite arguments; never grant permission. */
  preToolUse?: (call: ToolCallRequest, alsoNamed?: string[]) => Promise<ToolHookOutcome>;
  /** PostToolUse hooks (HF-07): may add context for the model. */
  postToolUse?: (call: ToolCallRequest, result: ToolResult) => Promise<ToolHookOutcome>;
  /** Extra tools supplied by the host process (task, web_search with a backend). */
  extraTools?: ExtraTool[];
  /** Hands a command over to run in the background, after the same permission check as any other command. */
  startBackground?: (command: string) => Promise<ToolResult>;
  /** Saves output that is too long to show, and returns the name to read it back by. */
  saveOutput?: (text: string) => string | undefined;
  /** Asks for new errors after a change. Undefined when there are none, or nobody can tell. */
  checkFile?: AgentRunOptions["checkFile"];
  /** Commands run in here without asking. Those that need to get out ask first. */
  box?: Box;
  /** When set, only these tool names are offered and runnable (subagents, --allowed-tools). */
  allowedTools?: string[];
}

export interface ToolHookOutcome {
  blocked?: boolean;
  reason?: string;
  input?: Record<string, unknown>;
  additionalContext?: string[];
}

export interface ExtraTool {
  spec: ToolSpec;
  run(args: Record<string, unknown>): Promise<ToolResult>;
}

export interface AgentRunOptions {
  projectRoot: string;
  sessionId: string;
  agentId: string;
  gateUrl: string;
  routeToken: string;
  model: string;
  mode: PermissionMode;
  policy: ToolPolicy;
  maxTurns: number;
  systemPrompt: string;
  history: HistoryMessage[];
  text: string;
  signal: AbortSignal;
  emit: (event: InfaixEvent) => void;
  requestApproval?: ToolContext["requestApproval"];
  beforeMutation?: ToolContext["beforeMutation"];
  preToolUse?: ToolContext["preToolUse"];
  postToolUse?: ToolContext["postToolUse"];
  extraTools?: ToolContext["extraTools"];
  allowedTools?: ToolContext["allowedTools"];
  startBackground?: ToolContext["startBackground"];
  box?: Box;
  saveOutput?: ToolContext["saveOutput"];
  /** Model context window in tokens (default 32k) and auto-compaction threshold (default 0.85), HF-04. */
  contextLimit?: number;
  /** Asks for new errors after a change. Undefined when there are none, or nobody can tell. */
  checkFile?: (abs: string, before: string | undefined, after: string) => Promise<string | undefined>;
  /** What the user wrote since the run began, each once. The model reads it before its next step. */
  heard?: () => Array<{ id: string; text: string; context?: string }>;
  /** Go on with these, in order, when the model cannot answer. */
  fallbacks?: Array<{ model: string; contextLimit?: number }>;
  compactThreshold?: number;
  /** Another model answered before this one. */
  switched?: boolean;
  /** PreCompact hook: returned text is appended to the summary prompt. */
  preCompact?: () => Promise<string | void>;
}
