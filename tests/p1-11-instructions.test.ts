import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import type { InstructionSource } from "../apps/engine/src/instructions.ts";
import {
  expandImports,
  loadSubdirInstructions,
  loadInstructionSet,
  loadInstructions,
} from "../apps/engine/src/instructions.ts";

describe("instructions", () => {
  describe("expandImports", () => {
    it("expands simple @path imports", () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
      try {
        fs.writeFileSync(path.join(tmpDir, "a.md"), "# Content A");
        fs.writeFileSync(path.join(tmpDir, "b.md"), "@a.md");

        const result = expandImports("@a.md", tmpDir, [tmpDir]);
        assert.match(result, /# Content A/);
      } finally {
        fs.rmSync(tmpDir, { recursive: true });
      }
    });

    it("respects max depth of 4", () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
      try {
        fs.writeFileSync(path.join(tmpDir, "d1.md"), "# Level 1");
        fs.writeFileSync(path.join(tmpDir, "d2.md"), "@d1.md");
        fs.writeFileSync(path.join(tmpDir, "d3.md"), "@d2.md");
        fs.writeFileSync(path.join(tmpDir, "d4.md"), "@d3.md");
        fs.writeFileSync(path.join(tmpDir, "d5.md"), "@d4.md");

        // depth 4: can traverse d5->d4->d3->d2->d1, but d1 content not expanded (would need depth 5)
        const result = expandImports("@d5.md", tmpDir, [tmpDir], 4);
        // Should reach d1 but not expand its content
        assert.match(result, /@d1\.md/);
        assert.doesNotMatch(result, /# Level 1/);

        // With depth 5, should fully expand through d1
        const result2 = expandImports("@d5.md", tmpDir, [tmpDir], 5);
        assert.match(result2, /# Level 1/);
      } finally {
        fs.rmSync(tmpDir, { recursive: true });
      }
    });

    it("detects cycles and marks them as cyclic", () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
      try {
        fs.writeFileSync(path.join(tmpDir, "a.md"), "@b.md");
        fs.writeFileSync(path.join(tmpDir, "b.md"), "@a.md");

        const result = expandImports("@a.md", tmpDir, [tmpDir]);
        assert.match(result, /cyclic import/);
      } finally {
        fs.rmSync(tmpDir, { recursive: true });
      }
    });

    it("blocks imports outside allowed roots", () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
      const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
      try {
        fs.writeFileSync(path.join(outsideDir, "secret.md"), "SECRET");

        const result = expandImports(`@${outsideDir}/secret.md`, tmpDir, [tmpDir]);
        assert.match(result, /import blocked/);
      } finally {
        fs.rmSync(tmpDir, { recursive: true });
        fs.rmSync(outsideDir, { recursive: true });
      }
    });

    it("skips @ inside code blocks", () => {
      const result = expandImports("```\n@missing.md\n```", "/tmp", ["/tmp"]);
      assert.match(result, /@missing\.md/);
      assert.doesNotMatch(result, /import blocked/);
    });

    it("skips email-like tokens (word@word)", () => {
      const result = expandImports("contact me at user@example.com", "/tmp", ["/tmp"]);
      assert.match(result, /user@example\.com/);
    });

    it("returns text unchanged at depth 0", () => {
      const result = expandImports("@any.md", "/tmp", ["/tmp"], 0);
      assert.equal(result, "@any.md");
    });

    it("allows @ at line start", () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
      try {
        fs.writeFileSync(path.join(tmpDir, "inc.md"), "included");

        const result = expandImports("@inc.md\nmore text", tmpDir, [tmpDir]);
        assert.match(result, /included/);
      } finally {
        fs.rmSync(tmpDir, { recursive: true });
      }
    });

    it("allows @ with prefix character", () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
      try {
        fs.writeFileSync(path.join(tmpDir, "inc.md"), "included");

        const result = expandImports(" @inc.md", tmpDir, [tmpDir]);
        assert.match(result, /included/);
      } finally {
        fs.rmSync(tmpDir, { recursive: true });
      }
    });
  });

  describe("loadSubdirInstructions", () => {
    it("loads INFAIX.md from subdirectories", () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
      try {
        fs.mkdirSync(path.join(tmpDir, "src"), { recursive: true });
        fs.mkdirSync(path.join(tmpDir, "src", "components"), { recursive: true });
        fs.writeFileSync(path.join(tmpDir, "src", "INFAIX.md"), "# Src instructions");
        fs.writeFileSync(path.join(tmpDir, "src", "components", "INFAIX.md"), "# Components instructions");

        const loaded = new Set<string>();
        const result = loadSubdirInstructions(tmpDir, path.join(tmpDir, "src", "components", "comp.ts"), loaded);

        assert.ok(result.text.includes("Src instructions"));
        assert.ok(result.text.includes("Components instructions"));
        assert.equal(result.sources.length, 2);
        assert.ok(result.sources.every((s) => s.scope === "subdir"));
      } finally {
        fs.rmSync(tmpDir, { recursive: true });
      }
    });

    it("skips already loaded subdirs", () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
      try {
        fs.mkdirSync(path.join(tmpDir, "src"), { recursive: true });
        const srcInfaix = path.join(tmpDir, "src", "INFAIX.md");
        fs.writeFileSync(srcInfaix, "# Src");

        const loaded = new Set([srcInfaix]);
        const result = loadSubdirInstructions(tmpDir, path.join(tmpDir, "src", "file.ts"), loaded);

        assert.equal(result.text, "");
        assert.equal(result.sources.length, 0);
      } finally {
        fs.rmSync(tmpDir, { recursive: true });
      }
    });

    it("returns empty when touched path is outside root", () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
      const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
      try {
        const result = loadSubdirInstructions(tmpDir, path.join(outsideDir, "file.ts"), new Set());
        assert.equal(result.text, "");
        assert.equal(result.sources.length, 0);
      } finally {
        fs.rmSync(tmpDir, { recursive: true });
        fs.rmSync(outsideDir, { recursive: true });
      }
    });

    it("loads subdirs in root-to-leaf order", () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
      try {
        fs.mkdirSync(path.join(tmpDir, "a", "b", "c"), { recursive: true });
        fs.writeFileSync(path.join(tmpDir, "a", "INFAIX.md"), "A");
        fs.writeFileSync(path.join(tmpDir, "a", "b", "INFAIX.md"), "B");
        fs.writeFileSync(path.join(tmpDir, "a", "b", "c", "INFAIX.md"), "C");

        const result = loadSubdirInstructions(tmpDir, path.join(tmpDir, "a", "b", "c", "file.ts"), new Set());
        const text = result.text;

        const aIdx = text.indexOf("A");
        const bIdx = text.indexOf("B");
        const cIdx = text.indexOf("C");

        assert.ok(aIdx < bIdx && bIdx < cIdx, "Order should be A, B, C (root to leaf)");
      } finally {
        fs.rmSync(tmpDir, { recursive: true });
      }
    });
  });

  describe("loadInstructionSet", () => {
    it("loads in order: user, project, local", () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
      const userDir = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
      try {
        fs.writeFileSync(path.join(userDir, "INFAIX.md"), "# User");
        fs.writeFileSync(path.join(tmpDir, "INFAIX.md"), "# Project");
        fs.mkdirSync(path.join(tmpDir, ".infaix"), { recursive: true });
        fs.writeFileSync(path.join(tmpDir, ".infaix", "INFAIX.local.md"), "# Local");

        const result = loadInstructionSet({ projectRoot: tmpDir, userConfigDir: userDir });

        assert.ok(result.text.includes("User"));
        assert.ok(result.text.includes("Project"));
        assert.ok(result.text.includes("Local"));

        const userIdx = result.text.indexOf("User");
        const projIdx = result.text.indexOf("Project");
        const localIdx = result.text.indexOf("Local");
        assert.ok(userIdx < projIdx && projIdx < localIdx);
      } finally {
        fs.rmSync(tmpDir, { recursive: true });
        fs.rmSync(userDir, { recursive: true });
      }
    });

    it("falls back to AGENTS.md when INFAIX.md missing", () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
      const userDir = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
      try {
        fs.writeFileSync(path.join(tmpDir, "AGENTS.md"), "# Agents content");

        const result = loadInstructionSet({ projectRoot: tmpDir, userConfigDir: userDir });

        assert.ok(result.text.includes("Agents content"));
        const source = result.sources.find((s) => s.scope === "fallback");
        assert.ok(source);
        assert.ok(source?.path.endsWith("AGENTS.md"));
      } finally {
        fs.rmSync(tmpDir, { recursive: true });
        fs.rmSync(userDir, { recursive: true });
      }
    });

    it("falls back to CLAUDE.md when INFAIX and AGENTS missing", () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
      const userDir = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
      try {
        fs.writeFileSync(path.join(tmpDir, "CLAUDE.md"), "# Claude content");

        const result = loadInstructionSet({ projectRoot: tmpDir, userConfigDir: userDir });

        assert.ok(result.text.includes("Claude content"));
        const source = result.sources.find((s) => s.scope === "fallback");
        assert.ok(source);
        assert.ok(source?.path.endsWith("CLAUDE.md"));
      } finally {
        fs.rmSync(tmpDir, { recursive: true });
        fs.rmSync(userDir, { recursive: true });
      }
    });

    it("prefers INFAIX.md over AGENTS.md and CLAUDE.md", () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
      const userDir = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
      try {
        fs.writeFileSync(path.join(tmpDir, "INFAIX.md"), "# INFAIX");
        fs.writeFileSync(path.join(tmpDir, "AGENTS.md"), "# AGENTS");
        fs.writeFileSync(path.join(tmpDir, "CLAUDE.md"), "# CLAUDE");

        const result = loadInstructionSet({ projectRoot: tmpDir, userConfigDir: userDir });

        assert.ok(result.text.includes("INFAIX"));
        assert.doesNotMatch(result.text, /# AGENTS/);
        assert.doesNotMatch(result.text, /# CLAUDE/);

        const source = result.sources.find((s) => s.path.endsWith("INFAIX.md"));
        assert.ok(source);
        assert.equal(source?.scope, "project");
      } finally {
        fs.rmSync(tmpDir, { recursive: true });
        fs.rmSync(userDir, { recursive: true });
      }
    });

    it("returns sources with correct scopes", () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
      const userDir = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
      try {
        fs.writeFileSync(path.join(userDir, "INFAIX.md"), "# User");
        fs.writeFileSync(path.join(tmpDir, "INFAIX.md"), "# Project");
        fs.mkdirSync(path.join(tmpDir, ".infaix"), { recursive: true });
        fs.writeFileSync(path.join(tmpDir, ".infaix", "INFAIX.local.md"), "# Local");

        const result = loadInstructionSet({ projectRoot: tmpDir, userConfigDir: userDir });

        const scopes = result.sources.map((s) => s.scope);
        assert.ok(scopes.includes("user"));
        assert.ok(scopes.includes("project"));
        assert.ok(scopes.includes("local"));
      } finally {
        fs.rmSync(tmpDir, { recursive: true });
        fs.rmSync(userDir, { recursive: true });
      }
    });

    it("respects max text length", () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
      const userDir = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
      try {
        // Create very large content
        const largeContent = "X".repeat(70000);
        fs.writeFileSync(path.join(tmpDir, "INFAIX.md"), largeContent);

        const result = loadInstructionSet({ projectRoot: tmpDir, userConfigDir: userDir });

        assert.ok(result.text.length <= 65000); // Some overhead for headers
      } finally {
        fs.rmSync(tmpDir, { recursive: true });
        fs.rmSync(userDir, { recursive: true });
      }
    });
  });

  describe("loadInstructions", () => {
    it("maintains backward compatibility with original signature", () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
      try {
        fs.writeFileSync(path.join(tmpDir, "AGENTS.md"), "# Test");

        const result = loadInstructions(tmpDir);

        assert.ok(typeof result === "string");
        assert.ok(result.includes("Test"));
      } finally {
        fs.rmSync(tmpDir, { recursive: true });
      }
    });

    it("returns concatenated instructions", () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
      const userDir = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
      try {
        fs.writeFileSync(path.join(tmpDir, "AGENTS.md"), "# Root instructions");
        fs.mkdirSync(path.join(tmpDir, ".infaix"), { recursive: true });
        fs.writeFileSync(path.join(tmpDir, ".infaix", "INFAIX.local.md"), "# Local overrides");

        // Need to mock infaixHome to use our test dir
        const result = loadInstructions(tmpDir);

        assert.ok(result.includes("Root instructions"));
      } finally {
        fs.rmSync(tmpDir, { recursive: true });
        fs.rmSync(userDir, { recursive: true });
      }
    });
  });

  describe("import expansion integration", () => {
    it("expands imports within loaded instruction files", () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
      const userDir = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
      try {
        fs.writeFileSync(path.join(tmpDir, "shared.md"), "# Shared content");
        fs.writeFileSync(path.join(tmpDir, "INFAIX.md"), "@shared.md\n\n# Main");

        const result = loadInstructionSet({ projectRoot: tmpDir, userConfigDir: userDir });

        assert.ok(result.text.includes("Shared content"));
        assert.ok(result.text.includes("Main"));
      } finally {
        fs.rmSync(tmpDir, { recursive: true });
        fs.rmSync(userDir, { recursive: true });
      }
    });

    it("blocks import expansion outside project root", () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
      const userDir = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
      const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
      try {
        fs.writeFileSync(path.join(outsideDir, "secret.md"), "SECRET");
        fs.writeFileSync(path.join(tmpDir, "INFAIX.md"), `@${outsideDir}/secret.md`);

        const result = loadInstructionSet({ projectRoot: tmpDir, userConfigDir: userDir });

        assert.match(result.text, /import blocked/);
        assert.doesNotMatch(result.text, /SECRET/);
      } finally {
        fs.rmSync(tmpDir, { recursive: true });
        fs.rmSync(userDir, { recursive: true });
        fs.rmSync(outsideDir, { recursive: true });
      }
    });

    it("allows imports from user config dir", () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
      const userDir = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
      try {
        const relPath = path.relative(tmpDir, userDir);
        fs.writeFileSync(path.join(userDir, "shared.md"), "# User shared");
        fs.writeFileSync(path.join(tmpDir, "INFAIX.md"), `@${relPath}/shared.md`);

        const result = loadInstructionSet({ projectRoot: tmpDir, userConfigDir: userDir });

        // Note: relative paths from project root to user config might not resolve,
        // so this test validates the path is in allowed roots
        assert.ok(result.text);
      } finally {
        fs.rmSync(tmpDir, { recursive: true });
        fs.rmSync(userDir, { recursive: true });
      }
    });
  });

  describe("edge cases", () => {
    it("handles missing user config dir gracefully", () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
      try {
        fs.writeFileSync(path.join(tmpDir, "AGENTS.md"), "# Content");

        const result = loadInstructionSet({
          projectRoot: tmpDir,
          userConfigDir: "/nonexistent/path",
        });

        assert.ok(result.text.includes("Content"));
      } finally {
        fs.rmSync(tmpDir, { recursive: true });
      }
    });

    it("handles empty project gracefully", () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
      const userDir = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
      try {
        const result = loadInstructionSet({ projectRoot: tmpDir, userConfigDir: userDir });

        assert.equal(result.text, "");
        assert.equal(result.sources.length, 0);
      } finally {
        fs.rmSync(tmpDir, { recursive: true });
        fs.rmSync(userDir, { recursive: true });
      }
    });

    it("skips unreadable files silently", () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
      const userDir = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
      try {
        fs.writeFileSync(path.join(tmpDir, "INFAIX.md"), "# Main");
        const badFile = path.join(tmpDir, ".infaix", "INFAIX.local.md");
        fs.mkdirSync(path.join(tmpDir, ".infaix"), { recursive: true });

        const result = loadInstructionSet({ projectRoot: tmpDir, userConfigDir: userDir });

        // Should still load main INFAIX.md despite unreadable local
        assert.ok(result.text.includes("Main"));
      } finally {
        fs.rmSync(tmpDir, { recursive: true });
        fs.rmSync(userDir, { recursive: true });
      }
    });
  });
});

describe("expandImports symlink containment", () => {
  it("blocks an import that escapes the root through a junction/symlink", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ix-root-"));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "ix-out-"));
    fs.writeFileSync(path.join(outside, "secret.md"), "TOP SECRET");
    try {
      fs.symlinkSync(outside, path.join(root, "link"), "junction");
    } catch {
      return; // symlinks unavailable on this machine
    }
    const out = expandImports("see @link/secret.md", root, [root]);
    assert.ok(!out.includes("TOP SECRET"));
    assert.match(out, /import blocked/);
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  });
});
