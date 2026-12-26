import fs from "node:fs";
import path from "node:path";
import { isSecretPath } from "#platform";
import { resolveWithin } from "#security";
import { packFolders } from "./packs.ts";
import { parseFrontmatter } from "./subagents.ts";

export interface CommandDefinition {
  name: string;
  description: string;
  argumentHint?: string;
  allowedTools?: string[];
  model?: string;
  template: string;
  /** "ecc" and "github" are somebody else's text: they start no programs, read no files and choose no model. */
  scope: "project" | "user" | "ecc" | "github";
  source: string;
}

export const BUILTIN_COMMANDS = [
  { name: "help", description: "Show help for commands" },
  { name: "clear", description: "Clear the conversation history" },
  { name: "compact", description: "Compact the context" },
  { name: "model", description: "Change the model" },
  { name: "profile", description: "Switch the active profile" },
  { name: "cost", description: "Show session cost breakdown" },
  { name: "context", description: "Show context usage" },
  { name: "rewind", description: "Rewind to a previous state" },
  { name: "resume", description: "Resume a previous session" },
  { name: "fork", description: "Fork the current session" },
  { name: "permissions", description: "Manage permissions" },
  { name: "mode", description: "Change the permission mode" },
  { name: "memory", description: "Edit the memory/instructions" },
  { name: "init", description: "Initialize the project" },
  { name: "agents", description: "List or create subagents" },
  { name: "mcp", description: "Manage MCP servers" },
  { name: "skills", description: "List or manage skills" },
  { name: "hooks", description: "List or manage hooks" },
  { name: "status", description: "Show session status" },
  { name: "config", description: "Edit configuration" },
  { name: "doctor", description: "Run diagnostics" },
  { name: "bug", description: "Report a bug" },
  { name: "exit", description: "Exit the session" },
  { name: "todos", description: "Show task list" },
  { name: "trust", description: "Trust untrusted content" },
];

/**
 * Load custom commands from user and project directories.
 * User commands at <userConfigDir>/commands/*.md
 * Project commands at <projectRoot>/.infaix/commands/*.md
 * Project commands override user commands by name.
 * Built-in names cannot be overridden (error returned on loadCommandsWithErrors).
 */
export function loadCommands(opts: {
  projectRoot: string;
  userConfigDir: string;
  includeProject: boolean;
}): Map<string, CommandDefinition> {
  const { commands } = loadCommandsWithErrors(opts);
  return commands;
}

/**
 * Load custom commands and return both commands and errors.
 */
export function loadCommandsWithErrors(opts: {
  projectRoot: string;
  userConfigDir: string;
  includeProject: boolean;
}): { commands: Map<string, CommandDefinition>; errors: string[] } {
  const commands = new Map<string, CommandDefinition>();
  const errors: string[] = [];
  const builtInNames = new Set(BUILTIN_COMMANDS.map((c) => c.name));

  // Load user commands first
  const userCommandsDir = path.join(opts.userConfigDir, "commands");
  if (fs.existsSync(userCommandsDir)) {
    loadCommandsFromDir(userCommandsDir, userCommandsDir, "user", commands, errors, builtInNames);
  }

  // Commands of extensions from GitHub, as "repository:command".
  for (const pack of packFolders()) {
    const dir = path.join(pack.dir, "commands");
    if (fs.existsSync(dir)) loadCommandsFromDir(dir, dir, "github", commands, errors, builtInNames);
  }

  // Load project commands (overrides user by name)
  if (opts.includeProject) {
    const projectCommandsDir = path.join(opts.projectRoot, ".infaix", "commands");
    if (fs.existsSync(projectCommandsDir)) {
      loadCommandsFromDir(projectCommandsDir, projectCommandsDir, "project", commands, errors, builtInNames);
    }
  }

  return { commands, errors };
}

