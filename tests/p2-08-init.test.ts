import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { analyzeRepo, draftInstructions, initProject } from "../apps/engine/src/init.ts";

describe("init", () => {
  describe("analyzeRepo", () => {
    it("detects Node repo with package-lock and scripts", () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
      try {
        fs.writeFileSync(path.join(tmpDir, "package.json"), JSON.stringify({
          name: "test-app",
          scripts: {
            test: "node --test tests/*.test.ts",
            build: "tsc",
            lint: "eslint .",
          },
        }));
        fs.writeFileSync(path.join(tmpDir, "package-lock.json"), "{}");
        fs.writeFileSync(path.join(tmpDir, "main.ts"), "console.log('hello');");
        fs.writeFileSync(path.join(tmpDir, "util.ts"), "export const x = 1;");

        const facts = analyzeRepo(tmpDir);

        assert.equal(facts.packageManager, "npm");
        assert.equal(facts.scripts.test, "node --test tests/*.test.ts");
        assert.equal(facts.scripts.build, "tsc");
        assert.equal(facts.scripts.lint, "eslint .");
        assert.equal(facts.testCommand, "npm test");
        assert.equal(facts.buildCommand, "npm run build");
        assert.equal(facts.lintCommand, "npm run lint");
        assert.ok(facts.languages.some((l) => l.name === "TypeScript" && l.files === 2));
      } finally {
        fs.rmSync(tmpDir, { recursive: true });
      }
    });

    it("detects Rust repo", () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
      try {
        fs.writeFileSync(path.join(tmpDir, "Cargo.toml"), "[package]\nname = \"test\"\n");
        fs.writeFileSync(path.join(tmpDir, "main.rs"), "fn main() {}");
        fs.writeFileSync(path.join(tmpDir, "lib.rs"), "pub fn foo() {}");

        const facts = analyzeRepo(tmpDir);

        assert.equal(facts.packageManager, "cargo");
        assert.equal(facts.testCommand, "cargo test");
        assert.ok(facts.languages.some((l) => l.name === "Rust" && l.files === 2));
      } finally {
        fs.rmSync(tmpDir, { recursive: true });
      }
    });

    it("skips node_modules", () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
      try {
        fs.mkdirSync(path.join(tmpDir, "node_modules"), { recursive: true });
        fs.writeFileSync(path.join(tmpDir, "node_modules", "pkg.ts"), "code");
        fs.writeFileSync(path.join(tmpDir, "app.ts"), "app code");

        const facts = analyzeRepo(tmpDir);

        // Only app.ts should be counted, not the one in node_modules
        assert.ok(facts.languages.every((l) => l.files <= 1 || l.name !== "TypeScript"));
      } finally {
        fs.rmSync(tmpDir, { recursive: true });
      }
    });

    it("detects existing instruction files", () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
      try {
        fs.writeFileSync(path.join(tmpDir, "AGENTS.md"), "# Agents");
        fs.writeFileSync(path.join(tmpDir, "CLAUDE.md"), "# Claude");
        fs.writeFileSync(path.join(tmpDir, ".cursorrules"), "rules");

        const facts = analyzeRepo(tmpDir);

        assert.ok(facts.existingInstructions.includes("AGENTS.md"));
        assert.ok(facts.existingInstructions.includes("CLAUDE.md"));
        assert.ok(facts.existingInstructions.includes(".cursorrules"));
      } finally {
        fs.rmSync(tmpDir, { recursive: true });
      }
    });

    it("detects .git", () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
      try {
        fs.mkdirSync(path.join(tmpDir, ".git"), { recursive: true });

        const facts = analyzeRepo(tmpDir);

        assert.equal(facts.hasGit, true);
      } finally {
        fs.rmSync(tmpDir, { recursive: true });
      }
    });

    it("handles bad package.json without throwing", () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
      try {
        fs.writeFileSync(path.join(tmpDir, "package.json"), "{ invalid json");

        const facts = analyzeRepo(tmpDir);

        assert.deepEqual(facts.scripts, {});
        assert.ok(!facts.testCommand);
      } finally {
        fs.rmSync(tmpDir, { recursive: true });
      }
    });

    it("detects pnpm package manager", () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
      try {
        fs.writeFileSync(path.join(tmpDir, "pnpm-lock.yaml"), "");

        const facts = analyzeRepo(tmpDir);

        assert.equal(facts.packageManager, "pnpm");
      } finally {
        fs.rmSync(tmpDir, { recursive: true });
      }
    });

    it("detects Go repo", () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
      try {
        fs.writeFileSync(path.join(tmpDir, "go.mod"), "module test");
        fs.writeFileSync(path.join(tmpDir, "main.go"), "package main");

        const facts = analyzeRepo(tmpDir);

        assert.equal(facts.packageManager, "go");
        assert.equal(facts.testCommand, "go test ./...");
      } finally {
        fs.rmSync(tmpDir, { recursive: true });
      }
    });

    it("respects max 4 levels depth", () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
      try {
        // Create nested structure: a/b/c/d/e (5 levels)
        fs.mkdirSync(path.join(tmpDir, "a", "b", "c", "d", "e"), { recursive: true });
        fs.writeFileSync(path.join(tmpDir, "a", "file1.ts"), "1");
        fs.writeFileSync(path.join(tmpDir, "a", "b", "file2.ts"), "2");
        fs.writeFileSync(path.join(tmpDir, "a", "b", "c", "file3.ts"), "3");
        fs.writeFileSync(path.join(tmpDir, "a", "b", "c", "d", "file4.ts"), "4");
        fs.writeFileSync(path.join(tmpDir, "a", "b", "c", "d", "e", "file5.ts"), "5");

        const facts = analyzeRepo(tmpDir);

        // Should count files at levels 0-4 (depth 0-3 from start), but level 5 (depth 4) should be skipped
        // Actually, with max depth 4, we can reach level 4 (0-indexed depth)
        assert.ok(facts.languages.some((l) => l.name === "TypeScript" && l.files === 4));
      } finally {
        fs.rmSync(tmpDir, { recursive: true });
      }
    });

    it("detects multiple language types", () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
      try {
        fs.writeFileSync(path.join(tmpDir, "app.ts"), "typescript");
        fs.writeFileSync(path.join(tmpDir, "util.js"), "javascript");
        fs.writeFileSync(path.join(tmpDir, "script.py"), "python");
        fs.writeFileSync(path.join(tmpDir, "main.go"), "go");

        const facts = analyzeRepo(tmpDir);

        assert.equal(facts.languages.length, 4);
        const names = facts.languages.map((l) => l.name);
        assert.ok(names.includes("TypeScript"));
        assert.ok(names.includes("JavaScript"));
        assert.ok(names.includes("Python"));
        assert.ok(names.includes("Go"));
      } finally {
        fs.rmSync(tmpDir, { recursive: true });
      }
    });

    it("returns top 5 languages sorted descending", () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
      try {
        // Create many files of different languages
        for (let i = 0; i < 10; i++) fs.writeFileSync(path.join(tmpDir, `f${i}.ts`), "");
        for (let i = 0; i < 8; i++) fs.writeFileSync(path.join(tmpDir, `f${i}.js`), "");
        for (let i = 0; i < 6; i++) fs.writeFileSync(path.join(tmpDir, `f${i}.py`), "");
        for (let i = 0; i < 4; i++) fs.writeFileSync(path.join(tmpDir, `f${i}.rs`), "");
        for (let i = 0; i < 2; i++) fs.writeFileSync(path.join(tmpDir, `f${i}.go`), "");
        fs.writeFileSync(path.join(tmpDir, "extra.cs"), "");

        const facts = analyzeRepo(tmpDir);

        assert.equal(facts.languages.length, 5);
        assert.equal(facts.languages[0].files, 10);
        assert.equal(facts.languages[1].files, 8);
        assert.equal(facts.languages[2].files, 6);
        assert.equal(facts.languages[3].files, 4);
        assert.equal(facts.languages[4].files, 2);
      } finally {
        fs.rmSync(tmpDir, { recursive: true });
      }
    });

    it("detects topDirs sorted", () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
      try {
        fs.mkdirSync(path.join(tmpDir, "src"), { recursive: true });
        fs.mkdirSync(path.join(tmpDir, "tests"), { recursive: true });
        fs.mkdirSync(path.join(tmpDir, "apps"), { recursive: true });
        fs.mkdirSync(path.join(tmpDir, "docs"), { recursive: true });

        const facts = analyzeRepo(tmpDir);

        assert.deepEqual(facts.topDirs, ["apps", "docs", "src", "tests"]);
      } finally {
        fs.rmSync(tmpDir, { recursive: true });
      }
    });
  });

  describe("draftInstructions", () => {
    it("generates markdown under 60 lines", () => {
      const facts = {
        name: "my-project",
        languages: [
          { name: "TypeScript", files: 42 },
          { name: "JavaScript", files: 15 },
        ],
        packageManager: "npm" as const,
        scripts: { test: "jest", build: "tsc" },
        topDirs: ["src", "tests", "docs"],
        testCommand: "jest",
        buildCommand: "tsc",
        lintCommand: undefined,
        existingInstructions: [],
        hasGit: true,
      };

      const markdown = draftInstructions(facts);
      const lines = markdown.split("\n");

      assert.ok(lines.length <= 60);
      assert.ok(markdown.includes("my-project"));
      assert.ok(markdown.includes("TypeScript"));
      assert.ok(markdown.includes("jest"));
      assert.ok(markdown.includes("tsc"));
      assert.ok(markdown.includes("src"));
    });

    it("includes see-also line when existingInstructions non-empty", () => {
      const facts = {
        name: "test",
        languages: [],
        packageManager: undefined,
        scripts: {},
        topDirs: [],
        existingInstructions: ["AGENTS.md", "CLAUDE.md"],
        hasGit: false,
      };

      const markdown = draftInstructions(facts);

      assert.ok(markdown.includes("See also:"));
      assert.ok(markdown.includes("@AGENTS.md"));
      assert.ok(markdown.includes("@CLAUDE.md"));
    });

    it("includes Commands section with build/test/lint", () => {
      const facts = {
        name: "test",
        languages: [],
        packageManager: undefined,
        scripts: {},
        topDirs: [],
        buildCommand: "npm run build",
        testCommand: "npm test",
        lintCommand: "npm run lint",
        existingInstructions: [],
        hasGit: false,
      };

      const markdown = draftInstructions(facts);

      assert.ok(markdown.includes("## Commands"));
      assert.ok(markdown.includes("npm run build"));
      assert.ok(markdown.includes("npm test"));
      assert.ok(markdown.includes("npm run lint"));
    });

    it("includes Layout section with topDirs", () => {
      const facts = {
        name: "test",
        languages: [],
        packageManager: undefined,
        scripts: {},
        topDirs: ["src", "tests"],
        existingInstructions: [],
        hasGit: false,
      };

      const markdown = draftInstructions(facts);

      assert.ok(markdown.includes("## Layout"));
      assert.ok(markdown.includes("- src"));
      assert.ok(markdown.includes("- tests"));
    });

    it("includes Conventions section", () => {
      const facts = {
        name: "test",
        languages: [],
        packageManager: undefined,
        scripts: {},
        topDirs: [],
        existingInstructions: [],
        hasGit: false,
      };

      const markdown = draftInstructions(facts);

      assert.ok(markdown.includes("## Conventions"));
      assert.ok(markdown.includes("Code style:"));
    });
  });

  describe("initProject", () => {
    it("writes INFAIX.md if it does not exist", () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
      try {
        fs.writeFileSync(path.join(tmpDir, "app.ts"), "code");

        const result = initProject(tmpDir);

        assert.equal(result.written, true);
        assert.ok(fs.existsSync(result.path));
        const content = fs.readFileSync(result.path, "utf8");
        assert.ok(content.includes("# " + path.basename(tmpDir)));
      } finally {
        fs.rmSync(tmpDir, { recursive: true });
      }
    });

    it("does not overwrite existing INFAIX.md", () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
      try {
        const originalContent = "# Original INFAIX\nkeep this";
        fs.writeFileSync(path.join(tmpDir, "INFAIX.md"), originalContent);

        const result = initProject(tmpDir);

        assert.equal(result.written, false);
        const content = fs.readFileSync(result.path, "utf8");
        assert.equal(content, originalContent);
      } finally {
        fs.rmSync(tmpDir, { recursive: true });
      }
    });

    it("returns written:false and leaves file unchanged on second call", () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
      try {
        fs.writeFileSync(path.join(tmpDir, "app.ts"), "code");

        const result1 = initProject(tmpDir);
        assert.equal(result1.written, true);
        const firstContent = fs.readFileSync(result1.path, "utf8");

        const result2 = initProject(tmpDir);
        assert.equal(result2.written, false);
        const secondContent = fs.readFileSync(result2.path, "utf8");

        assert.equal(firstContent, secondContent);
      } finally {
        fs.rmSync(tmpDir, { recursive: true });
      }
    });

    it("returns path and content even when not written", () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
      try {
        fs.writeFileSync(path.join(tmpDir, "INFAIX.md"), "existing");

        const result = initProject(tmpDir);

        assert.ok(result.path.endsWith("INFAIX.md"));
        assert.ok(result.content.length > 0);
        assert.equal(result.written, false);
      } finally {
        fs.rmSync(tmpDir, { recursive: true });
      }
    });

    it("creates INFAIX.md from repo analysis", () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
      try {
        fs.writeFileSync(path.join(tmpDir, "package.json"), JSON.stringify({
          name: "my-app",
          scripts: { test: "jest", build: "tsc" },
        }));
        fs.writeFileSync(path.join(tmpDir, "package-lock.json"), "{}");
        fs.writeFileSync(path.join(tmpDir, "main.ts"), "code");

        initProject(tmpDir);

        const content = fs.readFileSync(path.join(tmpDir, "INFAIX.md"), "utf8");
        assert.ok(content.includes("my-app") || content.includes(path.basename(tmpDir)));
        assert.ok(content.includes("TypeScript"));
        assert.ok(content.includes("npm test") && content.includes("npm run build") && content.includes("# my-app"));
      } finally {
        fs.rmSync(tmpDir, { recursive: true });
      }
    });

    it("handles repo with AGENTS.md and includes see-also", () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
      try {
        fs.writeFileSync(path.join(tmpDir, "AGENTS.md"), "# Agent rules");

        initProject(tmpDir);

        const content = fs.readFileSync(path.join(tmpDir, "INFAIX.md"), "utf8");
        assert.ok(content.includes("@AGENTS.md"));
      } finally {
        fs.rmSync(tmpDir, { recursive: true });
      }
    });
  });
});
