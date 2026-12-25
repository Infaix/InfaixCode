// Extensions, project search, file actions and the suggestions ahead of the cursor. No network and no paid model.
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import fs from "node:fs";
import { createServer } from "node:http";
import type { Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { deflateRawSync } from "node:zlib";
import { Completer, isPrivate, tidy } from "../apps/engine/src/complete.ts";
import { Extensions, contrast, palette, parseLoose, readSnippets, toolServer } from "../apps/engine/src/extensions.ts";
import { restoreCopies } from "../apps/engine/src/git.ts";
import { openProjectFile, saveProjectFile } from "../apps/engine/src/files.ts";
import { setTrusted } from "../apps/engine/src/harness.ts";
import { deleteFile, editFiles, globs, makeFolder, moveFile, pattern, replaceInProject, searchProject } from "../apps/engine/src/search.ts";
import { projectTasks } from "../apps/engine/src/build.ts";
import { fillStyle } from "../apps/gate/src/providers.ts";
import { killTree, spawnNode, waitFor } from "../packages/platform/src/process.ts";
import { Zip } from "../packages/platform/src/unzip.ts";

/** A small zip archive in memory. */
function zip(files: Record<string, string>): Buffer {
  const [parts, list]: [Buffer[], Buffer[]] = [[], []];
  let at = 0;
  for (const [name, text] of Object.entries(files)) {
    const [raw, title] = [Buffer.from(text), Buffer.from(name)];
    const data = deflateRawSync(raw);
    const head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50, 0);
    head.writeUInt16LE(title.length, 26);
    const row = Buffer.alloc(46);
    row.writeUInt32LE(0x02014b50, 0);
    row.writeUInt16LE(8, 10);
    row.writeUInt32LE(data.length, 20);
    row.writeUInt32LE(raw.length, 24);
    row.writeUInt16LE(title.length, 28);
    row.writeUInt32LE(at, 42);
    parts.push(head, title, data);
    list.push(row, title);
    at += 30 + title.length + data.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(at, 16);
  return Buffer.concat([...parts, ...list, end]);
}

let dir = "";
let root = "";
const home = process.env.INFAIX_HOME;
const put = (name: string, text: string) => (fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true }), fs.writeFileSync(path.join(root, name), text));
const get = (name: string) => fs.readFileSync(path.join(root, name), "utf8");

