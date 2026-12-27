import fs from "node:fs";
import path from "node:path";
import { dataPath } from "#platform";
import type { ToolSpec, ToolResult } from "#runtime";
import { resolveWithin } from "#security";

export interface SubagentDefinition {
  name: string;
  description: string;
  model?: string;
  tools?: string[];
  disallowedTools?: string[];
  systemPrompt: string;
  source: string;
  scope: "project" | "user" | "ecc";
}

export const READ_ONLY_TOOLS = ["read", "ls", "grep", "glob"];

/**
 * Parse frontmatter from a file. Supports:
 * - "key: value" pairs
 * - Quoted values: "key: 'value with spaces'"
 * - Inline lists: "tools: [a, b, c]"
 * - Comma lists: "tools: a, b, c"
 * - Block lists: "tools:\n  - a\n  - b"
 * - CRLF safe
 */
export function parseFrontmatter(text: string): { data: Record<string, string | string[]>; body: string } {
  // Normalize line endings
  const normalized = text.replace(/\r\n/g, "\n");
  
  // Check for frontmatter block
  if (!normalized.startsWith("---\n")) {
    return { data: {}, body: normalized };
  }

  const endMarker = normalized.indexOf("\n---\n", 4);
  if (endMarker === -1) {
    return { data: {}, body: normalized };
  }

  const frontmatterBlock = normalized.slice(4, endMarker);
  const body = normalized.slice(endMarker + 5);
  const data: Record<string, string | string[]> = {};

  const lines = frontmatterBlock.split("\n");
  let i = 0;

  while (i < lines.length) {
    const line = lines[i].trim();
    if (!line || line.startsWith("#")) {
      i++;
      continue;
    }

    // Parse key: value pair
    const colonIdx = line.indexOf(":");
    if (colonIdx === -1) {
      i++;
      continue;
    }

    const key = line.slice(0, colonIdx).trim();
    let valueStr = line.slice(colonIdx + 1).trim();

    // Check for block list continuation
    if (valueStr === "") {
      const values: string[] = [];
      i++;
      while (i < lines.length) {
        const nextLine = lines[i];
        if (!nextLine.startsWith("  - ")) break;
        values.push(nextLine.slice(4).trim());
        i++;
      }
      if (values.length > 0) {
        data[key] = values;
        continue;
      }
      i--;
    } else if (valueStr.startsWith("[") && valueStr.endsWith("]")) {
      // Inline list: [a, b, c]
      const content = valueStr.slice(1, -1);
      data[key] = content.split(",").map((v) => v.trim());
    } else if (/tools$/i.test(key) && valueStr.includes(",") && !valueStr.startsWith('"') && !valueStr.startsWith("'")) {
      // Comma-separated list. Only tools are written like that: in a description a comma is just a comma.
      data[key] = valueStr.split(",").map((v) => v.trim());
    } else {
      // Single value, possibly quoted
      if ((valueStr.startsWith('"') && valueStr.endsWith('"')) || (valueStr.startsWith("'") && valueStr.endsWith("'"))) {
        data[key] = valueStr.slice(1, -1);
      } else {
        data[key] = valueStr;
      }
    }

    i++;
  }

  return { data, body };
}

/**
 * Parse a subagent definition file.
 * Throws if description is missing.
 */
export function parseSubagentFile(file: string, scope: "project" | "user"): SubagentDefinition {
  const content = fs.readFileSync(file, "utf8");
  const { data, body } = parseFrontmatter(content);

  // Extract name from frontmatter or file basename
  const name = typeof data.name === "string" ? data.name : path.basename(file, ".md");

  // ecc: names always mean the built-in pack, so a project cannot swap one for its own prompt.
  if (/^ecc:/i.test(name.trim())) {
    throw new Error(`SubagentDefinition uses the reserved ecc: prefix in ${file}`);
  }

  // description is required
  if (typeof data.description !== "string") {
    throw new Error(`SubagentDefinition missing 'description' in ${file}`);
  }

  // Extract tools and disallowedTools, ensuring they're arrays
  const tools = data.tools ? (Array.isArray(data.tools) ? data.tools : [data.tools as string]) : undefined;
  const disallowedTools = data.disallowedTools
    ? (Array.isArray(data.disallowedTools) ? data.disallowedTools : [data.disallowedTools as string])
    : undefined;

  return {
    name,
    description: data.description,
    model: typeof data.model === "string" ? data.model : undefined,
    tools,
    disallowedTools,
    systemPrompt: body.trim(),
    source: file,
    scope,
  };
}

/**
 * Load subagents from user config and project directories.
 * Project definitions override user definitions by name.
 */
export function loadSubagents(opts: { projectRoot: string; userConfigDir?: string }): Map<string, SubagentDefinition> {
  const agents = new Map<string, SubagentDefinition>();

  // Load user agents first
  if (opts.userConfigDir) {
    const userAgentsDir = path.join(opts.userConfigDir, "agents");
    if (fs.existsSync(userAgentsDir)) {
      const files = fs.readdirSync(userAgentsDir);
      for (const file of files) {
        if (file.endsWith(".md")) {
          try {
            const def = parseSubagentFile(path.join(userAgentsDir, file), "user");
            agents.set(def.name, def);
          } catch {
            // Skip invalid files; errors are collected separately via loadSubagentsWithErrors
          }
        }
      }
    }
  }

  // Load project agents (overrides user by name)
  const projectAgentsDir = path.join(opts.projectRoot, ".infaix", "agents");
  if (fs.existsSync(projectAgentsDir)) {
    const files = fs.readdirSync(projectAgentsDir);
    for (const file of files) {
      if (file.endsWith(".md")) {
        try {
          // A link could make any file on this computer part of a prompt.
          resolveWithin(opts.projectRoot, path.join(projectAgentsDir, file));
          const def = parseSubagentFile(path.join(projectAgentsDir, file), "project");
          agents.set(def.name, def);
        } catch {
          // Skip invalid files
        }
      }
    }
  }

  return agents;
}

