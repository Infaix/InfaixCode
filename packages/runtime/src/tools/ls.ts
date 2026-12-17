import fs from "node:fs";
import { resolveWithin } from "#security";
import type { ToolResult, ToolSpec } from "../types.ts";

export const spec: ToolSpec = {
  type: "function",
  function: {
    name: "ls",
    description: "List a workspace directory, with optional hidden files and directory markers.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Directory path (default '.')" },
        all: { type: "boolean", description: "Include hidden files (default false)" },
      },
    },
  },
};

export function run(args: Record<string, unknown>, ctx: { projectRoot: string }): ToolResult {
  try {
    const dirPath = typeof args.path === "string" ? args.path : ".";
    const all = args.all === true;

    const dir = resolveWithin(ctx.projectRoot, dirPath);
    const stat = fs.statSync(dir);
    if (!stat.isDirectory()) {
      return { ok: false, output: `not a directory: ${dirPath}` };
    }

    const entries = fs.readdirSync(dir, { withFileTypes: true });
    const filtered = entries
      .filter((e) => all || !e.name.startsWith("."))
      .map((e) => (e.isDirectory() ? `${e.name}/` : e.name))
      .sort();

    if (filtered.length > 1000) {
      const truncated = filtered.slice(0, 1000);
      return { ok: true, output: `${truncated.join("\n")}\n...[${filtered.length - 1000} more entries]` };
    }

    return { ok: true, output: filtered.join("\n") };
  } catch (err) {
    return { ok: false, output: err instanceof Error ? err.message : String(err) };
  }
}
