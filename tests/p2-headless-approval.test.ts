// Headless has nobody to ask, so every approval request must be answered "no" at once, in every mode.
import { test } from "node:test";
import assert from "node:assert/strict";
import { runHeadless } from "../apps/cli/src/headless.ts";

test("headless stops its run on Ctrl+C and exits 130", async () => {
  const calls: string[] = [];
  let emit: (event: unknown) => void = () => {};
  const settle = (payload: object) => emit({ type: "agent.settled", sessionId: "s1", payload });

  const client = {
    async api(path: string) {
      calls.push(path);
      if (path === "/v1/sessions") return { id: "s1" };
      if (path.endsWith("/transcript")) return { events: [] };
      if (path.endsWith("/messages")) {
        setImmediate(() => process.emit("SIGINT"));
        // Without an abort the run would go on; end it so the test fails instead of hanging.
        setTimeout(() => settle({ ok: true }), 500);
      }
      if (path.endsWith("/abort")) setImmediate(() => settle({ ok: false, aborted: true }));
      return {};
    },
    async streamEvents(onEvent: (event: unknown) => void) {
      emit = onEvent;
    },
  };

  const listeners = process.listenerCount("SIGINT");
  const keepAlive = () => {};
  process.on("SIGINT", keepAlive);
  try {
    const code = await runHeadless(client as never, { prompt: "go", outputFormat: "json", inputFormat: "text", continue: false });
    assert.ok(calls.includes("/v1/sessions/s1/abort"), "the run was not stopped");
    assert.equal(code, 130);
    assert.equal(process.listenerCount("SIGINT"), listeners + 1, "headless left a SIGINT listener behind");
  } finally {
    process.off("SIGINT", keepAlive);
  }
});

for (const permissionMode of ["default","accept-edits", "plan", "bypass"] as const) {
  test(`headless denies an approval request in ${permissionMode} mode`, async () => {
    const decisions: unknown[] = [];
    let emit: (event: unknown) => void = () => {};

    const client = {
      async api(path: string, init?: { body?: unknown }) {
        if (path === "/v1/sessions") return { id: "s1" };
        if (path.endsWith("/transcript")) return { events: [] };
        if (path.endsWith("/decide")) decisions.push([path, init?.body]);
        if (path.endsWith("/messages")) {
          queueMicrotask(() => {
            emit({ type: "approval.requested", sessionId: "s1", payload: { id: "a1" } });
            emit({ type: "agent.settled", sessionId: "s1", payload: { ok: true } });
          });
        }
        return {};
      },
      async streamEvents(onEvent: (event: unknown) => void) {
        emit = onEvent;
      },
    };

    await runHeadless(client as never, {
      prompt: "go",
      outputFormat: "json",
      inputFormat: "text",
      permissionMode,
      continue: false,
    });

    assert.deepEqual(decisions, [["/v1/approvals/a1/decide", { approved: false }]]);
  });
}
