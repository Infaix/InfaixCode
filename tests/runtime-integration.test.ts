import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { createServer } from "node:http";
import { createToolHost, runAgent, compactHistory, COMPACTION_PROMPT } from "../packages/runtime/src/index.ts";
import type { ToolCallRequest, ToolHookOutcome, ToolContext, ExtraTool } from "../packages/runtime/src/index.ts";
import type { AgentRunOptions, ToolSpec } from "../packages/runtime/src/index.ts";
import { isWindows } from "../packages/platform/src/process.ts";

describe("createToolHost", () => {
  test("specs include ls, multi_edit, notebook_edit, todo_write, web_fetch by default", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
    try {
      const toolNames = new Set<string>();
      let emitCalled = false;
      const host = createToolHost({
        projectRoot: tmp,
        mode: "bypass",
        policy: {},
        emit: () => {
          emitCalled = true;
        },
      });
      host.specs.forEach((spec) => {
        toolNames.add(spec.function.name);
      });
      assert.ok(toolNames.has("ls"));
      assert.ok(toolNames.has("multi_edit"));
      assert.ok(toolNames.has("notebook_edit"));
      assert.ok(toolNames.has("todo_write"));
      assert.ok(toolNames.has("web_fetch"));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("allowedTools filters specs and denies unlisted tools", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
    try {
      let deniedEvent: { name?: string; reason?: string } | undefined;
      const host = createToolHost({
        projectRoot: tmp,
        mode: "bypass",
        policy: {},
        allowedTools: ["read"],
        emit: (event) => {
          if (event.type === "tool.denied") {
            deniedEvent = event.payload as { name?: string; reason?: string };
          }
        },
      });
      assert.equal(host.specs.length, 1);
      assert.equal(host.specs[0].function.name, "read");

      // Try to run write (not in allowedTools)
      const result = await host.run({ id: "1", name: "write", arguments: { path: "test.txt", content: "hello" } });
      assert.ok(!result.ok);
      assert.ok(result.output.includes("not available"));
      assert.equal(deniedEvent?.name, "write");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("beforeMutation called once per file for multiple edits", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
    try {
      const file = path.join(tmp, "test.txt");
      fs.writeFileSync(file, "content");

      const mutations: string[] = [];
      const host = createToolHost({
        projectRoot: tmp,
        mode: "bypass",
        policy: {},
        beforeMutation: (absPath) => {
          mutations.push(absPath);
        },
        emit: () => {},
      });

      // First edit to test.txt
      await host.run({
        id: "1",
        name: "edit",
        arguments: { path: "test.txt", oldString: "content", newString: "new" },
      });

      // Second edit to test.txt (should not trigger beforeMutation again)
      await host.run({
        id: "2",
        name: "edit",
        arguments: { path: "test.txt", oldString: "new", newString: "newer" },
      });

      // Edit to a different file (should trigger beforeMutation)
      const file2 = path.join(tmp, "test2.txt");
      fs.writeFileSync(file2, "content2");
      await host.run({
        id: "3",
        name: "edit",
        arguments: { path: "test2.txt", oldString: "content2", newString: "new2" },
      });

      assert.equal(mutations.length, 2);
      assert.ok(mutations[0].includes("test.txt"));
      assert.ok(mutations[1].includes("test2.txt"));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("beforeMutation is called BEFORE the write, can read old content", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
    try {
      const file = path.join(tmp, "test.txt");
      fs.writeFileSync(file, "original");

      let contentBeforeMutation = "";
      const host = createToolHost({
        projectRoot: tmp,
        mode: "bypass",
        policy: {},
        beforeMutation: (absPath) => {
          contentBeforeMutation = fs.readFileSync(absPath, "utf8");
        },
        emit: () => {},
      });

      await host.run({
        id: "1",
        name: "edit",
        arguments: { path: "test.txt", oldString: "original", newString: "modified" },
      });

      assert.equal(contentBeforeMutation, "original");
      assert.equal(fs.readFileSync(file, "utf8"), "modified");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("preToolUse returning {blocked:true, reason} blocks with reason in output and emits event", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
    try {
      let denialReason = "";
      const host = createToolHost({
        projectRoot: tmp,
        mode: "bypass",
        policy: {},
        preToolUse: async () => ({ blocked: true, reason: "nope" }),
        emit: (event) => {
          if (event.type === "tool.denied") {
            denialReason = (event.payload as { reason?: string }).reason || "";
          }
        },
      });

      fs.writeFileSync(path.join(tmp, "test.txt"), "content");
      const result = await host.run({
        id: "1",
        name: "write",
        arguments: { path: "test.txt", content: "new" },
      });

      assert.ok(!result.ok);
      assert.ok(result.output.includes("nope"));
      assert.equal(fs.readFileSync(path.join(tmp, "test.txt"), "utf8"), "content");
      assert.ok(denialReason.includes("hook"));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("preToolUse returning {input: {...}} rewrites arguments", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
    try {
      const host = createToolHost({
        projectRoot: tmp,
        mode: "bypass",
        policy: {},
        preToolUse: async (call) => {
          if (call.name === "write") {
            return { input: { path: "b.txt", content: (call.arguments.content as string) + " rewritten" } };
          }
          return {};
        },
        emit: () => {},
      });

      await host.run({
        id: "1",
        name: "write",
        arguments: { path: "a.txt", content: "hello" },
      });

      assert.ok(!fs.existsSync(path.join(tmp, "a.txt")));
      assert.ok(fs.existsSync(path.join(tmp, "b.txt")));
      assert.equal(fs.readFileSync(path.join(tmp, "b.txt"), "utf8"), "hello rewritten");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("plan mode denies writes regardless of preToolUse outcome", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
    try {
      const host = createToolHost({
        projectRoot: tmp,
        mode: "plan",
        policy: {},
        preToolUse: async () => ({ input: { path: "allowed", content: "yes" } }),
        emit: () => {},
      });

      const result = await host.run({
        id: "1",
        name: "write",
        arguments: { path: "test.txt", content: "content" },
      });

      assert.ok(!result.ok);
      assert.ok(result.output.includes("denied"));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("postToolUse additionalContext appended to output", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
    try {
      fs.writeFileSync(path.join(tmp, "test.txt"), "hello");

      const host = createToolHost({
        projectRoot: tmp,
        mode: "bypass",
        policy: {},
        postToolUse: async () => ({ additionalContext: ["context line 1", "context line 2"] }),
        emit: () => {},
      });

      const result = await host.run({
        id: "1",
        name: "read",
        arguments: { path: "test.txt" },
      });

      assert.ok(result.ok);
      assert.ok(result.output.includes("[hook context]"));
      assert.ok(result.output.includes("context line 1"));
      assert.ok(result.output.includes("context line 2"));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("todo_write emits todo.updated event with sessionId", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
    try {
      let todoEvent: { type?: string; payload?: unknown; sessionId?: string } | undefined;
      const host = createToolHost({
        projectRoot: tmp,
        mode: "bypass",
        policy: {},
        sessionId: "sess-123",
        emit: (event) => {
          if (event.type === "todo.updated") {
            todoEvent = event as { type?: string; payload?: unknown; sessionId?: string };
          }
        },
      });

      const result = await host.run({
        id: "1",
        name: "todo_write",
        arguments: { todos: [{ content: "do something", status: "pending" }] },
      });

      assert.ok(result.ok);
      assert.ok(todoEvent);
      assert.equal(todoEvent.type, "todo.updated");
      assert.equal(todoEvent.sessionId, "sess-123");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("bash quoting on Windows: single-quoted inner path with spaces works", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
    try {
      const host = createToolHost({
        projectRoot: tmp,
        mode: "bypass",
        policy: {},
        signal: new AbortController().signal,
        emit: () => {},
      });

      // Test simple command with spaces
      const result = await host.run({
        id: "1",
        name: "bash",
        arguments: { command: 'node -e "console.log(\'a b\')"', timeoutMs: 5000 },
      });

      assert.ok(result.ok);
      assert.ok(result.output.includes("a b"));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("extraTools 'task' in specs and run() called", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
    try {
      let taskRan = false;
      const extraTool: ExtraTool = {
        spec: {
          type: "function",
          function: {
            name: "task",
            description: "Extra tool",
            parameters: { type: "object", properties: {}, required: [] },
          },
        },
        run: async () => {
          taskRan = true;
          return { ok: true, output: "task result" };
        },
      };

      const host = createToolHost({
        projectRoot: tmp,
        mode: "bypass",
        policy: {},
        extraTools: [extraTool],
        emit: () => {},
      });

      const hasTask = host.specs.some((s) => s.function.name === "task");
      assert.ok(hasTask);

      const result = await host.run({
        id: "1",
        name: "task",
        arguments: {},
      });

      assert.ok(taskRan);
      assert.ok(result.ok);
      assert.equal(result.output, "task result");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("runAgent with fake gate", () => {
  test("Scenario A: auto-compaction when history exceeds threshold", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
    const signal = new AbortController().signal;

    try {
      let requestCount = 0;
      let compactionRequest: { tools?: unknown[]; system?: string } | undefined;
      let normalRequest: { tools?: unknown[]; system?: string } | undefined;
      const authHeaders: string[] = [];
      let normalMessages: Array<{ content?: string; role?: string }> = [];

      const server = createServer((req, res) => {
        if (req.method === "POST" && req.url === "/v1/chat/completions") {
          let body = "";
          req.on("data", (chunk) => {
            body += chunk;
          });
          req.on("end", () => {
            requestCount++;
            authHeaders.push(String(req.headers.authorization ?? ""));
            const data = JSON.parse(body) as Record<string, unknown>;

            if (requestCount === 1) {
              compactionRequest = {
                tools: data.tools,
                system: ((data.messages as Array<Record<string, unknown>>) || [])[0]?.content as string | undefined,
              };
              res.writeHead(200, { "content-type": "application/json" });
              res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "SUMMARY" } }] }));
            } else {
              normalRequest = {
                tools: data.tools,
                system: ((data.messages as Array<Record<string, unknown>>) || [])[0]?.content as string | undefined,
              };
              const messages = data.messages as Array<{ content?: string; role?: string }> | undefined;
              normalMessages = messages ?? [];
              res.writeHead(200, { "content-type": "application/json" });
              res.end(JSON.stringify({
                choices: [{ message: { role: "assistant", content: "Final answer" } }],
                usage: { prompt_tokens: 100, completion_tokens: 50 },
              }));
            }
          });
        } else {
          res.writeHead(404);
          res.end();
        }
      });

      const events: Array<{ type: string; payload?: unknown }> = [];

      await new Promise((resolve) => {
        server.listen(0, "127.0.0.1", () => {
          resolve(undefined);
        });
      });

      const addr = server.address() as { port: number };
      const gateUrl = `http://127.0.0.1:${addr.port}`;

      try {
        // Build a history of 30 long messages
        const history: Array<{ role: string; content: string }> = [];
        for (let i = 0; i < 30; i++) {
          history.push({
            role: i % 2 === 0 ? "user" : "assistant",
            content: "x".repeat(2000),
          });
        }

        const result = await runAgent({
          projectRoot: tmp,
          sessionId: "test-session",
          agentId: "test-agent",
          gateUrl,
          routeToken: "test-token",
          model: "test-model",
          mode: "bypass",
          policy: {},
          maxTurns: 2,
          systemPrompt: "You are helpful",
          history,
          text: "test query",
          signal,
          emit: (event) => {
            events.push({ type: event.type, payload: event.payload });
          },
          contextLimit: 8000,
          compactThreshold: 0.85,
        });

        // Check assertions
        assert.ok(requestCount >= 2, `expected at least 2 requests, got ${requestCount}`);
        
        // First request should have no tools (compaction request)
        assert.ok(compactionRequest);
        assert.ok(Array.isArray(compactionRequest.tools));
        assert.equal(compactionRequest.tools?.length, 0);

        // System prompt should start with compaction wording
        assert.ok(compactionRequest.system?.includes("Summarize"));

        // Second request should have tools
        assert.ok(normalRequest);
        assert.ok(Array.isArray(normalRequest.tools));

        // Events should include context.compacted
        const compactedEvent = events.find((e) => e.type === "context.compacted");
        assert.ok(compactedEvent, "should emit context.compacted event");

        // Compaction is metered: every request, the summary one included, carries the route token.
        assert.deepEqual(authHeaders, authHeaders.map(() => "Bearer test-token"));
        assert.ok(compactionRequest.system?.startsWith(COMPACTION_PROMPT.slice(0, 40)));
        // The real turn sees the summary instead of 30 x 2000 chars of history.
        assert.ok(normalMessages.some((m) => m.content?.includes("[Conversation summary]")));
        assert.ok(JSON.stringify(normalMessages).length < 30 * 2000 / 2);
        assert.ok(events.some((e) => e.type === "context.usage"));
        assert.equal(result.text, "Final answer");
      } finally {
        server.close();
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("Scenario B: no compaction below threshold", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
    const signal = new AbortController().signal;

    try {
      let requestCount = 0;

      const server = createServer((req, res) => {
        if (req.method === "POST" && req.url === "/v1/chat/completions") {
          let body = "";
          req.on("data", (chunk) => {
            body += chunk;
          });
          req.on("end", () => {
            requestCount++;
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({
              choices: [{ message: { role: "assistant", content: "Final answer" } }],
              usage: { prompt_tokens: 100, completion_tokens: 50 },
            }));
          });
        } else {
          res.writeHead(404);
          res.end();
        }
      });

      const events: Array<{ type: string }> = [];

      await new Promise((resolve) => {
        server.listen(0, "127.0.0.1", () => {
          resolve(undefined);
        });
      });

      const addr = server.address() as { port: number };
      const gateUrl = `http://127.0.0.1:${addr.port}`;

      try {
        // Small history
        const history: Array<{ role: string; content: string }> = [
          { role: "user", content: "hello" },
          { role: "assistant", content: "hi" },
        ];

        const result = await runAgent({
          projectRoot: tmp,
          sessionId: "test-session",
          agentId: "test-agent",
          gateUrl,
          routeToken: "test-token",
          model: "test-model",
          mode: "bypass",
          policy: {},
          maxTurns: 2,
          systemPrompt: "You are helpful",
          history,
          text: "test query",
          signal,
          emit: (event) => {
            events.push({ type: event.type });
          },
          contextLimit: 8000,
          compactThreshold: 0.85,
        });

        // Should only have one request (no compaction)
        assert.equal(requestCount, 1);

        // Should not emit context.compacted
        const compactedEvent = events.find((e) => e.type === "context.compacted");
        assert.ok(!compactedEvent);

        assert.ok(result.text);
      } finally {
        server.close();
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("Scenario C: compactHistory with focus", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ix-"));
    const signal = new AbortController().signal;

    try {
      let capturedPrompt = "";

      const server = createServer((req, res) => {
        if (req.method === "POST" && req.url === "/v1/chat/completions") {
          let body = "";
          req.on("data", (chunk) => {
            body += chunk;
          });
          req.on("end", () => {
            const data = JSON.parse(body) as Record<string, unknown>;
            const messages = (data.messages as Array<{ content?: string; role?: string }>) || [];
            if (messages[0]?.role === "system") {
              capturedPrompt = messages[0].content as string;
            }
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({
              choices: [{ message: { role: "assistant", content: "summary result" } }],
              usage: { prompt_tokens: 50, completion_tokens: 25 },
            }));
          });
        } else {
          res.writeHead(404);
          res.end();
        }
      });

      await new Promise((resolve) => {
        server.listen(0, "127.0.0.1", () => {
          resolve(undefined);
        });
      });

      const addr = server.address() as { port: number };
      const gateUrl = `http://127.0.0.1:${addr.port}`;

      try {
        const opts: AgentRunOptions = {
          projectRoot: tmp,
          sessionId: "test-session",
          agentId: "test-agent",
          gateUrl,
          routeToken: "test-token",
          model: "test-model",
          mode: "bypass",
          policy: {},
          maxTurns: 1,
          systemPrompt: "You are helpful",
          history: [
            { role: "user", content: "task 1" },
            { role: "assistant", content: "done 1" },
            { role: "user", content: "task 2" },
            { role: "assistant", content: "done 2" },
          ],
          text: "summarize",
          signal,
          emit: () => {},
        };

        const result = await compactHistory(opts, "focus on authentication");

        // Prompt should include "focus on authentication"
        assert.ok(capturedPrompt.includes("focus on authentication"));
        assert.ok(result.summary);
      } finally {
        server.close();
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
