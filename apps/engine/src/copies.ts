// An agent can work in a copy of the project: a Git worktree of its own, so several agents never write over each other.
// Its work comes back as one patch, and only when you ask for it.
import fs from "node:fs";
import path from "node:path";
import { ApiError, ErrorCodes, ulid } from "#contracts";
import { dataPath, ensureDir, writeFileAtomic } from "#platform";
import { ALWAYS, WRITE_MS, failure, inTurn, needRepo, readOk, start } from "./git.ts";
import { setTrusted } from "./harness.ts";

const MAX_LOOSE = 100_000_000;
const MAX_COPIES = 20;

interface Copy {
  session: string;
  /** The repository the work goes back to. */
  top: string;
  /** Folder of the copy. */
  dir: string;
  /** The project inside it, which is trusted while the copy exists. */
  project: string;
  /** Git tree the copy's next patch is measured from. */
  tree: string;
  /** Same, before the last patch went back. Undo returns to it. */
  before?: string;
}

const file = () => dataPath("copies.json");
const patchOf = (copy: Copy) => `${copy.dir}.patch`;
/** Only ever a folder this file made. */
const ours = (dir: string) => path.dirname(dir) === dataPath("copies") && /^[0-9A-Z]{26}$/.test(path.basename(dir));
const conflict = (message: string) => new ApiError(ErrorCodes.CONFLICT, message, 409);

function load(): Copy[] {
  try {
    const rows = JSON.parse(fs.readFileSync(file(), "utf8")) as Copy[];
    // Folders are deleted and patches applied by these entries, so only ones this app could have made count.
    return rows.filter((row) => typeof row.session === "string" && typeof row.top === "string" && typeof row.project === "string" && typeof row.dir === "string" && ours(row.dir));
  } catch {
    return [];
  }
}

function save(change: (rows: Copy[]) => Copy[]): void {
  ensureDir(path.dirname(file()));
  writeFileAtomic(file(), JSON.stringify(change(load()), null, 2), { mode: 0o600 });
}

function find(session: unknown): Copy {
  const copy = load().find((row) => row.session === session);
  if (!copy) throw conflict("This agent does not work in a copy, or the copy is gone");
  return copy;
}

/** Whether this session has a copy of the project that still exists. */
export function hasCopy(session: string): boolean {
  return load().some((row) => row.session === session);
}

/** The folder a copy was made from, when this is one. What is remembered about a project belongs to the original. */
export function originalOf(root: string): string | undefined {
  const row = load().find((copy) => path.relative(copy.project, root) === "");
  return row && path.join(row.top, path.relative(row.dir, row.project));
}

async function run(cwd: string, ...args: string[]): Promise<string> {
  const ran = await start("git", cwd, [...ALWAYS, ...args], { ms: WRITE_MS, reading: false });
  if (ran.code !== 0) throw failure(ran);
  return ran.out;
}

/** The copy's files as a Git tree. Nothing is committed. */
async function snapshot(dir: string): Promise<string> {
  await run(dir, "add", "--all");
  return (await run(dir, "write-tree")).trim();
}

/** Makes the copy from the project as it is now, with changes that are not committed and new files. */
export async function makeCopy(root: unknown, newSession: (projectRoot: string) => string): Promise<{ session: string; dir: string }> {
  const repo = await needRepo(root);
  const loose = (await readOk(repo.top, "ls-files", "--others", "--exclude-standard", "-z")).split("\0").filter(Boolean);
  const size = loose.reduce((sum, name) => sum + (fs.lstatSync(path.join(repo.top, name), { throwIfNoEntry: false })?.size ?? 0), 0);
  if (size > MAX_LOOSE) throw conflict("New files that Git does not know yet are over 100 MB together. Add them to .gitignore or commit them first.");
  const dir = path.join(dataPath("copies"), ulid());
  return inTurn(repo.top, async () => {
    if (load().length >= MAX_COPIES) throw conflict(`There are ${MAX_COPIES} copies already. Delete some first.`);
    // A commit of the changed files that no branch points to. It leaves your folder and your stashes as they are.
    const from = (await run(repo.top, "stash", "create")).trim() || "HEAD";
    ensureDir(path.dirname(dir));
    let project = "";
    try {
      await run(repo.top, "worktree", "add", "--quiet", "--detach", dir, from);
      for (const name of loose) {
        const stat = fs.lstatSync(path.join(repo.top, name), { throwIfNoEntry: false });
        if (!stat?.isFile()) continue;
        ensureDir(path.dirname(path.join(dir, name)));
        fs.copyFileSync(path.join(repo.top, name), path.join(dir, name));
      }
      const tree = await snapshot(dir);
      project = fs.realpathSync.native(path.join(dir, repo.prefix));
      // The same repository you already trust, in a folder this app made.
      setTrusted(project, true);
      const session = newSession(project);
      save((rows) => [...rows, { session, top: repo.top, dir, project, tree }]);
      return { session, dir: project };
    } catch (err) {
      await drop(repo.top, dir, project);
      throw err;
    }
  });
}

