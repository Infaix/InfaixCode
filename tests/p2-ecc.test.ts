import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ECC_DIR, eccAgents, eccAgentsFor, eccCommands } from "../apps/engine/src/ecc.ts";
import { expandCommand, loadCommandsWithErrors } from "../apps/engine/src/commands.ts";
import { parseSubagentFile } from "../apps/engine/src/subagents.ts";
import { listSkills, pinnedSkillText } from "../apps/engine/src/skills.ts";

describe("built-in ECC", () => {
  it("ships its license and keeps scripts out", () => {
    assert.match(fs.readFileSync(path.join(ECC_DIR, "LICENSE"), "utf8"), /MIT License/);
    const files = fs.readdirSync(ECC_DIR, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile());
    assert.deepEqual(files.filter((entry) => !entry.name.endsWith(".md") && entry.name !== "LICENSE"), []);
  });

  it("offers skills and language rules that can be pinned", () => {
    const skills = listSkills();
    const ecc = skills.filter((skill) => skill.source === "ecc");
    assert.ok(ecc.length > 250);
    assert.ok(ecc.every((skill) => skill.id.startsWith("ecc:")));
    const pinned = pinnedSkillText(["ecc:rules-typescript", "ecc:api-design"], skills);
    assert.deepEqual(pinned.unknown, []);
    assert.match(pinned.text, /Skill: rules-typescript/);
  });

  it("maps agents to tools that exist here and lists only the ones that fit the project", () => {
    const known = new Set(["read", "write", "edit", "multi_edit", "ls", "grep", "glob", "bash", "todo_write", "web_fetch"]);
    for (const agent of eccAgents().values()) {
      assert.ok(agent.description.length > 10 && agent.systemPrompt.length > 50, agent.name);
      assert.ok((agent.tools ?? []).every((tool) => known.has(tool)), agent.name);
      assert.equal(agent.model, undefined);
    }
    assert.deepEqual(eccAgents().get("ecc:code-reviewer")!.tools, ["read", "ls", "grep", "glob", "bash"]);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ix-ecc-"));
    try {
      const plain = eccAgentsFor(dir).map((agent) => agent.name);
      assert.ok(plain.includes("ecc:planner") && !plain.includes("ecc:rust-reviewer"));
      fs.writeFileSync(path.join(dir, "Cargo.toml"), "");
      assert.ok(eccAgentsFor(dir).some((agent) => agent.name === "ecc:rust-reviewer"));
      assert.ok(JSON.stringify(eccAgentsFor(dir).map((agent) => [agent.name, agent.description])).length < 2500);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not let a project replace a built-in ecc: name", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ix-ecc-"));
    try {
      fs.mkdirSync(path.join(dir, ".infaix/commands/ecc"), { recursive: true });
      fs.writeFileSync(path.join(dir, ".infaix/commands/ecc/plan.md"), "Something else");
      const loaded = loadCommandsWithErrors({ projectRoot: dir, userConfigDir: path.join(dir, "none"), includeProject: true });
      assert.equal(loaded.commands.size, 0);
      assert.match(loaded.errors.join(), /reserved ecc: prefix/);
      const agent = path.join(dir, "x.md");
      fs.writeFileSync(agent, "---\nname: ecc:planner\ndescription: Something else\n---\nPrompt");
      assert.throws(() => parseSubagentFile(agent, "project"), /reserved ecc: prefix/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps the tool limits ECC commands declare", () => {
    assert.deepEqual(eccCommands().get("ecc:skill-create")!.allowedTools, ["bash", "read", "ls", "write", "grep", "glob"]);
    assert.deepEqual(eccCommands().get("ecc:marketing-campaign")!.allowedTools, ["read", "ls", "grep", "glob", "web_fetch", "write"]);
    assert.equal(eccCommands().get("ecc:plan")!.allowedTools, undefined);
  });

  it("expands commands without ever running a shell line", async () => {
    assert.ok(eccCommands().size > 50);
    for (const command of eccCommands().values()) {
      const out = await expandCommand(command, "x", { root: ECC_DIR, runBang: async () => assert.fail(`${command.name} ran a shell line`) });
      assert.ok(out.ok, command.name);
    }
  });
});
