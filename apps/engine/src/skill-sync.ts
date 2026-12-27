// Keeps the Infaix skills up to date: when an app or the command line connects, the engine asks GitHub whether
// Infaix/Skills has a newer version and takes it. Only text is kept (SKILL.md, the guides, licences and search words),
// nothing in it is ever run, and a version that looks wrong is left alone. The skills that came with the app stay as they are.
import fs from "node:fs";
import path from "node:path";
import { ApiError, ErrorCodes } from "#contracts";
import { Zip, dataPath, ensureDir, readJson, writeFileAtomic, writeJson } from "#platform";
import { download } from "./extensions.ts";
import { HOSTS, api, fileName } from "./packs.ts";
import { parseFrontmatter, shippedCommit, syncedSkills, useSynced } from "./skills.ts";

const REPO = "Infaix/Skills";
const EVERY_MS = 30 * 60_000;
const MAX_ZIP = 60_000_000;
const MAX_FILE = 200_000;
const MAX_TOTAL = 12_000_000;
/** Fewer than this is no newer version but a damaged one. */
const MIN_SKILLS = 20;
/** Characters that hide text or turn it around, so what you read is not what the model reads. */
const HIDDEN = /[\p{Cf}\p{Co}\p{Default_Ignorable_Code_Point}]/u;
/** Pictures such as a family or a red heart are made with two of these, right after the picture. */
const IN_EMOJI = /(?<=[\p{Extended_Pictographic}\p{Emoji_Modifier}\ufe0f])\u200d(?=\p{Extended_Pictographic})|(?<=[\p{Emoji}])\ufe0f/gu;
export const hidesText = (text: string): boolean => HIDDEN.test(text.replace(/^\ufeff/, "").replace(IN_EMOJI, ""));

export interface SkillSync {
  /** The version in use, and whether it is newer than the one that came with the app. */
  commit: string;
  synced: boolean;
  checkedAt?: string;
  error?: string;
}

const wrong = (message: string) => new ApiError(ErrorCodes.PROVIDER_ERROR, `The newest Infaix skills were not taken: ${message}`, 502);
const root = () => dataPath("extensions/infaix-skills");
let last: { at: number; error?: string } = { at: 0 };
let running: Promise<boolean> | undefined;
/** How often it was switched off. A sync that began before that keeps nothing. */
let dropped = 0;

/** The files to keep out of the repository's archive, by their path below the skills folder. */
export function readSkills(data: Buffer): Map<string, string> {
  let zip: Zip;
  try {
    zip = new Zip(data);
  } catch (err) {
    throw wrong(`the download is damaged (${(err as Error).message})`);
  }
  const names = zip.names();
  const files = new Map<string, string>();
  let total = 0;
  const text = (name: string, max: number): string => {
    let read: Buffer | undefined;
    try {
      read = zip.read(name, max);
    } catch (err) {
      throw wrong(`${name.split("/").slice(1).join("/")} cannot be read (${(err as Error).message})`);
    }
    return (read ?? Buffer.alloc(0)).toString("utf8");
  };
  for (const name of names) {
    const parts = name.split("/").slice(1);
    if (parts[0] !== "skills" || (parts[1] !== "official" && parts[1] !== "third-party") || parts.length < 4 || parts.includes("scripts")) continue;
    if (!/(\.md|\/(LICENSE|NOTICE)[^/]*)$/.test(name) || !parts.every(fileName)) continue;
    const content = text(name, MAX_FILE);
    if (hidesText(content)) throw wrong(`${parts.slice(1).join("/")} has hidden characters`);
    if ((total += content.length) > MAX_TOTAL) throw wrong("it is larger than this app accepts");
    files.set(parts.slice(1).join("/"), content);
  }
  const skills = [...files].filter(([name]) => /^[^/]+\/[^/]+\/SKILL\.md$/.test(name));
  const usable = new Set(skills.filter(([, content]) => parseFrontmatter(content).fields.description).map(([name]) => name.split("/")[1]));
  if (usable.size < MIN_SKILLS || !usable.has("infaix-router")) throw wrong("it is not complete");
  files.set("words.json", JSON.stringify(searchWords(names, text)));
  return files;
}

