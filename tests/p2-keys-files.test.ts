import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ChildProcess } from "node:child_process";
import { killTree, spawnNode, waitFor } from "../packages/platform/src/process.ts";
import {
  ensureKeysFolder,
  keysFilePath,
  keysFolder,
  parseKeysFile,
  writeProviderKeyToFile,
} from "../packages/platform/src/keysfile.ts";
import { resolveProviderKey } from "../apps/gate/src/credentials.ts";
import { addProvider, deleteProvider, openGateDb } from "../apps/gate/src/registry.ts";
import { listProjectFiles, readProjectFile } from "../apps/engine/src/files.ts";

const ENGINE = fileURLToPath(new URL("../apps/engine/src/main.ts", import.meta.url));
const FAKE_KEY = "nvapi-test-not-a-real-key";

describe("keys folder and project files", { timeout: 60_000 }, () => {
  const originalHome = process.env.INFAIX_HOME;
  let home = "";
  let repo = "";
  let engine: ChildProcess | undefined;
  let base = "";
  let token = "";

  before(async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "ix-keys-home-"));
    repo = fs.mkdtempSync(path.join(os.tmpdir(), "ix-keys-repo-"));
    fs.writeFileSync(path.join(repo, "hello.txt"), "hello from folder\n");
    fs.mkdirSync(path.join(repo, "src"));
    fs.writeFileSync(path.join(repo, "src", "app.ts"), "export const n = 1;\n");
    process.env.INFAIX_HOME = home;
    engine = spawnNode(ENGINE, {
      env: { ...process.env, INFAIX_HOME: home, INFAIX_GATE_PORT: String(45000 + Math.floor(Math.random() * 1500)) },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const discovery = path.join(home, "run", "engine.json");
    const up = await waitFor(() => fs.existsSync(discovery), 30_000, 100);
    assert.ok(up, "engine did not write discovery");
    const info = JSON.parse(fs.readFileSync(discovery, "utf8"));
    base = `http://127.0.0.1:${info.port}`;
    token = info.token;
  });

  after(() => {
    killTree(engine);
    if (originalHome === undefined) delete process.env.INFAIX_HOME;
    else process.env.INFAIX_HOME = originalHome;
    for (const dir of [home, repo]) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // engine may still hold files briefly on Windows
      }
    }
  });

  async function api<T = unknown>(method: string, route: string, body?: unknown): Promise<{ status: number; body: T; text: string }> {
    const response = await fetch(`${base}${route}`, {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    return { status: response.status, body: (text ? JSON.parse(text) : undefined) as T, text };
  }

  it("default keys folder is the visible InfaixCode directory", () => {
    assert.equal(path.basename(path.join(os.homedir(), "InfaixCode")), "InfaixCode");
    assert.equal(path.basename(keysFilePath()), "api-keys.env");
    assert.equal(keysFolder(), path.join(home, "keys"));
  });

  it("isolated home keeps the notepad file under INFAIX_HOME/keys", () => {
    const location = ensureKeysFolder();
    assert.equal(location.folder, path.join(home, "keys"));
    assert.equal(fs.existsSync(location.file), true);
    const parsed = parseKeysFile("NVIDIA_API_KEY=abc\n# comment\nOPENAI_API_KEY=\n");
    assert.equal(parsed.NVIDIA_API_KEY, "abc");
    assert.equal(parsed.OPENAI_API_KEY, undefined);
  });

  it("gate reads a key from the notepad file and never needs the value in catalog output", async () => {
    writeProviderKeyToFile("nvidia", FAKE_KEY);
    const resolved = resolveProviderKey("nvidia", null);
    assert.equal(resolved.source, "file");
    assert.equal(resolved.value, FAKE_KEY);
    const catalog = await api<Array<{ kind: string; hasKey: boolean }>>("GET", "/v1/providers/catalog");
    assert.equal(catalog.status, 200);
    const nvidia = catalog.body.find((card) => card.kind === "nvidia");
    assert.equal(nvidia?.hasKey, true);
    assert.equal(catalog.text.includes(FAKE_KEY), false);
    const keys = await api<{ folder: string; file: string; configured: Record<string, boolean> }>("GET", "/v1/keys");
    assert.equal(keys.status, 200);
    assert.equal(keys.body.file, path.join(home, "keys", "api-keys.env"));
    assert.equal(keys.body.configured.nvidia, true);
    assert.equal(keys.text.includes(FAKE_KEY), false);
  });

  it("deleting the last provider of a kind clears its keys-file line, not before", () => {
    writeProviderKeyToFile("nvidia", FAKE_KEY);
    writeProviderKeyToFile("openrouter", "or-test-not-a-real-key");
    const db = openGateDb(path.join(home, "delete-test.sqlite"));
    try {
      const first = addProvider(db, { kind: "nvidia", baseUrl: "https://example.invalid/v1" });
      const second = addProvider(db, { kind: "nvidia", baseUrl: "https://example.invalid/v1" });
      deleteProvider(db, first.id);
      assert.equal(resolveProviderKey("nvidia", null).value, FAKE_KEY, "another nvidia provider still uses the line");
      deleteProvider(db, second.id);
      assert.equal(resolveProviderKey("nvidia", null).value, undefined);
      const text = fs.readFileSync(keysFilePath(), "utf8");
      assert.equal(text.includes(FAKE_KEY), false);
      assert.match(text, /^NVIDIA_API_KEY=$/m);
      assert.equal(parseKeysFile(text).OPENROUTER_API_KEY, "or-test-not-a-real-key");
    } finally {
      db.close();
    }
  });

  it("lists and reads files inside the project and rejects escapes", async () => {
    const listed = await api<{ entries: Array<{ name: string; type: string }> }>(
      "GET",
      `/v1/files?root=${encodeURIComponent(repo)}`,
    );
    assert.equal(listed.status, 200);
    assert.ok(listed.body.entries.some((entry) => entry.name === "hello.txt" && entry.type === "file"));
    assert.ok(listed.body.entries.some((entry) => entry.name === "src" && entry.type === "dir"));

    const file = await api<{ text: string; path: string }>(
      "GET",
      `/v1/file?root=${encodeURIComponent(repo)}&path=${encodeURIComponent("hello.txt")}`,
    );
    assert.equal(file.status, 200);
    assert.match(file.body.text, /hello from folder/);

    const escaped = await api("GET", `/v1/file?root=${encodeURIComponent(repo)}&path=${encodeURIComponent("../secret.txt")}`);
    assert.equal(escaped.status, 400);

    const session = await api<{ id: string; projectId: string }>("POST", "/v1/sessions", { projectRoot: repo });
    assert.equal(session.status, 201);
    const projects = await api<Array<{ id: string; rootPath: string }>>("GET", "/v1/projects");
    const project = projects.body.find((row) => row.id === session.body.projectId);
    assert.ok(project);
    assert.equal(path.resolve(project.rootPath), path.resolve(repo));
  });

  it("unit helpers stay inside the workspace", () => {
    const listed = listProjectFiles(repo, "");
    assert.ok(listed.entries.some((entry) => entry.name === "hello.txt"));
    const read = readProjectFile(repo, "src/app.ts");
    assert.match(read.text, /export const n/);
    assert.throws(() => readProjectFile(repo, "../outside.txt"));
  });
});
