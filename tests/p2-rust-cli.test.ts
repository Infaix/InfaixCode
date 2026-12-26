// Rust CLI against an isolated engine. cargo build is part of npm test because Node
// tests are the only automated check in this repo.
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { ChildProcess } from "node:child_process";
import { killTree, spawnNode, waitFor } from "../packages/platform/src/process.ts";
import { freePort } from "./helpers.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const ENGINE = path.join(ROOT, "apps/engine/src/main.ts");
const MANIFEST = path.join(ROOT, "apps/cli-rs/Cargo.toml");
const BIN = path.join(
  ROOT,
  "apps/cli-rs/target/debug",
  process.platform === "win32" ? "infaix.exe" : "infaix",
);

function cargoEnv(): NodeJS.ProcessEnv {
  const cargoBin = path.join(os.homedir(), ".cargo", "bin");
  const pathKey = process.platform === "win32" && process.env.Path !== undefined ? "Path" : "PATH";
  const current = process.env[pathKey] ?? process.env.PATH ?? "";
  return {
    ...process.env,
    [pathKey]: `${cargoBin}${path.delimiter}${current}`,
    PATH: `${cargoBin}${path.delimiter}${current}`,
  };
}

function runCargo(args: string[]): ReturnType<typeof spawnSync> {
  return spawnSync("cargo", args, {
    cwd: ROOT,
    env: cargoEnv(),
    encoding: "utf8",
    timeout: 180_000,
  });
}

let home = "";
let repo = "";
let engine: ChildProcess | undefined;

