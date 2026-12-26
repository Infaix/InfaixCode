// The agent loop's failure handling, driven by a scripted stand-in for the gate (no provider, no cost).
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createServer } from "node:http";
import type { Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ChildProcess } from "node:child_process";
import { createToolHost, runAgent } from "../packages/runtime/src/index.ts";
import type { AgentRunOptions, ExtraTool } from "../packages/runtime/src/index.ts";
import { isProtectedPath } from "../packages/security/src/index.ts";
import { webFetch } from "../packages/runtime/src/tools/web.ts";
import { killTree, spawnNode, waitFor } from "../packages/platform/src/process.ts";
import { parseCompletion } from "../apps/gate/src/providers.ts";

type Reply = Record<string, unknown> | { status: number; text: string };
let root = "";
let server: Server;
let script: Reply[] = [];
let requests: Array<{ messages: any[]; tools: any[]; max_tokens: number }> = [];

const say = (content: string, finish_reason = "stop") => ({ choices: [{ message: { content }, finish_reason }] });
const call = (name: string, args: unknown, id = "c") => ({ id, type: "function", function: { name, arguments: typeof args === "string" ? args : JSON.stringify(args) } });
const calls = (list: unknown[], finish_reason = "tool_calls") => ({ choices: [{ message: { content: "", tool_calls: list }, finish_reason }] });

function run(replies: Reply[], extra: Partial<AgentRunOptions> = {}) {
  script = replies;
  requests = [];
  const events: Array<{ type: string; payload: any }> = [];
  const result = runAgent({
    projectRoot: root, sessionId: "s", agentId: "a", routeToken: "t", model: "x/y", mode: "accept-edits", policy: { allow: ["bash"] },
    gateUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    maxTurns: 8, systemPrompt: "sys", history: [], text: "do it", signal: new AbortController().signal,
    emit: (event) => events.push(event as { type: string; payload: any }),
    ...extra,
  });
  return { result, events };
}
const toolMessages = () => requests.at(-1)!.messages.filter((m) => m.role === "tool");

before(async () => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ix-loop-")));
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      requests.push(JSON.parse(body));
      const reply = script.shift() ?? say("done");
      if ("status" in reply) return res.writeHead(reply.status as number).end(String(reply.text));
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(reply));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
});
after(() => {
  server.close();
  fs.rmSync(root, { recursive: true, force: true });
});

