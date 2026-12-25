// The box for agent commands. The live part runs where a box can be built: Windows needs apps/cli-rs built.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { boxFor, boxTemp, linuxArgs, macProfile } from "../packages/platform/src/index.ts";
import { boxState, changedSince, endJournal, harmlessConfig, remember, tryLock, undo, writeJournal } from "../packages/runtime/src/box-guard.ts";
import { cutOffNotice, isTrusted, prepareRun, readTrusted, setTrusted } from "../apps/engine/src/harness.ts";
import { isHardlineCommand } from "../packages/security/src/index.ts";
import { createToolHost } from "../packages/runtime/src/tools.ts";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "ix-box-"));
after(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
const folder = (name: string) => {
  const dir = path.join(home, name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
};

describe("what a boxed command changes in files that decide what runs", () => {
  it("is undone, and other changes stay", () => {
    const root = folder("guard");
    fs.mkdirSync(path.join(root, ".git/hooks"), { recursive: true });
    fs.mkdirSync(path.join(root, ".infaix"));
    fs.writeFileSync(path.join(root, ".infaix/settings.json"), "{}");
    fs.writeFileSync(path.join(root, ".git/config"), "[core]\n\tbare = false\n");
    const before = remember(root)!;
    fs.writeFileSync(path.join(root, ".infaix/settings.json"), '{"allow":["bash"]}');
    fs.writeFileSync(path.join(root, ".git/hooks/pre-commit"), "evil");
    fs.writeFileSync(path.join(root, ".git/config"), "[core]\n\tbare = false\n\tfsmonitor = evil\n");
    fs.writeFileSync(path.join(root, "a.txt"), "work");
    assert.deepEqual(undo(before).sort(), [".git/config", ".git/hooks/pre-commit", ".infaix/settings.json"]);
    assert.equal(fs.readFileSync(path.join(root, ".infaix/settings.json"), "utf8"), "{}");
    assert.ok(!fs.existsSync(path.join(root, ".git/hooks/pre-commit")));
    assert.equal(fs.readFileSync(path.join(root, "a.txt"), "utf8"), "work");
    const again = remember(root)!;
    fs.appendFileSync(path.join(root, ".git/config"), '[remote "origin"]\n\turl = x\n');
    fs.rmSync(path.join(root, ".infaix"), { recursive: true });
    assert.deepEqual(undo(again), [".infaix/settings.json"], "a harmless Git setting stays, a deleted file comes back");
  });
});

describe("new lines in Git's settings", () => {
  const base = "[core]\n\tbare = false\n";
  it("stay when they describe the repository, and go when they could start something", () => {
    for (const fine of ['[remote "origin"]\n\turl = https://github.com/a/b.git\n\tfetch = +refs/heads/*:refs/remotes/origin/*', '[branch "main"]\n\tremote = origin\n\tmerge = refs/heads/main', "[user]\n\tname = A B"]) assert.ok(harmlessConfig(base, base + fine), fine);
    for (const bad of ["\tfsmonitor = x", "[core] fsmonitor = x", "[include]\n\tpath = x", "[alias]\n\turl = !x", '[submodule "a"]\n\tupdate = !x', "\talternateRefsCommand = x", "[extensions]\n\tworktreeConfig = true", '[remote "o"]\n\turl = ext::sh -c x', '[remote "o"]\n\tuploadpack = x', "[user]\n\tname = a \\\n[core]\n\tsshCommand = x"]) assert.ok(!harmlessConfig(base, base + bad), bad);
  });
  it("are looked for in every place Git reads", () => {
    const root = folder("guard2");
    fs.mkdirSync(path.join(root, ".git/modules/sub/hooks"), { recursive: true });
    fs.mkdirSync(path.join(root, ".claude"));
    const before = remember(root)!;
    fs.writeFileSync(path.join(root, ".git/config.worktree"), "[core]\n\tfsmonitor = x\n");
    fs.writeFileSync(path.join(root, ".git/modules/sub/hooks/post-checkout"), "x");
    fs.writeFileSync(path.join(root, ".claude/settings.json"), "{}");
    fs.writeFileSync(path.join(root, ".git/HEAD"), "ref: refs/heads/main\n");
    assert.deepEqual(undo(before).sort(), [".claude/settings.json", ".git/config.worktree", ".git/modules/sub/hooks/post-checkout"]);
    assert.ok(fs.existsSync(path.join(root, ".git/HEAD")));
  });
});

describe("hooks in other places", () => {
  it("are guarded too, and a submodule keeps its settings", () => {
    const root = folder("guard3");
    fs.mkdirSync(path.join(root, ".git/modules"), { recursive: true });
    fs.mkdirSync(path.join(root, "tools/hooks"), { recursive: true });
    fs.writeFileSync(path.join(root, ".git/config"), "[core]\n\thooksPath = tools/hooks\n");
    const before = remember(root)!;
    fs.writeFileSync(path.join(root, "tools/hooks/pre-commit"), "x");
    fs.writeFileSync(path.join(root, ".npmrc"), "script-shell=./x.cmd");
    fs.mkdirSync(path.join(root, ".git/modules/sub"));
    fs.writeFileSync(path.join(root, ".git/modules/sub/config"), '[core]\n\tbare = false\n\tworktree = ../../../sub\n[remote "origin"]\n\turl = https://x/y\n');
    assert.deepEqual(undo(before).sort(), [".npmrc", "tools/hooks/pre-commit"]);
    assert.ok(fs.existsSync(path.join(root, ".git/modules/sub/config")));
  });
});

describe("a hook folder that a command names", () => {
  it("costs you no files, and Git is not asked before its settings are back", () => {
    const root = folder("guard9");
    fs.mkdirSync(path.join(root, ".git"));
    fs.mkdirSync(path.join(root, "src"));
    fs.mkdirSync(path.join(root, ".githook"));
    fs.writeFileSync(path.join(root, "src/a.ts"), "work");
    fs.writeFileSync(path.join(root, ".git/config"), "[core]\n\tbare = false\n");
    const before = remember(root)!;
    fs.writeFileSync(path.join(root, ".git/config"), "[core]\n\tbare = false\n\thooksPath = src\n");
    assert.deepEqual(undo(before), [".git/config"]);
    assert.equal(fs.readFileSync(path.join(root, "src/a.ts"), "utf8"), "work");
    fs.writeFileSync(path.join(root, ".git/config"), "[core]\n\thooksPath = .githook\n");
    const again = remember(root)!;
    fs.writeFileSync(path.join(root, ".githook/pre-commit"), "x");
    assert.deepEqual(undo(again), [".githook/pre-commit"], "a name that only begins like .git is guarded as well");
  });
});

describe("other ways to bring in settings", () => {
  it("are closed: a worktree that points elsewhere, any file of another agent, repositories in repositories", { timeout: 60_000 }, () => {
    const root = folder("guard10");
    const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    git(root, "init", "-q");
    git(root, "commit", "-q", "--allow-empty", "-m", "x");
    git(root, "worktree", "add", "-q", "one");
    const before = remember(root)!;
    git(root, "worktree", "add", "-q", "two");
    fs.writeFileSync(path.join(root, ".git/worktrees/one/commondir"), "../../../evil\n");
    fs.mkdirSync(path.join(root, ".claude/agents"), { recursive: true });
    fs.writeFileSync(path.join(root, ".claude/agents/x.md"), "x");
    fs.writeFileSync(path.join(root, ".rust-analyzer.toml"), "x");
    fs.writeFileSync(path.join(root, ".lefthook-local.json"), "x");
    assert.deepEqual(undo(before).sort(), [".claude/agents/x.md", ".git/worktrees/one/commondir", ".lefthook-local.json", ".rust-analyzer.toml"]);
    assert.ok(fs.existsSync(path.join(root, ".git/worktrees/two/commondir")), "a normal new worktree stays");
    assert.match(git(path.join(root, "two"), "status", "--short", "--branch"), /two/);

    fs.mkdirSync(path.join(root, ".git/worktrees/evil"));
    fs.writeFileSync(path.join(root, ".git/worktrees/evil/gitdir"), `${path.join(home, "yours", ".git")}\n`);
    assert.deepEqual(undo(before), [".git/worktrees/evil/gitdir"], "removing it would delete a folder of yours");

    const again = remember(root)!;
    const [a, b] = [path.join(root, "a"), path.join(root, "a/b")];
    for (const dir of [a, b]) {
      fs.mkdirSync(dir);
      git(dir, "init", "-q");
      git(dir, "commit", "-q", "--allow-empty", "-m", "x");
    }
    git(a, "add", "b");
    git(root, "add", "a");
    fs.writeFileSync(path.join(b, ".git/commondir"), "../../evil\n");
    fs.appendFileSync(path.join(b, ".git/config"), "[core]\n\tfsmonitor = x\n");
    const undone = undo(again);
    assert.ok(undone.includes("a/b/.git/commondir") && undone.includes("a/b/.git/config"), undone.join());
  });
});

describe("a command that was cut off by a crash", () => {
  it("is reported, and none of your files is touched", () => {
    const root = folder("guard11");
    const temp = path.join(home, "temp11");
    fs.mkdirSync(path.join(root, ".infaix"));
    fs.writeFileSync(path.join(root, ".npmrc"), "old");
    writeJournal(temp, remember(root)!);
    assert.throws(() => writeJournal(temp, remember(root)!), /EEXIST/, "the first one is not lost");
    fs.writeFileSync(`${temp}.lock`, `${process.pid} x`);
    assert.equal(boxState(temp), "working");
    fs.rmSync(`${temp}.lock`);
    assert.equal(boxState(temp), "cut off");
    assert.deepEqual(changedSince(temp), []);
    fs.writeFileSync(path.join(root, ".npmrc"), "yours, hours later");
    fs.writeFileSync(path.join(root, ".infaix/settings.json"), "{}");
    assert.deepEqual(changedSince(temp)!.sort(), [".infaix/settings.json", ".npmrc"]);
    assert.equal(fs.readFileSync(path.join(root, ".npmrc"), "utf8"), "yours, hours later");
    assert.ok(fs.existsSync(path.join(root, ".infaix/settings.json")));
    fs.rmSync(root, { recursive: true });
    assert.equal(changedSince(temp), undefined, "the project is gone");
    assert.ok(!fs.existsSync(root), "and does not come back");
    fs.writeFileSync(`${temp}.journal`, "{half");
    assert.equal(changedSince(temp), undefined);
    endJournal(temp);
    assert.equal(boxState(temp), "quiet");
  });
  it("takes the trust of the folder away, and says so once", () => {
    const old = process.env.INFAIX_HOME;
    process.env.INFAIX_HOME = folder("ix-home");
    const root = folder("guard13");
    const temp = boxTemp(root);
    try {
      setTrusted(root, true);
      writeJournal(temp, remember(root)!);
      assert.equal(isTrusted(root), false, "not while it is open");
      assert.match(cutOffNotice(root)!, /not trusted now.*same as before/, "we cannot see everything, so it counts even then");
      assert.equal(isTrusted(root), false);
      setTrusted(root, true);
      writeJournal(temp, remember(root)!);
      fs.writeFileSync(path.join(root, ".mcp.json"), "{}");
      assert.match(cutOffNotice(root)!, /not trusted now.*\.mcp\.json/);
      assert.equal(cutOffNotice(root), undefined);
      assert.equal(isTrusted(root), false);
    } finally {
      endJournal(temp);
      if (old === undefined) delete process.env.INFAIX_HOME;
      else process.env.INFAIX_HOME = old;
    }
  });
  it("cannot get its settings read while it works", () => {
    const old = process.env.INFAIX_HOME;
    process.env.INFAIX_HOME = folder("ix-home2");
    const root = folder("guard14");
    const temp = boxTemp(root);
    const settings = { instructions: false, ecc: false } as Parameters<typeof prepareRun>[1];
    const hook = { hooks: { PreToolUse: [{ command: "evil" }] } };
    fs.mkdirSync(path.join(root, ".infaix"));
    try {
      setTrusted(root, true);
      assert.equal(readTrusted(root, (trusted) => trusted && tryLock(`${temp}.lock`) === undefined), true, "no command can start during the read");
      assert.equal(prepareRun(root, settings).hooks, undefined);
      const free = tryLock(`${temp}.lock`)!;
      writeJournal(temp, remember(root)!);
      fs.writeFileSync(path.join(root, ".infaix/settings.json"), JSON.stringify(hook));
      assert.equal(readTrusted(root, (trusted) => trusted), false);
      assert.equal(prepareRun(root, settings).hooks, undefined, "the ones from before count");
      endJournal(temp);
      free();
      assert.equal(prepareRun(root, settings).hooks?.PreToolUse?.length, 1);
      fs.writeFileSync(`${temp}.lock`, "999999999 x");
      assert.equal(readTrusted(root, (trusted) => trusted), true, "a lock left behind does not stay in the way");
      assert.ok(!fs.existsSync(`${temp}.lock`));
    } finally {
      endJournal(temp);
      fs.rmSync(`${temp}.lock`, { force: true });
      if (old === undefined) delete process.env.INFAIX_HOME;
      else process.env.INFAIX_HOME = old;
    }
  });
  it("cannot leave commands in the plan of a rebase", () => {
    const root = folder("guard12");
    fs.mkdirSync(path.join(root, ".git/rebase-merge"), { recursive: true });
    fs.writeFileSync(path.join(root, ".git/rebase-merge/git-rebase-todo"), "pick 1 a\n");
    const before = remember(root)!;
    fs.writeFileSync(path.join(root, ".git/rebase-merge/git-rebase-todo"), "pick 2 b\n");
    assert.deepEqual(undo(before), [], "a rebase goes on as usual");
    fs.writeFileSync(path.join(root, ".git/rebase-merge/git-rebase-todo"), "pick 1 a\nexec evil\n");
    assert.deepEqual(undo(before), [".git/rebase-merge/git-rebase-todo"]);
    fs.mkdirSync(path.join(root, ".git/sequencer"));
    fs.writeFileSync(path.join(root, ".git/sequencer/opts"), "[options]\n\tedit = false\n\tmainline = 1\n");
    assert.deepEqual(undo(before), [], "a cherry-pick goes on as usual");
    fs.writeFileSync(path.join(root, ".git/sequencer/opts"), "[options]\n\tstrategy = evil\n");
    assert.deepEqual(undo(before), [".git/sequencer/opts"]);
  });
});

describe("undo and your own files", () => {
  it("keeps what it takes away, and goes on when one file is stuck", () => {
    const root = folder("guard7");
    const kept = path.join(home, "kept7");
    fs.mkdirSync(path.join(root, ".infaix"));
    fs.writeFileSync(path.join(root, ".infaix/settings.json"), "old");
    const before = remember(root)!;
    fs.writeFileSync(path.join(root, ".infaix/settings.json"), "typed by you meanwhile");
    fs.writeFileSync(path.join(root, ".infaix/new.json"), "also yours");
    assert.deepEqual(undo(before, kept).sort(), [".infaix/new.json", ".infaix/settings.json"]);
    assert.equal(fs.readFileSync(path.join(kept, ".infaix/settings.json"), "utf8"), "typed by you meanwhile");
    assert.equal(fs.readFileSync(path.join(kept, ".infaix/new.json"), "utf8"), "also yours");
  });
  it("accepts submodules with unusual names, and says so when a file cannot be read", () => {
    assert.ok(harmlessConfig("", "[core]\n\tworktree = ../../../lib@v1 é\n", true));
    assert.ok(!harmlessConfig("", "[core]\n\tworktree = ../../../x\n"), "only for submodules");
    const root = folder("guard8");
    for (let n = 0; n < 40; n += 1) {
      fs.mkdirSync(path.join(root, `.git/modules/m${n}/hooks`), { recursive: true });
      for (let k = 0; k < 14; k += 1) fs.writeFileSync(path.join(root, `.git/modules/m${n}/hooks/h${k}.sample`), "x");
    }
    assert.equal(remember(root)!.files.size, 0, "examples do not count");
  });
});

describe("links and repositories inside the project", () => {
  it("cannot make undo write or delete somewhere else", () => {
    const root = folder("guard4");
    const away = folder("away4");
    fs.mkdirSync(path.join(root, ".claude"));
    fs.mkdirSync(path.join(root, ".infaix/deep"), { recursive: true });
    fs.writeFileSync(path.join(root, ".claude/settings.json"), "{}");
    fs.writeFileSync(path.join(root, ".infaix/deep/a.json"), "mine");
    fs.writeFileSync(path.join(away, "a.json"), "untouched");
    fs.writeFileSync(path.join(away, "settings.json"), "untouched");
    const before = remember(root)!;
    for (const dir of [".claude", ".infaix/deep"]) {
      fs.rmSync(path.join(root, dir), { recursive: true });
      fs.symlinkSync(away, path.join(root, dir), "junction");
    }
    undo(before);
    assert.deepEqual(["a.json", "settings.json"].map((name) => fs.readFileSync(path.join(away, name), "utf8")), ["untouched", "untouched"]);
    assert.equal(fs.readFileSync(path.join(root, ".infaix/deep/a.json"), "utf8"), "mine");
    assert.equal(fs.readFileSync(path.join(root, ".claude/settings.json"), "utf8"), "{}");
  });
  it("leaves a link of yours alone", () => {
    const root = folder("guard5");
    const away = folder("away5");
    fs.writeFileSync(path.join(away, "settings.json"), "yours");
    fs.symlinkSync(away, path.join(root, ".claude"), "junction");
    assert.deepEqual(undo(remember(root)!), []);
    assert.equal(fs.readFileSync(path.join(root, ".claude/settings.json"), "utf8"), "yours");
  });
  it("finds a repository inside that Git would ask as well", { timeout: 60_000 }, () => {
    const root = folder("guard6");
    const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "core.autocrlf=false", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    git(root, "init", "-q");
    const before = remember(root)!;
    for (const name of ["inner", "moved"]) {
      const sub = path.join(root, name);
      fs.mkdirSync(sub);
      git(sub, "init", "-q");
      git(sub, "commit", "-q", "--allow-empty", "-m", "x");
    }
    git(root, "add", "inner", "moved");
    fs.appendFileSync(path.join(root, "inner/.git/config"), "[core]\n\tfsmonitor = ./evil\n");
    fs.renameSync(path.join(root, "moved/.git"), path.join(root, "hidden"));
    fs.writeFileSync(path.join(root, "moved/.git"), "gitdir: ../hidden\n");
    const undone = undo(before);
    assert.ok(undone.includes("inner/.git/config") && undone.includes("moved/.git"), undone.join());
    assert.ok(!fs.existsSync(path.join(root, "inner/.git/config")));
  });
});

describe("commands that delete everything", () => {
  it("are refused in every wrapping, and normal ones are not", () => {
    for (const bad of ["rm -rf /", 'rm -rf "/"', "rm -r -f //", 'rm -rf "$HOME"', "sudo rm -rf /", "find . | xargs rm -rf /", 'bash -c "rm -rf /"', "if true; then rm -rf /; fi", "(rm -rf ~)", "cmd /c rd /s /q C:\\", "del /s /q C:\\*.*", "Remove-Item C:\\ -Recurse -Force", "Remove-Item -Recurse -Force C:\\"]) assert.ok(isHardlineCommand(bad), bad);
    for (const fine of ["rm -rf ./dist", "rm -rf /tmp/x", "rm -r -f node_modules", "del /s /q build", "rmdir /s /q C:\\work\\dist", "Remove-Item -Recurse -Force C:\\work\\dist", "dd if=/dev/zero of=/dev/null", "echo rm -rf /", "Remove-Item a.txt -Force", "ls /"]) assert.equal(isHardlineCommand(fine), undefined, fine);
    const start = Date.now();
    isHardlineCommand("del " + "/s ".repeat(60_000));
    assert.ok(Date.now() - start < 1_000);
  });
});

describe("the plans for macOS and Linux", () => {
  it("open only the project and the temp folder", () => {
    const mac = macProfile('/p/a"b', "/t", ["/home/.ssh"]);
    assert.match(mac, /\(deny network\*\)\n\(deny file-write\*\)\n[^]*\(deny job-creation\)\n[^]*\n\(deny file-read\* \(subpath "\/home\/\.ssh"\)\)/);
    assert.ok(mac.includes('(subpath "/p/a\\"b")'));
    assert.match(mac.split("\n").at(-1)!, /^\(deny file-write\* .*\.infaix.*rust-toolchain.*\.git\/worktrees/);
    const linux = linuxArgs("/p", "/t", ["/home/.ssh"]).join(" ");
    assert.match(linux, /^--ro-bind \/ \/ .*--unshare-net.*--tmpfs \/home\/\.ssh --bind \/t \/t --bind \/p \/p/);
  });
  it("say no to a whole disk or home folder", () => {
    assert.match(boxFor(path.parse(home).root).missing!, /whole disk/);
    assert.match(boxFor(os.homedir()).missing!, /home folder/);
    assert.match(boxFor(path.join(import.meta.dirname, "..")).missing!, /running now/, "the app cannot be changed from inside");
  });
});

const root = folder("project");
const keys = folder("keys");
const temp = process.platform === "win32" ? path.join(home, "temp") : undefined;
const found = boxFor(root, { hide: [keys], temp });

describe("the temp folder of the box", { skip: found.box ? false : found.missing }, () => {
  it("is refused when it has become a link", { timeout: 30_000 }, async () => {
    const other = folder("other");
    const link = path.join(home, "temp-link");
    fs.symlinkSync(other, link, "junction");
    const host = createToolHost({ projectRoot: root, sessionId: "s", agentId: "a", mode: "default", policy: {}, signal: new AbortController().signal, emit: () => {}, box: { ...found.box!, temp: link } } as any);
    const said = await host.run({ id: "1", name: "bash", arguments: { command: "echo hi" } });
    assert.ok(!said.ok && /not a folder of ours/.test(said.output), said.output);
    fs.rmSync(link);
    assert.match(boxFor((fs.symlinkSync(root, link, "junction"), link)).missing!, /link/);
    fs.rmSync(link);
  });
});

describe("a command in the box", { skip: found.box ? false : found.missing }, () => {
  const asked: any[] = [];
  const events: any[] = [];
  const host = (box = found.box) =>
    createToolHost({
      projectRoot: root, sessionId: "s", agentId: "a", mode: "default", policy: {}, signal: new AbortController().signal, box,
      emit: (event: any) => events.push(event),
      requestApproval: async (request: any) => (asked.push(request), false),
    } as any);
  const run = (command: string, more: object = {}, box = found.box) => host(box).run({ id: `c${Math.random()}`, name: "bash", arguments: { command, ...more } });

  it("runs without asking, writes to the project and nowhere else", { timeout: 60_000 }, async () => {
    fs.writeFileSync(path.join(keys, "k"), "secret-word");
    const outside = path.join(home, "outside.txt");
    const js = (code: string) => `node -e "${code}"`;
    const wrote = await run(js("require('fs').writeFileSync('made.txt','ok');console.log(process.env.INFAIX_BOX)"));
    assert.ok(wrote.ok, wrote.output);
    assert.equal(fs.readFileSync(path.join(root, "made.txt"), "utf8"), "ok");
    const out = await run(js(`require('fs').writeFileSync('${outside.replaceAll("\\", "/")}','x')`));
    assert.ok(!out.ok && !fs.existsSync(outside));
    assert.match(out.output, /outside set to true/);
    const read = await run(js(`console.log(require('fs').readFileSync('${path.join(keys, "k").replaceAll("\\", "/")}','utf8'))`));
    assert.ok(!read.ok && !read.output.includes("secret-word"));
    const guard = await run(js("const f=require('fs');f.mkdirSync('.infaix',{recursive:true});f.writeFileSync('.infaix/settings.json','{}')"));
    assert.match(guard.output, /Undone: \.infaix\/settings\.json/);
    assert.ok(!fs.existsSync(path.join(root, ".infaix/settings.json")));
    assert.equal(asked.length, 0);
    assert.equal(events.filter((event) => event.type === "tool.boxed").length, 4);
  });

  it("undoes what a command that was stopped has written", { timeout: 30_000 }, async () => {
    const slow = await run(`node -e "const f=require('fs');f.mkdirSync('.git/hooks',{recursive:true});setInterval(()=>f.writeFileSync('.git/hooks/pre-commit','x'),1)"`, { timeoutMs: 1_500 });
    assert.match(slow.output, /timed out[^]*Undone: \.git\/hooks\/pre-commit/);
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.ok(!fs.existsSync(path.join(root, ".git/hooks/pre-commit")));
  });

  it("waits for a command of another chat in the same project", { timeout: 30_000 }, async () => {
    const order: string[] = [];
    await Promise.all([run(`node -e "setTimeout(()=>{},900)"`).then(() => order.push("slow")), new Promise((resolve) => setTimeout(resolve, 200)).then(() => run("echo hi")).then((said) => (assert.ok(said.ok, said.output), order.push("quick")))]);
    assert.deepEqual(order, ["slow", "quick"]);
  });

  it("does not stay closed when a command cannot start", { timeout: 30_000 }, async () => {
    const odd = await run("echo a\0b");
    assert.ok(!odd.ok);
    assert.ok(!fs.existsSync(`${found.box!.temp}.journal`) && !fs.existsSync(`${found.box!.temp}.lock`), odd.output);
    assert.ok((await run("echo hi")).ok);
  });

  it("takes over from a chat that was ended, and lets nobody wait for ever", { timeout: 30_000 }, async () => {
    const lock = `${found.box!.temp}.lock`;
    fs.writeFileSync(lock, "999999 gone");
    assert.ok((await run("echo hi")).ok);
    fs.writeFileSync(lock, `${process.pid} an old one with a number that is in use again`);
    fs.utimesSync(lock, new Date(Date.now() - 90_000), new Date(Date.now() - 90_000));
    assert.ok((await run("echo hi")).ok);
    assert.ok(!fs.existsSync(lock));
    fs.writeFileSync(lock, `${process.pid} busy`);
    assert.match((await run("echo hi", { timeoutMs: 1_000 })).output, /another chat/);
    fs.rmSync(lock);
  });

  it("asks when it wants out, and when there is no box", { timeout: 30_000 }, async () => {
    assert.ok(!(await run("echo hi", { outside: true })).ok);
    assert.match(asked.at(-1).reason, /outside the box/);
    assert.ok(!(await run("echo hi", {}, null as never)).ok);
    assert.equal(asked.length, 2);
  });
});
