import fs from "node:fs";
import path from "node:path";
import { resolveWithin } from "#security";
import { writeFileAtomic } from "#platform";
import type { ToolResult, ToolSpec } from "../types.ts";

export const spec: ToolSpec = {
  type: "function",
  function: {
    name: "multi_edit",
    description: "Apply multiple edits to a file atomically.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "File path" },
        edits: {
          type: "array",
          description: "Array of edits to apply sequentially",
          items: {
            type: "object",
            properties: {
              old_string: { type: "string", description: "String to replace" },
              new_string: { type: "string", description: "Replacement string" },
              replace_all: { type: "boolean", description: "Replace all occurrences (default false)" },
            },
            required: ["old_string", "new_string"],
          },
        },
      },
      required: ["path", "edits"],
    },
  },
};

export function run(args: Record<string, unknown>, ctx: { projectRoot: string }): ToolResult {
  try {
    const filePath = typeof args.path === "string" ? args.path : "";
    if (!filePath) {
      return { ok: false, output: "path is required" };
    }

    if (!Array.isArray(args.edits)) {
      return { ok: false, output: "edits must be an array" };
    }

    const file = resolveWithin(ctx.projectRoot, filePath);
    const stat = fs.statSync(file);
    if (!stat.isFile()) {
      return { ok: false, output: `not a file: ${filePath}` };
    }

    let text = fs.readFileSync(file, "utf8");

    // Apply edits sequentially in memory
    for (let i = 0; i < args.edits.length; i++) {
      const edit = args.edits[i] as Record<string, unknown>;
      const oldString = typeof edit.old_string === "string" ? edit.old_string : "";
      const newString = typeof edit.new_string === "string" ? edit.new_string : "";
      const replaceAll = edit.replace_all === true;

      if (!oldString) {
        return { ok: false, output: `edit ${i}: oldString is required` };
      }

      const count = text.split(oldString).length - 1;
      if (count === 0) {
        return { ok: false, output: `edit ${i}: oldString not found` };
      }
      if (count > 1 && !replaceAll) {
        return { ok: false, output: `edit ${i}: oldString occurs ${count} times; pass replace_all` };
      }

      text = text.split(oldString).join(newString);
    }

    // All edits succeeded; write atomically
    writeFileAtomic(file, text);

    const relativePath = path.relative(ctx.projectRoot, file).split(path.sep).join("/");
    return { ok: true, output: `edited ${relativePath} (${args.edits.length} edit${args.edits.length === 1 ? "" : "s"})` };
  } catch (err) {
    return { ok: false, output: err instanceof Error ? err.message : String(err) };
  }
}
