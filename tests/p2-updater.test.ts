import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { apply, backup, check, finish, stopEngine } from "../apps/updater/src/update.ts";
import type { Build } from "../apps/updater/src/update.ts";
import { killTree, spawnNode, waitFor } from "../packages/platform/src/process.ts";
import { freePort } from "./helpers.ts";

let dir = "";
let mine = "";
let theirs = "";
const exe = process.platform === "win32" ? "infaix-desktop.exe" : "infaix-desktop";
const program = () => path.join(mine, "apps/desktop-gpui/target/release", exe);
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
const put = (repo: string, file: string, text: string) => {
  fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
  fs.writeFileSync(path.join(repo, file), text);
};
const read = (file: string) => fs.readFileSync(path.join(mine, file), "utf8");
function release(files: Record<string, string>, title: string): void {
  for (const [file, text] of Object.entries(files)) put(theirs, file, text);
  git(theirs, "add", "-A");
  git(theirs, "commit", "-qm", title);
  git(theirs, "push", "-q", "origin", "main");
}
const good: Build = async (repo, manifest) => {
  if (manifest.includes("desktop")) put(repo, `apps/desktop-gpui/target/release/${exe}`, "new program");
  return { code: 0, out: "" };
};
const quiet = () => {};
const ended = (child: ChildProcess) => child.exitCode !== null || child.signalCode !== null;

/** The engine's discovery record, when it belongs to this child. */
function discovered(child: ChildProcess, file: string): { port: number; token: string } | undefined {
  try {
    const engine = JSON.parse(fs.readFileSync(file, "utf8"));
    return engine.pid === child.pid ? engine : undefined;
  } catch {
    return undefined;
  }
}

/** Kills a process tree and waits for it to end. A child that will not die is at least cut loose from this process. */
async function endEngine(child: ChildProcess): Promise<void> {
  if (ended(child)) return;
  killTree(child);
  if (await waitFor(() => ended(child), 5000, 50)) return;
  child.kill("SIGKILL");
  if (await waitFor(() => ended(child), 1000, 50)) return;
  child.unref();
}

/**
 * Waits for an engine this test started to write its discovery file. A start that fails or a process that ends
 * early is killed (with its tree) before this throws, so a failed start can never keep the test runner open.
 */
async function waitForEngine(child: ChildProcess, home: string, timeoutMs = 60_000): Promise<{ port: number; token: string }> {
  const file = path.join(home, "run", "engine.json");
  let engine: { port: number; token: string } | undefined;
  const up = await waitFor(() => ended(child) || (engine = discovered(child, file)) !== undefined, timeoutMs, 100);
  if (up && !ended(child) && engine) return engine;
  const why = ended(child) ? `the engine ended before it was ready (code ${child.exitCode ?? child.signalCode})` : `the engine did not start within ${timeoutMs} ms`;
  await endEngine(child);
  throw new Error(why);
}

