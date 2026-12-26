// The Source control view against real Git repositories in a temporary folder. The user's own Git settings are not used.
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { branchName, gitAction, gitBranches, gitCommitFiles, gitDiffText, gitLines, gitLog, gitSides, gitStatus, graph, parseHunks, parseStatus, publicUrl, restoreCopies, webUrl } from "../apps/engine/src/git.ts";
import { bringBack, discardCopy, listCopies, makeCopy, takeBack } from "../apps/engine/src/copies.ts";
import { isTrusted, setTrusted } from "../apps/engine/src/harness.ts";

let dir = "";
const saved: Record<string, string | undefined> = {};
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const put = (root: string, name: string, text: string) => (fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true }), fs.writeFileSync(path.join(root, name), text));
const names = (rows: Array<{ path: string; state: string }>) => rows.map((row) => `${row.state} ${row.path}`).sort();

function repo(name: string): string {
  const root = path.join(dir, name);
  fs.mkdirSync(root);
  const real = fs.realpathSync.native(root);
  setTrusted(real, true);
  return real;
}

describe("source control", { concurrency: true }, () => {
  before(() => {
    dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "ix-git-")));
    for (const key of ["HOME", "USERPROFILE", "INFAIX_HOME"]) {
      saved[key] = process.env[key];
      process.env[key] = path.join(dir, "home");
    }
    fs.mkdirSync(path.join(dir, "home"));
    fs.writeFileSync(path.join(dir, "home", ".gitconfig"), "[user]\n\tname = Test\n\temail = test@example.com\n[core]\n\tautocrlf = false\n[init]\n\tdefaultBranch = main\n");
  });
  after(() => {
    for (const [key, value] of Object.entries(saved)) value === undefined ? delete process.env[key] : (process.env[key] = value);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it("does nothing in a folder that is not trusted", async () => {
    const root = path.join(dir, "stranger");
    fs.mkdirSync(root);
    git(root, "init", "-q");
    await assert.rejects(gitStatus(root), /Trust this folder/);
    await assert.rejects(gitAction("commit", { root, message: "x" }), /Trust this folder/);
  });

  it("creates a repository, stages, unstages, commits and undoes a commit", async () => {
    const root = repo("basic");
    assert.equal((await gitStatus(root)).repo, false);
    await assert.rejects(gitAction("commit", { root, message: "x" }), /not a Git repository/);
    await gitAction("init", { root });
    put(root, "a.txt", "one\n");
    put(root, "odd name [1].txt", "x\n");
    let now = await gitStatus(root);
    assert.deepEqual([now.repo, now.branch, now.empty], [true, "main", true]);
    assert.deepEqual(names(now.changes), ["untracked a.txt", "untracked odd name [1].txt"]);
    await gitAction("stage", { root, files: ["odd name [1].txt"] });
    now = await gitStatus(root);
    assert.deepEqual([names(now.staged), names(now.changes)], [["added odd name [1].txt"], ["untracked a.txt"]]);
    await gitAction("unstage", { root, files: ["odd name [1].txt"] });
    assert.deepEqual((await gitStatus(root)).staged, []);
    await assert.rejects(gitAction("commit", { root, message: "nothing yet" }), /nothing staged/);
    await gitAction("stage", { root, all: true });
    await assert.rejects(gitAction("commit", { root, message: "  " }), /Write a commit message/);
    assert.match((await gitAction("commit", { root, message: "-first\n\nbody" })).done as string, /Committed [0-9a-f]+ -first/);
    put(root, "a.txt", "two\n");
    await gitAction("commit", { root, message: "second", all: true });
    assert.deepEqual((await gitLog(root, {})).commits.map((row) => row.subject), ["second", "-first"]);
    const undone = await gitAction("undo-commit", { root });
    assert.equal(undone.message, "second");
    assert.deepEqual(names((await gitStatus(root)).staged), ["modified a.txt"]);
    await assert.rejects(gitAction("undo-commit", { root }), /first commit/);
  });

  it("discards changes and brings them back, also for new files", async () => {
    const root = repo("discard");
    await gitAction("init", { root });
    put(root, "a.txt", "one\n");
    await gitAction("commit", { root, message: "a", all: true });
    put(root, "a.txt", "mine\n");
    put(root, "sub/new.txt", "new\n");
    const { undo } = await gitAction("discard", { root, files: ["a.txt", "sub/new.txt"] });
    assert.equal(fs.readFileSync(path.join(root, "a.txt"), "utf8"), "one\n");
    assert.ok(!fs.existsSync(path.join(root, "sub/new.txt")));
    put(root, "sub/new.txt", "written since\n");
    assert.deepEqual(restoreCopies(root, undo), { restored: ["a.txt"], skipped: ["sub/new.txt"] });
    assert.equal(fs.readFileSync(path.join(root, "a.txt"), "utf8"), "mine\n");
    assert.equal(fs.readFileSync(path.join(root, "sub/new.txt"), "utf8"), "written since\n", "later work is never overwritten");
    const other = repo("discard-other");
    assert.throws(() => restoreCopies(other, undo), /another project/);
    assert.throws(() => restoreCopies(root, "../../x"), /nothing to undo/);
  });

  it("publishes a branch, syncs both ways and says when both sides moved", async () => {
    const bare = path.join(dir, "bare.git");
    git(dir, "init", "-q", "--bare", "-b", "main", bare);
    const root = repo("mine");
    await gitAction("init", { root });
    put(root, "a.txt", "one\n");
    await gitAction("commit", { root, message: "a", all: true });
    await assert.rejects(gitAction("push", { root }), /no remote yet/);
    git(root, "remote", "add", "origin", bare);
    assert.equal((await gitAction("commit", { root, message: "b", amend: true, push: true })).warning, undefined);
    let now = await gitStatus(root);
    assert.deepEqual([now.upstream, now.ahead, now.behind], ["origin/main", 0, 0]);
    await assert.rejects(gitAction("undo-commit", { root }), /already on the remote/);
    const theirs = path.join(dir, "theirs");
    git(dir, "clone", "-q", bare, theirs);
    put(theirs, "b.txt", "b\n");
    git(theirs, "add", "-A");
    git(theirs, "commit", "-q", "-m", "theirs");
    git(theirs, "push", "-q");
    await gitAction("fetch", { root });
    assert.equal((await gitStatus(root)).behind, 1);
    put(root, "c.txt", "c\n");
    await gitAction("commit", { root, message: "mine", all: true });
    const refused = (err: Error & { status?: number }) => err.status === 409 && /both have new commits/.test(err.message);
    await assert.rejects(gitAction("sync", { root }), refused);
    await gitAction("sync", { root, how: "merge" });
    now = await gitStatus(root);
    assert.deepEqual([now.ahead, now.behind, now.changes.length], [0, 0, 0]);
    const log = await gitLog(root, { all: true });
    assert.equal(log.commits[0].parents.length, 2);
    assert.ok(Math.max(...log.commits.map((row) => row.lane)) === 1, "the merged branch has a column of its own");
    git(theirs, "pull", "-q");
    assert.ok(fs.existsSync(path.join(theirs, "c.txt")));
  });

  it("shows conflicts and can call the merge off", async () => {
    const root = repo("conflict");
    await gitAction("init", { root });
    put(root, "a.txt", "base\n");
    await gitAction("commit", { root, message: "base", all: true });
    await gitAction("branch", { root, branch: "topic/one" });
    put(root, "a.txt", "topic\n");
    await gitAction("commit", { root, message: "topic", all: true });
    await gitAction("switch", { root, branch: "main" });
    put(root, "a.txt", "main\n");
    await gitAction("commit", { root, message: "main", all: true });
    await assert.rejects(gitAction("merge", { root, branch: "topic/one" }), /changes on both sides/);
    const now = await gitStatus(root);
    assert.deepEqual([now.busy, names(now.conflicts)], ["merge", ["conflict a.txt"]]);
    await gitAction("abort", { root });
    assert.equal((await gitStatus(root)).busy, undefined);
    await assert.rejects(gitAction("delete-branch", { root, branch: "topic/one" }), /not fully merged/);
    const branches = await gitBranches(root);
    assert.deepEqual([branches.current, branches.local.map((row) => row.name).sort()], ["main", ["main", "topic/one"]]);
  });

  it("compares files with the last commit, the staged version and between commits", async () => {
    const root = repo("sides");
    await gitAction("init", { root });
    put(root, "src/a.txt", "1\n2\n3\n");
    await gitAction("commit", { root, message: "a", all: true });
    put(root, "src/a.txt", "1\ntwo\n3\n4\n");
    await gitAction("stage", { root, all: true });
    put(root, "src/a.txt", "1\ntwo\n3\n4\n5\n");
    assert.deepEqual(await gitSides(root, "src/a.txt", { staged: true }), { path: "src/a.txt", before: "1\n2\n3\n", after: "1\ntwo\n3\n4\n" });
    assert.equal((await gitSides(root, "src/a.txt", {})).before, "1\ntwo\n3\n4\n");
    assert.deepEqual((await gitLines(root, "src/a.txt")).marks, [{ kind: "changed", from: 2, to: 2 }, { kind: "added", from: 4, to: 5 }]);
    await gitAction("commit", { root, message: "b" });
    const [last] = (await gitLog(root, { file: "src/a.txt" })).commits;
    assert.deepEqual((await gitCommitFiles(root, last.hash)).files, [{ state: "modified", path: "src/a.txt" }]);
    assert.equal((await gitSides(root, "src/a.txt", { commit: last.hash })).before, "1\n2\n3\n");
    put(root, "bin", "a\0b");
    assert.match((await gitSides(root, "bin", {})).note!, /not a text file/);
    // A project that is a folder inside the repository still sees the whole repository.
    const inner = path.join(root, "src");
    setTrusted(inner, true);
    assert.deepEqual([(await gitStatus(inner)).prefix, names((await gitStatus(inner)).changes)], ["src/", ["modified src/a.txt", "untracked bin"]]);
    for (const file of ["../x", ".git/config", "", "/etc/passwd"]) await assert.rejects(gitSides(root, file, {}));
  });

  it("puts changes aside and never sends key files to a model", async () => {
    const root = repo("stash");
    await gitAction("init", { root });
    put(root, "a.txt", "one\n");
    put(root, ".env", "A=1\n");
    await gitAction("commit", { root, message: "a", all: true });
    put(root, "a.txt", "changed line\n");
    put(root, ".env", "A=private-value\n");
    for (const name of [".npmrc", "conf/credentials.json", "conf/live.tfvars"]) put(root, name, "x = private-value\n");
    const loose = await gitDiffText(root);
    assert.ok(loose.includes("changed line") && !loose.includes("private-value"));
    await gitAction("stage", { root, all: true });
    const diff = await gitDiffText(root);
    assert.ok(diff.includes("changed line") && !diff.includes("private-value"));
    await gitAction("unstage", { root, all: true });
    for (const name of [".npmrc", "conf"]) fs.rmSync(path.join(root, name), { recursive: true });
    await gitAction("stash", { root, message: "later" });
    assert.deepEqual([(await gitStatus(root)).changes.length, (await gitStatus(root)).stashes], [0, 1]);
    await gitAction("stash-pop", { root });
    assert.equal((await gitStatus(root)).changes.length, 2);
    await assert.rejects(gitAction("stash-pop", { root, id: "--help" }), /unknown stash/);
  });

  it("leaves a renamed key file out of a commit message, and its name", async () => {
    const root = repo("renamed");
    await gitAction("init", { root });
    put(root, ".env", "A=private-value\nB=other-value\n");
    put(root, "a.txt", "one\n");
    await gitAction("commit", { root, message: "a", all: true });
    fs.renameSync(path.join(root, ".env"), path.join(root, "notes.txt"));
    put(root, "a.txt", "two\n");
    put(root, "prod.tfvars", "x");
    await gitAction("stage", { root, files: ["a.txt", ".env", "notes.txt"] });
    const text = await gitDiffText(root);
    assert.ok(text.includes("+two") && !/private-value|\.env|tfvars/.test(text), text);
    await gitAction("unstage", { root, all: true });
    assert.ok(!(await gitDiffText(root)).includes("tfvars"));
  });

  it("gives an agent a copy of its own and brings the work back in one piece", async () => {
    const root = repo("copied");
    await gitAction("init", { root });
    put(root, "a.txt", "one\n");
    put(root, "gone.txt", "x\n");
    put(root, ".gitignore", "skip/\n");
    await assert.rejects(makeCopy(root, () => "s0"));
    assert.deepEqual((await listCopies(root)).copies, [], "a failed start leaves nothing behind");
    await gitAction("commit", { root, message: "a", all: true });
    // Work of yours that is not committed goes along, and stays as it is.
    put(root, "a.txt", "one\nmine\n");
    put(root, "new.txt", "new\n");
    put(root, "skip/big.txt", "no\n");
    const { dir: copy } = await makeCopy(root, () => "s1");
    assert.ok(isTrusted(copy));
    assert.equal(fs.readFileSync(path.join(copy, "a.txt"), "utf8"), "one\nmine\n");
    assert.ok(fs.existsSync(path.join(copy, "new.txt")) && !fs.existsSync(path.join(copy, "skip")));
    assert.equal((await gitStatus(root)).stashes, 0);
    await assert.rejects(bringBack("s1"), /changed nothing/);

    put(copy, "a.txt", "one\nmine\nagent\n");
    put(copy, "sub/made.txt", "made\n");
    fs.writeFileSync(path.join(copy, "pic.bin"), Buffer.from([0, 255, 10, 13, 0]));
    fs.rmSync(path.join(copy, "gone.txt"));
    assert.equal(fs.readFileSync(path.join(root, "a.txt"), "utf8"), "one\nmine\n", "the project is untouched");
    assert.deepEqual((await listCopies(root)).copies, [{ session: "s1", files: ["a.txt", "gone.txt", "pic.bin", "sub/made.txt"], canUndo: false }]);
    assert.equal((await bringBack("s1")).files.length, 4);
    assert.equal(fs.readFileSync(path.join(root, "a.txt"), "utf8"), "one\nmine\nagent\n");
    assert.deepEqual([...fs.readFileSync(path.join(root, "pic.bin"))], [0, 255, 10, 13, 0]);
    assert.ok(!fs.existsSync(path.join(root, "gone.txt")));
    assert.deepEqual((await listCopies(root)).copies, [{ session: "s1", files: [], canUndo: true }]);
    await takeBack("s1");
    assert.equal(fs.readFileSync(path.join(root, "a.txt"), "utf8"), "one\nmine\n");
    assert.ok(fs.existsSync(path.join(root, "gone.txt")) && !fs.existsSync(path.join(root, "pic.bin")));

    // Both sides changed the same line: all or nothing.
    put(root, "a.txt", "one\nother\n");
    await assert.rejects(bringBack("s1"), /a\.txt/);
    assert.ok(!fs.existsSync(path.join(root, "pic.bin")));
    await discardCopy("s1");
    assert.ok(!fs.existsSync(copy) && !isTrusted(copy));
    assert.deepEqual((await listCopies(root)).copies, []);
    await assert.rejects(discardCopy("s1"), /copy is gone/);
  });

  it("keeps copies of a subfolder apart, and never follows a link out of a copy", async () => {
    const root = repo("nested");
    await gitAction("init", { root });
    put(root, "app/a.txt", "one\n");
    await gitAction("commit", { root, message: "a", all: true });
    const app = path.join(root, "app");
    setTrusted(app, true);
    const { dir: copy } = await makeCopy(app, () => "n1");
    assert.equal(path.basename(copy), "app");
    put(copy, "a.txt", "two\n");
    await bringBack("n1");
    put(copy, "a.txt", "three\n");
    // Undo waits for the second round, and takes out that one.
    const both = await Promise.all([bringBack("n1"), takeBack("n1")]);
    assert.equal(both.length, 2);
    assert.equal(fs.readFileSync(path.join(app, "a.txt"), "utf8"), "two\n");
    assert.deepEqual((await listCopies(app)).copies.map((row) => [row.files, row.canUndo]), [[["app/a.txt"], false]]);
    fs.symlinkSync(app, path.join(copy, "link"), "junction");
    await discardCopy("n1");
    assert.ok(!fs.existsSync(path.dirname(copy)) && !isTrusted(copy));
    assert.equal(fs.readFileSync(path.join(app, "a.txt"), "utf8"), "two\n", "the project behind the link is whole");
    assert.equal(git(root, "worktree", "list").trim().split("\n").length, 1);
  });

  it("does not run a file watcher that the repository names", async () => {
    const root = repo("watcher");
    await gitAction("init", { root });
    const mark = path.join(dir, "ran");
    git(root, "config", "core.fsmonitor", `echo hi > "${mark.replaceAll("\\", "/")}"; false`);
    await gitStatus(root);
    assert.ok(!fs.existsSync(mark));
  });

  it("checks names before Git sees them", () => {
    assert.equal(branchName(" feature/a-b_1.2 "), "feature/a-b_1.2");
    for (const name of ["-D", "--upload-pack=x", "a b", "a..b", "a.lock", "/a", "a/", "HEAD", "@", "a:b", "a~1", "a\\b", "", "x@{1}", 3]) assert.throws(() => branchName(name), /branch name/, String(name));
    assert.equal(publicUrl("https://user:secret@github.com/a/b.git"), "https://github.com/a/b.git");
    for (const url of ["https://user:p@ss@host.test/r.git", "https://user:pa/ss@host.test/r.git", "https://user:12/34@host.test/r.git", "https://token@host.test/r.git"]) assert.equal(publicUrl(url), "https://host.test/r.git");
    for (const url of ["https://host.test:8443/a@b/r.git", "https://host.test/a@b"]) assert.equal(publicUrl(url), url);
    for (const url of ["https://x:y@github.com/a/b.git", "git@github.com:a/b.git", "ssh://git@github.com/a/b"]) assert.equal(webUrl(url), "https://github.com/a/b");
    for (const url of ["C:\\repos\\a", "/srv/git/a.git", "javascript:alert(1)//x"]) assert.ok(!webUrl(url)?.includes("script"), url);
    assert.equal(webUrl("C:\\repos\\a"), undefined);
  });

  it("reads status rows, hunks and draws the graph", () => {
    const text = ["# branch.oid abc", "# branch.head main", "# branch.upstream origin/main", "# branch.ab +2 -1", "# stash 3", "2 R. N... 1 1 1 a b R100 new name.txt", "old name.txt", "1 .D N... 1 1 0 a b gone.txt", "u UU N... 1 1 1 1 a b c both.txt", "? loose.txt", ""].join("\0");
    const status = parseStatus(text);
    assert.deepEqual([status.ahead, status.behind, status.stashes], [2, 1, 3]);
    assert.deepEqual(status.staged, [{ path: "new name.txt", from: "old name.txt", state: "renamed" }]);
    assert.deepEqual(names([...status.changes, ...status.conflicts]), ["conflict both.txt", "deleted gone.txt", "untracked loose.txt"]);
    assert.deepEqual(parseHunks("@@ -3,2 +2,0 @@\n@@ -9 +8 @@ fn\n@@ -0,0 +1,3 @@"), [{ kind: "removed", from: 2, to: 2 }, { kind: "changed", from: 8, to: 8 }, { kind: "added", from: 1, to: 3 }]);
    const row = (hash: string, ...parents: string[]) => ({ hash, parents, author: "", when: "", refs: [], subject: "" });
    const drawn = graph([row("m", "a", "b"), row("b", "r"), row("a", "r"), row("r")]);
    assert.deepEqual(drawn.map((one) => one.lane), [0, 1, 0, 0]);
    assert.deepEqual(drawn[0].lines, [[0, 0], [0, 1]]);
    assert.deepEqual(drawn[2].lines, [[1, 0], [0, 0]]);
    assert.deepEqual(drawn[3].lines, []);
  });
});
