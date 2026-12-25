// How long a model thinks: levels only from the provider's own list, and the fields each provider documents.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { chosenLevel, levelsFor, lmLevels, ollamaLevels, openRouterLevels, outputRoom, withLevel } from "../apps/gate/src/effort.ts";
import { chat } from "../apps/gate/src/providers.ts";
import { addProvider, listModels, openGateDb, resolveRoute, setEffort, upsertModels } from "../apps/gate/src/registry.ts";

const model = (name: string, more = {}) => ({ model: name, priceIn: 0, priceOut: 0, free: true, classification: "local", local: true, ...more });

describe("levels", () => {
  it("come from the lists of OpenRouter, LM Studio and Ollama", () => {
    assert.deepEqual(openRouterLevels({ reasoning: { mandatory: true, supported_efforts: ["max", "high", "low"], default_effort: "max" } }), { efforts: ["low", "high", "max"], effortDefault: "max" });
    assert.deepEqual(openRouterLevels({ reasoning: { mandatory: false } }).efforts, ["none", "on"]);
    for (const none of [{}, { reasoning: { mandatory: true } }, { reasoning: "x" }, { reasoning: { mandatory: true, supported_efforts: ["none", "high"] } }]) assert.equal(openRouterLevels(none).efforts, undefined);
    assert.deepEqual(lmLevels({ capabilities: { reasoning: { allowed_options: ["low", "medium", "high"], default: "low" } } }), { efforts: ["low", "medium", "high"], effortDefault: "low" });
    assert.equal(lmLevels({ capabilities: { reasoning: { allowed_options: ["off", "on"], default: "on" } } }).efforts, undefined);
    assert.deepEqual(ollamaLevels({ thinking: { values: [true, false], default: true } }), { efforts: ["none", "on"], effortDefault: "on" });
    assert.equal(ollamaLevels({ thinking: { values: [false] } }).efforts, undefined);
  });

  it("are sent in each provider's own words", () => {
    assert.deepEqual(withLevel("openrouter", {}, "high"), { reasoning: { effort: "high" } });
    assert.deepEqual(withLevel("openrouter", {}, "none"), { reasoning: { enabled: false } });
    assert.deepEqual(withLevel("deepseek", {}, "none"), { thinking: { type: "disabled" } });
    assert.deepEqual(withLevel("ollama", {}, "on"), { reasoning_effort: "high" });
    assert.deepEqual(withLevel("ollama", { a: 1 }, undefined), { a: 1 });
  });

  it("a long thought gets room for its answer, within what the model holds", () => {
    assert.equal(outputRoom(undefined, 4096, 200_000), 4096);
    assert.equal(outputRoom("high", 4096, 200_000), 16_384);
    assert.equal(outputRoom("high", 4096, 8_000), 4096);
  });

  it("a choice survives a sync and ends when the model no longer has it", () => {
    const db = openGateDb(":memory:");
    const provider = addProvider(db, { kind: "ollama", baseUrl: "http://127.0.0.1:1/v1" });
    const sync = (efforts?: string[]) => upsertModels(db, provider.id, [model("m", { efforts })]);
    sync(["low", "high"]);
    assert.throws(() => setEffort(db, "ollama/m", "max"), /does not have/);
    setEffort(db, "ollama/m", "high");
    sync(["low", "high"]);
    assert.equal(chosenLevel(db, resolveRoute(db, "ollama/m")!), "high");
    sync(["low", "medium"]);
    assert.equal(chosenLevel(db, resolveRoute(db, "ollama/m")!), undefined);
    setEffort(db, "ollama/m", null);
    assert.equal(listModels(db).find((row) => row.model === "m")!.effort, null);
  });

  it("OpenAI's are looked up in OpenRouter's list", () => {
    const db = openGateDb(":memory:");
    upsertModels(db, addProvider(db, { kind: "openrouter", baseUrl: "x" }).id, [model("openai/gpt-z", { efforts: ["low", "high"] })]);
    upsertModels(db, addProvider(db, { kind: "openai", baseUrl: "y" }).id, [model("gpt-z"), model("gpt-y")]);
    assert.deepEqual(levelsFor(db, resolveRoute(db, "openai/gpt-z")!).efforts, ["low", "high"]);
  });
});

it("a level the provider refuses is left out, and the answer still comes", async () => {
  const bodies: any[] = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d)).on("end", () => {
      bodies.push(JSON.parse(raw));
      const bad = "reasoning_effort" in bodies.at(-1);
      res.writeHead(bad ? 400 : 200, { "content-type": "application/json" }).end(JSON.stringify(bad ? { error: "unknown field reasoning_effort" } : { choices: [{ message: { content: "ok" }, finish_reason: "stop" }] }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
  try {
    const { json } = await chat("ollama", { kind: "ollama", baseUrl }, { model: "m", messages: [] }, new AbortController().signal, undefined, undefined, undefined, "high");
    assert.equal((json as any).choices[0].message.content, "ok");
    assert.deepEqual(bodies.map((body) => body.reasoning_effort), ["high", undefined]);
  } finally {
    server.close();
  }
});