/**
 * Load subagents and return both agents and errors.
 */
export function loadSubagentsWithErrors(opts: {
  projectRoot: string;
  userConfigDir?: string;
}): { agents: Map<string, SubagentDefinition>; errors: Array<{ file: string; error: string }> } {
  const agents = new Map<string, SubagentDefinition>();
  const errors: Array<{ file: string; error: string }> = [];

  // Load user agents first
  if (opts.userConfigDir) {
    const userAgentsDir = path.join(opts.userConfigDir, "agents");
    if (fs.existsSync(userAgentsDir)) {
      const files = fs.readdirSync(userAgentsDir);
      for (const file of files) {
        if (file.endsWith(".md")) {
          const filePath = path.join(userAgentsDir, file);
          try {
            const def = parseSubagentFile(filePath, "user");
            agents.set(def.name, def);
          } catch (err) {
            errors.push({ file: filePath, error: err instanceof Error ? err.message : String(err) });
          }
        }
      }
    }
  }

  // Load project agents (overrides user by name)
  const projectAgentsDir = path.join(opts.projectRoot, ".infaix", "agents");
  if (fs.existsSync(projectAgentsDir)) {
    const files = fs.readdirSync(projectAgentsDir);
    for (const file of files) {
      if (file.endsWith(".md")) {
        const filePath = path.join(projectAgentsDir, file);
        try {
          resolveWithin(opts.projectRoot, filePath);
          const def = parseSubagentFile(filePath, "project");
          agents.set(def.name, def);
        } catch (err) {
          errors.push({ file: filePath, error: err instanceof Error ? err.message : String(err) });
        }
      }
    }
  }

  return { agents, errors };
}

/**
 * Resolve the actual tools a subagent can use.
 * - If def.tools is set, intersect with allTools
 * - Otherwise use READ_ONLY_TOOLS ∩ allTools
 * - Remove disallowedTools
 * - Always remove "task" (no recursion)
 */
export function resolveSubagentTools(def: SubagentDefinition, allTools: string[]): string[] {
  const allToolsSet = new Set(allTools);
  let available: string[];

  if (def.tools) {
    // Explicit tools: intersect with allTools
    available = def.tools.filter((t) => allToolsSet.has(t));
  } else {
    // Default: READ_ONLY_TOOLS ∩ allTools
    available = READ_ONLY_TOOLS.filter((t) => allToolsSet.has(t));
  }

  // Remove disallowed tools
  if (def.disallowedTools) {
    const disallowed = new Set(def.disallowedTools);
    available = available.filter((t) => !disallowed.has(t));
  }

  // Always remove "task" (no recursion)
  available = available.filter((t) => t !== "task");

  return available;
}

/**
 * Task tool specification for the task tool.
 */
export const taskToolSpec: ToolSpec = {
  type: "function",
  function: {
    name: "task",
    description: "Delegate a sub-task to a subagent.",
    parameters: {
      type: "object",
      properties: {
        subagent: { type: "string", description: "Name of the subagent" },
        prompt: { type: "string", description: "Task prompt to give to the subagent" },
        description: { type: "string", description: "Optional description of the task" },
      },
      required: ["subagent", "prompt"],
    },
  },
};

/**
 * Run a task with a subagent.
 * Returns a ToolResult with the subagent's summary.
 */
export async function runTask(
  args: { subagent: string; prompt: string; description?: string },
  deps: {
    agents: Map<string, SubagentDefinition>;
    allTools: string[];
    budgetUsd: number;
    maxSummaryChars?: number;
    spawnChild: (req: {
      def: SubagentDefinition;
      tools: string[];
      prompt: string;
      budgetUsd: number;
    }) => Promise<{ text: string; costUsd: number }>;
  },
): Promise<ToolResult> {
  const { subagent, prompt } = args;
  const { agents, allTools, budgetUsd, maxSummaryChars = 4000, spawnChild } = deps;

  // Check budget
  if (budgetUsd <= 0) {
    return {
      ok: false,
      output: "Budget exceeded or invalid",
    };
  }

  // Find subagent
  const def = agents.get(subagent);
  if (!def) {
    const available = Array.from(agents.keys()).sort();
    return {
      ok: false,
      output: `Unknown subagent: ${subagent}\nAvailable: ${available.join(", ") || "(none)"}`,
    };
  }

  // Resolve tools
  const tools = resolveSubagentTools(def, allTools);

  // Spawn child
  const result = await spawnChild({
    def,
    tools,
    prompt,
    budgetUsd,
  });

  // Check if budget was exceeded
  if (result.costUsd > budgetUsd) {
    return {
      ok: false,
      output: `Subagent exceeded budget: spent $${result.costUsd.toFixed(4)} of $${budgetUsd.toFixed(4)}`,
    };
  }

  // Truncate summary if needed
  let summary = result.text;
  if (summary.length > maxSummaryChars) {
    summary = `${summary.slice(0, maxSummaryChars)}\n...[truncated ${summary.length - maxSummaryChars} chars]`;
  }

  return {
    ok: true,
    output: `[subagent ${subagent} result]\n${summary}`,
  };
}
