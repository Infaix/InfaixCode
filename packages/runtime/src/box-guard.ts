import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { findProgram } from "#platform";

// A command in the box may write to the project, and some files there decide what runs outside the box: InfaixCode's own
// settings, those of other agents, Git's hooks and Git's settings. What such a command changes in them is undone.
const MOST_FILES = 2_000;
const MOST_BYTES = 4_000_000;
/** Large or harmless parts of a .git folder. */
const GIT_DATA = new Set(["objects", "refs", "logs", "lfs", "annex", "rr-cache"]);
const GIT_STATE = /^(HEAD|ORIG_HEAD|FETCH_HEAD|MERGE_HEAD|MERGE_MSG|MERGE_MODE|AUTO_MERGE|CHERRY_PICK_HEAD|REVERT_HEAD|REBASE_HEAD|COMMIT_EDITMSG|SQUASH_MSG|TAG_EDITMSG|BISECT_.*|index(\..*)?|packed-refs|shallow|description|gc\.log|gc\.pid|.*\.lock)$/;
/** Settings of other agents and tools in a project: they can allow commands or start programs. */
const AGENT_FILES = [".cargo/config.toml", ".cargo/config", "rust-toolchain", "rust-toolchain.toml", ".npmrc", ".yarnrc.yml", ".vscode/tasks.json", ".vscode/settings.json", ".mcp.json", "opencode.json", "opencode.jsonc", ".claude/settings.json", ".claude/settings.local.json", ".codex/config.toml", ".cursor/mcp.json", ".cursor/cli.json", ".gemini/settings.json"];
const DIRS = [".infaix", ".claude/hooks", ".opencode", ".husky", ".githooks"];

/** Git's settings that only describe the repository. Any other new line could start a program. */
const PLAIN_SETTINGS: Record<string, RegExp> = {
  core: /^(repositoryformatversion|filemode|bare|logallrefupdates|symlinks|ignorecase|precomposeunicode|autocrlf|safecrlf|eol|longpaths|sparsecheckout|quotepath)$/,
  user: /^(name|email)$/,
  remote: /^(url|fetch|push|tagopt|prune)$/,
  branch: /^(remote|merge|rebase|pushremote|description|vscode-merge-base)$/,
  init: /^defaultbranch$/,
  submodule: /^(url|active|branch)$/,
  pull: /^(rebase|ff)$/,
  push: /^(default|autosetupremote|followtags)$/,
};

export interface Guarded {
  root: string;
  files: Map<string, Buffer>;
  /** Links on the way to guarded files that were there before. They are yours. */
  links: Set<string>;
}

function* filesIn(dir: string, inGit = false): Generator<string> {
  let entries: fs.Dirent[] = [];
  try {
    // A link would lead out of the folder.
    if (fs.lstatSync(dir).isDirectory()) entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    // no such folder
  }
  for (const entry of entries) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!inGit || !GIT_DATA.has(entry.name)) yield* filesIn(file, inGit);
      // Git's examples never run.
    } else if (!entry.name.endsWith(".sample") && (!inGit || !GIT_STATE.test(entry.name))) yield file;
  }
}

/** Links between the project and a file. Following one would lead out of the project. */
function linksOnTheWay(root: string, file: string): string[] {
  const found: string[] = [];
  let dir = root;
  for (const part of path.relative(root, path.dirname(file)).split(path.sep).filter(Boolean)) {
    dir = path.join(dir, part);
    const now = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (now && !now.isDirectory()) found.push(dir);
  }
  return found;
}

const inside = (root: string, file: string) => {
  const way = path.relative(root, file);
  return Boolean(way) && way.split(path.sep)[0] !== ".." && !path.isAbsolute(way);
};

