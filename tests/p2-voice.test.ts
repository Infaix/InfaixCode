import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { MODELS, fetchFile, listVoice, readTar, removeVoice } from "../apps/engine/src/voice.ts";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "infaix-voice-"));
const kept = { INFAIX_HOME: process.env.INFAIX_HOME, HF_HOME: process.env.HF_HOME, INFAIX_VOICE_ENGINE: process.env.INFAIX_VOICE_ENGINE };
const data = Buffer.alloc(300_000, 7);
const sha256 = createHash("sha256").update(data).digest("hex");
const asked: Array<string | undefined> = [];
let server: http.Server;
let base = "";

function tar(files: Record<string, string>): Buffer {
  const parts = Object.entries(files).map(([name, text]) => {
    const head = Buffer.alloc(512);
    head.write(name, 0);
    head.write(text.length.toString(8).padStart(11, "0"), 124);
    head.write("0", 156);
    const body = Buffer.alloc(Math.ceil(text.length / 512) * 512);
    body.write(text);
    return Buffer.concat([head, body]);
  });
  return Buffer.concat([...parts, Buffer.alloc(1024)]);
}

describe("speech models", () => {
  before(async () => {
    process.env.INFAIX_HOME = home;
    process.env.HF_HOME = path.join(home, "hf");
    delete process.env.INFAIX_VOICE_ENGINE;
    server = http.createServer((req, res) => {
      asked.push(req.headers.range);
      if (req.url === "/away") return void res.writeHead(302, { location: "https://example.com/model" }).end();
      if (req.url === "/half") {
        res.writeHead(200, { "content-length": data.length });
        res.write(data.subarray(0, 100_000));
        return void setTimeout(() => res.destroy(), 50);
      }
      const from = Number(/bytes=(\d+)-/.exec(req.headers.range ?? "")?.[1] ?? 0);
      res.writeHead(from ? 206 : 200).end(data.subarray(from));
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });
  after(() => {
    server.close();
    for (const [name, value] of Object.entries(kept)) value === undefined ? delete process.env[name] : (process.env[name] = value);
    fs.rmSync(home, { recursive: true, force: true });
  });
  const get = (url: string, file: string, sum = sha256) => fetchFile(base + url, path.join(home, file), { size: data.length, sha256: sum }, () => {}, new AbortController().signal, ["127.0.0.1"]);

  it("goes on where a broken download stopped, and checks the whole", async () => {
    await assert.rejects(get("/half", "m.gguf"));
    assert.equal(fs.statSync(path.join(home, "m.gguf.part")).size, 100_000);
    await get("/all", "m.gguf");
    assert.equal(asked.at(-1), "bytes=100000-");
    assert.ok(fs.readFileSync(path.join(home, "m.gguf")).equals(data) && !fs.existsSync(path.join(home, "m.gguf.part")));
  });

  it("keeps nothing that is not what it should be, and follows no link elsewhere", async () => {
    await assert.rejects(get("/all", "x.gguf", "0".repeat(64)), /not what it should be/);
    await assert.rejects(get("/away", "y.gguf"), /unexpected address: example.com/);
    assert.deepEqual(fs.readdirSync(home).filter((name) => /^[xy]\.gguf/.test(name)), []);
  });

  it("unpacks only plain files into one folder", () => {
    const files = readTar(tar({ "pack/transcribe.dll": "MZ", "pack/licenses/a.txt": "no", "pack/../../evil.dll": "no", "pack/ggml-base.dll": "x".repeat(600), "pack/C:evil": "no" }));
    assert.deepEqual([...files.keys()], ["transcribe.dll", "ggml-base.dll"]);
    assert.equal(files.get("ggml-base.dll")!.length, 600);
  });

  it("finds what another program downloaded, and leaves it alone", () => {
    const model = MODELS[3];
    const dir = path.join(home, "hf/hub", `models--handy-computer--${model.repo}`, "snapshots/abc");
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, model.file);
    fs.writeFileSync(file, "too short");
    assert.equal(listVoice().models[3].path, "", "half a download is no model");
    fs.truncateSync(file, model.size);
    assert.deepEqual([listVoice().models[3].path, listVoice().models[3].mine], [file, false]);
    assert.throws(() => removeVoice(model.id), /another program/);
    assert.ok(fs.existsSync(file));
    assert.throws(() => removeVoice("../../x"), /not on the list/);
  });
});