describe("updater", () => {
  const before = process.env.INFAIX_HOME;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "ix-update-"));
    process.env.INFAIX_HOME = path.join(dir, "home");
    git(dir, "init", "-q", "--bare", "-b", "main", "origin.git");
    theirs = path.join(dir, "theirs");
    mine = path.join(dir, "mine");
    git(dir, "clone", "-q", "origin.git", "theirs");
    git(theirs, "checkout", "-qB", "main");
    release({ "a.txt": "one", "b.txt": "one", ".gitignore": "target/", "apps/desktop-gpui/Cargo.toml": "x" }, "first");
    git(dir, "clone", "-q", "origin.git", "mine");
    put(mine, `apps/desktop-gpui/target/release/${exe}`, "old program");
  });
  afterEach(() => {
    if (before === undefined) delete process.env.INFAIX_HOME;
    else process.env.INFAIX_HOME = before;
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it("finds new commits, updates and keeps files you edited", async () => {
    assert.equal((await check(mine)).state, "current");
    release({ "a.txt": "two" }, "second");
    put(mine, "b.txt", "my edit");
    put(mine, "notes.txt", "my file");
    const found = await check(mine);
    assert.deepEqual([found.state, found.commits.map((c) => c.title), found.localEdits], ["available", ["second"], 2]);
    const steps: string[] = [];
    await apply(mine, (step) => steps.push(step), good);
    assert.deepEqual([read("a.txt"), read("b.txt"), read("notes.txt")], ["two", "my edit", "my file"]);
    assert.equal(fs.readFileSync(program(), "utf8"), "new program");
    assert.equal(steps.at(-1), "ready");
    assert.equal((await check(mine)).state, "current");
  });

  it("refuses when the update touches a file you edited or added, or when you have your own commits", async () => {
    release({ "a.txt": "two", "new.txt": "theirs" }, "second");
    put(mine, "a.txt", "my edit");
    let found = await check(mine);
    assert.equal(found.state, "blocked");
    assert.match(found.reason!, /a\.txt/);
    assert.equal((await apply(mine, quiet, good)).state, "blocked");
    assert.equal(read("a.txt"), "my edit");
    git(mine, "checkout", "-q", "a.txt");
    put(mine, "new.txt", "mine");
    assert.match((await check(mine)).reason!, /new\.txt/);
    fs.rmSync(path.join(mine, "new.txt"));
    git(mine, "commit", "-q", "--allow-empty", "-m", "own");
    found = await check(mine);
    assert.match(found.reason!, /commits on main that GitHub does not have/);
  });

  it("puts the old version back when the new one does not build", async () => {
    const head = git(mine, "rev-parse", "HEAD");
    release({ "a.txt": "two" }, "broken");
    put(mine, "b.txt", "my edit");
    const bad: Build = async (repo) => (put(repo, `apps/desktop-gpui/target/release/${exe}`, "half built"), { code: 101, out: "error: it broke" });
    await assert.rejects(apply(mine, quiet, bad), /undone.*it broke/);
    assert.equal(git(mine, "rev-parse", "HEAD"), head);
    assert.deepEqual([read("a.txt"), read("b.txt")], ["one", "my edit"]);
    assert.equal(fs.readFileSync(program(), "utf8"), "old program");
  });

  it("keeps a program that starts even when git cannot go back", async () => {
    release({ "a.txt": "two" }, "broken");
    // You save the file the update just brought, while it builds.
    const bad: Build = async (repo) => (put(repo, "a.txt", "typed meanwhile"), { code: 101, out: "error: it broke" });
    await assert.rejects(apply(mine, quiet, bad), /it broke.*still works/);
    assert.equal(fs.readFileSync(program(), "utf8"), "old program");
    assert.equal(read("a.txt"), "typed meanwhile");
  });

  it("cleans up after an update that was cut off, and then updates", async () => {
    const head = git(mine, "rev-parse", "HEAD");
    release({ "a.txt": "two" }, "second");
    put(mine, "b.txt", "my edit");
    // The state left by a power cut while the new version was being built.
    git(mine, "fetch", "-q");
    git(mine, "merge", "-q", "--ff-only", "origin/main");
    fs.renameSync(program(), `${program()}.old`);
    const journal = { pid: 0, startedAt: Date.now(), before: head, to: git(mine, "rev-parse", "HEAD"), moved: [[program(), `${program()}.old`]] };
    put(mine, ".git/infaix-update.json", JSON.stringify(journal));
    const both = await Promise.all([check(mine), check(mine)]);
    assert.ok(both.some((found) => found.state === "available"));
    assert.equal((await check(mine)).state, "available");
    assert.deepEqual([git(mine, "rev-parse", "HEAD"), read("a.txt"), read("b.txt"), fs.readFileSync(program(), "utf8")], [head, "one", "my edit", "old program"]);
    await apply(mine, quiet, good);
    assert.deepEqual([read("a.txt"), fs.readFileSync(program(), "utf8")], ["two", "new program"]);
    assert.ok(!fs.existsSync(path.join(mine, ".git/infaix-update.json")));
  });

  it("installs one update at a time, with a working program in place all along", async () => {
    release({ "a.txt": "two" }, "second");
    const slow: Build = async (repo, manifest, line) => {
      assert.equal(fs.readFileSync(program(), "utf8"), "old program");
      assert.match((await check(repo)).reason!, /already being installed/);
      assert.equal((await apply(repo, quiet, good)).state, "blocked");
      assert.equal(read("a.txt"), "two", "the second one undid the first");
      return good(repo, manifest, line);
    };
    assert.equal((await apply(mine, quiet, slow)).state, "current");
    assert.equal(fs.readFileSync(program(), "utf8"), "new program");
  });

  it("refuses when a rename or an ignored file of yours would be lost", async () => {
    git(theirs, "mv", "b.txt", "c.txt");
    release({ "local.cfg": "theirs" }, "rename");
    put(mine, ".git/info/exclude", "local.cfg");
    put(mine, "local.cfg", "mine");
    put(mine, "b.txt", "my edit");
    const found = await check(mine);
    assert.equal(found.state, "blocked");
    assert.match(found.reason!, /b\.txt/);
    assert.match(found.reason!, /local\.cfg/);
  });

  it("does not stop an engine while an agent works", async () => {
    let answer = 409;
    const engine = http.createServer((req, res) => res.writeHead(req.url === "/v1/shutdown" ? answer : 200).end('{"service":"infaix-engine"}')).listen(0, "127.0.0.1");
    await once(engine, "listening");
    const child = spawnNode(fileURLToPath(new URL("./fixtures/idle.mjs", import.meta.url)), { stdio: "ignore" });
    try {
      put(process.env.INFAIX_HOME!, "run/engine.json", JSON.stringify({ port: (engine.address() as { port: number }).port, pid: child.pid }));
      await assert.rejects(finish("test", quiet), /still working/);
      answer = 500;
      await assert.rejects(finish("test", quiet), /did not agree/);
      assert.equal(child.exitCode, null);
    } finally {
      killTree(child);
      engine.closeAllConnections();
      engine.close();
    }
  });

  it("ends an engine too old to be asked only when told to, and never one that says an agent works", async () => {
    let answer = 404;
    const engine = http.createServer((req, res) => res.writeHead(req.url === "/v1/shutdown" ? answer : 200).end('{"service":"infaix-engine"}')).listen(0, "127.0.0.1");
    await once(engine, "listening");
    const child = spawnNode(fileURLToPath(new URL("./fixtures/idle.mjs", import.meta.url)), { stdio: "ignore" });
    try {
      put(process.env.INFAIX_HOME!, "run/engine.json", JSON.stringify({ port: (engine.address() as { port: number }).port, pid: child.pid }));
      assert.equal(await stopEngine(quiet), "old");
      answer = 409;
      assert.equal(await stopEngine(quiet, true), "working");
      answer = 500;
      assert.equal(await stopEngine(quiet, true), "refused");
      assert.equal(child.exitCode ?? child.signalCode, null);
      answer = 404;
      assert.equal(await stopEngine(quiet, true), "stopped");
      assert.ok(await waitFor(() => child.exitCode !== null || child.signalCode !== null, 5000, 50));
    } finally {
      killTree(child);
      engine.closeAllConnections();
      engine.close();
    }
  });

  it("backs up a database that is still in use as one whole file", () => {
    fs.mkdirSync(process.env.INFAIX_HOME!, { recursive: true });
    const live = new DatabaseSync(path.join(process.env.INFAIX_HOME!, "infaix.db"));
    try {
      live.exec("PRAGMA journal_mode=WAL; CREATE TABLE t(x); INSERT INTO t VALUES (7);");
      const saved = backup("live");
      assert.deepEqual(fs.readdirSync(saved), ["infaix.db"]);
      const copy = new DatabaseSync(path.join(saved, "infaix.db"));
      assert.equal(copy.prepare("SELECT x FROM t").get()!.x, 7);
      copy.close();
    } finally {
      live.close();
    }
  });

  it("leaves other programs alone, and does not copy data of an engine too busy to answer", async () => {
    const home = process.env.INFAIX_HOME!;
    const other = http.createServer((_, res) => res.end('{"ok":true}')).listen(0, "127.0.0.1");
    const busy = http.createServer(() => {}).listen(0, "127.0.0.1");
    await Promise.all([once(other, "listening"), once(busy, "listening")]);
    const child = spawnNode(fileURLToPath(new URL("./fixtures/idle.mjs", import.meta.url)), { stdio: "ignore" });
    const port = (server: http.Server) => (server.address() as { port: number }).port;
    try {
      put(home, "run/gate.json", JSON.stringify({ port: port(other), pid: child.pid }));
      await finish("test", quiet);
      assert.equal(child.exitCode, null, "a program that is not ours was stopped");
      put(home, "run/engine.json", JSON.stringify({ port: port(busy), pid: child.pid }));
      await assert.rejects(finish("test", quiet), /busy/);
      assert.equal(child.exitCode, null);
    } finally {
      killTree(child);
      other.close();
      busy.closeAllConnections();
      busy.close();
    }
  });

  it("says why it cannot update instead of failing", async () => {
    const plain = path.join(dir, "plain");
    fs.mkdirSync(plain);
    assert.equal((await check(plain)).state, "blocked");
    git(mine, "checkout", "-qb", "topic");
    assert.match((await check(mine)).reason!, /not linked/);
    git(mine, "checkout", "-q", "main");
    git(mine, "remote", "set-url", "origin", path.join(dir, "gone.git"));
    assert.match((await check(mine)).reason!, /could not be reached/);
  });

  it("backs up data without keys, keeps five backups and nothing else is touched", async () => {
    const home = process.env.INFAIX_HOME!;
    put(home, "infaix.db", "sessions");
    put(home, "gate.db", "spend");
    put(home, "secrets.json", "keys");
    put(home, "backups/my own folder/x", "keep");
    const saved = backup("update");
    assert.deepEqual(fs.readdirSync(saved).sort(), ["gate.db", "infaix.db"]);
    for (let i = 0; i < 6; i++) (backup("update"), await new Promise((r) => setTimeout(r, 5)));
    const left = fs.readdirSync(path.join(home, "backups"));
    assert.ok(left.includes("my own folder"));
    assert.equal(left.length, 6);
    assert.equal(fs.readFileSync(path.join(home, "infaix.db"), "utf8"), "sessions");
  });

  it("stops a running engine and gate, and the data is still there after the next start", async () => {
    const home = process.env.INFAIX_HOME!;
    const port = await freePort();
    const children: ChildProcess[] = [];
    const start = async (): Promise<{ child: ChildProcess; api: (method: string, url: string, body?: unknown) => Promise<any> }> => {
      const child = spawnNode(fileURLToPath(new URL("../apps/engine/src/main.ts", import.meta.url)), { env: { ...process.env, INFAIX_GATE_PORT: port }, stdio: "ignore" });
      children.push(child);
      const engine = await waitForEngine(child, home);
      return { child, api: async (method, url, body) => (await fetch(`http://127.0.0.1:${engine.port}${url}`, { method, headers: { authorization: `Bearer ${engine.token}`, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined })).json() };
    };
    try {
      const first = await start();
      const session = await first.api("POST", "/v1/sessions", { projectRoot: mine, title: "keep me" });
      const saved = await finish("update", quiet);
      assert.ok(await waitFor(() => ended(first.child), 5000, 50), "the engine is still running");
      await assert.rejects(fetch(`http://127.0.0.1:${port}/health`), "the gate is still running");
      assert.ok(fs.existsSync(path.join(saved, "infaix.db")));
      const second = await start();
      assert.equal((await second.api("GET", `/v1/sessions/${session.id}`)).title, "keep me");
    } finally {
      // Stop the recorded engine the normal way, then kill every engine this test started, including one whose
      // start failed. A child left alive keeps this test process open and hangs the runner.
      await finish("test", quiet).catch(() => {});
      for (const child of children) await endEngine(child);
    }
  });

  it("kills an engine whose start fails instead of leaving it running", async () => {
    const home = process.env.INFAIX_HOME!;
    const dead = path.join(dir, "dead-engine.mjs");
    fs.writeFileSync(dead, "process.exit(3);\n");
    await assert.rejects(waitForEngine(spawnNode(dead, { stdio: "ignore" }), home), /ended before it was ready \(code 3\)/);
    const idle = spawnNode(fileURLToPath(new URL("./fixtures/idle.mjs", import.meta.url)), { stdio: "ignore" });
    try {
      await assert.rejects(waitForEngine(idle, home, 300), /did not start within 300 ms/);
      assert.ok(ended(idle), "the engine was left running");
    } finally {
      if (!ended(idle)) killTree(idle);
    }
  });

  it("gives up at once on a real engine that cannot start, and leaves nothing behind", async () => {
    const home = path.join(dir, "blocked-home");
    const taken = http.createServer((_, res) => res.writeHead(404).end("{}"));
    await new Promise<void>((resolve) => taken.listen(0, "127.0.0.1", resolve));
    const child = spawnNode(fileURLToPath(new URL("../apps/engine/src/main.ts", import.meta.url)), {
      env: { ...process.env, INFAIX_HOME: home, INFAIX_GATE_PORT: String((taken.address() as { port: number }).port) },
      stdio: "ignore",
    });
    try {
      await assert.rejects(waitForEngine(child, home), /ended before it was ready \(code 1\)/);
      assert.ok(ended(child), "the engine was left running");
      assert.deepEqual([fs.existsSync(path.join(home, "run", "engine.json")), fs.existsSync(path.join(home, "run", "gate.json"))], [false, false]);
    } finally {
      await endEngine(child);
      taken.closeAllConnections();
      taken.close();
    }
  });
});
