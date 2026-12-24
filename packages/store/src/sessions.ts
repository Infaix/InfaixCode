import { ulid, defaultSettings } from "#contracts";
import type { Project, Session, Settings } from "#contracts";
import type { Db } from "./db.ts";

interface ProjectRow {
  id: string;
  name: string;
  root_path: string;
  default_profile: string | null;
  created_at: string;
}

interface SessionRow {
  id: string;
  project_id: string | null;
  title: string;
  profile: string | null;
  status: Session["status"];
  created_at: string;
  updated_at: string;
}

function rowToProject(row: ProjectRow): Project {
  return { id: row.id, name: row.name, rootPath: row.root_path, defaultProfile: row.default_profile, createdAt: row.created_at };
}

function rowToSession(row: SessionRow): Session {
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

export function createProject(db: Db, input: { name: string; rootPath: string; defaultProfile?: string }): Project {
  const now = new Date().toISOString();
  const project: Project = {
    id: ulid(),
    name: input.name,
    rootPath: input.rootPath,
    defaultProfile: input.defaultProfile ?? null,
    createdAt: now,
  };
  db.prepare("INSERT INTO projects (id, name, root_path, default_profile, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)").run(
    project.id,
    project.name,
    project.rootPath,
    project.defaultProfile ?? null,
    now,
    now,
  );
  return project;
}

export function listProjects(db: Db): Project[] {
  return (db.prepare("SELECT * FROM projects ORDER BY created_at ASC").all() as unknown as ProjectRow[]).map(rowToProject);
}

export function getProject(db: Db, id: string): Project | undefined {
  const row = db.prepare("SELECT * FROM projects WHERE id = ?").get(id) as unknown as ProjectRow | undefined;
  return row ? rowToProject(row) : undefined;
}

export function findProjectByRoot(db: Db, rootPath: string): Project | undefined {
  const row = db.prepare("SELECT * FROM projects WHERE root_path = ?").get(rootPath) as unknown as ProjectRow | undefined;
  return row ? rowToProject(row) : undefined;
}

export function createSession(db: Db, input: { projectId?: string | null; title?: string; profile?: string | null }): Session {
  const now = new Date().toISOString();
  const session: Session = {
    id: ulid(),
    projectId: input.projectId ?? null,
    title: input.title ?? "New session",
    profile: input.profile ?? null,
    status: "active",
    createdAt: now,
    updatedAt: now,
  };
  db.prepare("INSERT INTO sessions (id, project_id, title, profile, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
    session.id,
    session.projectId ?? null,
    session.title,
    session.profile ?? null,
    session.status,
    now,
    now,
  );
  return session;
}

export function getSession(db: Db, id: string): Session | undefined {
  const row = db.prepare("SELECT * FROM sessions WHERE id = ?").get(id) as unknown as SessionRow | undefined;
  return row ? rowToSession(row) : undefined;
}

export function listSessions(db: Db, projectId?: string): Session[] {
  const rows = projectId
    ? (db.prepare("SELECT * FROM sessions WHERE project_id = ? ORDER BY updated_at DESC").all(projectId) as unknown as SessionRow[])
    : (db.prepare("SELECT * FROM sessions ORDER BY updated_at DESC").all() as unknown as SessionRow[]);
  return rows.map(rowToSession);
}

export function updateSessionStatus(db: Db, id: string, status: Session["status"]): void {
  db.prepare("UPDATE sessions SET status = ?, updated_at = ? WHERE id = ?").run(status, new Date().toISOString(), id);
}

export function renameSession(db: Db, id: string, title: string): void {
  db.prepare("UPDATE sessions SET title = ?, updated_at = ? WHERE id = ?").run(title, new Date().toISOString(), id);
}

/**
 * Deletes a session with its messages, approvals, to-dos and checkpoints. Spending records stay: they are the ledger.
 * Returns the saved file contents that no other checkpoint needs any more.
 */
export function deleteSession(db: Db, id: string): string[] {
  db.exec("BEGIN IMMEDIATE");
  try {
    const mine = "(SELECT id FROM checkpoints WHERE session_id = ?)";
    const blobs = db.prepare(`SELECT DISTINCT blob_sha AS sha FROM checkpoint_files WHERE blob_sha IS NOT NULL AND checkpoint_id IN ${mine}`).all(id) as Array<{ sha: string }>;
    db.prepare(`DELETE FROM checkpoint_files WHERE checkpoint_id IN ${mine}`).run(id);
    for (const table of ["checkpoints", "todos", "approvals", "agents", "events"]) db.prepare(`DELETE FROM ${table} WHERE session_id = ?`).run(id);
    db.prepare("DELETE FROM sessions WHERE id = ?").run(id);
    const used = db.prepare("SELECT 1 FROM checkpoint_files WHERE blob_sha = ? LIMIT 1");
    const free = blobs.map((row) => row.sha).filter((sha) => !used.get(sha));
    db.exec("COMMIT");
    return free;
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

export function getSettings(db: Db): Settings {
  const row = db.prepare("SELECT value_json FROM settings WHERE key = 'settings'").get() as { value_json: string } | undefined;
  if (!row) return { ...defaultSettings };
  return { ...defaultSettings, ...(JSON.parse(row.value_json) as Partial<Settings>) };
}

export function putSettings(db: Db, patch: Partial<Settings>): Settings {
  const next = { ...getSettings(db), ...patch };
  db.prepare("INSERT INTO settings (key, value_json) VALUES ('settings', ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json").run(
    JSON.stringify(next),
  );
  return next;
}
