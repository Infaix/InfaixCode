// ECC (https://github.com/affaan-m/ECC, MIT) built in: its skills, subagents and commands, vendored as text in
// apps/engine/ecc (see SOURCE.md there). Everything carries an `ecc:` prefix, so it never shadows your own files.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { CommandDefinition } from "./commands.ts";
import { parseFrontmatter } from "./subagents.ts";
import type { SubagentDefinition } from "./subagents.ts";

export const ECC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "ecc");

/** ECC names tools the way Claude Code does. Tools InfaixCode lacks are dropped. */
const TOOL_NAMES: Record<string, string[]> = {
  Read: ["read", "ls"], Grep: ["grep"], Glob: ["glob"], Write: ["write"], Edit: ["edit"], MultiEdit: ["multi_edit"],
  Bash: ["bash"], WebFetch: ["web_fetch"], TodoWrite: ["todo_write"],
};

function toolList(value: string | string[] | undefined): string[] | undefined {
  if (!value) return undefined;
  const names = (Array.isArray(value) ? value : [value]).map((name) => name.replace(/["'[\]]/g, "").trim());
  return [...new Set(names.flatMap((name) => TOOL_NAMES[name] ?? []))];
}

const words = (value: string | string[] | undefined) => (Array.isArray(value) ? value.join(", ") : (value ?? "")).replace(/^["']|["']$/g, "");

function readAll<T>(kind: "agents" | "commands", make: (name: string, file: string, data: Record<string, string | string[]>, body: string) => T): T[] {
  let files: string[];
  try {
    files = fs.readdirSync(path.join(ECC_DIR, kind)).filter((file) => file.endsWith(".md")).sort();
  } catch {
    return [];
  }
  return files.map((name) => {
    const file = path.join(ECC_DIR, kind, name);
    const { data, body } = parseFrontmatter(fs.readFileSync(file, "utf8"));
    return make(name.slice(0, -3), file, data, body.trim());
  });
}

// The files ship with the app and never change while it runs, so they are read once.
let agents: Map<string, SubagentDefinition> | undefined;
let commands: Map<string, CommandDefinition> | undefined;

export function eccAgents(): Map<string, SubagentDefinition> {
  agents ??= new Map(
    readAll("agents", (name, source, data, systemPrompt): [string, SubagentDefinition] => [
      `ecc:${name}`,
      // ECC's model names (sonnet, opus) mean nothing to the gate: the subagent uses its parent's model.
      { name: `ecc:${name}`, description: words(data.description).slice(0, 400), tools: toolList(data.tools), systemPrompt, source, scope: "ecc" },
    ]),
  );
  return agents;
}

export function eccCommands(): Map<string, CommandDefinition> {
  commands ??= new Map(
    readAll("commands", (name, source, data, template): [string, CommandDefinition] => [
      `ecc:${name}`,
      {
        name: `ecc:${name}`,
        description: (words(data.description) || template.split("\n")[0].replace(/^#+\s*/, "")).slice(0, 200),
        argumentHint: words(data["argument-hint"]) || undefined,
        template,
        // A list where nothing maps stays an empty list, which means no tools, not all of them.
        allowedTools: toolList(data["allowed-tools"]),
        scope: "ecc",
        source,
      },
    ]),
  );
  return commands;
}

const CORE = ["planner", "architect", "code-reviewer", "security-reviewer", "tdd-guide", "build-error-resolver", "refactor-cleaner"];

/** Files that show which language a project uses, and the ECC specialists for it. */
const SPECIALISTS: Array<[RegExp, string[]]> = [
  [/^tsconfig.*\.json$/, ["typescript-reviewer"]],
  [/^Cargo\.toml$/, ["rust-reviewer", "rust-build-resolver"]],
  [/^(pyproject\.toml|requirements.*\.txt|setup\.py)$/, ["python-reviewer"]],
  [/^go\.mod$/, ["go-reviewer", "go-build-resolver"]],
  [/^(pom\.xml|build\.gradle)$/, ["java-reviewer", "java-build-resolver"]],
  [/^build\.gradle\.kts$/, ["kotlin-reviewer", "kotlin-build-resolver"]],
  [/\.(csproj|sln)$/, ["csharp-reviewer"]],
  [/^CMakeLists\.txt$/, ["cpp-reviewer", "cpp-build-resolver"]],
  [/^Package\.swift$/, ["swift-reviewer", "swift-build-resolver"]],
  [/^pubspec\.yaml$/, ["flutter-reviewer", "dart-build-resolver"]],
  [/^composer\.json$/, ["php-reviewer"]],
  [/^Gemfile$/, ["ruby-reviewer"]],
];

/**
 * The few agents worth offering in this project. Every description is sent with every model request, so all of them
 * would cost several thousand tokens a step. The rest stay callable by name.
 */
export function eccAgentsFor(projectRoot: string): SubagentDefinition[] {
  const names = new Set(CORE);
  try {
    const files = fs.readdirSync(projectRoot);
    for (const [pattern, specialists] of SPECIALISTS) if (files.some((file) => pattern.test(file))) specialists.forEach((name) => names.add(name));
  } catch {
    // an unreadable folder still gets the core set
  }
  const all = eccAgents();
  return [...names]
    .map((name) => all.get(`ecc:${name}`))
    .filter((agent) => agent !== undefined)
    .map((agent) => ({ ...agent, description: agent.description.split(/\.\s/)[0].slice(0, 120) }));
}
