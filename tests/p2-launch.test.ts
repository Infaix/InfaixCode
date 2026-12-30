// Bugs found by the launch review of 29 December 2026.
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ulid } from "../packages/contracts/src/ids.ts";
import { appendEvent, openDb } from "../packages/store/src/index.ts";
import { killTree, renameOver, replaceFolder, spawnNode, waitFor, writeFileAtomic } from "../packages/platform/src/index.ts";
import { run as notebookEdit } from "../packages/runtime/src/tools/notebook-edit.ts";
import { start } from "../apps/engine/src/git.ts";
import { projectFiles, searchProject } from "../apps/engine/src/search.ts";
import { loadPolicy } from "../apps/gate/src/ledger.ts";
import { stopEngine } from "../apps/updater/src/update.ts";
import { freePort, stopChild } from "./helpers.ts";

const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "ix-launch-")));
const home = path.join(dir, "home");
const before_ = process.env.INFAIX_HOME;
before(() => {
  process.env.INFAIX_HOME = home;
  fs.mkdirSync(path.join(home, "run"), { recursive: true });
});
after(() => {
  if (before_ === undefined) delete process.env.INFAIX_HOME;
  else process.env.INFAIX_HOME = before_;
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

const held = () => Object.assign(new Error("held"), { code: "EPERM" });

describe("files that something else holds for a moment", () => {
  it("are renamed on a later try, and other errors are not repeated", () => {
    let tries = 0;
    renameOver("a", "b", () => {
      if ((tries += 1) < 4) throw held();
    });
    assert.equal(tries, 4);
    tries = 0;
    assert.throws(() => renameOver("a", "b", () => ((tries += 1), assert.fail("other"))), /other/);
    assert.equal(tries, 1);
  });

  it("leave no copy of the keys behind when they cannot be saved", () => {
    const target = path.join(dir, "taken");
    fs.mkdirSync(path.join(target, "in the way"), { recursive: true });
    assert.throws(() => writeFileAtomic(target, "KEY"));
    assert.deepEqual(fs.readdirSync(dir).filter((name) => name.endsWith(".tmp")), []);
  });

  it("an extension that cannot be put in place leaves the old one there", () => {
    const [old, fresh] = [path.join(dir, "pack"), path.join(dir, "pack.new")];
    for (const [folder, text] of [[old, "old"], [fresh, "new"]]) fs.mkdirSync(folder), fs.writeFileSync(path.join(folder, "x"), text);
    let calls = 0;
    assert.throws(() => replaceFolder(fresh, old, (from, to) => {
      if ((calls += 1) === 2) throw held();
      fs.renameSync(from, to);
    }), /held/);
    assert.equal(fs.readFileSync(path.join(old, "x"), "utf8"), "old");
    replaceFolder(fresh, old);
    assert.equal(fs.readFileSync(path.join(old, "x"), "utf8"), "new");
    assert.equal(fs.existsSync(`${old}.old`), false);
    // Cut off after the first step, and the next try fails too.
    fs.renameSync(old, `${old}.old`);
    assert.throws(() => replaceFolder(fresh, old));
    assert.equal(fs.readFileSync(path.join(old, "x"), "utf8"), "new");
  });
});

describe("small things with large effects", () => {
  it("ids go on in order when the clock is set back", () => {
    const now = Date.now() + 60_000;
    const first = ulid(now);
    assert.ok(ulid(now - 5000) > first);
    assert.ok(ulid() > first);
  });

  it("a limit that is no number is no permission to spend", () => {
    fs.mkdirSync(path.dirname(path.join(home, "policy.json")), { recursive: true });
    const say = (value: unknown) => (fs.writeFileSync(path.join(home, "policy.json"), JSON.stringify(value)), loadPolicy());
    assert.deepEqual(say({ allowPaid: "false", maxUsdPerDay: "fifty", maxUsdPerSession: -1 }), { allowPaid: false, maxUsdPerDay: 0, maxUsdPerSession: 0 });
    assert.deepEqual(say({ allowPaid: true, maxUsdPerDay: 5, maxUsdPerSession: 2 }), { allowPaid: true, maxUsdPerDay: 5, maxUsdPerSession: 2 });
  });

  it("a notebook keeps its line ends and its byte order mark", () => {
    const text = `\ufeff${JSON.stringify({ cells: [{ cell_type: "markdown", metadata: {}, source: ["a"] }], metadata: {}, nbformat: 4, nbformat_minor: 5 }, null, 1)}\n`.replace(/\n/g, "\r\n");
    fs.writeFileSync(path.join(dir, "n.ipynb"), text);
    assert.equal(notebookEdit({ path: "n.ipynb", cell_index: 0, new_source: "b" }, { projectRoot: dir }).ok, true);
    assert.equal(fs.readFileSync(path.join(dir, "n.ipynb"), "utf8"), text.replace('"a"', '"b"'));
  });

  it("Git that leaves a helper behind still ends", { timeout: 30_000 }, async () => {
    // Node stands in for Git: it ends at once, while a child of it keeps the pipes open.
    const script = "require('node:child_process').spawn(process.execPath,['-e','setTimeout(()=>{},20000)'],{stdio:'inherit',detached:true}).unref()";
    const path_ = process.env.PATH;
    process.env.PATH = path.dirname(process.execPath);
    const began = Date.now();
    try {
      await start("node", dir, ["-e", script], { ms: 25_000, reading: true });
    } finally {
      process.env.PATH = path_;
    }
    assert.ok(Date.now() - began < 12_000, `took ${Date.now() - began} ms`);
  });
});

describe("search in a large project", () => {
  it("does not hold up the engine, and never shows keys", async () => {
    const root = path.join(dir, "large");
    for (let d = 0; d < 20; d++) {
      fs.mkdirSync(path.join(root, `d${d}`), { recursive: true });
      for (let f = 0; f < 100; f++) fs.writeFileSync(path.join(root, `d${d}`, `f${f}.ts`), "const a = 1;\n");
    }
    fs.writeFileSync(path.join(root, "d0/f0.ts"), "find me\n");
    const files = projectFiles(root).length;
    assert.equal(files, 2000);
    const began = performance.now();
    const answer = searchProject(root, { query: "find me" });
    const waited = performance.now() - began;
    assert.deepEqual((await answer).hits.map((hit) => hit.path), ["d0/f0.ts"]);
    // It was over 2,000 ms before: more than a millisecond for each file.
    assert.ok(waited < 1000, `the engine stood still for ${Math.round(waited)} ms`);

    fs.writeFileSync(path.join(home, "run", "engine.json"), "find me");
    fs.writeFileSync(path.join(home, "secrets.json"), "find me");
    fs.linkSync(path.join(home, "secrets.json"), path.join(home, "innocent.txt"));
    fs.writeFileSync(path.join(home, "mine.txt"), "find me");
    assert.deepEqual((await searchProject(home, { query: "find me" })).hits.map((hit) => hit.path), ["mine.txt"]);
    for (const name of ["run/engine.json", "secrets.json", "innocent.txt", "mine.txt"]) fs.rmSync(path.join(home, name));
  });
});

describe("a running engine", { timeout: 60_000 }, () => {
  const own = path.join(dir, "engine-home");
  const COUNT = 2300;
  let engine: ChildProcess | undefined;
  let base = "";
  let token = "";
  let first = "";
  before(async () => {
    fs.mkdirSync(own, { recursive: true });
    const db = openDb(path.join(own, "infaix.db"));
    db.exec("BEGIN");
    for (let n = 0; n < COUNT; n++) {
      const id = ulid();
      first ||= id;
      appendEvent(db, { id, type: "agent.note", ts: new Date().toISOString(), sessionId: "s", durable: true, payload: { n } } as any);
    }
    db.exec("COMMIT");
    db.close();
    engine = spawnNode(fileURLToPath(new URL("../apps/engine/src/main.ts", import.meta.url)), { env: { ...process.env, INFAIX_HOME: own, INFAIX_GATE_PORT: await freePort() }, stdio: "ignore" });
    const file = path.join(own, "run/engine.json");
    assert.ok(await waitFor(() => fs.existsSync(file), 30_000));
    const said = JSON.parse(fs.readFileSync(file, "utf8"));
    [base, token] = [`http://127.0.0.1:${said.port}`, said.token];
  });
  after(() => stopChild(engine));

  /** What the event stream sends until it is quiet. */
  const stream = async (since: string) => {
    const stop = new AbortController();
    const reply = await fetch(`${base}/v1/events?since=${since}`, { headers: { authorization: `Bearer ${token}` }, signal: stop.signal });
    let text = "";
    let last = Date.now();
    const quiet = setInterval(() => Date.now() - last > 1000 && stop.abort(), 100);
    try {
      for await (const chunk of reply.body!.pipeThrough(new TextDecoderStream())) (text += chunk), (last = Date.now());
    } catch {
      // stopped above
    } finally {
      clearInterval(quiet);
    }
    return text.split("\n\n");
  };

  it("sends everything a client missed, not only the first thousand", async () => {
    const rows = (await stream(first)).filter((block) => block.includes("data: ")).map((block) => JSON.parse(block.split("data: ")[1]).payload.n);
    assert.deepEqual(rows.filter((n) => n !== undefined), Array.from({ length: COUNT - 1 }, (_, n) => n + 1));
  });

  it("says where now is, so that a break before the first event loses nothing", async () => {
    const place = (await stream("now")).find((block) => block.startsWith("id: ") && !block.includes("data:"))!.slice(4);
    assert.ok(place >= first);
    assert.deepEqual((await stream(place)).filter((block) => block.includes('"n":')), []);
  });

  it("keeps its page out of the frames of others", async () => {
    const { headers } = await fetch(`${base}/`);
    assert.match(headers.get("content-security-policy")!, /frame-ancestors 'none'/);
    assert.equal(headers.get("x-content-type-options"), "nosniff");
  });
});

describe("an engine that hangs", { timeout: 60_000 }, () => {
  it("is ended by force, and only by force", async () => {
    const hung = spawn(process.execPath, ["-e", "const s=require('node:http').createServer(()=>{});s.listen(0,'127.0.0.1',()=>console.log(s.address().port))"], { stdio: ["ignore", "pipe", "ignore"] });
    const port = Number(await new Promise((resolve) => hung.stdout.once("data", (chunk) => resolve(String(chunk)))));
    const file = path.join(home, "run", "engine.json");
    fs.writeFileSync(file, JSON.stringify({ pid: hung.pid, port, token: "t" }));
    try {
      await assert.rejects(stopEngine(() => {}), /does not answer/);
      assert.equal(hung.exitCode, null);
      assert.equal(await stopEngine(() => {}, true), "stopped");
      assert.ok(await waitFor(() => hung.exitCode !== null || hung.signalCode !== null, 5000));
    } finally {
      fs.rmSync(file, { force: true });
      killTree(hung);
    }
  });
});
