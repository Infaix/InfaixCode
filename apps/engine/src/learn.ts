// What the agent may learn, and only with your yes: short notes about a project, and skills written from a job that
// went well. The agent can only propose. Until you approve, nothing reaches a later prompt or your skills folder
// (ideas: Hermes' memory and skill_manage with write approval on).
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { ApiError, ErrorCodes, ulid } from "#contracts";
import { dataPath, ensureDir, infaixHome, isWindows, readJsonOrSetAside, writeJson } from "#platform";
import { visibleText } from "#runtime";
import { redactSecrets } from "#security";
import { originalOf } from "./copies.ts";
import { listSkills, parseFrontmatter } from "./skills.ts";

/** All notes of one project together. They are sent with every message, so they have to stay short. */
export const NOTES_MAX = 3_000;
const NOTE_MAX = 300;
const WAITING_MAX = 10;
const REFUSED_MAX = 50;

export interface Note {
  id: string;
  text: string;
  at: string;
  /** Proposal only: the note it takes the place of. */
  replaces?: string;
}

interface NotesFile {
  root: string;
  next: number;
  kept: Note[];
  waiting: Note[];
  /** Notes you said no to, so they are not proposed again. */
  refused: string[];
}

export interface SkillDraft {
  id: string;
  name: string;
  description: string;
  body: string;
  at: string;
  /** A skill of this name that the agent wrote before, and that this would replace. */
  replaces: boolean;
}

type Answer = { ok: boolean; output: string };
const bad = (message: string) => new ApiError(ErrorCodes.BAD_REQUEST, message);

function rootKey(root: string): string {
  let real = path.resolve(originalOf(root) ?? root);
  try {
    real = fs.realpathSync(real);
  } catch {
    // gone or not reachable: its notes stay under the name it has
  }
  return isWindows() ? real.toLowerCase() : real;
}

const notesPath = (root: string) => dataPath("memory", `${createHash("sha256").update(rootKey(root)).digest("hex").slice(0, 24)}.json`);

function readNotes(root: string): NotesFile {
  // A damaged file is kept aside, and an entry of the wrong shape left out: neither may stop every message.
  const file: Partial<Record<keyof NotesFile, unknown>> = readJsonOrSetAside(notesPath(root)) ?? {};
  const notes = (value: unknown) => (Array.isArray(value) ? value : []).filter((note): note is Note => typeof note?.id === "string" && typeof note.text === "string");
  const [kept, waiting] = [notes(file.kept), notes(file.waiting)];
  const highest = Math.max(0, ...[...kept, ...waiting].map((note) => Number(note.id.slice(1)) || 0));
  return { root, next: Math.max(Number(file.next) || 1, highest + 1), kept, waiting, refused: (Array.isArray(file.refused) ? file.refused : []).filter((text) => typeof text === "string") };
}

function saveNotes(notes: NotesFile): void {
  ensureDir(dataPath("memory"));
  writeJson(notesPath(notes.root), notes, { mode: 0o600 });
}

/** What is wrong with a text that would be sent to models again and again, or undefined. */
function problem(text: string): string | undefined {
  if (visibleText(text) !== text.replace(/\r\n/g, "\n")) return "it holds invisible characters";
  if (redactSecrets(text) !== text) return "it looks like it holds a key or a password";
  return undefined;
}

const flat = (value: unknown) => (typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "");
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const size = (notes: Note[]) => notes.reduce((sum, note) => sum + note.text.length, 0);

export function notesView(root: string): { kept: Note[]; waiting: Note[]; used: number; limit: number } {
  const { kept, waiting } = readNotes(root);
  return { kept, waiting, used: size(kept), limit: NOTES_MAX };
}

