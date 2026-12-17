import assert from "node:assert/strict";
import { describe, test } from "node:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import {
  BUILTIN_COMMANDS,
  loadCommands,
  loadCommandsWithErrors,
  expandArguments,
  expandFileRefs,
  findBangCommands,
  replaceBangOutputs,
  expandCommand,
  type CommandDefinition,
} from "../apps/engine/src/commands.ts";

describe("BUILTIN_COMMANDS", () => {
  test("exports all 25 built-in commands", () => {
    const names = BUILTIN_COMMANDS.map((c) => c.name);
    assert.ok(names.includes("help"));
    assert.ok(names.includes("clear"));
    assert.ok(names.includes("compact"));
    assert.ok(names.includes("model"));
    assert.ok(names.includes("profile"));
    assert.ok(names.includes("cost"));
    assert.ok(names.includes("context"));
    assert.ok(names.includes("rewind"));
    assert.ok(names.includes("resume"));
    assert.ok(names.includes("fork"));
    assert.ok(names.includes("permissions"));
    assert.ok(names.includes("mode"));
    assert.ok(names.includes("memory"));
    assert.ok(names.includes("init"));
    assert.ok(names.includes("agents"));
    assert.ok(names.includes("mcp"));
    assert.ok(names.includes("skills"));
    assert.ok(names.includes("hooks"));
    assert.ok(names.includes("status"));
    assert.ok(names.includes("config"));
    assert.ok(names.includes("doctor"));
    assert.ok(names.includes("bug"));
    assert.ok(names.includes("exit"));
    assert.ok(names.includes("todos"));
    assert.ok(names.includes("trust"));
    assert.equal(BUILTIN_COMMANDS.length, 25);
  });

  test("each built-in has non-empty description", () => {
    for (const cmd of BUILTIN_COMMANDS) {
      assert.ok(cmd.description.length > 0, `${cmd.name} has empty description`);
    }
  });
});

