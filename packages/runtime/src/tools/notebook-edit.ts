import fs from "node:fs";
import path from "node:path";
import { resolveWithin } from "#security";
import type { ToolResult, ToolSpec } from "../types.ts";
import { readForEdit, likeBefore } from "../edit-text.ts";

interface NotebookEditArgs {
  path: string;
  cell_index: number;
  new_source?: string;
  cell_type?: "code" | "markdown";
  edit_mode?: "replace" | "insert" | "delete";
}

interface NotebookCell {
  cell_type: string;
  metadata: Record<string, unknown>;
  source: string[] | string;
  outputs?: unknown[];
  execution_count?: number | null;
}

interface Notebook {
  cells: NotebookCell[];
  metadata: Record<string, unknown>;
  nbformat: number;
  nbformat_minor: number;
}

export const spec: ToolSpec = {
  type: "function",
  function: {
    name: "notebook_edit",
    description: "Edit Jupyter notebook cells (replace, insert, or delete).",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Path to .ipynb file, relative to project root" },
        cell_index: { type: "number", description: "Cell index to edit" },
        new_source: { type: "string", description: "New cell source (required for replace/insert)" },
        cell_type: { type: "string", enum: ["code", "markdown"], description: "Cell type for insert" },
        edit_mode: { type: "string", enum: ["replace", "insert", "delete"], description: "Edit mode (default: replace)" },
      },
      required: ["path", "cell_index"],
    },
  },
};

function detectIndentation(content: string): number {
  const lines = content.split("\n");
  for (const line of lines) {
    if (line.match(/^ {2}\S/)) return 2;
    if (line.match(/^ \S/)) return 1;
  }
  return 1; // default to 1 space
}

function normalizeSource(source: string[] | string): string[] {
  if (Array.isArray(source)) return source;
  return source === "" ? [] : source.split("\n").map((line, i, arr) => (i < arr.length - 1 || line.length > 0 ? line + "\n" : line));
}

function sourceToLines(text: string): string[] {
  if (!text) return [];
  const lines = text.split("\n");
  return lines.map((line, i) => (i < lines.length - 1 ? line + "\n" : line));
}

export function run(args: Record<string, unknown>, ctx: { projectRoot: string }): ToolResult {
  try {
    const filePath = resolveWithin(ctx.projectRoot, String(args.path || ""));

    if (!filePath.endsWith(".ipynb")) {
      return { ok: false, output: "file must be .ipynb" };
    }

    if (!fs.existsSync(filePath)) {
      return { ok: false, output: `file not found: ${args.path}` };
    }

    const fileContent = readForEdit(filePath);
    let notebook: Notebook;

    try {
      notebook = JSON.parse(fileContent.replace(/^\ufeff/, ""));
    } catch {
      return { ok: false, output: "invalid JSON in notebook file" };
    }

    if (!Array.isArray(notebook.cells)) {
      return { ok: false, output: "notebook.cells is not an array" };
    }

    const cellIndex = Number(args.cell_index);
    if (!Number.isInteger(cellIndex) || cellIndex < 0) {
      return { ok: false, output: "cell_index must be a non-negative integer" };
    }

    const mode = String(args.edit_mode || "replace") as "replace" | "insert" | "delete";
    if (!["replace", "insert", "delete"].includes(mode)) {
      return { ok: false, output: "edit_mode must be replace, insert, or delete" };
    }

    if (mode === "delete") {
      if (cellIndex >= notebook.cells.length) {
        return { ok: false, output: `cell_index ${cellIndex} out of bounds (${notebook.cells.length} cells)` };
      }
      notebook.cells.splice(cellIndex, 1);
    } else if (mode === "insert") {
      const cellType = String(args.cell_type || "code");
      if (!["code", "markdown"].includes(cellType)) {
        return { ok: false, output: "cell_type must be code or markdown" };
      }

      const sourceText = String(args.new_source || "");
      const sourceLines = sourceToLines(sourceText);

      const newCell: NotebookCell = {
        cell_type: cellType,
        metadata: {},
        source: sourceLines,
      };

      if (cellType === "code") {
        newCell.outputs = [];
        newCell.execution_count = null;
      }

      notebook.cells.splice(cellIndex, 0, newCell);
    } else {
      // replace
      if (cellIndex >= notebook.cells.length) {
        return { ok: false, output: `cell_index ${cellIndex} out of bounds (${notebook.cells.length} cells)` };
      }

      const sourceText = String(args.new_source || "");
      const sourceLines = sourceToLines(sourceText);
      const cell = notebook.cells[cellIndex];

      cell.source = sourceLines;

      if (cell.cell_type === "code") {
        cell.outputs = [];
        cell.execution_count = null;
      }
    }

    // Detect indentation from original
    const indentation = detectIndentation(fileContent);
    const indent = " ".repeat(indentation);

    // Format and write back
    const formatted = JSON.stringify(notebook, null, indentation);
    const trailing = fileContent.endsWith("\n") ? "\n" : "";

    fs.writeFileSync(filePath, likeBefore(fileContent, formatted + trailing), "utf8");

    return { ok: true, output: `edited ${path.relative(ctx.projectRoot, filePath)}` };
  } catch (err) {
    return { ok: false, output: err instanceof Error ? err.message : String(err) };
  }
}
