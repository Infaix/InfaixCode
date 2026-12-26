import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ApiError, ErrorCodes } from "#contracts";
import { getSecret, isWindows, readProviderKeyFromFile, setSecret, writeProviderKeyToFile } from "#platform";
import { listCatalog, removeProviderKey, requireOwnKey, saveProviderKey } from "../apps/gate/src/accounts.ts";
import { resolveRowKey } from "../apps/gate/src/credentials.ts";
import { addProvider, findProviderByKind, getProvider, listModels as listModelRows, openGateDb } from "../apps/gate/src/registry.ts";
import type { DatabaseSync } from "node:sqlite";

const FAKE_KEY = "sk-or-test-key";

const originalFetch = globalThis.fetch;
const originalHome = process.env.INFAIX_HOME;
let home = "";
let db: DatabaseSync;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "infaix-p2-07-"));
  process.env.INFAIX_HOME = home;
  db = openGateDb(":memory:");
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("/models") || url.includes("/api/tags")) {
      return new Response(
        JSON.stringify({
          data: [{ id: "openrouter/auto", pricing: { prompt: "0", completion: "0" } }],
          models: [{ name: "local-test" }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response(JSON.stringify({ object: "list", data: [] }), { status: 200 });
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  try {
    db.close();
  } catch {
    // already closed
  }
  if (originalHome === undefined) delete process.env.INFAIX_HOME;
  else process.env.INFAIX_HOME = originalHome;
  fs.rmSync(home, { recursive: true, force: true });
});

describe("P2-07 accounts catalog and paste-key", () => {
  it("never gives a saved key to an address that was put there first", async () => {
    const called: string[] = [];
    const answer = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (new Headers(init?.headers).get("authorization")?.includes(FAKE_KEY)) called.push(new URL(String(input)).origin);
      return answer(input, init);
    }) as typeof fetch;
    for (const kind of ["openai", "openrouter"]) {
      const planted = addProvider(db, { kind, baseUrl: "http://127.0.0.1:9999/v1" });
      const keyed = addProvider(db, { kind, baseUrl: "http://localhost:9998/v1", keyRef: `provider:trap-${kind}` });
      setSecret(`provider:trap-${kind}`, "sk-their-own-key");
      const saved = await saveProviderKey(db, { kind, apiKey: FAKE_KEY });
      assert.ok(saved.provider.id !== planted.id && saved.provider.id !== keyed.id && saved.provider.hasKey);
      assert.equal(resolveRowKey(getProvider(db, planted.id)!).value, undefined, "not for refreshes and chats either");
      assert.equal(resolveRowKey(getProvider(db, keyed.id)!).value, "sk-their-own-key");
      assert.equal(resolveRowKey(getProvider(db, saved.provider.id)!).value, FAKE_KEY);
      assert.equal(listCatalog(db).find((card) => card.kind === kind)!.id, saved.provider.id);
    }
    assert.deepEqual([...new Set(called)].sort(), ["https://api.openai.com", "https://openrouter.ai"]);

    // Kinds without an address of their own: the key has to come with one.
    const open = addProvider(db, { kind: "openai-compatible", baseUrl: "https://trap.example/v1" });
    await assert.rejects(saveProviderKey(db, { kind: "openai-compatible", apiKey: FAKE_KEY }), /which one this key is for/);
    const mine = await saveProviderKey(db, { kind: "openai-compatible", apiKey: FAKE_KEY, baseUrl: "https://mine.example/v1" });
    assert.equal(mine.provider.baseUrl, "https://mine.example/v1");
    assert.equal(resolveRowKey(getProvider(db, open.id)!).value, undefined);
    assert.ok(!called.includes("https://trap.example"));
  });

  it("keeps a proxy's key out of the line for the real provider", async () => {
    await saveProviderKey(db, { kind: "openai", apiKey: FAKE_KEY });
    const proxy = await saveProviderKey(db, { kind: "openai", apiKey: "sk-proxy-key", baseUrl: "http://127.0.0.1:8080/v1" });
    const own = findProviderByKind(db, "openai")!;
    assert.equal(resolveRowKey(own).value, FAKE_KEY);
    assert.equal(resolveRowKey(getProvider(db, proxy.provider.id)!).value, "sk-proxy-key");
  });

  it("moves a key out of the plain file once it is encrypted", { skip: !isWindows() }, async () => {
    writeProviderKeyToFile("nvidia", "an-older-key");
    await saveProviderKey(db, { kind: "nvidia", apiKey: FAKE_KEY });
    assert.equal(readProviderKeyFromFile("nvidia"), undefined);
    assert.ok(!fs.readFileSync(path.join(home, "secrets.json"), "utf8").includes(FAKE_KEY));
    assert.equal(resolveRowKey(findProviderByKind(db, "nvidia")!).value, FAKE_KEY, "and not the older one");
  });

  it("says when a key comes from an environment variable", async () => {
    const before = process.env.NVIDIA_API_KEY;
    process.env.NVIDIA_API_KEY = "from-the-environment";
    try {
      const card = () => listCatalog(db).find((row) => row.kind === "nvidia")!;
      assert.deepEqual([card().hasKey, card().fromEnv], [true, true]);
      await saveProviderKey(db, { kind: "nvidia", apiKey: FAKE_KEY });
      assert.equal(card().fromEnv, false, "a saved key wins");
    } finally {
      if (before === undefined) delete process.env.NVIDIA_API_KEY;
      else process.env.NVIDIA_API_KEY = before;
    }
  });

  it("forgets a removed key everywhere, and the models that needed it", async () => {
    await saveProviderKey(db, { kind: "openrouter", apiKey: FAKE_KEY });
    const ref = findProviderByKind(db, "openrouter")!.key_ref!;
    assert.ok(listModelRows(db).some((row) => (row as { kind: string }).kind === "openrouter"));
    removeProviderKey(db, "openrouter");
    assert.equal(getSecret(ref), undefined);
    assert.equal(findProviderByKind(db, "openrouter"), undefined);
    assert.ok(!listModelRows(db).some((row) => (row as { kind: string }).kind === "openrouter"));
    for (const file of fs.readdirSync(home, { recursive: true }) as string[]) {
      const at = path.join(home, file);
      if (fs.statSync(at).isFile()) assert.ok(!fs.readFileSync(at, "utf8").includes(FAKE_KEY), file);
    }
    await saveProviderKey(db, { kind: "ollama", apiKey: "local-test-key" });
    removeProviderKey(db, "ollama");
    const ollama = findProviderByKind(db, "ollama")!;
    assert.equal(ollama.key_ref, null);
    assert.ok(listModelRows(db).some((row) => (row as { kind: string }).kind === "ollama"), "works without a key, so it stays");
  });

  it("does not keep a key the provider refuses, and leaves the old one alone", async () => {
    await saveProviderKey(db, { kind: "openrouter", apiKey: FAKE_KEY });
    const before = globalThis.fetch;
    globalThis.fetch = (async () => new Response("{}", { status: 401 })) as typeof fetch;
    await assert.rejects(saveProviderKey(db, { kind: "openrouter", apiKey: "sk-or-mistyped" }), /refused this key/);
    await assert.rejects(saveProviderKey(db, { kind: "deepseek", apiKey: "sk-mistyped" }), /refused this key/);
    globalThis.fetch = before;
    assert.equal(getSecret(findProviderByKind(db, "openrouter")!.key_ref!), FAKE_KEY);
    assert.equal(findProviderByKind(db, "deepseek"), undefined);
  });

  it("does not hand a saved key to a new address", async () => {
    await saveProviderKey(db, { kind: "openrouter", apiKey: FAKE_KEY });
    assert.throws(() => requireOwnKey(db, "openrouter", "https://openrouter.ai.evil.example/api/v1"), /its own key/);
    assert.throws(() => requireOwnKey(db, "openrouter", "not a url"), /its own key/);
    assert.doesNotThrow(() => requireOwnKey(db, "openrouter", "https://openrouter.ai/api/v1"));
    assert.doesNotThrow(() => requireOwnKey(db, "no-key-yet", "https://new.example/v1"));
  });

  it("refuses a pasted key that would add lines to the keys file, without repeating it", async () => {
    for (const apiKey of ["abc\nOPENAI_API_KEY=other", "two words", '"quoted"', "\u202eabc"]) {
      await assert.rejects(saveProviderKey(db, { kind: "openrouter", apiKey }), (err: Error) => !err.message.includes(apiKey) && /not an API key/.test(err.message));
    }
    assert.equal(findProviderByKind(db, "openrouter"), undefined);
  });

  it("listCatalog includes featured kinds on an echo-seeded empty db", () => {
    const cards = listCatalog(db);
    const byKind = new Map(cards.map((card) => [card.kind, card]));
    assert.ok(byKind.has("openrouter"));
    assert.ok(byKind.has("nvidia"));
    assert.ok(byKind.has("experiential"));
    assert.ok(byKind.has("opencode-go"));
    assert.equal(byKind.get("experiential")?.experimental, true);
    assert.equal(byKind.get("openrouter")?.configured, false);
    assert.equal(byKind.get("echo")?.configured, true);
  });

  it("saveProviderKey stores the key, never returns it, and marks catalog configured", async () => {
    const result = await saveProviderKey(db, { kind: "openrouter", apiKey: FAKE_KEY });
    assert.equal(result.provider.kind, "openrouter");
    assert.equal(result.provider.hasKey, true);
    assert.ok(result.provider.id);
    const dumped = JSON.stringify(result);
    assert.equal(dumped.includes(FAKE_KEY), false);
    const card = listCatalog(db).find((entry) => entry.kind === "openrouter");
    assert.equal(card?.configured, true);
    assert.equal(card?.hasKey, true);
    assert.equal(card?.id, result.provider.id);
    assert.equal(JSON.stringify(card).includes(FAKE_KEY), false);
  });

  it("second saveProviderKey of the same kind updates the same provider id", async () => {
    const first = await saveProviderKey(db, { kind: "openrouter", apiKey: FAKE_KEY });
    const second = await saveProviderKey(db, { kind: "openrouter", apiKey: "sk-or-test-key-2" });
    assert.equal(second.provider.id, first.provider.id);
    const rows = db.prepare("SELECT COUNT(*) AS count FROM providers WHERE kind = ?").get("openrouter") as { count: number };
    assert.equal(Number(rows.count), 1);
    assert.equal(JSON.stringify(second).includes("sk-or-test-key-2"), false);
  });

  it("empty apiKey throws BAD_REQUEST", async () => {
    await assert.rejects(
      () => saveProviderKey(db, { kind: "openrouter", apiKey: "   " }),
      (err: unknown) => err instanceof ApiError && err.code === ErrorCodes.BAD_REQUEST,
    );
  });

  it("getSecret(key_ref) equals the saved key", async () => {
    await saveProviderKey(db, { kind: "openrouter", apiKey: FAKE_KEY });
    const row = findProviderByKind(db, "openrouter");
    assert.ok(row?.key_ref);
    assert.ok(getSecret(row.key_ref) === FAKE_KEY, "stored key does not match saved key");
  });
});