describe("agent loop recovery", () => {
  it("never runs a tool call whose arguments were cut off, and asks for a longer reply next time", async () => {
    fs.writeFileSync(path.join(root, "keep.txt"), "important");
    const { result } = run([calls([call("write", '{"path":"keep.txt","content":"abc')], "length")]);
    assert.equal((await result).text, "done");
    assert.equal(fs.readFileSync(path.join(root, "keep.txt"), "utf8"), "important");
    assert.match(toolMessages()[0].content, /length limit/);
    assert.equal(requests[1].max_tokens, requests[0].max_tokens * 2);
    const sent = requests[1].messages.find((m) => m.tool_calls);
    assert.equal(sent.tool_calls[0].function.arguments, "{}", "broken JSON must not be sent back");
  });

  it("continues a cut-off answer and joins the pieces", async () => {
    const { result } = run([say("first half, ", "length"), say("second half")]);
    assert.equal((await result).text, "first half, second half");
  });

  it("keeps calls apart and gives each its own id when the provider sends none", async () => {
    const { result } = run([calls([call("ls", {}, ""), call("glob", { pattern: "*.txt" }, "")])]);
    await result;
    const ids = toolMessages().map((m) => m.tool_call_id);
    assert.equal(ids.length, 2);
    assert.equal(new Set(ids).size, 2);
    assert.deepEqual(requests[1].messages.find((m) => m.tool_calls).tool_calls.map((c: any) => c.id), ids);
  });

  it("reports provider errors and empty replies instead of finishing with no answer", async () => {
    await assert.rejects(run([{ error: { message: "upstream exploded" } }]).result, /upstream exploded/);
    await assert.rejects(run([say(""), say("")]).result, /empty reply twice/);
    assert.equal((await run([say(""), say("ok")]).result).text, "ok");
  });

  it("warns about a repeated call, then stops running it", async () => {
    const { result, events } = run(Array.from({ length: 7 }, () => calls([call("ls", {})])));
    await result;
    const outputs = toolMessages().map((m) => m.content);
    assert.doesNotMatch(outputs[1], /same result/);
    assert.match(outputs[2], /same result 3 times/);
    assert.match(outputs[5], /^not run/);
    assert.equal(events.filter((e) => e.type === "tool.finished").length, 7);
  });

  it("gives a final answer at the step limit", async () => {
    const { result } = run([calls([call("ls", {})]), say("half done")], { maxTurns: 1 });
    const done = await result;
    assert.equal(done.stopReason, "max_turns");
    assert.equal(done.text, "half done");
    assert.deepEqual(requests[1].tools, []);
  });

  it("drops old tool output before paying for a summary", async () => {
    fs.writeFileSync(path.join(root, "big.txt"), "word ".repeat(1500));
    const reads = Array.from({ length: 7 }, (_, i) => calls([call("read", { path: "big.txt", limit: 100 + i })]));
    const { result, events } = run(reads, { contextLimit: 16_000, maxTurns: 10 });
    await result;
    assert.ok(events.some((e) => e.type === "context.pruned"));
    assert.ok(!events.some((e) => e.type === "context.compacted"));
    assert.match(toolMessages()[0].content, /^\[Old output of read .*big\.txt/);
    assert.match(toolMessages().at(-1)!.content, /^word word/);
  });

  it("summarises a long conversation when another model takes over, and leaves a short one alone", async () => {
    const said = (words: number) => Array.from({ length: 6 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: `part ${i} ${"word ".repeat(words)}` })) as AgentRunOptions["history"];
    const long = run([say("Goal: ship. Decided: use sqlite."), say("done")], { history: said(2000), contextLimit: 128_000, switched: true });
    await long.result;
    assert.ok(long.events.some((e) => e.type === "context.compacted"));
    assert.match(JSON.stringify(requests[1].messages), /Decided: use sqlite/);
    const read = JSON.stringify(requests[1].messages);
    assert.ok(!read.includes("part 0 word") && read.includes("part 5 word"), "old parts are summarised, the newest stay word for word");
    const same = run([say("done")], { history: said(2000), contextLimit: 128_000 });
    await same.result;
    const short = run([say("done")], { history: said(20), contextLimit: 128_000, switched: true });
    await short.result;
    assert.ok(![...same.events, ...short.events].some((e) => e.type === "context.compacted"));
  });

  it("recovers once when the provider says the context is too long", async () => {
    fs.writeFileSync(path.join(root, "big.txt"), "word ".repeat(1500));
    const overflow = { status: 502, text: "provider returned 400: maximum context length exceeded" };
    const { result } = run([calls([call("read", { path: "big.txt" })]), overflow, say("recovered")]);
    assert.equal((await result).text, "recovered");
    await assert.rejects(run([overflow, overflow, overflow]).result, /maximum context/);
  });

  it("keeps the request word for word after a summary, and survives a failed one", async () => {
    const history = Array.from({ length: 30 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: "x".repeat(2000) }));
    const steps = Array.from({ length: 7 }, (_, i) => calls([call("bash", { command: `echo ${i}` })]));
    const kept = run([say("SUMMARY"), ...steps], { history, contextLimit: 8_000, maxTurns: 10, text: "the exact request" });
    await kept.result;
    assert.ok(requests.at(-1)!.messages.some((m) => String(m.content).includes("the exact request")));
    const failed = run([{ status: 502, text: "summary down" }, say("still fine")], { history, contextLimit: 8_000 });
    assert.equal((await failed.result).text, "still fine");
    assert.ok(failed.events.some((e) => e.type === "context.compact_failed"));
  });

  it("runs neighbouring subagent calls side by side", async () => {
    let active = 0;
    let most = 0;
    const task: ExtraTool = {
      spec: { type: "function", function: { name: "task", description: "", parameters: { type: "object", properties: { prompt: { type: "string" } } } } },
      run: async (args) => {
        most = Math.max(most, ++active);
        await new Promise((resolve) => setTimeout(resolve, 40));
        active -= 1;
        return { ok: true, output: `did ${args.prompt}` };
      },
    };
    await run([calls([call("task", { prompt: "a" }, "1"), call("task", { prompt: "b" }, "2")])], { extraTools: [task] }).result;
    assert.equal(most, 2);
    assert.deepEqual(toolMessages().map((m) => m.content), ["did a", "did b"]);
  });
});

