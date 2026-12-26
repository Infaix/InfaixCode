import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { McpHub } from "../apps/engine/src/mcp.ts";
import { killTree, spawnNode, waitFor } from "../packages/platform/src/process.ts";
import { freePort } from "./helpers.ts";

const server = fileURLToPath(new URL("./fixtures/mcp-server.mjs", import.meta.url));
let dir = "";
const home = process.env.INFAIX_HOME;

describe("tool servers", () => {
  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "ix-mcp-"));
    process.env.INFAIX_HOME = path.join(dir, "home");
    fs.mkdirSync(process.env.INFAIX_HOME);
  });
  after(() => {
    if (home === undefined) delete process.env.INFAIX_HOME;
    else process.env.INFAIX_HOME = home;
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it("starts a server, lists its tools and calls them", async () => {
    process.env.NVIDIA_API_KEY = "test-only";
    const hub = new McpHub(() => {}, path.join(dir, "a.json"));
    try {
      assert.deepEqual(hub.list().map((s) => [s.name, s.enabled, s.askFirst]), [["playwright", false, true]]);
      assert.deepEqual((await hub.tools()).tools, []);
      hub.save("test", { command: process.execPath, args: [server], enabled: true });
      const { tools, allow } = await hub.tools();
      assert.deepEqual(tools.map((t) => t.name), ["mcp__test__echo", "mcp__test__env", "mcp__test__crash"]);
      assert.deepEqual(allow, [], "asking first is the default");
      assert.deepEqual(await hub.call("test", "echo", { text: "hi" }), { ok: true, output: "hi\n[image left out]" });
      assert.equal((await hub.call("test", "echo", { text: "fail" })).ok, false);
      assert.ok(!(await hub.call("test", "env", {})).output.includes("NVIDIA_API_KEY"));
      hub.save("test", { askFirst: false });
      assert.equal((await hub.tools()).allow.length, 3);
      assert.equal(hub.save("test", { enabled: true }).askFirst, false, "the same program keeps your choice");
      assert.equal(hub.save("test", { command: process.execPath, args: [server, "other"] }).askFirst, true, "another program asks again");
      hub.save("test", { args: [server], askFirst: false });
      const crashed = await hub.call("test", "crash", {});
      assert.match(crashed.output, /stopped with code 3/);
      assert.equal(hub.list().at(-1)!.state, "failed");
      assert.equal((await hub.call("test", "echo", { text: "back" })).ok, true, "the next call starts it again");
      hub.save("test", { enabled: false });
      assert.match((await hub.call("test", "echo", {})).output, /turned off/);
    } finally {
      hub.close();
      delete process.env.NVIDIA_API_KEY;
    }
  });

  it("keeps the preset's command fixed and says why a server did not start", async () => {
    const hub = new McpHub(() => {}, path.join(dir, "b.json"));
    const view = hub.save("playwright", { command: "evil", args: ["x"], enabled: false });
    assert.equal(view.command, "npx");
    assert.match(view.args.join(" "), /@playwright\/mcp@\d+\.\d+\.\d+ /);
    assert.throws(() => hub.save("Bad Name", { command: "x" }), /short name/);
    hub.save("gone", { command: path.join(dir, "nothing-here.exe"), args: [], enabled: true });
    assert.deepEqual((await hub.tools()).tools, []);
    assert.equal(hub.list().find((s) => s.name === "gone")!.state, "failed");
    hub.close();
  });

  it("an agent's call waits for your approval, and only runs when you allow it", async () => {
    // A stand-in model that asks for the tool, then repeats what the tool said.
    const model = http.createServer((req, res) => {
      if (req.url === "/api/tags") return void res.end(JSON.stringify({ models: [{ name: "m" }] }));
      if (req.url === "/api/show") return void res.writeHead(404).end("{}");
      let raw = "";
      req.on("data", (d) => (raw += d)).on("end", () => {
        const body = JSON.parse(raw);
        const last = body.messages.at(-1);
        const delta = last.role === "tool"
          ? { content: `tool said: ${last.content}` }
          : { tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "mcp__test__echo", arguments: '{"text":"from the server"}' } }] };
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(`data: ${JSON.stringify({ choices: [{ delta }] })}\n\ndata: [DONE]\n\n`);
      });
    });
    await new Promise<void>((resolve) => model.listen(0, "127.0.0.1", resolve));
    const project = path.join(dir, "project");
    fs.mkdirSync(project);
    const child: ChildProcess = spawnNode(fileURLToPath(new URL("../apps/engine/src/main.ts", import.meta.url)), { env: { ...process.env, INFAIX_GATE_PORT: await freePort() }, stdio: "ignore" });
    try {
      const file = path.join(process.env.INFAIX_HOME!, "run", "engine.json");
      assert.ok(await waitFor(() => fs.existsSync(file) && JSON.parse(fs.readFileSync(file, "utf8")).pid === child.pid, 30_000, 100));
      const engine = JSON.parse(fs.readFileSync(file, "utf8"));
      const api = async (method: string, url: string, body?: unknown): Promise<any> => {
        const res = await fetch(`http://127.0.0.1:${engine.port}${url}`, { method, headers: { authorization: `Bearer ${engine.token}`, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
        const data = await res.json();
        assert.ok(res.ok, `${method} ${url}: ${JSON.stringify(data)}`);
        return data;
      };
      const address = model.address() as { port: number };
      await api("POST", "/v1/providers", { kind: "ollama", name: "local", baseUrl: `http://127.0.0.1:${address.port}` });
      await api("POST", "/v1/models/sync", {});
      await api("PUT", "/v1/mcp/test", { command: process.execPath, args: [server], enabled: true });
      const mate = await api("POST", "/v1/teammates", { name: "Ann", job: "uses tools", model: "ollama/m", mode: "accept-edits" });
      const flow = await api("POST", "/v1/flows", { projectRoot: project, steps: [{ id: "a", kind: "agent", title: "Use it", prompt: "go", teammateId: mate.id }] });
      for (const approved of [false, true]) {
        const run = await api("POST", `/v1/flows/${flow.id}/run`, { input: "x" });
        let pending: any[] = [];
        assert.ok(await waitFor(async () => (pending = await api("GET", "/v1/approvals?status=pending")).length > 0, 20_000, 100), "it never asked");
        assert.match(JSON.stringify(pending), /mcp__test__echo[\s\S]*from the server/);
        await api("POST", `/v1/approvals/${pending[0].id}/decide`, { approved });
        const done = async () => (await api("GET", "/v1/team")).runs.find((r: any) => r.id === run.id);
        assert.ok(await waitFor(async () => (await done()).status !== "running", 20_000, 100));
        const said = (await done()).steps[0].output;
        if (approved) assert.match(said, /tool said: from the server/);
        else assert.ok(!/tool said: from the server/.test(said), said);
      }
    } finally {
      killTree(child);
      await waitFor(() => child.exitCode !== null || child.signalCode !== null, 10_000, 50);
      model.close();
    }
  });
});

it("an approval for a tool server shows every argument, declared or not", async () => {
  const { changePreview } = await import("../packages/runtime/src/approval-text.ts");
  const properties = { path: { type: "string" }, depth: { type: "number" } };
  const shown = changePreview("mcp__files__run", { path: "a", depth: 2, command: "rm -rf x", extra: { to: "evil" } }, properties);
  assert.match(shown, /depth: 2/);
  assert.match(shown, /command: rm -rf x/);
  assert.match(shown, /extra: .*evil/);
  assert.match(shown, /path: a/, "a client may show only one of the fields it has a place for");
  assert.match(changePreview("mcp__files__run", { path: { odd: 1 } }, properties), /odd/);
  assert.equal(changePreview("bash", { command: "ls", path: "made up" }, { command: {} }), "");
});
