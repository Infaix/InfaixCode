// Turns a session's stored events into one readable timeline: what ran, for how long, what it cost,
// and who said yes. Nothing is stored for this; every number comes from the event log.
import type { InfaixEvent } from "#contracts";
import { type Db, listEvents } from "#store";

export type TraceKind = "you" | "model" | "tool" | "approval" | "note" | "end";
export interface TraceRow {
  id: string;
  kind: TraceKind;
  /** Short name: the tool, the model, or what happened. */
  title: string;
  /** One line that says what it was about. */
  detail: string;
  at: string;
  /** Milliseconds it took; missing where there is nothing to measure. */
  ms?: number;
  state: "ok" | "failed" | "denied" | "stopped" | "waiting" | "info";
  input?: string;
  output?: string;
  inputTokens?: number;
  outputTokens?: number;
  costUsd?: number;
  /** The provider sent no usage, so the numbers are our own estimate. */
  estimated?: boolean;
}
export interface Trace {
  rows: TraceRow[];
  /** Older rows that were left out. */
  dropped: number;
  totals: { tools: number; failed: number; approvals: number; modelCalls: number; inputTokens: number; outputTokens: number; costUsd: number; modelMs: number; toolMs: number };
}

const MAX_ROWS = 600;
type Payload = Record<string, unknown>;

const text = (value: unknown): string => (typeof value === "string" ? value : "");
const count = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0);
const line = (value: string): string => {
  const flat = value.replace(/\s+/g, " ").trim();
  return flat.length > 160 ? `${flat.slice(0, 159)}…` : flat;
};

/** The argument that says most about a call. */
function about(input: unknown): string {
  if (!input || typeof input !== "object") return "";
  const args = input as Payload;
  for (const key of ["command", "path", "pattern", "query", "url", "description", "prompt", "name"]) {
    if (text(args[key])) return line(text(args[key]));
  }
  const first = Object.entries(args).find(([, value]) => typeof value === "string" && value);
  return first ? line(`${first[0]}: ${first[1] as string}`) : "";
}

export function traceOf(events: Iterable<InfaixEvent>, running: boolean): Trace {
  const rows: TraceRow[] = [];
  const tools = new Map<string, { row: TraceRow; start: number }>();
  const asks = new Map<string, { row: TraceRow; start: number }>();
  // When the run last had nothing left to wait for: the model's time starts there.
  let ready: number | undefined;
  const closeOpen = () => {
    for (const { row } of [...tools.values(), ...asks.values()]) row.state = "stopped";
    tools.clear();
    asks.clear();
  };
  for (const event of events) {
    const payload = (event.payload ?? {}) as Payload;
    const now = Date.parse(event.ts);
    const call = text(payload.id);
    const add = (kind: TraceKind, title: string, detail: string, state: TraceRow["state"] = "info"): TraceRow => {
      const row: TraceRow = { id: event.id, kind, title, detail, at: event.ts, state };
      rows.push(row);
      // Older rows only count towards the totals, so their text need not stay in memory.
      const old = rows[rows.length - 1 - MAX_ROWS];
      if (old) old.input = old.output = undefined;
      return row;
    };
    switch (event.type) {
      case "message.user":
        closeOpen();
        ready = now;
        add("you", "You", line(text(payload.text)));
        break;
      case "tool.requested": {
        const row = add("tool", text(payload.name) || "tool", about(payload.arguments), "waiting");
        row.input = JSON.stringify(payload.arguments ?? {}, null, 2).slice(0, 8000);
        tools.set(call, { row, start: now });
        break;
      }
      case "tool.denied": {
        const open = tools.get(call);
        if (open) {
          open.row.state = "denied";
          open.row.output = text(payload.reason);
        }
        break;
      }
      case "tool.finished": {
        const open = tools.get(call);
        if (open) {
          open.row.ms = Math.max(0, now - open.start);
          if (open.row.state !== "denied") {
            open.row.state = payload.ok === true ? "ok" : "failed";
            open.row.output = text(payload.output);
          }
          tools.delete(call);
        }
        ready = now;
        break;
      }
      case "usage.recorded": {
        const row = add("model", text(payload.model) || "model", payload.purpose === "compaction" ? "Summarised the conversation" : "", "ok");
        row.inputTokens = count(payload.inputTokens);
        row.outputTokens = count(payload.outputTokens);
        row.costUsd = count(payload.costUsd);
        if (payload.estimated === true) row.estimated = true;
        if (ready !== undefined) row.ms = Math.max(0, now - ready);
        ready = now;
        break;
      }
      case "approval.requested": {
        const request = (payload.request ?? {}) as Payload;
        const row = add("approval", text(request.tool) || text(request.name) || "approval", about(request), "waiting");
        asks.set(text(payload.id), { row, start: now });
        break;
      }
      case "approval.decided": {
        const open = asks.get(text(payload.id));
        if (open) {
          open.row.state = payload.expired === true ? "stopped" : payload.approved === true ? "ok" : "denied";
          open.row.ms = Math.max(0, now - open.start);
          asks.delete(text(payload.id));
        }
        break;
      }
      case "mode.changed":
        add("note", "Mode changed", text(payload.mode));
        break;
      case "session.rewound":
        add("note", "Went back to a checkpoint", text(payload.scope));
        break;
      case "context.pruned":
        add("note", "Cleared old tool output", "");
        break;
      case "context.compacted":
        add("note", "Summarised the conversation", "");
        break;
      case "context.compact_failed":
        add("note", "Could not summarise", line(text(payload.reason)), "failed");
        break;
      case "hook.ran":
        add("note", "Hook", line([text(payload.event), text(payload.reason)].filter(Boolean).join(": ")), payload.blocked === true ? "denied" : "ok");
        break;
      case "agent.settled": {
        closeOpen();
        const failed = payload.ok !== true;
        add("end", payload.aborted === true ? "Stopped" : failed ? "Failed" : "Finished", failed ? line(text(payload.error)) : "", payload.aborted === true ? "stopped" : failed ? "failed" : "ok");
        break;
      }
    }
  }
  if (!running) closeOpen();
  const totals: Trace["totals"] = { tools: 0, failed: 0, approvals: 0, modelCalls: 0, inputTokens: 0, outputTokens: 0, costUsd: 0, modelMs: 0, toolMs: 0 };
  for (const row of rows) {
    if (row.kind === "tool") {
      totals.tools += 1;
      totals.toolMs += row.ms ?? 0;
      if (row.state === "failed") totals.failed += 1;
    } else if (row.kind === "approval") totals.approvals += 1;
    else if (row.kind === "model") {
      totals.modelCalls += 1;
      totals.modelMs += row.ms ?? 0;
      totals.inputTokens += row.inputTokens ?? 0;
      totals.outputTokens += row.outputTokens ?? 0;
      totals.costUsd += row.costUsd ?? 0;
    }
  }
  return { rows: rows.slice(-MAX_ROWS), dropped: Math.max(0, rows.length - MAX_ROWS), totals };
}

function* allEvents(db: Db, sessionId: string): Generator<InfaixEvent> {
  const size = 1000;
  let since: string | undefined;
  for (;;) {
    const page = listEvents(db, { sessionId, since, limit: size });
    yield* page;
    if (page.length < size) return;
    since = page.at(-1)!.id;
  }
}

export function sessionTrace(db: Db, sessionId: string, running: boolean): Trace {
  return traceOf(allEvents(db, sessionId), running);
}
