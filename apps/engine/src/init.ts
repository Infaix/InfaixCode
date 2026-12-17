import fs from "node:fs";
import path from "node:path";

export interface RepoFacts {
  name: string;
  languages: Array<{ name: string; files: number }>;
  packageManager?: "npm" | "pnpm" | "yarn" | "bun" | "cargo" | "go" | "pip" | "poetry" | "uv" | "dotnet" | "gradle" | "maven";
  scripts: Record<string, string>;
  topDirs: string[];
  testCommand?: string;
  buildCommand?: string;
  lintCommand?: string;
  existingInstructions: string[];
  hasGit: boolean;
}

const SKIP_DIRS = new Set([".git", "node_modules", "dist", "build", "target", ".venv", "venv", "__pycache__", ".infaix"]);
const MAX_FILES = 5000;
const MAX_DEPTH = 4;

// Language extension mappings
const LANG_MAP: Record<string, string> = {
  ts: "TypeScript",
  tsx: "TypeScript",
  js: "JavaScript",
  mjs: "JavaScript",
  cjs: "JavaScript",
  py: "Python",
  rs: "Rust",
  go: "Go",
  cs: "C#",
  java: "Java",
  kt: "Kotlin",
  rb: "Ruby",
  php: "PHP",
  swift: "Swift",
  lua: "Lua",
  luau: "Lua",
  gd: "GDScript",
  c: "C",
  h: "C",
  cpp: "C++",
  hpp: "C++",
};

export function analyzeRepo(root: string): RepoFacts {
  const facts: RepoFacts = {
    name: path.basename(root),
    languages: [],
    scripts: {},
    topDirs: [],
    existingInstructions: [],
    hasGit: false,
  };

  const langCount: Record<string, number> = {};
  let fileCount = 0;

  // Walk directory
  const walk = (dir: string, depth: number) => {
    if (depth > MAX_DEPTH || fileCount >= MAX_FILES) return;

    try {
      const entries = fs.readdirSync(dir, { withFileTypes: true });

      for (const entry of entries) {
        if (fileCount >= MAX_FILES) break;

        const fullPath = path.join(dir, entry.name);

        if (entry.isDirectory()) {
          if (!SKIP_DIRS.has(entry.name) && !entry.name.startsWith(".")) {
            walk(fullPath, depth + 1);
          }
        } else if (entry.isFile()) {
          fileCount++;
          const ext = path.extname(entry.name).slice(1).toLowerCase();
          const lang = LANG_MAP[ext];
          if (lang && lang !== "Markdown") {
            langCount[lang] = (langCount[lang] || 0) + 1;
          }
        }
      }
    } catch {
      // skip on error
    }
  };

  walk(root, 0);

  // Top 5 languages
  facts.languages = Object.entries(langCount)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([name, files]) => ({ name, files }));

  // Detect package manager
  const packageManagers = [
    { file: "package-lock.json", pm: "npm" as const },
    { file: "pnpm-lock.yaml", pm: "pnpm" as const },
    { file: "yarn.lock", pm: "yarn" as const },
    { file: "bun.lockb", pm: "bun" as const },
    { file: "Cargo.toml", pm: "cargo" as const },
    { file: "go.mod", pm: "go" as const },
    { file: "poetry.lock", pm: "poetry" as const },
    { file: "uv.lock", pm: "uv" as const },
    { file: "pom.xml", pm: "maven" as const },
  ];

  for (const { file, pm } of packageManagers) {
    if (fs.existsSync(path.join(root, file))) {
      facts.packageManager = pm;
      break;
    }
  }

  // Check for pip/poetry without specific files
  if (!facts.packageManager) {
    if (fs.existsSync(path.join(root, "requirements.txt"))) {
      facts.packageManager = "pip";
    } else if (fs.existsSync(path.join(root, "pyproject.toml"))) {
      // Could be poetry, uv, or plain setuptools - default to pip
      facts.packageManager = "pip";
    }
  }

  // Check for dotnet
  if (!facts.packageManager) {
    try {
      const files = fs.readdirSync(root);
      if (files.some((f) => f.endsWith(".csproj") || f.endsWith(".sln"))) {
        facts.packageManager = "dotnet";
      }
    } catch {
      // ignore
    }
  }

  // Check for gradle
  if (!facts.packageManager && fs.existsSync(path.join(root, "build.gradle"))) {
    facts.packageManager = "gradle";
  }

  // Load scripts from package.json
  const pkgPath = path.join(root, "package.json");
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
      if (pkg.scripts && typeof pkg.scripts === "object") {
        facts.scripts = pkg.scripts;
      }
      if (typeof pkg.name === "string" && pkg.name) {
        facts.name = pkg.name;
      }
    } catch {
      // ignore bad JSON
    }
  }

  // Extract test/build/lint commands
  // Commands as the user types them (e.g. "npm run build"), not the raw script body.
  const runner = facts.packageManager === "pnpm" ? "pnpm" : facts.packageManager === "yarn" ? "yarn" : facts.packageManager === "bun" ? "bun run" : "npm run";
  const run = (name: string) => (name === "test" && runner === "npm run" ? "npm test" : `${runner} ${name}`);
  if (facts.scripts.test) facts.testCommand = run("test");
  if (facts.scripts.build) facts.buildCommand = run("build");
  if (facts.scripts.lint) facts.lintCommand = run("lint");

  // Language-specific defaults
  if (!facts.testCommand) {
    if (facts.packageManager === "cargo") {
      facts.testCommand = "cargo test";
    } else if (facts.packageManager === "go") {
      facts.testCommand = "go test ./...";
    } else if (facts.packageManager === "pip" || facts.packageManager === "poetry") {
      facts.testCommand = "pytest";
    } else if (facts.packageManager === "dotnet") {
      facts.testCommand = "dotnet test";
    } else if (facts.packageManager === "gradle") {
      facts.testCommand = "gradle test";
    } else if (facts.packageManager === "maven") {
      facts.testCommand = "mvn test";
    }
  }

  // Top directories
  try {
    const topEntries = fs.readdirSync(root, { withFileTypes: true });
    facts.topDirs = topEntries
      .filter((e) => e.isDirectory() && !e.name.startsWith(".") && !SKIP_DIRS.has(e.name))
      .map((e) => e.name)
      .sort();
  } catch {
    // ignore
  }

  // Check for existing instruction files
  const instructionFiles = ["AGENTS.md", "CLAUDE.md", ".cursorrules", ".github/copilot-instructions.md"];
  for (const file of instructionFiles) {
    if (fs.existsSync(path.join(root, file))) {
      facts.existingInstructions.push(file);
    }
  }

  // Check for .git
  facts.hasGit = fs.existsSync(path.join(root, ".git"));

  return facts;
}

