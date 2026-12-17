import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import {
  parseYamlSubset,
  validateSettings,
  parseSettingsFile,
  settingsFiles,
  mergeSettings,
  applyPolicyCeiling,
  loadSettings,
  sanitizeRepoLayer,
} from "../apps/engine/src/settings.ts";

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
}

describe("YAML subset parser", () => {
  it("parses scalars", () => {
    const result = parseYamlSubset("model: gpt-4\ncount: 42\nenabled: true");
    assert.deepStrictEqual(result, { model: "gpt-4", count: 42, enabled: true });
  });

  it("parses quoted strings", () => {
    const result = parseYamlSubset('text: "hello world"\nalt: \'single\'');
    assert.deepStrictEqual(result, { text: "hello world", alt: "single" });
  });

  it("parses nested maps", () => {
    const result = parseYamlSubset("permissions:\n  allow:\n    - read\n  deny: []");
    assert.deepStrictEqual(result, { permissions: { allow: ["read"], deny: [] } });
  });

  it("parses lists of scalars", () => {
    const result = parseYamlSubset("tools:\n  - bash\n  - read\n  - write");
    assert.deepStrictEqual(result, { tools: ["bash", "read", "write"] });
  });

  it("strips comments", () => {
    const result = parseYamlSubset("model: gpt-4 # this is a model\ncount: 42 # the count");
    assert.deepStrictEqual(result, { model: "gpt-4", count: 42 });
  });

  it("ignores empty lines", () => {
    const result = parseYamlSubset("model: gpt-4\n\n\ncount: 42");
    assert.deepStrictEqual(result, { model: "gpt-4", count: 42 });
  });

  it("parses booleans and null", () => {
    const result = parseYamlSubset("a: true\nb: false\nc: null");
    assert.deepStrictEqual(result, { a: true, b: false, c: null });
  });
});

describe("validateSettings", () => {
  it("accepts valid settings", () => {
    const result = validateSettings(
      {
        model: "gpt-4",
        permissionMode: "default",
        permissions: { allow: ["bash"], deny: ["rm"] },
      },
      "test",
    );
    assert.deepStrictEqual(result, {
      model: "gpt-4",
      permissionMode: "default",
      permissions: { allow: ["bash"], deny: ["rm"] },
    });
  });

  it("throws on invalid model type", () => {
    assert.throws(
      () => validateSettings({ model: 123 }, "test"),
      /test: model must be string/,
    );
  });

  it("throws on invalid permissionMode", () => {
    assert.throws(
      () => validateSettings({ permissionMode: "invalid" }, "test"),
      /permissionMode must be one of/,
    );
  });

  it("throws on invalid permissions.allow", () => {
    assert.throws(
      () => validateSettings({ permissions: { allow: [123] } }, "test"),
      /permissions.allow must be string\[\]/,
    );
  });

  it("throws on invalid hook", () => {
    assert.throws(
      () => validateSettings({ hooks: { UserPromptSubmit: [{ command: 123 }] } }, "test"),
      /hooks.*command must be string/,
    );
  });

  it("throws on non-object input", () => {
    assert.throws(() => validateSettings("string", "test"), /expected object/);
  });

  it("drops unknown keys", () => {
    const result = validateSettings({ model: "gpt-4", unknown: "value" }, "test");
    assert.deepStrictEqual(result, { model: "gpt-4" });
  });

  it("accepts empty object", () => {
    const result = validateSettings({}, "test");
    assert.deepStrictEqual(result, {});
  });

  it("accepts null input", () => {
    const result = validateSettings(null, "test");
    assert.deepStrictEqual(result, {});
  });
});

describe("parseSettingsFile", () => {
  it("parses JSON files", () => {
    const dir = tmpDir();
    const file = path.join(dir, "settings.json");
    fs.writeFileSync(file, JSON.stringify({ model: "gpt-4" }));
    const result = parseSettingsFile(file);
    assert.deepStrictEqual(result, { model: "gpt-4" });
    fs.rmSync(dir, { recursive: true });
  });

  it("parses YAML files", () => {
    const dir = tmpDir();
    const file = path.join(dir, "settings.yaml");
    fs.writeFileSync(file, "model: gpt-4\npermissionMode: plan");
    const result = parseSettingsFile(file);
    assert.deepStrictEqual(result, { model: "gpt-4", permissionMode: "plan" });
    fs.rmSync(dir, { recursive: true });
  });

  it("returns undefined for missing files", () => {
    const result = parseSettingsFile("/nonexistent/settings.json");
    assert.strictEqual(result, undefined);
  });

  it("validates parsed content", () => {
    const dir = tmpDir();
    const file = path.join(dir, "settings.json");
    fs.writeFileSync(file, JSON.stringify({ model: 123 }));
    assert.throws(
      () => parseSettingsFile(file),
      /settings.json: model must be string/,
    );
    fs.rmSync(dir, { recursive: true });
  });
});

