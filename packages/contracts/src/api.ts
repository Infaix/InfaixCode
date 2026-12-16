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

export interface Settings {
  model: string;
  mode: "default" | "accept-edits" | "plan" | "bypass";
  maxTurns: number;
  instructions: boolean;
}

export const defaultSettings: Settings = {
  model: "echo/echo",
  mode: "default",
  maxTurns: 12,
  instructions: true,
};

export interface RunRequest {
  type: "run";
  sessionId: string;
  projectId?: string;
  projectRoot: string;
  text: string;
  history: Array<{ role: string; content: string }>;
  model: string;
  mode: Settings["mode"];
  maxTurns: number;
  gateUrl: string;
  routeToken: string;
  instructions: string;
}

export interface WorkerEventLine {
  type: "event";
  event: InfaixEvent;
}

export interface WorkerApprovalLine {
  type: "approval.request";
  approval: { id: string; kind: "tool"; sessionId?: string; request: unknown; requestedAt: string };
}

export interface WorkerDoneLine {
  type: "done";
  result: { text: string; usage?: unknown; aborted?: boolean };
}

export interface WorkerErrorLine {
  type: "error";
  message: string;
}

export type WorkerLine = WorkerEventLine | WorkerApprovalLine | WorkerDoneLine | WorkerErrorLine;
