// Skills: SKILL.md folders the user can pin to a turn. Built-in ones ship in apps/engine/skills
// (vendored from Infaix/Skills, see skills/SOURCE.md) and apps/engine/ecc (vendored from ECC); users add their own under ~/.infaix/skills,
// and trusted projects under .infaix/skills. Only the markdown is read. Scripts are never run.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { infaixHome } from "#platform";
import { ECC_DIR, eccAgents, eccCommands } from "./ecc.ts";

export const BUILTIN_SKILLS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "skills");
const MAX_BODY = 24_000;
export const MAX_PINNED = 4;

export interface SkillInfo {
  id: string;
  name: string;
  description: string;
  source: "official" | "third-party" | "ecc" | "user" | "project";
  dir: string;
}

/** Reads `name` and `description` from YAML frontmatter, including folded (`>`, `>-`, `|`) blocks. */
export function parseFrontmatter(text: string): { fields: Record<string, string>; body: string } {
  const fields: Record<string, string> = {};
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  if (!m) return { fields, body: text };
  const lines = m[1].split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const kv = /^([A-Za-z][\w-]*):\s*(.*)$/.exec(lines[i]);
    if (!kv) continue;
    let value = kv[2].trim();
    if (/^[>|][+-]?$/.test(value)) {
      const parts: string[] = [];
      while (i + 1 < lines.length && (/^\s+\S/.test(lines[i + 1]) || lines[i + 1].trim() === "")) parts.push(lines[++i].trim());
      value = parts.join(" ").trim();
    }
    fields[kv[1]] = value.replace(/^(["'])(.*)\1$/, "$2");
  }
  return { fields, body: text.slice(m[0].length) };
}

function scan(root: string, source: SkillInfo["source"], out: Map<string, SkillInfo>) {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const dir = path.join(root, e.name);
    let text: string;
    try {
      // A linked SKILL.md could pull any file on disk into the prompt, so links are skipped.
      if (fs.lstatSync(path.join(dir, "SKILL.md")).isSymbolicLink() || fs.lstatSync(dir).isSymbolicLink()) continue;
      text = fs.readFileSync(path.join(dir, "SKILL.md"), "utf8");
    } catch {
      continue;
    }
    const { fields } = parseFrontmatter(text);
    const name = fields.name || e.name;
    if (!/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(name)) continue;
    const id = source === "official" || source === "third-party" ? name : `${source}:${name}`;
    // Later sources do not shadow built-ins of the same name; they get their own prefixed id.
    if (!out.has(id)) out.set(id, { id, name, description: (fields.description || "").slice(0, 400), source, dir });
  }
}

/** Built-in skills ship with the app and never change while it runs, so each folder is read once. */
const builtinCache = new Map<string, Map<string, SkillInfo>>();

function builtinSkills(dir: string): Map<string, SkillInfo> {
  let found = builtinCache.get(dir);
  if (!found) {
    found = new Map();
    scan(path.join(dir, "official"), "official", found);
    scan(path.join(dir, "third-party"), "third-party", found);
    if (dir === BUILTIN_SKILLS_DIR) scan(path.join(ECC_DIR, "skills"), "ecc", found);
    builtinCache.set(dir, found);
  }
  return found;
}

let warmed: Promise<void> | undefined;

/**
 * Reads the several hundred built-in files without holding up other requests, then fills the lists from what the
 * system now has in memory. Whoever needs the lists waits for this first; on a slow disk it can take a while.
 */
export function builtinsReady(): Promise<void> {
  warmed ??= (async () => {
    const files: string[] = [];
    const roots = [path.join(BUILTIN_SKILLS_DIR, "official"), path.join(BUILTIN_SKILLS_DIR, "third-party"), path.join(ECC_DIR, "skills")];
    for (const root of roots) {
      const entries = await fs.promises.readdir(root, { withFileTypes: true }).catch(() => []);
      files.push(...entries.filter((entry) => entry.isDirectory()).map((entry) => path.join(root, entry.name, "SKILL.md")));
    }
    for (const kind of ["agents", "commands"]) {
      const names = await fs.promises.readdir(path.join(ECC_DIR, kind)).catch(() => []);
      files.push(...names.map((name) => path.join(ECC_DIR, kind, name)));
    }
    let next = 0;
    const reader = async () => {
      while (next < files.length) await fs.promises.readFile(files[next++]).catch(() => undefined);
    };
    await Promise.all(Array.from({ length: 8 }, reader));
    for (const fill of [() => builtinSkills(BUILTIN_SKILLS_DIR), eccAgents, eccCommands]) {
      try {
        fill();
      } catch {
        // Whoever needs this list reads it again and reports what is wrong.
      }
      await new Promise((resolve) => setImmediate(resolve));
    }
  })();
  return warmed;
}

export function listSkills(opts: { projectRoot?: string; trusted?: boolean; builtinDir?: string } = {}): SkillInfo[] {
  const out = new Map(builtinSkills(opts.builtinDir ?? BUILTIN_SKILLS_DIR));
  scan(path.join(infaixHome(), "skills"), "user", out);
  if (opts.projectRoot && opts.trusted) scan(path.join(opts.projectRoot, ".infaix", "skills"), "project", out);
  return [...out.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export function skillBody(skill: SkillInfo): string {
  const text = fs.readFileSync(path.join(skill.dir, "SKILL.md"), "utf8");
  const { body } = parseFrontmatter(text);
  return body.length > MAX_BODY ? `${body.slice(0, MAX_BODY)}\n\n[skill truncated at ${MAX_BODY} characters]` : body;
}

/** Instruction block for the skills pinned to one turn. Unknown ids are an error, not silently dropped. */
export function pinnedSkillText(ids: unknown, skills: SkillInfo[]): { text: string; unknown: string[] } {
  if (!Array.isArray(ids)) return { text: "", unknown: [] };
  const wanted = [...new Set(ids.filter((x): x is string => typeof x === "string"))].slice(0, MAX_PINNED);
  const byId = new Map(skills.map((s) => [s.id, s]));
  const unknown = wanted.filter((id) => !byId.has(id));
  const blocks = wanted
    .filter((id) => byId.has(id))
    .map((id) => {
      const s = byId.get(id)!;
      return `## Skill: ${s.name}\n${s.description ? `${s.description}\n\n` : ""}${skillBody(s).trim()}`;
    });
  const text = blocks.length ? `The user pinned these skills for this turn. Follow them where they apply.\n\n${blocks.join("\n\n")}` : "";
  return { text, unknown };
}