/** Tags, other names and synonyms from the registry. Without them find_skills still works, only less well. */
function searchWords(names: string[], text: (name: string, max: number) => string): Record<string, string[]> {
  try {
    const read = (file: string) => JSON.parse(text(names.find((name) => name.split("/").slice(1).join("/") === file)!, 4_000_000));
    const [{ skills }, synonyms] = [read("registry/index.json"), read("registry/synonyms.json")];
    const list = (value: unknown) => (Array.isArray(value) ? value : []).filter((word): word is string => typeof word === "string" && word.length < 80).map((word) => word.toLowerCase());
    return Object.fromEntries((skills as Array<Record<string, unknown>>).filter((row) => typeof row.id === "string").map((row) => {
      const own = [...list(row.tags), ...list(row.aliases), ...list(row.capabilities)];
      return [row.id as string, [...new Set(own.flatMap((word) => [word, ...(Object.hasOwn(synonyms, word) ? list(synonyms[word]) : [])]))].slice(0, 60)];
    }));
  } catch {
    return {};
  }
}

/** Puts a version in place. The one in use goes only after the new one is complete. */
export function keepSkills(commit: string, files: Map<string, string>): void {
  if (!/^[0-9a-f]{40}$/.test(commit)) throw wrong("GitHub sent no version");
  const before = syncedSkills()?.commit;
  const dir = path.join(root(), commit);
  const fresh = `${dir}.new`;
  fs.rmSync(fresh, { recursive: true, force: true });
  for (const [name, content] of files) {
    const to = path.join(fresh, name);
    ensureDir(path.dirname(to));
    writeFileAtomic(to, content);
  }
  fs.rmSync(dir, { recursive: true, force: true });
  fs.renameSync(fresh, dir);
  writeJson(path.join(root(), "current.json"), { commit, with: shippedCommit(), at: new Date().toISOString() });
  useSynced();
  // An agent that is working still reads the ones from before. They go with the next sync.
  for (const old of fs.readdirSync(root(), { withFileTypes: true })) {
    if (!old.isDirectory() || old.name === commit || old.name === before) continue;
    try {
      fs.rmSync(path.join(root(), old.name), { recursive: true, force: true });
    } catch {
      // still being read; the next sync removes it
    }
  }
}

/** Back to the skills that came with the app. */
export function dropSynced(): void {
  dropped += 1;
  fs.rmSync(path.join(root(), "current.json"), { force: true });
  useSynced();
}

export function skillSyncState(): SkillSync {
  const synced = syncedSkills();
  return { commit: synced?.commit ?? shippedCommit(), synced: Boolean(synced), checkedAt: last.at ? new Date(last.at).toISOString() : undefined, error: last.error };
}

/** Takes the newest version. True when there was one. */
export function syncSkills(): Promise<boolean> {
  running ??= (async () => {
    const before = dropped;
    try {
      const commit = String((await api(`/repos/${REPO}/commits/HEAD`)).sha ?? "");
      const isNew = commit !== skillSyncState().commit;
      if (isNew) {
        if (!/^[0-9a-f]{40}$/.test(commit)) throw wrong("GitHub sent no version");
        const files = readSkills(await download(`https://codeload.github.com/${REPO}/zip/${commit}`, MAX_ZIP, HOSTS));
        if (before !== dropped) return false;
        keepSkills(commit, files);
      }
      last = { at: Date.now() };
      return isNew;
    } catch (err) {
      last = { at: Date.now(), error: (err as Error).message };
      throw err;
    } finally {
      running = undefined;
    }
  })();
  return running;
}

/** For when an app connects: at most every half hour, and never in the way of anything. */
export function syncOnLaunch(on: () => boolean, changed: () => void): void {
  if (!on() || process.env.INFAIX_SKILL_SYNC === "0" || running || Date.now() - last.at < EVERY_MS) return;
  // The app asks for a lot at first. This can wait.
  const timer = setTimeout(() => {
    // It may have been switched off since.
    if (on()) syncSkills().then((isNew) => isNew && changed(), () => undefined);
  }, 4_000);
  timer.unref();
  last = { ...last, at: Date.now() };
}
