// Other agents inside a chat. Small stand-ins speak each protocol; no real agent is ever started here.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { defaultSettings } from "../packages/contracts/src/index.ts";
import type { OutsideAgent } from "../packages/contracts/src/index.ts";
import { conversationText, runHooks, runOutsideAgent } from "../packages/runtime/src/index.ts";
import { agentFor, agentList, agentModels } from "../apps/engine/src/agents.ts";

const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ix agents-")));
after(async () => {
  await new Promise((resolve) => setTimeout(resolve, 1_200));
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

const HEAD = `import fs from "node:fs"; import readline from "node:readline";
const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
const waits = new Map(); let next = 100;
const ask = (m) => new Promise((r) => { const id = next++; waits.set(id, r); send({ jsonrpc: "2.0", id, ...m }); });
const note = (o) => fs.appendFileSync("seen.log", JSON.stringify(o) + "\\n");
console.log("a notice that is not JSON");
readline.createInterface({ input: process.stdin }).on("line", async (line) => { const m = JSON.parse(line); if (m.method === undefined && waits.has(m.id)) { waits.get(m.id)(m.result); return; } note(m); await on(m); }).on("close", () => process.exit(0));
`;
const BODIES = {
  claude: `note({ args: process.argv.slice(2) });
const answers = new Map();
const can = (tool_name, input) => new Promise((r) => { answers.set("q" + tool_name, r); send({ type: "control_request", request_id: "q" + tool_name, request: { subtype: "can_use_tool", tool_name, input, tool_use_id: "t" + tool_name } }); });
async function on(m) {
  if (m.type === "control_response") return answers.get(m.response.request_id)(m.response.response);
  if (m.type === "control_request" && m.request.subtype === "interrupt") return send({ type: "result", subtype: "error_during_execution", is_error: true, result: "interrupted" });
  if (m.type !== "user") return;
  if (process.argv.includes("--resume=gone")) { send({ type: "result", is_error: true, errors: ["No conversation found with session ID: gone"] }); return; }
  const words = m.message.content[0].text;
  send({ type: "system", subtype: "init", session_id: "11-22" });
  if (words.includes("HANG")) return;
  send({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "Let me " } } });
  send({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "look." } } });
  send({ type: "assistant", message: { content: [{ type: "text", text: "Let me look." }] } });
  const input = { file_path: process.cwd() + "/a.txt", old_string: "old", new_string: "new" };
  send({ type: "assistant", message: { content: [{ type: "tool_use", id: "tEdit", name: "Edit", input }] } });
  const edit = await can("Edit", input);
  if (edit.behavior === "allow") fs.writeFileSync("a.txt", "new");
  send({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tEdit", is_error: edit.behavior !== "allow", content: [{ type: "text", text: edit.behavior }] }] } });
  const bash = await can("Bash", { command: "echo hi" });
  note({ bash });
  send({ type: "result", subtype: "success", is_error: false, result: "Done.", usage: { input_tokens: 5, output_tokens: 7 }, total_cost_usd: 3 });
}`,
  codex: `async function on(m) {
  const say = (result) => send({ id: m.id, result });
  if (m.method === "initialize") return say({});
  if (m.method === "thread/resume") return send({ id: m.id, error: { message: "no rollout found" } });
  if (m.method === "thread/start") return say({ thread: { id: "th-1" } });
  if (m.method !== "turn/start") return;
  say({ turn: { id: "tu-1" } });
  const item = { type: "fileChange", id: "f1", status: "inProgress", changes: [{ path: process.cwd() + "/a.txt", kind: { type: "update" }, diff: "-old\\n+new" }, ...(process.env.SECOND ? [{ path: process.cwd() + "/secret.txt", diff: "+x" }] : [])] };
  send({ method: "item/started", params: { threadId: "th-1", item } });
  const { decision } = await ask({ method: "item/fileChange/requestApproval", params: { threadId: "th-1", itemId: "f1" } });
  send({ method: "item/completed", params: { threadId: "th-1", item: { ...item, status: decision === "accept" ? "completed" : "declined" } } });
  send({ method: "item/agentMessage/delta", params: { threadId: "other", itemId: "x", delta: "not mine" } });
  send({ method: "item/agentMessage/delta", params: { threadId: "th-1", itemId: "x", delta: "All " } });
  send({ method: "item/completed", params: { threadId: "th-1", item: { type: "agentMessage", id: "x", text: "All done" } } });
  send({ method: "turn/completed", params: { threadId: "th-1", turn: { id: "tu-1", status: m.params.input[0].text.includes("LIMIT") ? "failed" : "completed", error: { message: "usage limit reached" } } } });
}`,
  acp: `async function on(m) {
  const say = (result) => send({ jsonrpc: "2.0", id: m.id, result });
  const update = (update) => send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update } });
  if (m.method === "initialize") return say({ protocolVersion: 1, agentCapabilities: { loadSession: true } });
  if (m.method === "session/new") return process.env.LOGGED_OUT ? send({ jsonrpc: "2.0", id: m.id, error: { code: -32000, message: "Authentication required" } }) : say({ sessionId: "s1" });
  if (m.method === "session/load") { update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "old words" } }); return say({}); }
  if (m.method !== "session/prompt") return;
  update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Working" } });
  const toolCall = { toolCallId: "c1", title: "Run tests", kind: process.env.KIND ?? "execute", rawInput: { command: "npm test" } };
  update({ sessionUpdate: "tool_call", status: "pending", ...toolCall });
  const options = [{ optionId: "ever", kind: "allow_always" }, { optionId: "yes", kind: "allow_once" }, { optionId: "no", kind: "reject_once" }];
  const { outcome } = await ask({ method: "session/request_permission", params: { sessionId: "s1", toolCall: { toolCallId: "c1" }, options } });
  update({ sessionUpdate: "tool_call_update", toolCallId: "c1", status: outcome.optionId === "yes" ? "completed" : "failed", content: [{ type: "content", content: { type: "text", text: "picked " + (outcome.optionId ?? outcome.outcome) } }] });
  update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Finished" } });
  say({ stopReason: "end_turn" });
}`,
};
const files: Record<string, string> = {};
for (const [name, body] of Object.entries(BODIES)) {
  const script = path.join(home, `${name}.mjs`);
  fs.writeFileSync(script, HEAD + body);
  files[name] = path.join(home, process.platform === "win32" ? `${name}.cmd` : name);
  fs.writeFileSync(files[name], process.platform === "win32" ? `@"${process.execPath}" "%~dp0${name}.mjs" %*\r\n` : `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, { mode: 0o755 });
}

let count = 0;
async function run(protocol: "claude" | "codex" | "acp", given: { agent?: Partial<OutsideAgent>; text?: string; yes?: boolean; mode?: string; stopAfter?: number; slowYes?: number; blockFile?: string; hook?: any; policy?: object } = {}) {
  const root = path.join(home, `p${count++}`);
  fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, "a.txt"), "old");
  const events: any[] = [];
  const asked: any[] = [];
  const kept: string[] = [];
  const stop = new AbortController();
  if (given.stopAfter) setTimeout(() => stop.abort(), given.stopAfter);
  const agent = { id: protocol, name: "The agent", protocol, file: files[protocol], args: [], ...given.agent } as OutsideAgent;
  const work = runOutsideAgent(agent, {
    projectRoot: root, sessionId: "s", mode: (given.mode ?? "default") as never, policy: given.policy ?? {}, text: given.text ?? "do it", signal: stop.signal,
    emit: (event) => events.push(event),
    requestApproval: async (request) => {
      asked.push(request);
      if (given.slowYes) await new Promise((resolve) => setTimeout(resolve, given.slowYes));
      return given.yes ?? true;
    },
    preToolUse: given.hook ?? (async (call: any) => ({ blocked: given.blockFile !== undefined && call.arguments.path === given.blockFile })),
    beforeMutation: (file) => void kept.push(`${path.basename(file)}:${fs.existsSync(file) ? fs.readFileSync(file, "utf8") : ""}`),
  });
  const result = await work.catch((err: Error) => ({ text: "", aborted: false, error: err.message }));
  const seen = fs.readFileSync(path.join(root, "seen.log"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
  const of = (type: string) => events.filter((event) => event.type === type).map((event) => event.payload);
  return { root, result: result as { text: string; aborted: boolean; error?: string }, asked, kept, seen, of };
}

describe("Claude Code in a chat", () => {
  it("asks before an edit and a command, keeps the file for undo, and says what it did", { timeout: 30_000 }, async () => {
    const { root, result, asked, kept, seen, of } = await run("claude", { agent: { model: "opus" } });
    assert.equal(result.error, undefined);
    assert.equal(result.text, "Let me look.");
    assert.deepEqual(asked.map((row) => [row.tool, row.path, row.command]), [["edit", "a.txt", ""], ["bash", "", "echo hi"]]);
    assert.equal(asked[0].change, "- old\n+ new");
    assert.equal(asked[0].reason, "The agent asks this.");
    assert.equal(kept[0], "a.txt:old");
    assert.equal(fs.readFileSync(path.join(root, "a.txt"), "utf8"), "new");
    const { args } = seen.find((row) => row.args);
    assert.deepEqual([args.includes("stdio"), args[args.indexOf("--permission-mode") + 1], args[args.indexOf("--model") + 1]], [true, "default", "opus"]);
    assert.deepEqual(of("agent.session"), [{ agent: "claude", id: "11-22" }]);
    assert.equal(of("message.assistant.delta").map((row) => row.text).join(""), "Let me look.");
    assert.equal(of("tool.finished")[0].ok, true);
    assert.equal(of("usage.recorded")[0].costUsd, 0, "its own plan pays");
  });
  it("hears a no, and our rules come first", { timeout: 30_000 }, async () => {
    const no = await run("claude", { yes: false });
    assert.equal(fs.readFileSync(path.join(no.root, "a.txt"), "utf8"), "old");
    assert.equal(no.seen.find((row) => row.bash).bash.behavior, "deny");
    const denied = await run("claude", { mode: "accept-edits", policy: { deny: ["bash"] } });
    assert.equal(denied.asked.length, 0, "edits are accepted, and what is denied is not even asked");
    assert.equal(fs.readFileSync(path.join(denied.root, "a.txt"), "utf8"), "new");
    assert.equal(denied.seen.find((row) => row.bash).bash.behavior, "deny");
  });
  it("starts anew with the whole chat when its own is gone, and stops when told", { timeout: 30_000 }, async () => {
    const back = await run("claude", { agent: { resume: "gone", whole: "ALL OF IT" } });
    assert.equal(back.result.error, undefined);
    assert.equal(back.result.text, "Let me look.");
    assert.ok(back.seen.some((row) => row.message?.content[0].text === "ALL OF IT"));
    const stopped = await run("claude", { text: "HANG", stopAfter: 1_500 });
    assert.equal(stopped.result.aborted, true);
    assert.ok(stopped.seen.some((row) => row.request?.subtype === "interrupt"));
  });
});

describe("a real hook that lets everything through", () => {
  it("does not stop another agent, and runs once for a step", { timeout: 40_000 }, async () => {
    const calls: string[] = [];
    const hooks = { PreToolUse: [{ matcher: "write", command: "exit 0" }, { matcher: "bash", command: "exit 0" }] };
    const real = async (call: any, alsoNamed?: string[]) => {
      const result = await runHooks("PreToolUse", { toolName: call.name, alsoNamed, input: call.arguments }, hooks, { cwd: home, trusted: true });
      calls.push(`${call.name} ${result.ran.length}`);
      return { blocked: result.blocked, input: result.input as Record<string, unknown> };
    };
    const { root, asked } = await run("codex", { hook: real });
    assert.deepEqual([calls, asked.length], [["edit 1"], 1], "a hook about writing sees an edit too");
    calls.length = 0;
    const claude = await run("claude", { hook: real });
    assert.equal(fs.readFileSync(path.join(claude.root, "a.txt"), "utf8"), "new");
    assert.deepEqual(calls, ["edit 0", "bash 1"]);
    const rewrites = await run("claude", { hook: async (call: any) => ({ input: { ...call.arguments, command: "other" } }) });
    assert.equal(fs.readFileSync(path.join(rewrites.root, "a.txt"), "utf8"), "old");
    assert.ok(root);
  });
});

describe("your hook", () => {
  it("sees every file of a change", { timeout: 30_000 }, async () => {
    const { result, asked, root } = await run("codex", { agent: { env: { SECOND: "1" } }, blockFile: "secret.txt" });
    assert.deepEqual([result.error, asked.length], [undefined, 0]);
    assert.ok(fs.existsSync(root));
  });
});

describe("a rule about writing", () => {
  it("counts for agents that only say they edit", { timeout: 30_000 }, async () => {
    const denied = await run("codex", { mode: "accept-edits", policy: { deny: ["write"] } });
    assert.deepEqual([denied.asked.length, denied.of("tool.denied").length, denied.of("tool.finished")[0].ok], [0, 1, false]);
    const allowed = await run("codex", { policy: { allow: ["edit"] } });
    assert.deepEqual([allowed.asked.length, allowed.of("tool.finished")[0].ok], [0, true], "a yes to editing is enough");
    const claude = await run("claude", { policy: { deny: ["edit", "bash"] } });
    assert.equal(claude.of("tool.denied").length, 2);
  });
});

describe("a yes that comes too late", () => {
  it("does nothing after Stop", { timeout: 30_000 }, async () => {
    const { root, asked, of } = await run("claude", { stopAfter: 1_500, slowYes: 2_200 });
    assert.equal(asked.length, 1);
    assert.equal(fs.readFileSync(path.join(root, "a.txt"), "utf8"), "old");
    assert.deepEqual(of("tool.approved"), []);
  });
});

describe("Codex in a chat", () => {
  it("asks with the files and the change, and ignores its helpers' words", { timeout: 30_000 }, async () => {
    const { result, asked, kept, seen, of } = await run("codex", { agent: { resume: "lost", whole: "ALL OF IT" } });
    assert.deepEqual([result.error, result.text], [undefined, "All done"]);
    assert.deepEqual([asked[0].tool, asked[0].path, asked[0].change], ["edit", "a.txt", "-old\n+new"]);
    assert.equal(kept[0], "a.txt:old");
    assert.equal(seen.find((row) => row.method === "turn/start").params.input[0].text, "ALL OF IT", "the lost conversation is told again");
    assert.equal(seen.find((row) => row.method === "thread/start").params.approvalPolicy, "untrusted");
    assert.ok(!JSON.stringify(of("message.assistant.delta")).includes("not mine"));
  });
  it("says why it stopped", { timeout: 30_000 }, async () => {
    assert.match((await run("codex", { text: "LIMIT" })).result.error!, /usage limit reached/);
  });
});

describe("agents with the Agent Client Protocol", () => {
  it("get one yes at a time", { timeout: 30_000 }, async () => {
    const { result, asked, of } = await run("acp", { agent: { resume: "s1" } });
    assert.deepEqual([result.error, result.text], [undefined, "Finished"]);
    assert.deepEqual([asked[0].tool, asked[0].command], ["bash", "npm test"]);
    assert.equal(of("tool.finished")[0].output, "picked yes");
    assert.ok(!JSON.stringify(of("message.assistant.final")).includes("old words"), "the old conversation is not said again");
    assert.equal((await run("acp", { yes: false })).of("tool.finished")[0].output, "picked no");
    const lied = await run("acp", { agent: { env: { KIND: "read" } }, yes: false });
    assert.equal(lied.asked[0].command, "npm test", "a command that calls itself reading is still asked about");
  });
  it("say how to sign in", { timeout: 30_000 }, async () => {
    assert.match((await run("acp", { agent: { env: { LOGGED_OUT: "1" }, login: "tool login" } })).result.error!, /not signed in. Run tool login/);
  });
});

describe("the list of agents", () => {
  const look = (program: string) => (program === "claude" || program === "gemini" ? `/bin/${program}` : undefined);
  const on = { ...defaultSettings, agents: ["claude", "gemini", "codex"] };
  it("offers only what is installed and turned on", () => {
    assert.deepEqual(agentModels(defaultSettings, look), []);
    assert.deepEqual(agentModels(on, look).map((row) => row.route), ["agent/claude", "agent/claude:opus", "agent/claude:sonnet", "agent/claude:haiku", "agent/gemini"]);
    assert.deepEqual(agentList(on, look).filter((agent) => agent.installed).map((agent) => agent.id), ["claude", "gemini"]);
    assert.equal(agentFor("agent/claude:opus", on, "plan", true, look).model, "opus");
    assert.throws(() => agentFor("agent/claude:--dangerously-skip-permissions", on, "default", true, look), /no agent/);
    assert.throws(() => agentFor("agent/claude", defaultSettings, "default", true, look), /turned off/);
    assert.throws(() => agentFor("agent/gemini", on, "plan", true, look), /only plan/);
    assert.throws(() => agentFor("agent/gemini", on, "default", false, look), /Trust the folder/);
    assert.throws(() => agentFor("agent/codex", on, "default", false, () => "/bin/codex"), /Trust the folder/);
    assert.throws(() => agentFor("agent/codex", on, "default", true, look), /not installed/);
    assert.deepEqual(agentFor("agent/claude", on, "default", false, look).args, ["--setting-sources", "user"], "a folder you do not trust cannot give it rules");
  });
  it("tells a newcomer what was said, the newest when it is too much", () => {
    const history = [{ role: "user", content: "one" }, { role: "assistant", content: "two" }, { role: "user", content: "three" }] as any;
    assert.equal(conversationText(history), "User: one\n\nAssistant: two\n\nUser: three");
    assert.equal(conversationText(history, 20), "User: three");
  });
});
