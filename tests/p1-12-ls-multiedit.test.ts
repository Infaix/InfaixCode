import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { run as runLs } from "../packages/runtime/src/tools/ls.ts";
import { run as runMultiEdit } from "../packages/runtime/src/tools/multi-edit.ts";

describe("tools/ls", () => {
  test("lists directory entries sorted with directory markers", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
    try {
      fs.writeFileSync(path.join(tmp, "zebra.txt"), "");
      fs.writeFileSync(path.join(tmp, "apple.txt"), "");
      fs.mkdirSync(path.join(tmp, "src"));
      fs.writeFileSync(path.join(tmp, "src", "main.ts"), "");

      const result = runLs({ path: "." }, { projectRoot: tmp });
      assert.ok(result.ok);
      const lines = result.output.split("\n").filter((l) => l.length > 0);
      assert.ok(lines.includes("apple.txt"));
      assert.ok(lines.includes("zebra.txt"));
      assert.ok(lines.includes("src/"));
      assert.ok(lines[0] === "apple.txt"); // sorted
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("skips dotfiles by default", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
    try {
      fs.writeFileSync(path.join(tmp, "visible.txt"), "");
      fs.writeFileSync(path.join(tmp, ".hidden.txt"), "");

      const result = runLs({ path: "." }, { projectRoot: tmp });
      assert.ok(result.ok);
      assert.ok(result.output.includes("visible.txt"));
      assert.ok(!result.output.includes(".hidden.txt"));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("includes dotfiles when all=true", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
    try {
      fs.writeFileSync(path.join(tmp, "visible.txt"), "");
      fs.writeFileSync(path.join(tmp, ".hidden.txt"), "");

      const result = runLs({ path: ".", all: true }, { projectRoot: tmp });
      assert.ok(result.ok);
      assert.ok(result.output.includes("visible.txt"));
      assert.ok(result.output.includes(".hidden.txt"));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("caps at 1000 entries with truncation note", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
    try {
      for (let i = 0; i < 1050; i++) {
        fs.writeFileSync(path.join(tmp, `file-${i}.txt`), "");
      }

      const result = runLs({ path: "." }, { projectRoot: tmp });
      assert.ok(result.ok);
      const lines = result.output.split("\n");
      assert.ok(result.output.includes("...[50 more entries]"));
      assert.ok(lines.length <= 1002); // 1000 + truncation note + possible empty line
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("rejects path traversal", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
    try {
      const result = runLs({ path: "../../etc" }, { projectRoot: tmp });
      assert.ok(!result.ok);
      assert.ok(result.output.includes("escapes workspace"));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("lists subdirectory when path specified", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
    try {
      fs.mkdirSync(path.join(tmp, "subdir"));
      fs.writeFileSync(path.join(tmp, "subdir", "file.txt"), "");

      const result = runLs({ path: "subdir" }, { projectRoot: tmp });
      assert.ok(result.ok);
      assert.ok(result.output.includes("file.txt"));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("tools/multi_edit", () => {
  test("applies single edit successfully", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
    try {
      const file = path.join(tmp, "test.txt");
      fs.writeFileSync(file, "hello world");

      const result = runMultiEdit(
        { path: "test.txt", edits: [{ old_string: "world", new_string: "there" }] },
        { projectRoot: tmp }
      );
      assert.ok(result.ok);
      assert.ok(result.output.includes("1 edit"));
      assert.strictEqual(fs.readFileSync(file, "utf8"), "hello there");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("applies multiple edits sequentially", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
    try {
      const file = path.join(tmp, "test.txt");
      fs.writeFileSync(file, "foo bar baz");

      const result = runMultiEdit(
        {
          path: "test.txt",
          edits: [
            { old_string: "foo", new_string: "FOO" },
            { old_string: "bar", new_string: "BAR" },
            { old_string: "baz", new_string: "BAZ" },
          ],
        },
        { projectRoot: tmp }
      );
      assert.ok(result.ok);
      assert.ok(result.output.includes("3 edits"));
      assert.strictEqual(fs.readFileSync(file, "utf8"), "FOO BAR BAZ");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("fails on non-existent oldString and leaves file unchanged", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
    try {
      const file = path.join(tmp, "test.txt");
      const original = "hello world";
      fs.writeFileSync(file, original);

      const result = runMultiEdit(
        { path: "test.txt", edits: [{ old_string: "nonexistent", new_string: "replacement" }] },
        { projectRoot: tmp }
      );
      assert.ok(!result.ok);
      assert.ok(result.output.includes("edit 0"));
      assert.ok(result.output.includes("not found"));
      assert.strictEqual(fs.readFileSync(file, "utf8"), original);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("fails on duplicate oldString without replace_all and leaves file unchanged", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
    try {
      const file = path.join(tmp, "test.txt");
      const original = "foo foo foo";
      fs.writeFileSync(file, original);

      const result = runMultiEdit(
        { path: "test.txt", edits: [{ old_string: "foo", new_string: "bar" }] },
        { projectRoot: tmp }
      );
      assert.ok(!result.ok);
      assert.ok(result.output.includes("edit 0"));
      assert.ok(result.output.includes("3 times"));
      assert.ok(result.output.includes("replace_all"));
      assert.strictEqual(fs.readFileSync(file, "utf8"), original);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("replaces all occurrences with replace_all", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
    try {
      const file = path.join(tmp, "test.txt");
      fs.writeFileSync(file, "foo foo foo");

      const result = runMultiEdit(
        { path: "test.txt", edits: [{ old_string: "foo", new_string: "bar", replace_all: true }] },
        { projectRoot: tmp }
      );
      assert.ok(result.ok);
      assert.strictEqual(fs.readFileSync(file, "utf8"), "bar bar bar");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("handles literal $ in newString", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
    try {
      const file = path.join(tmp, "test.txt");
      fs.writeFileSync(file, "price: 100");

      const result = runMultiEdit(
        { path: "test.txt", edits: [{ old_string: "100", new_string: "$100" }] },
        { projectRoot: tmp }
      );
      assert.ok(result.ok);
      assert.strictEqual(fs.readFileSync(file, "utf8"), "price: $100");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("fails on second edit and leaves file unchanged", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
    try {
      const file = path.join(tmp, "test.txt");
      const original = "hello world";
      fs.writeFileSync(file, original);

      const result = runMultiEdit(
        {
          path: "test.txt",
          edits: [
            { old_string: "hello", new_string: "hi" },
            { old_string: "nonexistent", new_string: "replacement" },
          ],
        },
        { projectRoot: tmp }
      );
      assert.ok(!result.ok);
      assert.ok(result.output.includes("edit 1"));
      assert.strictEqual(fs.readFileSync(file, "utf8"), original);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("requires path parameter", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
    try {
      const result = runMultiEdit({ edits: [] }, { projectRoot: tmp });
      assert.ok(!result.ok);
      assert.ok(result.output.includes("required"));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("requires edits array parameter", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
    try {
      fs.writeFileSync(path.join(tmp, "test.txt"), "content");
      const result = runMultiEdit({ path: "test.txt" }, { projectRoot: tmp });
      assert.ok(!result.ok);
      assert.ok(result.output.includes("array"));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