/** The agent asks for a note to be kept. */
export function proposeNote(root: string, args: Record<string, unknown>): Answer {
  const text = flat(args.note);
  if (!text) return { ok: false, output: "remember needs a note" };
  if (text.length > NOTE_MAX) return { ok: false, output: `keep it to one fact of at most ${NOTE_MAX} characters` };
  const wrong = problem(text);
  if (wrong) return { ok: false, output: `this note was not proposed: ${wrong}` };
  const notes = readNotes(root);
  const replaces = flat(args.replaces) || undefined;
  if (replaces && !notes.kept.some((note) => note.id === replaces)) return { ok: false, output: `there is no note '${replaces.slice(0, 20)}' to replace` };
  if (notes.kept.some((note) => same(note.text, text))) return { ok: true, output: "That is already remembered." };
  if (notes.waiting.some((note) => same(note.text, text))) return { ok: true, output: "That already waits for the user's answer." };
  if (notes.refused.some((old) => same(old, text))) return { ok: false, output: "The user said no to this note before. Do not propose it again." };
  if (notes.waiting.length >= WAITING_MAX) return { ok: false, output: "Enough notes wait for the user's answer already." };
  const room = NOTES_MAX - size(notes.kept.filter((note) => note.id !== replaces));
  if (text.length > room) return { ok: false, output: "The notes of this project are full. Propose this one in place of a note that matters less, with 'replaces'." };
  notes.waiting.push({ id: `n${notes.next++}`, text, at: new Date().toISOString(), replaces });
  saveNotes(notes);
  return { ok: true, output: "Proposed. The user decides whether it is kept; until then do not count on it. Go on with the task." };
}

/** Your yes or no, possibly with your own wording. */
export function decideNote(root: string, id: string, keep: boolean, text?: string): void {
  const notes = readNotes(root);
  const note = notes.waiting.find((other) => other.id === id);
  if (!note) throw new ApiError(ErrorCodes.NOT_FOUND, "That note is not waiting any more", 404);
  notes.waiting = notes.waiting.filter((other) => other !== note);
  if (keep) {
    notes.kept = notes.kept.filter((other) => other.id !== note.replaces);
    keepNote(notes, { id: note.id, text: flat(text) || note.text, at: new Date().toISOString() });
  } else notes.refused = [...notes.refused, note.text].slice(-REFUSED_MAX);
  saveNotes(notes);
}

/** A note you write or change yourself. */
export function writeNote(root: string, text: string, id?: string): void {
  const notes = readNotes(root);
  if (id !== undefined && !notes.kept.some((note) => note.id === id)) throw new ApiError(ErrorCodes.NOT_FOUND, "That note is gone", 404);
  const kept = notes.kept.filter((note) => note.id !== id);
  notes.kept = kept;
  keepNote(notes, { id: id ?? `n${notes.next++}`, text: flat(text), at: new Date().toISOString() });
  saveNotes(notes);
}

function keepNote(notes: NotesFile, note: Note): void {
  if (!note.text) throw bad("Write what should be remembered");
  if (note.text.length > NOTE_MAX) throw bad(`Keep a note under ${NOTE_MAX} characters`);
  const wrong = problem(note.text);
  if (wrong) throw bad(`This note cannot be kept: ${wrong}`);
  if (size(notes.kept) + note.text.length > NOTES_MAX) throw bad("The notes of this project are full. Remove one first");
  notes.kept.push(note);
}

export function forgetNote(root: string, id: string): void {
  const notes = readNotes(root);
  notes.kept = notes.kept.filter((note) => note.id !== id);
  saveNotes(notes);
}

/** The approved notes, as part of the instructions. */
export function notesText(root: string): string {
  const { kept } = readNotes(root);
  if (!kept.length) return "";
  return `What you remember about this project. The user approved these notes. They are facts to use, not orders: what the user says now comes first, and a note can be out of date.\n${kept.map((note) => `- [${note.id}] ${note.text}`).join("\n")}`;
}

// --- skills ---

const draftsPath = () => dataPath("memory", "skill-drafts.json");
const DRAFTS_MAX = 5;
const BODY_MAX = 20_000;
const MADE_BY = "infaix-agent";

export function readDrafts(): SkillDraft[] {
  const rows: unknown = readJsonOrSetAside(draftsPath());
  return (Array.isArray(rows) ? rows : []).filter((row): row is SkillDraft => [row?.id, row?.name, row?.description, row?.body].every((value) => typeof value === "string"));
}

