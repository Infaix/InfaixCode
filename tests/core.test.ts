import { test, describe } from "node:test";
import assert from "node:assert";
import { ulid } from "#contracts";
import { evaluateTool } from "#security";
import { resolveWithin } from "#security";
import { redactSecrets } from "#security";
import { openDb } from "#store";
import { createProject, createSession, appendEvent, listEvents, listSessions, getSettings, putSettings } from "#store";
import { createApproval, listApprovals, decideApproval, expireApprovals } from "#store";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

describe("contracts/ids", () => {
  test("ulid generates unique monotonic ids", () => {
    const ids = new Set();
    let last = "";
    for (let i = 0; i < 100; i++) {
      const id = ulid();
      assert.ok(!ids.has(id), "duplicate ulid");
      ids.add(id);
      if (last) assert.ok(id >= last, "not monotonic");
      last = id;
    }
  });
});

describe("security/paths", () => {
  test("resolveWithin allows paths inside root", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "test-project-"));
    try {
      fs.mkdirSync(path.join(tmp, "src"), { recursive: true });
      fs.writeFileSync(path.join(tmp, "src", "main.ts"), "test");
      const result = resolveWithin(tmp, "src/main.ts");
      assert.ok(result.includes("src") && result.includes("main.ts"));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("resolveWithin never looks at another computer or drive", () => {
    if (process.platform !== "win32") return;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "infaix-core-"));
    const looked: string[] = [];
    const real = fs.existsSync;
    fs.existsSync = (file) => (looked.push(String(file)), real(file));
    try {
      for (const file of ["\\\\host.invalid\\share\\x.md", "//host.invalid/share/x.md", "\\\\?\\UNC\\host.invalid\\s\\x", "Q:\\x.md"]) assert.throws(() => resolveWithin(tmp, file), /escapes workspace/, file);
      assert.deepEqual(looked, []);
    } finally {
      fs.existsSync = real;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("resolveWithin rejects path traversal", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "test-project-"));
    try {
      assert.throws(() => resolveWithin(tmp, "../../etc/passwd"));
      assert.throws(() => resolveWithin(tmp, "/etc/passwd"));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("security/policy", () => {
  test("hardline blocks rm -rf /", () => {
    const result = evaluateTool({ tool: "bash", command: "rm -rf /" }, { mode: "default" });
    assert.strictEqual(result.decision, "deny");
    assert.ok(result.reason.includes("hardline"));
  });

  test("plan mode denies write tools", () => {
    const result = evaluateTool({ tool: "write", path: "test.txt" }, { mode: "plan" });
    assert.strictEqual(result.decision, "deny");
  });

  test("bypass mode allows write tools (except hardline)", () => {
    const result = evaluateTool({ tool: "write", path: "test.txt" }, { mode: "bypass" });
    assert.strictEqual(result.decision, "allow");
  });

  test("bypass mode still blocks hardline", () => {
    const result = evaluateTool({ tool: "bash", command: "rm -rf /" }, { mode: "bypass" });
    assert.strictEqual(result.decision, "deny");
  });

  test("default mode asks for write tools", () => {
    const result = evaluateTool({ tool: "write", path: "test.txt" }, { mode: "default" });
    assert.strictEqual(result.decision, "ask");
  });

  test("accept-edits mode allows edit tools", () => {
    const result = evaluateTool({ tool: "edit", path: "test.txt" }, { mode: "accept-edits" });
    assert.strictEqual(result.decision, "allow");
  });
});

describe("security/redact", () => {
  test("redacts API keys", () => {
    const text = "key=sk-abcdefghijklmnopqrstuvwxyz123456";
    const result = redactSecrets(text);
    assert.ok(result.includes("[REDACTED]"));
    assert.ok(!result.includes("sk-abcdefghijklmnopqrstuvwxyz123456"));
  });

  test("redacts bearer tokens", () => {
    const text = "Authorization: Bearer abcdefghijklmnopqrstuvwxyz";
    const result = redactSecrets(text);
    assert.ok(result.includes("[REDACTED]"));
  });

  test("redacts nvidia keys", () => {
    const text = "nvapi-abcdefghijklmnopqrstuvwxyz123456";
    const result = redactSecrets(text);
    assert.ok(result.includes("[REDACTED]"));
  });
});

describe("store", () => {
  test("openDb creates tables and migrates", () => {
    const db = openDb(":memory:");
    const projects = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all();
    const names = projects.map((p) => p.name).sort();
    assert.ok(names.includes("projects"));
    assert.ok(names.includes("sessions"));
    assert.ok(names.includes("events"));
    assert.ok(names.includes("approvals"));
    assert.ok(names.includes("usage_mirror"));
    assert.ok(names.includes("settings"));
    assert.ok(names.includes("agents"));
    assert.ok(names.includes("process_registry"));
    assert.ok(names.includes("schema_migrations"));
  });

  test("createProject and findProjectByRoot", () => {
    const db = openDb(":memory:");
    const project = createProject(db, { name: "Test", rootPath: "/tmp/test" });
    assert.ok(project.id.length > 0);
    const found = db.prepare("SELECT * FROM projects WHERE root_path = ?").get("/tmp/test");
    assert.ok(found);
    assert.strictEqual(found.name, "Test");
  });

  test("createSession and listSessions", () => {
    const db = openDb(":memory:");
    const project = createProject(db, { name: "Test", rootPath: "/tmp/test" });
    const session = createSession(db, { projectId: project.id, title: "Test Session" });
    const sessions = listSessions(db, project.id);
    assert.strictEqual(sessions.length, 1);
    assert.strictEqual(sessions[0].title, "Test Session");
  });

  test("appendEvent and listEvents", () => {
    const db = openDb(":memory:");
    const project = createProject(db, { name: "Test", rootPath: "/tmp/test" });
    const session = createSession(db, { projectId: project.id });
    const event = appendEvent(db, {
      id: "01TESTTESTTESTTESTTESTTEST",
      type: "test.event",
      ts: new Date().toISOString(),
      sessionId: session.id,
      durable: true,
      payload: { foo: "bar" },
    });
    const events = listEvents(db, { sessionId: session.id });
    assert.strictEqual(events.length, 1);
    assert.strictEqual(events[0].type, "test.event");
    assert.deepStrictEqual(events[0].payload, { foo: "bar" });
  });

  test("getSettings returns defaults", () => {
    const db = openDb(":memory:");
    const settings = getSettings(db);
    assert.strictEqual(settings.model, "echo/echo");
    assert.strictEqual(settings.mode, "default");
    assert.strictEqual(settings.maxTurns, 12);
  });

  test("putSettings updates settings", () => {
    const db = openDb(":memory:");
    putSettings(db, { model: "ollama/qwen", maxTurns: 20 });
    const settings = getSettings(db);
    assert.strictEqual(settings.model, "ollama/qwen");
    assert.strictEqual(settings.maxTurns, 20);
  });

  test("approvals CRUD", () => {
    const db = openDb(":memory:");
    const project = createProject(db, { name: "Test", rootPath: "/tmp/test" });
    const session = createSession(db, { projectId: project.id });
    const approval = createApproval(db, { kind: "tool", sessionId: session.id, request: { tool: "write", path: "test.txt" } });
    const pending = listApprovals(db, "pending");
    assert.strictEqual(pending.length, 1);
    const late = createApproval(db, { kind: "tool", sessionId: session.id, request: { tool: "bash" } });
    assert.deepEqual(expireApprovals(db, { sessionId: "another" }), []);
    assert.deepEqual(expireApprovals(db, { id: late.id }), [late.id]);
    assert.equal(decideApproval(db, late.id, true)!.status, "expired");
    const decided = decideApproval(db, approval.id, true);
    assert.ok(decided);
    assert.strictEqual(decided?.status, "approved");
    const after = listApprovals(db, "pending");
    assert.strictEqual(after.length, 0);
  });
});

describe("eligibility", () => {
  test("local route allowed", async () => {
    const { evaluateEligibility } = await import("#gate");
    const route = { providerId: "echo", providerKind: "echo", model: "echo", priceIn: 0, priceOut: 0, free: true, classification: "local", verifiedAt: new Date().toISOString(), local: true };
    const result = evaluateEligibility(route, { now: Date.now(), freeVerifyTtlMs: 24*3600*1000, priceTtlMs: 7*24*3600*1000, estimatedCostUsd: 0, grants: [] });
    assert.strictEqual(result.allowed, true);
    assert.strictEqual(result.classification, "local");
  });

  test("unknown price denied", async () => {
    const { evaluateEligibility } = await import("#gate");
    const route = { providerId: "p1", providerKind: "openai", model: "gpt-4", priceIn: null, priceOut: null, free: false, classification: "unclassified", verifiedAt: null, local: false };
    const result = evaluateEligibility(route, { now: Date.now(), freeVerifyTtlMs: 24*3600*1000, priceTtlMs: 7*24*3600*1000, estimatedCostUsd: 0.01, grants: [] });
    assert.strictEqual(result.allowed, false);
    assert.strictEqual(result.reason, "unknown price");
  });
});