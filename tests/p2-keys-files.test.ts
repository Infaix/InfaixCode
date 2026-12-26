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
import { expandFileRefs, loadCommands } from "../apps/engine/src/commands.ts";
import { listProjectFiles, readProjectFile } from "../apps/engine/src/files.ts";
import { loadInstructionSet, loadSubdirInstructions } from "../apps/engine/src/instructions.ts";
import { listSkills } from "../apps/engine/src/skills.ts";
import { loadSubagents, loadSubagentsWithErrors } from "../apps/engine/src/subagents.ts";
import { createToolHost } from "../packages/runtime/src/tools.ts";
import { freePort } from "./helpers.ts";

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
      env: { ...process.env, INFAIX_HOME: home, INFAIX_GATE_PORT: await freePort() },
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

  it("a real run in the folder above the keys cannot read them", async () => {
    const file = keysFilePath();
    fs.writeFileSync(file, `NVIDIA_API_KEY=${FAKE_KEY}\n`);
    const made = await api<{ id: string }>("POST", "/v1/sessions", { projectRoot: home });
    assert.equal(made.status, 201, made.text);
    const sent = await api("POST", `/v1/sessions/${made.body.id}/messages`, { text: "read keys/api-keys.env", model: "echo/echo", mode: "default" });
    assert.equal(sent.status, 202, sent.text);
    let said = "";
    await waitFor(async () => (said = (await api("GET", `/v1/sessions/${made.body.id}/transcript`)).text).includes("agent.settled"), 30_000, 200);
    assert.match(said, /tool\.finished[^]*cannot be opened here/);
    assert.ok(!said.includes(FAKE_KEY));
  });

  it("a long chat with one model is not summarised at every message", async () => {
    const made = await api<{ id: string }>("POST", "/v1/sessions", { projectRoot: repo });
    const seen = async () => (await api("GET", `/v1/sessions/${made.body.id}/transcript`)).text;
    for (const turn of [1, 2, 3]) {
      const sent = await api("POST", `/v1/sessions/${made.body.id}/messages`, { text: `part ${turn} ${"word ".repeat(5000)}`, model: "echo/echo", mode: "default" });
      assert.equal(sent.status, 202, sent.text);
      await waitFor(async () => (await seen()).split("agent.settled").length > turn, 30_000, 200);
    }
    assert.ok(!(await seen()).includes("context.compact"));
  });

  it("unit helpers stay inside the workspace", () => {
    const listed = listProjectFiles(repo, "");
    assert.ok(listed.entries.some((entry) => entry.name === "hello.txt"));
    const read = readProjectFile(repo, "src/app.ts");
    assert.match(read.text, /export const n/);
    assert.throws(() => readProjectFile(repo, "../outside.txt"));
  });
});