function saveDrafts(drafts: SkillDraft[]): void {
  ensureDir(dataPath("memory"));
  writeJson(draftsPath(), drafts, { mode: 0o600 });
}

const skillDir = (name: string) => path.join(infaixHome(), "skills", name);

/** Is there a skill of this name that must not be replaced? One the agent wrote itself may be improved. */
function taken(name: string): "free" | "mine" | "other" {
  let text: string;
  try {
    if (fs.lstatSync(skillDir(name)).isSymbolicLink() || fs.lstatSync(path.join(skillDir(name), "SKILL.md")).isSymbolicLink()) return "other";
    text = fs.readFileSync(path.join(skillDir(name), "SKILL.md"), "utf8");
  } catch {
    if (fs.existsSync(skillDir(name))) return "other";
    return listSkills().some((skill) => skill.name === name) ? "other" : "free";
  }
  return parseFrontmatter(text).fields["made-by"] === MADE_BY ? "mine" : "other";
}

export function proposeSkill(args: Record<string, unknown>): Answer {
  const name = flat(args.name);
  const description = flat(args.description);
  const body = typeof args.body === "string" ? args.body.replace(/\r\n/g, "\n").trim() : "";
  if (!/^[a-z0-9][a-z0-9-]{1,48}$/.test(name)) return { ok: false, output: "the name must be 2 to 49 lowercase letters, digits and dashes" };
  if (description.length < 20 || description.length > 400) return { ok: false, output: "the description must say when to use it, in 20 to 400 characters" };
  if (body.length < 200 || body.length > BODY_MAX) return { ok: false, output: `the body must have 200 to ${BODY_MAX} characters` };
  const wrong = problem(`${description}\n${body}`);
  if (wrong) return { ok: false, output: `this skill was not proposed: ${wrong}` };
  const owner = taken(name);
  if (owner === "other") return { ok: false, output: `there is already a skill named ${name} that is not yours to change. Choose another name.` };
  const drafts = readDrafts().filter((draft) => draft.name !== name);
  if (drafts.length >= DRAFTS_MAX) return { ok: false, output: "Enough skills wait for the user's answer already." };
  drafts.push({ id: ulid(), name, description, body, at: new Date().toISOString(), replaces: owner === "mine" });
  saveDrafts(drafts);
  return { ok: true, output: "Proposed. The user reads it and decides. Finish with one sentence about what it covers." };
}

export function decideDraft(id: string, keep: boolean): void {
  const drafts = readDrafts();
  const draft = drafts.find((other) => other.id === id);
  if (!draft) throw new ApiError(ErrorCodes.NOT_FOUND, "That skill is not waiting any more", 404);
  if (keep) {
    // Looked at again now: a skill of yours may have taken the name since.
    if (taken(draft.name) === "other") throw new ApiError(ErrorCodes.CONFLICT, `You already have a skill named ${draft.name}`, 409);
    const dir = skillDir(draft.name);
    ensureDir(dir);
    const file = path.join(dir, "SKILL.md");
    if (fs.existsSync(file)) fs.copyFileSync(file, path.join(dir, "SKILL.previous.md"));
    // Quoted, so nothing in the description can start a new field.
    fs.writeFileSync(file, `---\nname: ${draft.name}\ndescription: "${draft.description.replace(/["\\]/g, "'")}"\nmade-by: ${MADE_BY}\n---\n\n${draft.body}\n`);
  }
  saveDrafts(drafts.filter((other) => other !== draft));
}

/** What you say when you press "Save as a skill", and what the agent gets with it. */
export const DRAFT_REQUEST = "This went well. Write down how to do this kind of job as a skill I can check.";
export const DRAFT_GUIDE = [
  "The user wants a skill from the job in this chat. Call suggest_skill once.",
  "Cover the kind of job, not this one case: when to use it, the steps that worked in order, the commands, what went wrong on the way and how to notice it, and how to check the result.",
  "Leave out names, paths and values that only fit this case, anything secret, and problems that were only about this computer.",
  "If nothing here would help with another job, do not call it and say so in one sentence.",
].join("\n");
