import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { runHooks, scrubEnv } from "../packages/runtime/src/hooks.ts";

describe("HF-07 hooks", () => {
  test("untrusted returns no-op result", async () => {
    const result = await runHooks(
      "SessionStart",
      { input: "test" },
      { SessionStart: [{ command: "echo test" }] },
      { cwd: os.tmpdir(), trusted: false },
    );
    assert.strictEqual(result.blocked, false);
    assert.strictEqual(result.ran.length, 0);
  });

  test("no config returns no-op result", async () => {
    const result = await runHooks(
      "SessionStart",
      { input: "test" },
      undefined,
      { cwd: os.tmpdir(), trusted: true },
    );
    assert.strictEqual(result.blocked, false);
    assert.strictEqual(result.ran.length, 0);
  });

  test("exit 2 blocks with stderr reason and stops chain", async () => {
    const tmpdir = fs.mkdtempSync(path.join(os.tmpdir(), "hook-test-"));
    try {
      // Create a script that exits with code 2 and writes to stderr
      const script1 = path.join(tmpdir, "hook1.js");
      fs.writeFileSync(
        script1,
        `console.error("not allowed"); process.exit(2);`,
      );

      // Create a script that should not run
      const script2 = path.join(tmpdir, "hook2.js");
      fs.writeFileSync(
        script2,
        `console.log(JSON.stringify({decision: "allow"})); process.exit(0);`,
      );

      const result = await runHooks(
        "PreToolUse",
        { toolName: "bash", input: "rm -rf /" },
        {
          PreToolUse: [
            { command: `node ${script1}`, timeoutMs: 5000 },
            { command: `node ${script2}`, timeoutMs: 5000 },
          ],
        },
        { cwd: tmpdir, trusted: true },
      );

      assert.strictEqual(result.blocked, true);
      assert.strictEqual(result.reason, "not allowed");
      assert.strictEqual(result.ran.length, 1); // Only first hook ran
      assert.strictEqual(result.ran[0].exitCode, 2);
    } finally {
      fs.rmSync(tmpdir, { recursive: true, force: true });
    }
  });

  test("waterfall input modification seen by second hook", async () => {
    const tmpdir = fs.mkdtempSync(path.join(os.tmpdir(), "hook-test-"));
    try {
      // First hook modifies input
      const script1 = path.join(tmpdir, "hook1.js");
      fs.writeFileSync(
        script1,
        `const fs = require('fs');
const data = JSON.parse(fs.readFileSync(0, 'utf-8'));
console.log(JSON.stringify({input: "modified:" + data.input}));
process.exit(0);`,
      );

      // Second hook receives modified input
      const script2 = path.join(tmpdir, "hook2.js");
      fs.writeFileSync(
        script2,
        `const fs = require('fs');
const data = JSON.parse(fs.readFileSync(0, 'utf-8'));
console.log(JSON.stringify({input: data.input + ":again"}));
process.exit(0);`,
      );

      const result = await runHooks(
        "PreToolUse",
        { toolName: "bash", input: "original" },
        {
          PreToolUse: [
            { command: `node ${script1}`, timeoutMs: 5000 },
            { command: `node ${script2}`, timeoutMs: 5000 },
          ],
        },
        { cwd: tmpdir, trusted: true },
      );

      assert.strictEqual(result.blocked, false);
      assert.strictEqual(result.input, "modified:original:again");
      assert.strictEqual(result.ran.length, 2);
    } finally {
      fs.rmSync(tmpdir, { recursive: true, force: true });
    }
  });

  test("additionalContext appended", async () => {
    const tmpdir = fs.mkdtempSync(path.join(os.tmpdir(), "hook-test-"));
    try {
      const script1 = path.join(tmpdir, "hook1.js");
      fs.writeFileSync(
        script1,
        `console.log(JSON.stringify({additionalContext: "context1"}));
process.exit(0);`,
      );

      const script2 = path.join(tmpdir, "hook2.js");
      fs.writeFileSync(
        script2,
        `console.log(JSON.stringify({additionalContext: "context2"}));
process.exit(0);`,
      );

      const result = await runHooks(
        "PreToolUse",
        { toolName: "bash", input: "test" },
        {
          PreToolUse: [
            { command: `node ${script1}` },
            { command: `node ${script2}` },
          ],
        },
        { cwd: tmpdir, trusted: true },
      );

      assert.strictEqual(result.blocked, false);
      assert.deepStrictEqual(result.additionalContext, ["context1", "context2"]);
    } finally {
      fs.rmSync(tmpdir, { recursive: true, force: true });
    }
  });

  test("approve decision ignored (not blocked, no escalation)", async () => {
    const tmpdir = fs.mkdtempSync(path.join(os.tmpdir(), "hook-test-"));
    try {
      const script = path.join(tmpdir, "hook.js");
      fs.writeFileSync(
        script,
        `console.log(JSON.stringify({decision: "approve"}));
process.exit(0);`,
      );

      const result = await runHooks(
        "PreToolUse",
        { toolName: "bash", input: "test" },
        { PreToolUse: [{ command: `node ${script}` }] },
        { cwd: tmpdir, trusted: true },
      );

      assert.strictEqual(result.blocked, false);
      assert.ok(!result.reason);
    } finally {
      fs.rmSync(tmpdir, { recursive: true, force: true });
    }
  });

  test("matcher filters hooks", async () => {
    const tmpdir = fs.mkdtempSync(path.join(os.tmpdir(), "hook-test-"));
    try {
      const hook_bash = path.join(tmpdir, "hook_bash.js");
      fs.writeFileSync(hook_bash, `process.exit(2);`); // Should run

      const hook_read = path.join(tmpdir, "hook_read.js");
      fs.writeFileSync(hook_read, `process.exit(2);`); // Should NOT run (matcher doesn't match)

      const result = await runHooks(
        "PreToolUse",
        { toolName: "bash", input: "test" },
        {
          PreToolUse: [
            { matcher: "^bash$", command: `node ${hook_bash}` },
            { matcher: "^read$", command: `node ${hook_read}` },
          ],
        },
        { cwd: tmpdir, trusted: true },
      );

      // Only bash hook should run and block
      assert.strictEqual(result.blocked, true);
      assert.strictEqual(result.ran.length, 1);
      assert.strictEqual(result.ran[0].exitCode, 2);
    } finally {
      fs.rmSync(tmpdir, { recursive: true, force: true });
    }
  });

  test("matcher wildcard matches all", async () => {
    const tmpdir = fs.mkdtempSync(path.join(os.tmpdir(), "hook-test-"));
    try {
      const script = path.join(tmpdir, "hook.js");
      fs.writeFileSync(script, `process.exit(2);`);

      const result = await runHooks(
        "PreToolUse",
        { toolName: "bash", input: "test" },
        {
          PreToolUse: [{ matcher: "*", command: `node ${script}` }],
        },
        { cwd: tmpdir, trusted: true },
      );

      assert.strictEqual(result.blocked, true);
      assert.strictEqual(result.ran.length, 1);
    } finally {
      fs.rmSync(tmpdir, { recursive: true, force: true });
    }
  });

  test("matcher missing means all", async () => {
    const tmpdir = fs.mkdtempSync(path.join(os.tmpdir(), "hook-test-"));
    try {
      const script = path.join(tmpdir, "hook.js");
      fs.writeFileSync(script, `process.exit(2);`);

      const result = await runHooks(
        "PreToolUse",
        { toolName: "bash", input: "test" },
        {
          PreToolUse: [{ command: `node ${script}` }], // no matcher
        },
        { cwd: tmpdir, trusted: true },
      );

      assert.strictEqual(result.blocked, true);
      assert.strictEqual(result.ran.length, 1);
    } finally {
      fs.rmSync(tmpdir, { recursive: true, force: true });
    }
  });

  test("timeout recorded and fast", async () => {
    const tmpdir = fs.mkdtempSync(path.join(os.tmpdir(), "hook-test-"));
    try {
      // Sleeps far longer than the limit below, so only a real stop can pass, also on a busy computer
      const script = path.join(tmpdir, "hook.js");
      fs.writeFileSync(
        script,
        `await new Promise(r => setTimeout(r, 60000));
process.exit(0);`,
      );

      const start = Date.now();
      const result = await runHooks(
        "SessionStart",
        {},
        {
          SessionStart: [{ command: `node ${script}`, timeoutMs: 500 }],
        },
        { cwd: tmpdir, trusted: true },
      );
      const elapsed = Date.now() - start;

      assert.strictEqual(result.ran.length, 1);
      assert.strictEqual(result.ran[0].timedOut, true);
      assert.ok(elapsed < 15000, `should timeout fast but took ${elapsed}ms`);
    } finally {
      // Windows keeps the folder until the stopped process is really gone. If it never goes, the stop did not work.
      for (let tries = 0; ; tries++) {
        try {
          fs.rmSync(tmpdir, { recursive: true, force: true });
          break;
        } catch (error) {
          if (tries === 50) throw error;
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
      }
    }
  });

  test("secrets not passed to hooks", async () => {
    // Test that scrubEnv properly filters secret-shaped env vars
    const env = {
      FOO_API_KEY: "secret",
      MY_TOKEN: "token",
      PATH: "/bin",
      SHELL: "/bin/bash",
      API_SECRET: "s",
      DB_PASSWORD: "p",
      NORMAL: "v",
      AUTH_HEADER: "a",
      CREDENTIAL_KEY: "c",
    };

    const scrubbed = scrubEnv(env);

    // Should NOT have any secret keys
    assert.ok(!scrubbed.FOO_API_KEY, "FOO_API_KEY should be scrubbed");
    assert.ok(!scrubbed.MY_TOKEN, "MY_TOKEN should be scrubbed");
    assert.ok(!scrubbed.API_SECRET, "API_SECRET should be scrubbed");
    assert.ok(!scrubbed.DB_PASSWORD, "DB_PASSWORD should be scrubbed");
    assert.ok(!scrubbed.AUTH_HEADER, "AUTH_HEADER should be scrubbed");
    assert.ok(!scrubbed.CREDENTIAL_KEY, "CREDENTIAL_KEY should be scrubbed");
    assert.ok(!scrubbed.NORMAL, "NORMAL should be scrubbed (not in whitelist)");

    // Should have whitelisted vars
    assert.ok(scrubbed.PATH || scrubbed.Path, "PATH should be present");
    assert.ok(scrubbed.SHELL, "SHELL should be present");
  });

  test("scrubEnv drops SECRET/KEY/TOKEN/etc", () => {
    const env = {
      PATH: "/bin",
      FOO_API_KEY: "key123",
      MY_SECRET: "secret456",
      ANOTHER_TOKEN: "token789",
      DB_PASSWORD: "pass",
      AUTH_CREDENTIAL: "cred",
      NORMAL: "value",
    };

    const result = scrubEnv(env);
    assert.ok(result.PATH);
    assert.ok(!result.FOO_API_KEY, "KEY should be dropped");
    assert.ok(!result.MY_SECRET, "SECRET should be dropped");
    assert.ok(!result.ANOTHER_TOKEN, "TOKEN should be dropped");
    assert.ok(!result.DB_PASSWORD, "PASSWORD should be dropped");
    assert.ok(!result.AUTH_CREDENTIAL, "CREDENTIAL/AUTH should be dropped");
    // NORMAL should be dropped because it's not in the whitelist
  });

  test("scrubEnv keeps only whitelist", () => {
    const env = {
      PATH: "/bin",
      SHELL: "/bin/bash",
      LANG: "en_US.UTF-8",
      HOME: "/home/user",
      UNKNOWN_VAR: "should_drop",
    };

    const result = scrubEnv(env);
    assert.ok(result.PATH);
    assert.ok(result.SHELL);
    assert.ok(result.LANG);
    assert.ok(result.HOME);
    assert.ok(!result.UNKNOWN_VAR, "non-whitelisted vars should drop");
  });

  test("matcher only applies to PreToolUse/PostToolUse", async () => {
    const tmpdir = fs.mkdtempSync(path.join(os.tmpdir(), "hook-test-"));
    try {
      const script = path.join(tmpdir, "hook.js");
      fs.writeFileSync(
        script,
        `console.log(JSON.stringify({decision: "allow"}));
process.exit(0);`,
      );

      // For UserPromptSubmit, matcher should be ignored and hook should run
      const result = await runHooks(
        "UserPromptSubmit",
        { text: "hello" },
        {
          UserPromptSubmit: [
            { matcher: "bash", command: `node ${script}` }, // matcher is ignored for non-tool events
          ],
        },
        { cwd: tmpdir, trusted: true },
      );

      assert.strictEqual(result.blocked, false);
      assert.strictEqual(result.ran.length, 1); // Hook ran even though matcher wouldn't match
    } finally {
      fs.rmSync(tmpdir, { recursive: true, force: true });
    }
  });

  test("PostToolUse applies matcher", async () => {
    const tmpdir = fs.mkdtempSync(path.join(os.tmpdir(), "hook-test-"));
    try {
      const script_bash = path.join(tmpdir, "hook_bash.js");
      fs.writeFileSync(script_bash, `process.exit(2);`);

      const script_read = path.join(tmpdir, "hook_read.js");
      fs.writeFileSync(script_read, `process.exit(0);`);

      const result = await runHooks(
        "PostToolUse",
        { toolName: "bash" },
        {
          PostToolUse: [
            { matcher: "^bash$", command: `node ${script_bash}` },
            { matcher: "^read$", command: `node ${script_read}` },
          ],
        },
        { cwd: tmpdir, trusted: true },
      );

      assert.strictEqual(result.blocked, true);
      assert.strictEqual(result.ran.length, 1); // Only bash hook ran
    } finally {
      fs.rmSync(tmpdir, { recursive: true, force: true });
    }
  });

  test("other exit codes record error but continue", async () => {
    const tmpdir = fs.mkdtempSync(path.join(os.tmpdir(), "hook-test-"));
    try {
      const script1 = path.join(tmpdir, "hook1.js");
      fs.writeFileSync(script1, `process.exit(1);`);

      const script2 = path.join(tmpdir, "hook2.js");
      fs.writeFileSync(
        script2,
        `console.log(JSON.stringify({decision: "allow"}));
process.exit(0);`,
      );

      const result = await runHooks(
        "SessionStart",
        {},
        {
          SessionStart: [
            { command: `node ${script1}` },
            { command: `node ${script2}` },
          ],
        },
        { cwd: tmpdir, trusted: true },
      );

      // Both hooks should have run, first with error not blocking
      assert.strictEqual(result.blocked, false);
      assert.strictEqual(result.ran.length, 2);
      assert.strictEqual(result.ran[0].exitCode, 1);
      assert.strictEqual(result.ran[1].exitCode, 0);
    } finally {
      fs.rmSync(tmpdir, { recursive: true, force: true });
    }
  });

  test("a hook that exits without reading a large payload still returns its exit code", async () => {
    const tmpdir = fs.mkdtempSync(path.join(os.tmpdir(), "hook-test-"));
    try {
      // 70,000 characters is over the pipe buffer. "exit 2" and "exit 0" close stdin at once, so the write fails with EPIPE/EOF.
      for (const [command, code] of [["exit 2", 2], ["exit 0", 0]] as const) {
        const result = await runHooks(
          "UserPromptSubmit",
          { text: "x".repeat(70_000) },
          { UserPromptSubmit: [{ command, timeoutMs: 5000 }] },
          { cwd: tmpdir, trusted: true },
        );
        assert.strictEqual(result.ran.length, 1, command);
        assert.strictEqual(result.ran[0].exitCode, code, command);
        assert.strictEqual(result.ran[0].timedOut, false, command);
        assert.strictEqual(result.blocked, code === 2, command);
      }
    } finally {
      fs.rmSync(tmpdir, { recursive: true, force: true });
    }
  });

  test("a hook whose shell cannot start settles at once instead of hanging", async () => {
    // Windows: the shell is ComSpec. Elsewhere /bin/sh is fixed, so give spawn a working folder that does not exist.
    const previous = process.env.ComSpec;
    if (process.platform === "win32") process.env.ComSpec = path.join(os.tmpdir(), "ix-no-such-folder", "cmd.exe");
    const cwd = process.platform === "win32" ? os.tmpdir() : path.join(os.tmpdir(), "ix-no-such-folder");
    let guard: ReturnType<typeof setTimeout> | undefined;
    try {
      const start = Date.now();
      const result = await Promise.race([
        runHooks("Stop", {}, { Stop: [{ command: "echo hi", timeoutMs: 300 }] }, { cwd, trusted: true }),
        new Promise<never>((_, reject) => {
          guard = setTimeout(() => reject(new Error("runHooks did not settle after a failed hook spawn")), 4000);
        }),
      ]);
      const elapsed = Date.now() - start;
      assert.strictEqual(result.ran.length, 1);
      assert.strictEqual(result.ran[0].exitCode, null);
      assert.strictEqual(result.ran[0].timedOut, false, "a failed spawn is an error, not a timeout");
      assert.ok(result.ran[0].error, "the spawn error is recorded");
      assert.ok(elapsed < 3000, `the failed spawn took ${elapsed}ms`);
    } finally {
      clearTimeout(guard);
      if (previous === undefined) delete process.env.ComSpec;
      else process.env.ComSpec = previous;
    }
  });
});

describe("HF-07 a hook's last words", () => {
  const run = async (body: string) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ix-hook-last-"));
    const script = path.join(dir, "hook.mjs");
    fs.writeFileSync(script, body);
    const start = Date.now();
    const result = await runHooks("PreToolUse", { toolName: "bash", input: {} }, { PreToolUse: [{ command: `node "${script}"` }] }, { cwd: dir, trusted: true });
    return { result, ms: Date.now() - start };
  };

  test("a block at the end of a long answer is not missed", async () => {
    const { result } = await run('process.stdout.write(JSON.stringify({ note: "x".repeat(60000), decision: "block", reason: "no" }));');
    assert.equal(result.blocked, true);
    assert.equal(result.reason, "no");
  });

  test("half an answer, or one that is too long, blocks", async () => {
    for (const body of ['process.stdout.write(\'{"decision":"blo\');', 'process.stdout.write(JSON.stringify({ note: "x".repeat(200000), decision: "block" }));']) {
      const { result } = await run(body);
      assert.equal(result.blocked, true);
      assert.match(result.reason ?? "", /could not be read/);
    }
    assert.equal((await run('process.stdout.write("all fine");')).result.blocked, false);
  });

  test("a program the hook left running does not hold the run up", async () => {
    const { result, ms } = await run(`import { spawn } from "node:child_process";
      spawn(process.execPath, ["-e", "setTimeout(() => {}, 9000)"], { stdio: ["ignore", "inherit", "inherit"], detached: true }).unref();
      process.stdout.write('{"decision":"block","reason":"held"}');`);
    assert.equal(result.reason, "held");
    assert.ok(ms < 8000, `${ms} ms`);
  });
});

