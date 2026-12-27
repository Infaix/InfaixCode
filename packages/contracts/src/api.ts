import type { Why } from "./errors.ts";
import type { InfaixEvent } from "./events.ts";

export interface Project {
  id: string;
  name: string;
  rootPath: string;
  defaultProfile?: string | null;
  createdAt: string;
}

export interface Session {
  id: string;
  projectId?: string | null;
  title: string;
  profile?: string | null;
  status: "active" | "idle" | "closed";
  createdAt: string;
  updatedAt: string;
}

export interface Approval {
  id: string;
  kind: "tool" | "plan" | "spend" | "skill" | "memory" | "learning" | "policy";
  sessionId?: string | null;
  taskId?: string | null;
  request: unknown;
  status: "pending" | "approved" | "denied" | "expired";
  decision?: unknown;
  requestedAt: string;
  decidedAt?: string | null;
}

export interface ModelRouteView {
  provider: string;
  kind: string;
  model: string;
  free: boolean;
  classification: string;
  priceIn: number;
  priceOut: number;
  verifiedAt?: string | null;
}

export interface UsageView {
  id: string;
  ts: string;
  sessionId?: string | null;
  provider: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  estimated: boolean;
}

/** The model name that stands for "use my order". */
export const AUTO = "auto";

export interface Settings {
  model: string;
  mode: "default" | "accept-edits" | "plan" | "bypass";
  maxTurns: number;
  instructions: boolean;
  /** Offer the built-in ECC subagents and commands. */
  ecc: boolean;
  /** Take the newest Infaix skills from GitHub when an app starts. */
  syncSkills: boolean;
  /** Automatic: the models to use, best first. */
  modelOrder: string[];
  /** When every model is at its limit: wait and go on without asking. */
  waitAtLimits: boolean;
  /** How full a conversation may get, 0 to 1, before older parts are summarised. */
  compactAt: number;
  /** Tell a working agent which errors its change brought in, from the language servers on this computer. */
  checks: boolean;
  /** Commands of an agent run in a box without asking. Off until the user turns it on. */
  box: boolean;
  /** Other agents on this computer that the user turned on, such as "claude". */
  agents: string[];
  /** Skills that go with every message without being pinned. */
  alwaysSkills: string[];
  /** Models the user marked, best first, shared by the app and the command line. Unset until the first one is known. */
  favourites?: string[];
  /** Models used last, newest first. */
  recentModels?: string[];
}

/** Another agent on this computer, ready to be started by the worker. */
export interface OutsideAgent {
  id: string;
  name: string;
  protocol: "claude" | "codex" | "acp";
  file: string;
  args: string[];
  model?: string;
  /** Its own conversation to go on with. */
  resume?: string;
  /** The message with everything said before, for an agent that was not there. */
  whole?: string;
  login?: string;
  /** Added to the worker's environment. Never holds a key. */
  env?: Record<string, string>;
}

export const defaultSettings: Settings = {
  model: "echo/echo",
  mode: "default",
  maxTurns: 12,
  instructions: true,
  ecc: true,
  syncSkills: true,
  alwaysSkills: ["infaix-router", "using-superpowers", "ponytail"],
  modelOrder: [],
  waitAtLimits: false,
  compactAt: 0.85,
  checks: true,
  box: false,
  agents: [],
};

/** One message of a conversation as models take it. */
export interface HistoryMessage {
  role: string;
  content: string | null;
  tool_calls?: Array<{ id: string; type: "function"; function: { name: string; arguments: string } }>;
  tool_call_id?: string;
}