/** Copies that belong to this project, with the files each agent changed. */
export async function listCopies(root: unknown): Promise<{ copies: Array<{ session: string; files: string[]; canUndo: boolean }> }> {
  const repo = await needRepo(root);
  const mine = load().filter((copy) => copy.top === repo.top && fs.existsSync(copy.dir));
  return {
    copies: await Promise.all(
      mine.map(async (copy) => ({
        session: copy.session,
        files: (await inTurn(copy.dir, async () => readOk(copy.dir, "diff-tree", "-r", "--name-only", "-z", "--no-renames", copy.tree, await snapshot(copy.dir)))).split("\0").filter(Boolean),
        canUndo: copy.before !== undefined && fs.existsSync(patchOf(copy)),
      })),
    ),
  };
}

/** Puts the agent's changes into the project. Either all of them go in or none. */
export async function bringBack(session: unknown): Promise<{ done: string; files: string[] }> {
  return inTurn(find(session).top, async () => {
    // Read again: the step before this one may have changed it.
    const copy = find(session);
    const now = await inTurn(copy.dir, () => snapshot(copy.dir));
    const files = (await readOk(copy.dir, "diff-tree", "-r", "--name-only", "-z", "--no-renames", copy.tree, now)).split("\0").filter(Boolean);
    if (!files.length) throw conflict("This agent has changed nothing yet");
    // Through a file: other text encodings and pictures would not survive being read as text here.
    await run(copy.dir, "diff", "--binary", "--full-index", "--no-renames", "--no-ext-diff", "--no-textconv", `--output=${patchOf(copy)}.next`, copy.tree, now);
    // The last one stays until this one is in: it is needed for an undo.
    await apply(copy, `${patchOf(copy)}.next`, false, "Nothing was brought in, because some of these files have changed in your project since the copy was made");
    fs.renameSync(`${patchOf(copy)}.next`, patchOf(copy));
    save((rows) => rows.map((row) => (row.session === copy.session ? { ...row, tree: now, before: copy.tree } : row)));
    return { done: `Brought in ${files.length} ${files.length === 1 ? "file" : "files"}`, files };
  });
}

/** Takes the last changes out of the project again. They stay in the copy. */
export async function takeBack(session: unknown): Promise<{ done: string }> {
  return inTurn(find(session).top, async () => {
    const copy = find(session);
    if (copy.before === undefined) throw conflict("There is nothing to undo");
    await apply(copy, patchOf(copy), true, "Nothing was undone, because some of these files have changed since");
    save((rows) => rows.map((row) => (row.session === copy.session ? { ...row, tree: copy.before!, before: undefined } : row)));
    return { done: "Taken out again. The changes are still in the agent's copy." };
  });
}

async function apply(copy: Copy, patch: string, back: boolean, sorry: string): Promise<void> {
  const ran = await start("git", copy.top, [...ALWAYS, "apply", "--binary", "--whitespace=nowarn", ...(back ? ["--reverse"] : []), patch], { ms: WRITE_MS, reading: false });
  if (ran.code === 0) return;
  const names = [...new Set([...ran.err.matchAll(/^error: (?:patch failed: )?(.+?)(?::\d+$|: .*$)/gm)].map((found) => found[1]))].slice(0, 5);
  throw conflict(names.length ? `${sorry}: ${names.join(", ")}` : failure(ran).message);
}

/** Deletes the copy and everything in it that was not brought back. */
export async function discardCopy(session: unknown): Promise<{ done: string }> {
  return inTurn(find(session).top, async () => {
    const copy = find(session);
    await drop(copy.top, copy.dir, copy.project);
    if (fs.existsSync(copy.dir)) throw conflict("Part of the copy is still in use. Close the programs that use it, then try again.");
    fs.rmSync(patchOf(copy), { force: true });
    save((rows) => rows.filter((row) => row.session !== copy.session));
    return { done: "Copy deleted" };
  });
}

async function drop(top: string, dir: string, project: string): Promise<void> {
  if (!ours(dir)) return;
  if (project) setTrusted(project, false);
  try {
    // Node removes a link to another folder, never what is in that folder. So Git only has the bookkeeping left.
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch {
    // reported by the caller
  }
  await start("git", top, [...ALWAYS, "worktree", "prune"], { ms: WRITE_MS, reading: false }).catch(() => undefined);
}
