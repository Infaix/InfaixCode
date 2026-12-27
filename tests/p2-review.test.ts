// Bugs found by the review of 27 December 2026. Each of these failed before its fix.
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createToolHost } from "../packages/runtime/src/tools.ts";
import { likeBefore } from "../packages/runtime/src/edit-text.ts";
import { isHardlineCommand, redactDeep, redactSecrets } from "../packages/security/src/index.ts";
import { restoreCode, writeBlob } from "../packages/store/src/checkpoints.ts";
import { openDb } from "../packages/store/src/index.ts";
import { expandArguments } from "../apps/engine/src/commands.ts";
import { acquireLock, releaseLock } from "../apps/engine/src/discovery.ts";
import { mentionProjectFiles } from "../apps/engine/src/files.ts";
import { moveFile } from "../apps/engine/src/search.ts";
import { parseSettingsFile, parseYamlSubset } from "../apps/engine/src/settings.ts";
import { parseSubagentFile } from "../apps/engine/src/subagents.ts";
import { openaiBody, testAccount } from "../apps/gate/src/providers.ts";
import { endDictation } from "../apps/updater/src/release.ts";
import { isWindows } from "../packages/platform/src/process.ts";

let dir = "";
let root = "";
const home = process.env.INFAIX_HOME;
before(() => {
  dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "ix-review-")));
  root = path.join(dir, "project");
  fs.mkdirSync(root);
  process.env.INFAIX_HOME = path.join(dir, "home");
  fs.mkdirSync(path.join(dir, "home", "run"), { recursive: true });
});
after(() => {
  if (home === undefined) delete process.env.INFAIX_HOME;
  else process.env.INFAIX_HOME = home;
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

const host = (more: object = {}) => createToolHost({ projectRoot: root, sessionId: "s", agentId: "a", mode: "accept-edits", policy: { allow: ["bash"] }, signal: new AbortController().signal, emit: () => {}, ...more } as any);
const put = (name: string, text: string | Buffer) => fs.writeFileSync(path.join(root, name), text);
const get = (name: string) => fs.readFileSync(path.join(root, name));
let n = 0;
const use = (tools: ReturnType<typeof host>, name: string, args: object) => tools.run({ id: `c${++n}`, name, arguments: args as Record<string, unknown> });

describe("changing files", () => {
  it("refuses to change a file in another encoding instead of damaging it", async () => {
    const old = Buffer.from("first\ncaf\xe9\n", "latin1");
    put("old.txt", old);
    const tools = host();
    for (const [name, args] of [["edit", { path: "old.txt", oldString: "first", newString: "1st" }], ["multi_edit", { path: "old.txt", edits: [{ old_string: "first", new_string: "1st" }] }]] as const) {
      const done = await use(tools, name, args);
      assert.ok(!done.ok && /UTF-8/.test(done.output), done.output);
    }
    assert.deepEqual(get("old.txt"), old);
  });

  it("does not replace a whole file that was read only in part", async () => {
    const lines = Array.from({ length: 1000 }, (_, i) => `line ${i + 1}`).join("\n");
    put("long.txt", lines);
    const tools = host();
    await use(tools, "read", { path: "long.txt" });
    const first = await use(tools, "write", { path: "long.txt", content: "short" });
    assert.ok(!first.ok && /only up to line 400/.test(first.output), first.output);
    assert.equal(get("long.txt").toString(), lines);
    await use(tools, "read", { path: "long.txt", offset: 700 });
    assert.equal((await use(tools, "write", { path: "long.txt", content: "short" })).ok, false, "a part in the middle is missing");
    await use(tools, "read", { path: "long.txt", offset: 401, limit: 2000 });
    assert.equal((await use(tools, "write", { path: "long.txt", content: "short" })).ok, true);
    assert.equal((await use(tools, "write", { path: "long.txt", content: "again" })).ok, true, "it knows what it wrote");
  });

  it("counts only what reached a model with little room", async () => {
    put("wide.txt", Array.from({ length: 300 }, (_, i) => `${i} ${"x".repeat(80)}`).join("\n"));
    const tools = host({ outputMax: () => 8_000 });
    await use(tools, "read", { path: "wide.txt" });
    assert.equal((await use(tools, "write", { path: "wide.txt", content: "short" })).ok, false);
    for (const offset of [1, 91, 181, 271]) await use(tools, "read", { path: "wide.txt", offset, limit: 90 });
    assert.equal((await use(tools, "write", { path: "wide.txt", content: "short" })).ok, true);
  });

  it("keeps line endings and the byte order mark when a file is replaced", () => {
    assert.equal(likeBefore("a\r\nb\r\n", "x\ny\n"), "x\r\ny\r\n");
    assert.equal(likeBefore("\ufeffa\n", "x\n"), "\ufeffx\n");
    assert.equal(likeBefore("a\r\nb\n", "x\ny"), "x\ny");
  });

  it("makes a copy at the next try when the first copy failed", async () => {
    put("safe.txt", "one");
    let tries = 0;
    const tools = host({ beforeMutation: async () => { if (++tries === 1) throw new Error("disk full"); } });
    await use(tools, "edit", { path: "safe.txt", oldString: "one", newString: "two" }).catch(() => undefined);
    await use(tools, "edit", { path: "safe.txt", oldString: "one", newString: "two" });
    assert.equal(tries, 2);
  });

  it("restores only whole copies, and writes a cut-off one again", () => {
    const blobs = path.join(dir, "blobs");
    put("a.txt", "all of it");
    const { blobSha } = writeBlob(blobs, path.join(root, "a.txt"));
    fs.writeFileSync(path.join(blobs, blobSha!), "all");
    writeBlob(blobs, path.join(root, "a.txt"));
    assert.equal(fs.readFileSync(path.join(blobs, blobSha!), "utf8"), "all of it");
    assert.deepEqual(fs.readdirSync(blobs), [blobSha]);
    const db = openDb();
    db.exec("PRAGMA foreign_keys = OFF");
    db.prepare("INSERT INTO checkpoints (id, session_id, event_id, created_at, bash_after) VALUES ('c1', 's1', 'e1', 'now', 0)").run();
    const row = db.prepare("INSERT INTO checkpoint_files (checkpoint_id, path, blob_sha, existed) VALUES ('c1', ?, ?, 1)");
    const [good, odd] = [path.join(root, "a.txt"), path.join(root, "..notes.md")];
    row.run(good, blobSha);
    row.run(odd, blobSha);
    fs.writeFileSync(odd, "new");
    assert.equal(restoreCode(db, blobs, "c1", root).restored.length, 2);
    assert.equal(fs.readFileSync(odd, "utf8"), "all of it");
    fs.writeFileSync(path.join(blobs, blobSha!), "all");
    put("a.txt", "mine");
    const after = restoreCode(db, blobs, "c1", root);
    assert.deepEqual([after.restored, after.damaged.length, get("a.txt").toString()], [[], 2, "mine"]);
    db.close();
  });
});

describe("commands", () => {
  it("does not wait for a program that a command left running", { timeout: 30_000 }, async () => {
    put("leave.mjs", `import { spawn } from "node:child_process"; spawn(process.execPath, ["-e", "setTimeout(() => {}, 5000)"], { stdio: "inherit", detached: true }).unref(); console.log("started");`);
    const from = Date.now();
    const done = await use(host(), "bash", { command: "node leave.mjs", timeoutMs: 25_000 });
    assert.ok(Date.now() - from < 4_500, `${Date.now() - from} ms`);
    assert.ok(done.ok && /started[\s\S]*still running/.test(done.output), done.output);
  });

  it("puts what you typed into a command as you typed it", () => {
    assert.equal(expandArguments("[$ARGUMENTS] [$1] [$2]", "the user's login"), "[the user's login] [the] [user's]");
    assert.equal(expandArguments("$ARGUMENTS|$1", "$& $' $2"), "$& $' $2|$&");
    assert.equal(expandArguments("$1|$2", '"a b" c'), "a b|c");
  });

  it("never deletes the home folder, however it is written", () => {
    const own = os.homedir();
    for (const command of [`rm -rf ${own}`, `rm -rf "${own}/"`, `rm -rf ${own}/*`, `Remove-Item -Recurse -Force ${own}`, `rm -rf ${path.dirname(own)}`, "format /q C:", "format C:"]) assert.ok(isHardlineCommand(command), command);
    for (const command of [`rm -rf ${path.join(own, "project", "build")}`, "git log --format=%h", "rm -rf ./dist"]) assert.equal(isHardlineCommand(command), undefined, command);
  });
});

describe("secrets in stored text", () => {
  it("hides keys as settings files write them, and leaves code alone", () => {
    for (const text of ["OPENAI_API_KEY=abcd1234efgh", "export MY_SECRET='abcd1234efgh'", `GITHUB_TOKEN=ghs_${"a1".repeat(12)}`]) assert.ok(!/abcd1234|ghs_/.test(redactSecrets(text)), text);
    for (const text of ["const API_TOKEN = readToken();", "MAX_TOKENS=32000"]) assert.equal(redactSecrets(text), text);
  });
  it("a secret at the end of a quoted text does not break the message", () => {
    const value = { text: 'say "token=abcdefgh" now', list: ["password=hunter2222\\"], n: 1 };
    assert.deepEqual(redactDeep(value), { text: 'say "[REDACTED]" now', list: ["[REDACTED]"], n: 1 });
  });
});

describe("settings, agents and files", () => {
  it("reads YAML with # in quotes, maps in lists, and files from Notepad", () => {
    const text = ['command: "git log --format=%h #%s" # why', "url: http://x/#top", "hooks:", "  PreToolUse:", "    - command: echo hi", "      matcher: write", "    - command: echo two", "allow:", "  - read", "  - 'bash: a'"].join("\r\n");
    assert.deepEqual(parseYamlSubset(`\ufeff${text}`), { command: "git log --format=%h #%s", url: "http://x/#top", hooks: { PreToolUse: [{ command: "echo hi", matcher: "write" }, { command: "echo two" }] }, allow: ["read", "bash: a"] });
    const file = path.join(dir, "settings.json");
    fs.writeFileSync(file, "\ufeff{}");
    assert.ok(parseSettingsFile(file));
  });
  it("takes a description with a comma", () => {
    const file = path.join(dir, "helper.md");
    fs.writeFileSync(file, "---\nname: helper\ndescription: Reviews diffs, finds bugs\ntools: read, grep\n---\nGo.");
    const agent = parseSubagentFile(file, "user");
    assert.deepEqual([agent.description, agent.tools], ["Reviews diffs, finds bugs", ["read", "grep"]]);
  });
  it("finds names without walking through build folders", () => {
    fs.mkdirSync(path.join(root, "target", "deep"), { recursive: true });
    put("target/deep/needle.txt", "x");
    put("needle.md", "x");
    assert.deepEqual(mentionProjectFiles(root, "needle"), ["needle.md"]);
    assert.deepEqual(mentionProjectFiles(root, "target/deep"), ["target/deep/needle.txt"]);
  });
  it("renames only capitals of the same file", () => {
    put("case.txt", "x");
    moveFile(root, "case.txt", "Case.txt");
    assert.ok(fs.readdirSync(root).includes("Case.txt"));
    put("other.txt", "y");
    assert.throws(() => moveFile(root, "other.txt", "needle.md"), /already there/);
  });
  it("a second engine waits for one that is still starting, and leaves its lock", () => {
    const lock = path.join(dir, "home", "run", "engine.lock");
    assert.equal(acquireLock().acquired, true);
    const file = fs.readdirSync(path.join(dir, "home", "run")).map((name) => path.join(dir, "home", "run", name)).find((name) => fs.readFileSync(name, "utf8") === String(process.pid)) ?? lock;
    fs.writeFileSync(file, String(process.ppid));
    assert.deepEqual(acquireLock(), { acquired: false, alreadyRunning: true });
    releaseLock();
    assert.ok(fs.existsSync(file), "it belongs to the other one");
    fs.utimesSync(file, new Date(0), new Date(0));
    assert.equal(acquireLock().acquired, true, "after a crash the number can belong to any program");
    releaseLock();
    assert.ok(!fs.existsSync(file));
  });
});

describe("providers and updates", () => {
  it("asks OpenAI in the words its newer models take", () => {
    assert.deepEqual(openaiBody({ model: "gpt-5.1", max_tokens: 9, temperature: 0.2 }), { model: "gpt-5.1", max_completion_tokens: 9 });
    assert.deepEqual(openaiBody({ model: "gpt-4.1", max_tokens: 9, temperature: 0.2 }), { model: "gpt-4.1", max_completion_tokens: 9, temperature: 0.2 });
  });
  it("says so when a server is not there", async () => {
    const test = await testAccount("openai-compatible", { baseUrl: "http://127.0.0.1:9/v1" } as any);
    assert.ok(!test.ok && /could not be reached/.test(test.detail ?? ""), JSON.stringify(test));
  });
  it("asks dictation to end before the program is replaced", { skip: !isWindows() }, async () => {
    fs.writeFileSync(path.join(dir, "home", "run", "dictation.json"), JSON.stringify({ pid: process.pid, exe: path.join(dir, "app", "InfaixCode.exe") }));
    assert.equal(await endDictation(path.join(dir, "app")), false, "it is still there after eight seconds");
    assert.ok(fs.existsSync(path.join(dir, "home", "run", "dictation.stop")));
  });
});