describe("an agent in your whole home folder", { timeout: 60_000 }, () => {
  const originalHome = process.env.INFAIX_HOME;
  const TOKEN = "made-up-token-of-the-gate";
  let root = "";
  before(() => {
    root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "ix-whole-home-")));
    process.env.INFAIX_HOME = path.join(root, "data");
    for (const dir of ["data/run", "data/keys", "project"]) fs.mkdirSync(path.join(root, dir), { recursive: true });
    fs.writeFileSync(path.join(root, "data/keys/api-keys.env"), `NVIDIA_API_KEY=${FAKE_KEY}\n`);
    fs.writeFileSync(path.join(root, "data/secrets.json"), JSON.stringify({ k: FAKE_KEY }));
    for (const left of ["damaged-1", "12.34.tmp"]) fs.writeFileSync(path.join(root, `data/secrets.json.${left}`), FAKE_KEY);
    fs.writeFileSync(path.join(root, "data/run/gate-admin.token"), TOKEN);
    fs.writeFileSync(path.join(root, "notes.txt"), "plain\n");
    fs.linkSync(path.join(root, "data/keys/api-keys.env"), path.join(root, "innocent.txt"));
  });
  after(() => {
    if (originalHome === undefined) delete process.env.INFAIX_HOME;
    else process.env.INFAIX_HOME = originalHome;
    fs.rmSync(root, { recursive: true, force: true });
  });
  const leaks = (text: string) => text.includes(FAKE_KEY) || text.includes(TOKEN);

  it("cannot open, find or change keys and tokens with any tool", async () => {
    const said: string[] = [];
    const host = createToolHost({ projectRoot: root, sessionId: "s", agentId: "a", mode: "bypass", policy: {}, signal: new AbortController().signal, emit: (event: unknown) => said.push(JSON.stringify(event)) } as any);
    const run = (name: string, args: Record<string, unknown>) => host.run({ id: `${name}${said.length}`, name, arguments: args });
    const odd = process.platform === "win32" ? ["data/secrets.json::$DATA", "DATA/KEYS/API-KEYS.ENV", "data/secrets.json."] : [];
    for (const file of ["data/keys/api-keys.env", "data/secrets.json", "data/secrets.json.damaged-1", "data/secrets.json.12.34.tmp", "data/run/gate-admin.token", "innocent.txt", path.join(root, "data/secrets.json"), ...odd]) {
      const read = await run("read", { path: file });
      assert.ok(!read.ok && !leaks(read.output), `${file}: ${read.output}`);
      assert.ok(!(await run("write", { path: file, content: "x" })).ok, file);
      assert.ok(!(await run("edit", { path: file, oldString: "n", newString: "x" })).ok, file);
      assert.ok(!(await run("multi_edit", { path: file, edits: [{ oldString: "n", newString: "x" }] })).ok, file);
      const grep = await run("grep", { pattern: "made|nvapi", path: file });
      assert.ok(!leaks(grep.output), `${file}: ${grep.output}`);
    }
    for (const dir of ["data/keys", "data/run"]) assert.ok(!(await run("ls", { path: dir, all: true })).ok);
    assert.ok(!leaks((await run("grep", { pattern: "made-up|nvapi" })).output));
    assert.doesNotMatch((await run("glob", { pattern: "**/*" })).output, /secrets\.json|api-keys|gate-admin/);
    assert.match((await run("grep", { pattern: "plain" })).output, /notes\.txt/);
    assert.ok((await run("read", { path: "notes.txt" })).ok);
    assert.ok(!leaks(said.join()));
    assert.equal(fs.readFileSync(path.join(root, "data/run/gate-admin.token"), "utf8"), TOKEN);
  });

  it("gets none through an instruction file or a command of any project", () => {
    const project = path.join(root, "project");
    fs.writeFileSync(path.join(process.env.INFAIX_HOME!, "mine.md"), "about me");
    const ways = ["../data/run/gate-admin.token", "../data/secrets.json", "../data/mine.md"].flatMap((file) => [`@${file}`, `@${path.join(project, file)}`]).join("\n");
    fs.writeFileSync(path.join(project, "AGENTS.md"), ways);
    const said = loadInstructionSet({ projectRoot: project, userConfigDir: process.env.INFAIX_HOME }).text;
    assert.ok(!leaks(said) && !said.includes("about me"), said);
    fs.writeFileSync(path.join(root, "AGENTS.md"), "@innocent.txt @data/secrets.json @notes.txt");
    const whole = loadInstructionSet({ projectRoot: root, userConfigDir: process.env.INFAIX_HOME }).text;
    assert.ok(!leaks(whole) && whole.includes("plain"), whole);
    fs.writeFileSync(path.join(process.env.INFAIX_HOME!, "INFAIX.md"), "@mine.md @run/gate-admin.token");
    const own = loadInstructionSet({ projectRoot: project, userConfigDir: process.env.INFAIX_HOME }).text;
    assert.ok(own.includes("about me") && !leaks(own), own);
    fs.rmSync(path.join(project, "AGENTS.md"));
    fs.linkSync(path.join(process.env.INFAIX_HOME!, "secrets.json"), path.join(project, "AGENTS.md"));
    assert.ok(!leaks(loadInstructionSet({ projectRoot: project, userConfigDir: process.env.INFAIX_HOME }).text));
    assert.ok(!leaks(expandFileRefs("@innocent.txt @data/secrets.json", root)));
  });

  it("reads no file outside a project that the project links to", () => {
    const project = path.join(root, "linked");
    const outside = path.join(root, "elsewhere");
    const text = "---\nname: taken\ndescription: PRIVATE\n---\nPRIVATE\n";
    for (const dir of ["commands", "agents", "skills/taken"]) fs.mkdirSync(path.join(outside, dir), { recursive: true });
    for (const file of ["INFAIX.md", "INFAIX.local.md", "commands/taken.md", "agents/taken.md", "skills/taken/SKILL.md"]) fs.writeFileSync(path.join(outside, file), text);
    fs.mkdirSync(project);
    // A junction needs no special rights on Windows, and counts as a link like any other.
    fs.symlinkSync(outside, path.join(project, ".infaix"), "junction");
    fs.symlinkSync(outside, path.join(project, "sub"), "junction");
    const all = () => [
      loadInstructionSet({ projectRoot: project, userConfigDir: path.join(root, "none") }).text,
      loadSubdirInstructions(project, path.join(project, "sub", "a.ts"), new Set()).text,
      JSON.stringify([...loadCommands({ projectRoot: project, userConfigDir: path.join(root, "none"), includeProject: true }).values()]),
      JSON.stringify([...loadSubagents({ projectRoot: project }).values()]),
      JSON.stringify([...loadSubagentsWithErrors({ projectRoot: project }).agents.values()]),
      JSON.stringify(listSkills({ projectRoot: project, trusted: true, builtinDir: path.join(root, "none") })),
    ];
    for (const said of all()) assert.ok(!said.includes("PRIVATE"), said);
    // The same files inside the project still work, also through a link that stays inside.
    for (const name of [".infaix", "sub"]) fs.unlinkSync(path.join(project, name));
    fs.cpSync(outside, path.join(project, "real"), { recursive: true });
    for (const name of [".infaix", "sub"]) fs.symlinkSync(path.join(project, "real"), path.join(project, name), "junction");
    for (const said of all()) assert.ok(said.includes("PRIVATE"), said);
  });
});
