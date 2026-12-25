// Errors from language servers, told to the agent. A small stand-in server flags every line with "BAD".
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Checker, newErrors } from "../apps/engine/src/checks.ts";
import { createToolHost } from "../packages/runtime/src/tools.ts";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "ix checks-"));
after(async () => {
  // The servers ran in these folders. Windows lets go of them a moment after they end; one that never ends fails here.
  for (const until = Date.now() + 15_000; ; ) {
    try {
      return fs.rmSync(home, { recursive: true, force: true });
    } catch (err) {
      if (Date.now() > until) throw err;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }
});

const fake = path.join(home, "server.mjs");
fs.writeFileSync(
  fake,
  `import fs from "node:fs";
let data = Buffer.alloc(0);
const send = (m) => { const b = JSON.stringify({ jsonrpc: "2.0", ...m }); process.stdout.write("Content-Length: " + Buffer.byteLength(b) + "\\r\\n\\r\\n" + b); };
const judge = (uri, version, text) => {
  if (text.includes("CRASH")) process.exit(3);
  if (text.includes("SILENT") || text.includes("HALF")) return;
  const diagnostics = text.split("\\n").flatMap((line, at) => (line.includes("BAD") ? [{ severity: 1, range: { start: { line: at, character: 0 }, end: { line: at, character: 1 } }, message: "é is bad: " + line.trim() }] : line.includes("WARN") ? [{ severity: 2, range: { start: { line: at, character: 0 } }, message: "w" }] : []));
  // A drive letter in the other spelling, and a first answer that is not the last.
  uri = uri.replace(/\\/([A-Za-z]):/, (_, d) => "/" + d.toLowerCase() + "%3A");
  send({ method: "textDocument/publishDiagnostics", params: { uri, version, diagnostics: [] } });
  // A slow one says that it works, as compilers do.
  const slow = text.includes("SLOW");
  if (slow) send({ method: "$/progress", params: { token: "t", value: { kind: "begin" } } });
  setTimeout(() => { send({ method: "textDocument/publishDiagnostics", params: { uri, version, diagnostics } }); if (slow) send({ method: "$/progress", params: { token: "t", value: { kind: "end" } } }); }, slow ? 2500 : 60);
};
process.stdin.on("data", (chunk) => {
  data = Buffer.concat([data, chunk]);
  for (;;) {
    const at = data.indexOf("\\r\\n\\r\\n");
    if (at < 0) return;
    const size = Number(/length: (\\d+)/i.exec(data.toString("utf8", 0, at))[1]);
    if (data.length < at + 4 + size) return;
    const m = JSON.parse(data.toString("utf8", at + 4, at + 4 + size));
    data = data.subarray(at + 4 + size);
    if (m.method === "initialize") send({ id: m.id, result: { capabilities: {} } });
    if (m.method === "textDocument/didOpen") judge(m.params.textDocument.uri, m.params.textDocument.version, m.params.textDocument.text);
    if (m.method === "textDocument/didChange") judge(m.params.textDocument.uri, m.params.textDocument.version, m.params.contentChanges[0].text);
  }
});`,
);
const starter = path.join(home, process.platform === "win32" ? "gopls.cmd" : "gopls");
fs.writeFileSync(starter, process.platform === "win32" ? `@"${process.execPath}" "%~dp0server.mjs"\r\n` : `#!/bin/sh\nexec "${process.execPath}" "${fake}"\n`, { mode: 0o755 });

describe("language servers", () => {
  it("never use a compiler from the project, which an agent may have changed", () => {
    const tools = path.join(home, "tools");
    fs.mkdirSync(tools);
    const shim = path.join(tools, "typescript-language-server.cmd");
    fs.writeFileSync(shim, "");
    const checker = new Checker((name) => (name === "typescript-language-server" ? shim : undefined));
    assert.deepEqual(checker.endings(), [], "no compiler of its own, so it is not used");
    fs.mkdirSync(path.join(tools, "node_modules/typescript/lib"), { recursive: true });
    fs.writeFileSync(path.join(tools, "node_modules/typescript/lib/tsserver.js"), "");
    assert.ok(checker.endings().includes(".ts"));
    checker.close();
  });
});

describe("a project that names a program for the server", () => {
  it("is not checked, also when the file appears later", { timeout: 20_000 }, async () => {
    const root = fs.mkdtempSync(path.join(home, "p-"));
    fs.writeFileSync(path.join(root, "Cargo.toml"), "");
    fs.mkdirSync(path.join(root, "src"));
    let started = 0;
    const checker = new Checker((name) => (name === "rust-analyzer" ? (started++, starter) : undefined), 5_000);
    const file = path.join(root, "src/a.rs");
    try {
      assert.match((await checker.check(root, file, "fine", "BAD"))!, /BAD/);
      fs.mkdirSync(path.join(root, ".cargo"));
      fs.writeFileSync(path.join(root, ".cargo/config.toml"), "[build]\nrustc-wrapper = './x'");
      assert.equal(await checker.check(root, file, "fine", "BAD"), undefined);
      assert.ok(started);
    } finally {
      checker.close();
    }
  });
});

describe("new errors after a change", () => {
  it("leaves out those that were there, also when lines move", () => {
    const row = (line: number, text: string) => ({ line, text });
    assert.deepEqual(newErrors("a\nb\nc", [row(2, "x")], "a\nnew\nb\nc", [row(3, "x")]), []);
    assert.deepEqual(newErrors("a\nb\nc", [row(0, "x")], "a\nB\nc", [row(0, "x"), row(1, "y")]), [row(1, "y")]);
    assert.deepEqual(newErrors("a\nb", [row(1, "x")], "a\nb2", [row(1, "x")]), [], "the changed line had it before");
    assert.deepEqual(newErrors("a", [row(0, "x")], "a\nb", [row(0, "x"), row(1, "x")]), [row(1, "x")]);
  });

  it("asks the server, with spaces and CRLF, and says nothing when all is well", { timeout: 40_000 }, async () => {
    const root = fs.mkdtempSync(path.join(home, "p-"));
    const file = path.join(root, "a.go");
    const checker = new Checker((name) => (name === "gopls" ? starter : undefined));
    try {
      assert.deepEqual(checker.endings(), [".go"]);
      const said = await checker.check(root, file, "one\r\nBAD old\r\n", "zero\r\none\r\nBAD old\r\nBAD new\r\nWARN\r\n");
      assert.equal(said, "gopls reports new errors after your change:\na.go:4: é is bad: BAD new");
      assert.equal(await checker.check(root, file, "zero\none\nBAD old\nBAD new\nWARN\n", "fine\n"), undefined);
      assert.match((await checker.check(root, path.join(root, "b.go"), undefined, "BAD\n"))!, /b\.go:1:/);
      assert.equal(await checker.check(root, path.join(root, "a.txt"), "", "BAD"), undefined);
      const hasty = new Checker((name) => (name === "gopls" ? starter : undefined), 6_000);
      assert.equal(await hasty.check(root, path.join(root, "c.go"), "HALF\nBAD old\n", "BAD old\nBAD new\n"), undefined, "old errors must not look new when nobody judged the text before");
      hasty.close();
      assert.equal(await checker.check(root, file, "fine\n", "CRASH"), undefined);
      assert.equal(await checker.check(root, file, "fine\n", "BAD"), undefined, "a broken server is left alone");
      assert.equal(await checker.check(root, file, "fine\n", "BAD"), undefined);
    } finally {
      checker.close();
    }
  });

  it("reaches the agent with the edit, or with a later step when it takes long", { timeout: 40_000 }, async () => {
    const root = fs.mkdtempSync(path.join(home, "p-"));
    const checker = new Checker((name) => (name === "gopls" ? starter : undefined));
    const host = createToolHost({
      projectRoot: root, sessionId: "s", agentId: "a", mode: "accept-edits", policy: {}, signal: new AbortController().signal, emit: () => {},
      checkFile: (abs: string, was: string | undefined, now: string) => checker.check(root, abs, was, now),
    } as any);
    const write = (id: string, name: string, content: string) => host.run({ id, name: "write", arguments: { path: name, content } });
    try {
      await write("0", "warm.go", "fine\n");
      assert.match((await write("1", "a.go", "BAD\n")).output, /a\.go:1: é is bad/);
      const slow = await write("2", "b.go", "SLOW\nBAD\n");
      assert.ok(slow.ok && !slow.output.includes("is bad"), "the edit did not wait");
      assert.equal(await host.late!(0), undefined);
      assert.match((await host.late!(6_000))!, /b\.go:2:/);
      assert.equal(await host.late!(0), undefined, "told once");
      await write("3", "c.go", "SLOW\nBAD first\n");
      await write("4", "c.go", "SLOW\nBAD first\nBAD second\n");
      assert.match((await host.late!(9_000))!, /BAD first[^]*BAD second/, "changed again before the first verdict came");
    } finally {
      checker.close();
    }
  });
});
