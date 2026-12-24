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
  /** Automatic: the models to use, best first. */
  modelOrder: string[];
  /** How full a conversation may get, 0 to 1, before older parts are summarised. */
  compactAt: number;
}

export const defaultSettings: Settings = {
  model: "echo/echo",
  mode: "default",
  maxTurns: 12,
  instructions: true,
  ecc: true,
  modelOrder: [],
  compactAt: 0.85,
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

export type WorkerLine = WorkerMcpLine | WorkerJobLine | WorkerEventLine | WorkerApprovalLine | WorkerApprovalExpiredLine | WorkerDoneLine | WorkerErrorLine | WorkerTaskLine;
