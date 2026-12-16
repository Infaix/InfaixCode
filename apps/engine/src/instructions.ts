import fs from "node:fs";
import path from "node:path";
import { dataPath } from "#platform";

const MAX_FILE = 20_000;

function expandImports(content: string, baseDir: string, depth: number): string {
  if (depth <= 0) return content;
  return content.replace(/^@(.+)$/gm, (match, file: string) => {
    const target = path.resolve(baseDir, file.trim());
    try {
      if (fs.statSync(target).size > MAX_FILE) return match;
      return expandImports(fs.readFileSync(target, "utf8").slice(0, MAX_FILE), path.dirname(target), depth - 1);
    } catch {
      return match;
    }
  });
}

/** HF-01: user INFAIX.md, project INFAIX.md (AGENTS.md/CLAUDE.md fallback), local override. */
export function loadInstructions(projectRoot: string): string {
  const parts: string[] = [];
  const add = (label: string, file: string) => {
    try {
      const text = fs.readFileSync(file, "utf8");
      parts.push(`<!-- ${label} -->\n${expandImports(text.slice(0, MAX_FILE), path.dirname(file), 4)}`);
    } catch {
      // missing
    }
  };

  add("user INFAIX.md", dataPath("INFAIX.md"));

  const projectCandidates = ["INFAIX.md", "AGENTS.md", "CLAUDE.md"];
  for (const name of projectCandidates) {
    const file = path.join(projectRoot, name);
    if (fs.existsSync(file)) {
      add(`project ${name}`, file);
      break;
    }
  }
  add("project local INFAIX.local.md", path.join(projectRoot, ".infaix", "INFAIX.local.md"));
  return parts.join("\n\n").slice(0, 60_000);
}
