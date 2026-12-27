// Pictures in chat requests: checked, passed on unchanged, refused for models that cannot see, and kept out of the price.
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ChildProcess } from "node:child_process";
import { spawnNode, waitFor } from "../packages/platform/src/process.ts";
import { checkPictures, MAX_PICTURES, MAX_PICTURE_BYTES } from "../apps/gate/src/pictures.ts";
import { chat, deepseekBody, listModels, ollamaSees, openaiBody } from "../apps/gate/src/providers.ts";
import { lmSees } from "../apps/gate/src/local.ts";
import { addProvider, listModels as listModelRows, openGateDb, upsertModels } from "../apps/gate/src/registry.ts";
import { freePort, stopChild } from "./helpers.ts";

/** A real 1x1 PNG. */
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
const picture = `data:image/png;base64,${PNG}`;
const PNG_HEADER = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
/** A PNG-looking picture of the given decoded size: its bytes after the header are zeros. */
function bigPicture(bytes: number): string {
  const buffer = Buffer.alloc(bytes);
  PNG_HEADER.copy(buffer);
  return `data:image/png;base64,${buffer.toString("base64")}`;
}
const text = (value: string) => ({ type: "text", text: value });
const part = (url: string) => ({ type: "image_url", image_url: { url } });
const user = (...parts: unknown[]) => ({ role: "user", content: parts });
const signal = () => new AbortController().signal;

// ---------- the checks, in process ----------

describe("picture checks", () => {
  it("accepts PNG, JPEG, WebP and GIF data, and counts their size", () => {
    const jpeg = `data:image/jpeg;base64,${Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10]).toString("base64")}`;
    const gif = `data:image/gif;base64,${Buffer.from("GIF89a\u0001\u0000").toString("base64")}`;
    const webp = `data:image/webp;base64,${Buffer.from("RIFF\u0004\u0000\u0000\u0000WEBPVP8 ", "latin1").toString("base64")}`;
    const messages = [{ role: "system", content: "plain" }, user(text("look"), part(picture), part(jpeg), part(gif), part(webp)), { role: "assistant", content: null }];
    assert.deepEqual(checkPictures(messages), { count: 4, chars: picture.length + jpeg.length + gif.length + webp.length });
  });

  it("counts nothing for text-only messages and for no messages", () => {
    assert.deepEqual(checkPictures([{ role: "user", content: "hi" }, user(text("there"))]), { count: 0, chars: 0 });
    assert.deepEqual(checkPictures(undefined), { count: 0, chars: 0 });
  });

  it("refuses web addresses, other types and fake or damaged data", () => {
    const refused = (url: string, why: RegExp) => assert.throws(() => checkPictures([user(part(url))]), why);
    refused("https://example.com/cat.png", /as data/);
    refused("file:///etc/passwd", /as data/);
    refused(`data:image/svg+xml;base64,${PNG}`, /PNG, JPEG, WebP or GIF/);
    refused(`data:image/png;charset=utf-8;base64,${PNG}`, /PNG, JPEG, WebP or GIF/);
    refused("data:image/png;base64,AAA!", /not valid base64/);
    refused("data:image/png;base64,AAAA=A==", /not valid base64/);
    refused("data:image/png;base64,iVBORw0K", /do not match/);
    refused(`data:image/png;base64,${Buffer.from("hello, this is a text file").toString("base64")}`, /do not match/);
    refused(`data:image/jpeg;base64,${PNG}`, /do not match/);
  });

  it("refuses a picture over 5 MB, too many pictures, and more than 20 MB together", () => {
    assert.throws(() => checkPictures([user(part(bigPicture(MAX_PICTURE_BYTES + 1)))]), /larger than 5 MB/);
    const nine = Array.from({ length: MAX_PICTURES + 1 }, () => part(picture));
    assert.throws(() => checkPictures([user(...nine)]), /at most 8 pictures/);
    // Five pictures of 4.5 MB each: every one is allowed, the total is not.
    const five = Array.from({ length: 5 }, () => part(bigPicture(4.5 * 1024 * 1024)));
    assert.throws(() => checkPictures([user(...five)]), /together are larger than 20 MB/);
  });

  it("accepts eight pictures of 2.5 MB, which is exactly 20 MB", () => {
    const eight = Array.from({ length: MAX_PICTURES }, () => part(bigPicture(2.5 * 1024 * 1024)));
    assert.equal(checkPictures([user(...eight)]).count, MAX_PICTURES);
  });

  it("refuses content that is neither text nor a list of text and picture parts", () => {
    assert.throws(() => checkPictures([{ role: "user", content: 42 }]), /text or a list/);
    assert.throws(() => checkPictures([user({ type: "audio", audio: "x" })]), /text or image_url/);
    assert.throws(() => checkPictures([user({ type: "image_url", image_url: "data:image/png;base64,x" })]), /url/);
  });

  it("counts the picture's characters, so the estimate can leave them out", () => {
    assert.equal(checkPictures([user(text("look"), part(picture))]).chars, picture.length);
  });
});

