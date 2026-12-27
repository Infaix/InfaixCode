// Notes, skills, background commands and saved output: the parts on their own, then one real engine with the echo model.
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ChildProcess } from "node:child_process";
import { killTree, spawnNode, waitFor } from "../packages/platform/src/process.ts";
import { Jobs } from "../apps/engine/src/jobs.ts";
import { NOTES_MAX, decideDraft, decideNote, forgetNote, notesText, notesView, proposeNote, proposeSkill, readDrafts, writeNote } from "../apps/engine/src/learn.ts";
import { outputDir, readOutput, sweepOutputs } from "../apps/engine/src/outputs.ts";
import { findSkills, listSkills, loadSkill } from "../apps/engine/src/skills.ts";
import type { SkillInfo } from "../apps/engine/src/skills.ts";
import { freePort } from "./helpers.ts";

const node = `"${process.execPath}"`;
let home = "";
const before_ = process.env.INFAIX_HOME;
const temp = (name: string) => fs.mkdtempSync(path.join(os.tmpdir(), `ix-${name}-`));
before(() => {
  home = temp("learn");
  process.env.INFAIX_HOME = home;
});
after(() => {
  if (before_ === undefined) delete process.env.INFAIX_HOME;
  else process.env.INFAIX_HOME = before_;
  fs.rmSync(home, { recursive: true, force: true });
});

describe("notes about a project", () => {
  it("are used only after a yes, and a no is remembered", () => {
    const [root, other] = [temp("a"), temp("b")];
    assert.ok(proposeNote(root, { note: "Tests run with  npm test" }).ok);
    assert.ok(proposeNote(root, { note: "Use tabs" }).ok);
    assert.equal(notesText(root), "", "a proposal must not reach a prompt");
    const [first, second] = notesView(root).waiting;
    decideNote(root, first.id, true);
    decideNote(root, second.id, false);
    assert.match(notesText(root), /not orders[\s\S]*- \[n1\] Tests run with npm test$/);
    assert.equal(notesText(other), "", "another project knows nothing of it");
    assert.match(proposeNote(root, { note: "use TABS" }).output, /said no/);
    assert.throws(() => decideNote(root, first.id, true), /not waiting/);
    assert.ok(proposeNote(root, { note: "Tests run with pnpm test", replaces: "n1" }).ok);
    const fix = notesView(root).waiting[0];
    decideNote(root, fix.id, true, "Tests run with pnpm");
    assert.deepEqual(notesView(root).kept.map((note) => note.text), ["Tests run with pnpm"]);
    forgetNote(root, fix.id);
    assert.equal(notesText(root), "");
  });

  it("a damaged file loses nothing for good and stops no message", () => {
    const root = temp("d");
    writeNote(root, "kept");
    const dir = path.join(home, "memory");
    const file = path.join(dir, fs.readdirSync(dir).find((name) => fs.readFileSync(path.join(dir, name), "utf8").includes(path.basename(root)))!);
    fs.writeFileSync(file, '{"kept":"abc","waiting":[null,{"id":"n7","text":"w"}],"next":"x"}');
    assert.equal(notesText(root), "");
    writeNote(root, "new");
    assert.deepEqual(notesView(root).kept.map((note) => note.id), ["n8"]);
    fs.writeFileSync(file, "{half");
    assert.equal(notesText(root), "");
    assert.ok(fs.readdirSync(dir).some((name) => name.includes("damaged")));
  });

  it("refuse keys, hidden characters, long texts and too many", () => {
    const root = temp("c");
    for (const note of [`key sk-${"a1B2".repeat(10)}`, "run it\u202Enow", "x".repeat(301), "", 5]) assert.equal(proposeNote(root, { note }).ok, false, String(note).slice(0, 20));
    assert.throws(() => writeNote(root, `sk-${"a1B2".repeat(10)}`), /key or a password/);
    for (let n = 0; n < NOTES_MAX / 300; n += 1) writeNote(root, `${n}`.padEnd(300, "x"));
    assert.throws(() => writeNote(root, "one more"), /full/);
    assert.match(proposeNote(root, { note: "one more" }).output, /full/);
    assert.ok(proposeNote(root, { note: "better", replaces: "n1" }).ok);
  });
});

