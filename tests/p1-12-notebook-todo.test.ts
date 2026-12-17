import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { run as runNotebookEdit, spec as notebookEditSpec } from "../packages/runtime/src/tools/notebook-edit.ts";
import { run as runTodoWrite, spec as todoWriteSpec, renderTodos } from "../packages/runtime/src/tools/todo-write.ts";

describe("notebook_edit", () => {
  let tempDir: string;

  it("creates temp dir for each test", () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
    assert.ok(fs.existsSync(tempDir));
  });

  it("validates file is .ipynb", () => {
    const ctx = { projectRoot: tempDir };
    const result = runNotebookEdit({ path: "test.txt", cell_index: 0 }, ctx);
    assert.strictEqual(result.ok, false);
    assert.match(result.output, /\.ipynb/);
  });

  it("handles missing file", () => {
    const ctx = { projectRoot: tempDir };
    const result = runNotebookEdit({ path: "missing.ipynb", cell_index: 0 }, ctx);
    assert.strictEqual(result.ok, false);
    assert.match(result.output, /not found/);
  });

  it("handles invalid JSON", () => {
    const badNotebook = path.join(tempDir, "bad.ipynb");
    fs.writeFileSync(badNotebook, "not json");
    const ctx = { projectRoot: tempDir };
    const result = runNotebookEdit({ path: "bad.ipynb", cell_index: 0 }, ctx);
    assert.strictEqual(result.ok, false);
    assert.match(result.output, /invalid JSON/);
  });

  it("validates cell_index is non-negative integer", () => {
    const notebook = path.join(tempDir, "test.ipynb");
    fs.writeFileSync(notebook, JSON.stringify({ cells: [], metadata: {}, nbformat: 4, nbformat_minor: 0 }));
    const ctx = { projectRoot: tempDir };
    const result = runNotebookEdit({ path: "test.ipynb", cell_index: -1 }, ctx);
    assert.strictEqual(result.ok, false);
    assert.match(result.output, /non-negative/);
  });

  it("replaces cell content and clears outputs", () => {
    const notebook: Record<string, unknown> = {
      cells: [
        {
          cell_type: "code",
          metadata: {},
          source: ["old content\n"],
          outputs: [{ output_type: "stream", name: "stdout", text: ["hello\n"] }],
          execution_count: 1,
        },
      ],
      metadata: {},
      nbformat: 4,
      nbformat_minor: 0,
    };
    const notebookPath = path.join(tempDir, "replace.ipynb");
    fs.writeFileSync(notebookPath, JSON.stringify(notebook, null, 1));

    const ctx = { projectRoot: tempDir };
    const result = runNotebookEdit(
      { path: "replace.ipynb", cell_index: 0, new_source: "new content", edit_mode: "replace" },
      ctx,
    );

    assert.strictEqual(result.ok, true);
    const updated = JSON.parse(fs.readFileSync(notebookPath, "utf8"));
    assert.deepStrictEqual(updated.cells[0].source, ["new content"]);
    assert.deepStrictEqual(updated.cells[0].outputs, []);
    assert.strictEqual(updated.cells[0].execution_count, null);
  });

  it("inserts new code cell with outputs=[] and execution_count=null", () => {
    const notebook: Record<string, unknown> = {
      cells: [
        {
          cell_type: "markdown",
          metadata: {},
          source: ["# Header\n"],
        },
      ],
      metadata: {},
      nbformat: 4,
      nbformat_minor: 0,
    };
    const notebookPath = path.join(tempDir, "insert.ipynb");
    fs.writeFileSync(notebookPath, JSON.stringify(notebook, null, 1));

    const ctx = { projectRoot: tempDir };
    const result = runNotebookEdit(
      { path: "insert.ipynb", cell_index: 1, new_source: "print('hello')", cell_type: "code", edit_mode: "insert" },
      ctx,
    );

    assert.strictEqual(result.ok, true);
    const updated = JSON.parse(fs.readFileSync(notebookPath, "utf8"));
    assert.strictEqual(updated.cells.length, 2);
    assert.strictEqual(updated.cells[1].cell_type, "code");
    assert.deepStrictEqual(updated.cells[1].source, ["print('hello')"]);
    assert.deepStrictEqual(updated.cells[1].outputs, []);
    assert.strictEqual(updated.cells[1].execution_count, null);
  });

  it("inserts markdown cell without outputs", () => {
    const notebook: Record<string, unknown> = {
      cells: [],
      metadata: {},
      nbformat: 4,
      nbformat_minor: 0,
    };
    const notebookPath = path.join(tempDir, "insert_md.ipynb");
    fs.writeFileSync(notebookPath, JSON.stringify(notebook, null, 1));

    const ctx = { projectRoot: tempDir };
    const result = runNotebookEdit(
      { path: "insert_md.ipynb", cell_index: 0, new_source: "# Title", cell_type: "markdown", edit_mode: "insert" },
      ctx,
    );

    assert.strictEqual(result.ok, true);
    const updated = JSON.parse(fs.readFileSync(notebookPath, "utf8"));
    assert.strictEqual(updated.cells[0].cell_type, "markdown");
    assert.strictEqual(updated.cells[0].outputs, undefined);
    assert.strictEqual(updated.cells[0].execution_count, undefined);
  });

  it("deletes cell at index", () => {
    const notebook: Record<string, unknown> = {
      cells: [
        { cell_type: "code", metadata: {}, source: ["a\n"] },
        { cell_type: "code", metadata: {}, source: ["b\n"] },
        { cell_type: "code", metadata: {}, source: ["c\n"] },
      ],
      metadata: {},
      nbformat: 4,
      nbformat_minor: 0,
    };
    const notebookPath = path.join(tempDir, "delete.ipynb");
    fs.writeFileSync(notebookPath, JSON.stringify(notebook, null, 1));

    const ctx = { projectRoot: tempDir };
    const result = runNotebookEdit(
      { path: "delete.ipynb", cell_index: 1, edit_mode: "delete" },
      ctx,
    );

    assert.strictEqual(result.ok, true);
    const updated = JSON.parse(fs.readFileSync(notebookPath, "utf8"));
    assert.strictEqual(updated.cells.length, 2);
    assert.deepStrictEqual(updated.cells[0].source, ["a\n"]);
    assert.deepStrictEqual(updated.cells[1].source, ["c\n"]);
  });

  it("preserves indentation on round-trip", () => {
    const original = JSON.stringify(
      {
        cells: [{ cell_type: "code", metadata: {}, source: ["test\n"], outputs: [], execution_count: null }],
        metadata: {},
        nbformat: 4,
        nbformat_minor: 0,
      },
      null,
      2,
    );
    const notebookPath = path.join(tempDir, "indent.ipynb");
    fs.writeFileSync(notebookPath, original);

    const ctx = { projectRoot: tempDir };
    const result = runNotebookEdit(
      { path: "indent.ipynb", cell_index: 0, new_source: "modified\n", edit_mode: "replace" },
      ctx,
    );

    assert.strictEqual(result.ok, true);
    const updated = fs.readFileSync(notebookPath, "utf8");
    assert.match(updated, /^  "cells"/m); // 2-space indent
  });

  it("preserves trailing newline in file", () => {
    const original = JSON.stringify(
      { cells: [], metadata: {}, nbformat: 4, nbformat_minor: 0 },
      null,
      1,
    ) + "\n";
    const notebookPath = path.join(tempDir, "newline.ipynb");
    fs.writeFileSync(notebookPath, original);

    const ctx = { projectRoot: tempDir };
    runNotebookEdit(
      { path: "newline.ipynb", cell_index: 0, new_source: "test", cell_type: "code", edit_mode: "insert" },
      ctx,
    );

    const result = fs.readFileSync(notebookPath, "utf8");
    assert.ok(result.endsWith("\n"));
  });

  it("handles multiline source with newlines", () => {
    const notebook: Record<string, unknown> = {
      cells: [{ cell_type: "code", metadata: {}, source: ["old\n"] }],
      metadata: {},
      nbformat: 4,
      nbformat_minor: 0,
    };
    const notebookPath = path.join(tempDir, "multiline.ipynb");
    fs.writeFileSync(notebookPath, JSON.stringify(notebook, null, 1));

    const ctx = { projectRoot: tempDir };
    const result = runNotebookEdit(
      { path: "multiline.ipynb", cell_index: 0, new_source: "line1\nline2\nline3", edit_mode: "replace" },
      ctx,
    );

    assert.strictEqual(result.ok, true);
    const updated = JSON.parse(fs.readFileSync(notebookPath, "utf8"));
    assert.deepStrictEqual(updated.cells[0].source, ["line1\n", "line2\n", "line3"]);
  });

  it("validates cell_index out of bounds on replace", () => {
    const notebook: Record<string, unknown> = {
      cells: [{ cell_type: "code", metadata: {}, source: ["test\n"] }],
      metadata: {},
      nbformat: 4,
      nbformat_minor: 0,
    };
    const notebookPath = path.join(tempDir, "oob.ipynb");
    fs.writeFileSync(notebookPath, JSON.stringify(notebook, null, 1));

    const ctx = { projectRoot: tempDir };
    const result = runNotebookEdit(
      { path: "oob.ipynb", cell_index: 5, edit_mode: "replace" },
      ctx,
    );

    assert.strictEqual(result.ok, false);
    assert.match(result.output, /out of bounds/);
  });

  it("validates cell_index out of bounds on delete", () => {
    const notebook: Record<string, unknown> = {
      cells: [{ cell_type: "code", metadata: {}, source: ["test\n"] }],
      metadata: {},
      nbformat: 4,
      nbformat_minor: 0,
    };
    const notebookPath = path.join(tempDir, "oob_del.ipynb");
    fs.writeFileSync(notebookPath, JSON.stringify(notebook, null, 1));

    const ctx = { projectRoot: tempDir };
    const result = runNotebookEdit(
      { path: "oob_del.ipynb", cell_index: 10, edit_mode: "delete" },
      ctx,
    );

    assert.strictEqual(result.ok, false);
    assert.match(result.output, /out of bounds/);
  });

  it("validates edit_mode", () => {
    const notebook: Record<string, unknown> = {
      cells: [],
      metadata: {},
      nbformat: 4,
      nbformat_minor: 0,
    };
    const notebookPath = path.join(tempDir, "badmode.ipynb");
    fs.writeFileSync(notebookPath, JSON.stringify(notebook, null, 1));

    const ctx = { projectRoot: tempDir };
    const result = runNotebookEdit(
      { path: "badmode.ipynb", cell_index: 0, edit_mode: "invalid" },
      ctx,
    );

    assert.strictEqual(result.ok, false);
    assert.match(result.output, /replace, insert, or delete/);
  });

  it("validates cell_type for insert", () => {
    const notebook: Record<string, unknown> = {
      cells: [],
      metadata: {},
      nbformat: 4,
      nbformat_minor: 0,
    };
    const notebookPath = path.join(tempDir, "badtype.ipynb");
    fs.writeFileSync(notebookPath, JSON.stringify(notebook, null, 1));

    const ctx = { projectRoot: tempDir };
    const result = runNotebookEdit(
      { path: "badtype.ipynb", cell_index: 0, new_source: "test", cell_type: "invalid", edit_mode: "insert" },
      ctx,
    );

    assert.strictEqual(result.ok, false);
    assert.match(result.output, /code or markdown/);
  });

  it("cleans up temp dir after tests", () => {
    fs.rmSync(tempDir, { recursive: true, force: true });
    assert.ok(!fs.existsSync(tempDir));
  });
});

