// Waits: chats that stopped at a model limit are asked again later, with a fake clock and a fake provider.
import { describe, it } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Waits } from "../apps/engine/src/waits.ts";
import { GateError } from "../packages/runtime/src/gate-client.ts";
import type { Wait, WaitDeps } from "../apps/engine/src/waits.ts";

const T0 = Date.parse("2026-12-27T10:00:00.000Z");
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const iso = (ms: number) => new Date(ms).toISOString();
const flush = () => new Promise((resolve) => setImmediate(resolve));

interface Env {
  waits: Waits;
  home: string;
  file: string;
  clock: { t: number };
  starts: Wait[];
  startedAt: number[];
  changes: Array<[string, Wait | undefined]>;
  busy: Set<string>;
  gone: Set<string>;
  ready: (model: string) => string | undefined;
  start: (wait: Wait) => Promise<void>;
  /** Moves the clock and the timers together, in steps, letting promises settle after each step. */
  advance: (ms: number, step?: number) => Promise<void>;
  /** The clock jumps with no timers run: the computer slept. */
  jump: (ms: number) => void;
  onDisk: () => Array<Record<string, unknown>>;
}

function setup(t: TestContext, over: Partial<WaitDeps> = {}): Env {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ix-waits-"));
  process.env.INFAIX_HOME = home;
  const env = {
    home,
    file: path.join(home, "waits.json"),
    clock: { t: T0 },
    starts: [] as Wait[],
    startedAt: [] as number[],
    changes: [] as Array<[string, Wait | undefined]>,
    busy: new Set<string>(),
    gone: new Set<string>(),
    ready: (_model: string): string | undefined => undefined,
    start: async (_wait: Wait): Promise<void> => undefined,
  } as Omit<Env, "waits" | "advance" | "jump" | "onDisk">;
  const deps: WaitDeps = {
    file: () => path.join(process.env.INFAIX_HOME ?? home, "waits.json"),
    start: (wait) => {
      env.starts.push(wait);
      env.startedAt.push(env.clock.t);
      return env.start(wait);
    },
    readyAt: (model) => env.ready(model),
    busy: (id) => env.busy.has(id),
    exists: (id) => !env.gone.has(id),
    changed: (id, wait) => {
      env.changes.push([id, wait]);
    },
    now: () => env.clock.t,
    ...over,
  };
  const waits = new Waits(deps);
  t.after(() => {
    waits.close();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });
  // The same object the wait's callbacks read, so a test that changes env.ready or env.start is obeyed.
  return Object.assign(env, {
    waits,
    advance: async (ms, step = MINUTE) => {
      let left = ms;
      while (left > 0) {
        const part = Math.min(step, left);
        env.clock.t += part;
        t.mock.timers.tick(part);
        await flush();
        left -= part;
      }
    },
    jump: (ms) => {
      env.clock.t += ms;
    },
    onDisk: () => (JSON.parse(fs.readFileSync(env.file, "utf8")) as { waits: Array<Record<string, unknown>> }).waits,
  }) as Env;
}

