import fs from "node:fs";
import path from "node:path";
import { infaixHome, isSecretPath } from "#platform";
import { resolveWithin } from "#security";

const MAX_FILE = 20_000;
const MAX_INSTRUCTION_TEXT = 60_000;

export interface InstructionSource {
  path: string;
  scope: "user" | "project" | "local" | "subdir" | "fallback";
}

/**
 * Expand @path imports recursively, with cycle guard and depth limit.
 * Only allows paths within allowedRoots; leaves blocked imports and appends " (import blocked)".
 * Skips @ tokens inside fenced code blocks and email-like tokens (word@word).
 */
export function expandImports(
  text: string,
  baseDir: string,
  allowedRoots: string[],
  depth: number = 4,
  seen: Set<string> = new Set(),
): string {
  if (depth <= 0) return text;

  // Compare real paths so a symlink inside the repo cannot import files from outside it.
  const normalizedRoots = allowedRoots.map((r) => {
    try {
      return fs.realpathSync(r);
    } catch {
      return path.resolve(r);
    }
  });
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

      // Replace @path imports, skipping email-like tokens (word@word)
      // Match @ followed by path characters (including Windows paths with colons/backslashes)
      return line.replace(/(?:^|[^\w])@([\w./:_\-\\]+)(?=$|[^\w])/g, (match, file: string) => {
        const prefix = match[0] !== "@" ? match[0] : "";
        const fileStr = file.trim();
        let normalizedTarget: string;
        try {
          normalizedTarget = fs.realpathSync(path.resolve(baseDir, fileStr));
        } catch {
          return match; // missing file: leave the token as text
        }

        // Check if target is within allowed roots
        const isAllowed = normalizedRoots.some((root) =>
          normalizedTarget === root || normalizedTarget.startsWith(root + path.sep),
        );

        if (!isAllowed || isSecretPath(normalizedTarget)) {
          return prefix + "@" + fileStr + " (import blocked)";
        }

        // Cycle guard
        if (seen.has(normalizedTarget)) {
          return prefix + "@" + fileStr + " (cyclic import)";
        }

        try {
          if (!fs.existsSync(normalizedTarget)) {
            return match;
          }
          const stat = fs.statSync(normalizedTarget);
          if (stat.size > MAX_FILE) return match;

          const content = fs.readFileSync(normalizedTarget, "utf8").slice(0, MAX_FILE);
          const newSeen = new Set(seen);
          newSeen.add(normalizedTarget);

          const expanded = expandImports(content, path.dirname(normalizedTarget), allowedRoots, depth - 1, newSeen);
          return prefix + expanded;
        } catch {
          return match;
        }
      });
    })
    .join("\n");

  return processed;
}

/**
 * Load subdir instructions: for each directory between projectRoot (exclusive)
 * and touchedPath's dir (inclusive), include INFAIX.md if present and not already loaded.
 */
export function loadSubdirInstructions(
  projectRoot: string,
  touchedPath: string,
  alreadyLoaded: Set<string>,
): { text: string; sources: InstructionSource[] } {
  const sources: InstructionSource[] = [];
  const parts: string[] = [];
  const normalizedRoot = path.resolve(projectRoot);
  const touchedDir = path.dirname(path.resolve(touchedPath));

  if (!touchedDir.startsWith(normalizedRoot)) {
    return { text: "", sources: [] };
  }

  const dirs: string[] = [];
  let current = touchedDir;
  while (current.startsWith(normalizedRoot) && current !== normalizedRoot) {
    dirs.push(current);
    current = path.dirname(current);
  }

  // Process from root-nearest to leaf (reverse order)
  for (const dir of dirs.reverse()) {
    const infraixPath = path.join(dir, "INFAIX.md");
    if (!alreadyLoaded.has(infraixPath) && fs.existsSync(infraixPath)) {
      try {
        const text = fs.readFileSync(resolveWithin(projectRoot, infraixPath), "utf8");
        const relPath = path.relative(normalizedRoot, infraixPath);
        const expanded = expandImports(text.slice(0, MAX_FILE), path.dirname(infraixPath), [normalizedRoot], 4);
        parts.push(`# Instructions from ${relPath}\n${expanded}`);
        sources.push({ path: infraixPath, scope: "subdir" });
        alreadyLoaded.add(infraixPath);
      } catch {
        // skip on read error
      }
    }
  }

  return { text: parts.join("\n\n"), sources };
}

/**
 * Load the full instruction set in order: user INFAIX.md, project INFAIX.md
 * (or AGENTS.md/CLAUDE.md fallback), project .infaix/INFAIX.local.md.
 */
export function loadInstructionSet(opts: {
  projectRoot: string;
  userConfigDir?: string;
}): { text: string; sources: InstructionSource[] } {
  const sources: InstructionSource[] = [];
  const parts: string[] = [];
  const userConfigDir = opts.userConfigDir || infaixHome();
  const userDir = path.resolve(userConfigDir);
  const projectDir = path.resolve(opts.projectRoot);

  // Your own file may bring in both. One that came with a project gets nothing from your own folder.
  const tryAdd = (filePath: string, scope: InstructionSource["scope"]) => {
    if (!fs.existsSync(filePath)) return false;
    try {
      // It could be a link to a key, or in a project to any file on this computer. The text goes to the model provider.
      if (scope === "user" && isSecretPath(filePath)) return false;
      const text = fs.readFileSync(scope === "user" ? filePath : resolveWithin(projectDir, filePath), "utf8");
      const relPath = path.relative(opts.projectRoot, filePath);
      const expanded = expandImports(text.slice(0, MAX_FILE), path.dirname(filePath), scope === "user" ? [projectDir, userDir] : [projectDir], 4);
      parts.push(`# Instructions from ${relPath}\n${expanded}`);
      sources.push({ path: filePath, scope });
      return true;
    } catch {
      return false;
    }
  };

  // 1. User INFAIX.md
  tryAdd(path.join(userConfigDir, "INFAIX.md"), "user");

  // 2. Project INFAIX.md, AGENTS.md (fallback), or CLAUDE.md (fallback)
  const projectInfaix = path.join(opts.projectRoot, "INFAIX.md");
  const projectAgents = path.join(opts.projectRoot, "AGENTS.md");
  const projectClaude = path.join(opts.projectRoot, "CLAUDE.md");

  if (fs.existsSync(projectInfaix)) {
    tryAdd(projectInfaix, "project");
  } else if (fs.existsSync(projectAgents)) {
    tryAdd(projectAgents, "fallback");
  } else if (fs.existsSync(projectClaude)) {
    tryAdd(projectClaude, "fallback");
  }

  // 3. Local INFAIX.local.md
  tryAdd(path.join(opts.projectRoot, ".infaix", "INFAIX.local.md"), "local");

  const text = parts.join("\n\n").slice(0, MAX_INSTRUCTION_TEXT);
  return { text, sources };
}

/** HF-01: user INFAIX.md, project INFAIX.md (AGENTS.md/CLAUDE.md fallback), local override. */
export function loadInstructions(projectRoot: string): string {
  const result = loadInstructionSet({ projectRoot });
  return result.text;
}