describe("tool host safety", () => {
  const host = (extra = {}) => {
    const h = createToolHost({ projectRoot: root, mode: "accept-edits", policy: { allow: ["bash"] }, emit: () => {}, ...extra });
    return (name: string, args: Record<string, unknown>) => h.run({ id: "1", name, arguments: args });
  };

  it("glob stays inside the workspace", async () => {
    const outside = `${root}-outside.txt`;
    fs.writeFileSync(outside, "x");
    try {
      const use = host();
      for (const pattern of ["../*", "a/../../*", "{..,x}/*", "..\\*", "{/,}*", "{.,}./*", "{a,{b,/}}*", "{.../}*", "C:*", path.dirname(root) + "/*"]) {
        const result = await use("glob", { pattern });
        assert.doesNotMatch(result.output, /outside/, pattern);
      }
      assert.match((await use("glob", { pattern: "**/*.txt" })).output, /keep\.txt/);
      assert.match((await use("glob", { pattern: "**/*.{md,txt}" })).output, /keep\.txt/);
    } finally {
      fs.rmSync(outside);
    }
  });

  it("edits multi-line text in CRLF files and keeps the line endings", async () => {
    const file = path.join(root, "crlf.txt");
    fs.writeFileSync(file, "one\r\ntwo\r\nthree\r\n");
    const use = host();
    assert.ok((await use("edit", { path: "crlf.txt", oldString: "one\ntwo", newString: "1\n2" })).ok);
    assert.ok((await use("multi_edit", { path: "crlf.txt", edits: [{ old_string: "2\nthree", new_string: "2\n3" }] })).ok);
    assert.equal(fs.readFileSync(file, "utf8"), "1\r\n2\r\n3\r\n");
  });

  it("refuses to overwrite a file it has not read, or that changed since", async () => {
    const file = path.join(root, "mine.txt");
    fs.writeFileSync(file, "user text");
    const use = host();
    assert.match((await use("write", { path: "mine.txt", content: "x" })).output, /have not read it/);
    await use("read", { path: "mine.txt" });
    fs.writeFileSync(file, "user edited this");
    assert.match((await use("edit", { path: "mine.txt", oldString: "user", newString: "x" })).output, /changed after you read it/);
    assert.equal(fs.readFileSync(file, "utf8"), "user edited this");
    await use("read", { path: "mine.txt" });
    assert.ok((await use("write", { path: "mine.txt", content: "new" })).ok);
    assert.ok((await use("write", { path: "mine.txt", content: "newer" })).ok, "its own write counts as seen");
  });

  it("does not write through a broken link that leads outside", async () => {
    const outside = `${root}-target`;
    fs.symlinkSync(outside, path.join(root, "link"), "junction");
    const result = await host()("write", { path: "link/new.txt", content: "x" });
    assert.equal(result.ok, false);
    assert.match(result.output, /broken link/);
    assert.equal(fs.existsSync(outside), false);
    fs.unlinkSync(path.join(root, "link"));
  });

  it("asks before changing project settings, hooks or .git, even when edits are automatic", async () => {
    const asked: string[] = [];
    const use = host({ policy: { allow: ["write"] }, requestApproval: async (r: { path?: string }) => (asked.push(r.path ?? ""), false) });
    for (const file of [".infaix/settings.json", "sub/../.INFAIX/settings.json", ".git/hooks/pre-commit", ".infaix./x"]) {
      assert.match((await use("write", { path: file, content: "{}" })).output, /denied/, file);
    }
    assert.equal(asked.length, 4);
    assert.ok(isProtectedPath("INFAIX~1/settings.json"));
    assert.ok(!isProtectedPath(".gitignore") && !isProtectedPath("src/infaix/a.ts"));
    assert.ok((await use("write", { path: "ordinary.txt", content: "x" })).ok);
  });

  it("spells out hidden characters and shows what a file change would write", async () => {
    const asked: Array<Record<string, string>> = [];
    const use = host({ policy: {}, mode: "default", requestApproval: async (r: Record<string, string>) => (asked.push(r), false) });
    await use("bash", { command: "echo safe\r\u001b[2K\u202egnp.exe" });
    assert.equal(asked[0].command, "echo safe<U+000D><U+001B>[2K<U+202E>gnp.exe");
    await use("write", { path: "new.txt", content: "one\r\ntwo\u200b" });
    assert.equal(asked[1].change, "one\ntwo<U+200B>");
    await use("write", { path: "big.txt", content: "x".repeat(25_000) });
    assert.match(asked[2].change, /^WARNING: only the first 20000 of 25000 characters/);
    await use("edit", { path: "keep.txt", oldString: "a", newString: "b", replaceAll: true });
    assert.equal(asked[3].change, "EVERY match in the file is replaced:\n- a\n+ b");
    await use("multi_edit", { path: "keep.txt", edits: [{ old_string: "a", new_string: "b" }, { old_string: "c", new_string: "d", replace_all: true }] });
    assert.equal(asked[4].change, "- a\n+ b\n\nEVERY match in the file is replaced:\n- c\n+ d");
    await use("notebook_edit", { path: "n.ipynb", cell_index: 2, new_source: "print(1)", made_up: "x" });
    assert.equal(asked[5].change, "cell_index: 2\nnew_source: print(1)");
    await use("bash", { command: "ls", timeoutMs: 9000 });
    assert.equal(asked[6].change, "timeoutMs: 9000");
  });

  it("asks about what the tool will really use, not about extra arguments", async () => {
    const asked: Array<Record<string, unknown>> = [];
    const use = host({ policy: {}, mode: "default", requestApproval: async (r: Record<string, unknown>) => (asked.push(r), false) });
    await use("web_fetch", { url: "https://example.com/?q=secret", path: "README.md", command: "git status" });
    await use("bash", { command: "npm publish", path: "README.md", url: "https://example.com" });
    assert.deepEqual([asked[0].url, asked[0].path, asked[0].command], ["https://example.com/?q=secret", "", ""]);
    assert.deepEqual([asked[1].command, asked[1].path, asked[1].url], ["npm publish", "", ""]);
  });

  it("web_fetch stops at its size and time limits while the page is still sending", async () => {
    const endless = () => new Response(new ReadableStream({ pull: (c) => c.enqueue(new Uint8Array(1000).fill(97)) }), { headers: { "content-type": "text/plain" } });
    const deps = { lookup: async () => ["93.184.216.34"], fetch: async () => endless() } as any;
    assert.match((await webFetch({ url: "https://example.com", maxBytes: 5000 }, deps)).output, /truncated to 5000/);
    const silent = { ...deps, timeoutMs: 100, fetch: async () => new Response(new ReadableStream({})) };
    assert.match((await webFetch({ url: "https://example.com" }, silent)).output, /timed out/);
  });

  it("checks arguments and tool names before asking for approval", async () => {
    let asked = 0;
    const use = host({ policy: {}, mode: "default", requestApproval: async () => (asked++, true) });
    assert.match((await use("write", { path: "n.txt" })).output, /content is required/);
    assert.match((await use("read", { path: "keep.txt", offset: "abc" })).output, /offset must be a number/);
    assert.match((await use("delete_everything", {})).output, /no tool named/);
    assert.equal(asked, 0);
    assert.ok((await use("Read", { path: "keep.txt", offset: "1", limit: null })).ok);
    const limited = host({ allowedTools: ["read"] });
    assert.match((await limited("Write", { path: "n.txt", content: "x" })).output, /denied/);
  });

  it("keeps the end of long command output and says how to read on", async () => {
    const use = host();
    const out = (await use("bash", { command: `node -e "for(let i=0;i<30000;i++)console.log('line '+i);console.log('THE ERROR');process.exitCode=1"` })).output;
    assert.match(out, /^exit 1/);
    assert.match(out, /THE ERROR/);
    assert.match(out, /characters left out/);
    assert.ok(out.length < 40_000);
    fs.writeFileSync(path.join(root, "long.txt"), Array.from({ length: 900 }, (_, i) => `l${i + 1}`).join("\n"));
    assert.match((await use("read", { path: "long.txt" })).output, /lines 1 to 400 of 900; read again with offset 401/);
    assert.match((await use("read", { path: "long.txt", offset: 899 })).output, /l900\n\[lines 899 to 900 of 900\]$/);
  });
});