/** A start that the test resolves or rejects itself. */
function deferred(): { promise: Promise<void>; resolve: () => void; reject: (err: Error) => void } {
  let resolve!: () => void;
  let reject!: (err: Error) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("input and the list", () => {
  it("rejects bad input with a clear error and counts at most 50 chats", (t) => {
    const env = setup(t);
    const ok = { sessionId: "s", text: "hello", model: "claude-x" };
    assert.throws(() => env.waits.add({ ...ok, sessionId: "" }), /chat id/);
    assert.throws(() => env.waits.add({ ...ok, sessionId: "x".repeat(101) }), /chat id/);
    assert.throws(() => env.waits.add({ ...ok, text: "" }), /message/);
    assert.throws(() => env.waits.add({ ...ok, text: "x".repeat(600_001) }), /message/);
    assert.throws(() => env.waits.add({ ...ok, model: "" }), /model/);
    assert.equal(env.waits.list().length, 0);
    env.waits.add({ ...ok, text: "x".repeat(600_000), sessionId: "x".repeat(100) });
    for (let i = 0; i < 49; i++) env.waits.add({ ...ok, sessionId: `chat-${i}` });
    assert.equal(env.waits.list().length, 50);
    assert.throws(() => env.waits.add({ ...ok, sessionId: "one-too-many" }), /At most 50/);
    env.waits.add({ ...ok, sessionId: "chat-3", text: "replaced" });
    assert.equal(env.waits.list().length, 50);
  });

  it("keeps one wait per chat: a new one replaces the old, and cancel hands back the removed one", (t) => {
    const env = setup(t);
    env.waits.add({ sessionId: "a", text: "one", model: "m" });
    env.waits.add({ sessionId: "a", text: "two", model: "m", mode: "plan" });
    assert.equal(env.waits.list().length, 1);
    assert.equal(env.waits.get("a")?.text, "two");
    assert.equal(env.waits.get("a")?.mode, "plan");
    assert.equal(env.waits.get("a")?.tries, 0);
    assert.equal(env.waits.cancel("a")?.text, "two");
    assert.equal(env.waits.cancel("a"), undefined);
    assert.equal(env.waits.get("a"), undefined);
    assert.deepEqual(env.onDisk(), []);
  });

  it("sets the first ask: a valid future time, never sooner than 5 seconds, else the model's time", (t) => {
    const env = setup(t);
    const at = (input: { at?: string }) => env.waits.add({ sessionId: `c${Math.random()}`, text: "x", model: "m", ...input }).at;
    assert.equal(at({ at: iso(T0 + 1_000) }), iso(T0 + 5_000));
    assert.equal(at({ at: iso(T0 + 2 * HOUR) }), iso(T0 + 2 * HOUR));
    assert.equal(at({ at: iso(T0 + 25 * HOUR) }), iso(T0 + 5_000));
    assert.equal(at({ at: iso(T0 - HOUR) }), iso(T0 + 5_000));
    assert.equal(at({ at: "not a time" }), iso(T0 + 5_000));
    env.ready = () => iso(T0 + HOUR);
    assert.equal(at({}), iso(T0 + HOUR));
    env.ready = () => {
      throw new Error("no answer");
    };
    assert.equal(at({}), iso(T0 + MINUTE));
    env.ready = () => "garbage";
    assert.equal(at({}), iso(T0 + MINUTE));
  });
});

describe("when a wait is due", () => {
  it("starts the turn, keeps it starting until done, and clears it from the file", async (t) => {
    const env = setup(t);
    let onDiskWhileStarting: string | undefined;
    env.start = async () => {
      onDiskWhileStarting = (env.onDisk()[0] as { state: string }).state;
    };
    env.waits.add({ sessionId: "a", text: "go on", model: "m", at: iso(T0 + 5 * MINUTE) });
    await env.advance(4 * MINUTE);
    assert.equal(env.starts.length, 0);
    await env.advance(MINUTE);
    assert.equal(env.starts.length, 1);
    assert.equal(env.starts[0].text, "go on");
    assert.equal(onDiskWhileStarting, "starting");
    assert.equal(env.waits.get("a")?.state, "starting");
    env.waits.done("a");
    assert.equal(env.waits.get("a"), undefined);
    assert.equal(env.changes.at(-1)?.[1], undefined);
  });

  it("looks again in a minute, without a try, when the chat is busy", async (t) => {
    const env = setup(t);
    env.busy.add("a");
    env.waits.add({ sessionId: "a", text: "x", model: "m" });
    await env.advance(5_000);
    assert.equal(env.starts.length, 0);
    assert.equal(env.waits.get("a")?.at, iso(T0 + 5_000 + MINUTE));
    assert.equal(env.waits.get("a")?.tries, 0);
    env.busy.delete("a");
    await env.advance(MINUTE);
    assert.equal(env.starts.length, 1);
  });

  it("moves the time, without a try, while the model is still at its limit", async (t) => {
    const env = setup(t);
    env.ready = () => iso(T0 + 2 * MINUTE);
    env.waits.add({ sessionId: "a", text: "x", model: "m" });
    env.ready = () => iso(T0 + 10 * MINUTE);
    await env.advance(2 * MINUTE);
    assert.equal(env.starts.length, 0);
    assert.equal(env.waits.get("a")?.at, iso(T0 + 10 * MINUTE));
    assert.equal(env.waits.get("a")?.tries, 0);
    await env.advance(8 * MINUTE);
    assert.equal(env.starts.length, 1);
  });

  it("drops a chat that no longer exists, without telling the apps", async (t) => {
    const env = setup(t);
    env.gone.add("a");
    env.waits.add({ sessionId: "a", text: "x", model: "m" });
    await env.advance(MINUTE);
    assert.equal(env.waits.list().length, 0);
    assert.equal(env.starts.length, 0);
    assert.notEqual(env.changes.at(-1)?.[1], undefined, "only the add was announced");
    assert.equal(env.changes.length, 1);
  });

  it("does not start a chat twice when the timer fires again during the start", async (t) => {
    const env = setup(t);
    const pending = deferred();
    env.start = () => pending.promise;
    env.waits.add({ sessionId: "a", text: "x", model: "m" });
    await env.advance(5_000);
    await env.advance(2 * HOUR, 10 * MINUTE);
    assert.equal(env.starts.length, 1);
    pending.resolve();
  });

  it("starts two chats that are due at once 2 seconds apart", async (t) => {
    const env = setup(t);
    env.waits.add({ sessionId: "a", text: "x", model: "m" });
    env.waits.add({ sessionId: "b", text: "y", model: "m" });
    await env.advance(5_000, 1_000);
    await env.advance(2_000, 1_000);
    assert.equal(env.starts.length, 2);
    assert.deepEqual(env.startedAt, [T0 + 5_000, T0 + 7_000]);
  });

  it("sleeps: a chat that was due during 8 hours asleep starts as soon as the engine wakes", async (t) => {
    const env = setup(t);
    env.waits.add({ sessionId: "a", text: "x", model: "m", at: iso(T0 + 2 * HOUR) });
    env.jump(8 * HOUR);
    t.mock.timers.tick(HOUR);
    await flush();
    assert.equal(env.starts.length, 1);
  });

  it("never waits more than an hour on one timer, and reads the real clock", async (t) => {
    const env = setup(t);
    env.waits.add({ sessionId: "a", text: "x", model: "m", at: iso(T0 + 23 * HOUR) });
    await env.advance(22 * HOUR, HOUR);
    assert.equal(env.starts.length, 0);
    await env.advance(HOUR, HOUR);
    assert.equal(env.starts.length, 1);
    assert.equal(env.startedAt[0], T0 + 23 * HOUR);
  });

  it("does nothing after close", async (t) => {
    const env = setup(t);
    env.waits.add({ sessionId: "a", text: "x", model: "m" });
    env.waits.close();
    await env.advance(MINUTE);
    assert.equal(env.starts.length, 0);
  });
});

describe("failures", () => {
  it("waits 5, 15, 30, then 60 minutes after each failed start, and counts the tries", async (t) => {
    const env = setup(t);
    env.start = async () => {
      throw new Error("limit reached");
    };
    env.waits.add({ sessionId: "a", text: "x", model: "m", at: iso(T0 + MINUTE) });
    await env.advance(MINUTE);
    const gaps = [5, 15, 30, 60, 60].map((m) => m * MINUTE);
    for (const gap of gaps) {
      await env.advance(gap - MINUTE, MINUTE);
      const before = env.starts.length;
      await env.advance(MINUTE, MINUTE);
      assert.equal(env.starts.length, before + 1, "one start per backoff step");
      assert.equal(env.waits.get("a")?.tries, env.starts.length);
    }
    assert.deepEqual(env.startedAt.map((ms) => (ms - T0) / MINUTE), [1, 6, 21, 51, 111, 171]);
  });

  it("gives up after 12 counted tries: removes the chat and tells the apps", async (t) => {
    const env = setup(t);
    env.start = async () => {
      throw new Error("limit reached");
    };
    const first = env.waits.add({ sessionId: "a", text: "x", model: "m", at: iso(T0 + MINUTE) });
    await env.advance(13 * HOUR);
    assert.equal(env.starts.length, 12);
    assert.equal(env.waits.get("a"), undefined);
    assert.deepEqual(env.changes.at(-1), ["a", undefined]);
    assert.deepEqual(env.onDisk(), []);
    assert.equal(first.tries, 0);
    assert.equal(env.waits.failed("a"), false);
  });

  it("hands over what was never sent when it gives up, also after a restart", async (t) => {
    const lost: string[] = [];
    const env = setup(t, { gaveUp: (wait) => void lost.push(wait.text) });
    env.start = async () => { throw new Error("no"); };
    env.waits.add({ sessionId: "s1", text: "important", model: "auto" });
    await env.advance(14 * HOUR, 5 * MINUTE);
    assert.deepEqual([lost, env.waits.list()], [["important"], []]);
    env.waits.add({ sessionId: "s2", text: "also", model: "auto" });
    fs.writeFileSync(env.file, JSON.stringify({ waits: [{ ...env.waits.get("s2"), state: "starting", tries: 11 }] }));
    env.waits.resume();
    assert.deepEqual(lost, ["important", "also"]);
  });

  it("gives up after 48 hours since the wait began, even when no start failed", async (t) => {
    const env = setup(t);
    env.busy.add("a");
    env.waits.add({ sessionId: "a", text: "x", model: "m" });
    await env.advance(47 * HOUR, 30 * MINUTE);
    assert.equal(env.waits.list().length, 1);
    await env.advance(2 * HOUR, 10 * MINUTE);
    assert.equal(env.waits.list().length, 0);
    assert.deepEqual(env.changes.at(-1), ["a", undefined]);
    assert.equal(env.starts.length, 0);
  });

  it("failed() waits again, honours a later retryAt, and returns false for an unknown chat", async (t) => {
    const env = setup(t);
    env.waits.add({ sessionId: "a", text: "x", model: "m", at: iso(T0 + MINUTE) });
    await env.advance(MINUTE);
    assert.equal(env.starts.length, 1);
    assert.equal(env.waits.failed("a"), true);
    assert.equal(env.waits.get("a")?.state, "waiting");
    assert.equal(env.waits.get("a")?.tries, 1);
    assert.equal(env.waits.get("a")?.at, iso(T0 + MINUTE + 5 * MINUTE));
    assert.equal(env.waits.failed("a", iso(T0 + 3 * HOUR)), true);
    assert.equal(env.waits.get("a")?.at, iso(T0 + 3 * HOUR));
    assert.equal(env.waits.failed("nobody"), false);
  });

  it("a cancelled chat is not brought back by its start failing late", async (t) => {
    const env = setup(t);
    const pending = deferred();
    env.start = () => pending.promise;
    env.waits.add({ sessionId: "a", text: "x", model: "m", at: iso(T0 + MINUTE) });
    await env.advance(MINUTE);
    assert.equal(env.waits.cancel("a")?.state, "starting");
    pending.reject(new Error("late limit"));
    await flush();
    assert.equal(env.waits.get("a"), undefined);
    await env.advance(2 * HOUR, 10 * MINUTE);
    assert.equal(env.starts.length, 1);
    assert.equal(env.onDisk().length, 0);
  });
});

describe("restarts and damaged files", () => {
  it("never sends the first words again once they arrived", async (t) => {
    const env = setup(t);
    env.waits.add({ sessionId: "s1", text: "push it", model: "auto", skills: ["ship"] });
    await env.advance(10_000);
    assert.equal(env.starts[0].text, "push it");
    env.waits.continueWith("s1", "Continue");
    env.waits.resume();
    await env.advance(2 * MINUTE);
    assert.deepEqual([env.starts[1].text, env.starts[1].skills], ["Continue", ["ship"]]);
  });

  it("after a restart, a chat that was starting waits a minute and counts a try; the others keep their time", async (t) => {
    const env = setup(t);
    const row = (sessionId: string, state: string, at: string, tries: number) => ({
      sessionId, text: sessionId, model: "m", since: iso(T0 - MINUTE), at, tries, state,
    });
    fs.writeFileSync(env.file, JSON.stringify({ waits: [row("late", "waiting", iso(T0 + 10 * MINUTE), 2), row("crashed", "starting", iso(T0 - MINUTE), 1)] }));
    env.waits.resume();
    assert.equal(env.waits.list().length, 2);
    assert.equal(env.waits.get("crashed")?.state, "waiting");
    assert.equal(env.waits.get("crashed")?.tries, 2);
    assert.equal(env.waits.get("crashed")?.at, iso(T0 + MINUTE));
    await env.advance(MINUTE);
    assert.deepEqual(env.starts.map((wait) => wait.sessionId), ["crashed"]);
    await env.advance(9 * MINUTE);
    assert.deepEqual(env.starts.map((wait) => wait.sessionId), ["crashed", "late"]);
  });

  it("a damaged file is set aside and the engine still starts", (t) => {
    const env = setup(t);
    fs.mkdirSync(env.home, { recursive: true });
    fs.writeFileSync(env.file, "{ not json");
    env.waits.resume();
    assert.deepEqual(env.waits.list(), []);
    assert.ok(fs.readdirSync(env.home).some((name) => name.startsWith("waits.json.damaged-")));
  });

  it("drops rows with wrong fields one by one and keeps the good ones", (t) => {
    const env = setup(t);
    const good = { sessionId: "good", text: "x", model: "m", since: iso(T0), at: iso(T0 + MINUTE), tries: 0, state: "waiting" };
    fs.writeFileSync(env.file, JSON.stringify({
      waits: [good, { ...good, sessionId: "bad-tries", tries: "two" }, { ...good, sessionId: "bad-state", state: "gone" }, { ...good, sessionId: "bad-at", at: "soon" }, { ...good, sessionId: "bad-text", text: "" }, null],
    }));
    env.waits.resume();
    assert.deepEqual(env.waits.list().map((wait) => wait.sessionId), ["good"]);
    assert.deepEqual(env.onDisk().map((wait) => wait.sessionId), ["good"]);
    assert.ok(fs.readdirSync(env.home).some((name) => name.startsWith("waits.json.damaged-")));
  });

  it("follows INFAIX_HOME when it changes between calls", (t) => {
    const env = setup(t);
    const second = fs.mkdtempSync(path.join(os.tmpdir(), "ix-waits-second-"));
    t.after(() => fs.rmSync(second, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
    env.waits.add({ sessionId: "a", text: "x", model: "m" });
    const firstFile = fs.readFileSync(env.file, "utf8");
    process.env.INFAIX_HOME = second;
    env.waits.add({ sessionId: "b", text: "y", model: "m" });
    assert.equal(fs.readFileSync(env.file, "utf8"), firstFile);
    assert.equal(JSON.parse(fs.readFileSync(path.join(second, "waits.json"), "utf8")).waits.length, 2);
  });
});

describe("a model that cannot see", () => {
  it("is told apart from a picture that is too large or a model that is gone", () => {
    const blind = (status: number, text: string) => new GateError(status, text).blind;
    for (const text of ["this model does not support image input", "Model xy is not a multimodal model", "No endpoints found that support image input", "content must be a string", "image input is not supported", "unknown variant `image_url`, expected `text`", "At most 0 image(s) may be provided", "image_url is only supported by certain models", "this model does not have vision capabilities"]) assert.ok(blind(400, text), text);
    assert.ok(new GateError(400, JSON.stringify({ error: { message: "m cannot see pictures.", details: { why: "no_pictures" } } })).blind);
    for (const text of ["image dimensions exceed max allowed size", "a picture is larger than 5 MB", "model llama-3.2-90b-vision-instruct not found", "invalid image data"]) assert.ok(!blind(400, text), text);
    assert.ok(!blind(429, "images are not supported"));
    const gone = (message: string) => new GateError(404, JSON.stringify({ error: { message, details: { why: "gone" } } })).blind;
    assert.ok(gone("openrouter returned 404: No endpoints found that support image input"));
    assert.ok(!gone("openrouter returned 404: No endpoints found for x/vision-model"));
  });
});
