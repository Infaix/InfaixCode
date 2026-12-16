import type { InfaixEvent } from "#contracts";
import type { Db } from "./db.ts";

interface EventRow {
  id: string;
  type: string;
  ts: string;
  session_id: string | null;
  task_id: string | null;
  agent_id: string | null;
  project_id: string | null;
  payload_json: string;
}

function rowToEvent(row: EventRow): InfaixEvent {
  return {
    id: row.id,
    type: row.type,
    ts: row.ts,
    sessionId: row.session_id ?? undefined,
    taskId: row.task_id ?? undefined,
    agentId: row.agent_id ?? undefined,
    projectId: row.project_id ?? undefined,
    durable: true,
    payload: JSON.parse(row.payload_json),
  };
}

export function appendEvent(db: Db, event: InfaixEvent): InfaixEvent {
  if (!event.durable) return event;
  db.prepare(
    "INSERT OR IGNORE INTO events (id, type, ts, session_id, task_id, agent_id, project_id, payload_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(
    event.id,
    event.type,
    event.ts,
    event.sessionId ?? null,
    event.taskId ?? null,
    event.agentId ?? null,
    event.projectId ?? null,
    JSON.stringify(event.payload ?? null),
  );
  return event;
}

export interface ListEventsOptions {
  sessionId?: string;
  since?: string;
  limit?: number;
}

export function listEvents(db: Db, opts: ListEventsOptions = {}): InfaixEvent[] {
  const where: string[] = [];
  const params: Array<string | number> = [];
  if (opts.sessionId) {
    where.push("session_id = ?");
    params.push(opts.sessionId);
  }
  if (opts.since) {
    where.push("id > ?");
    params.push(opts.since);
  }
  const limit = Math.min(Math.max(opts.limit ?? 500, 1), 5000);
  const sql = `SELECT * FROM events${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY id ASC LIMIT ?`;
  params.push(limit);
  return (db.prepare(sql).all(...params) as unknown as EventRow[]).map(rowToEvent);
}

export function getEvent(db: Db, id: string): InfaixEvent | undefined {
  const row = db.prepare("SELECT * FROM events WHERE id = ?").get(id) as unknown as EventRow | undefined;
  return row ? rowToEvent(row) : undefined;
}