describe("what each provider sees and sends", () => {
  it("reads vision from Ollama's capabilities and LM Studio's rows", () => {
    assert.equal(ollamaSees({ capabilities: ["completion", "vision"] }), true);
    assert.equal(ollamaSees({ capabilities: ["completion"] }), false);
    assert.equal(ollamaSees({}), undefined);
    assert.equal(lmSees({ key: "a", type: "vlm" }), true);
    assert.equal(lmSees({ key: "a", type: "llm", capabilities: { vision: true } }), true);
    assert.equal(lmSees({ key: "a", type: "llm", capabilities: { vision: false } }), false);
    assert.equal(lmSees({ key: "a", type: "llm" }), undefined);
  });

  it("passes the parts through DeepSeek and OpenAI bodies unchanged", () => {
    const messages = [user(text("a"), part(picture))];
    assert.deepEqual(deepseekBody({ model: "deepseek-chat", messages }).messages, messages);
    assert.deepEqual(openaiBody({ model: "gpt-4o", messages, max_tokens: 5 }).messages, messages);
  });

  it("answers the echo model with its text and a count of its pictures", async () => {
    const reply = await chat("echo", { kind: "echo", baseUrl: "" }, { messages: [user(text("what is this?"), part(picture), part(picture))] }, signal());
    const content = (reply.json.choices as Array<{ message: { content: string } }>)[0].message.content;
    assert.match(content, /what is this\?/);
    assert.match(content, /\[2 pictures\]/);
  });

  it("saves what a sync says about seeing, and reads it back as yes, no or unknown", () => {
    const db = openGateDb(":memory:");
    const provider = addProvider(db, { kind: "ollama", baseUrl: "http://127.0.0.1:1/v1" });
    const base = { priceIn: null, priceOut: null, free: false, classification: "unclassified", local: false };
    upsertModels(db, provider.id, [
      { ...base, model: "yes", sees: true },
      { ...base, model: "no", sees: false },
      { ...base, model: "unknown" },
    ]);
    // The database also holds the seeded echo model, which is not part of this sync.
    const sees = Object.fromEntries(listModelRows(db).filter((row) => row.provider_id === provider.id).map((row) => [row.model, row.sees]));
    assert.deepEqual(sees, { yes: 1, no: 0, unknown: null });
  });

  it("gives a database from before the column the column, and asks for a new sync", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ix-pictures-db-"));
    try {
      const file = path.join(dir, "gate.db");
      const old = openGateDb(file);
      const provider = addProvider(old, { kind: "openrouter", baseUrl: "https://openrouter.ai/api/v1" });
      upsertModels(old, provider.id, [{ model: "a/b", priceIn: null, priceOut: null, free: false, classification: "unclassified", local: false }]);
      old.exec("ALTER TABLE models DROP COLUMN sees");
      old.close();
      const db = openGateDb(file);
      const columns = (db.prepare("PRAGMA table_info(models)").all() as Array<{ name: string }>).map((column) => column.name);
      assert.ok(columns.includes("sees"));
      const row = listModelRows(db).find((one) => one.model === "a/b");
      assert.equal(row?.sees, null);
      assert.equal(row?.updated_at, null, "an old row is stale, so the next sync fills it in");
      db.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("lists Ollama and OpenRouter models with what they say about pictures", async () => {
    const fake = await fakeProvider();
    try {
      const ollama = await listModels("ollama", { kind: "ollama", baseUrl: `${fake.url}/v1` });
      assert.deepEqual(ollama.map((row) => [row.model, row.sees]), [["vis", true], ["blind", false]]);
      const openrouter = await listModels("openrouter", { kind: "openrouter", baseUrl: `${fake.url}/v1`, apiKey: "sk-not-real" });
      assert.deepEqual(openrouter.map((row) => [row.model, row.sees]), [["pay/vision", true], ["pay/text", false], ["pay/old", undefined]]);
    } finally {
      await fake.close();
    }
  });
});

// ---------- the gate process, against a fake provider ----------

interface Fake {
  url: string;
  bodies: any[];
  close(): Promise<void>;
}

/** Answers like Ollama and OpenRouter: model lists, Ollama's capabilities, and a short chat reply. */
function fakeProvider(): Promise<Fake> {
  const bodies: any[] = [];
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      const json = (value: unknown) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(value));
      const url = req.url ?? "";
      if (url === "/api/tags") return json({ models: [{ name: "vis" }, { name: "blind" }] });
      if (url === "/api/show") {
        const model = (JSON.parse(raw || "{}") as { model?: string }).model;
        return json({ capabilities: model === "vis" ? ["completion", "vision"] : ["completion"] });
      }
      if (url === "/v1/models") {
        return json({
          data: [
            { id: "pay/vision", pricing: { prompt: "0.000001", completion: "0.000001" }, architecture: { input_modalities: ["text", "image"] } },
            { id: "pay/text", pricing: { prompt: "0.000001", completion: "0.000001" }, architecture: { input_modalities: ["text"] } },
            { id: "pay/old", pricing: { prompt: "0.000001", completion: "0.000001" } },
          ],
        });
      }
      if (url === "/v1/chat/completions") {
        bodies.push(JSON.parse(raw));
        return json({ choices: [{ index: 0, message: { role: "assistant", content: "seen" }, finish_reason: "stop" }], usage: { prompt_tokens: 3, completion_tokens: 1 } });
      }
      res.writeHead(404).end("{}");
    });
  });
  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number };
      resolve({
        url: `http://127.0.0.1:${port}`,
        bodies,
        close: () => new Promise<void>((done) => { server.closeAllConnections(); server.close(() => done()); }),
      });
    }),
  );
}

