import assert from "node:assert/strict";
import { describe, test } from "node:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import {
  parseFrontmatter,
  parseSubagentFile,
  loadSubagents,
  loadSubagentsWithErrors,
  resolveSubagentTools,
  taskToolSpec,
  runTask,
  READ_ONLY_TOOLS,
  type SubagentDefinition,
} from "../apps/engine/src/subagents.ts";

describe("parseFrontmatter", () => {
  test("parses simple key: value pairs", () => {
    const text = `---
name: test-agent
description: A test agent
model: claude-opus
---
This is the body`;

    const result = parseFrontmatter(text);
    assert.deepEqual(result.data, {
      name: "test-agent",
      description: "A test agent",
      model: "claude-opus",
    });
    assert.equal(result.body, "This is the body");
  });

  test("handles quoted values", () => {
    const text = `---
name: 'test-agent'
description: "A test agent"
---
Body`;

    const result = parseFrontmatter(text);
    assert.equal(result.data.name, "test-agent");
    assert.equal(result.data.description, "A test agent");
  });

  test("handles inline lists [a, b, c]", () => {
    const text = `---
tools: [read, write, bash]
---
Body`;

    const result = parseFrontmatter(text);
    assert.deepEqual(result.data.tools, ["read", "write", "bash"]);
  });

  test("handles comma-separated lists", () => {
    const text = `---
tools: read, write, bash
---
Body`;

    const result = parseFrontmatter(text);
    assert.deepEqual(result.data.tools, ["read", "write", "bash"]);
  });

  test("handles block lists", () => {
    const text = `---
tools:
  - read
  - write
  - bash
---
Body`;

    const result = parseFrontmatter(text);
    assert.deepEqual(result.data.tools, ["read", "write", "bash"]);
  });

  test("handles CRLF line endings", () => {
    const text = "---\r\nname: test\r\ndescription: desc\r\n---\r\nBody";

    const result = parseFrontmatter(text);
    assert.equal(result.data.name, "test");
    assert.equal(result.data.description, "desc");
    assert.equal(result.body, "Body");
  });

  test("returns empty data and full text when no frontmatter", () => {
    const text = "Just some content without frontmatter";

    const result = parseFrontmatter(text);
    assert.deepEqual(result.data, {});
    assert.equal(result.body, text);
  });

  test("handles incomplete frontmatter", () => {
    const text = "---\nname: test\nNo closing marker";

    const result = parseFrontmatter(text);
    assert.deepEqual(result.data, {});
    assert.equal(result.body, text);
  });

  test("handles multiple values with disallowedTools", () => {
    const text = `---
name: test
description: desc
disallowedTools: [bash, write]
---
Body`;

    const result = parseFrontmatter(text);
    assert.deepEqual(result.data.disallowedTools, ["bash", "write"]);
  });
});

