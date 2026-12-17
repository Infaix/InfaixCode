import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { DatabaseSync } from "node:sqlite";
import { ulid } from "#contracts";
import { migrate } from "#store";
import {
  createCheckpoint,
  snapshotFile,
  markBashAfter,
  listCheckpoints,
  restoreCode,
  truncateEventsAfter,
  deleteCheckpointsAfter,
  rewind,
  saveTodos,
  loadTodos,
  pruneCheckpoints,
} from "../packages/store/src/checkpoints.ts";

describe("checkpoints", () => {
  test("createCheckpoint creates checkpoint with correct fields", () => {
    const db = new DatabaseSync(":memory:");
    migrate(db);
    const sessionId = ulid();
    const eventId = ulid();

    const checkpointId = createCheckpoint(db, {
      sessionId,
      eventId,
      label: "test",
    });

    const row = db
      .prepare("SELECT * FROM checkpoints WHERE id = ?")
      .get(checkpointId) as any;
    assert.ok(row);
    assert.strictEqual(row.session_id, sessionId);
    assert.strictEqual(row.event_id, eventId);
    assert.strictEqual(row.label, "test");
    assert.strictEqual(row.bash_after, 0);
  });

  test("snapshotFile stores file content and metadata", () => {
    const db = new DatabaseSync(":memory:");
    migrate(db);
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
    const blobDir = path.join(tmpDir, "blobs");

    try {
      const checkpointId = ulid();
      const testFile = path.join(tmpDir, "test.txt");
      const content = Buffer.from("hello world");
      fs.writeFileSync(testFile, content);

      snapshotFile(db, blobDir, checkpointId, testFile);

      const row = db
        .prepare(
          "SELECT path, blob_sha, existed FROM checkpoint_files WHERE checkpoint_id = ? AND path = ?",
        )
        .get(checkpointId, testFile) as any;
      assert.ok(row);
      assert.strictEqual(row.existed, 1);
      assert.ok(row.blob_sha);

      // Verify blob was written
      const blobPath = path.join(blobDir, row.blob_sha);
      assert.ok(fs.existsSync(blobPath));
      const restored = fs.readFileSync(blobPath);
      assert.ok(Buffer.from(content).equals(restored));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("snapshotFile handles missing files", () => {
    const db = new DatabaseSync(":memory:");
    migrate(db);
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
    const blobDir = path.join(tmpDir, "blobs");

    try {
      const checkpointId = ulid();
      const missingFile = path.join(tmpDir, "missing.txt");

      snapshotFile(db, blobDir, checkpointId, missingFile);

      const row = db
        .prepare(
          "SELECT path, blob_sha, existed FROM checkpoint_files WHERE checkpoint_id = ? AND path = ?",
        )
        .get(checkpointId, missingFile) as any;
      assert.ok(row);
      assert.strictEqual(row.existed, 0);
      assert.strictEqual(row.blob_sha, null);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("snapshotFile first snapshot wins", () => {
    const db = new DatabaseSync(":memory:");
    migrate(db);
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
    const blobDir = path.join(tmpDir, "blobs");

    try {
      const checkpointId = ulid();
      const testFile = path.join(tmpDir, "test.txt");

      // First snapshot
      fs.writeFileSync(testFile, "first");
      snapshotFile(db, blobDir, checkpointId, testFile);
      const firstRow = db
        .prepare(
          "SELECT blob_sha FROM checkpoint_files WHERE checkpoint_id = ? AND path = ?",
        )
        .get(checkpointId, testFile) as any;

      // Try to snapshot again with different content
      fs.writeFileSync(testFile, "second");
      snapshotFile(db, blobDir, checkpointId, testFile);
      const secondRow = db
        .prepare(
          "SELECT blob_sha FROM checkpoint_files WHERE checkpoint_id = ? AND path = ?",
        )
        .get(checkpointId, testFile) as any;

      assert.strictEqual(firstRow.blob_sha, secondRow.blob_sha);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("markBashAfter sets bash_after flag", () => {
    const db = new DatabaseSync(":memory:");
    migrate(db);
    const sessionId = ulid();
    const eventId1 = ulid();
    const eventId2 = ulid();

    createCheckpoint(db, { sessionId, eventId: eventId1 });
    createCheckpoint(db, { sessionId, eventId: eventId2 });

    markBashAfter(db, sessionId);

    const rows = db
      .prepare("SELECT bash_after FROM checkpoints WHERE session_id = ?")
      .all(sessionId) as any[];
    assert.strictEqual(rows.length, 2);
    for (const row of rows) {
      assert.strictEqual(row.bash_after, 1);
    }
  });

  test("listCheckpoints returns correct data", () => {
    const db = new DatabaseSync(":memory:");
    migrate(db);
    const sessionId = ulid();
    const eventId1 = ulid();

    // Add delay to ensure different timestamps
    const c1 = createCheckpoint(db, {
      sessionId,
      eventId: eventId1,
      label: "first",
    });

    // Sleep 1ms to ensure different timestamp
    const start = Date.now();
    while (Date.now() === start) {
      // busy wait
    }

    const c2 = createCheckpoint(db, {
      sessionId,
      eventId: ulid(),
      label: "second",
    });

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
    const blobDir = path.join(tmpDir, "blobs");

    try {
      const testFile = path.join(tmpDir, "test.txt");
      fs.writeFileSync(testFile, "data");
      snapshotFile(db, blobDir, c1, testFile);
      snapshotFile(db, blobDir, c2, testFile);

      markBashAfter(db, sessionId);

      const checkpoints = listCheckpoints(db, sessionId);
      assert.strictEqual(checkpoints.length, 2);
      assert.strictEqual(checkpoints[0].label, "second");
      assert.strictEqual(checkpoints[0].bashSideEffects, true);
      assert.strictEqual(checkpoints[0].files, 1);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("restoreCode byte-exact restore across checkpoints", () => {
    const db = new DatabaseSync(":memory:");
    migrate(db);
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
    const blobDir = path.join(tmpDir, "blobs");

    try {
      const sessionId = ulid();
      const testFile = path.join(tmpDir, "test.txt");
      const data1 = Buffer.from("first version");

      // Checkpoint 1
      fs.writeFileSync(testFile, data1);
      const c1 = createCheckpoint(db, { sessionId, eventId: ulid() });
      snapshotFile(db, blobDir, c1, testFile);

      // Checkpoint 2 with modified content
      const data2 = Buffer.from("second version modified");
      fs.writeFileSync(testFile, data2);
      const c2 = createCheckpoint(db, { sessionId, eventId: ulid() });
      snapshotFile(db, blobDir, c2, testFile);

      // Restore to first version
      fs.unlinkSync(testFile); // remove file first
      const result = restoreCode(db, blobDir, c1);

      assert.ok(result.restored.includes(testFile));
      assert.strictEqual(result.deleted.length, 0);

      const restored = fs.readFileSync(testFile);
      assert.ok(data1.equals(restored));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("restoreCode removes created files", () => {
    const db = new DatabaseSync(":memory:");
    migrate(db);
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
    const blobDir = path.join(tmpDir, "blobs");

    try {
      const sessionId = ulid();
      const createdFile = path.join(tmpDir, "new.txt");

      // Checkpoint 1: file doesn't exist
      const c1 = createCheckpoint(db, { sessionId, eventId: ulid() });
      snapshotFile(db, blobDir, c1, createdFile);

      // Checkpoint 2: file exists
      fs.writeFileSync(createdFile, "created content");
      const c2 = createCheckpoint(db, { sessionId, eventId: ulid() });
      snapshotFile(db, blobDir, c2, createdFile);

      // Restore to first checkpoint (file should be deleted)
      const result = restoreCode(db, blobDir, c1);

      assert.ok(result.deleted.includes(createdFile));
      assert.ok(!fs.existsSync(createdFile));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("restoreCode recreates deleted files", () => {
    const db = new DatabaseSync(":memory:");
    migrate(db);
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
    const blobDir = path.join(tmpDir, "blobs");

    try {
      const sessionId = ulid();
      const deletedFile = path.join(tmpDir, "deleted.txt");
      const data = Buffer.from("original content");

      // Checkpoint 1: file exists
      fs.writeFileSync(deletedFile, data);
      const c1 = createCheckpoint(db, { sessionId, eventId: ulid() });
      snapshotFile(db, blobDir, c1, deletedFile);

      // Checkpoint 2: file is deleted
      fs.unlinkSync(deletedFile);
      const c2 = createCheckpoint(db, { sessionId, eventId: ulid() });
      snapshotFile(db, blobDir, c2, deletedFile);

      // Restore to first checkpoint (file should be recreated)
      const result = restoreCode(db, blobDir, c1);

      assert.ok(result.restored.includes(deletedFile));
      assert.ok(fs.existsSync(deletedFile));
      const restored = fs.readFileSync(deletedFile);
      assert.ok(data.equals(restored));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("truncateEventsAfter deletes events correctly", () => {
    const db = new DatabaseSync(":memory:");
    migrate(db);

    const sessionId = ulid();
    const eventId1 = ulid();
    const eventId2 = ulid();
    const eventId3 = ulid();

    // Insert events
    db.prepare(
      "INSERT INTO events (id, type, ts, session_id, payload_json) VALUES (?, ?, ?, ?, ?)",
    ).run(eventId1, "test", new Date().toISOString(), sessionId, "{}");
    db.prepare(
      "INSERT INTO events (id, type, ts, session_id, payload_json) VALUES (?, ?, ?, ?, ?)",
    ).run(eventId2, "test", new Date().toISOString(), sessionId, "{}");
    db.prepare(
      "INSERT INTO events (id, type, ts, session_id, payload_json) VALUES (?, ?, ?, ?, ?)",
    ).run(eventId3, "test", new Date().toISOString(), sessionId, "{}");

    // Truncate after eventId1
    const removed = truncateEventsAfter(db, sessionId, eventId1);

    assert.strictEqual(removed, 2);
    const remaining = db
      .prepare("SELECT * FROM events WHERE session_id = ?")
      .all(sessionId) as any[];
    assert.strictEqual(remaining.length, 1);
  });

  test("rewind with code scope restores files only", () => {
    const db = new DatabaseSync(":memory:");
    migrate(db);
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
    const blobDir = path.join(tmpDir, "blobs");

    try {
      const sessionId = ulid();
      const testFile = path.join(tmpDir, "test.txt");
      const originalData = Buffer.from("original");

      // Create checkpoint with file
      fs.writeFileSync(testFile, originalData);
      const eventId = ulid();
      const checkpointId = createCheckpoint(db, { sessionId, eventId });
      snapshotFile(db, blobDir, checkpointId, testFile);

      // Insert event after checkpoint
      db.prepare(
        "INSERT INTO events (id, type, ts, session_id, payload_json) VALUES (?, ?, ?, ?, ?)",
      ).run(ulid(), "test", new Date().toISOString(), sessionId, "{}");

      // Modify file
      fs.writeFileSync(testFile, "modified");

      // Rewind code only
      const result = rewind(db, blobDir, checkpointId, "code");

      assert.ok(result.restored.includes(testFile));
      assert.strictEqual(result.eventsRemoved, 0); // events not removed

      const restored = fs.readFileSync(testFile);
      assert.ok(originalData.equals(restored));

      // Check events still exist
      const events = db
        .prepare("SELECT * FROM events WHERE session_id = ?")
        .all(sessionId) as any[];
      assert.strictEqual(events.length, 1);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("rewind with conversation scope removes events only", () => {
    const db = new DatabaseSync(":memory:");
    migrate(db);
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
    const blobDir = path.join(tmpDir, "blobs");

    try {
      const sessionId = ulid();
      const eventId1 = ulid();
      const eventId2 = ulid();
      const eventId3 = ulid();

      // Insert events
      db.prepare(
        "INSERT INTO events (id, type, ts, session_id, payload_json) VALUES (?, ?, ?, ?, ?)",
      ).run(eventId1, "test", new Date().toISOString(), sessionId, "{}");
      db.prepare(
        "INSERT INTO events (id, type, ts, session_id, payload_json) VALUES (?, ?, ?, ?, ?)",
      ).run(eventId2, "test", new Date().toISOString(), sessionId, "{}");
      db.prepare(
        "INSERT INTO events (id, type, ts, session_id, payload_json) VALUES (?, ?, ?, ?, ?)",
      ).run(eventId3, "test", new Date().toISOString(), sessionId, "{}");

      // Checkpoint is taken at the turn starting with eventId2; rewinding removes that turn (eventId2, eventId3)
      const checkpointId = createCheckpoint(db, { sessionId, eventId: eventId2 });

      // Rewind conversation only
      const result = rewind(db, blobDir, checkpointId, "conversation");

      assert.strictEqual(result.eventsRemoved, 2);
      const remaining = db
        .prepare("SELECT * FROM events WHERE session_id = ?")
        .all(sessionId) as any[];
      assert.strictEqual(remaining.length, 1);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("rewind with both scope restores code and removes events", () => {
    const db = new DatabaseSync(":memory:");
    migrate(db);
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
    const blobDir = path.join(tmpDir, "blobs");

    try {
      const sessionId = ulid();
      const testFile = path.join(tmpDir, "test.txt");
      const originalData = Buffer.from("original");

      fs.writeFileSync(testFile, originalData);
      const eventId = ulid();
      const checkpointId = createCheckpoint(db, { sessionId, eventId });
      snapshotFile(db, blobDir, checkpointId, testFile);

      // Add event
      db.prepare(
        "INSERT INTO events (id, type, ts, session_id, payload_json) VALUES (?, ?, ?, ?, ?)",
      ).run(ulid(), "test", new Date().toISOString(), sessionId, "{}");

      fs.writeFileSync(testFile, "modified");

      const result = rewind(db, blobDir, checkpointId, "both");

      assert.ok(result.restored.length > 0);
      assert.strictEqual(result.eventsRemoved, 1);

      const restored = fs.readFileSync(testFile);
      assert.ok(originalData.equals(restored));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("markBashAfter flag in rewind", () => {
    const db = new DatabaseSync(":memory:");
    migrate(db);
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
    const blobDir = path.join(tmpDir, "blobs");

    try {
      const sessionId = ulid();
      const checkpointId = createCheckpoint(db, { sessionId, eventId: ulid() });
      markBashAfter(db, sessionId);

      const result = rewind(db, blobDir, checkpointId, "code");

      assert.strictEqual(result.bashSideEffects, true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("saveTodos and loadTodos roundtrip", () => {
    const db = new DatabaseSync(":memory:");
    migrate(db);

    const sessionId = ulid();
    const todos = { items: ["task 1", "task 2"], done: false };

    saveTodos(db, sessionId, todos);
    const loaded = loadTodos(db, sessionId);

    assert.deepStrictEqual(loaded, todos);
  });

  test("loadTodos returns undefined for missing session", () => {
    const db = new DatabaseSync(":memory:");
    migrate(db);

    const sessionId = ulid();
    const loaded = loadTodos(db, sessionId);

    assert.strictEqual(loaded, undefined);
  });

  test("pruneCheckpoints removes old checkpoints", () => {
    const db = new DatabaseSync(":memory:");
    migrate(db);
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
    const blobDir = path.join(tmpDir, "blobs");

    try {
      const sessionId = ulid();

      // Create old checkpoint (old date)
      const oldDate = new Date(Date.now() - 40 * 24 * 3600 * 1000).toISOString();
      db.prepare(
        "INSERT INTO checkpoints (id, session_id, event_id, created_at, bash_after) VALUES (?, ?, ?, ?, ?)",
      ).run(ulid(), sessionId, ulid(), oldDate, 0);

      // Create recent checkpoint
      const c2 = createCheckpoint(db, { sessionId, eventId: ulid() });

      const result = pruneCheckpoints(db, blobDir, { olderThanDays: 30, sessionId });

      assert.strictEqual(result.checkpoints, 1);
      const remaining = db
        .prepare("SELECT id FROM checkpoints WHERE session_id = ?")
        .all(sessionId) as any[];
      assert.strictEqual(remaining.length, 1);
      assert.strictEqual(remaining[0].id, c2);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("pruneCheckpoints GC unreferenced blobs", () => {
    const db = new DatabaseSync(":memory:");
    migrate(db);
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
    const blobDir = path.join(tmpDir, "blobs");

    try {
      const sessionId = ulid();
      const testFile = path.join(tmpDir, "test.txt");

      // Create checkpoint with file
      fs.writeFileSync(testFile, "data");
      const c1 = createCheckpoint(db, { sessionId, eventId: ulid() });
      snapshotFile(db, blobDir, c1, testFile);

      // Get the blob sha to track it
      const row = db
        .prepare("SELECT blob_sha FROM checkpoint_files WHERE checkpoint_id = ?")
        .get(c1) as any;
      const blobSha = row.blob_sha;

      // Delete checkpoint
      db.prepare("DELETE FROM checkpoint_files WHERE checkpoint_id = ?").run(c1);
      db.prepare("DELETE FROM checkpoints WHERE id = ?").run(c1);

      // Prune should GC the blob
      const result = pruneCheckpoints(db, blobDir);

      assert.strictEqual(result.blobs, 1);
      const blobPath = path.join(blobDir, blobSha);
      assert.ok(!fs.existsSync(blobPath));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("migration applies cleanly twice (idempotent)", () => {
    const db = new DatabaseSync(":memory:");

    // First migration
    migrate(db);
    const tables1 = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
      .all() as any[];

    // Second migration (should not fail)
    migrate(db);
    const tables2 = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
      .all() as any[];

    assert.deepStrictEqual(
      tables1.map((t: any) => t.name),
      tables2.map((t: any) => t.name),
    );

    // Verify checkpoint tables exist
    const tableNames = tables2.map((t: any) => t.name);
    assert.ok(tableNames.includes("checkpoints"));
    assert.ok(tableNames.includes("checkpoint_files"));
    assert.ok(tableNames.includes("todos"));
  });
});

describe("rewind removes the rewound turn checkpoint", () => {
  test("lists no checkpoint at or after the rewound one", () => {
    const db = new DatabaseSync(":memory:");
    migrate(db);
    const blobDir = fs.mkdtempSync(path.join(os.tmpdir(), "ix-cp-"));
    const a = createCheckpoint(db, { sessionId: "s1", eventId: ulid() });
    createCheckpoint(db, { sessionId: "s1", eventId: ulid() });
    rewind(db, blobDir, a, "both");
    assert.strictEqual(listCheckpoints(db, "s1").length, 0);
    fs.rmSync(blobDir, { recursive: true, force: true });
  });
});

describe("restore covers files first touched in later turns", () => {
  test("a file created in turn 2 is removed when rewinding to turn 1; paths outside root are skipped", () => {
    const db = new DatabaseSync(":memory:");
    migrate(db);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ix-root-"));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "ix-out-"));
    const blobDir = fs.mkdtempSync(path.join(os.tmpdir(), "ix-blob-"));
    const a = path.join(root, "a.txt");
    const b = path.join(root, "b.txt");
    const evil = path.join(outside, "victim.txt");
    fs.writeFileSync(a, "one");
    fs.writeFileSync(evil, "keep me");
    const cp1 = createCheckpoint(db, { sessionId: "s", eventId: ulid() });
    snapshotFile(db, blobDir, cp1, a);
    fs.writeFileSync(a, "two");
    const cp2 = createCheckpoint(db, { sessionId: "s", eventId: ulid() });
    snapshotFile(db, blobDir, cp2, b); // b did not exist yet
    snapshotFile(db, blobDir, cp2, evil); // simulated bad row
    fs.writeFileSync(b, "new");
    fs.writeFileSync(evil, "changed");
    rewind(db, blobDir, cp1, "code", root);
    assert.equal(fs.readFileSync(a, "utf8"), "one");
    assert.equal(fs.existsSync(b), false);
    assert.equal(fs.readFileSync(evil, "utf8"), "changed", "must not touch files outside the root");
    for (const d of [root, outside, blobDir]) fs.rmSync(d, { recursive: true, force: true });
  });
});