describe("rust cli", { timeout: 180_000 }, () => {
  before(async () => {
    const built = runCargo(["build", "--manifest-path", MANIFEST, "--offline"]);
    assert.equal(built.status, 0, built.stderr || built.stdout);
    const tested = runCargo(["test", "--manifest-path", MANIFEST, "--offline"]);
    assert.equal(tested.status, 0, tested.stderr || tested.stdout);
    assert.ok(fs.existsSync(BIN), `missing rust cli binary ${BIN}`);

    home = fs.mkdtempSync(path.join(os.tmpdir(), "ix-rs-cli-home-"));
    repo = fs.mkdtempSync(path.join(os.tmpdir(), "ix-rs-cli-repo-"));
    engine = spawnNode(ENGINE, {
      env: { ...process.env, INFAIX_HOME: home, INFAIX_GATE_PORT: await freePort() },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const discovery = path.join(home, "run", "engine.json");
    const up = await waitFor(() => fs.existsSync(discovery), 30_000, 100);
    assert.ok(up, "engine did not write discovery");
  });

  after(() => {
    killTree(engine);
    for (const dir of [home, repo]) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // engine may still hold the db briefly on Windows
      }
    }
  });

  it("prints help without starting an engine", () => {
    const out = spawnSync(BIN, ["--help"], { encoding: "utf8", timeout: 10_000 });
    assert.equal(out.status, 0, out.stderr);
    assert.match(out.stdout, /InfaixCode CLI/);
    assert.match(out.stdout, /infaix -p/);
    assert.match(out.stdout, /commands\|hooks\|agents/);
  });

  it("runs a headless echo turn as json", async () => {
    const out = spawnSync(
      BIN,
      ["-p", "hello rust cli", "--output-format", "json", "--model", "echo/echo", "--project", repo],
      {
        env: { ...process.env, INFAIX_HOME: home },
        encoding: "utf8",
        timeout: 60_000,
      },
    );
    assert.equal(out.status, 0, `${out.stderr}\n${out.stdout}`);
    const body = JSON.parse(out.stdout);
    assert.equal(body.ok, true);
    assert.equal(typeof body.sessionId, "string");
    assert.match(String(body.text), /hello rust cli|echo/i);

    const doctor = spawnSync(BIN, ["doctor"], {
      env: { ...process.env, INFAIX_HOME: home },
      encoding: "utf8",
      timeout: 30_000,
    });
    assert.equal(doctor.status, 0, doctor.stderr || doctor.stdout);
    const report = JSON.parse(doctor.stdout);
    assert.equal(report.ok, true);

    const continued = spawnSync(
      BIN,
      ["-c", "-p", "continue rust cli", "--output-format", "json", "--model", "echo/echo", "--project", repo],
      {
        env: { ...process.env, INFAIX_HOME: home },
        encoding: "utf8",
        timeout: 60_000,
      },
    );
    assert.equal(continued.status, 0, `${continued.stderr}\n${continued.stdout}`);
    const continuedBody = JSON.parse(continued.stdout);
    assert.equal(continuedBody.ok, true);
    assert.equal(continuedBody.sessionId, body.sessionId);

    const commands = spawnSync(BIN, ["commands", "--project", repo], {
      env: { ...process.env, INFAIX_HOME: home },
      encoding: "utf8",
      timeout: 30_000,
    });
    assert.equal(commands.status, 0, commands.stderr || commands.stdout);
    assert.match(commands.stdout, /\/help/);
  });

  it("headless refuses what needs approval, even with accept-edits, and still edits files", () => {
    const run = (tool: string, args: Record<string, unknown>) => {
      const out = spawnSync(
        BIN,
        ["-p", `tool ${tool} ${JSON.stringify(args)}`, "--permission-mode", "accept-edits", "--output-format", "json", "--model", "echo/echo", "--project", repo],
        { env: { ...process.env, INFAIX_HOME: home }, encoding: "utf8", timeout: 60_000 },
      );
      assert.ok(out.stdout.trim(), out.stderr);
    };
    run("write", { path: "plain.txt", content: "ok" });
    assert.equal(fs.readFileSync(path.join(repo, "plain.txt"), "utf8"), "ok");
    run("bash", { command: "echo ran > ran.txt" });
    assert.equal(fs.existsSync(path.join(repo, "ran.txt")), false, "a shell command ran without anyone approving it");
    run("write", { path: ".infaix/settings.json", content: "{}" });
    assert.equal(fs.existsSync(path.join(repo, ".infaix", "settings.json")), false, "the agent changed its own permissions");
  });

  it("lists, chooses and forces models, effort and skills in a plain terminal", () => {
    const run = (args: string[], input?: string) =>
      spawnSync(BIN, args, { env: { ...process.env, INFAIX_HOME: home }, encoding: "utf8", timeout: 60_000, cwd: repo, input });
    const models = run(["models"]);
    assert.equal(models.status, 0, models.stderr);
    assert.match(models.stdout, /echo\/echo/);
    const chosen = run(["model", "echo/echo"]);
    assert.equal(chosen.status, 0, chosen.stderr);
    assert.match(run(["models"]).stdout, /\* .*echo\/echo/, "the model in use is marked");
    assert.notEqual(run(["model", "nobody/nothing"]).status, 0, "a model that does not exist is refused");
    assert.notEqual(run(["effort", "high"]).status, 0, "echo has no effort levels, so none can be chosen");
    assert.match(run(["skills", "ponytail"]).stdout, /ponytail/);
    const forced = run(["-p", "hello", "--skill", "ponytail", "--model", "echo/echo", "--project", repo, "--output-format", "json"]);
    assert.equal(forced.status, 0, forced.stderr);
    assert.notEqual(run(["-p", "hello", "--skill", "no-such-skill", "--model", "echo/echo", "--project", repo]).status, 0, "a skill that is not there is not left out silently");
    const piped = run(["-p", "look at this:", "--stdin", "--model", "echo/echo", "--project", repo], "PIPED TEXT");
    assert.match(piped.stdout, /PIPED TEXT/);
    assert.ok(!piped.stdout.includes("\u001b"), "no terminal codes when nobody looks at a terminal");
  });

  it("speaks ACP over stdio for an echo turn", async () => {
    const child = spawn(BIN, ["acp"], {
      env: { ...process.env, INFAIX_HOME: home },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const lines: string[] = [];
    let buffer = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      buffer += chunk;
      const parts = buffer.split("\n");
      buffer = parts.pop() ?? "";
      for (const part of parts) {
        if (part.trim()) lines.push(part);
      }
    });
    const send = (value: unknown) => {
      child.stdin.write(`${JSON.stringify(value)}\n`);
    };
    const waitFor = async (predicate: (row: Record<string, unknown>) => boolean) => {
      const deadline = Date.now() + 60_000;
      while (Date.now() < deadline) {
        for (const line of lines) {
          const row = JSON.parse(line) as Record<string, unknown>;
          if (predicate(row)) return row;
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      throw new Error(`ACP timed out\n${lines.join("\n")}\n${buffer}`);
    };
    send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1, clientInfo: { name: "test", version: "0" } } });
    const init = await waitFor((row) => row.id === 1);
    assert.equal((init.result as { protocolVersion?: number }).protocolVersion, 1);
    send({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: repo } });
    const created = await waitFor((row) => row.id === 2);
    const sessionId = (created.result as { sessionId?: string }).sessionId;
    assert.equal(typeof sessionId, "string");
    send({
      jsonrpc: "2.0",
      id: 3,
      method: "session/prompt",
      params: { sessionId, prompt: [{ type: "text", text: "hello acp" }] },
    });
    const prompt = await waitFor((row) => row.id === 3);
    assert.equal((prompt.result as { stopReason?: string }).stopReason, "end_turn");
    assert.ok(lines.some((line) => line.includes("agent_message_chunk")));
    child.kill();
  });

  it("refuses interactive mode when stdout is not a terminal", () => {
    const out = spawnSync(BIN, [], {
      env: { ...process.env, INFAIX_HOME: home },
      encoding: "utf8",
      timeout: 20_000,
    });
    assert.equal(out.status, 2, out.stderr);
    assert.match(out.stderr, /terminal/);
  });
});
