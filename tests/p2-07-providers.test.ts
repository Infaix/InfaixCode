import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";
import { ApiError, ErrorCodes } from "#contracts";
import { DEFAULT_BASE_URLS, keyState, chat, listModels, testAccount } from "../apps/gate/src/providers.ts";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function mockFetch(handler: (url: string, init?: RequestInit) => Response | Promise<Response>): void {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    return handler(url, init);
  }) as typeof fetch;
}

describe("listModels openrouter", () => {
  test("parses pricing and marks 0/0 as verified_free; sends Authorization when apiKey set", async () => {
    const payload = {
      data: [
        { id: "openrouter/free", pricing: { prompt: "0", completion: "0" } },
        { id: "openrouter/paid", pricing: { prompt: "0.000001", completion: "0.000002" } },
        { id: "openrouter/unknown", pricing: {} },
      ],
    };

    mockFetch(() => jsonResponse(payload));
    const publicList = await listModels("openrouter", {
      kind: "openrouter",
      baseUrl: DEFAULT_BASE_URLS.openrouter,
    });
    assert.equal(publicList.length, 3);
    assert.equal(publicList[0]?.classification, "verified_free");
    assert.equal(publicList[0]?.free, true);
    assert.equal(publicList[0]?.priceIn, 0);
    assert.equal(publicList[0]?.priceOut, 0);
    assert.equal(publicList[1]?.classification, "unclassified");
    assert.equal(publicList[1]?.free, false);
    assert.equal(publicList[1]?.priceIn, 0.000001);
    assert.equal(publicList[2]?.priceIn, null);
    assert.equal(publicList[2]?.classification, "unclassified");

    const apiKey = "sk-or-v1-abcdefghijklmnopqrstuvwxyz123456";
    let authorization: string | null = null;
    mockFetch((_url, init) => {
      authorization = new Headers(init?.headers).get("authorization");
      return jsonResponse(payload);
    });
    await listModels("openrouter", {
      kind: "openrouter",
      baseUrl: DEFAULT_BASE_URLS.openrouter,
      apiKey,
    });
    assert.equal(authorization, `Bearer ${apiKey}`);
  });
});

describe("listModels nvidia", () => {
  test("requires key; maps /models ids; does not swallow 401", async () => {
    let called = false;
    mockFetch(() => {
      called = true;
      return jsonResponse({ data: [] });
    });
    await assert.rejects(
      () => listModels("nvidia", { kind: "nvidia", baseUrl: DEFAULT_BASE_URLS.nvidia }),
      (err: unknown) => {
        assert.ok(err instanceof ApiError);
        assert.match(err.message, /NVIDIA API key required/);
        assert.ok(err.code === ErrorCodes.PROVIDER_ERROR || err.code === ErrorCodes.BAD_REQUEST);
        return true;
      },
    );
    assert.equal(called, false);

    mockFetch((url, init) => {
      assert.equal(url, `${DEFAULT_BASE_URLS.nvidia}/models`);
      assert.equal(new Headers(init?.headers).get("authorization"), "Bearer nvapi-abcdefghijklmnopqrstuvwxyz12");
      return jsonResponse({
        data: [{ id: "meta/llama-3.1-8b-instruct" }, { name: "google/gemma-2-2b" }],
      });
    });
    const models = await listModels("nvidia", {
      kind: "nvidia",
      baseUrl: DEFAULT_BASE_URLS.nvidia,
      apiKey: "nvapi-abcdefghijklmnopqrstuvwxyz12",
    });
    assert.deepEqual(
      models.map((row) => row.model),
      ["meta/llama-3.1-8b-instruct", "google/gemma-2-2b"],
    );
    assert.equal(models[0]?.priceIn, null);
    assert.equal(models[0]?.priceOut, null);
    assert.equal(models[0]?.free, false);
    assert.equal(models[0]?.classification, "unclassified");
    assert.equal(models[0]?.local, false);

    mockFetch(() => jsonResponse({ error: "unauthorized" }, 401));
    await assert.rejects(
      () =>
        listModels("nvidia", {
          kind: "nvidia",
          baseUrl: DEFAULT_BASE_URLS.nvidia,
          apiKey: "nvapi-abcdefghijklmnopqrstuvwxyz12",
        }),
      (err: unknown) => {
        assert.ok(err instanceof ApiError);
        assert.equal(err.code, ErrorCodes.PROVIDER_ERROR);
        assert.equal(err.status, 502);
        return true;
      },
    );
  });
});

describe("listModels experiential", () => {
  test("parses ids and sends Bearer", async () => {
    let authorization: string | null = null;
    let requested = "";
    mockFetch((url, init) => {
      requested = url;
      authorization = new Headers(init?.headers).get("authorization");
      return jsonResponse({
        data: [
          { id: "exp/world-v1", pricing: { prompt: "0", completion: "0" } },
          { name: "exp/world-v2", pricing: { input: 0.1, output: 0.2 } },
        ],
      });
    });
    const models = await listModels("experiential", {
      kind: "experiential",
      baseUrl: DEFAULT_BASE_URLS.experiential,
      apiKey: "xpl_not-a-real-key-abcdefgh",
    });
    assert.equal(requested, `${DEFAULT_BASE_URLS.experiential}/models`);
    assert.equal(authorization, "Bearer xpl_not-a-real-key-abcdefgh");
    assert.deepEqual(
      models.map((row) => row.model),
      ["exp/world-v1", "exp/world-v2"],
    );
    assert.equal(models[0]?.free, true);
    assert.equal(models[0]?.classification, "verified_free");
    assert.equal(models[1]?.classification, "unclassified");
    assert.equal(models[1]?.priceIn, 0.1);
  });
});

