import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { AutoSync, staleProviders } from "../apps/gate/src/autosync.ts";
import { listModels } from "../apps/gate/src/providers.ts";
import { addProvider, openGateDb, upsertModels } from "../apps/gate/src/registry.ts";

const HOUR = 3_600_000;
const model = { model: "m", priceIn: 0, priceOut: 0, free: true, classification: "verified_free", local: false };

describe("automatic model sync", () => {
  it("never sends a DeepSeek key to another host", async () => {
    await assert.rejects(listModels("deepseek", { kind: "deepseek", baseUrl: "http://127.0.0.1:9", apiKey: "k" }), /only sent to/);
  });

  it("picks providers without models or with old ones, never the echo demo", () => {
    const db = openGateDb(":memory:");
    const fresh = addProvider(db, { kind: "openrouter", baseUrl: "https://a.example" });
    const empty = addProvider(db, { kind: "nvidia", baseUrl: "https://b.example" });
    upsertModels(db, fresh.id, [model]);
    assert.deepEqual(staleProviders(db), [empty.id]);
    assert.deepEqual(staleProviders(db, Date.now() + 7 * HOUR), [fresh.id, empty.id]);
  });

  it("syncs what is stale, survives a failing provider, and waits longer after each failure", async () => {
    const db = openGateDb(":memory:");
    const good = addProvider(db, { kind: "openrouter", baseUrl: "https://a.example" });
    const bad = addProvider(db, { kind: "nvidia", baseUrl: "https://b.example" });
    const asked: string[] = [];
    const lines: string[] = [];
    const sync = new AutoSync(
      db,
      async (id) => {
        asked.push(id);
        if (id === bad.id) throw new Error("401 for key sk-abcdefghijklmnopqrstuvwx");
        return upsertModels(db, id, [model]);
      },
      (line) => lines.push(line),
    );
    const now = Date.now();
    await sync.check(now);
    assert.deepEqual(asked, [good.id, bad.id]);
    await sync.check(now + 0.25 * HOUR);
    assert.equal(asked.length, 2, "fresh or recently failed providers are left alone");
    await sync.check(now + 0.6 * HOUR);
    assert.deepEqual(asked.slice(2), [bad.id]);
    await sync.check(now + 1.2 * HOUR);
    assert.equal(asked.length, 3, "the second failure waits an hour");
    assert.ok(!lines.join().includes("sk-abc"), "keys never reach the log");
  });
});
