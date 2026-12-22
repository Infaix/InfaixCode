import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { IdempotencyKeys } from "../apps/engine/src/idempotency.ts";

describe("Idempotency-Key", () => {
  let base = "";
  let runs = 0;
  const keys = new IdempotencyKeys();
  const server = http.createServer(async (req, res) => {
    let raw: Promise<string> | undefined;
    const readRaw = () => (raw ??= (async () => { let text = ""; for await (const chunk of req) text += chunk; return text; })());
    try {
      if (await keys.replay(req, res, req.url!, readRaw)) return;
      runs++;
      const { fail } = JSON.parse(await readRaw());
      await new Promise((resolve) => setTimeout(resolve, 30));
      res.writeHead(fail ? 500 : 202);
      res.end(JSON.stringify({ run: runs }));
    } catch (err) {
      res.writeHead((err as { status?: number }).status ?? 500);
      res.end("{}");
    }
  });
  const post = async (key: string, body: object, path = "/a") => {
    const response = await fetch(base + path, { method: "POST", headers: { "idempotency-key": key }, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() as { run?: number } };
  };
  before(async () => {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(() => server.close());

  it("runs a repeated request once, also when both arrive together", async () => {
    const [first, second] = await Promise.all([post("k1", { text: "hi" }), post("k1", { text: "hi" })]);
    assert.deepEqual(first, second);
    assert.deepEqual(await post("k1", { text: "hi" }), first);
    assert.equal(runs, 1);
    assert.equal((await post("k1", { text: "hi" }, "/b")).body.run, 2, "another path is another request");
  });

  it("refuses a key reused for something else, and forgets failures", async () => {
    assert.equal((await post("k1", { text: "other" })).status, 422);
    const before = runs;
    assert.equal((await post("k2", { fail: true })).status, 500);
    assert.equal((await post("k2", { fail: false })).status, 202);
    assert.equal(runs, before + 2);
  });
});
