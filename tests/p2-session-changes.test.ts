import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ulid } from "#contracts";
import { migrate } from "#store";
import { createCheckpoint, listSessionChanges, snapshotFile } from "../packages/store/src/checkpoints.ts";

describe("session changes", () => {
  it("returns before and after text for a file the agent edited", () => {
    const db = new DatabaseSync(":memory:");
    migrate(db);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ix-chg-"));
    const blobDir = path.join(root, "blobs");
    const file = path.join(root, "a.txt");
    fs.writeFileSync(file, "original\n");
    const sessionId = ulid();
    const checkpointId = createCheckpoint(db, { sessionId, eventId: ulid() });
    snapshotFile(db, blobDir, checkpointId, file);
    fs.writeFileSync(file, "changed\n");

    const changes = listSessionChanges(db, blobDir, sessionId, root);
    assert.equal(changes.length, 1);
    assert.equal(changes[0].path, "a.txt");
    assert.equal(changes[0].before, "original\n");
    assert.equal(changes[0].after, "changed\n");
    assert.equal(changes[0].existedBefore, true);
    assert.equal(changes[0].existsAfter, true);

    fs.rmSync(root, { recursive: true, force: true });
  });

  it("skips a path outside the project root", () => {
    const db = new DatabaseSync(":memory:");
    migrate(db);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ix-chg-root-"));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "ix-chg-out-"));
    const blobDir = path.join(root, "blobs");
    const evil = path.join(outside, "secret.txt");
    fs.writeFileSync(evil, "keep");
    const sessionId = ulid();
    const checkpointId = createCheckpoint(db, { sessionId, eventId: ulid() });
    snapshotFile(db, blobDir, checkpointId, evil);
    fs.writeFileSync(evil, "changed");

    const changes = listSessionChanges(db, blobDir, sessionId, root);
    assert.equal(changes.length, 0);

    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  });
});