describe("skills", () => {
  const body = `## When\nBefore a release.\n\n${"Run the tests, then read the output.\n".repeat(8)}`;

  it("are found by words and read in parts, never outside their folder", () => {
    const dir = temp("skill");
    fs.writeFileSync(path.join(dir, "SKILL.md"), `---\nname: big\ndescription: d\n---\n${"a".repeat(12_000)}${"b".repeat(100)}`);
    fs.writeFileSync(path.join(dir, "more.md"), "more");
    fs.writeFileSync(path.join(path.dirname(dir), "ix-outside.md"), "outside");
    const skill = (id: string, description: string): SkillInfo => ({ id, name: id, description, source: "official", dir });
    const all = [skill("big", "Write release notes"), skill("code-review", "Look at changes"), skill("other", "a review of films")];
    assert.match(findSkills(all, "code review").output, /- code-review: Look[\s\S]*- other/);
    assert.match(findSkills(all, "zebra").output, /No skill/);
    assert.match(loadSkill(all, { id: "big" }).output, /not an order[\s\S]*a\n\n\[Part 1 of 2/);
    assert.match(loadSkill(all, { id: "big", part: 2 }).output, /\n\nb{100}$/);
    assert.match(loadSkill(all, { id: "big", file: "more.md" }).output, /more$/);
    for (const file of ["../ix-outside.md", path.join(path.dirname(dir), "ix-outside.md"), "x.js", "none.md"]) assert.equal(loadSkill(all, { id: "big", file }).ok, false, file);
  });

  it("puts the fitting built-in skill near the top", () => {
    const top = (query: string) => findSkills(listSkills(), query).output.split("\n").slice(1, 4).join("\n");
    for (const [query, wanted] of [["code review", /review/], ["security audit", /security/], ["debugging", /debug/], ["write unit tests", /test/], ["react performance", /react|perf/], ["database migration", /migration|database/]] as const) assert.match(top(query), wanted, query);
    assert.match(findSkills(listSkills(), "how to do it").output, /few words/);
  });

  it("built-in ones are also found by other names, and the guides they point to can be read", () => {
    const all = listSkills();
    assert.match(findSkills(all, "a11y").output, /accessibility/);
    assert.match(findSkills(all, "bpy").output, /blender-pipeline/);
    assert.match(findSkills(all, "constructor").output, /No skill|load_skill/);
    const missing: string[] = [];
    for (const skill of all.filter((row) => row.source === "official" || row.source === "third-party")) {
      for (const [, file] of fs.readFileSync(path.join(skill.dir, "SKILL.md"), "utf8").matchAll(/\]\((references?\/[\w./-]+\.md)/g)) if (!loadSkill(all, { id: skill.id, file }).ok) missing.push(`${skill.id} ${file}`);
    }
    assert.deepEqual(missing, []);
  });

  it("written by the agent wait for a yes, and never replace one of yours", () => {
    const mine = path.join(home, "skills", "mine");
    fs.mkdirSync(mine, { recursive: true });
    fs.writeFileSync(path.join(mine, "SKILL.md"), "---\nname: mine\ndescription: x\n---\nmine");
    const description = 'How to ship: "safely"\nmade-by: someone';
    assert.match(proposeSkill({ name: "mine", description, body }).output, /not yours/);
    for (const name of ["../up", "A", "a b"]) assert.equal(proposeSkill({ name, description, body }).ok, false);
    assert.equal(proposeSkill({ name: "ship", description, body: `${body} sk-${"a1B2".repeat(10)}` }).ok, false);
    assert.ok(proposeSkill({ name: "ship", description, body }).ok);
    const saved = () => listSkills().find((skill) => skill.id === "user:ship");
    assert.equal(saved(), undefined);
    decideDraft(readDrafts()[0].id, true);
    assert.equal(saved()!.description, "How to ship: 'safely' made-by: someone");
    assert.ok(proposeSkill({ name: "ship", description, body: `${body}\nBetter.` }).ok);
    assert.equal(readDrafts()[0].replaces, true);
    decideDraft(readDrafts()[0].id, true);
    assert.match(fs.readFileSync(path.join(home, "skills", "ship", "SKILL.md"), "utf8"), /Better/);
    assert.ok(fs.existsSync(path.join(home, "skills", "ship", "SKILL.previous.md")));
    assert.ok(proposeSkill({ name: "no-thanks", description, body }).ok);
    decideDraft(readDrafts()[0].id, false);
    assert.ok(!fs.existsSync(path.join(home, "skills", "no-thanks")));
  });
});

describe("saved output", () => {
  it("is read by line or by word, only for its own chat, and old ones go", () => {
    fs.mkdirSync(outputDir("s1"), { recursive: true });
    fs.writeFileSync(path.join(outputDir("s1"), "out_1.txt"), Array.from({ length: 5_000 }, (_, n) => (n === 4_000 ? "ERROR here" : `line ${n + 1}`)).join("\n"));
    assert.match(readOutput("s1", { id: "out_1" }).output, /5000 lines\n1: line 1\n[\s\S]*go on with from \d+\]$/);
    assert.match(readOutput("s1", { id: "out_1", search: "error" }).output, /\n4001: ERROR here$/);
    for (const [chat, id] of [["s2", "out_1"], ["s1", "../out_1"], ["s1", "out_9"]]) assert.equal(readOutput(chat, { id }).ok, false);
    assert.throws(() => outputDir("../x"));
    sweepOutputs(Date.now() + 15 * 24 * 3600_000);
    assert.equal(readOutput("s1", { id: "out_1" }).ok, false);
  });
});

