import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { ulid } from "#contracts";
import type { Db } from "./db.ts";

interface CheckpointRow {
  id: string;
  session_id: string;
  event_id: string;
  created_at: string;
  label: string | null;
  bash_after: number;
}

interface CheckpointFileRow {
  checkpoint_id: string;
  path: string;
  blob_sha: string | null;
  existed: number;
}

export interface CheckpointInfo {
  id: string;
  eventId: string;
  createdAt: string;
  label?: string;
  bashSideEffects: boolean;
  files: number;
}

export function createCheckpoint(
  db: Db,
  opts: { sessionId: string; eventId: string; label?: string },
): string {
  const id = ulid();
  const now = new Date().toISOString();
  db.prepare(
    "INSERT INTO checkpoints (id, session_id, event_id, created_at, label, bash_after) VALUES (?, ?, ?, ?, ?, ?)",
  ).run(id, opts.sessionId, opts.eventId, now, opts.label ?? null, 0);
  return id;
}

function fileHash(content: Buffer): string {
  return crypto.createHash("sha256").update(content).digest("hex");
}

/** A saved copy, or undefined when it is missing or not whole. */
function readBlob(blobPath: string, sha: string): Buffer | undefined {
  try {
    const content = fs.readFileSync(blobPath);
    return fileHash(content) === sha ? content : undefined;
  } catch {
    return undefined;
  }
}

/** Copy a file's current bytes into the content-addressed blob store (no DB). Missing file → existed=false. */
export function writeBlob(blobDir: string, absPath: string): { blobSha: string | null; existed: boolean } {
  if (!fs.existsSync(absPath)) return { blobSha: null, existed: false };
  const content = fs.readFileSync(absPath);
  const blobSha = fileHash(content);
  const blobPath = path.join(blobDir, blobSha);
  // One that was cut off, by a full disk for example, is written again.
  if (!readBlob(blobPath, blobSha)) {
    fs.mkdirSync(blobDir, { mode: 0o700, recursive: true });
    const fresh = `${blobPath}.${process.pid}.new`;
    try {
      fs.writeFileSync(fresh, content, { mode: 0o600 });
      fs.renameSync(fresh, blobPath);
    } catch (err) {
      fs.rmSync(fresh, { force: true });
      throw err;
    }
  }
  return { blobSha, existed: true };
}

/** Record a snapshot row; the first snapshot per (checkpoint, path) wins. */
export function recordCheckpointFile(db: Db, checkpointId: string, absPath: string, blobSha: string | null, existed: boolean): void {
  db.prepare(
    "INSERT OR IGNORE INTO checkpoint_files (checkpoint_id, path, blob_sha, existed) VALUES (?, ?, ?, ?)",
  ).run(checkpointId, absPath, blobSha, existed ? 1 : 0);
}

export function snapshotFile(db: Db, blobDir: string, checkpointId: string, absPath: string): void {
  const existing = db
    .prepare("SELECT 1 FROM checkpoint_files WHERE checkpoint_id = ? AND path = ?")
    .get(checkpointId, absPath);
  if (existing) return; // first snapshot wins
  const { blobSha, existed } = writeBlob(blobDir, absPath);
  recordCheckpointFile(db, checkpointId, absPath, blobSha, existed);
}

export function markBashAfter(db: Db, sessionId: string): void {
  db.prepare(
    "UPDATE checkpoints SET bash_after = 1 WHERE session_id = ?",
  ).run(sessionId);
}

export function listCheckpoints(
  db: Db,
  sessionId: string,
): CheckpointInfo[] {
  const rows = db
    .prepare(
      "SELECT id, event_id, created_at, label, bash_after FROM checkpoints WHERE session_id = ? ORDER BY created_at DESC",
    )
    .all(sessionId) as CheckpointRow[];

  return rows.map((row) => {
    const fileCount = (
      db
        .prepare("SELECT COUNT(*) as cnt FROM checkpoint_files WHERE checkpoint_id = ?")
        .get(row.id) as { cnt: number }
    ).cnt;
    return {
      id: row.id,
      eventId: row.event_id,
      createdAt: row.created_at,
      label: row.label ?? undefined,
      bashSideEffects: row.bash_after === 1,
      files: fileCount,
    };
  });
}

