// Gate request validation: spend grants, provider kinds, and the body forwarded upstream.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { PROVIDER_KIND, clampMaxTokens, forwardBody, parseGrant } from "../apps/gate/src/validate.ts";
import { providerEnvNames } from "../packages/platform/src/keysfile.ts";

describe("gate validation", () => {
  it("normalizes a valid grant and rejects bad caps, dates, and routes", () => {
    const now = Date.parse("2026-12-21T00:00:00Z");
    const grant = parseGrant({ routes: [{ provider: "nvidia", model: " m1 " }], maxUsd: 1.5, expiresAt: "2027-01-02" }, now);
    assert.deepEqual(grant.routes, [{ provider: "nvidia", model: "m1" }]);
    assert.equal(grant.maxUsd, 1.5);
    assert.equal(grant.expiresAt, "2027-01-02T00:00:00.000Z");
    assert.equal(parseGrant({ routes: [{ model: "m" }] }, now).expiresAt, "2026-12-21T02:00:00.000Z");
    assert.throws(() => parseGrant({ routes: [{ model: "m" }], maxUsd: 50.01 }, now), /maxUsd/);
    assert.equal(parseGrant({ routes: [{ model: "m" }], maxUsd: 50 }, now).maxUsd, 50);
    assert.throws(() => parseGrant({ routes: [{ model: "m" }], expiresAt: "9999-01-01" }, now), /30 days/);
    assert.throws(() => parseGrant({ routes: [{ model: "m" }], expiresAt: "2026-12-20" }, now), /past/);
    assert.throws(() => parseGrant({ routes: [{ model: "m" }], maxUsd: "lots" }), /maxUsd/);
    assert.throws(() => parseGrant({ routes: [{ model: "m" }], maxUsd: -1 }), /maxUsd/);
    assert.throws(() => parseGrant({ routes: [{ model: "m" }], expiresAt: "soon" }), /expiresAt/);
    assert.throws(() => parseGrant({ routes: [] }), /routes/);
    assert.throws(() => parseGrant({ routes: [{ provider: "x" }] }), /model/);
    assert.throws(() => parseGrant({ routes: [{ model: "m", provider: 3 }] }), /provider/);
  });

  it("accepts known provider kinds and refuses inherited object keys", () => {
    for (const kind of ["echo", "ollama", "opencode-go", "openai-compatible"]) assert.ok(PROVIDER_KIND.test(kind), kind);
    for (const kind of ["__proto__", "../x", "Upper", "", "x-", "-x", "a--b", "a".repeat(41)]) {
      assert.equal(PROVIDER_KIND.test(kind), false, kind);
    }
    // Inherited names pass the pattern but never resolve to Object members.
    assert.deepEqual(providerEnvNames("constructor"), ["INFAIX_CONSTRUCTOR_KEY"]);
    assert.deepEqual(providerEnvNames("nvidia"), ["NVIDIA_API_KEY"]);
    assert.deepEqual(providerEnvNames("my-local"), ["INFAIX_MY_LOCAL_KEY"]);
  });

  it("forwards the clamped cap and the provider model, and drops output multipliers", () => {
    assert.equal(clampMaxTokens(undefined), 2048);
    assert.equal(clampMaxTokens("abc"), 2048);
    assert.equal(clampMaxTokens(10_000_000), 32_768);
    assert.equal(clampMaxTokens(0), 1);
    const body = forwardBody({ model: "nvidia/m", max_tokens: 999_999, max_completion_tokens: 999_999, n: 8, messages: [] }, "m", 512);
    assert.deepEqual(body, { model: "m", max_tokens: 512, messages: [] });
  });
});

it("DeepSeek: key only to the official origin, reasoning_content dropped, bounded retry delays", async () => {
  const { chat, deepseekBody, retryDelayMs, RETRY } = await import("../apps/gate/src/providers.ts");
  await assert.rejects(
    chat("deepseek", { kind: "deepseek", baseUrl: "https://evil.example/v1", apiKey: "k" }, { model: "deepseek-chat", messages: [] }, new AbortController().signal),
    /only sent to https:\/\/api\.deepseek\.com/,
  );
  await assert.rejects(
    chat("openrouter", { kind: "openrouter", baseUrl: "https://openrouter.ai.evil.example/api/v1", apiKey: "k" }, { model: "a/b", messages: [] }, new AbortController().signal),
    /only sent to https:\/\/openrouter\.ai;/,
  );
  const body = deepseekBody({ messages: [{ role: "assistant", content: "a", reasoning_content: "secret thoughts" }, { role: "user", content: "b" }] });
  assert.deepEqual(body.messages, [{ role: "assistant", content: "a" }, { role: "user", content: "b" }]);
  assert.equal(retryDelayMs(0, null), RETRY.initialMs);
  assert.equal(retryDelayMs(1, null), RETRY.initialMs * 2);
  assert.equal(retryDelayMs(RETRY.attempts - 1, null), undefined);
  assert.equal(retryDelayMs(0, "2"), 2000);
  assert.equal(retryDelayMs(0, "60"), undefined);
});
