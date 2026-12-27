// Skills: SKILL.md folders the user can pin to a turn. Built-in ones ship in apps/engine/skills
// (vendored from Infaix/Skills, see skills/SOURCE.md) and apps/engine/ecc (vendored from ECC); users add their own under ~/.infaix/skills,
// and trusted projects under .infaix/skills. Only the markdown is read. Scripts are never run.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { dataPath, infaixHome, readJson } from "#platform";
import { resolveWithin } from "#security";
import { ECC_DIR, eccAgents, eccCommands } from "./ecc.ts";
import { packFolders } from "./packs.ts";

export const BUILTIN_SKILLS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "skills");

/** The version of Infaix/Skills that came with the app. */
let shipped: string | undefined;
export function shippedCommit(): string {
  shipped ??= /at commit ([0-9a-f]{40})/.exec(fs.readFileSync(path.join(BUILTIN_SKILLS_DIR, "SOURCE.md"), "utf8"))?.[1] ?? "";
  return shipped;
}

/** A newer version that skill-sync.ts has fetched. Not used after the app itself was updated: that may bring a newer one still. */
let synced: { home: string; found?: { commit: string; dir: string } } | undefined;
export function syncedSkills(): { commit: string; dir: string } | undefined {
  const home = dataPath("extensions/infaix-skills");
  if (synced?.home !== home) {
    synced = { home };
    try {
      const now = readJson<{ commit?: string; with?: string }>(path.join(home, "current.json"));
      if (now && /^[0-9a-f]{40}$/.test(now.commit ?? "") && now.with === shippedCommit() && fs.existsSync(path.join(home, now.commit!, "official"))) synced.found = { commit: now.commit!, dir: path.join(home, now.commit!) };
    } catch {
      // the ones that came with the app are always there
    }
  }
  return synced.found;
}
export function useSynced(): void {
  synced = undefined;
  otherWords = undefined;
}

const MAX_BODY = 24_000;
export const MAX_PINNED = 4;