describe("HF-07 hooks end-to-end secret isolation", () => {
  test("a running hook cannot see secret-shaped env vars", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ix-hook-env-"));
    const script = path.join(dir, "dump.mjs");
    fs.writeFileSync(script, "process.stdout.write(JSON.stringify({ additionalContext: Object.keys(process.env).join(',') }));");
    const result = await runHooks(
      "Stop",
      {},
      { Stop: [{ command: `node "${script}"` }] },
      { cwd: dir, trusted: true, env: { ...process.env, FOO_API_KEY: "sk-test", GITHUB_TOKEN: "t" } },
    );
    fs.rmSync(dir, { recursive: true, force: true });
    assert.equal(result.ran.length, 1);
    assert.equal(result.ran[0].exitCode, 0, JSON.stringify(result.ran[0]));
    const keys = result.additionalContext.join(",");
    assert.ok(keys.includes("INFAIX_HOOK_EVENT"));
    assert.ok(!/FOO_API_KEY|GITHUB_TOKEN/.test(keys), keys);
  });
});

describe("a guard that fails", () => {
  const run = (event: "PreToolUse" | "UserPromptSubmit" | "PostToolUse", spec: object) =>
    runHooks(event, { toolName: "bash", input: { command: "x" } }, { [event]: [{ command: "exit 1", timeoutMs: 5000, ...spec }] }, { cwd: os.tmpdir(), trusted: true });
  test("stops the step, unless the settings say otherwise", async () => {
    const guard = await run("PreToolUse", {});
    assert.equal(guard.blocked, true);
    assert.match(guard.reason!, /ended with code 1.*onFailure/);
    assert.equal((await run("UserPromptSubmit", {})).blocked, true);
    assert.equal((await run("PreToolUse", { onFailure: "allow" })).blocked, false);
    assert.equal((await run("PostToolUse", {})).blocked, false, "after the step there is nothing left to guard");
    assert.match((await run("PreToolUse", { command: `"${process.execPath}" -e "setTimeout(()=>{},9000)"`, timeoutMs: 400 })).reason!, /took too long/);
  });
});
