import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { parseHeadlessArgs } from "../apps/cli/src/args.ts";
import { validateStreamLine, exitCodeFor } from "../apps/cli/src/headless.ts";
import type { HeadlessArgs } from "../apps/cli/src/args.ts";
import { createEvent } from "#contracts";

describe("parseHeadlessArgs", () => {
  it("parses -p with prompt", () => {
    const result = parseHeadlessArgs(["-p", "hello world"]);
    assert(!("error" in result));
    assert.equal((result as HeadlessArgs).prompt, "hello world");
    assert.equal((result as HeadlessArgs).outputFormat, "text");
  });

  it("parses --print with prompt", () => {
    const result = parseHeadlessArgs(["--print", "hello world"]);
    assert(!("error" in result));
    assert.equal((result as HeadlessArgs).prompt, "hello world");
  });

  it("parses positional prompt for 'run' command", () => {
    const result = parseHeadlessArgs(["hello", "world"]);
    assert(!("error" in result));
    assert.equal((result as HeadlessArgs).prompt, "hello world");
  });

  it("parses --json alias for json format", () => {
    const result = parseHeadlessArgs(["--json", "prompt"]);
    assert(!("error" in result));
    assert.equal((result as HeadlessArgs).outputFormat, "json");
  });

  it("parses --output-format text", () => {
    const result = parseHeadlessArgs(["--output-format", "text", "prompt"]);
    assert(!("error" in result));
    assert.equal((result as HeadlessArgs).outputFormat, "text");
  });

  it("parses --output-format json", () => {
    const result = parseHeadlessArgs(["--output-format", "json", "prompt"]);
    assert(!("error" in result));
    assert.equal((result as HeadlessArgs).outputFormat, "json");
  });

  it("parses --output-format stream-json", () => {
    const result = parseHeadlessArgs(["--output-format", "stream-json", "prompt"]);
    assert(!("error" in result));
    assert.equal((result as HeadlessArgs).outputFormat, "stream-json");
  });

  it("rejects invalid output format", () => {
    const result = parseHeadlessArgs(["--output-format", "invalid", "prompt"]);
    assert("error" in result);
    assert(result.error.includes("invalid output format"));
  });

  it("parses --input-format text", () => {
    const result = parseHeadlessArgs(["--input-format", "text", "prompt"]);
    assert(!("error" in result));
    assert.equal((result as HeadlessArgs).inputFormat, "text");
  });

  it("parses --input-format stream-json", () => {
    const result = parseHeadlessArgs(["--input-format", "stream-json", "prompt"]);
    assert(!("error" in result));
    assert.equal((result as HeadlessArgs).inputFormat, "stream-json");
  });

  it("rejects invalid input format", () => {
    const result = parseHeadlessArgs(["--input-format", "invalid", "prompt"]);
    assert("error" in result);
    assert(result.error.includes("invalid input format"));
  });

  it("parses --max-turns N", () => {
    const result = parseHeadlessArgs(["--max-turns", "5", "prompt"]);
    assert(!("error" in result));
    assert.equal((result as HeadlessArgs).maxTurns, 5);
  });

  it("rejects invalid max-turns", () => {
    const result = parseHeadlessArgs(["--max-turns", "abc", "prompt"]);
    assert("error" in result);
    assert(result.error.includes("invalid max-turns"));
  });

  it("rejects non-positive max-turns", () => {
    const result = parseHeadlessArgs(["--max-turns", "0", "prompt"]);
    assert("error" in result);
    assert(result.error.includes("invalid max-turns"));
  });

  it("parses --allowed-tools a,b,c", () => {
    const result = parseHeadlessArgs(["--allowed-tools", "read,write,bash", "prompt"]);
    assert(!("error" in result));
    assert.deepEqual((result as HeadlessArgs).allowedTools, ["read", "write", "bash"]);
  });

  it("parses --permission-mode default", () => {
    const result = parseHeadlessArgs(["--permission-mode", "default", "prompt"]);
    assert(!("error" in result));
    assert.equal((result as HeadlessArgs).permissionMode, "default");
  });

  it("parses --permission-mode accept-edits", () => {
    const result = parseHeadlessArgs(["--permission-mode", "accept-edits", "prompt"]);
    assert(!("error" in result));
    assert.equal((result as HeadlessArgs).permissionMode, "accept-edits");
  });

  it("parses --permission-mode plan", () => {
    const result = parseHeadlessArgs(["--permission-mode", "plan", "prompt"]);
    assert(!("error" in result));
    assert.equal((result as HeadlessArgs).permissionMode, "plan");
  });

  it("parses --permission-mode bypass", () => {
    const result = parseHeadlessArgs(["--permission-mode", "bypass", "prompt"]);
    assert(!("error" in result));
    assert.equal((result as HeadlessArgs).permissionMode, "bypass");
  });

  it("rejects invalid permission mode", () => {
    const result = parseHeadlessArgs(["--permission-mode", "invalid", "prompt"]);
    assert("error" in result);
    assert(result.error.includes("invalid permission mode"));
  });

  it("parses --model <route>", () => {
    const result = parseHeadlessArgs(["--model", "haiku", "prompt"]);
    assert(!("error" in result));
    assert.equal((result as HeadlessArgs).model, "haiku");
  });

  it("parses --project <dir>", () => {
    const result = parseHeadlessArgs(["--project", "/path/to/project", "prompt"]);
    assert(!("error" in result));
    assert.equal((result as HeadlessArgs).projectRoot, "/path/to/project");
  });

  it("parses -c / --continue", () => {
    const result = parseHeadlessArgs(["-c", "prompt"]);
    assert(!("error" in result));
    assert.equal((result as HeadlessArgs).continue, true);
  });

  it("parses -r <id> / --resume <id>", () => {
    const result = parseHeadlessArgs(["-r", "session-123", "prompt"]);
    assert(!("error" in result));
    assert.equal((result as HeadlessArgs).resume, "session-123");
  });

  it("parses combined flags", () => {
    const result = parseHeadlessArgs([
      "-c",
      "--output-format",
      "json",
      "--model",
      "opus",
      "--max-turns",
      "3",
      "--permission-mode",
      "plan",
      "my",
      "prompt",
    ]);
    assert(!("error" in result));
    const args = result as HeadlessArgs;
    assert.equal(args.continue, true);
    assert.equal(args.outputFormat, "json");
    assert.equal(args.model, "opus");
    assert.equal(args.maxTurns, 3);
    assert.equal(args.permissionMode, "plan");
    assert.equal(args.prompt, "my prompt");
  });

  it("rejects unknown flag", () => {
    const result = parseHeadlessArgs(["--unknown", "value", "prompt"]);
    assert("error" in result);
    assert(result.error.includes("unknown flag"));
  });

  it("rejects flag without required argument", () => {
    const result = parseHeadlessArgs(["--model"]);
    assert("error" in result);
    assert(result.error.includes("requires an argument"));
  });

  it("rejects when no prompt provided", () => {
    const result = parseHeadlessArgs([], true);
    assert("error" in result);
    assert(result.error.includes("no prompt"));
  });

  it("allows no prompt with continue flag", () => {
    const result = parseHeadlessArgs(["-c"]);
    assert(!("error" in result));
    assert((result as HeadlessArgs).prompt === undefined);
    assert((result as HeadlessArgs).continue === true);
  });

  it("allows no prompt with resume flag", () => {
    const result = parseHeadlessArgs(["--resume", "session-123"]);
    assert(!("error" in result));
    assert((result as HeadlessArgs).prompt === undefined);
    assert((result as HeadlessArgs).resume === "session-123");
  });
});