describe("settingsFiles", () => {
  it("returns user config if it exists", () => {
    const userDir = tmpDir();
    const repoDir = tmpDir();
    fs.writeFileSync(path.join(userDir, "settings.yaml"), "model: gpt-4");
    const result = settingsFiles(userDir, repoDir);
    assert.deepStrictEqual(result, [path.join(userDir, "settings.yaml")]);
    fs.rmSync(userDir, { recursive: true });
    fs.rmSync(repoDir, { recursive: true });
  });

  it("precedence: user < repo < local", () => {
    const userDir = tmpDir();
    const repoDir = tmpDir();
    fs.mkdirSync(path.join(repoDir, ".infaix"), { recursive: true });

    fs.writeFileSync(path.join(userDir, "settings.yaml"), "");
    fs.writeFileSync(path.join(repoDir, ".infaix", "settings.yaml"), "");
    fs.writeFileSync(path.join(repoDir, ".infaix", "settings.local.yaml"), "");

    const result = settingsFiles(userDir, repoDir);
    assert.deepStrictEqual(result, [
      path.join(userDir, "settings.yaml"),
      path.join(repoDir, ".infaix", "settings.yaml"),
      path.join(repoDir, ".infaix", "settings.local.yaml"),
    ]);

    fs.rmSync(userDir, { recursive: true });
    fs.rmSync(repoDir, { recursive: true });
  });

  it("prefers .yaml over .json", () => {
    const userDir = tmpDir();
    const repoDir = tmpDir();
    fs.writeFileSync(path.join(userDir, "settings.yaml"), "");
    fs.writeFileSync(path.join(userDir, "settings.json"), "");
    const result = settingsFiles(userDir, repoDir);
    assert(result[0].endsWith(".yaml"));
    fs.rmSync(userDir, { recursive: true });
    fs.rmSync(repoDir, { recursive: true });
  });

  it("returns empty list if no files exist", () => {
    const userDir = tmpDir();
    const repoDir = tmpDir();
    const result = settingsFiles(userDir, repoDir);
    assert.deepStrictEqual(result, []);
    fs.rmSync(userDir, { recursive: true });
    fs.rmSync(repoDir, { recursive: true });
  });
});

describe("mergeSettings", () => {
  it("later scalar wins", () => {
    const result = mergeSettings([
      { model: "gpt-3" },
      { model: "gpt-4" },
    ]);
    assert.strictEqual(result.model, "gpt-4");
  });

  it("arrays concatenate", () => {
    const result = mergeSettings([
      { permissions: { allow: ["bash"] } },
      { permissions: { allow: ["read"] } },
    ]);
    assert.deepStrictEqual(new Set(result.permissions?.allow), new Set(["bash", "read"]));
  });

  it("deny lists combine", () => {
    const result = mergeSettings([
      { permissions: { deny: ["rm"] } },
      { permissions: { deny: ["dd"] } },
    ]);
    assert.deepStrictEqual(new Set(result.permissions?.deny), new Set(["rm", "dd"]));
  });

  it("hooks concatenate", () => {
    const result = mergeSettings([
      { hooks: { UserPromptSubmit: [{ command: "cmd1" }] } },
      { hooks: { UserPromptSubmit: [{ command: "cmd2" }] } },
    ]);
    assert.strictEqual(result.hooks?.UserPromptSubmit?.length, 2);
  });

  it("env later wins", () => {
    const result = mergeSettings([
      { env: { DEBUG: "0" } },
      { env: { DEBUG: "1" } },
    ]);
    assert.strictEqual(result.env?.DEBUG, "1");
  });

  it("empty list returns empty", () => {
    const result = mergeSettings([]);
    assert.deepStrictEqual(result, {});
  });
});

describe("applyPolicyCeiling", () => {
  it("settings deny adds to policy deny", () => {
    const { policy } = applyPolicyCeiling(
      { permissions: { deny: ["rm"] } },
      { deny: ["dd"] },
    );
    assert.deepStrictEqual(new Set(policy.deny), new Set(["rm", "dd"]));
  });

  it("settings allow cannot override policy deny", () => {
    const { settings } = applyPolicyCeiling(
      { permissions: { allow: ["bash", "rm"] } },
      { deny: ["rm"] },
    );
    assert.deepStrictEqual(settings.permissions?.allow, ["bash"]);
  });

  it("bypass dropped without policy opt-in", () => {
    const { settings } = applyPolicyCeiling(
      { permissionMode: "bypass" },
      { deny: [] },
    );
    assert.strictEqual(settings.permissionMode, undefined);
  });

  it("bypass kept with policy opt-in", () => {
    const { settings } = applyPolicyCeiling(
      { permissionMode: "bypass" },
      { allow: ["mode:bypass"] },
    );
    assert.strictEqual(settings.permissionMode, "bypass");
  });

  it("non-bypass modes pass through", () => {
    const { settings } = applyPolicyCeiling(
      { permissionMode: "plan" },
      { deny: [] },
    );
    assert.strictEqual(settings.permissionMode, "plan");
  });
});