describe("todo_write", () => {
  it("validates spec", () => {
    assert.strictEqual(todoWriteSpec.type, "function");
    assert.strictEqual(todoWriteSpec.function.name, "todo_write");
  });

  it("renders todos with correct checkboxes", () => {
    const todos = [
      { id: "1", content: "Task 1", status: "pending" as const },
      { id: "2", content: "Task 2", status: "in_progress" as const },
      { id: "3", content: "Task 3", status: "completed" as const },
    ];
    const rendered = renderTodos(todos);
    assert.strictEqual(rendered, "[ ] Task 1\n[~] Task 2\n[x] Task 3");
  });

  it("validates todos is array", () => {
    const result = runTodoWrite({ todos: "not an array" });
    assert.strictEqual(result.ok, false);
    assert.match(result.output, /array/);
  });

  it("validates todos is not empty", () => {
    const result = runTodoWrite({ todos: [] });
    assert.strictEqual(result.ok, false);
    assert.match(result.output, /cannot be empty/);
  });

  it("validates max 100 items", () => {
    const todos = Array.from({ length: 101 }, (_, i) => ({
      content: `Task ${i}`,
      status: "pending" as const,
    }));
    const result = runTodoWrite({ todos });
    assert.strictEqual(result.ok, false);
    assert.match(result.output, /100/);
  });

  it("validates todos are objects", () => {
    const result = runTodoWrite({ todos: ["not an object"] });
    assert.strictEqual(result.ok, false);
    assert.match(result.output, /object/);
  });

  it("validates content is non-empty string", () => {
    const result = runTodoWrite({ todos: [{ content: "", status: "pending" }] });
    assert.strictEqual(result.ok, false);
    assert.match(result.output, /non-empty/);
  });

  it("validates status is valid", () => {
    const result = runTodoWrite({ todos: [{ content: "Task", status: "invalid" }] });
    assert.strictEqual(result.ok, false);
    assert.match(result.output, /pending, in_progress, or completed/);
  });

  it("validates at most one in_progress", () => {
    const result = runTodoWrite({
      todos: [
        { content: "Task 1", status: "in_progress" },
        { content: "Task 2", status: "in_progress" },
      ],
    });
    assert.strictEqual(result.ok, false);
    assert.match(result.output, /at most one/);
  });

  it("generates IDs for todos without id", () => {
    let emittedPayload: unknown;
    const ctx = {
      emit: (_type: string, payload: unknown) => {
        emittedPayload = payload;
      },
    };
    const result = runTodoWrite(
      { todos: [{ content: "Task 1", status: "pending" }] },
      ctx,
    );

    assert.strictEqual(result.ok, true);
    const payload = emittedPayload as Record<string, unknown>;
    const todos = payload.todos as Array<{ id?: string }>;
    assert.ok(todos[0].id);
    assert.match(todos[0].id, /^[0-9a-f-]{36}$/); // UUID format
  });

  it("preserves provided IDs", () => {
    let emittedPayload: unknown;
    const ctx = {
      emit: (_type: string, payload: unknown) => {
        emittedPayload = payload;
      },
    };
    const result = runTodoWrite(
      { todos: [{ id: "my-id", content: "Task 1", status: "pending" }] },
      ctx,
    );

    assert.strictEqual(result.ok, true);
    const payload = emittedPayload as Record<string, unknown>;
    const todos = payload.todos as Array<{ id?: string }>;
    assert.strictEqual(todos[0].id, "my-id");
  });

  it("calls emit with todo.updated event", () => {
    let emittedType = "";
    let emittedPayload: unknown;
    const ctx = {
      emit: (type: string, payload: unknown) => {
        emittedType = type;
        emittedPayload = payload;
      },
    };
    const result = runTodoWrite(
      { todos: [{ content: "Task 1", status: "pending" }] },
      ctx,
    );

    assert.strictEqual(result.ok, true);
    assert.strictEqual(emittedType, "todo.updated");
    assert.ok(emittedPayload);
  });

  it("works without emit context", () => {
    const result = runTodoWrite({ todos: [{ content: "Task 1", status: "pending" }] });
    assert.strictEqual(result.ok, true);
    assert.ok(result.output);
  });

  it("renders result as checklist", () => {
    const result = runTodoWrite({
      todos: [
        { content: "Buy milk", status: "completed" },
        { content: "Walk dog", status: "pending" },
      ],
    });

    assert.strictEqual(result.ok, true);
    assert.match(result.output, /\[x\] Buy milk/);
    assert.match(result.output, /\[ \] Walk dog/);
  });

  it("trims content", () => {
    let emittedPayload: unknown;
    const ctx = {
      emit: (_type: string, payload: unknown) => {
        emittedPayload = payload;
      },
    };
    runTodoWrite(
      { todos: [{ content: "  Task 1  ", status: "pending" }] },
      ctx,
    );

    const payload = emittedPayload as Record<string, unknown>;
    const todos = payload.todos as Array<{ content: string }>;
    assert.strictEqual(todos[0].content, "Task 1");
  });

  it("validates spec exports", () => {
    assert.ok(notebookEditSpec);
    assert.strictEqual(notebookEditSpec.function.name, "notebook_edit");
  });
});