describe("validateStreamLine", () => {
  it("validates correct event envelope", () => {
    const event = createEvent("message.user", { text: "hello" });
    assert(validateStreamLine(event));
  });

  it("rejects non-object", () => {
    assert(!validateStreamLine("not an object"));
    assert(!validateStreamLine(123));
    assert(!validateStreamLine(null));
  });

  it("rejects missing id", () => {
    const obj = {
      type: "message.user",
      ts: "2026-12-16T00:00:00Z",
      durable: true,
      payload: {},
    };
    assert(!validateStreamLine(obj));
  });

  it("rejects missing type", () => {
    const obj = {
      id: "ulid",
      ts: "2026-12-16T00:00:00Z",
      durable: true,
      payload: {},
    };
    assert(!validateStreamLine(obj));
  });

  it("rejects missing ts", () => {
    const obj = {
      id: "ulid",
      type: "message.user",
      durable: true,
      payload: {},
    };
    assert(!validateStreamLine(obj));
  });

  it("rejects missing durable", () => {
    const obj = {
      id: "ulid",
      type: "message.user",
      ts: "2026-12-16T00:00:00Z",
      payload: {},
    };
    assert(!validateStreamLine(obj));
  });

  it("rejects missing payload", () => {
    const obj = {
      id: "ulid",
      type: "message.user",
      ts: "2026-12-16T00:00:00Z",
      durable: true,
    };
    assert(!validateStreamLine(obj));
  });

  it("validates with extra fields", () => {
    const obj = {
      id: "ulid",
      type: "message.user",
      ts: "2026-12-16T00:00:00Z",
      durable: true,
      payload: {},
      sessionId: "session-123",
      taskId: "task-456",
      extra: "field",
    };
    assert(validateStreamLine(obj));
  });
});

describe("exitCodeFor", () => {
  it("returns 0 for success (ok=true)", () => {
    assert.equal(exitCodeFor({ ok: true }), 0);
  });

  it("returns 1 for general error", () => {
    assert.equal(exitCodeFor({ ok: false, error: "something went wrong" }), 1);
  });

  it("returns 3 for denied error", () => {
    assert.equal(exitCodeFor({ ok: false, error: "tool denied" }), 3);
  });

  it("returns 3 for blocked error", () => {
    assert.equal(exitCodeFor({ ok: false, error: "execution blocked" }), 3);
  });

  it("returns 130 for aborted", () => {
    assert.equal(exitCodeFor({ ok: false, aborted: true }), 130);
  });

  it("returns 1 for undefined settled", () => {
    assert.equal(exitCodeFor(undefined), 1);
  });

  it("returns 1 for null settled", () => {
    assert.equal(exitCodeFor(null as unknown as { ok?: boolean; error?: string }), 1);
  });
});

describe("parseHeadlessArgs with piped stdin", () => {
  it("accepts a missing prompt when stdin is piped (prompt read later)", () => {
    const result = parseHeadlessArgs([], false);
    assert(!("error" in result));
  });
});