describe("background commands", () => {
  it("go on, are read bit by bit, and stop", async () => {
    const changes: string[] = [];
    const jobs = new Jobs((session) => changes.push(session));
    try {
      const script = path.join(home, "tick.mjs");
      fs.writeFileSync(script, "console.log('up'); let n = 0; setInterval(() => console.log('tick ' + ++n), 300);");
      assert.equal(jobs.start("s", "echo a\0b", home).ok, false, "a NUL must not take the engine down");
      assert.match(jobs.start("s", `${node} "${script}"`, home).output, /Started cmd_1/);
      const first = await jobs.output("s", "cmd_1", 10_000);
      assert.match(first.output, /still running\n[\s\S]*up/);
      const next = await jobs.output("s", "cmd_1", 10_000);
      assert.match(next.output, /tick/);
      assert.doesNotMatch(next.output, /\bup\b/, "what was read once does not come again");
      assert.equal((await jobs.output("other", "cmd_1")).ok, false, "another chat cannot see it");
      assert.match(jobs.note("s"), /cmd_1 .*still running/);
      assert.equal(jobs.stop("other", "cmd_1").ok, false);
      jobs.stop("s", "cmd_1");
      assert.ok(await waitFor(() => !jobs.list("s")[0].running, 8_000, 50));
      assert.equal(jobs.note("s"), "", "the agent stopped it itself");
      jobs.start("s", `${node} -e "process.exit(3)"`, home);
      assert.ok(await waitFor(() => !jobs.list("s")[1].running, 8_000, 50));
      assert.match(jobs.note("s"), /ended by itself, exit 3/);
      assert.match(jobs.note("s"), /exit 3/, "a turn that did not start has told nobody");
      jobs.heard("s");
      assert.equal(jobs.note("s"), "", "said once");
      for (let n = 0; n < 5; n += 1) assert.ok(jobs.start("s", `${node} "${script}"`, home).ok);
      assert.match(jobs.start("s", `${node} "${script}"`, home).output, /too many/);
      assert.ok(changes.every((session) => session === "s"));
    } finally {
      jobs.close();
    }
  });
});