let home = "";
let fake: Fake;
let gate: ChildProcess;
let base = "";
let admin = "";
let token = "";

const post = (route: string, auth: string, body: unknown) =>
  fetch(`${base}${route}`, { method: "POST", headers: { authorization: `Bearer ${auth}`, "content-type": "application/json" }, body: JSON.stringify(body) });
const chatWith = (model: string, messages: unknown[]) => post("/v1/chat/completions", token, { model, messages, stream: false });
const dbFile = () => path.join(home, "gate.db");
/** Reads the gate's database while it runs. Only for counting rows. */
function countRows(sql: string): number {
  const db = openGateDb(dbFile());
  try {
    return (db.prepare(sql).get() as { n: number }).n;
  } finally {
    db.close();
  }
}

before(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "ix-pictures-"));
  // Paid use is allowed by this policy, with caps well above what the test spends.
  fs.writeFileSync(path.join(home, "policy.json"), JSON.stringify({ allowPaid: true, maxUsdPerSession: 1, maxUsdPerDay: 1 }));
  fake = await fakeProvider();
  // The key of a provider at an address that is not its own is kept with it: here a test entry in the home folder.
  fs.writeFileSync(path.join(home, "secrets.json"), JSON.stringify({ "provider:test-router": "sk-test-not-real" }));
  const { PATH, Path, SystemRoot, TEMP, TMP, HOME, USERPROFILE } = process.env;
  gate = spawnNode(fileURLToPath(new URL("../apps/gate/src/main.ts", import.meta.url)), {
    env: {
      PATH, Path, SystemRoot, TEMP, TMP, HOME, USERPROFILE, INFAIX_HOME: home, INFAIX_GATE_PORT: await freePort(),
    },
    stdio: ["ignore", "ignore", "inherit"],
  });
  assert.ok(await waitFor(() => fs.existsSync(path.join(home, "run", "gate.json")), 15_000, 50));
  base = `http://127.0.0.1:${JSON.parse(fs.readFileSync(path.join(home, "run", "gate.json"), "utf8")).port}`;
  const files = [home, path.join(home, "run")].flatMap((dir) => fs.readdirSync(dir).map((name) => path.join(dir, name)));
  admin = JSON.parse(fs.readFileSync(files.find((file) => /admin/.test(path.basename(file)))!, "utf8")).token;
  await post("/admin/providers", admin, { kind: "ollama", baseUrl: `${fake.url}/v1` });
  // Paid use needs a model the user has approved. The provider and its listed models are written straight to the database,
  // as a sync would, so the fake address can stand in for openrouter.ai without the key check of the admin route.
  const db = openGateDb(dbFile());
  const router = addProvider(db, { kind: "openrouter", baseUrl: `${fake.url}/v1`, keyRef: "provider:test-router" });
  upsertModels(db, router.id, await listModels("openrouter", { kind: "openrouter", baseUrl: `${fake.url}/v1`, apiKey: "sk-test-not-real" }));
  db.prepare("UPDATE models SET classification = 'paid' WHERE model = 'pay/vision'").run();
  db.close();
  assert.equal((await post("/admin/grants", admin, { routes: [{ provider: "openrouter", model: "pay/vision" }], maxUsd: 0.03 })).status, 201);
  token = ((await (await post("/admin/routes", admin, { sessionId: "s1", model: "ollama/vis" })).json()) as any).token;
});

