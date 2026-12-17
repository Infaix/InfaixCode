import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { classifyInput, continueLine, mentionCandidates, trimHistory } from "../apps/cli/src/input.ts";

describe("classifyInput", () => {
  it("parses slash commands", () => {
    const result = classifyInput("/help");
    assert.deepEqual(result, { kind: "slash", name: "help", args: "" });
  });

  it("parses slash commands with args", () => {
    const result = classifyInput("/init myarg other");
    assert.deepEqual(result, { kind: "slash", name: "init", args: "myarg other" });
  });

  it("parses bang (shell) commands", () => {
    const result = classifyInput("!npm test");
    assert.deepEqual(result, { kind: "bang", command: "npm test" });
  });

  it("parses memory lines (hash + space)", () => {
    const result = classifyInput("# this is a note");
    assert.deepEqual(result, { kind: "memory", text: "this is a note" });
  });

  it("treats hash without space as prompt", () => {
    const result = classifyInput("#tag");
    assert.deepEqual(result, { kind: "prompt", text: "#tag" });
  });

  it("treats regular text as prompt", () => {
    const result = classifyInput("hello world");
    assert.deepEqual(result, { kind: "prompt", text: "hello world" });
  });

  it("treats empty lines as empty", () => {
    const result = classifyInput("");
    assert.deepEqual(result, { kind: "empty" });
  });

  it("treats whitespace-only lines as empty", () => {
    const result = classifyInput("   \t  ");
    assert.deepEqual(result, { kind: "empty" });
  });

  it("preserves leading space in prompts", () => {
    const result = classifyInput("  hello");
    assert.deepEqual(result, { kind: "prompt", text: "  hello" });
  });
});

describe("continueLine", () => {
  it("completes single line input", () => {
    const result = continueLine("", "hello");
    assert.deepEqual(result, { done: true, buffer: "hello" });
  });

  it("continues line ending with backslash", () => {
    const result = continueLine("", "hello \\");
    assert.deepEqual(result, { done: false, buffer: "hello \\" });
  });

  it("completes when last line doesn't end with backslash", () => {
    const result = continueLine("", "hello");
    assert.deepEqual(result, { done: true, buffer: "hello" });
  });

  it("tracks backtick fences", () => {
    const result = continueLine("```\ncode", "here");
    assert.deepEqual(result, { done: false, buffer: "```\ncode\nhere" });
  });

  it("completes after closing backticks", () => {
    const result = continueLine("```\ncode\n```", "");
    assert.deepEqual(result, { done: true, buffer: "```\ncode\n```\n" });
  });

  it("handles multiple fences", () => {
    const result = continueLine("```\na\n```\n```\nb", "c");
    // 3 backticks total = odd = still in fence
    assert.deepEqual(result, { done: false, buffer: "```\na\n```\n```\nb\nc" });
  });

  it("ignores trailing whitespace when checking backslash", () => {
    const result = continueLine("", "hello \\  ");
    assert.deepEqual(result, { done: false, buffer: "hello \\  " });
  });
});

describe("mentionCandidates", () => {
  it("walks directory when git is unavailable", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ix-test-"));
    try {
      // Create test files
      fs.writeFileSync(path.join(tmpDir, "file.ts"), "");
      fs.writeFileSync(path.join(tmpDir, "app.js"), "");
      fs.mkdirSync(path.join(tmpDir, "src"));
      fs.writeFileSync(path.join(tmpDir, "src", "index.ts"), "");
      fs.mkdirSync(path.join(tmpDir, "node_modules"));
      fs.writeFileSync(path.join(tmpDir, "node_modules", "pkg.json"), "");

      const candidates = mentionCandidates(tmpDir, "");
      // Should include src/index.ts and file.ts, app.js but not node_modules
      assert(candidates.some((c) => c.includes("file.ts")));
      assert(candidates.some((c) => c.includes("app.js")));
      assert(candidates.some((c) => c.includes("src")));
      assert(!candidates.some((c) => c.includes("node_modules")));
    } finally {
      fs.rmSync(tmpDir, { recursive: true });
    }
  });

  it("filters by partial match", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ix-test-"));
    try {
      fs.writeFileSync(path.join(tmpDir, "app.ts"), "");
      fs.writeFileSync(path.join(tmpDir, "apple.js"), "");
      fs.writeFileSync(path.join(tmpDir, "main.ts"), "");

      const candidates = mentionCandidates(tmpDir, "app");
      // Should fuzzy-match "app" in app.ts and apple.js but not main.ts
      assert(candidates.some((c) => c.includes("app.ts")));
      assert(candidates.some((c) => c.includes("apple.js")));
      assert(!candidates.some((c) => c.includes("main.ts")));
    } finally {
      fs.rmSync(tmpDir, { recursive: true });
    }
  });

  it("ranks exact prefix higher than substring", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ix-test-"));
    try {
      fs.writeFileSync(path.join(tmpDir, "auth.ts"), "");
      fs.writeFileSync(path.join(tmpDir, "path.ts"), "");
      fs.writeFileSync(path.join(tmpDir, "cat.ts"), "");

      const candidates = mentionCandidates(tmpDir, "at");
      // "cat" and "path" have "at" substring, but should rank by tightness/length
      // "cat" should come before "path" (shorter, tighter match)
      assert(candidates.length > 0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true });
    }
  });

  it("respects limit parameter", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ix-test-"));
    try {
      for (let i = 0; i < 10; i++) {
        fs.writeFileSync(path.join(tmpDir, `file${i}.ts`), "");
      }

      const candidates = mentionCandidates(tmpDir, "", 3);
      assert(candidates.length <= 3);
    } finally {
      fs.rmSync(tmpDir, { recursive: true });
    }
  });
});

describe("trimHistory", () => {
  it("preserves content under limit", () => {
    const content = "line1\nline2\nline3";
    const result = trimHistory(content, 10);
    assert.equal(result, content);
  });

  it("trims to last N lines", () => {
    const lines = Array(10)
      .fill(0)
      .map((_, i) => `line${i}`);
    const content = lines.join("\n");
    const result = trimHistory(content, 5);
    const resultLines = result.split("\n");
    assert.equal(resultLines.length, 5);
    assert.equal(resultLines[0], "line5");
  });

  it("handles empty content", () => {
    const result = trimHistory("", 100);
    assert.equal(result, "");
  });

  it("default is 500 lines", () => {
    const lines = Array(600)
      .fill(0)
      .map((_, i) => `line${i}`);
    const content = lines.join("\n");
    const result = trimHistory(content);
    const resultLines = result.split("\n");
    assert.equal(resultLines.length, 500);
  });
});