export interface RunRequest {
  type: "run";
  sessionId: string;
  projectId?: string;
  projectRoot: string;
  text: string;
  history: HistoryMessage[];
  model: string;
  /** Set when the user chose Automatic: the models that may go on, in order, when `model` cannot answer. */
  fallbacks?: Array<{ model: string; contextLimit?: number }>;
  mode: Settings["mode"];
  maxTurns: number;
  gateUrl: string;
  routeToken: string;
  instructions: string;
  /** Tightened tool policy from settings (HF-02). */
  policy?: { allow?: string[]; deny?: string[] };
  /** Trusted hook config only (HF-07); the engine strips untrusted repo hooks. */
  hooks?: Record<string, Array<{ matcher?: string; command: string; timeoutMs?: number }>>;
  contextLimit?: number;
  /** File endings the engine can check after a change. Empty when no language server fits or the folder is not trusted. */
  checks?: string[];
  /** Set when another agent answers instead of our own. */
  outside?: OutsideAgent;
  /** Where commands may run without asking. See packages/platform/src/box.ts. */
  box?: { kind: "windows" | "macos" | "linux"; helper: string; temp: string; hide: string[] };
  /** What belongs to this message only, such as what a hook added. Kept out of the instructions, so providers can reuse those. */
  context?: string;
  /** Another model answered before: older parts are summarised before this one reads them all again. */
  switched?: boolean;
  /** The user's choice of when to summarise. */
  compactAt?: number;
  /** Checkpoint for this turn (HF-05): worker snapshots files into blobDir before mutating. */
  checkpoint?: { id: string; blobDir: string };
  /** Manual /compact (HF-04): summarise history, no agent turn. */
  compactOnly?: { focus?: string };
  /** Subagents the main agent may delegate to via the task tool (HF-08). */
  subagents?: Array<{ name: string; description: string }>;
  /** Restrict the tool set (subagent child runs). */
  tools?: string[];
  /** The engine takes over commands that go on after the answer. Not for subagents: their chat ends with them. */
  background?: boolean;
  /** Where the worker saves output that is too long for the conversation. */
  outputDir?: string;
  /** Tools of the tool servers you turned on. The worker asks the engine to call them. */
  mcpTools?: McpTool[];
}

export interface McpTool {
  /** The name the model uses, such as mcp__playwright__browser_click. */
  name: string;
  server: string;
  tool: string;
  description: string;
  schema: Record<string, unknown>;
}

export interface WorkerEventLine {
  type: "event";
  event: InfaixEvent;
}

export interface WorkerApprovalLine {
  type: "approval.request";
  approval: { id: string; kind: "tool"; sessionId?: string; request: unknown; requestedAt: string };
}

/** Nobody answered in time: the worker went on without the tool. */
export interface WorkerApprovalExpiredLine {
  type: "approval.expired";
  id: string;
}

export interface WorkerDoneLine {
  type: "done";
  result: { text: string; usage?: unknown; aborted?: boolean; stopReason?: string };
}

export interface WorkerErrorLine {
  type: "error";
  message: string;
  /** When a model was the reason: which one and why. */
  model?: string;
  why?: Why;
  retryAt?: string;
}

/** Worker asks the engine to run a subagent as a child worker (HF-08). Engine answers with {type:"task.result", id, ok, output}. */
export interface WorkerTaskLine {
  type: "task.request";
  id: string;
  subagent: string;
  prompt: string;
}

/** Worker asks the engine to call a tool server. Answered with {type:"task.result", id, ok, output}. */
export interface WorkerMcpLine {
  type: "mcp.request";
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

/** Worker hands over a command the user allowed, to run in the background. Answered like a task. */
export interface WorkerJobLine {
  type: "job.request";
  id: string;
  command: string;
}

/** Answer to taking a waiting message back: whether the agent had not read it yet. */
export interface WorkerUnsteeredLine {
  type: "unsteered";
  id: string;
  taken: boolean;
}

/** A file was changed: are there new errors? Answered like a task. */
export interface WorkerCheckLine {
  type: "check.request";
  id: string;
  path: string;
  before?: string;
  after: string;
}

export type WorkerLine = WorkerCheckLine | WorkerUnsteeredLine | WorkerMcpLine | WorkerJobLine | WorkerEventLine | WorkerApprovalLine | WorkerApprovalExpiredLine | WorkerDoneLine | WorkerErrorLine | WorkerTaskLine;

/** Between the user's own words and what the app or a hook adds to one message, so the model can tell them apart. */
export const ADDED = "[Added by the app, not written by the user]";
