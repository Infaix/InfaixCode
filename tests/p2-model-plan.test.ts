// Plans the user confirmed (OD-34), and what a provider's refusal means. No network.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { evaluateEligibility } from "../apps/gate/src/eligibility.ts";
import { failureOf } from "../apps/gate/src/failure.ts";
import { Pace, planAllowed, setProviderPlan } from "../apps/gate/src/plan.ts";
import { DEFAULT_BASE_URLS, chat } from "../apps/gate/src/providers.ts";
import { addProvider, getProvider, openGateDb, resolveRoute, upsertModels } from "../apps/gate/src/registry.ts";
import { Selector, readOrder } from "../apps/engine/src/selector.ts";
import { whyText } from "../packages/contracts/src/index.ts";

const NOW = Date.parse("2026-12-24T12:00:00Z");
const plain = { priceIn: null, priceOut: null, free: false, classification: "unclassified", local: false };

describe("a plan the user confirmed", () => {
  it("lets NVIDIA's models through once it is on, and a sync does not change that", () => {
    const db = openGateDb(":memory:");
    const { id } = addProvider(db, { kind: "nvidia", baseUrl: DEFAULT_BASE_URLS.nvidia });
    upsertModels(db, id, [{ model: "meta/llama", ...plain }]);
    const verdict = () => {
      const row = resolveRoute(db, "nvidia/meta/llama")!;
      return evaluateEligibility(
        { providerId: id, providerKind: row.kind, model: row.model, priceIn: row.price_in, priceOut: row.price_out, free: false, classification: row.classification, verifiedAt: row.verified_at, local: false, plan: Boolean(row.plan) },
        { now: Date.now(), freeVerifyTtlMs: 1e9, priceTtlMs: 1e9, estimatedCostUsd: 0, grants: [] },
      );
    };
    assert.equal(verdict().allowed, false);
    setProviderPlan(db, id, true);
    assert.deepEqual(verdict(), { allowed: true, classification: "plan" });
    upsertModels(db, id, [{ model: "meta/llama", ...plain }]);
    assert.equal(verdict().allowed, true);
    setProviderPlan(db, id, false);
    assert.equal(verdict().allowed, false);
  });

  it("is refused for pay-per-use providers and for foreign addresses", () => {
    const db = openGateDb(":memory:");
    for (const [kind, baseUrl] of [["openrouter", DEFAULT_BASE_URLS.openrouter], ["opencode-go", "https://evil.example/v1"], ["opencode-go", "https://opencode.ai/zen/v1"], ["opencode-go", `${DEFAULT_BASE_URLS["opencode-go"]}/../../../../zen/v1`], ["nvidia", `${DEFAULT_BASE_URLS.nvidia.replace("nvidia.com", "nvidia.com.evil.example")}`]]) {
      const { id } = addProvider(db, { kind, baseUrl });
      assert.throws(() => setProviderPlan(db, id, true), /only OpenCode Go and NVIDIA/);
      assert.equal(getProvider(db, id)!.plan, 0);
    }
    assert.ok(planAllowed("opencode-go", DEFAULT_BASE_URLS["opencode-go"]));
  });

  it("counts repeated attempts too", async () => {
    const real = globalThis.fetch;
    let sent = 0;
    let places = 0;
    globalThis.fetch = (async () => (++sent < 3 ? new Response("slow down", { status: 429, headers: { "retry-after": "0" } }) : new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] })))) as typeof fetch;
    try {
      await chat("ollama", { kind: "ollama", baseUrl: "http://127.0.0.1:1/v1" }, { model: "m", messages: [] }, new AbortController().signal, undefined, undefined, async () => void places++);
      assert.deepEqual([sent, places], [3, 3]);
    } finally {
      globalThis.fetch = real;
    }
  });

  it("keeps to a number of requests a minute", () => {
    let now = NOW;
    const pace = new Pace(2, () => now);
    assert.deepEqual([pace.take(10_000), pace.take(10_000), pace.take(10_000)], [0, 0, undefined]);
    now += 55_000;
    assert.deepEqual([pace.take(10_000), pace.take(10_000), pace.take(10_000)], [5000, 5000, undefined]);
    now += 120_000;
    assert.equal(pace.take(0), 0);
  });
});

describe("why a provider did not answer", () => {
  it("sorts what providers say", () => {
    const why = (status: number, body = "") => failureOf(status, body, new Headers(), NOW).why;
    assert.deepEqual([429, 402, 401, 403, 404, 500, 503].map((status) => why(status)), ["busy", "used_up", "key_refused", "key_refused", "gone", "down", "down"]);
    assert.equal(why(429, "Rate limit exceeded: free-models-per-day"), "used_up");
    assert.deepEqual([400, 413, 422].map((status) => why(status)), [undefined, undefined, undefined]);
  });

  it("reads when to try again, and never believes more than a day", () => {
    const at = (headers: Record<string, string>, body = "") => failureOf(429, body, new Headers(headers), NOW).retryAt;
    assert.equal(at({ "retry-after": "90" }), "2026-12-24T12:01:30.000Z");
    assert.equal(at({ "retry-after": String(3 * 24 * 3600) }), "2026-12-25T12:00:00.000Z");
    assert.equal(at({}, `{"X-RateLimit-Reset":"${NOW + 60_000}"}`), "2026-12-24T12:01:00.000Z");
    for (const broken of ["soon", "-5", "0"]) assert.equal(at({ "retry-after": broken }), undefined, broken);
  });
});

describe("the order", () => {
  const order = ["a/1", "b/2", "a/1"];
  it("skips a model until its time, and asks it again after", () => {
    const selector = new Selector();
    assert.deepEqual(selector.ready(order, NOW), ["a/1", "b/2"]);
    selector.rest("a/1", "used_up", new Date(NOW + 5 * 60_000).toISOString(), NOW);
    assert.deepEqual(selector.ready(order, NOW), ["b/2"]);
    assert.deepEqual(selector.ready(order, NOW + 5 * 60_000), ["a/1", "b/2"]);
    selector.rest("b/2", "your_limit", undefined, NOW);
    assert.deepEqual(selector.ready(order, NOW), ["b/2"]);
    selector.wake();
    assert.equal(selector.ready(order, NOW).length, 2);
  });

  it("rests an hour when a model is busy three times in a row, unless it answered", () => {
    const selector = new Selector();
    const soon = NOW + 2 * 60_000;
    selector.rest("a/1", "busy", undefined, NOW);
    selector.rest("a/1", "busy", undefined, NOW);
    assert.equal(selector.ready(["a/1"], soon).length, 1);
    selector.rest("a/1", "busy", undefined, NOW);
    assert.equal(selector.ready(["a/1"], soon).length, 0);
    selector.worked("a/1");
    selector.rest("a/1", "busy", undefined, NOW);
    assert.equal(selector.ready(["a/1"], soon).length, 1);
  });

  it("takes only lists of model names", () => {
    assert.deepEqual(readOrder(["a/1", "a/1", "b/2"]), ["a/1", "b/2"]);
    for (const wrong of ["a/1", [1], ["auto"], null]) assert.equal(readOrder(wrong), undefined);
    assert.equal(whyText("opencode-go/glm", "used_up"), "glm from OpenCode Go reached its limit");
  });
});
