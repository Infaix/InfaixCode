import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { parseSessionArgs } from "../apps/cli/src/args.ts";

describe("parseSessionArgs", () => {
  it("returns new mode with empty argv", () => {
    const result = parseSessionArgs([]);
    assert.equal(result.mode, "new");
    assert.equal(result.sessionId, undefined);
    assert.deepEqual(result.rest, []);
  });

  it("returns continue mode with -c flag", () => {
    const result = parseSessionArgs(["-c"]);
    assert.equal(result.mode, "continue");
    assert.equal(result.sessionId, undefined);
    assert.deepEqual(result.rest, []);
  });

  it("returns continue mode with --continue flag", () => {
    const result = parseSessionArgs(["--continue"]);
    assert.equal(result.mode, "continue");
    assert.equal(result.sessionId, undefined);
    assert.deepEqual(result.rest, []);
  });

  it("returns continue mode with -c and other args", () => {
    const result = parseSessionArgs(["-c", "some", "other", "args"]);
    assert.equal(result.mode, "continue");
    assert.deepEqual(result.rest, ["some", "other", "args"]);
  });

  it("returns resume mode with -r flag and no session id", () => {
    const result = parseSessionArgs(["-r"]);
    assert.equal(result.mode, "resume");
    assert.equal(result.sessionId, undefined);
    assert.deepEqual(result.rest, []);
  });

  it("returns resume mode with --resume flag and no session id", () => {
    const result = parseSessionArgs(["--resume"]);
    assert.equal(result.mode, "resume");
    assert.equal(result.sessionId, undefined);
    assert.deepEqual(result.rest, []);
  });

  it("returns resume mode with -r and session id", () => {
    const result = parseSessionArgs(["-r", "sess-123"]);
    assert.equal(result.mode, "resume");
    assert.equal(result.sessionId, "sess-123");
    assert.deepEqual(result.rest, []);
  });

  it("returns resume mode with -r, session id and other args", () => {
    const result = parseSessionArgs(["-r", "sess-123", "other", "args"]);
    assert.equal(result.mode, "resume");
    assert.equal(result.sessionId, "sess-123");
    assert.deepEqual(result.rest, ["other", "args"]);
  });

  it("does not treat flag-like arg as session id", () => {
    const result = parseSessionArgs(["-r", "--flag"]);
    assert.equal(result.mode, "resume");
    assert.equal(result.sessionId, undefined);
    assert.deepEqual(result.rest, ["--flag"]);
  });

  it("recognizes -c even after chat command", () => {
    const result = parseSessionArgs(["chat", "-c"]);
    assert.equal(result.mode, "continue");
    assert.deepEqual(result.rest, []);
  });

  it("handles -r with session id containing hyphens", () => {
    const result = parseSessionArgs(["-r", "my-long-session-id-123"]);
    assert.equal(result.mode, "resume");
    assert.equal(result.sessionId, "my-long-session-id-123");
  });
});
