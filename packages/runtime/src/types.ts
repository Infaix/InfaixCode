import type { InfaixEvent } from "#contracts";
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
}

export interface ToolHost {
  specs: ToolSpec[];
  run(call: ToolCallRequest): Promise<ToolResult>;
}

export interface ToolContext {
  projectRoot: string;
  mode: PermissionMode;
  policy: ToolPolicy;
  sessionId?: string;
  signal?: AbortSignal;
  emit: (event: InfaixEvent) => void;
  requestApproval?: (request: { tool: string; path?: string; command?: string; reason: string }) => Promise<boolean>;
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
  history: Array<{ role: string; content: string }>;
  text: string;
  signal: AbortSignal;
  emit: (event: InfaixEvent) => void;
  requestApproval?: ToolContext["requestApproval"];
}
