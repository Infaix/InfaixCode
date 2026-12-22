import { ulid } from "#contracts";
import type { Approval } from "#contracts";
import type { Db } from "./db.ts";

interface ApprovalRow {
  id: string;
  kind: Approval["kind"];
  session_id: string | null;
  task_id: string | null;
  request_json: string;
  status: Approval["status"];
  decision_json: string | null;
  requested_at: string;
  decided_at: string | null;
}

function rowToApproval(row: ApprovalRow): Approval {
  return {
    id: row.id,
    kind: row.kind,
    sessionId: row.session_id,
    taskId: row.task_id,
    request: JSON.parse(row.request_json),
    status: row.status,
    decision: row.decision_json ? JSON.parse(row.decision_json) : undefined,
    requestedAt: row.requested_at,
    decidedAt: row.decided_at,
  };
}

export function createApproval(
  db: Db,
  input: { id?: string; kind: Approval["kind"]; sessionId?: string; taskId?: string; request: unknown },
): Approval {
  const approval: Approval = {
    id: input.id ?? ulid(),
    kind: input.kind,
    sessionId: input.sessionId ?? null,
    taskId: input.taskId ?? null,
    request: input.request,
    status: "pending",
    requestedAt: new Date().toISOString(),
  };
  db.prepare(
    "INSERT INTO approvals (id, kind, session_id, task_id, request_json, status, requested_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
  ).run(approval.id, approval.kind, approval.sessionId ?? null, approval.taskId ?? null, JSON.stringify(approval.request), approval.status, approval.requestedAt);
  return approval;
}

export function getApproval(db: Db, id: string): Approval | undefined {
  const row = db.prepare("SELECT * FROM approvals WHERE id = ?").get(id) as unknown as ApprovalRow | undefined;
  return row ? rowToApproval(row) : undefined;
}

export function listApprovals(db: Db, status?: Approval["status"]): Approval[] {
  const rows = status
    ? (db.prepare("SELECT * FROM approvals WHERE status = ? ORDER BY requested_at ASC").all(status) as unknown as ApprovalRow[])
    : (db.prepare("SELECT * FROM approvals ORDER BY requested_at DESC LIMIT 200").all() as unknown as ApprovalRow[]);
  return rows.map(rowToApproval);
}

export function decideApproval(db: Db, id: string, approved: boolean, decision: unknown = { approved }): Approval | undefined {
  const status: Approval["status"] = approved ? "approved" : "denied";
  db.prepare("UPDATE approvals SET status = ?, decision_json = ?, decided_at = ? WHERE id = ? AND status = 'pending'").run(
    status,
    JSON.stringify(decision),
    new Date().toISOString(),
    id,
  );
  return getApproval(db, id);
}

/** Closes requests nobody can answer any more: one, all of a session, or (at engine start) every one. Returns their ids. */
export function expireApprovals(db: Db, only: { id?: string; sessionId?: string } = {}): string[] {
  const rows = db
    .prepare("UPDATE approvals SET status = 'expired', decided_at = ? WHERE status = 'pending' AND (? IS NULL OR id = ?) AND (? IS NULL OR session_id = ?) RETURNING id")
    .all(new Date().toISOString(), only.id ?? null, only.id ?? null, only.sessionId ?? null, only.sessionId ?? null) as Array<{ id: string }>;
  return rows.map((row) => row.id);
}
