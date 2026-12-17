import { ulid } from "#contracts";
import type { InfaixEvent, Session } from "#contracts";
import type { Db } from "./db.ts";
import { getSession, createSession } from "./sessions.ts";
import { listEvents, appendEvent, getEvent } from "./events.ts";

export function forkSession(db: Db, sessionId: string, fromEventId: string, title?: string): Session {
  const sourceSession = getSession(db, sessionId);
  if (!sourceSession) throw new Error(`Session ${sessionId} not found`);

  const fromEvent = getEvent(db, fromEventId);
  if (!fromEvent) throw new Error(`Event ${fromEventId} not found`);
  if (fromEvent.sessionId !== sessionId) throw new Error(`Event ${fromEventId} is not in session ${sessionId}`);

  db.exec("BEGIN IMMEDIATE");
  try {
    const now = new Date().toISOString();
    const newSession: Session = {
      id: ulid(),
      projectId: sourceSession.projectId,
      title: title ?? `${sourceSession.title} (fork)`,
      profile: sourceSession.profile,
      status: "active",
      createdAt: now,
      updatedAt: now,
    };

    db.prepare(
      "INSERT INTO sessions (id, project_id, title, profile, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).run(
      newSession.id,
      newSession.projectId ?? null,
      newSession.title,
      newSession.profile ?? null,
      newSession.status,
      now,
      now,
    );

    // Copy all events up to and including fromEventId
    const sourceEvents = listEvents(db, { sessionId, limit: 10000 });
    for (const event of sourceEvents) {
      if (event.id > fromEventId) break;
      const newEventId = ulid();
      db.prepare(
        "INSERT INTO events (id, type, ts, session_id, task_id, agent_id, project_id, payload_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      ).run(
        newEventId,
        event.type,
        event.ts,
        newSession.id,
        event.taskId ?? null,
        event.agentId ?? null,
        event.projectId ?? null,
        JSON.stringify(event.payload ?? null),
      );
    }

    // Append fork event
    const forkEventId = ulid();
    db.prepare(
      "INSERT INTO events (id, type, ts, session_id, task_id, agent_id, project_id, payload_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(
      forkEventId,
      "session.forked",
      now,
      newSession.id,
      null,
      null,
      newSession.projectId ?? null,
      JSON.stringify({ fromSessionId: sourceSession.id, fromEventId }),
    );

    db.exec("COMMIT");
    return newSession;
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

export function lastSessionForProject(db: Db, projectId: string): Session | undefined {
  const row = db
    .prepare("SELECT * FROM sessions WHERE project_id = ? ORDER BY updated_at DESC LIMIT 1")
    .get(projectId) as unknown as
    | {
        id: string;
        project_id: string | null;
        title: string;
        profile: string | null;
        status: Session["status"];
        created_at: string;
        updated_at: string;
      }
    | undefined;
  if (!row) return undefined;
  return {
    id: row.id,
    projectId: row.project_id,
    title: row.title,
    profile: row.profile,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function listSessionsForProject(db: Db, projectId: string, limit = 20): Session[] {
  const rows = db
    .prepare(
      `SELECT * FROM sessions WHERE project_id = ? ORDER BY updated_at DESC LIMIT ?`,
    )
    .all(projectId, limit) as unknown as Array<{
    id: string;
    project_id: string | null;
    title: string;
    profile: string | null;
    status: Session["status"];
    created_at: string;
    updated_at: string;
  }>;
  return rows.map((row) => ({
    id: row.id,
    projectId: row.project_id,
    title: row.title,
    profile: row.profile,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }));
}

export function historyFromEvents(events: InfaixEvent[]): Array<{ role: "user" | "assistant"; content: string }> {
  const history: Array<{ role: "user" | "assistant"; content: string }> = [];
  for (const event of events) {
    const payload = event.payload as Record<string, unknown>;
    if (event.type === "message.user") {
      const text = String(payload.text ?? "");
      if (text) history.push({ role: "user", content: text });
    } else if (event.type === "message.assistant.final") {
      const content = String(payload.content ?? "");
      if (content) history.push({ role: "assistant", content });
    } else if (event.type === "context.compacted" && typeof payload.summary === "string" && payload.summary) {
      // A compaction replaces earlier history with its summary plus the turns it kept verbatim.
      history.length = 0;
      history.push({ role: "user", content: `[Conversation summary]\n${payload.summary}` });
      for (const m of Array.isArray(payload.kept) ? (payload.kept as Array<{ role?: unknown; content?: unknown }>) : []) {
        if ((m.role === "user" || m.role === "assistant") && typeof m.content === "string" && m.content) {
          history.push({ role: m.role, content: m.content });
        }
      }
    }
  }
  return history;
}