describe("parseSubagentFile", () => {
  test("parses a valid subagent file", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "test-subagent-"));
    try {
      const file = path.join(tmpDir, "researcher.md");
      fs.writeFileSync(
        file,
        `---
name: researcher
description: Researches topics
model: claude-opus
tools: [read, grep, web_search]
---
You are a research assistant.
Search for information and analyze it.`
      );

      const def = parseSubagentFile(file, "project");
      assert.equal(def.name, "researcher");
      assert.equal(def.description, "Researches topics");
      assert.equal(def.model, "claude-opus");
      assert.deepEqual(def.tools, ["read", "grep", "web_search"]);
      assert.ok(def.systemPrompt.includes("You are a research assistant"));
      assert.equal(def.scope, "project");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("throws if description is missing", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "test-subagent-"));
    try {
      const file = path.join(tmpDir, "bad.md");
      fs.writeFileSync(
        file,
        `---
name: bad-agent
---
Body`
      );

      assert.throws(() => parseSubagentFile(file, "project"), (err: Error) => {
        return err.message.includes("description");
      });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("uses file basename as name if not provided", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "test-subagent-"));
    try {
      const file = path.join(tmpDir, "coder.md");
      fs.writeFileSync(
        file,
        `---
description: A coding assistant
---
Body`
      );

      const def = parseSubagentFile(file, "project");
      assert.equal(def.name, "coder");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("extracts systemPrompt from body", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "test-subagent-"));
    try {
      const file = path.join(tmpDir, "agent.md");
      const systemPrompt = "You are a helpful assistant.\nYou can code and write.";
      fs.writeFileSync(
        file,
        `---
description: desc
---
${systemPrompt}`
      );

      const def = parseSubagentFile(file, "project");
      assert.equal(def.systemPrompt, systemPrompt);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("loadSubagents", () => {
  test("loads agents from project directory", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "test-project-"));
    try {
      fs.mkdirSync(path.join(tmpDir, ".infaix", "agents"), { recursive: true });

      fs.writeFileSync(
        path.join(tmpDir, ".infaix", "agents", "agent1.md"),
        `---
name: agent1
description: First agent
---
Body`
      );

      const agents = loadSubagents({ projectRoot: tmpDir });
      assert.ok(agents.has("agent1"));
      assert.equal(agents.get("agent1")!.name, "agent1");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("project agents override user agents by name", () => {
    const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), "test-project-"));
    const userDir = fs.mkdtempSync(path.join(os.tmpdir(), "test-user-"));

    try {
      // Create user agent
      fs.mkdirSync(path.join(userDir, "agents"), { recursive: true });
      fs.writeFileSync(
        path.join(userDir, "agents", "shared.md"),
        `---
description: User version
---
User body`
      );

      // Create project agent with same name
      fs.mkdirSync(path.join(projectDir, ".infaix", "agents"), { recursive: true });
      fs.writeFileSync(
        path.join(projectDir, ".infaix", "agents", "shared.md"),
        `---
description: Project version
---
Project body`
      );

      const agents = loadSubagents({ projectRoot: projectDir, userConfigDir: userDir });
      const def = agents.get("shared");
      assert.ok(def);
      assert.equal(def.description, "Project version");
      assert.equal(def.scope, "project");
    } finally {
      fs.rmSync(projectDir, { recursive: true, force: true });
      fs.rmSync(userDir, { recursive: true, force: true });
    }
  });

  test("skips invalid files and continues loading", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "test-project-"));
    try {
      fs.mkdirSync(path.join(tmpDir, ".infaix", "agents"), { recursive: true });

      // Valid agent
      fs.writeFileSync(
        path.join(tmpDir, ".infaix", "agents", "good.md"),
        `---
description: Good agent
---
Body`
      );

      // Invalid agent (no description)
      fs.writeFileSync(
        path.join(tmpDir, ".infaix", "agents", "bad.md"),
        `---
name: bad
---
Body`
      );

      const agents = loadSubagents({ projectRoot: tmpDir });
      assert.ok(agents.has("good"));
      assert.ok(!agents.has("bad"));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("loadSubagentsWithErrors", () => {
  test("collects errors from invalid files", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "test-project-"));
    try {
      fs.mkdirSync(path.join(tmpDir, ".infaix", "agents"), { recursive: true });

      // Valid
      fs.writeFileSync(
        path.join(tmpDir, ".infaix", "agents", "good.md"),
        `---
description: Good
---
Body`
      );

      // Invalid
      fs.writeFileSync(
        path.join(tmpDir, ".infaix", "agents", "bad.md"),
        `---
---
Body`
      );

      const { agents, errors } = loadSubagentsWithErrors({ projectRoot: tmpDir });
      assert.ok(agents.has("good"));
      assert.equal(errors.length, 1);
      assert.ok(errors[0].file.includes("bad.md"));
      assert.ok(errors[0].error.includes("description"));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("resolveSubagentTools", () => {
  test("returns explicit tools intersected with allTools", () => {
    const def: SubagentDefinition = {
      name: "test",
      description: "test",
      tools: ["read", "write"],
      systemPrompt: "",
      source: "",
      scope: "project",
    };

    const resolved = resolveSubagentTools(def, ["read", "write", "bash", "edit"]);
    assert.deepEqual(new Set(resolved), new Set(["read", "write"]));
  });

  test("uses read-only tools by default", () => {
    const def: SubagentDefinition = {
      name: "test",
      description: "test",
      systemPrompt: "",
      source: "",
      scope: "project",
    };

    const resolved = resolveSubagentTools(def, READ_ONLY_TOOLS.concat(["bash", "write"]));
    assert.deepEqual(new Set(resolved), new Set(READ_ONLY_TOOLS));
  });

  test("removes disallowed tools", () => {
    const def: SubagentDefinition = {
      name: "test",
      description: "test",
      tools: ["read", "write", "edit"],
      disallowedTools: ["edit"],
      systemPrompt: "",
      source: "",
      scope: "project",
    };

    const resolved = resolveSubagentTools(def, ["read", "write", "edit", "bash"]);
    assert.deepEqual(new Set(resolved), new Set(["read", "write"]));
  });

  test("always removes task tool", () => {
    const def: SubagentDefinition = {
      name: "test",
      description: "test",
      tools: ["read", "task"],
      systemPrompt: "",
      source: "",
      scope: "project",
    };

    const resolved = resolveSubagentTools(def, ["read", "task", "bash"]);
    assert.ok(!resolved.includes("task"));
    assert.ok(resolved.includes("read"));
  });

  test("handles intersection with unavailable tools", () => {
    const def: SubagentDefinition = {
      name: "test",
      description: "test",
      tools: ["read", "web_search"],
      systemPrompt: "",
      source: "",
      scope: "project",
    };

    const resolved = resolveSubagentTools(def, ["read", "bash"]);
    assert.deepEqual(resolved, ["read"]);
  });
});

describe("taskToolSpec", () => {
  test("exports valid tool specification", () => {
    assert.equal(taskToolSpec.type, "function");
    assert.equal(taskToolSpec.function.name, "task");
    assert.ok(taskToolSpec.function.description.length > 0);
    assert.ok(taskToolSpec.function.parameters.properties.subagent);
    assert.ok(taskToolSpec.function.parameters.properties.prompt);
    assert.deepEqual(taskToolSpec.function.parameters.required, ["subagent", "prompt"]);
  });
});

describe("runTask", () => {
  test("returns error for unknown subagent", async () => {
    const agents = new Map<string, SubagentDefinition>();
    const result = await runTask(
      { subagent: "unknown", prompt: "test" },
      {
        agents,
        allTools: ["read", "write"],
        budgetUsd: 1.0,
        spawnChild: async () => ({ text: "", costUsd: 0 }),
      }
    );

    assert.equal(result.ok, false);
    assert.ok(result.output.includes("Unknown subagent"));
  });

  test("returns error for invalid budget", async () => {
    const agents = new Map<string, SubagentDefinition>();
    agents.set("test", {
      name: "test",
      description: "test",
      systemPrompt: "test",
      source: "",
      scope: "project",
    });

    const result = await runTask(
      { subagent: "test", prompt: "test" },
      {
        agents,
        allTools: ["read"],
        budgetUsd: 0,
        spawnChild: async () => ({ text: "", costUsd: 0 }),
      }
    );

    assert.equal(result.ok, false);
  });

  test("returns error if subagent exceeds budget", async () => {
    const agents = new Map<string, SubagentDefinition>();
    agents.set("test", {
      name: "test",
      description: "test",
      systemPrompt: "test",
      source: "",
      scope: "project",
    });

    const result = await runTask(
      { subagent: "test", prompt: "test" },
      {
        agents,
        allTools: ["read"],
        budgetUsd: 1.0,
        spawnChild: async () => ({ text: "output", costUsd: 1.5 }),
      }
    );

    assert.equal(result.ok, false);
    assert.ok(result.output.includes("exceeded budget"));
  });

  test("successfully runs task and prefixes output", async () => {
    const agents = new Map<string, SubagentDefinition>();
    agents.set("researcher", {
      name: "researcher",
      description: "test",
      systemPrompt: "test",
      source: "",
      scope: "project",
    });

    const result = await runTask(
      { subagent: "researcher", prompt: "find info" },
      {
        agents,
        allTools: ["read"],
        budgetUsd: 1.0,
        spawnChild: async () => ({ text: "Found results", costUsd: 0.5 }),
      }
    );

    assert.equal(result.ok, true);
    assert.ok(result.output.includes("[subagent researcher result]"));
    assert.ok(result.output.includes("Found results"));
  });

  test("truncates output when exceeding maxSummaryChars", async () => {
    const agents = new Map<string, SubagentDefinition>();
    agents.set("test", {
      name: "test",
      description: "test",
      systemPrompt: "test",
      source: "",
      scope: "project",
    });

    const longOutput = "x".repeat(5000);
    const result = await runTask(
      { subagent: "test", prompt: "test" },
      {
        agents,
        allTools: ["read"],
        budgetUsd: 1.0,
        maxSummaryChars: 100,
        spawnChild: async () => ({ text: longOutput, costUsd: 0.1 }),
      }
    );

    assert.equal(result.ok, true);
    assert.ok(result.output.includes("truncated"));
    assert.ok(result.output.length < longOutput.length + 100);
  });

  test("passes resolved tools to spawnChild", async () => {
    const agents = new Map<string, SubagentDefinition>();
    agents.set("test", {
      name: "test",
      description: "test",
      tools: ["read", "bash"],
      systemPrompt: "test",
      source: "",
      scope: "project",
    });

    let capturedTools: string[] = [];
    const result = await runTask(
      { subagent: "test", prompt: "test" },
      {
        agents,
        allTools: ["read", "write", "bash"],
        budgetUsd: 1.0,
        spawnChild: async (req) => {
          capturedTools = req.tools;
          return { text: "done", costUsd: 0.1 };
        },
      }
    );

    assert.ok(result.ok);
    assert.deepEqual(new Set(capturedTools), new Set(["read", "bash"]));
  });
});

describe("READ_ONLY_TOOLS", () => {
  test("exports expected read-only tools", () => {
    assert.deepEqual(READ_ONLY_TOOLS, ["read", "ls", "grep", "glob"]);
  });
});
