// Rust CLI against an isolated engine. cargo build is part of npm test because Node
// tests are the only automated check in this repo.
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { ChildProcess } from "node:child_process";
import { killTree, spawnNode, waitFor } from "../packages/platform/src/process.ts";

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
      env: { ...process.env, INFAIX_HOME: home, INFAIX_GATE_PORT: String(45000 + Math.floor(Math.random() * 1500)) },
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