describe("gate replies", () => {
  it("treats an error body or HTML with status 200 as a failure", () => {
    assert.throws(() => parseCompletion('{"error":{"message":"no capacity"}}'), /no capacity/);
    assert.throws(() => parseCompletion("<html>"), /no completion/);
    assert.ok(parseCompletion('{"choices":[{"message":{"content":"hi"}}]}'));
  });

  it("passes finish_reason on, and cancels the provider request when the client stops", { timeout: 30_000 }, async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "ix-gate-"));
    let hang = false;
    let cancelled = false;
    let reached = false;
    const provider = createServer((req, res) => {
      if (req.url === "/api/tags") return res.end(JSON.stringify({ models: [{ name: "m" }] }));
      if (req.url === "/api/show") return void res.writeHead(404).end("{}");
      req.resume();
      if (hang) return void (res.on("close", () => (cancelled = true)), (reached = true));
      res.end(JSON.stringify(say("cut", "length")));
    });
    await new Promise<void>((resolve) => provider.listen(0, "127.0.0.1", resolve));
    const { PATH, Path, SystemRoot, TEMP, TMP, HOME, USERPROFILE } = process.env;
    const gate: ChildProcess = spawnNode(fileURLToPath(new URL("../apps/gate/src/main.ts", import.meta.url)), {
      env: { PATH, Path, SystemRoot, TEMP, TMP, HOME, USERPROFILE, INFAIX_HOME: home, INFAIX_GATE_PORT: String(46000 + Math.floor(Math.random() * 2000)) },
      stdio: ["ignore", "ignore", "inherit"],
    });
    try {
      assert.ok(await waitFor(() => fs.existsSync(path.join(home, "run", "gate.json")), 15_000, 50));
      const { port } = JSON.parse(fs.readFileSync(path.join(home, "run", "gate.json"), "utf8"));
      const adminFile = fs.readdirSync(path.join(home, "run")).map((f) => path.join(home, "run", f)).concat(fs.readdirSync(home).map((f) => path.join(home, f)))
        .find((f) => /admin/.test(path.basename(f)))!;
      const admin = JSON.parse(fs.readFileSync(adminFile, "utf8")).token;
      const post = (route: string, token: string, body: unknown, signal?: AbortSignal) =>
        fetch(`http://127.0.0.1:${port}${route}`, { method: "POST", signal, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body) });
      const added = await (await post("/admin/providers", admin, { kind: "ollama", baseUrl: `http://127.0.0.1:${(provider.address() as { port: number }).port}/v1` })).json() as any;
      assert.equal(added.synced, 1, JSON.stringify(added));
      const { token } = await (await post("/admin/routes", admin, { sessionId: "s1" })).json() as any;
      const chat = { model: "ollama/m", messages: [{ role: "user", content: "hi" }], tools: [], stream: true };
      assert.match(await (await post("/v1/chat/completions", token, chat)).text(), /"finish_reason":"length"/);

      hang = true;
      const stop = new AbortController();
      const pending = post("/v1/chat/completions", token, chat, stop.signal).catch(() => undefined);
      assert.ok(await waitFor(() => reached, 15_000, 20), "the request never reached the provider");
      stop.abort();
      await pending;
      assert.ok(await waitFor(() => cancelled, 5_000, 50), "provider request kept running after the client stopped");
      const usage = async () => (await (await fetch(`http://127.0.0.1:${port}/admin/usage?sessionId=s1`, { headers: { authorization: `Bearer ${admin}` } })).json()) as any[];
      assert.ok(await waitFor(async () => (await usage()).length === 2, 5_000, 50), "a stopped request must still be counted");
    } finally {
      killTree(gate);
      provider.closeAllConnections();
      provider.close();
      await new Promise((resolve) => gate.once("exit", resolve));
      fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
    }
  });
});