/** True when target is inside root (both real paths; target's missing tail resolved against its nearest existing parent). */
function insideRoot(root: string, target: string): boolean {
  let existing = path.resolve(target);
  const tail: string[] = [];
  while (!fs.existsSync(existing) && path.dirname(existing) !== existing) {
    tail.unshift(path.basename(existing));
    existing = path.dirname(existing);
  }
  const real = path.join(fs.realpathSync(existing), ...tail);
  const rel = path.relative(fs.realpathSync(root), real);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

export function restoreCode(
  db: Db,
  blobDir: string,
  checkpointId: string,
  root?: string,
): { restored: string[]; deleted: string[]; damaged: string[] } {
  const restored: string[] = [];
  const deleted: string[] = [];
  /** Left as they are, because the saved copy is missing or not whole. */
  const damaged: string[] = [];

  // Get checkpoint's session and event
  const checkpoint = db
    .prepare("SELECT session_id, event_id FROM checkpoints WHERE id = ?")
    .get(checkpointId) as { session_id: string; event_id: string } | undefined;
  if (!checkpoint) return { restored, deleted, damaged };

  // Every file touched in this turn or any later turn of the session
  const checkpointFiles = db
    .prepare(
      "SELECT DISTINCT cf.path FROM checkpoint_files cf JOIN checkpoints c ON cf.checkpoint_id = c.id WHERE c.session_id = ? AND c.id >= ?",
    )
    .all(checkpoint.session_id, checkpointId) as Array<{ path: string }>;

  for (const file of checkpointFiles) {
    // Find earliest snapshot at-or-after this checkpoint for this path
    const laterSnapshots = db
      .prepare(
        `SELECT cf.checkpoint_id, cf.blob_sha, cf.existed, c.created_at 
         FROM checkpoint_files cf 
         JOIN checkpoints c ON cf.checkpoint_id = c.id 
         WHERE c.session_id = ? AND cf.path = ? AND c.id >= ? 
         ORDER BY c.id ASC LIMIT 1`,
      )
      .get(checkpoint.session_id, file.path, checkpointId) as
      | { checkpoint_id: string; blob_sha: string | null; existed: number; created_at: string }
      | undefined;

    if (!laterSnapshots) continue;

    const absPath = file.path;
    // Never write outside the project, whatever the DB says.
    if (root && !insideRoot(root, absPath)) continue;
    if (laterSnapshots.existed === 1 && laterSnapshots.blob_sha) {
      // Restore from blob
      const content = readBlob(path.join(blobDir, laterSnapshots.blob_sha), laterSnapshots.blob_sha);
      if (content) {
        fs.mkdirSync(path.dirname(absPath), { recursive: true });
        fs.writeFileSync(absPath, content);
        restored.push(absPath);
      } else damaged.push(absPath);
    } else if (laterSnapshots.existed === 0) {
      // Delete file
      if (fs.existsSync(absPath)) {
        fs.unlinkSync(absPath);
        deleted.push(absPath);
      }
    }
  }

  return { restored, deleted, damaged };
}

export function truncateEventsAfter(
  db: Db,
  sessionId: string,
  eventId: string,
): number {
  // ULIDs sort by time, so we delete all with id > eventId
  const result = db
    .prepare("DELETE FROM events WHERE session_id = ? AND id > ?")
    .run(sessionId, eventId);
  return result.changes;
}

export function deleteCheckpointsAfter(
  db: Db,
  sessionId: string,
  checkpointId: string,
): void {
  // Get checkpoint's id for comparison
  const checkpoint = db
    .prepare("SELECT id FROM checkpoints WHERE id = ?")
    .get(checkpointId) as { id: string } | undefined;
  if (!checkpoint) return;

  // Find all checkpoints after this one (by id, since ULIDs sort chronologically)
  const later = db
    .prepare(
      "SELECT id FROM checkpoints WHERE session_id = ? AND id > ? ORDER BY id ASC",
    )
    .all(sessionId, checkpointId) as Array<{ id: string }>;

  for (const c of later) {
    db.prepare("DELETE FROM checkpoint_files WHERE checkpoint_id = ?").run(
      c.id,
    );
    db.prepare("DELETE FROM checkpoints WHERE id = ?").run(c.id);
  }
}

export function rewind(
  db: Db,
  blobDir: string,
  checkpointId: string,
  scope: "code" | "conversation" | "both",
  root?: string,
): {
  restored: string[];
  deleted: string[];
  damaged?: string[];
  eventsRemoved: number;
  bashSideEffects: boolean;
} {
  const checkpoint = db
    .prepare("SELECT session_id, event_id, bash_after FROM checkpoints WHERE id = ?")
    .get(checkpointId) as
    | { session_id: string; event_id: string; bash_after: number }
    | undefined;
  if (!checkpoint) {
    return { restored: [], deleted: [], eventsRemoved: 0, bashSideEffects: false };
  }

  let damaged: string[] = [];
  let restored: string[] = [];
  let deleted: string[] = [];
  let eventsRemoved = 0;
  const bashSideEffects = checkpoint.bash_after === 1;

  if (scope === "code" || scope === "both") {
    const result = restoreCode(db, blobDir, checkpointId, root);
    restored = result.restored;
    damaged = result.damaged;
    deleted = result.deleted;
  }

  if (scope === "conversation" || scope === "both") {
    // Rewind goes back to *before* the turn: its own prompt event and checkpoint go too.
    eventsRemoved = Number(
      db.prepare("DELETE FROM events WHERE session_id = ? AND id >= ?").run(checkpoint.session_id, checkpoint.event_id).changes,
    );
    deleteCheckpointsAfter(db, checkpoint.session_id, checkpointId);
    db.prepare("DELETE FROM checkpoint_files WHERE checkpoint_id = ?").run(checkpointId);
    db.prepare("DELETE FROM checkpoints WHERE id = ?").run(checkpointId);
  }

  return { restored, deleted, damaged, eventsRemoved, bashSideEffects };
}

const CHANGE_TEXT_CAP = 120_000;

export interface SessionChange {
  path: string;
  existedBefore: boolean;
  existsAfter: boolean;
  before: string | null;
  after: string | null;
  binary: boolean;
  truncated: boolean;
}

function decodeChangeBytes(buf: Buffer): { text: string | null; binary: boolean; truncated: boolean } {
  if (buf.includes(0)) return { text: null, binary: true, truncated: false };
  let text = buf.toString("utf8");
  const truncated = text.length > CHANGE_TEXT_CAP;
  if (truncated) text = text.slice(0, CHANGE_TEXT_CAP);
  return { text, binary: false, truncated };
}

/** Before = first checkpoint snapshot of this path in the session. After = bytes on disk now. */
export function listSessionChanges(db: Db, blobDir: string, sessionId: string, root?: string): SessionChange[] {
  const rows = db
    .prepare(
      `SELECT DISTINCT cf.path FROM checkpoint_files cf
       JOIN checkpoints c ON cf.checkpoint_id = c.id
       WHERE c.session_id = ?
       ORDER BY cf.path`,
    )
    .all(sessionId) as Array<{ path: string }>;

  const changes: SessionChange[] = [];
  for (const row of rows) {
    const absPath = row.path;
    if (root && !insideRoot(root, absPath)) continue;
    const first = db
      .prepare(
        `SELECT cf.blob_sha, cf.existed FROM checkpoint_files cf
         JOIN checkpoints c ON cf.checkpoint_id = c.id
         WHERE c.session_id = ? AND cf.path = ?
         ORDER BY c.id ASC LIMIT 1`,
      )
      .get(sessionId, absPath) as { blob_sha: string | null; existed: number } | undefined;
    if (!first) continue;

    let before: string | null = first.existed === 1 ? "" : null;
    let after: string | null = null;
    let binary = false;
    let truncated = false;

    if (first.existed === 1 && first.blob_sha) {
      const blobPath = path.join(blobDir, first.blob_sha);
      if (fs.existsSync(blobPath)) {
        const decoded = decodeChangeBytes(fs.readFileSync(blobPath));
        before = decoded.text;
        binary = binary || decoded.binary;
        truncated = truncated || decoded.truncated;
      }
    }

    const existsAfter = fs.existsSync(absPath) && fs.statSync(absPath).isFile();
    if (existsAfter) {
      const decoded = decodeChangeBytes(fs.readFileSync(absPath));
      after = decoded.text;
      binary = binary || decoded.binary;
      truncated = truncated || decoded.truncated;
    }

    const sameText = before === after && Boolean(first.existed) === existsAfter;
    if (sameText && !binary) continue;

    const rel = root ? path.relative(root, absPath).replaceAll("\\", "/") : absPath.replaceAll("\\", "/");
    changes.push({
      path: rel,
      existedBefore: first.existed === 1,
      existsAfter,
      before,
      after,
      binary,
      truncated,
    });
  }
  return changes;
}

export function saveTodos(db: Db, sessionId: string, todos: unknown): void {
  const now = new Date().toISOString();
  db.prepare(
    "INSERT INTO todos (session_id, json, updated_at) VALUES (?, ?, ?) ON CONFLICT(session_id) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at",
  ).run(sessionId, JSON.stringify(todos), now);
}

export function loadTodos(db: Db, sessionId: string): unknown | undefined {
  const row = db
    .prepare("SELECT json FROM todos WHERE session_id = ?")
    .get(sessionId) as { json: string } | undefined;
  return row ? JSON.parse(row.json) : undefined;
}

export function pruneCheckpoints(
  db: Db,
  blobDir: string,
  opts: { olderThanDays?: number; sessionId?: string } = {},
): { checkpoints: number; blobs: number } {
  const olderThanDays = opts.olderThanDays ?? 30;
  const cutoffDate = new Date(Date.now() - olderThanDays * 24 * 3600 * 1000).toISOString();

  let where = "created_at < ?";
  const params: (string | number)[] = [cutoffDate];

  if (opts.sessionId) {
    where += " AND session_id = ?";
    params.push(opts.sessionId);
  }

  // Get all checkpoints to prune
  const toDelete = db
    .prepare(`SELECT id FROM checkpoints WHERE ${where}`)
    .all(...params) as Array<{ id: string }>;

  let checkpointCount = 0;

  for (const c of toDelete) {
    db.prepare("DELETE FROM checkpoint_files WHERE checkpoint_id = ?").run(c.id);
    db.prepare("DELETE FROM checkpoints WHERE id = ?").run(c.id);
    checkpointCount++;
  }

  // GC: find blobs no longer referenced
  const allBlobs = new Set<string>();
  if (fs.existsSync(blobDir)) {
    for (const file of fs.readdirSync(blobDir)) {
      allBlobs.add(file);
    }
  }

  const referencedBlobs = new Set<string>();
  const refs = db
    .prepare("SELECT DISTINCT blob_sha FROM checkpoint_files WHERE blob_sha IS NOT NULL")
    .all() as Array<{ blob_sha: string }>;
  for (const ref of refs) {
    referencedBlobs.add(ref.blob_sha);
  }

  let blobCount = 0;
  for (const blob of allBlobs) {
    if (!referencedBlobs.has(blob)) {
      const blobPath = path.join(blobDir, blob);
      try {
        fs.unlinkSync(blobPath);
        blobCount++;
      } catch (err) {
        // ignore if already deleted
      }
    }
  }

  return { checkpoints: checkpointCount, blobs: blobCount };
}
