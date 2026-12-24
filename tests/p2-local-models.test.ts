// Models on this computer: stand-ins that answer as the docs of LM Studio and Ollama say. Nothing is downloaded.
import { after, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { Server } from "node:http";
import { PICKS, ROOM, appEnv, download, isVariant, localRoom, localView, lookUp, readRepo, readyLocal, stopDownload } from "../apps/gate/src/local.ts";
import { evaluateEligibility } from "../apps/gate/src/eligibility.ts";
import { isLocalProvider, listModels } from "../apps/gate/src/providers.ts";
import { addProvider, listProviders, openGateDb } from "../apps/gate/src/registry.ts";
import { compactMessages } from "../packages/runtime/src/index.ts";
import { waitFor } from "../packages/platform/src/process.ts";

const GB = 1e9;
let server: Server;
let at = "";
let calls: Array<{ url: string; body: any }> = [];
let loaded: Record<string, Array<{ id: string; config: { context_length: number } }>> = {};
let loadFails = false;
let ollama: Record<string, { parameters?: string; max: number; at?: string; remote_host?: string }> = {};
let running: any[] = [];
let pull: (res: import("node:http").ServerResponse) => void = (res) => void res.end();
const lm = () => ({ kind: "lmstudio", baseUrl: `${at}/v1` });
const ol = () => ({ kind: "ollama", baseUrl: `${at}/v1` });
const go = new AbortController().signal;

describe("starting an app", () => {
  it("hands it no token or key of ours, and keeps what it needs", () => {
    const kept = { Path: "p", USERPROFILE: "u", ProgramData: "d", OLLAMA_MODELS: "m", CUDA_VISIBLE_DEVICES: "0", HTTPS_PROXY: "h" };
    const secret = { INFAIX_GATE_ADMIN_TOKEN: "x", INFAIX_HOME: "x", NVIDIA_API_KEY: "x", openrouter_api_key: "x", GITHUB_TOKEN: "x", DB_PASSWORD: "x", AWS_SECRET_ACCESS_KEY: "x" };
    assert.deepEqual(appEnv({ ...kept, ...secret }), kept);
  });
});

before(async () => {
  server = createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d)).on("end", () => {
      const body = raw ? JSON.parse(raw) : undefined;
      const url = req.url!;
      calls.push({ url, body });
      const json = (value: unknown, status = 200) => void res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
      if (url === "/api/v1/models") return json({ models: [
        { type: "llm", key: "big/one", max_context_length: 131072, loaded_instances: loaded["big/one"] ?? [] },
        { type: "llm", key: "iteracoder-2b-v2", max_context_length: 16384, loaded_instances: loaded["iteracoder-2b-v2"] ?? [] },
        { type: "embedding", key: "embed", max_context_length: 2048, loaded_instances: [] },
      ] });
      if (url === "/api/v1/models/load") {
        if (loadFails) return json({ error: { message: "not enough memory" } }, 500);
        loaded[body.model] = [{ id: `${body.model}:1`, config: { context_length: body.context_length } }];
        return json({ type: "llm", instance_id: `${body.model}:1`, status: "loaded" });
      }
      if (url === "/api/v1/models/unload") {
        for (const key of Object.keys(loaded)) loaded[key] = loaded[key].filter((one) => one.id !== body.instance_id);
        return json({ instance_id: body.instance_id });
      }
      if (url === "/api/v1/models/download") return json({ job_id: "job_1", status: "downloading", total_size_bytes: 2 * GB });
      if (url === "/api/v1/models/download/status/job_1") return json({ job_id: "job_1", status: "completed", total_size_bytes: 2 * GB, downloaded_bytes: 2 * GB });
      if (url === "/api/tags") return json({ models: Object.entries(ollama).map(([name, row]) => ({ name, remote_host: row.remote_host })) });
      if (url === "/api/delete") return void (delete ollama[body.model], json({}));
      if (url === "/api/ps") return json({ models: running });
      if (url === "/api/show") return ollama[body.model] ? json({ modified_at: ollama[body.model].at ?? "2026-12-01T00:00:00Z", parameters: ollama[body.model].parameters ?? "", model_info: { "qwen35.context_length": ollama[body.model].max } }) : json({ error: "not found" }, 404);
      if (url === "/api/create") {
        ollama[body.model] = { parameters: `num_ctx                        ${body.parameters.num_ctx}`, max: 262144, at: "2026-12-02T00:00:00Z" };
        return json({ status: "success" });
      }
      if (url === "/api/pull") return pull(res);
      json({ error: "no such thing" }, 404);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  at = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
after(() => {
  server.closeAllConnections();
  server.close();
});
beforeEach(() => {
  calls = [];
  loaded = {};
  running = [];
  loadFails = false;
  ollama = { "coder:9b": { max: 262144 } };
});
const sent = (url: string) => calls.filter((call) => call.url === url).map((call) => call.body);

describe("room for a conversation", () => {
  it("LM Studio: lists chat models as free and local, and loads one with enough room, once", async () => {
    const rows = await listModels("lmstudio", lm());
    assert.deepEqual(rows.map((row) => [row.model, row.free, row.classification, row.contextTokens]), [["big/one", true, "local", ROOM], ["iteracoder-2b-v2", true, "local", 16384]]);
    assert.ok(evaluateEligibility({ ...rows[0], providerId: "p", providerKind: "lmstudio", verifiedAt: null, local: isLocalProvider("lmstudio", lm().baseUrl) } as any, { now: Date.now(), freeVerifyTtlMs: 1, priceTtlMs: 1, estimatedCostUsd: 0, grants: [] } as any).allowed);
    const both = await Promise.all([readyLocal(lm(), "big/one", go), readyLocal(lm(), "big/one", go)]);
    assert.deepEqual(both.map((one) => [one.model, one.tokens]), [["big/one:1", ROOM], ["big/one:1", ROOM]]);
    assert.deepEqual(sent("/api/v1/models/load"), [{ model: "big/one", context_length: ROOM }]);
    // The next one takes its place only when nobody waits for the first.
    const next = await readyLocal(lm(), "iteracoder-2b-v2", go);
    assert.equal(next.tokens, 16384);
    assert.deepEqual(sent("/api/v1/models/unload"), []);
    for (const one of [...both, next]) one.done();
    loaded["big/one"] = [];
    (await readyLocal(lm(), "big/one", go)).done();
    assert.deepEqual(sent("/api/v1/models/unload"), [{ instance_id: "iteracoder-2b-v2:1" }]);
  });

  it("LM Studio: a model you loaded stays as it is, and one with too little room says so", async () => {
    loaded["big/one"] = [{ id: "mine", config: { context_length: 20000 } }];
    const mine = await readyLocal(lm(), "big/one", go);
    mine.done();
    assert.deepEqual([mine.model, mine.tokens, await localRoom("lmstudio", lm().baseUrl, "big/one")], ["mine", 20000, 20000]);
    loaded["big/one"][0].config.context_length = 4096;
    await assert.rejects(readyLocal(lm(), "big/one", go), /room for only 4096 tokens.*Eject it there/);
    assert.deepEqual([sent("/api/v1/models/load"), sent("/api/v1/models/unload")], [[], []]);
    loaded = {};
    loadFails = true;
    await assert.rejects(readyLocal(lm(), "big/one", go), (err: any) => /not enough memory/.test(err.message) && err.details.why === "down");
  });

  it("Ollama: a variant with room is made once, never listed, and a set size is respected", async () => {
    const first = await readyLocal(ol(), "coder:9b", go);
    first.done();
    assert.ok(isVariant(first.model));
    assert.equal(first.tokens, ROOM);
    assert.deepEqual(sent("/api/create"), [{ model: first.model, from: "coder:9b", parameters: { num_ctx: ROOM }, stream: false }]);
    assert.deepEqual((await listModels("ollama", ol())).map((row) => row.model), ["coder:9b"]);
    calls = [];
    (await readyLocal(ol(), "coder:9b", go)).done();
    assert.deepEqual(sent("/api/create"), [], "not made again for every request");
    ollama["coder:9b"].at = "2026-12-03T00:00:00Z";
    (await readyLocal(ol(), "coder:9b", go)).done();
    assert.equal(sent("/api/create").length, 1, "made again when the model was updated");
    calls = [];
    assert.equal(await localRoom("ollama", ol().baseUrl, "coder:9b"), ROOM);
    assert.deepEqual(sent("/api/create"), [], "asking for the size changes nothing");
    ollama.own = { parameters: "stop \"x\"\nnum_ctx 65536", max: 262144 };
    assert.deepEqual([(await readyLocal(ol(), "own", go)).model, sent("/api/create")], ["own", []]);
    running = [{ name: "coder:9b", context_length: 65536 }];
    assert.equal((await readyLocal(ol(), "coder:9b", go)).model, "coder:9b", "already running with more");
  });

  it("Ollama: a deleted model takes its variant along, and nothing of yours", async () => {
    const { model, done } = await readyLocal(ol(), "coder:9b", go);
    done();
    ollama["mine:latest"] = { max: 1 };
    delete ollama["coder:9b"];
    await listModels("ollama", ol());
    assert.ok(await waitFor(() => !ollama[model], 5_000, 20));
    assert.deepEqual(Object.keys(ollama), ["mine:latest"]);
  });

  it("Ollama: a model that runs on Ollama's servers is neither free nor local", async () => {
    ollama = { "big:cloud": { max: 1 }, "gpt-oss:120b-cloud": { max: 1 }, plain: { max: 1, remote_host: "https://ollama.com" }, own: { max: 1 } };
    assert.deepEqual((await listModels("ollama", ol())).map((row) => [row.model, row.free, row.classification, row.priceIn]), [
      ["big:cloud", false, "unclassified", null], ["gpt-oss:120b-cloud", false, "unclassified", null], ["plain", false, "unclassified", null], ["own", true, "local", 0],
    ]);
  });

  it("leaves other addresses and other kinds alone", async () => {
    assert.equal((await readyLocal({ kind: "ollama", baseUrl: "https://ollama.example.com/v1" }, "m", go)).model, "m");
    assert.equal(await localRoom("openrouter", "https://openrouter.ai/api/v1", "m"), undefined);
    assert.deepEqual(calls, []);
  });
});

describe("downloads", () => {
  const withApps = () => {
    const db = openGateDb(":memory:");
    addProvider(db, { kind: "lmstudio", baseUrl: `${at}/v1` });
    addProvider(db, { kind: "ollama", baseUrl: `${at}/v1` });
    return db;
  };

  it("shows both apps and which recommended models they have", async () => {
    ollama["hf.co/IteraCompute/IteraCoder-9B-v2-GGUF:Q4_K_M"] = { max: 1 };
    const view = await localView(withApps());
    assert.deepEqual(view.apps.map((app) => [app.kind, app.running, app.connected, app.models]), [["lmstudio", true, true, 2], ["ollama", true, true, 2]]);
    assert.deepEqual(view.picks.filter((pick) => pick.in.length).map((pick) => [pick.id, pick.in]), [["iteracoder-2b", ["lmstudio"]], ["iteracoder-9b", ["ollama"]]]);
    assert.ok(PICKS.every((pick) => pick.size > 1e8 && (pick.repo || pick.ollama)));
  });

  it("Ollama: adds up the parts, and a stream that breaks off is no success", async () => {
    const db = withApps();
    const finished: string[] = [];
    let send: (text: string) => void = () => undefined;
    let end = () => undefined as void;
    pull = (res) => {
      send = (text) => void res.write(text);
      end = () => void res.end();
      send('{"status":"pulling manifest"}\n{"status":"pulling a","digest":"a","total":100,"completed":40}\n{"status":"pulling b","dig');
    };
    const { id } = await download(db, { kind: "ollama", repo: "own/Model-GGUF", quant: "Q4_K_M" }, (kind) => void finished.push(kind));
    const job = async () => (await localView(db)).jobs.find((one) => one.id === id)!;
    assert.ok(await waitFor(async () => (await job()).done === 40, 5_000, 30));
    assert.equal((await download(db, { kind: "ollama", repo: "own/Model-GGUF", quant: "Q4_K_M" }, () => undefined)).id, id, "the same one is not started twice");
    const larger = await download(db, { kind: "lmstudio", repo: "own/Model-GGUF", quant: "Q8_0" }, () => undefined);
    assert.notEqual((await download(db, { kind: "lmstudio", repo: "own/Model-GGUF", quant: "Q6_K" }, () => undefined)).id, larger.id, "another version is another download");
    send('est":"b","total":300,"completed":10}\n');
    assert.ok(await waitFor(async () => (await job()).done === 50 && (await job()).total === 400, 5_000, 30));
    end();
    assert.ok(await waitFor(async () => (await job()).state === "failed", 5_000, 30));
    assert.match((await job()).error!, /broke off/);
    pull = (res) => void res.end('{"status":"pulling a","digest":"a","total":100,"completed":100}\n{"status":"success"}');
    const again = await download(db, { kind: "ollama", repo: "own/Model-GGUF", quant: "Q4_K_M" }, (kind) => void finished.push(kind));
    assert.ok(await waitFor(() => finished.length === 1, 5_000, 30));
    assert.deepEqual((await localView(db)).jobs.filter((one) => one.name === "Model-GGUF Q4_K_M").map((one) => [one.id, one.state]), [[again.id, "done"]]);
    assert.equal(sent("/api/pull")[0].model, "hf.co/own/Model-GGUF:Q4_K_M");
  });

  it("Ollama: can be stopped; LM Studio says where to stop it, and finishes", async () => {
    const db = withApps();
    pull = (res) => void res.write('{"status":"pulling a","digest":"a","total":100,"completed":1}\n');
    const { id } = await download(db, { kind: "ollama", pick: "qwen35-4b" }, () => undefined);
    stopDownload(id);
    assert.ok(await waitFor(async () => (await localView(db)).jobs.find((one) => one.id === id)!.state === "stopped", 5_000, 30));
    const other = await download(db, { kind: "lmstudio", pick: "iteracoder-9b" }, () => undefined);
    assert.throws(() => stopDownload(other.id), /Stop it there/);
    assert.ok(await waitFor(async () => (await localView(db)).jobs.find((one) => one.id === other.id)!.state === "done", 8_000, 50));
    assert.deepEqual(sent("/api/v1/models/download"), [{ model: "https://huggingface.co/IteraCompute/IteraCoder-9B-v2-GGUF", quantization: "Q4_K_M" }]);
    assert.equal(listProviders(db).filter((row) => row.kind !== "echo").length, 2);
  });

  it("takes only model names, and only from Hugging Face", async () => {
    const name = { repo: "IteraCompute/IteraCoder-2B-v2-GGUF", quant: undefined };
    for (const text of ["IteraCompute/IteraCoder-2B-v2-GGUF", " https://huggingface.co/IteraCompute/IteraCoder-2B-v2-GGUF/tree/main?x=1 ", "hf.co/IteraCompute/IteraCoder-2B-v2-GGUF"]) assert.deepEqual(readRepo(text), name);
    assert.equal(readRepo("a/b:Q6_K")!.quant, "Q6_K");
    for (const text of ["", "teraCoder", "https://evil.example/a/b/c", "../../etc", "a/../b", "a/b:x/y", "a b/c"]) assert.ok(!readRepo(text) || !/evil|\.\./.test(readRepo(text)!.repo), text);
    await assert.rejects(download(withApps(), { kind: "ollama", repo: "x", quant: "Q4" }, () => undefined), /not a model/);
    await assert.rejects(download(withApps(), { kind: "lmstudio", pick: "qwen25-coder-1.5b" }, () => undefined), /works with Ollama only/);
    const real = globalThis.fetch;
    const asked: string[] = [];
    globalThis.fetch = (async (url: string) => (asked.push(String(url)), Response.json({ siblings: [{ rfilename: "M-Q8_0.gguf", size: 9 }, { rfilename: "M-Q4_K_M.gguf", size: 4 }, { rfilename: "mmproj-M-BF16.gguf", size: 1 }, { rfilename: "README.md", size: 1 }] }))) as typeof fetch;
    try {
      assert.deepEqual(await lookUp("own/M-GGUF"), { repo: "own/M-GGUF", files: [{ quant: "Q4_K_M", size: 4 }, { quant: "Q8_0", size: 9 }], best: "Q4_K_M" });
      assert.equal((await lookUp("own/M-GGUF:q8_0")).best, "Q8_0");
      assert.deepEqual([...new Set(asked)], ["https://huggingface.co/api/models/own/M-GGUF?blobs=true"]);
      globalThis.fetch = (async () => Response.json({ siblings: [{ rfilename: "model.safetensors", size: 9 }] })) as typeof fetch;
      await assert.rejects(lookUp("own/M"), /no GGUF file/);
    } finally {
      globalThis.fetch = real;
    }
  });
});

describe("a summary that fits the model writing it", () => {
  it("shortens a long conversation instead of sending all of it", async () => {
    const messages = [{ role: "system", content: "s" }, ...Array.from({ length: 80 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: `start${i} ${"x".repeat(9_000)} end${i}` }))];
    let seen = "";
    const result = await compactMessages(messages, { maxChars: 60_000, summarize: async (_prompt, transcript) => ((seen = transcript), "short") });
    assert.ok(seen.length <= 60_200, String(seen.length));
    assert.ok(seen.includes("start0 ") && seen.includes("end73") && seen.includes("start40 "), "every message is still there in part");
    assert.ok(result.after < result.before / 5);
    await compactMessages(messages, { maxChars: 60_000, focus: "f".repeat(20_000), summarize: async (prompt, transcript) => ((seen = prompt + transcript), "short") });
    assert.ok(seen.length <= 60_200, "the instructions count too");
  });
});