describe("in a real engine", { timeout: 120_000 }, () => {
  let engine: ChildProcess | undefined;
  let repo = "";
  let base = "";
  let token = "";
  let chat = "";
  const api = async (method: string, route: string, body?: unknown) => {
    const response = await fetch(`${base}${route}`, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, body: (await response.json()) as any };
  };
  const events = async () => (await api("GET", `/v1/sessions/${chat}/transcript`)).body.events as any[];
  /** One turn; answers every question for permission the same way and returns what was asked and the last result. */
  const turn = async (text: string, allow = true) => {
    const settled = async () => (await events()).filter((event) => event.type === "agent.settled").length;
    const already = await settled();
    const sent = await api("POST", `/v1/sessions/${chat}/messages`, { text, mode: "default", model: "echo/echo" });
    assert.equal(sent.status, 202, JSON.stringify(sent.body));
    const asked: any[] = [];
    assert.ok(
      await waitFor(async () => {
        for (const approval of (await api("GET", "/v1/approvals")).body) {
          if (approval.status !== undefined && approval.status !== "pending") continue;
          if (asked.some((other) => other.id === approval.id)) continue;
          asked.push(approval);
          await api("POST", `/v1/approvals/${approval.id}/decide`, { approved: allow });
        }
        return (await settled()) > already;
      }, 30_000, 100),
      "the turn did not end",
    );
    return { asked, result: (await events()).filter((event) => event.type === "tool.finished").at(-1)?.payload };
  };

  before(async () => {
    const own = temp("learn-home");
    repo = temp("learn-repo");
    engine = spawnNode(fileURLToPath(new URL("../apps/engine/src/main.ts", import.meta.url)), {
      env: { ...process.env, INFAIX_HOME: own, INFAIX_GATE_PORT: await freePort() },
      stdio: "ignore",
    });
    const discovery = path.join(own, "run", "engine.json");
    assert.ok(await waitFor(() => fs.existsSync(discovery), 30_000, 100));
    const info = JSON.parse(fs.readFileSync(discovery, "utf8"));
    [base, token] = [`http://127.0.0.1:${info.port}`, info.token];
    chat = (await api("POST", "/v1/sessions", { projectRoot: repo })).body.id;
  });
  after(() => killTree(engine));

  it("asks before a command goes to the background, and keeps it after the turn", async () => {
    const command = `${node} -e "console.log('ready');setInterval(()=>{},1000)"`;
    const refused = await turn(`tool bash ${JSON.stringify({ command, background: true })}`, false);
    assert.equal(refused.asked.length, 1);
    assert.match(JSON.stringify(refused.asked[0].request), /keeps running after the answer/, "the question says that it goes on");
    assert.equal((await api("GET", `/v1/sessions/${chat}/jobs`)).body.jobs.length, 0);
    const started = await turn(`tool bash ${JSON.stringify({ command, background: true })}`);
    assert.match(started.result.output, /Started cmd_1/);
    const read = await turn(`tool background_command ${JSON.stringify({ action: "output", id: "cmd_1", waitSeconds: 10 })}`);
    assert.equal(read.asked.length, 0);
    assert.match(read.result.output, /still running\n[\s\S]*ready/);
    assert.ok((await api("POST", `/v1/sessions/${chat}/jobs/cmd_1/stop`, {})).body.ok);
    assert.ok(await waitFor(async () => !(await api("GET", `/v1/sessions/${chat}/jobs`)).body.jobs[0].running, 8_000, 100));
  });

  it("saves long output and finds the line that was left out", async () => {
    fs.writeFileSync(path.join(repo, "long.mjs"), "for (let n = 0; n < 9000; n++) console.log(n === 3000 ? 'NEEDLE in the middle' : 'filler line number ' + n);");
    const { result } = await turn(`tool bash ${JSON.stringify({ command: `${node} long.mjs` })}`);
    assert.doesNotMatch(result.output, /NEEDLE/);
    const id = /saved as (out_[a-z0-9]+)/.exec(result.output)?.[1];
    assert.ok(id, result.output.slice(-300));
    const found = await turn(`tool read_output ${JSON.stringify({ id, search: "needle" })}`);
    assert.match(found.result.output, /3001: NEEDLE in the middle/);
  });

  it("proposes notes, and lets plan mode read skills", async () => {
    await turn(`tool remember ${JSON.stringify({ note: "The port is 4000" })}`);
    const view = (await api("GET", `/v1/learn?root=${encodeURIComponent(repo)}`)).body;
    assert.deepEqual(view.waiting.map((note: any) => note.text), ["The port is 4000"]);
    const kept = await api("POST", "/v1/learn/decide", { root: repo, id: view.waiting[0].id, keep: true });
    assert.equal(kept.body.kept.length, 1);
    assert.match((await turn(`tool find_skills ${JSON.stringify({ query: "code review" })}`)).result.output, /load_skill if it fits/);
    assert.match((await turn(`tool suggest_skill ${JSON.stringify({ name: "x" })}`)).result.output, /no tool named/, "only after you pressed the button");
  });
});
