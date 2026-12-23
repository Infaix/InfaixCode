import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ApiError, ErrorCodes } from "#contracts";
import { listSkills, parseFrontmatter, pinnedSkillText } from "../apps/engine/src/skills.ts";
import { DONE_MARKER, MissionRunner } from "../apps/engine/src/missions.ts";
import type { TurnOutcome } from "../apps/engine/src/missions.ts";

test("built-in Infaix skills load with names and descriptions, folded YAML included", () => {
  const skills = listSkills();
  assert.ok(skills.length >= 80, `expected the vendored skills, got ${skills.length}`);
  const review = skills.find((s) => s.id === "code-review");
  assert.ok(review && review.description.length > 20 && review.source === "official");
  assert.ok(skills.every((s) => s.description !== ">-" && s.description !== ">"));
  const folded = parseFrontmatter("---\nname: x\ndescription: >-\n  first line\n  second line\n---\nbody");
  assert.equal(folded.fields.description, "first line second line");
  assert.equal(folded.body, "body");
});

test("pinned skills become instructions; unknown ids are reported, at most four pinned", () => {
  const skills = listSkills();
  const ids = skills.slice(0, 6).map((s) => s.id);
  const out = pinnedSkillText([...ids, "nope"], skills);
  assert.equal((out.text.match(/^## Skill: /gm) ?? []).length, 4);
  assert.deepEqual(pinnedSkillText(["nope"], skills).unknown, ["nope"]);
  assert.equal(pinnedSkillText("code-review", skills).text, "");
});

function runner(replies: Array<TurnOutcome | "busy">, opts: { trusted?: boolean } = {}) {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "infaix-missions-")), "missions.json");
  const prompts: string[] = [];
  const r = new MissionRunner({
    file,
    delay: async () => {},
    projectRootOf: (id) => (id === "s1" ? os.tmpdir() : undefined),
    trusted: () => opts.trusted ?? false,
    abort: () => {},
    broadcast: () => {},
    startTurn: async (_id, text, _skills, _model, settle) => {
      const next = replies.shift() ?? { ok: true, text: "still working" };
      if (next === "busy") throw new ApiError(ErrorCodes.CONFLICT, "busy", 409);
      prompts.push(text);
      setImmediate(() => settle(next));
    },
  });
  return { r, prompts, file };
}

async function settle(r: MissionRunner, id: string) {
  for (const end = Date.now() + 20_000; Date.now() < end; ) {
    const m = r.get(id)!;
    if (!["running", "waiting"].includes(m.status)) return m;
    await new Promise((res) => setTimeout(res, 5));
  }
  throw new Error("mission never settled");
}

test("a mission keeps going until the agent reports the goal met", async () => {
  const { r, prompts, file } = runner([
    { ok: true, text: "half done" },
    "busy",
    { ok: true, text: `I will write ${DONE_MARKER} when finished\nnot yet` },
    { ok: true, text: `all good\n${DONE_MARKER}\n` },
  ]);
  const m = r.create({ sessionId: "s1", goal: "make it work" });
  const done = await settle(r, m.id);
  assert.equal(done.status, "done");
  assert.equal(done.round, 3);
  assert.match(prompts[1], /half done/);
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8"))[0].status, "done");
});

test("the same result three rounds in a row stops a mission as stuck; round limit and retries hold", async () => {
  const stuck = runner([{ ok: true, text: "error at 1.2s" }, { ok: true, text: "error at 3.4s" }, { ok: true, text: "error at 5.6s" }]);
  const a = stuck.r.create({ sessionId: "s1", goal: "g", maxRounds: 9 });
  assert.equal((await settle(stuck.r, a.id)).status, "stuck");

  const capped = runner([{ ok: true, text: "a" }, { ok: true, text: "b" }]);
  const b = capped.r.create({ sessionId: "s1", goal: "g", maxRounds: 2 });
  assert.equal((await settle(capped.r, b.id)).status, "exhausted");

  const failing = runner([1, 2, 3, 4].map(() => ({ ok: false, error: "provider 503" })));
  const c = failing.r.create({ sessionId: "s1", goal: "g" });
  const paused = await settle(failing.r, c.id);
  assert.equal(paused.status, "paused");
  assert.equal(paused.round, 0);
});

test("missions refuse bad input, a second mission on one session, and checks in untrusted projects", () => {
  const { r } = runner([]);
  assert.throws(() => r.create({ sessionId: "s1", goal: "  " }), /goal/);
  assert.throws(() => r.create({ sessionId: "missing", goal: "g" }), /not found/);
  assert.throws(() => r.create({ sessionId: "s1", goal: "g", check: "npm test" }), /trusted/);
  const m = r.create({ sessionId: "s1", goal: "g" });
  assert.throws(() => r.create({ sessionId: "s1", goal: "g2" }), /already has a running mission/);
  assert.equal(r.stop(m.id).status, "stopped");
});

test("a trusted project's check command decides when the mission is done", async () => {
  const { r } = runner([{ ok: true, text: "did it" }], { trusted: true });
  const m = r.create({ sessionId: "s1", goal: "g", check: "node -e \"process.exit(0)\"" });
  const done = await settle(r, m.id);
  assert.equal(done.status, "done");
  assert.match(done.rounds[0].summary, /exit 0/);
});