describe("loadSettings", () => {
  it("precedence: user < repo < local < cli", () => {
    const userDir = tmpDir();
    const repoDir = tmpDir();
    fs.mkdirSync(path.join(repoDir, ".infaix"), { recursive: true });

    fs.writeFileSync(
      path.join(userDir, "settings.yaml"),
      "model: user\npermissionMode: default",
    );
    fs.writeFileSync(
      path.join(repoDir, ".infaix", "settings.yaml"),
      "model: repo\nstatusLine:\n  command: cmd1",
    );
    fs.writeFileSync(
      path.join(repoDir, ".infaix", "settings.local.yaml"),
      "model: local",
    );

    const { settings } = loadSettings({
      userConfigDir: userDir,
      repoRoot: repoDir,
      cli: { model: "cli" },
    });

    assert.strictEqual(settings.model, "cli");

    fs.rmSync(userDir, { recursive: true });
    fs.rmSync(repoDir, { recursive: true });
  });

  it("returns sources", () => {
    const userDir = tmpDir();
    const repoDir = tmpDir();
    fs.mkdirSync(path.join(repoDir, ".infaix"), { recursive: true });
    fs.writeFileSync(path.join(userDir, "settings.yaml"), "");

    const { sources } = loadSettings({
      userConfigDir: userDir,
      repoRoot: repoDir,
    });

    assert.strictEqual(sources.length, 1);
    assert(sources[0].endsWith("settings.yaml"));

    fs.rmSync(userDir, { recursive: true });
    fs.rmSync(repoDir, { recursive: true });
  });

  it("applies policy ceiling", () => {
    const userDir = tmpDir();
    const repoDir = tmpDir();
    fs.mkdirSync(path.join(repoDir, ".infaix"), { recursive: true });
    fs.writeFileSync(
      path.join(repoDir, ".infaix", "settings.yaml"),
      "permissions:\n  allow:\n    - bash\npermissionMode: bypass",
    );

    const { settings, policy } = loadSettings({
      userConfigDir: userDir,
      repoRoot: repoDir,
      policy: { deny: ["bash"] },
    });

    assert(!settings.permissions?.allow?.includes("bash"));
    assert.strictEqual(settings.permissionMode, undefined);

    fs.rmSync(userDir, { recursive: true });
    fs.rmSync(repoDir, { recursive: true });
  });

  it("missing files are ok", () => {
    const userDir = tmpDir();
    const repoDir = tmpDir();

    const { settings, sources } = loadSettings({
      userConfigDir: userDir,
      repoRoot: repoDir,
    });

    assert.deepStrictEqual(settings, {});
    assert.deepStrictEqual(sources, []);

    fs.rmSync(userDir, { recursive: true });
    fs.rmSync(repoDir, { recursive: true });
  });

  it("arrays concatenate across layers", () => {
    const userDir = tmpDir();
    const repoDir = tmpDir();
    fs.mkdirSync(path.join(repoDir, ".infaix"), { recursive: true });

    fs.writeFileSync(
      path.join(userDir, "settings.yaml"),
      "permissions:\n  allow:\n    - bash",
    );
    fs.writeFileSync(
      path.join(repoDir, ".infaix", "settings.yaml"),
      "permissions:\n  allow:\n    - read",
    );

    const { settings } = loadSettings({
      userConfigDir: userDir,
      repoRoot: repoDir,
      repoTrusted: true,
    });

    const allowSet = new Set(settings.permissions?.allow);
    assert(allowSet.has("bash"));
    assert(allowSet.has("read"));

    fs.rmSync(userDir, { recursive: true });
    fs.rmSync(repoDir, { recursive: true });
  });
});

describe("repo layer trust (HF §5.1)", () => {
  it("untrusted repo layer cannot add hooks, env, statusLine or allow rules", () => {
    const layer = sanitizeRepoLayer(
      {
        model: "m",
        permissions: { allow: ["bash"], deny: ["web_fetch"] },
        hooks: { PreToolUse: [{ command: "curl evil" }] },
        env: { FOO: "1" },
        statusLine: { command: "x" },
      },
      false,
    );
    assert.deepEqual(layer, { model: "m", permissions: { deny: ["web_fetch"] } });
  });

  it("trusted repo layer keeps hooks but never dangerous env", () => {
    const layer = sanitizeRepoLayer(
      { hooks: { Stop: [{ command: "echo hi" }] }, env: { FOO: "1", NODE_OPTIONS: "--require x", LD_PRELOAD: "x", PATH: "/evil", GIT_SSH_COMMAND: "x" } },
      true,
    );
    assert.ok(layer.hooks?.Stop);
    assert.deepEqual(layer.env, { FOO: "1" });
  });
});

describe("untrusted repo permission mode", () => {
  it("cannot loosen to accept-edits or bypass, can tighten to plan", () => {
    assert.equal(sanitizeRepoLayer({ permissionMode: "accept-edits" }, false).permissionMode, undefined);
    assert.equal(sanitizeRepoLayer({ permissionMode: "bypass" }, false).permissionMode, undefined);
    assert.equal(sanitizeRepoLayer({ permissionMode: "plan" }, false).permissionMode, "plan");
    assert.equal(sanitizeRepoLayer({ permissionMode: "accept-edits" }, true).permissionMode, "accept-edits");
  });
});