after(async () => {
  await fake.close();
  await stopChild(gate);
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
});

describe("pictures over the gate", { timeout: 60_000 }, () => {
  it("lists what each model sees, and echo sees", async () => {
    const rows = (await (await fetch(`${base}/admin/models`, { headers: { authorization: `Bearer ${admin}` } })).json()) as Array<{ model: string; kind: string; sees: boolean | null }>;
    const seen = Object.fromEntries(rows.map((row) => [`${row.kind}/${row.model}`, row.sees]));
    assert.equal(seen["ollama/vis"], true);
    assert.equal(seen["ollama/blind"], false);
    assert.equal(seen["openrouter/pay/vision"], true);
    assert.equal(seen["openrouter/pay/text"], false);
    assert.equal(seen["openrouter/pay/old"], null);
    assert.equal(seen["echo/echo"], true);
  });

  it("passes the picture to the provider unchanged", async () => {
    const before = fake.bodies.length;
    const parts = [text("what is it?"), part(picture)];
    const response = await chatWith("ollama/vis", [user(...parts)]);
    assert.equal(response.status, 200);
    assert.equal(fake.bodies.length, before + 1);
    assert.deepEqual(fake.bodies.at(-1).messages, [{ role: "user", content: parts }]);
  });

  it("prices a picture by its allowance, so a small grant still pays for a big one", async () => {
    // 1 MB of picture is about 1.3 million characters: priced by its text it would need far more than the $0.03 grant.
    const big = bigPicture(1024 * 1024);
    const response = await chatWith("openrouter/pay/vision", [user(text("describe"), part(big))]);
    assert.equal(response.status, 200, await response.clone().text());
    assert.equal(fake.bodies.at(-1).messages[0].content[1].image_url.url, big);
  });

  it("refuses a model that cannot see, before anything is sent or reserved", async () => {
    const sentBefore = fake.bodies.length;
    const reservationsBefore = countRows("SELECT COUNT(*) AS n FROM reservations");
    const response = await chatWith("ollama/blind", [user(text("look"), part(picture))]);
    const body = (await response.json()) as any;
    assert.equal(response.status, 400);
    assert.equal(body.error.message, "ollama/blind cannot see pictures.");
    assert.equal(body.error.details.why, "no_pictures");
    assert.equal(fake.bodies.length, sentBefore, "nothing was sent");
    assert.equal(countRows("SELECT COUNT(*) AS n FROM reservations"), reservationsBefore, "nothing was reserved");
  });

  it("refuses the text-only model the same way", async () => {
    const response = await chatWith("openrouter/pay/text", [user(part(picture))]);
    assert.equal(response.status, 400);
    assert.equal(((await response.json()) as any).error.details.why, "no_pictures");
  });

  it("refuses a web address, a fake picture, a picture over 5 MB and a ninth picture", async () => {
    const sentBefore = fake.bodies.length;
    const cases: Array<[string, unknown[], RegExp]> = [
      ["a web address", [user(part("https://example.com/cat.png"))], /as data/],
      ["a text file", [user(part(`data:image/png;base64,${Buffer.from("not a picture at all").toString("base64")}`))], /do not match/],
      ["a picture over 5 MB", [user(part(bigPicture(MAX_PICTURE_BYTES + 1)))], /larger than 5 MB/],
      ["nine pictures", [user(...Array.from({ length: MAX_PICTURES + 1 }, () => part(picture)))], /at most 8 pictures/],
    ];
    for (const [label, messages, why] of cases) {
      const response = await chatWith("ollama/vis", messages);
      const body = (await response.json()) as any;
      assert.equal(response.status, 400, label);
      assert.match(body.error.message, why, label);
    }
    assert.equal(fake.bodies.length, sentBefore, "none of them was sent");
  });

  it("takes eight pictures of 2.5 MB each, which is 20 MB, in one request", async () => {
    const eight = Array.from({ length: MAX_PICTURES }, () => part(bigPicture(2.5 * 1024 * 1024)));
    const response = await chatWith("ollama/vis", [user(...eight)]);
    assert.equal(response.status, 200, await response.clone().text());
    assert.equal(fake.bodies.at(-1).messages[0].content.length, MAX_PICTURES);
  });

  it("answers the echo model with its text and a count of pictures", async () => {
    const response = await chatWith("echo", [user(text("hello"), part(picture), part(picture))]);
    assert.equal(response.status, 200);
    const content = ((await response.json()) as any).choices[0].message.content as string;
    assert.match(content, /hello/);
    assert.match(content, /\[2 pictures\]/);
  });
});
