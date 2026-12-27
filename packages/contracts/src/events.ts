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

/** These repeat a whole state that has its own file, so storing each one would only grow the database. */
const STATE_EVENTS = new Set(["skills.synced", "flow.updated", "team.updated", "mcp.updated", "jobs.updated", "learn.updated", "skill.offer", "models.mine", "message.waiting", "message.unheard", "message.taken", "chat.wait"]);

/** Deltas and tool output are live-only (Doc 03 §3.2). */
export function isLiveOnly(type: string): boolean {
  return type.endsWith(".delta") || type === "tool.output" || type === "context.usage" || STATE_EVENTS.has(type);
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