export function draftInstructions(facts: RepoFacts): string {
  const lines: string[] = [];

  lines.push(`# ${facts.name}`);
  lines.push("");

  lines.push("## Overview");
  if (facts.languages.length > 0) {
    const langs = facts.languages.map((l) => `${l.name} (${l.files})`).join(", ");
    lines.push(`Languages: ${langs}`);
  } else {
    lines.push("No code files detected.");
  }
  lines.push("");

  if (facts.testCommand || facts.buildCommand || facts.lintCommand) {
    lines.push("## Commands");
    const commands: string[] = [];
    if (facts.buildCommand) commands.push(`# Build\n${facts.buildCommand}`);
    if (facts.testCommand) commands.push(`# Test\n${facts.testCommand}`);
    if (facts.lintCommand) commands.push(`# Lint\n${facts.lintCommand}`);
    lines.push("```bash");
    lines.push(commands.join("\n\n"));
    lines.push("```");
    lines.push("");
  }

  lines.push("## Layout");
  if (facts.topDirs.length > 0) {
    for (const dir of facts.topDirs) {
      lines.push(`- ${dir}`);
    }
  } else {
    lines.push("- (empty or no top-level directories)");
  }
  lines.push("");

  lines.push("## Conventions");
  lines.push("- Code style: (fill in)");
  lines.push("- Testing: (fill in)");
  lines.push("- Deployment: (fill in)");
  lines.push("");

  if (facts.existingInstructions.length > 0) {
    const imports = facts.existingInstructions.map((f) => `@${f}`).join(", ");
    lines.push(`See also: ${imports}`);
  }

  // Trim to under 60 lines (approximately)
  while (lines.length > 60) {
    lines.pop();
  }

  return lines.join("\n");
}

export function initProject(root: string): { path: string; content: string; written: boolean } {
  const infraixPath = path.join(root, "INFAIX.md");
  const content = draftInstructions(analyzeRepo(root));

  if (fs.existsSync(infraixPath)) {
    return { path: infraixPath, content, written: false };
  }

  try {
    fs.writeFileSync(infraixPath, content, "utf8");
    return { path: infraixPath, content, written: true };
  } catch {
    return { path: infraixPath, content, written: false };
  }
}