/** Repositories inside this one that Git also asks when it looks at the project: the pointer to each and its real folder. */
function innerRepos(root: string): Array<{ pointer: string; dir?: string }> {
  // By its full address: Windows would first take a "git.exe" that lies in the project.
  const git = findProgram("git");
  if (!git || inside(root, git) || !fs.existsSync(path.join(root, ".git"))) return [];
  let list = "";
  try {
    list = execFileSync(git, ["-c", "core.fsmonitor=false", "-c", "protocol.allow=never", "ls-files", "--stage", "-z"], { cwd: root, env: { ...process.env, GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0" }, encoding: "utf8", windowsHide: true, timeout: 20_000, maxBuffer: 256_000_000, stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    // no Git here, or no repository
  }
  return list.split("\0").filter((row) => row.startsWith("160000 ")).map((row) => {
    const pointer = path.join(root, row.slice(row.indexOf("\t") + 1), ".git");
    if (fs.lstatSync(pointer, { throwIfNoEntry: false })?.isDirectory()) return { pointer, dir: pointer };
    const said = /^gitdir: (.+)$/m.exec(read(pointer)?.toString("utf8") ?? "")?.[1]?.trim();
    return { pointer, dir: said && path.resolve(path.dirname(pointer), said) };
  });
}

/** The folder in the project that Git's own setting names for hooks. */
function hooksPath(root: string): string | undefined {
  const said = /^\s*hookspath\s*=\s*"?([^"\r\n#;]+)/im.exec(read(path.join(root, ".git", "config"))?.toString("utf8") ?? "")?.[1]?.trim();
  const dir = said && path.resolve(root, said);
  const way = dir && path.relative(root, dir);
  // The project itself as hook folder would mean guarding every file.
  return dir && way && inside(root, dir) && way.split(path.sep)[0] !== ".git" && !DIRS.includes(way.replaceAll("\\", "/")) ? dir : undefined;
}

/** `trusted`: Git's settings are the ones from before, so what they name counts and Git may be asked. */
function* guardedFiles(root: string, trusted = true): Generator<string> {
  for (const file of everyGuarded(root, trusted)) if (!linksOnTheWay(root, file).length) yield file;
}

function* everyGuarded(root: string, trusted: boolean): Generator<string> {
  for (const name of AGENT_FILES) if (fs.lstatSync(path.join(root, name), { throwIfNoEntry: false })) yield path.join(root, name);
  for (const name of DIRS) yield* filesIn(path.join(root, name));
  const git = path.join(root, ".git");
  const hooks = trusted ? hooksPath(root) : undefined;
  if (hooks) yield* filesIn(hooks);
  const kind = fs.lstatSync(git, { throwIfNoEntry: false });
  // In a copy of a project ".git" is a file that names the real folder.
  if (kind && !kind.isDirectory()) yield git;
  else yield* filesIn(git, true);
  if (!trusted) return;
  for (const { pointer, dir } of innerRepos(root)) {
    if (fs.lstatSync(pointer, { throwIfNoEntry: false })?.isFile()) yield pointer;
    // By its own address, whatever the folder is called.
    if (dir && inside(root, dir)) yield* [path.join(dir, "config"), path.join(dir, "config.worktree"), ...filesIn(path.join(dir, "hooks"))].filter((file) => fs.existsSync(file));
  }
}

const read = (file: string) => {
  try {
    return fs.lstatSync(file).isFile() ? fs.readFileSync(file) : undefined;
  } catch {
    return undefined;
  }
};

/** Undefined when there is too much to remember, or a file cannot be read: then the command must not run in the box. */
export function remember(root: string): Guarded | undefined {
  const files = new Map<string, Buffer>();
  let bytes = 0;
  for (const file of guardedFiles(root)) {
    const text = read(file);
    // In use right now: not knowing what was in it, we could not put it back.
    if (!text && fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) return undefined;
    if (!text) continue;
    files.set(file, text);
    if (files.size > MOST_FILES || (bytes += text.length) > MOST_BYTES) return undefined;
  }
  const links = new Set([...AGENT_FILES, ...DIRS.map((dir) => `${dir}/x`), ".git/hooks/x"].flatMap((name) => linksOnTheWay(root, path.join(root, name))));
  return { root, files, links };
}

/** Whether what is new in a Git settings file only describes the repository. */
export function harmlessConfig(before: string, after: string, module = false): boolean {
  const lines = (text: string) => {
    let section = "";
    return text.split(/\r?\n/).flatMap((raw) => {
      const line = raw.trim();
      if (!line || /^[#;]/.test(line)) return [];
      const head = /^\[([\w.-]+)(?:\s+"[^"\\]*")?\]$/.exec(line);
      if (head) return ((section = head[1].toLowerCase()), []);
      return [{ section, line }];
    });
  };
  const known = new Set(lines(before).map((row) => `${row.section} ${row.line}`));
  return lines(after).every(({ section, line }) => {
    if (known.has(`${section} ${line}`)) return true;
    // A submodule says where its files are.
    if (module && section === "core" && /^worktree\s*=\s*"?(\.\.\/)+[^"\\]*"?$/.test(line)) return true;
    const [, key] = /^([\w-]+)\s*(?:=|$)/.exec(line) ?? [];
    // An address such as "ext::sh -c ..." is a command, and a line that goes on below hides what it says.
    return Boolean(key && Object.hasOwn(PLAIN_SETTINGS, section) && PLAIN_SETTINGS[section].test(key.toLowerCase()) && !line.endsWith("\\") && !/::|=\s*"?\s*[!-]/.test(line));
  });
}

/** Windows and virus scanners hold a file for a moment now and then. */
function patiently(work: () => void): void {
  for (let left = 8; ; left -= 1) {
    try {
      return work();
    } catch (err) {
      if (left <= 0) throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    }
  }
}

/**
 * Puts back what the command changed. Returns the files, for the agent and the user to read about. You may have edited
 * one of them meanwhile, and nobody can tell who wrote it, so what is taken away is kept in `keepIn`.
 */
export function undo({ root, files, links }: Guarded, keepIn?: string): string[] {
  const changed: string[] = [];
  const failed: string[] = [];
  const keep = (file: string) => {
    const text = keepIn ? read(file) : undefined;
    if (!text) return;
    const copy = path.join(keepIn!, path.relative(root, file));
    fs.mkdirSync(path.dirname(copy), { recursive: true });
    fs.writeFileSync(copy, text);
  };
  /** One file that cannot be put back must not keep the others from it. */
  const change = (file: string, work: () => void) => {
    try {
      patiently(work);
      changed.push(name(file));
    } catch {
      failed.push(name(file));
    }
  };
  const name = (file: string) => path.relative(root, file).replaceAll("\\", "/");
  const isConfig = (file: string) => path.basename(file) === "config" && name(file).includes("/") && !/^\.(husky|githooks|infaix|claude|opencode)\//.test(name(file));
  const isInner = (file: string) => name(file) !== ".git/config";
  // A whole folder may have been moved away or turned into a link.
  const ways = [...AGENT_FILES.map((part) => path.join(root, part)), ...DIRS.map((part) => path.join(root, part, "x")), path.join(root, ".git", "hooks", "x"), ...files.keys()];
  for (const dir of new Set(ways.flatMap((file) => linksOnTheWay(root, file)))) {
    if (links.has(dir) || files.has(dir)) continue;
    change(dir, () => fs.rmSync(dir, { force: true }));
  }
  // First without Git and without what its settings name: the command may have written those.
  sweep(false);
  for (const [file, text] of files) {
    const now = read(file);
    if (now?.equals(text)) continue;
    if (now && isConfig(file) && harmlessConfig(text.toString("utf8"), now.toString("utf8"), isInner(file))) continue;
    if (/^\.git\/(info\/|sequencer\/|rebase-|worktrees\/)/.test(name(file)) && !/config|hooks/.test(name(file))) continue;
    change(file, () => {
      keep(file);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      // Never through a link that has come up since.
      if (linksOnTheWay(root, file).length) throw new Error("a link");
      fs.rmSync(file, { force: true, recursive: true });
      fs.writeFileSync(file, text);
    });
  }
  if (!failed.length) sweep(true);
  if (failed.length) throw new Error(`these files could not be put back: ${[...new Set(failed)].join(", ")}`);
  return [...new Set(changed)];

  /** Removes what is new. */
  function sweep(trusted: boolean): void {
    for (const file of new Set(guardedFiles(root, trusted))) {
      // "git init" and new submodules bring these.
      if (files.has(file) || /(^|\/)info\/(exclude|sparse-checkout|refs)$/.test(name(file)) || (isConfig(file) && harmlessConfig("", read(file)?.toString("utf8") ?? "[x]\nx", isInner(file)))) continue;
      // Lists of a worktree or a commit under way.
      if (/^\.git\/(worktrees\/[^/]+\/(gitdir|commondir)|modules\/.*\/description|sequencer\/.*|rebase-(merge|apply)\/.*)$/.test(name(file))) continue;
      // A new submodule points to its files below .git/modules.
      if (path.basename(file) === ".git" && name(file) !== ".git" && inside(path.join(root, ".git", "modules"), innerRepos(root).find((repo) => repo.pointer === file)?.dir ?? "")) continue;
      change(file, () => {
        keep(file);
        fs.rmSync(file, { force: true });
      });
    }
  }
}