function loadCommandsFromDir(
  dir: string,
  baseDir: string,
  scope: "user" | "project" | "github",
  commands: Map<string, CommandDefinition>,
  errors: string[],
  builtInNames: Set<string>,
): void {
  const files = fs.readdirSync(dir, { withFileTypes: true });

  for (const file of files) {
    const filePath = path.join(dir, file.name);

    if (file.isDirectory()) {
      // Recursively load from subdirectories
      loadCommandsFromDir(filePath, baseDir, scope, commands, errors, builtInNames);
      continue;
    }

    if (!file.isFile() || !file.name.endsWith(".md")) {
      continue;
    }

    const relPath = path.relative(path.dirname(baseDir), filePath);

    try {
      // For subfolder commands, prepend folder name: "folder:name"
      let name = file.name.slice(0, -3); // remove .md
      const relativeDir = path.relative(baseDir, path.dirname(filePath));
      if (relativeDir && relativeDir !== ".") {
        name = `${relativeDir}:${name}`;
      }

      // Check for built-in clash
      if (builtInNames.has(name)) {
        errors.push(`Command "${name}" in ${relPath} overrides built-in command (skipped)`);
        continue;
      }

      // ecc: names always mean the built-in pack, so a project cannot swap one for its own text.
      if (/^ecc\W/i.test(name)) {
        errors.push(`Command "${name}" in ${relPath} uses the reserved ecc: prefix (skipped)`);
        continue;
      }

      // A linked folder in a project could make any file on this computer a command. baseDir is <project>/.infaix/commands.
      if (scope === "project") resolveWithin(path.resolve(baseDir, "../.."), filePath);
      const content = fs.readFileSync(filePath, "utf8");
      const { data, body } = parseFrontmatter(content);

      // description is required; fallback to first non-empty body line truncated to 80 chars
      let description =
        typeof data.description === "string" ? data.description : (data.description as string[])?.join(" ");

      if (!description) {
        const bodyLines = body
          .split("\n")
          .map((l) => l.trim())
          .filter((l) => l && !l.startsWith("---"));
        if (bodyLines.length > 0) {
          description = bodyLines[0].slice(0, 80);
        } else {
          errors.push(`Command "${name}" in ${relPath} missing description`);
          continue;
        }
      }

      // Extract optional fields
      const argumentHint = typeof data["argument-hint"] === "string" ? data["argument-hint"] : undefined;

      let allowedTools: string[] | undefined;
      const allowedToolsData = data["allowed-tools"];
      if (allowedToolsData) {
        if (Array.isArray(allowedToolsData)) {
          allowedTools = allowedToolsData;
        } else if (typeof allowedToolsData === "string") {
          // Support comma-separated string
          allowedTools = allowedToolsData.split(",").map((t) => t.trim());
        }
      }

      const model = typeof data.model === "string" && scope !== "github" ? data.model : undefined;

      const def: CommandDefinition = {
        name,
        description,
        argumentHint,
        allowedTools,
        model,
        template: body.trim(),
        scope,
        source: filePath,
      };

      // Your own command keeps its name.
      if (scope === "github" && commands.has(name)) continue;
      commands.set(name, def);
    } catch (err) {
      errors.push(`Error loading command from ${relPath}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

/**
 * Expand $ARGUMENTS and $1..$9 in template.
 * $ARGUMENTS → whole args string
 * $1..$9 → whitespace-split positional (quotes "a b" group)
 * Missing positional → ""
 */
export function expandArguments(template: string, args: string): string {
  // Parse args by whitespace, handling quoted strings
  const positional: string[] = [];
  let current = "";
  let inQuotes = false;
  let quoteChar = "";

  for (let i = 0; i < args.length; i++) {
    const char = args[i];

    if (!inQuotes && (char === '"' || char === "'")) {
      inQuotes = true;
      quoteChar = char;
      continue;
    }

    if (inQuotes && char === quoteChar) {
      inQuotes = false;
      continue;
    }

    if (!inQuotes && /\s/.test(char)) {
      if (current) {
        positional.push(current);
        current = "";
      }
      continue;
    }

    current += char;
  }

  if (current) {
    positional.push(current);
  }

  // Replace $ARGUMENTS
  let result = template.replace(/\$ARGUMENTS/g, args);

  // Replace $1..$9 (but not $10 or higher)
  // Use negative lookahead to avoid matching $10, $11, etc.
  for (let i = 1; i <= 9; i++) {
    const placeholder = `$${i}`;
    const value = positional[i - 1] || "";
    // Match $i only when not followed by a digit
    result = result.replace(new RegExp(`\\${placeholder}(?!\\d)`, "g"), value);
  }

  return result;
}

/**
 * Expand @path file references in text.
 * Replaces `@path` tokens with file content in <file path="rel">...</file> blocks.
 * Paths must realpath inside root, else token left + " (not found or outside project)".
 * Not inside code fences.
 */
export function expandFileRefs(text: string, root: string, maxBytes = 100_000): string {
  let inCodeBlock = false;
  const lines = text.split("\n");

  const processed = lines
    .map((line) => {
      // Track code blocks (backtick fences)
      if (line.trim().startsWith("```")) {
        inCodeBlock = !inCodeBlock;
        return line;
      }
      if (inCodeBlock) return line;

      // Replace @path refs, skipping email-like tokens (word@word)
      return line.replace(/(?:^|[^\w])@([\w./:_\-\\]+)(?=$|[^\w])/g, (match, file: string) => {
        const prefix = match[0] !== "@" ? match[0] : "";
        const fileStr = file.trim();

        let normalizedTarget: string;
        try {
          normalizedTarget = fs.realpathSync(path.resolve(root, fileStr));
        } catch {
          return match; // missing file: leave as is
        }

        // Check if target is within root
        const normalizedRoot = fs.realpathSync(root);
        const isAllowed =
          normalizedTarget === normalizedRoot || normalizedTarget.startsWith(normalizedRoot + path.sep);

        if (!isAllowed || isSecretPath(normalizedTarget)) {
          return prefix + "@" + fileStr + " (not found or outside project)";
        }

        try {
          if (!fs.existsSync(normalizedTarget)) {
            return match;
          }

          const stat = fs.statSync(normalizedTarget);
          if (stat.size > maxBytes) {
            return match;
          }

          const content = fs.readFileSync(normalizedTarget, "utf8").slice(0, maxBytes);
          const relPath = path.relative(root, normalizedTarget);
          return `\n<file path="${relPath}">\n${content}\n</file>\n`;
        } catch {
          return match;
        }
      });
    })
    .join("\n");

  return processed;
}