before(() => {
  dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "ix-ide-")));
  root = path.join(dir, "project");
  fs.mkdirSync(root);
  process.env.INFAIX_HOME = path.join(dir, "home");
});
after(() => {
  if (home === undefined) delete process.env.INFAIX_HOME;
  else process.env.INFAIX_HOME = home;
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe("extensions", () => {
  it("holds unpacked files to their limit when the archive lies about their size", () => {
    const [name, body] = [Buffer.from("a.json"), Buffer.alloc(5000, 32)];
    const [head, row, end] = [Buffer.alloc(30), Buffer.alloc(46), Buffer.alloc(22)];
    head.writeUInt32LE(0x04034b50, 0);
    head.writeUInt16LE(name.length, 26);
    row.writeUInt32LE(0x02014b50, 0);
    row.writeUInt32LE(body.length, 20);
    row.writeUInt32LE(10, 24);
    row.writeUInt16LE(name.length, 28);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(1, 10);
    end.writeUInt32LE(30 + name.length + body.length, 16);
    const stored = new Zip(Buffer.concat([head, name, body, row, name, end]));
    assert.throws(() => stored.read("a.json", 1000), /too large/);
    assert.equal(stored.read("a.json", 5000)!.length, 5000);
  });

  const manifest = {
    name: "x", displayName: "%title%", version: "1.0.0", main: "./run.js",
    contributes: { themes: [{ label: "Night", uiTheme: "vs-dark", path: "./themes/night.json" }, { label: "Lost", path: "./themes/none.json" }], snippets: [{ language: "rust", path: "./s.json" }], commands: [{}] },
  };

  it("takes themes and snippets from a package and nothing else", () => {
    const box = new Extensions(path.join(dir, "ext"));
    const row = box.add("me.x", zip({
      "extension/package.json": JSON.stringify(manifest),
      "extension/package.nls.json": '{"title":"Night pack"}',
      "extension/run.js": "throw 1",
      "extension/themes/base.json": '{"colors":{"editor.background":"#101010"},"tokenColors":[{"scope":"comment","settings":{"foreground":"#111111"}}]}',
      "extension/themes/night.json": '{ // night\n "include": "./base.json", "colors": {"editor.foreground": "#eee",}, }',
      "extension/s.json": '{"Main":{"prefix":["main","fnmain"],"body":["fn main() {","\\t$0","}"],"description":"d"}}',
    }));
    assert.deepEqual([row.title, row.themes.map((t) => t.label), row.unused], ["Night pack", ["Night"], ["commands", "its own program"]]);
    const colours = box.colours("me.x/0");
    assert.deepEqual([colours.code, colours.text], ["#101010", "#eeeeee"]);
    assert.ok(contrast(colours.synComment, colours.code) >= 4.5, "an unreadable comment colour is lifted");
    assert.deepEqual(box.snippets("rust").map((s) => s.prefix), ["main", "fnmain"]);
    assert.deepEqual(fs.readdirSync(path.join(dir, "ext", "me.x")).sort(), ["snippets-0.json", "theme-0.json"], "its program is not kept");
    box.enable("me.x", false);
    assert.deepEqual(new Extensions(path.join(dir, "ext")).snippets("rust"), []);
    box.remove("me.x");
    assert.ok(!fs.existsSync(path.join(dir, "ext", "me.x")));
  });

  it("refuses packages that add nothing, lead outside or are damaged", () => {
    const box = new Extensions(path.join(dir, "ext2"));
    assert.throws(() => box.add("me.y", zip({ "extension/package.json": '{"name":"y","main":"a.js"}' })), /only runs inside VS Code/);
    assert.throws(() => box.add("me.z", zip({ "extension/package.json": '{"contributes":{"themes":[{"label":"a","path":"../../../x.json"}]}}', "x.json": "{}" })), /no colour themes/);
    assert.throws(() => box.add("me.z", Buffer.from("no zip at all, but long enough to look")), /not a zip/);
    assert.throws(() => box.add("../../evil", zip({ "extension/package.json": JSON.stringify(manifest), "extension/themes/night.json": "{}" })), /unknown extension/);
    assert.throws(() => new Zip(zip({ a: "x".repeat(100) })).read("a", 10), /too large/);
    assert.deepEqual(box.list(), []);
  });

  it("reads loose JSON, snippets and theme colours", () => {
    assert.deepEqual(parseLoose('{"a": "// not a comment, ]", /* x */ "b": [1, 2, /* y */ ], }'), { a: "// not a comment, ]", b: [1, 2] });
    assert.deepEqual(parseLoose('{"a": [[1,], {"b": 2, // x\n }, ], "c": ",}",}'), { a: [[1], { b: 2 }], c: ",}" });
    assert.equal((parseLoose(`[${"[1,],".repeat(200_000)}]`) as unknown[]).length, 200_000);
    const start = Date.now();
    assert.throws(() => parseLoose(",/*".repeat(300_000)));
    assert.ok(Date.now() - start < 3000, "odd files do not hold the engine up");
    assert.equal(readSnippets({ a: { prefix: "x", body: "1" }, b: { body: "2" }, c: null }).length, 1);
    for (const dark of [true, false]) {
      const p = palette({}, dark);
      for (const key of ["text", "muted", "accent", "ok", "danger", "synKeyword"] as const) assert.ok(contrast(p[key], p.code) >= 4.5 && contrast(p[key], p.bg) >= 4.5, `${key} dark=${dark}`);
      assert.ok(contrast(p.onFill, p.fill) >= 4.5);
    }
  });

  it("adds agent tools only with an exact version and without hidden needs", () => {
    const entry = (over: object) => ({ server: { name: "io.x/My Tool", version: "1.0.0", packages: [{ registryType: "npm", identifier: "@x/tool", version: "1.2.3", transport: { type: "stdio" }, ...over }] } });
    assert.deepEqual([toolServer(entry({}))!.name, toolServer(entry({}))!.args], ["my-tool", ["-y", "@x/tool@1.2.3"]]);
    assert.deepEqual(toolServer(entry({ registryType: "pypi", identifier: "tool" }))!.args, ["tool==1.2.3"]);
    assert.deepEqual(toolServer(entry({ packageArguments: [{ type: "named", name: "--a", value: "b" }, { type: "positional", value: "c" }] }))!.args.slice(2), ["--a", "b", "c"]);
    for (const over of [{ version: "latest" }, { identifier: "--registry=http://evil" }, { transport: { type: "sse" } }, { registryType: "oci" }, { environmentVariables: [{ name: "TOKEN", isRequired: true }] }, { packageArguments: [{ type: "positional", isRequired: true }] }]) {
      assert.ok(toolServer(entry(over))!.blocked, JSON.stringify(over));
    }
  });
});

describe("project search and files", () => {
  before(() => {
    put(".gitignore", "ignored\n");
    put("src/a.ts", "const Foo = 1;\nfoo(Foo);\r\n");
    put("src/b.md", "foo\n");
    put("node_modules/x.js", "foo");
    put("ignored/x.js", "foo");
    put("bin.dat", "foo\0");
    put("package.json", '{"scripts":{"test":"x","bad name; rm":"y"}}');
  });

  it("finds text, words and patterns, and leaves build folders out", async () => {
    const run = async (input: object) => (await searchProject(root, input)).hits.map((hit) => `${hit.path}:${hit.lines.map((l) => `${l.line}x${l.marks.length}`).join(",")}`).sort();
    assert.deepEqual(await run({ query: "foo" }), ["src/a.ts:1x1,2x2", "src/b.md:1x1"]);
    assert.deepEqual(await run({ query: "foo", exact: true, exclude: "*.md" }), ["src/a.ts:2x1"]);
    assert.deepEqual(await run({ query: "Fo", word: true }), []);
    assert.deepEqual(await run({ query: "^const \\w+", regex: true, include: "src" }), ["src/a.ts:1x1"]);
    await assert.rejects(searchProject(root, { query: "(", regex: true }), /does not work/);
    assert.equal(globs("**/*.ts, docs")!("a/docs/x.md"), true);
    assert.equal(globs("*.ts")!("a/x.tsx"), false);
    const yes: Array<[string, string]> = [["src", "a/src/b.ts"], ["src/**", "src/a/b.ts"], ["src/*.ts", "x/src/a.ts"], ["**/test/**", "test/a"], ["a/**/b", "a/b"], ["a/**/b", "a/x/y/b"], ["?.TS", "q/a.ts"], ["*", "a"]];
    const no: Array<[string, string]> = [["src", "a/srcs/b.ts"], ["src/*.ts", "src/a/b.ts"], ["a/**/b", "a/xb"], ["a?b", "a/b"], ["b.ts", "ab.ts"]];
    for (const [glob, file] of yes) assert.equal(globs(glob)!(file), true, `${glob} takes ${file}`);
    for (const [glob, file] of no) assert.equal(globs(glob)!(file), false, `${glob} leaves ${file}`);
    const start = Date.now();
    assert.equal(globs(`${"*a".repeat(60)}b`)!("a".repeat(250)), false);
    assert.ok(Date.now() - start < 1000, "no pattern is slow");
    assert.equal(pattern("a.b", {}).pattern, "a\\.b");
  });

  it("stops a pattern that never ends, without blocking the engine", { timeout: 40_000 }, async () => {
    put("slow.txt", `${"a".repeat(40)}!`);
    const slow = searchProject(root, { query: "(a+)+$", regex: true, include: "slow.txt" });
    await new Promise((resolve) => setTimeout(resolve, 300));
    const next = await searchProject(root, { query: "foo", include: "src" });
    assert.equal(next.hits.length, 2);
    assert.match((await slow).note!, /newer search/);
    fs.rmSync(path.join(root, "slow.txt"));
  });

  it("replaces in chosen files and can undo it", () => {
    const { undo, done } = replaceInProject(root, { query: "foo", with: "$&bar", files: ["src/a.ts", "../x"] });
    assert.equal(done, "Replaced 3 matches in 1 file");
    assert.equal(get("src/a.ts"), "const $&bar = 1;\n$&bar($&bar);\r\n", "the new text is taken as it is");
    assert.equal(get("src/b.md"), "foo\n");
    assert.deepEqual(restoreCopies(root, undo).restored, ["src/a.ts"]);
    assert.equal(get("src/a.ts"), "const Foo = 1;\nfoo(Foo);\r\n");
  });

  it("puts every file back when one cannot be written", () => {
    put("two/a.txt", "old");
    put("two/b.txt", "old");
    // The new text pushes the second file over the size that can be saved.
    put("two/b.txt", "old ".repeat(200_000));
    assert.throws(() => replaceInProject(root, { query: "old", with: "much longer text", files: ["two/a.txt", "two/b.txt"] }), /Nothing was replaced/);
    assert.equal(get("two/a.txt"), "old");
    fs.rmSync(path.join(root, "two"), { recursive: true });
  });

  it("applies a rename to several files at once, or to none", () => {
    put("ren/a.txt", "é one one\r\ntwo one");
    put("ren/b.txt", "one\n");
    const edits = [[[0, 2], [0, 5], "1"], [[0, 6], [0, 9], "1"], [[1, 4], [1, 7], "1"]];
    const { done, undo } = editFiles(root, { done: "Renamed", files: [{ path: "ren/a.txt", edits }, { path: "ren/b.txt", edits: [[[0, 0], [0, 3], "1"]] }] });
    assert.equal(done, "Renamed in 2 files");
    assert.deepEqual([get("ren/a.txt"), get("ren/b.txt")], ["é 1 1\r\ntwo 1", "1\n"]);
    assert.equal(restoreCopies(root, undo).restored.length, 2);
    for (const bad of [[[[9, 0], [9, 1], "x"]], [[[0, 0], [0, 3], "x"], [[0, 1], [0, 2], "y"]], [[[-1, 0], [0, 1], "x"]]]) assert.throws(() => editFiles(root, { files: [{ path: "ren/b.txt", edits: [[[0, 0], [0, 1], "z"]] }, { path: "ren/a.txt", edits: bad }] }));
    assert.throws(() => editFiles(root, { files: [{ path: "../x", edits: [] }] }));
    assert.equal(get("ren/b.txt"), "one\n");
    fs.rmSync(path.join(root, "ren"), { recursive: true });
  });

  it("leaves Git's own folder and links alone", () => {
    put(".git/config", "[core]\n");
    const open = openProjectFile(root, ".git/config");
    assert.match(open.readOnly!, /Git keeps/);
    for (const name of [".git/config", ".GIT/config", ".git./config", ".git /config", "GIT~1/config", ".git::$INDEX_ALLOCATION/config", "sub/.git/hooks/pre-commit"]) assert.throws(() => saveProjectFile(root, name, "x", null), undefined, name);
    for (const name of [".git.", "GIT~1/hooks", "a/.git "]) assert.throws(() => makeFolder(root, name), /cannot be changed/, name);
    assert.equal(get(".git/config"), "[core]\n");
    fs.rmSync(path.join(root, ".git"), { recursive: true });
    put("real/x.txt", "x");
    fs.symlinkSync(path.join(root, "real"), path.join(root, "link"), "junction");
    for (const run of [() => deleteFile(root, "link"), () => moveFile(root, "link", "other"), () => deleteFile(root, "link/x.txt")]) assert.throws(run, /link to another place/);
    assert.equal(get("real/x.txt"), "x");
    fs.rmSync(path.join(root, "link"), { recursive: true });
    fs.rmSync(path.join(root, "real"), { recursive: true });
  });

  it("makes, moves and deletes, and keeps what it deletes", () => {
    makeFolder(root, "docs/new");
    put("docs/new/a.txt", "a");
    assert.equal(moveFile(root, "docs/new/a.txt", "docs/b.txt").path, "docs/b.txt");
    assert.throws(() => moveFile(root, "docs/b.txt", "src/a.ts"), /already there/);
    assert.throws(() => moveFile(root, "docs", "docs/new/x"), /into itself/);
    const { undo } = deleteFile(root, "docs");
    assert.ok(!fs.existsSync(path.join(root, "docs")));
    restoreCopies(root, undo);
    assert.equal(get("docs/b.txt"), "a");
    for (const bad of ["../x", "", ".", ".git", ".git/config"]) assert.throws(() => deleteFile(root, bad), undefined, bad);
    assert.deepEqual(projectTasks(root), [], "a folder that is not trusted offers nothing to run");
    setTrusted(root, true);
    assert.deepEqual(projectTasks(root).map((task) => task.command), ["npm run test"]);
    setTrusted(root, false);
  });
});

describe("suggestions ahead of the cursor", () => {
  let gate: ChildProcess;
  let provider: Server;
  let base = "";
  let admin = "";
  let asked: any[] = [];
  let answer: (url: string, body: any) => [number, unknown] = () => [200, {}];
  const call = (method: string, route: string, body?: unknown) => fetch(`${base}/admin${route}`, { method, headers: { authorization: `Bearer ${admin}`, "content-type": "application/json" }, body: body && JSON.stringify(body) });

  before(async () => {
    const gateHome = path.join(dir, "gate");
    fs.mkdirSync(gateHome);
    provider = createServer((req, res) => {
      if (req.url === "/api/tags") return res.end(JSON.stringify({ models: [{ name: "m" }, { name: "chatty" }] }));
      if (req.url === "/api/show") return void res.writeHead(404).end("{}");
      let raw = "";
      req.on("data", (chunk) => (raw += chunk));
      req.on("end", () => {
        const body = JSON.parse(raw);
        asked.push({ url: req.url, body });
        const [status, json] = answer(req.url!, body);
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(json));
      });
    });
    await new Promise<void>((resolve) => provider.listen(0, "127.0.0.1", resolve));
    const { PATH, Path, SystemRoot, TEMP, TMP } = process.env;
    gate = spawnNode(fileURLToPath(new URL("../apps/gate/src/main.ts", import.meta.url)), {
      env: { PATH, Path, SystemRoot, TEMP, TMP, HOME: gateHome, USERPROFILE: gateHome, INFAIX_HOME: gateHome, INFAIX_GATE_PORT: String(49000 + Math.floor(Math.random() * 1000)) },
      stdio: ["ignore", "ignore", "inherit"],
    });
    const file = path.join(gateHome, "run", "gate.json");
    assert.ok(await waitFor(() => fs.existsSync(file), 20_000, 50));
    base = `http://127.0.0.1:${JSON.parse(fs.readFileSync(file, "utf8")).port}`;
    const names = [gateHome, path.join(gateHome, "run")].flatMap((at) => fs.readdirSync(at).map((name) => path.join(at, name)));
    admin = JSON.parse(fs.readFileSync(names.find((name) => /admin/.test(path.basename(name)))!, "utf8")).token;
    await call("POST", "/providers", { kind: "ollama", baseUrl: `http://127.0.0.1:${(provider.address() as { port: number }).port}/v1` });
  });
  after(async () => {
    const gone = new Promise((resolve) => gate.once("exit", resolve));
    killTree(gate);
    await gone;
    provider.closeAllConnections();
    provider.close();
  });

  const completer = () => new Completer({
    gateUrl: base,
    createRoute: async (sessionId, model, budgetUsd) => (await call("POST", "/routes", { sessionId, model, budgetUsd })).json() as Promise<{ token: string }>,
    revokeRoute: async (token) => void (await call("DELETE", `/routes/${token}`)),
  });

  it("asks a model that fills gaps, counts it, and answers a repeat from memory", async () => {
    asked = [];
    answer = () => [200, { response: "a + b;\n}", done_reason: "stop", prompt_eval_count: 9, eval_count: 4 }];
    const mine = completer();
    const input = { path: "a.ts", before: "function add(a, b) {\n  return ", after: "\n}\n", model: "ollama/m" };
    assert.deepEqual(await mine.inline(input), { text: "a + b;" });
    await mine.inline(input);
    assert.equal(asked.length, 1);
    assert.deepEqual([asked[0].url, asked[0].body.suffix, asked[0].body.stream], ["/api/generate", "\n}\n", false]);
    const usage = (await (await call("GET", `/usage?sessionId=inline-${new Date().toISOString().slice(0, 10)}`)).json()) as any[];
    assert.deepEqual([usage[0].input_tokens, usage[0].output_tokens], [9, 4]);
  });

  it("counts an answer it cannot read, because the provider may bill it", async () => {
    const mine = completer();
    const count = async () => ((await (await call("GET", `/usage?sessionId=inline-${new Date().toISOString().slice(0, 10)}`)).json()) as any[]).length;
    const before = await count();
    answer = () => [200, "not an answer"];
    await assert.rejects(mine.rewrite({ path: "a.ts", code: "x", ask: "y", model: "ollama/m" }), /no completion/);
    const rows = (await (await call("GET", "/usage")).json()) as any[];
    assert.ok(rows.some((row) => row.session_id.startsWith("inline-edit-") && row.estimated));
    assert.equal(await count(), before);
  });

  it("asks in words when the model cannot fill gaps, and remembers that", async () => {
    asked = [];
    answer = (url) => (url === "/api/generate" ? [400, { error: '"chatty" does not support insert' }] : [200, { choices: [{ message: { content: "```ts\nreturn 1;\n```" } }] }]);
    const mine = completer();
    assert.equal((await mine.inline({ path: "a.ts", before: "f() {\n  ", after: "\n}", model: "ollama/chatty" })).text, "return 1;");
    await mine.inline({ path: "a.ts", before: "g() {\n  ", after: "\n}", model: "ollama/chatty" });
    assert.deepEqual(asked.map((row) => row.url), ["/api/generate", "/v1/chat/completions", "/v1/chat/completions"]);
  });

  it("never sends files that hold keys", async () => {
    asked = [];
    const mine = completer();
    assert.match((await mine.inline({ path: "app/.env.local", before: "KEY=", after: "", model: "ollama/m" })).skipped!, /never sent/);
    await assert.rejects(mine.rewrite({ path: "server.pem", code: "x", ask: "y", model: "ollama/m" }), /never sent/);
    assert.equal(asked.length, 0);
    for (const file of [".env", "a/.env.prod", "id_rsa", "x\\deploy.key", "secrets.json", ".npmrc", "prod.env", ".git-credentials", "app.jks", "terraform.tfstate", "app.env.local", "secret.pem.", "x-firebase-adminsdk-1.json"]) assert.ok(isPrivate(file), file);
    for (const file of ["env.ts", "keyboard.rs", "src/secretsView.ts"]) assert.ok(!isPrivate(file), file);
  });

  it("refuses paid models without a budget, like any other request", async () => {
    const mine = completer();
    await assert.rejects(mine.inline({ path: "a.ts", before: "x", after: "", model: "openai/gpt" }), (err: Error & { status?: number }) => err.status === 402);
  });

  it("writes a commit message and rewrites a selection", async () => {
    answer = (_url, body) => [200, { choices: [{ message: { content: /commit message/.test(body.messages[0].content) ? '"Add a thing"' : "```js\nlet b = 2;\n```" } }] }];
    const mine = completer();
    assert.equal(await mine.commitMessage("diff", "ollama/m"), "Add a thing");
    assert.equal(await mine.rewrite({ path: "a.js", code: "let a = 1;\n", ask: "rename", model: "ollama/m" }), "let b = 2;\n");
    await assert.rejects(mine.rewrite({ path: "a.js", code: "x", ask: " ", model: "ollama/m" }), /what should change/);
  });

  it("fits an answer into its gap", () => {
    assert.equal(tidy("x)", "f(", ")"), "x");
    assert.equal(tidy("  return x;", "  return ", ""), "x;");
    assert.equal(tidy("a\nb\nend", "", "\nend\n"), "a\nb");
    assert.equal(tidy("ok<|endoftext|>junk", "", ""), "ok");
    assert.equal(tidy("   \n", "a", ""), "");
    assert.equal(fillStyle("openai-compatible", "https://api.mistral.ai/v1"), "mistral");
    assert.equal(fillStyle("openai-compatible", "https://api.mistral.ai.evil.com/v1"), undefined);
  });
});
