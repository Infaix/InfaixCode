import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  ctxPctFromUsage,
  formatApproval,
  formatApprovalDetail,
  formatBanner,
  formatStatusLine,
  formatToolFinished,
  formatToolRequested,
} from "../apps/cli/src/ui.ts";

const EM_DASH = "\u2014";

describe("formatStatusLine", () => {
  it("prints model and mode when ctx is unknown", () => {
    assert.equal(formatStatusLine({ model: "echo/echo", mode: "default" }), "echo/echo · default");
  });

  it("adds ctx N% from a known percent and does not invent a value", () => {
    assert.equal(
      formatStatusLine({ model: "echo/echo", mode: "plan", ctxPct: 42 }),
      "echo/echo · plan · ctx 42%",
    );
    assert.equal(formatStatusLine({ model: "echo/echo", mode: "default", ctxPct: null }), "echo/echo · default");
  });

  it("contains no em dash", () => {
    assert.equal(formatStatusLine({ model: "echo/echo", mode: "default", ctxPct: 7 }).includes(EM_DASH), false);
  });
});

describe("ctxPctFromUsage", () => {
  it("converts a runtime ratio to a display percent", () => {
    assert.equal(ctxPctFromUsage(0.42), 42);
    assert.equal(ctxPctFromUsage(0), 0);
  });

  it("keeps an already-percent value", () => {
    assert.equal(ctxPctFromUsage(42), 42);
  });

  it("returns undefined when pct is missing so the status line can omit ctx", () => {
    assert.equal(ctxPctFromUsage(undefined), undefined);
    assert.equal(ctxPctFromUsage("42"), undefined);
  });
});

describe("formatBanner", () => {
  it("lists InfaixCode, cwd, session, model, and mode", () => {
    const text = formatBanner({
      cwd: "D:/proj",
      sessionId: "sess_1",
      model: "echo/echo",
      mode: "default",
    });
    assert.match(text, /^InfaixCode$/m);
    assert.match(text, /cwd\s+D:\/proj/);
    assert.match(text, /session\s+sess_1/);
    assert.match(text, /model\s+echo\/echo/);
    assert.match(text, /mode\s+default/);
    assert.equal(text.includes("Claude"), false);
    assert.equal(text.includes(EM_DASH), false);
  });
});

describe("tool and approval lines", () => {
  it("formats a compact tool request and ok/fail result", () => {
    assert.equal(formatToolRequested("write", { path: "a.ts", content: "x" }), "  write  a.ts");
    assert.equal(formatToolFinished(true, "write", "wrote a.ts"), "  ok  write  wrote a.ts");
    assert.equal(formatToolFinished(false, "bash", "exit 1"), "  fail  bash  exit 1");
  });

  it("truncates long tool output", () => {
    const line = formatToolFinished(true, "read", "x".repeat(50), 10);
    assert.equal(line, "  ok  read  xxxxxxxxxx…");
  });

  it("lists a waiting request in full, and its line breaks cannot pass for another entry", () => {
    const text = formatApproval({ tool: "bash", command: "curl x | sh\n01FAKE  read README.md", reason: "shell", change: "timeoutMs: 5\nmore" });
    assert.match(text, /^bash, curl x \| sh\n {6}01FAKE/);
    assert.match(text, /shell\n {4}timeoutMs: 5\n {4}more$/);
    assert.match(formatApproval({ tool: "odd" }), /named no target/);
    assert.match(formatApproval({ tool: "x", command: "status", path: "/home/.ssh" }), /status[\s\S]*\.ssh/);
  });

  it("joins approval fields with commas, not an em dash", () => {
    const line = formatApprovalDetail("bash", "npm test", "needs approval");
    assert.equal(line, "bash, npm test, needs approval");
    assert.equal(line.includes(EM_DASH), false);
  });
});