/**
 * Find lines of the form !`cmd` (exclamation + backtick-quoted command).
 * Return the cmd strings in order.
 */
export function findBangCommands(text: string): string[] {
  const commands: string[] = [];
  const regex = /!`([^`]*)`/g;
  let match;

  while ((match = regex.exec(text)) !== null) {
    commands.push(match[1]);
  }

  return commands;
}

/**
 * Replace each !`cmd` occurrence in order with its output.
 * Outputs are wrapped in fenced blocks.
 */
export function replaceBangOutputs(text: string, outputs: string[]): string {
  let outputIdx = 0;
  return text.replace(/!`([^`]*)`/g, () => {
    if (outputIdx >= outputs.length) {
      return "!`...` (no output)";
    }
    const output = outputs[outputIdx++];
    return `\n\`\`\`\n${output}\n\`\`\`\n`;
  });
}

/**
 * Expand a command definition: arguments → bang commands → file refs.
 * Stops on first error from runBang.
 */
export async function expandCommand(
  def: CommandDefinition,
  args: string,
  deps: { root: string; runBang: (cmd: string) => Promise<{ ok: boolean; output: string }> },
): Promise<{ ok: true; text: string } | { ok: false; error: string }> {
  // Shell lines come only from the command file itself, never from argument text: find them in the raw
  // template, refuse placeholders inside them, and substitute arguments after they have run.
  let text = def.template;
  // Built-in ECC text never runs a shell line: prose such as "`assert_eq!` over" would read as one.
  const bangCmds = def.scope === "ecc" || def.scope === "github" ? [] : findBangCommands(text);
  const withPlaceholder = bangCmds.find((cmd) => /\$(ARGUMENTS|[1-9])/.test(cmd));
  if (withPlaceholder) {
    return { ok: false, error: `shell line \`${withPlaceholder}\` may not use $ARGUMENTS or $1..$9` };
  }
  const bangOutputs: string[] = [];

  for (const cmd of bangCmds) {
    const result = await deps.runBang(cmd);
    if (!result.ok) {
      return { ok: false, error: result.output };
    }
    bangOutputs.push(result.output);
  }

  // Replace bang commands with their outputs
  if (bangOutputs.length > 0) {
    text = replaceBangOutputs(text, bangOutputs);
  }

  // Arguments are plain text now: any !`...` they contain is never executed.
  text = expandArguments(text, args);
  if (def.scope !== "github") text = expandFileRefs(text, deps.root);

  return { ok: true, text };
}
