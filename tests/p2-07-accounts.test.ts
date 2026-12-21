import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ApiError, ErrorCodes } from "#contracts";
import { getSecret } from "#platform";
import { listCatalog, saveProviderKey } from "../apps/gate/src/accounts.ts";
import { findProviderByKind, openGateDb } from "../apps/gate/src/registry.ts";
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
