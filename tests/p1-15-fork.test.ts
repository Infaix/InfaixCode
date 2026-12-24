import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { migrate } from "../packages/store/src/migrate.ts";
import { createProject, createSession, getSession } from "../packages/store/src/sessions.ts";
import { appendEvent, lastEventId, listEvents, getEvent } from "../packages/store/src/events.ts";
import {
  forkSession,
  lastSessionForProject,
  listSessionsForProject,
} from "../packages/store/src/fork.ts";
import { historyFromEvents } from "../packages/store/src/history.ts";
import { createEvent } from "#contracts";

describe("fork", () => {
  it("copies a chat of more than 5,000 events whole", () => {
    const db = new DatabaseSync(":memory:");
    migrate(db);
    const session = createSession(db, { projectId: createProject(db, { name: "Long", rootPath: "/long" }).id });
    db.exec("BEGIN");
    for (let n = 0; n < 5_200; n += 1) appendEvent(db, createEvent("message.user", { text: String(n) }, { sessionId: session.id }));
    db.exec("COMMIT");
    const last = lastEventId(db, session.id)!;
    assert.equal((getEvent(db, last)!.payload as { text: string }).text, "5199");
    const fork = forkSession(db, session.id, last);
    assert.equal(db.prepare("SELECT count(*) AS n FROM events WHERE session_id = ? AND type = 'message.user'").get(fork.id)!.n, 5_200);
  });

  it("forkSession copies events up to fork point", () => {
    const db = new DatabaseSync(":memory:");
    migrate(db);

    const project = createProject(db, { name: "Test", rootPath: "/test" });
    const session = createSession(db, { projectId: project.id });

    // Create events
    const evt1 = createEvent("message.user", { text: "hello" }, { sessionId: session.id });
    const evt2 = createEvent("message.assistant.final", { content: "world" }, { sessionId: session.id });
    const evt3 = createEvent("message.user", { text: "again" }, { sessionId: session.id });

    appendEvent(db, evt1);
    appendEvent(db, evt2);
    appendEvent(db, evt3);

    // Fork at evt2
    const forked = forkSession(db, session.id, evt2.id, "Forked session");
    assert.equal(forked.title, "Forked session");
    assert.equal(forked.projectId, project.id);

    // Check copied events
    const forkedEvents = listEvents(db, { sessionId: forked.id });
    assert.equal(forkedEvents.length, 3); // evt1, evt2, fork event

    // Check event types and payloads match
    assert.equal(forkedEvents[0].type, "message.user");
    assert.equal(forkedEvents[0].payload.text, "hello");
    assert.equal(forkedEvents[1].type, "message.assistant.final");
    assert.equal(forkedEvents[1].payload.content, "world");
    assert.equal(forkedEvents[2].type, "session.forked");
  });

  it("forkSession does not copy events after fork point", () => {
    const db = new DatabaseSync(":memory:");
    migrate(db);

    const project = createProject(db, { name: "Test", rootPath: "/test" });
    const session = createSession(db, { projectId: project.id });

    const evt1 = createEvent("message.user", { text: "hello" }, { sessionId: session.id });
    const evt2 = createEvent("message.assistant.final", { content: "world" }, { sessionId: session.id });
    const evt3 = createEvent("message.user", { text: "again" }, { sessionId: session.id });

    appendEvent(db, evt1);
    appendEvent(db, evt2);
    appendEvent(db, evt3);

    const forked = forkSession(db, session.id, evt2.id);

    const forkedEvents = listEvents(db, { sessionId: forked.id });
    // Should have evt1, evt2, and fork event (not evt3)
    assert.equal(forkedEvents.length, 3);
    assert.equal(forkedEvents[0].type, "message.user");
    assert.equal(forkedEvents[1].type, "message.assistant.final");
    assert.equal(forkedEvents[2].type, "session.forked");
  });

  it("forkSession throws if session not found", () => {
    const db = new DatabaseSync(":memory:");
    migrate(db);

    assert.throws(
      () => forkSession(db, "nonexistent", "event123"),
      (err: any) => err.message.includes("not found"),
    );
  });

  it("forkSession throws if event not found", () => {
    const db = new DatabaseSync(":memory:");
    migrate(db);

    const project = createProject(db, { name: "Test", rootPath: "/test" });
    const session = createSession(db, { projectId: project.id });

    assert.throws(
      () => forkSession(db, session.id, "nonexistent"),
      (err: any) => err.message.includes("not found"),
    );
  });

  it("forkSession throws if event from another session", () => {
    const db = new DatabaseSync(":memory:");
    migrate(db);

    const project = createProject(db, { name: "Test", rootPath: "/test" });
    const session1 = createSession(db, { projectId: project.id });
    const session2 = createSession(db, { projectId: project.id });

    const evt = createEvent("message.user", { text: "hello" }, { sessionId: session1.id });
    appendEvent(db, evt);

    assert.throws(
      () => forkSession(db, session2.id, evt.id),
      (err: any) => err.message.includes("not in session"),
    );
  });

  it("forkSession appends session.forked event", () => {
    const db = new DatabaseSync(":memory:");
    migrate(db);

    const project = createProject(db, { name: "Test", rootPath: "/test" });
    const session = createSession(db, { projectId: project.id });

    const evt1 = createEvent("message.user", { text: "hello" }, { sessionId: session.id });
    const evt2 = createEvent("message.assistant.final", { content: "world" }, { sessionId: session.id });

    appendEvent(db, evt1);
    appendEvent(db, evt2);

    const forked = forkSession(db, session.id, evt2.id);

    const forkedEvents = listEvents(db, { sessionId: forked.id });
    const lastEvent = forkedEvents[forkedEvents.length - 1];

    assert.equal(lastEvent.type, "session.forked");
    assert.equal(lastEvent.payload.fromSessionId, session.id);
    assert.equal(lastEvent.payload.fromEventId, evt2.id);
  });

  it("lastSessionForProject returns most recent session", () => {
    const db = new DatabaseSync(":memory:");
    migrate(db);

    const project = createProject(db, { name: "Test", rootPath: "/test" });
    const session1 = createSession(db, { projectId: project.id, title: "Session 1" });

    // Sleep to ensure different timestamps
    const start = Date.now();
    while (Date.now() - start < 2) {}
    const session2 = createSession(db, { projectId: project.id, title: "Session 2" });

    const last = lastSessionForProject(db, project.id);
    assert.equal(last?.id, session2.id);
  });

  it("lastSessionForProject returns undefined for nonexistent project", () => {
    const db = new DatabaseSync(":memory:");
    migrate(db);

    const last = lastSessionForProject(db, "nonexistent");
    assert.equal(last, undefined);
  });

  it("listSessionsForProject returns sessions in order", () => {
    const db = new DatabaseSync(":memory:");
    migrate(db);

    const project = createProject(db, { name: "Test", rootPath: "/test" });
    const session1 = createSession(db, { projectId: project.id, title: "Session 1" });

    // Sleep to ensure different timestamps
    const start = Date.now();
    while (Date.now() - start < 2) {}
    const session2 = createSession(db, { projectId: project.id, title: "Session 2" });

    const sessions = listSessionsForProject(db, project.id);
    assert.equal(sessions.length, 2);
    assert.equal(sessions[0].id, session2.id); // Most recent first
    assert.equal(sessions[1].id, session1.id);
  });

  it("historyFromEvents extracts chat history correctly", () => {
    const events = [
      createEvent("message.user", { text: "hello" }),
      createEvent("message.assistant.final", { content: "world" }),
      createEvent("message.user", { text: "hi again" }),
    ];

    const history = historyFromEvents(events);
    assert.equal(history.length, 3);
    assert.equal(history[0].role, "user");
    assert.equal(history[0].content, "hello");
    assert.equal(history[1].role, "assistant");
    assert.equal(history[1].content, "world");
    assert.equal(history[2].role, "user");
    assert.equal(history[2].content, "hi again");
  });

  it("historyFromEvents skips non-message events", () => {
    const events = [
      createEvent("message.user", { text: "hello" }),
      createEvent("tool.output", { result: "data" }),
      createEvent("message.assistant.final", { content: "world" }),
    ];

    const history = historyFromEvents(events);
    assert.equal(history.length, 2);
    assert.equal(history[0].content, "hello");
    assert.equal(history[1].content, "world");
  });

  it("historyFromEvents skips empty messages", () => {
    const events = [
      createEvent("message.user", { text: "" }),
      createEvent("message.user", { text: "hello" }),
      createEvent("message.assistant.final", { content: "" }),
      createEvent("message.assistant.final", { content: "world" }),
    ];

    const history = historyFromEvents(events);
    assert.equal(history.length, 2);
    assert.equal(history[0].content, "hello");
    assert.equal(history[1].content, "world");
  });

  it("historyFromEvents on fresh DB gives same history after fork", () => {
    const db1 = new DatabaseSync(":memory:");
    migrate(db1);

    const project = createProject(db1, { name: "Test", rootPath: "/test" });
    const session = createSession(db1, { projectId: project.id });

    const evt1 = createEvent("message.user", { text: "hello" }, { sessionId: session.id });
    const evt2 = createEvent("message.assistant.final", { content: "world" }, { sessionId: session.id });
    const evt3 = createEvent("message.user", { text: "again" }, { sessionId: session.id });

    appendEvent(db1, evt1);
    appendEvent(db1, evt2);
    appendEvent(db1, evt3);

    const history1 = historyFromEvents(listEvents(db1, { sessionId: session.id, limit: 2000 }));
    assert.equal(history1.length, 3);

    // Fork at evt2
    const forked = forkSession(db1, session.id, evt2.id);

    // Get history from forked session (should have only evt1 and evt2, not evt3)
    const forkedEvents = listEvents(db1, { sessionId: forked.id, limit: 2000 });
    // Filter out the fork event itself
    const forkedHistoryEvents = forkedEvents.filter((e) => e.type !== "session.forked");
    const historyFromForked = historyFromEvents(forkedHistoryEvents);

    // Histories up to fork point should match
    assert.equal(historyFromForked.length, 2);
    assert.deepEqual(historyFromForked, history1.slice(0, 2));
  });
});
