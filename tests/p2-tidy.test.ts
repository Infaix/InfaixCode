import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "ix-tidy-"));
process.env.INFAIX_HOME = home;
const { appendEvent, createCheckpoint, createSession, listEvents, openDb } = await import("#store");
const { createEvent } = await import("#contracts");
const { tidy } = await import("../apps/engine/src/tidy.ts");
const db = openDb(path.join(home, "t.db"));
after(() => {
  db.close();
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
});

describe("tidying", () => {
  it("shortens old output once, drops old undo points, and keeps every message", () => {
    const session = createSession(db, { title: "t" } as any).id;
    const at = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
    const add = (type: string, payload: unknown, days: number) => appendEvent(db, { ...createEvent(type, payload, { sessionId: session }), ts: at(days) });
    const long = `start "quoted" ${"é".repeat(5000)}`;
    add("message.user", { text: long }, 200);
    add("tool.finished", { id: "a", name: "bash", ok: true, output: long }, 200);
    add("tool.finished", { id: "b", name: "bash", ok: true, output: long }, 10);
    const event = listEvents(db, { sessionId: session, limit: 10 })[0].id;
    const old = createCheckpoint(db, { sessionId: session, eventId: event });
    const fresh = createCheckpoint(db, { sessionId: session, eventId: event });
    db.prepare("UPDATE checkpoints SET created_at = ? WHERE id = ?").run(at(31), old);
    assert.deepEqual(tidy(db), { undo: 1, files: 0, outputs: 1 });
    const [said, first, second] = listEvents(db, { sessionId: session, limit: 10 }).map((row) => row.payload as any);
    assert.equal(said.text, long);
    assert.ok(first.output.startsWith('start "quoted" é') && first.output.length < 500 && first.ok === true);
    assert.equal(second.output, long);
    assert.deepEqual(db.prepare("SELECT id FROM checkpoints").all().map((row: any) => row.id), [fresh]);
    assert.deepEqual(tidy(db), { undo: 0, files: 0, outputs: 0 }, "nothing is done twice");
  });
});
