import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ApiError, ErrorCodes } from "#contracts";
import { ensureKeysFolder, parseKeysFile, readProviderKeyFromFile } from "../packages/platform/src/keysfile.ts";
import { DEFAULT_BASE_URLS, chat, listModels } from "../apps/gate/src/providers.ts";
import { FEATURED_PROVIDERS } from "../apps/gate/src/catalog.ts";
import { VERSION } from "../packages/platform/src/version.ts";

const originalFetch = globalThis.fetch;
const originalHome = process.env.INFAIX_HOME;
const FAKE_KEY = "oc-test-key-not-real";

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalHome === undefined) delete process.env.INFAIX_HOME;
  else process.env.INFAIX_HOME = originalHome;
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("OpenCode Go provider", () => {
  test("catalog and base URL are the official Go chat endpoint", () => {
    assert.equal(DEFAULT_BASE_URLS["opencode-go"], "https://opencode.ai/inference/go/openai/v1");
    assert.ok(FEATURED_PROVIDERS.some((entry) => entry.kind === "opencode-go" && entry.needsKey));
  });

  test("listModels keeps chat models, converts per-million prices, and skips embeddings", async () => {
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      assert.equal(url, "https://opencode.ai/inference/go/v1/models");
      const headers = new Headers(init?.headers);
      assert.equal(headers.get("authorization"), `Bearer ${FAKE_KEY}`);
      assert.equal(headers.get("user-agent"), `InfaixCode/${VERSION}`);
      return jsonResponse({
        data: [
          {
            id: "deepseek-v4.1-flash",
            type: "chat",
            cost: { text: { input: { price: 0.15 }, output: { price: 0.6 } } },
          },
          {
            id: "iceman-contributor-free",
            type: "chat",
            cost: { text: { input: { price: 0 }, output: { price: 0 } } },
          },
          { id: "text-embedding-3-small", type: "embedding", cost: { text: { input: { price: 0.02 }, output: { price: 0 } } } },
        ],
      });
    }) as typeof fetch;

    const models = await listModels("opencode-go", {
      kind: "opencode-go",
      baseUrl: DEFAULT_BASE_URLS["opencode-go"],
      apiKey: FAKE_KEY,
    });
    assert.equal(models.length, 2);
    assert.equal(models[0]?.priceIn, 0.15 / 1_000_000);
    assert.equal(models[0]?.priceOut, 0.6 / 1_000_000);
    assert.equal(models[0]?.classification, "unclassified");
    assert.equal(models[1]?.classification, "verified_free");
    assert.equal(models[1]?.free, true);
  });

  test("listModels without a key fails and does not call the network", async () => {
    let called = false;
    globalThis.fetch = (async () => {
      called = true;
      return jsonResponse({});
    }) as typeof fetch;
    await assert.rejects(
      () => listModels("opencode-go", { kind: "opencode-go", baseUrl: DEFAULT_BASE_URLS["opencode-go"] }),
      (err: unknown) => err instanceof ApiError && err.code === ErrorCodes.PROVIDER_ERROR,
    );
    assert.equal(called, false);
  });

  test("chat sends the Infaix user agent and session header, never echoes the key", async () => {
    let headers = new Headers();
    let url = "";
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      url = String(input);
      headers = new Headers(init?.headers);
      return jsonResponse({ id: "chat", choices: [] });
    }) as typeof fetch;

    await chat(
      "opencode-go",
      { kind: "opencode-go", baseUrl: DEFAULT_BASE_URLS["opencode-go"], apiKey: FAKE_KEY },
      { model: "deepseek-v4.1-flash", messages: [] },
      new AbortController().signal,
      "01TESTSESSIONID000000000001",
    );
    assert.equal(url, "https://opencode.ai/inference/go/openai/v1/chat/completions");
    assert.equal(headers.get("authorization"), `Bearer ${FAKE_KEY}`);
    assert.equal(headers.get("user-agent"), `InfaixCode/${VERSION}`);
    assert.equal(headers.get("x-opencode-session"), "01TESTSESSIONID000000000001");
  });

  test("an existing keys file gains a blank OPENCODE_API_KEY line and keeps other values", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "ix-oc-keys-"));
    process.env.INFAIX_HOME = home;
    const keysDir = path.join(home, "keys");
    fs.mkdirSync(keysDir);
    fs.writeFileSync(path.join(keysDir, "api-keys.env"), "NVIDIA_API_KEY=keep-me\n");
    ensureKeysFolder();
    const text = fs.readFileSync(path.join(keysDir, "api-keys.env"), "utf8");
    const parsed = parseKeysFile(text);
    assert.equal(parsed.NVIDIA_API_KEY, "keep-me");
    assert.match(text, /^OPENCODE_API_KEY=$/m);
    assert.equal(readProviderKeyFromFile("opencode-go"), undefined);
    fs.rmSync(home, { recursive: true, force: true });
  });
});