describe("testAccount", () => {
  test("openrouter uses /key when possible and never includes the key in detail", async () => {
    const apiKey = "sk-or-v1-abcdefghijklmnopqrstuvwxyz123456";
    const urls: string[] = [];
    mockFetch((url, init) => {
      urls.push(url);
      const headers = new Headers(init?.headers);
      if (url.endsWith("/key")) {
        assert.equal(headers.get("authorization"), `Bearer ${apiKey}`);
        return jsonResponse({
          data: { label: "default", is_free_tier: true, limit_remaining: 9, usage: 1 },
        });
      }
      if (url.endsWith("/models")) {
        return jsonResponse({
          data: [{ id: "openrouter/free", pricing: { prompt: "0", completion: "0" } }],
        });
      }
      throw new Error(`unexpected ${url}`);
    });
    const result = await testAccount("openrouter", {
      kind: "openrouter",
      baseUrl: DEFAULT_BASE_URLS.openrouter,
      apiKey,
    });
    assert.equal(result.ok, true);
    assert.ok(urls.some((url) => url.endsWith("/key")));
    assert.match(result.detail, /OpenRouter key ok/i);
    assert.ok(!result.detail.includes(apiKey));
    assert.ok(!JSON.stringify(result).includes(apiKey));
  });

  test("a model list that anyone can read is no proof that a key works", async () => {
    const list = { data: [{ id: "a/b", pricing: { prompt: "0", completion: "0" } }] };
    const check = async (kind: string, keyStatus: number) => {
      mockFetch((url) => (url.endsWith("/key") ? jsonResponse({}, keyStatus) : jsonResponse(list)));
      return (await testAccount(kind, { kind, baseUrl: DEFAULT_BASE_URLS[kind], apiKey: "made-up" })).key;
    };
    assert.equal(await check("openrouter", 401), "refused");
    assert.equal(await check("openrouter", 500), "unknown");
    assert.equal(await check("openrouter", 200), "accepted");
    assert.equal(await check("nvidia", 200), "unknown");
    assert.equal(await check("deepseek", 200), "accepted");
    mockFetch(() => jsonResponse({}, 401));
    assert.equal(await keyState("nvidia", { kind: "nvidia", baseUrl: DEFAULT_BASE_URLS.nvidia, apiKey: "made-up" }), "refused");
    assert.equal((await testAccount("deepseek", { kind: "deepseek", baseUrl: DEFAULT_BASE_URLS.deepseek, apiKey: "made-up" })).key, "refused");
  });

  test("nvidia failure detail is redacted if the error text contains nvapi-abc...", async () => {
    const leaked = "nvapi-abcdefghijklmnopqrstuvwxyz123456";
    mockFetch(() => jsonResponse({ error: `invalid key ${leaked}` }, 401));
    const result = await testAccount("nvidia", {
      kind: "nvidia",
      baseUrl: DEFAULT_BASE_URLS.nvidia,
      apiKey: leaked,
    });
    assert.equal(result.ok, false);
    assert.equal(result.modelCount, 0);
    assert.deepEqual(result.models, []);
    assert.ok(!result.detail.includes(leaked));
    assert.ok(!result.detail.includes("nvapi-abcdefghijklmnopqrstuvwxyz"));
    assert.match(result.detail, /\[REDACTED\]/);
  });
});

describe("DEFAULT_BASE_URLS", () => {
  test("experiential is the api.experientiallabs.ai /v1 URL", () => {
    assert.equal(DEFAULT_BASE_URLS.experiential, "https://api.experientiallabs.ai/v1");
  });
});

describe("chat headers", () => {
  test("openrouter sets HTTP-Referer and X-Title; experiential sends Bearer without those", async () => {
    let headers = new Headers();
    mockFetch((_url, init) => {
      headers = new Headers(init?.headers);
      return jsonResponse({ id: "chat", choices: [] });
    });

    await chat(
      "openrouter",
      { kind: "openrouter", baseUrl: DEFAULT_BASE_URLS.openrouter, apiKey: "sk-or-test-key-abcdefghijklmnop" },
      { model: "openrouter/free", messages: [] },
      new AbortController().signal,
    );
    assert.equal(headers.get("HTTP-Referer"), "http://127.0.0.1");
    assert.equal(headers.get("X-Title"), "InfaixCode");
    assert.equal(headers.get("authorization"), "Bearer sk-or-test-key-abcdefghijklmnop");

    await chat(
      "experiential",
      { kind: "experiential", baseUrl: DEFAULT_BASE_URLS.experiential, apiKey: "xpl_abcdefghijklmnop" },
      { model: "exp/world-v1", messages: [] },
      new AbortController().signal,
    );
    assert.equal(headers.get("authorization"), "Bearer xpl_abcdefghijklmnop");
    assert.equal(headers.get("HTTP-Referer"), null);
    assert.equal(headers.get("X-Title"), null);
  });
});

describe("Ollama at another address", () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test("is free and local only on this computer or its own network", async () => {
    globalThis.fetch = (async () => new Response(JSON.stringify({ models: [{ name: "m" }] }), { status: 200 })) as typeof fetch;
    const classify = async (host: string) => (await listModels("ollama", { kind: "ollama", baseUrl: `http://${host}:11434/v1` }))[0];
    for (const host of ["127.0.0.1", "localhost", "[::1]", "192.168.1.20", "10.0.0.5", "172.20.0.2", "nas", "nas.local"]) assert.equal((await classify(host)).classification, "local", host);
    for (const host of ["203.0.113.9", "models.example.com", "172.32.0.1", "10.0.0.5.example.com", "local.evil.example"]) {
      const model = await classify(host);
      assert.deepEqual([model.free, model.priceIn, model.classification], [false, null, "unclassified"], host);
    }
  });
});
