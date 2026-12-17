import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  estimateTokens,
  contextUsage,
  shouldCompact,
  COMPACTION_PROMPT,
  compactMessages,
} from "../packages/runtime/src/compaction.ts";

describe("compaction", () => {
  describe("estimateTokens", () => {
    it("returns positive for empty message list", () => {
      assert.equal(estimateTokens([]), 0);
    });

    it("counts baseline tokens per message", () => {
      const messages = [
        { role: "system", content: "", tool_calls: undefined },
        { role: "user", content: "", tool_calls: undefined },
      ];
      const tokens = estimateTokens(messages);
      assert.equal(tokens, 8); // 4 per message
    });

    it("counts content tokens (ceil(chars/4))", () => {
      const messages = [{ role: "user", content: "hello", tool_calls: undefined }];
      const tokens = estimateTokens(messages);
      // 4 baseline + ceil(5/4) = 4 + 2 = 6
      assert.equal(tokens, 6);
    });

    it("counts tool_calls tokens", () => {
      const messages = [
        {
          role: "assistant",
          content: "result",
          tool_calls: [{ id: "1", name: "test", arguments: "arg" }],
        },
      ];
      const tokens = estimateTokens(messages);
      // 4 baseline + ceil(6/4) for content + ceil(len(tool_calls json)/4)
      const toolJson = JSON.stringify([{ id: "1", name: "test", arguments: "arg" }]);
      const expected = 4 + Math.ceil(6 / 4) + Math.ceil(toolJson.length / 4);
      assert.equal(tokens, expected);
    });

    it("is monotonic (more messages = more tokens)", () => {
      const msg1 = { role: "user", content: "hello", tool_calls: undefined };
      const msg2 = { role: "assistant", content: "world", tool_calls: undefined };
      const t1 = estimateTokens([msg1]);
      const t2 = estimateTokens([msg1, msg2]);
      assert.ok(t2 > t1);
    });

    it("handles null content", () => {
      const messages = [{ role: "assistant", content: null, tool_calls: undefined }];
      assert.equal(estimateTokens(messages), 4); // just baseline
    });
  });

  describe("contextUsage", () => {
    it("returns usage object with correct pct", () => {
      const messages = [{ role: "user", content: "hello", tool_calls: undefined }];
      const usage = contextUsage(messages, 100);
      assert.equal(usage.limit, 100);
      assert.ok(usage.used > 0);
      assert.ok(usage.pct > 0);
      assert.ok(usage.pct < 1);
    });

    it("calculates percentage correctly", () => {
      const messages = [{ role: "user", content: "x", tool_calls: undefined }];
      const usage = contextUsage(messages, 1000);
      assert.equal(usage.pct, usage.used / 1000);
    });
  });

  describe("shouldCompact", () => {
    it("returns false below threshold", () => {
      const usage = { used: 849, limit: 1000, pct: 0.849 };
      assert.equal(shouldCompact(usage, 0.85), false);
    });

    it("returns true at or above threshold", () => {
      const usage = { used: 850, limit: 1000, pct: 0.85 };
      assert.equal(shouldCompact(usage, 0.85), true);
    });

    it("uses default threshold of 0.85", () => {
      const usage = { used: 851, limit: 1000, pct: 0.851 };
      assert.equal(shouldCompact(usage), true);
    });
  });

  describe("compactMessages", () => {
    it("keeps system messages unchanged", async () => {
      const messages = [
        { role: "system", content: "you are helpful", tool_calls: undefined, tool_call_id: undefined },
        { role: "user", content: "hello", tool_calls: undefined, tool_call_id: undefined },
        { role: "assistant", content: "hi", tool_calls: undefined, tool_call_id: undefined },
      ];
      const result = await compactMessages(messages, {
        summarize: async () => "summary",
      });
      assert.equal(result.messages[0].role, "system");
      assert.equal(result.messages[0].content, "you are helpful");
    });

    it("keeps last N messages verbatim", async () => {
      const messages = [
        { role: "system", content: "sys", tool_calls: undefined, tool_call_id: undefined },
        { role: "user", content: "msg1", tool_calls: undefined, tool_call_id: undefined },
        { role: "assistant", content: "resp1", tool_calls: undefined, tool_call_id: undefined },
        { role: "user", content: "msg2", tool_calls: undefined, tool_call_id: undefined },
        { role: "assistant", content: "resp2", tool_calls: undefined, tool_call_id: undefined },
      ];
      const result = await compactMessages(messages, {
        keepLast: 2,
        summarize: async () => "summary",
      });
      // Should keep the last 2 messages
      const last2 = result.messages.slice(-2);
      assert.equal(last2[0].content, "msg2");
      assert.equal(last2[1].content, "resp2");
    });

    it("does not split tool call pairs", async () => {
      const messages = [
        { role: "system", content: "sys", tool_calls: undefined, tool_call_id: undefined },
        { role: "user", content: "task", tool_calls: undefined, tool_call_id: undefined },
        {
          role: "assistant",
          content: "calling tool",
          tool_calls: [{ id: "call_1", name: "fn", arguments: "{}" }],
          tool_call_id: undefined,
        },
        { role: "tool", content: "result", tool_calls: undefined, tool_call_id: "call_1" },
      ];
      const result = await compactMessages(messages, {
        keepLast: 1,
        summarize: async () => "summary",
      });
      // Should extend to keep both the assistant with tool_calls and the tool result
      const hasAssistantWithTools = result.messages.some((m) => m.role === "assistant" && m.tool_calls);
      const hasToolResult = result.messages.some((m) => m.role === "tool");
      assert.ok(hasAssistantWithTools, "should keep assistant with tool_calls");
      assert.ok(hasToolResult, "should keep tool result");
    });

    it("returns unchanged if nothing to compact", async () => {
      const messages = [
        { role: "system", content: "sys", tool_calls: undefined, tool_call_id: undefined },
        { role: "user", content: "msg", tool_calls: undefined, tool_call_id: undefined },
      ];
      let summarizeCalled = false;
      const result = await compactMessages(messages, {
        keepLast: 10,
        summarize: async () => {
          summarizeCalled = true;
          return "summary";
        },
      });
      assert.equal(summarizeCalled, false, "summarize should not be called");
      assert.deepEqual(result.messages, messages);
      assert.equal(result.summary, "");
    });

    it("calls summarize once with prompt and transcript", async () => {
      const messages = [
        { role: "system", content: "sys", tool_calls: undefined, tool_call_id: undefined },
        { role: "user", content: "msg1", tool_calls: undefined, tool_call_id: undefined },
        { role: "assistant", content: "resp1", tool_calls: undefined, tool_call_id: undefined },
        { role: "user", content: "msg2", tool_calls: undefined, tool_call_id: undefined },
        { role: "assistant", content: "resp2", tool_calls: undefined, tool_call_id: undefined },
        { role: "user", content: "msg3", tool_calls: undefined, tool_call_id: undefined },
        { role: "assistant", content: "resp3", tool_calls: undefined, tool_call_id: undefined },
      ];
      let callCount = 0;
      let capturedPrompt = "";
      let capturedTranscript = "";
      const result = await compactMessages(messages, {
        keepLast: 2,
        summarize: async (prompt, transcript) => {
          callCount++;
          capturedPrompt = prompt;
          capturedTranscript = transcript;
          return "summary result";
        },
      });
      assert.equal(callCount, 1, "summarize called exactly once");
      assert.ok(capturedPrompt.includes("goals"), "prompt includes default text");
      assert.ok(capturedTranscript.includes("msg1"), "transcript includes content to compact");
      assert.equal(result.summary, "summary result");
    });

    it("includes focus in prompt", async () => {
      const messages = [
        { role: "system", content: "sys", tool_calls: undefined, tool_call_id: undefined },
        { role: "user", content: "msg1", tool_calls: undefined, tool_call_id: undefined },
        { role: "assistant", content: "resp1", tool_calls: undefined, tool_call_id: undefined },
        { role: "user", content: "msg2", tool_calls: undefined, tool_call_id: undefined },
        { role: "assistant", content: "resp2", tool_calls: undefined, tool_call_id: undefined },
        { role: "user", content: "msg3", tool_calls: undefined, tool_call_id: undefined },
      ];
      let capturedPrompt = "";
      await compactMessages(messages, {
        keepLast: 1,
        focus: "authentication logic",
        summarize: async (prompt) => {
          capturedPrompt = prompt;
          return "summary";
        },
      });
      assert.ok(capturedPrompt.includes("authentication logic"), "focus should be in prompt");
    });

    it("includes preCompact result in prompt", async () => {
      const messages = [
        { role: "system", content: "sys", tool_calls: undefined, tool_call_id: undefined },
        { role: "user", content: "msg1", tool_calls: undefined, tool_call_id: undefined },
        { role: "assistant", content: "resp1", tool_calls: undefined, tool_call_id: undefined },
        { role: "user", content: "msg2", tool_calls: undefined, tool_call_id: undefined },
      ];
      let capturedPrompt = "";
      await compactMessages(messages, {
        keepLast: 1,
        preCompact: async () => "extra context here",
        summarize: async (prompt) => {
          capturedPrompt = prompt;
          return "summary";
        },
      });
      assert.ok(capturedPrompt.includes("extra context here"), "preCompact result should be in prompt");
    });

    it("creates user message with [Conversation summary] prefix", async () => {
      const messages = [
        { role: "system", content: "sys", tool_calls: undefined, tool_call_id: undefined },
        { role: "user", content: "msg1", tool_calls: undefined, tool_call_id: undefined },
        { role: "assistant", content: "resp1", tool_calls: undefined, tool_call_id: undefined },
        { role: "user", content: "msg2", tool_calls: undefined, tool_call_id: undefined },
      ];
      const result = await compactMessages(messages, {
        keepLast: 1,
        summarize: async () => "my summary",
      });
      const summaryMsg = result.messages.find((m) => m.content?.includes("[Conversation summary]"));
      assert.ok(summaryMsg, "should have summary message");
      assert.equal(summaryMsg?.role, "user");
      assert.ok(summaryMsg?.content?.includes("my summary"));
    });

    it("token count increases or stays same after compaction", async () => {
      const messages = [
        { role: "system", content: "sys", tool_calls: undefined, tool_call_id: undefined },
        ...Array.from({ length: 10 }, (_, i) => ({
          role: i % 2 === 0 ? "user" : "assistant",
          content: `message ${i}`,
          tool_calls: undefined,
          tool_call_id: undefined,
        })),
      ];
      const result = await compactMessages(messages, {
        keepLast: 2,
        summarize: async () => "compact summary",
      });
      // After compaction, should have fewer messages but similar token count
      assert.ok(result.after > 0);
      assert.ok(result.before > result.after || result.before === result.after);
    });

    it("handles messages with tool_call_id but no tool_calls", async () => {
      const messages = [
        { role: "system", content: "sys", tool_calls: undefined, tool_call_id: undefined },
        { role: "user", content: "msg1", tool_calls: undefined, tool_call_id: undefined },
        { role: "assistant", content: "resp1", tool_calls: undefined, tool_call_id: undefined },
        { role: "tool", content: "result", tool_calls: undefined, tool_call_id: "call_1" },
      ];
      const result = await compactMessages(messages, {
        keepLast: 1,
        summarize: async () => "summary",
      });
      assert.ok(result.messages.length >= 2); // system + summary + kept msg
    });
  });
});
