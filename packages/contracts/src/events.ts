import { ulid } from "./ids.ts";

/** One event on the engine bus. Durable events are persisted; live-only events are broadcast only. */
export interface InfaixEvent<P = unknown> {
  id: string;
  type: string;
  ts: string;
  sessionId?: string;
  taskId?: string;
  agentId?: string;
  projectId?: string;
  durable: boolean;
  payload: P;
}

export interface EventContext {
  sessionId?: string;
  taskId?: string;
  agentId?: string;
  projectId?: string;
}

/** Deltas and tool output are live-only (Doc 03 §3.2). */
export function isLiveOnly(type: string): boolean {
  return type.endsWith(".delta") || type === "tool.output" || type === "context.usage";
}

export function createEvent<P>(type: string, payload: P, ctx: EventContext = {}): InfaixEvent<P> {
  return {
    id: ulid(),
    type,
    ts: new Date().toISOString(),
    ...ctx,
    durable: !isLiveOnly(type),
    payload,
  };
}