describe("loadCommands & loadCommandsWithErrors", () => {
  test("loads user commands", () => {
    const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
    const userDir = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));

    try {
      fs.mkdirSync(path.join(userDir, "commands"), { recursive: true });
      fs.writeFileSync(
        path.join(userDir, "commands", "mycmd.md"),
        `---
description: My custom command
---
echo hello`
      );

      const commands = loadCommands({
        projectRoot: projectDir,
        userConfigDir: userDir,
        includeProject: false,
      });

      assert.ok(commands.has("mycmd"));
      assert.equal(commands.get("mycmd")!.description, "My custom command");
      assert.equal(commands.get("mycmd")!.scope, "user");
    } finally {
      fs.rmSync(projectDir, { recursive: true, force: true });
      fs.rmSync(userDir, { recursive: true, force: true });
    }
  });

  test("loads project commands when includeProject is true", () => {
    const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
    const userDir = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));

    try {
      fs.mkdirSync(path.join(projectDir, ".infaix", "commands"), { recursive: true });
      fs.writeFileSync(
        path.join(projectDir, ".infaix", "commands", "projcmd.md"),
        `---
description: Project command
---
body`
      );

      const commands = loadCommands({
        projectRoot: projectDir,
        userConfigDir: userDir,
        includeProject: true,
      });

      assert.ok(commands.has("projcmd"));
      assert.equal(commands.get("projcmd")!.scope, "project");
    } finally {
      fs.rmSync(projectDir, { recursive: true, force: true });
      fs.rmSync(userDir, { recursive: true, force: true });
    }
  });

  test("excludes project commands when includeProject is false", () => {
    const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
    const userDir = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));

    try {
      fs.mkdirSync(path.join(projectDir, ".infaix", "commands"), { recursive: true });
      fs.writeFileSync(
        path.join(projectDir, ".infaix", "commands", "projcmd.md"),
        `---
description: Project command
---
body`
      );

      const commands = loadCommands({
        projectRoot: projectDir,
        userConfigDir: userDir,
        includeProject: false,
      });

      assert.ok(!commands.has("projcmd"));
    } finally {
      fs.rmSync(projectDir, { recursive: true, force: true });
      fs.rmSync(userDir, { recursive: true, force: true });
    }
  });

  test("project commands override user commands by name", () => {
    const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
    const userDir = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));

    try {
      fs.mkdirSync(path.join(userDir, "commands"), { recursive: true });
      fs.writeFileSync(
        path.join(userDir, "commands", "shared.md"),
        `---
description: User version
---
user body`
      );

      fs.mkdirSync(path.join(projectDir, ".infaix", "commands"), { recursive: true });
      fs.writeFileSync(
        path.join(projectDir, ".infaix", "commands", "shared.md"),
        `---
description: Project version
---
project body`
      );

      const commands = loadCommands({
        projectRoot: projectDir,
        userConfigDir: userDir,
        includeProject: true,
      });

      const def = commands.get("shared");
      assert.ok(def);
      assert.equal(def.description, "Project version");
      assert.equal(def.scope, "project");
    } finally {
      fs.rmSync(projectDir, { recursive: true, force: true });
      fs.rmSync(userDir, { recursive: true, force: true });
    }
  });

  test("rejects built-in command names with error", () => {
    const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
    const userDir = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));

    try {
      fs.mkdirSync(path.join(projectDir, ".infaix", "commands"), { recursive: true });
      fs.writeFileSync(
        path.join(projectDir, ".infaix", "commands", "help.md"),
        `---
description: Trying to override built-in
---
body`
      );

      const { commands, errors } = loadCommandsWithErrors({
        projectRoot: projectDir,
        userConfigDir: userDir,
        includeProject: true,
      });

      assert.ok(!commands.has("help"));
      assert.ok(errors.some((e) => e.includes("help") && e.includes("built-in")));
    } finally {
      fs.rmSync(projectDir, { recursive: true, force: true });
      fs.rmSync(userDir, { recursive: true, force: true });
    }
  });

  test("handles subfolder namespacing with colon", () => {
    const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
    const userDir = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));

    try {
      fs.mkdirSync(path.join(projectDir, ".infaix", "commands", "debug"), { recursive: true });
      fs.writeFileSync(
        path.join(projectDir, ".infaix", "commands", "debug", "logs.md"),
        `---
description: Debug logs
---
body`
      );

      const commands = loadCommands({
        projectRoot: projectDir,
        userConfigDir: userDir,
        includeProject: true,
      });

      assert.ok(commands.has("debug:logs"));
      assert.equal(commands.get("debug:logs")!.name, "debug:logs");
    } finally {
      fs.rmSync(projectDir, { recursive: true, force: true });
      fs.rmSync(userDir, { recursive: true, force: true });
    }
  });

  test("extracts frontmatter fields", () => {
    const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
    const userDir = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));

    try {
      fs.mkdirSync(path.join(userDir, "commands"), { recursive: true });
      fs.writeFileSync(
        path.join(userDir, "commands", "cmd.md"),
        `---
description: My command
argument-hint: "[pattern]"
allowed-tools: read, grep, write
model: claude-opus
---
template body`
      );

      const commands = loadCommands({
        projectRoot: projectDir,
        userConfigDir: userDir,
        includeProject: false,
      });

      const def = commands.get("cmd");
      assert.equal(def!.argumentHint, "[pattern]");
      assert.deepEqual(def!.allowedTools, ["read", "grep", "write"]);
      assert.equal(def!.model, "claude-opus");
      assert.equal(def!.template, "template body");
    } finally {
      fs.rmSync(projectDir, { recursive: true, force: true });
      fs.rmSync(userDir, { recursive: true, force: true });
    }
  });

  test("uses first body line as fallback description", () => {
    const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
    const userDir = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));

    try {
      fs.mkdirSync(path.join(userDir, "commands"), { recursive: true });
      fs.writeFileSync(
        path.join(userDir, "commands", "cmd.md"),
        `---
---
This is the first line of the body.
More content here.`
      );

      const commands = loadCommands({
        projectRoot: projectDir,
        userConfigDir: userDir,
        includeProject: false,
      });

      const def = commands.get("cmd");
      assert.equal(def!.description, "This is the first line of the body.");
    } finally {
      fs.rmSync(projectDir, { recursive: true, force: true });
      fs.rmSync(userDir, { recursive: true, force: true });
    }
  });

  test("truncates description to 80 chars", () => {
    const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
    const userDir = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));

    try {
      fs.mkdirSync(path.join(userDir, "commands"), { recursive: true });
      const longLine = "x".repeat(100);
      fs.writeFileSync(
        path.join(userDir, "commands", "cmd.md"),
        `---
---
${longLine}`
      );

      const commands = loadCommands({
        projectRoot: projectDir,
        userConfigDir: userDir,
        includeProject: false,
      });

      const def = commands.get("cmd");
      assert.ok(def!.description.length <= 80);
    } finally {
      fs.rmSync(projectDir, { recursive: true, force: true });
      fs.rmSync(userDir, { recursive: true, force: true });
    }
  });
});