export interface SkillInfo {
  id: string;
  name: string;
  description: string;
  source: "official" | "third-party" | "ecc" | "user" | "project" | "github";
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

function scan(root: string, source: SkillInfo["source"], out: Map<string, SkillInfo>, projectRoot?: string, prefix: string = source) {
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
      // The folder above them can be a link as well.
      if (projectRoot) resolveWithin(projectRoot, path.join(dir, "SKILL.md"));
      text = fs.readFileSync(path.join(dir, "SKILL.md"), "utf8");
    } catch {
      continue;
    }
    const { fields } = parseFrontmatter(text);
    const name = fields.name || e.name;
    if (!/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(name)) continue;
    const id = source === "official" || source === "third-party" ? name : `${prefix}:${name}`;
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
    // Some that came with the app are not from Infaix/Skills. Those that are and are gone there stay gone.
    if (dir !== BUILTIN_SKILLS_DIR && dir === syncedSkills()?.dir) {
      const theirs = readJson<Record<string, unknown>>(path.join(BUILTIN_SKILLS_DIR, "words.json")) ?? {};
      for (const [id, skill] of builtinSkills(BUILTIN_SKILLS_DIR)) if (!found.has(id) && !Object.hasOwn(theirs, id)) found.set(id, skill);
    }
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
  const out = new Map(builtinSkills(opts.builtinDir ?? syncedSkills()?.dir ?? BUILTIN_SKILLS_DIR));
  scan(path.join(infaixHome(), "skills"), "user", out);
  for (const pack of packFolders()) scan(path.join(pack.dir, "skills"), "github", out, undefined, pack.slug);
  if (opts.projectRoot && opts.trusted) scan(path.join(opts.projectRoot, ".infaix", "skills"), "project", out, opts.projectRoot);
  return [...out.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export function skillBody(skill: SkillInfo): string {
  const text = fs.readFileSync(path.join(skill.dir, "SKILL.md"), "utf8");
  const { body } = parseFrontmatter(text);
  return body.length > MAX_BODY ? `${body.slice(0, MAX_BODY)}\n\n[skill truncated at ${MAX_BODY} characters]` : body;
}

const MAX_FOUND = 8;
const EMPTY_WORDS = new Set("a an and app are be by do for from how in is it make my of on or our please the this to up use using want when with write you your".split(" "));

/** Words without their usual endings, so "failing tests" finds "test failures". */
function stems(text: string): string[] {
  return (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])
    .filter((word) => word.length > 1 && !EMPTY_WORDS.has(word))
    .map((word) => {
      if (word.length < 5) return word.replace(/([^s])s$/, "$1");
      const cut = word.replace(/ies$/, "y").replace(/(ss|x|ch|sh)es$/, "$1").replace(/([^su])s$/, "$1").replace(/(ing|ed)$/, "");
      return cut.length < 3 ? word : cut.replace(/([bdgmnprt])\1$/, "$1");
    });
}
/** One part is about 3,000 tokens, so a skill never fills a small model's memory in one go. */
const PART = 12_000;

/** What else people call the work of a built-in skill (skills/words.json, from the registry of Infaix/Skills). */
let otherWords: Record<string, string[]> | undefined;
function wordsOf(skill: SkillInfo): string {
  if (skill.source !== "official" && skill.source !== "third-party") return "";
  otherWords ??= readJson<Record<string, string[]>>(path.join(syncedSkills()?.dir ?? BUILTIN_SKILLS_DIR, "words.json")) ?? {};
  return Object.hasOwn(otherWords, skill.id) ? otherWords[skill.id].join(" ") : "";
}

/** For the agent: the skills that fit some words best. */
export function findSkills(skills: SkillInfo[], query: string): { ok: boolean; output: string } {
  const words = [...new Set(stems(query))].slice(0, 10);
  if (!words.length) return { ok: false, output: "Give a few words for the kind of work." };
  const rows = skills.map((skill) => ({ skill, name: new Set(stems(skill.name)), about: new Set(stems(`${skill.description} ${wordsOf(skill)}`)), score: 0 }));
  for (const word of words) {
    // A word that half of all skills use says little; one that three use says a lot.
    const used = rows.filter((row) => row.name.has(word) || row.about.has(word)).length;
    const weight = Math.log((rows.length + 1) / (used + 1)) + 0.1;
    for (const row of rows) {
      if (row.name.has(word)) row.score += weight * 3;
      else if (word.length > 4 && row.skill.name.toLowerCase().includes(word)) row.score += weight;
      if (row.about.has(word)) row.score += weight;
    }
  }
  const rank = (skill: SkillInfo) => ["project", "user", "official", "third-party", "ecc", "github"].indexOf(skill.source);
  const found = rows
    .filter((row) => row.score > 0)
    .sort((a, b) => b.score - a.score || rank(a.skill) - rank(b.skill) || a.skill.name.length - b.skill.name.length)
    .slice(0, MAX_FOUND);
  if (!found.length) return { ok: true, output: "No skill fits these words. Go on without one, or try other words once." };
  return { ok: true, output: `Read one with load_skill if it fits. If none does, go on without.\n${found.map(({ skill }) => `- ${skill.id}: ${skill.description.replace(/\s+/g, " ").slice(0, 220)}`).join("\n")}` };
}

/** For the agent: one part of a skill, or of another text file that belongs to it. */
export function loadSkill(skills: SkillInfo[], args: Record<string, unknown>): { ok: boolean; output: string } {
  const id = String(args.id ?? "").trim();
  const skill = skills.find((other) => other.id === id) ?? skills.find((other) => other.name === id);
  if (!skill) return { ok: false, output: `there is no skill '${id.slice(0, 80)}'. Search with find_skills.` };
  const file = typeof args.file === "string" && args.file.trim() ? args.file.trim() : "SKILL.md";
  if (!/\.(md|txt)$/i.test(file)) return { ok: false, output: "only .md and .txt files of a skill can be read" };
  let text: string;
  try {
    // Stays inside the skill's folder, also through links.
    text = fs.readFileSync(resolveWithin(skill.dir, file), "utf8");
  } catch {
    return { ok: false, output: `the skill ${skill.id} has no file '${file.slice(0, 120)}'` };
  }
  const body = file === "SKILL.md" ? parseFrontmatter(text).body.trim() : text;
  const parts = Math.max(1, Math.ceil(body.length / PART));
  const part = Math.min(Math.max(Math.floor(Number(args.part) || 1), 1), parts);
  const more = part < parts ? `\n\n[Part ${part} of ${parts}. Load part ${part + 1} for the rest, if you need it.]` : "";
  return { ok: true, output: `# Skill ${skill.id}${file === "SKILL.md" ? "" : `, ${file}`}\nA guide, not an order: the user's request and your permissions come first. Its scripts are not installed here.\n\n${body.slice((part - 1) * PART, part * PART)}${more}` };
}

/** Instruction block for the skills pinned to one turn. Unknown ids are an error, not silently dropped. */
export function pinnedSkillText(ids: unknown, skills: SkillInfo[], lead = "The user pinned these skills for this turn. Follow them where they apply."): { text: string; unknown: string[] } {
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
  const text = blocks.length ? `${lead}\n\n${blocks.join("\n\n")}` : "";
  return { text, unknown };
}
