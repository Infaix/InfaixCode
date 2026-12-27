// Extensions from GitHub: skills and slash commands out of a repository. Both are text that an agent reads. Programs,
// hooks and tool servers in there are never kept, let alone run. What you looked at is what gets installed: the exact commit.
import fs from "node:fs";
import path from "node:path";
import { ApiError, ErrorCodes } from "#contracts";
import { Zip, dataPath, ensureDir, keepWhole, readJsonOrSetAside, writeFileAtomic, writeJson } from "#platform";
import { download } from "./extensions.ts";
import { parseFrontmatter } from "./skills.ts";

export const HOSTS = ["api.github.com", "codeload.github.com"];
const MAX_ZIP = 60_000_000;
const MAX_FILE = 200_000;
const MAX_TOTAL = 8_000_000;
const MAX_SKILLS = 400;
const NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
/** What Windows takes as a file name. Its device names, such as "nul.txt", are none. */
export const fileName = (part: string) => /^[^<>:"|?*\\/\u0000-\u001f]{1,120}$/.test(part) && !/[. ]$/.test(part) && !/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(part);
/** Looked at at most, so an archive made to be slow is not. */
const MAX_LOOKED = 1_500;

export interface PackInfo {
  /** owner/repository */
  id: string;
  title: string;
  about: string;
  license: string;
  stars: number;
  commit: string;
  skills: Array<{ name: string; about: string }>;
  commands: string[];
  /** What is in there and stays out, in words. */
  unused: string[];
  /** What it may do once it is installed, in words. */
  permissions: string[];
}

export interface Pack extends PackInfo {
  enabled: boolean;
  installedAt: string;
  /** Set by a check for updates. */
  latest?: string;
}

const bad = (message: string, status = 400) => new ApiError(status === 404 ? ErrorCodes.NOT_FOUND : status === 502 ? ErrorCodes.PROVIDER_ERROR : ErrorCodes.BAD_REQUEST, message, status);
const root = () => dataPath("extensions/packs");
const listFile = () => path.join(root(), "packs.json");
const slug = (id: string) => id.replace("/", ".").toLowerCase();

/** "owner/name" from what people paste: that, or any address inside the repository. */
export function readRepo(text: string): string {
  const found = /^(?:https?:\/\/)?(?:www\.)?(?:github\.com\/)?([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\/([\w.-]{1,100}?)(?:\.git)?(?:[/?#].*)?$/.exec(text.trim());
  if (!found || /^\.+$/.test(found[2])) throw bad("Write it as owner/name, or paste the address of a GitHub repository");
  return `${found[1]}/${found[2]}`;
}

export async function api(route: string): Promise<Record<string, unknown>> {
  try {
    return JSON.parse((await download(`https://api.github.com${route}`, 4_000_000, HOSTS)).toString("utf8"));
  } catch (err) {
    if (!(err instanceof ApiError)) throw bad("GitHub sent something unreadable. Try again.", 502);
    if (/answered 403|busy/.test(err.message)) throw bad("GitHub allows about 60 questions an hour without an account, and that is used up. Try again later.", 502);
    if (err.status === 404) throw bad("GitHub has no public repository with that name", 404);
    throw err;
  }
}

const str = (value: unknown, max = 300) => (typeof value === "string" ? value.slice(0, max) : "");

interface Found {
  info: PackInfo;
  /** Path below the pack's folder, and what goes there. */
  files: Map<string, Buffer>;
}

/** Takes the skills and commands out of a repository's archive. */
export function readArchive(data: Buffer, about: Pick<PackInfo, "id" | "title" | "about" | "license" | "stars" | "commit">): Found {
  let zip: Zip;
  try {
    zip = new Zip(data);
  } catch (err) {
    throw bad(`the repository cannot be read: ${(err as Error).message}`);
  }
  const names = zip.names().filter((name) => !name.endsWith("/") && !name.split("/").some((part) => !fileName(part) || part === "quarantine"));
  const files = new Map<string, Buffer>();
  let total = 0;
  const keep = (to: string, from: string): string | undefined => {
    let text: Buffer | undefined;
    try {
      text = zip.read(from, MAX_FILE);
    } catch {
      return undefined; // too large or damaged: the rest still works
    }
    if (!text || text.includes(0) || (total += text.length) > MAX_TOTAL) return undefined;
    files.set(to, text);
    return text.toString("utf8");
  };
  const skills: PackInfo["skills"] = [];
  const taken = new Set<string>();
  // Some repositories carry the same skills once per tool. The one closest to the top counts.
  const depth = (name: string) => name.split("/").length + (/\/\./.test(name) ? 10 : 0);
  for (const file of names.filter((name) => name.endsWith("/SKILL.md")).sort((a, b) => depth(a) - depth(b) || a.localeCompare(b)).slice(0, MAX_LOOKED)) {
    const dir = file.slice(0, -"SKILL.md".length);
    if (skills.length >= MAX_SKILLS) break;
    let fields: Record<string, string>;
    try {
      fields = parseFrontmatter(zip.read(file, MAX_FILE)!.toString("utf8")).fields;
    } catch {
      continue;
    }
    const name = (fields.name || dir.split("/").at(-2) || "").toLowerCase();
    if (!NAME.test(name) || !fileName(name) || taken.has(name)) continue;
    if (keep(`skills/${name}/SKILL.md`, file) === undefined) continue;
    taken.add(name);
    skills.push({ name, about: str(fields.description, 300) });
    // Pages the skill points to. A folder inside it with a SKILL.md of its own is another skill.
    const inner = names.filter((other) => other.startsWith(dir) && other !== file && other.endsWith("/SKILL.md")).map((other) => other.slice(0, -"SKILL.md".length));
    for (const page of names.filter((other) => other.startsWith(dir) && other !== file && /\.(md|txt)$/i.test(other) && !/(^|\/)skill\.md$/i.test(other) && !inner.some((sub) => other.startsWith(sub))).slice(0, 40)) keep(`skills/${name}/${page.slice(dir.length)}`, page);
  }
  const repo = about.id.split("/")[1].toLowerCase();
  const commands: string[] = [];
  for (const file of names.filter((name) => /^[^/]+\/(?:[^/]+\/)?commands\/[^/]+\.md$/i.test(name)).slice(0, 200)) {
    const name = path.posix.basename(file).slice(0, -3).toLowerCase();
    if (!NAME.test(name) || !fileName(name) || name === "readme" || commands.includes(name)) continue;
    if (keep(`commands/${repo}/${name}.md`, file) !== undefined) commands.push(name);
  }
  const has = (rule: RegExp) => names.some((name) => rule.test(name));
  const unused = [
    has(/(^|\/)hooks\//i) && "hooks, which would run by themselves",
    has(/(^|\/)\.?mcp\.json$/i) && "tool servers",
    has(/(^|\/)agents\/[^/]+\.md$/i) && "subagents",
    has(/\.(py|sh|ps1|js|mjs|ts|rb)$/i) && "scripts and programs",
  ].filter((text): text is string => Boolean(text));
  const permissions = [
    skills.length > 0 && "Adds instructions that agents can look up and follow. They get no rights of their own: an agent still asks you as before.",
    commands.length > 0 && `Adds ${commands.length} slash ${commands.length === 1 ? "command" : "commands"}.`,
    "Runs no code on this computer.",
  ].filter((text): text is string => Boolean(text));
  return { files, info: { ...about, skills, commands, unused, permissions } };
}

let saved: { at: string; packs: Pack[] } | undefined;

export function listPacks(): Pack[] {
  if (saved?.at !== listFile()) {
    const read = readJsonOrSetAside<{ packs: Pack[] }>(listFile());
    const whole = (row: Pack) => typeof row?.id === "string" && /^[\w.-]+\/[\w.-]+$/.test(row.id) && Array.isArray(row.skills) && Array.isArray(row.commands);
    saved = { at: listFile(), packs: keepWhole(listFile(), read, [read?.packs], whole)[0] };
  }
  return saved.packs;
}

function keepList(packs: Pack[]): void {
  ensureDir(root());
  writeJson(listFile(), { packs });
  saved = { at: listFile(), packs };
}

/** Folders of the packs that are switched on. */
export const packFolders = (): Array<{ id: string; slug: string; dir: string }> => listPacks().filter((pack) => pack.enabled).map((pack) => ({ id: pack.id, slug: slug(pack.id), dir: path.join(root(), slug(pack.id)) }));

export interface RepoSearch {
  q: string;
  /** "skills", "tools" (MCP servers), "extensions" (for editors) or "all". */
  kind: string;
  language: string;
  /** "stars", "updated" or "best". */
  sort: string;
  /** Changed in the last twelve months. */
  fresh: boolean;
  /** Says under which licence it may be used. */
  licensed: boolean;
  page: number;
}

const TOPICS: Record<string, string> = { skills: "topic:agent-skills", tools: "topic:mcp-server", extensions: "topic:vscode-extension", all: "" };
export const PER_PAGE = 30;

/** The words for GitHub's search. What you type can only be words, never one of its commands. */
export function searchWords(search: Omit<RepoSearch, "page" | "sort">, now = new Date()): string {
  const words = search.q.trim().replace(/[^\p{L}\p{N}\s./+#_-]/gu, " ").replace(/\s+/g, " ").slice(0, 120).trim();
  const language = /^[\w+# .-]{1,30}$/.test(search.language) ? `language:"${search.language}"` : "";
  const year = new Date(now);
  year.setFullYear(now.getFullYear() - 1);
  const topic = Object.hasOwn(TOPICS, search.kind) ? TOPICS[search.kind] : "";
  // Without words and topic, only what many people use: the search needs something.
  return [words, topic, language, search.fresh ? `pushed:>=${year.toISOString().slice(0, 10)}` : "", "archived:false", words || topic ? "" : "stars:>5000"].filter(Boolean).join(" ");
}

export async function searchPacks(search: RepoSearch) {
  const sort = search.sort === "best" ? "" : `&sort=${search.sort === "updated" ? "updated" : "stars"}`;
  const page = Math.min(Math.max(1, Math.trunc(search.page) || 1), 30);
  const answer = await api(`/search/repositories?q=${encodeURIComponent(searchWords(search))}${sort}&per_page=${PER_PAGE}&page=${page}`);
  const there = new Set(listPacks().map((pack) => pack.id.toLowerCase()));
  const rows = (Array.isArray(answer.items) ? (answer.items as Array<Record<string, unknown>>) : []).map((row) => {
    const id = str(row.full_name, 150);
    return { id, about: str(row.description), stars: Number(row.stargazers_count) || 0, language: str(row.language, 40), topics: (Array.isArray(row.topics) ? row.topics : []).filter((topic): topic is string => typeof topic === "string").slice(0, 6), issues: Number(row.open_issues_count) || 0, license: str((row.license as Record<string, unknown> | null)?.spdx_id, 40), updated: str(row.pushed_at, 10), installed: there.has(id.toLowerCase()) };
  });
  const total = Math.min(Number(answer.total_count) || 0, 1000);
  return { total, page, more: page * PER_PAGE < total && rows.length > 0, packs: search.licensed ? rows.filter((row) => row.license && row.license !== "NOASSERTION") : rows };
}

/** The start of a README as plain Markdown: no pictures, badges or HTML. */
export function tidyReadme(text: string): string {
  // Shorter first: on a README made for it, the patterns below would take minutes.
  return text
    .slice(0, 20_000)
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/\[!\[[^\]]*\]\([^)]*\)\]\([^)]*\)/g, "")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/<\/?[a-z][^>]*>/gi, "")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
    .slice(0, 5_000);
}

async function readme(id: string): Promise<string> {
  try {
    const answer = await api(`/repos/${id}/readme`);
    return tidyReadme(Buffer.from(str(answer.content, 400_000), "base64").toString("utf8"));
  } catch {
    return ""; // many have none, and the rest is still worth seeing
  }
}

async function fetchPack(text: string, commit?: string, known?: Record<string, unknown>): Promise<Found> {
  const wanted = readRepo(text);
  const about = known ?? (await api(`/repos/${wanted}`));
  const id = readRepo(str(about.full_name, 150) || wanted);
  if (commit !== undefined && !/^[0-9a-f]{40}$/.test(commit)) throw bad("that is not a commit");
  const exact = commit ?? str((await api(`/repos/${id}/commits/${encodeURIComponent(str(about.default_branch, 200) || "HEAD")}`)).sha, 40);
  if (Number(about.size) * 1000 > MAX_ZIP * 6) throw bad(`${id} is ${Math.round(Number(about.size) / 1000)} MB, which is more than this app downloads for an extension`);
  let data: Buffer;
  try {
    data = await download(`https://codeload.github.com/${id}/zip/${exact}`, MAX_ZIP, HOSTS);
  } catch (err) {
    throw bad(`${id} was not downloaded: ${(err as Error).message}`, 502);
  }
  return readArchive(data, { id, title: id.split("/")[1], about: str(about.description), license: str((about.license as Record<string, unknown> | null)?.spdx_id, 40), stars: Number(about.stargazers_count) || 0, commit: exact });
}

/** What a repository would add, before anything is installed. */
export async function lookAtPack(text: string) {
  const about = await api(`/repos/${readRepo(text)}`);
  const id = readRepo(str(about.full_name, 150));
  const facts = { language: str(about.language, 40), updated: str(about.pushed_at, 10), issues: Number(about.open_issues_count) || 0, archived: about.archived === true };
  const page = readme(id);
  let info: PackInfo;
  try {
    info = (await fetchPack(text, undefined, about)).info;
  } catch (err) {
    // Too large, for example. You can still read about it; there is only nothing to install.
    if (!(err instanceof ApiError) || err.status === 404) throw err;
    info = { id, title: id.split("/")[1], about: str(about.description), license: str((about.license as Record<string, unknown> | null)?.spdx_id, 40), stars: Number(about.stargazers_count) || 0, commit: "", skills: [], commands: [], unused: [err.message], permissions: [] };
  }
  return { ...info, ...facts, readme: await page, works: info.skills.length + info.commands.length > 0, installed: listPacks().some((pack) => pack.id.toLowerCase() === info.id.toLowerCase()) };
}

export function addPack(found: Found): Pack {
  const { info, files } = found;
  if (!info.skills.length && !info.commands.length) throw bad(`${info.id} has no skills or commands, so there is nothing it can add here`);
  const dir = path.join(root(), slug(info.id));
  const fresh = `${dir}.new`;
  fs.rmSync(fresh, { recursive: true, force: true });
  for (const [name, text] of files) {
    const to = path.join(fresh, name);
    ensureDir(path.dirname(to));
    writeFileAtomic(to, text.toString("utf8"));
  }
  // The new one is complete before the old one goes.
  fs.rmSync(dir, { recursive: true, force: true });
  fs.renameSync(fresh, dir);
  const before = listPacks().find((pack) => pack.id.toLowerCase() === info.id.toLowerCase());
  const pack: Pack = { ...info, enabled: before?.enabled ?? true, installedAt: new Date().toISOString() };
  keepList([...listPacks().filter((other) => other !== before), pack].sort((a, b) => a.title.localeCompare(b.title)));
  return pack;
}

export const installPack = async (text: string, commit: string): Promise<Pack> => addPack(await fetchPack(text, commit));

function find(id: string): Pack {
  const pack = listPacks().find((row) => row.id === id);
  if (!pack) throw bad("that extension is not installed", 404);
  return pack;
}

export function enablePack(id: string, enabled: boolean): Pack {
  const pack = { ...find(id), enabled };
  keepList(listPacks().map((row) => (row.id === id ? pack : row)));
  return pack;
}

export function removePack(id: string): void {
  find(id);
  fs.rmSync(path.join(root(), slug(id)), { recursive: true, force: true });
  keepList(listPacks().filter((row) => row.id !== id));
}

/** Asks GitHub which of your extensions have a newer version. Nothing is installed. */
export async function checkPacks(): Promise<{ packs: Pack[]; failed: string[] }> {
  const failed: string[] = [];
  const newest = new Map<string, string>();
  for (const pack of listPacks()) {
    try {
      newest.set(pack.id, str((await api(`/repos/${pack.id}/commits/HEAD`)).sha, 40));
    } catch (err) {
      failed.push(`${pack.id}: ${(err as Error).message}`);
    }
  }
  keepList(listPacks().map((pack) => ({ ...pack, latest: newest.get(pack.id) || pack.latest })));
  return { packs: listPacks(), failed };
}