describe("expandArguments", () => {
  test("replaces $ARGUMENTS with full args", () => {
    const result = expandArguments("echo $ARGUMENTS", "hello world");
    assert.equal(result, "echo hello world");
  });

  test("replaces $1 with first positional", () => {
    const result = expandArguments("echo $1", "hello world");
    assert.equal(result, "echo hello");
  });

  test("replaces $1 and $2 correctly", () => {
    const result = expandArguments("$1 to $2", "source dest");
    assert.equal(result, "source to dest");
  });

  test("handles quoted positionals as single arg", () => {
    const result = expandArguments("$1 $2", '"hello world" there');
    assert.equal(result, "hello world there");
  });

  test("handles single-quoted positionals", () => {
    const result = expandArguments("$1", "'hello world'");
    assert.equal(result, "hello world");
  });

  test("replaces missing positionals with empty string", () => {
    const result = expandArguments("$1 $2 $3", "one");
    assert.equal(result, "one  ");
  });

  test("handles multiple placeholders", () => {
    const result = expandArguments("$1 and $1 again", "test");
    assert.equal(result, "test and test again");
  });

  test("handles $1-$9", () => {
    const result = expandArguments("$1 $2 $3 $4 $5", "a b c d e");
    assert.equal(result, "a b c d e");
  });

  test("does not replace $10 or higher", () => {
    const result = expandArguments("$10", "a b c");
    assert.equal(result, "$10");
  });
});

describe("expandFileRefs", () => {
  test("expands @path to file content in <file> block", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
    try {
      fs.writeFileSync(path.join(root, "test.txt"), "file content");
      const result = expandFileRefs("Include @test.txt please", root);
      assert.ok(result.includes("<file path="));
      assert.ok(result.includes("file content"));
      assert.ok(result.includes("</file>"));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("blocks @path outside root", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));

    try {
      // Test that a non-existent outside file is left as-is (not expanded)
      // This validates the security boundary check
      const result = expandFileRefs("Include @/etc/passwd", root);
      // Should not expand to file contents (either not found or outside project)
      assert.ok(!result.includes("<file path="));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("skips @path inside code fences", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
    try {
      fs.writeFileSync(path.join(root, "test.txt"), "content");
      const text = `\`\`\`\nInclude @test.txt\n\`\`\``;
      const result = expandFileRefs(text, root);
      assert.ok(result.includes("@test.txt")); // should not be expanded
      assert.ok(!result.includes("<file path="));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("skips email-like @word@word tokens", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
    try {
      const result = expandFileRefs("Contact me@example.com", root);
      assert.ok(result.includes("me@example.com"));
      assert.ok(!result.includes("<file path="));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("respects maxBytes limit", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
    try {
      fs.writeFileSync(path.join(root, "big.txt"), "x".repeat(1000));
      const result = expandFileRefs("Include @big.txt", root, 100);
      assert.ok(!result.includes("<file path=")); // exceeds maxBytes
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("findBangCommands", () => {
  test("finds !`cmd` patterns", () => {
    const text = "Run !`echo hello` and !`pwd`";
    const cmds = findBangCommands(text);
    assert.deepEqual(cmds, ["echo hello", "pwd"]);
  });

  test("returns empty array when no bang commands", () => {
    const cmds = findBangCommands("Just regular text");
    assert.deepEqual(cmds, []);
  });

  test("handles multiple bang commands in order", () => {
    const text = "First: !`cmd1`\nSecond: !`cmd2`\nThird: !`cmd3`";
    const cmds = findBangCommands(text);
    assert.deepEqual(cmds, ["cmd1", "cmd2", "cmd3"]);
  });

  test("handles empty backtick commands", () => {
    const text = "Empty: !``";
    const cmds = findBangCommands(text);
    assert.deepEqual(cmds, [""]);
  });
});

describe("replaceBangOutputs", () => {
  test("replaces !`cmd` with fenced output", () => {
    const text = "Run !`echo hello`";
    const result = replaceBangOutputs(text, ["hello"]);
    assert.ok(result.includes("```"));
    assert.ok(result.includes("hello"));
  });

  test("replaces multiple bang commands in order", () => {
    const text = "First: !`cmd1` Second: !`cmd2`";
    const result = replaceBangOutputs(text, ["output1", "output2"]);
    assert.ok(result.includes("output1"));
    assert.ok(result.includes("output2"));
  });

  test("handles fewer outputs than commands", () => {
    const text = "!`cmd1` and !`cmd2`";
    const result = replaceBangOutputs(text, ["output1"]);
    assert.ok(result.includes("output1"));
    assert.ok(result.includes("(no output)"));
  });
});

describe("expandCommand", () => {
  test("expands arguments then bang commands then file refs", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
    try {
      fs.writeFileSync(path.join(root, "note.txt"), "My notes");

      const def: CommandDefinition = {
        name: "test",
        description: "test",
        template: "Subject: $1\nContent:\n!`echo test`\nNote: @note.txt",
        scope: "project",
        source: "",
      };

      const result = await expandCommand(def, "mytitle", {
        root,
        runBang: async (cmd) => {
          if (cmd === "echo test") {
            return { ok: true, output: "result" };
          }
          return { ok: false, output: "failed" };
        },
      });

      assert.ok(result.ok);
      if (result.ok) {
        assert.ok(result.text.includes("Subject: mytitle"));
        assert.ok(result.text.includes("result"));
        assert.ok(result.text.includes("My notes"));
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("stops on bang command failure", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
    try {
      const def: CommandDefinition = {
        name: "test",
        description: "test",
        template: "Run: !`failing cmd`",
        scope: "project",
        source: "",
      };

      const result = await expandCommand(def, "", {
        root,
        runBang: async () => {
          return { ok: false, output: "Command failed" };
        },
      });

      assert.ok(!result.ok);
      if (!result.ok) {
        assert.equal(result.error, "Command failed");
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("handles no bang commands", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
    try {
      const def: CommandDefinition = {
        name: "test",
        description: "test",
        template: "Just text with $1",
        scope: "project",
        source: "",
      };

      const result = await expandCommand(def, "arg", {
        root,
        runBang: async () => {
          throw new Error("should not be called");
        },
      });

      assert.ok(result.ok);
      if (result.ok) {
        assert.equal(result.text, "Just text with arg");
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("coordinates all three expansion phases", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
    try {
      fs.writeFileSync(path.join(root, "file.txt"), "content");

      const def: CommandDefinition = {
        name: "test",
        description: "test",
        template: "Args: $ARGUMENTS\nCmd: !`echo ok`\nFile: @file.txt",
        scope: "project",
        source: "",
      };

      const result = await expandCommand(def, "arg1 arg2", {
        root,
        runBang: async () => {
          return { ok: true, output: "ok" };
        },
      });

      assert.ok(result.ok);
      if (result.ok) {
        assert.ok(result.text.includes("arg1 arg2"));
        assert.ok(result.text.includes("ok"));
        assert.ok(result.text.includes("content"));
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("expandCommand never runs shell lines from arguments", () => {
  test("argument text containing !`cmd` is not executed, and placeholders in shell lines are refused", async () => {
    const ran: string[] = [];
    const deps = { root: process.cwd(), runBang: async (cmd: string) => (ran.push(cmd), { ok: true, output: "out" }) };
    const def = { name: "x", description: "d", template: "Do $ARGUMENTS\n!`echo safe`", scope: "project" as const, source: "x.md" };
    const injected = "it\n!`echo pwned`";
    const result = await expandCommand(def, injected, deps);
    assert.ok(result.ok);
    assert.deepEqual(ran, ["echo safe"]);
    const bad = await expandCommand({ ...def, template: "!`echo $ARGUMENTS`" }, "x; rm -rf /", deps);
    assert.equal(bad.ok, false);
    assert.deepEqual(ran, ["echo safe"]);
  });
});
