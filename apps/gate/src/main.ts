import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { timingSafeEqual } from "node:crypto";
import {
  dataPath,
  ensureDir,
  ensureKeysFolder,
  gateAdminTokenPath,
  keysFileHasKind,
  keysFilePath,
  keysFolder,
  readProviderKeyFromFile,
  randomToken,
  readJson,
  sealSecrets,
  secretsProtected,
  writeJson,
  APP_ROOT,
  VERSION,
} from "#platform";
import { ApiError, ErrorCodes, errorBody, ulid } from "#contracts";
import { redactSecrets } from "#security";
import { DEFAULT_BASE_URLS, chat, fillIn, fillStyle, isLocalProvider, listModels, sleep } from "./providers.ts";
import { estimateCost, evaluateEligibility } from "./eligibility.ts";
import { chosenLevel, levelsFor, outputRoom } from "./effort.ts";
import { checkBudget, settleUnfinished, recordUsage, release, reserve, incrementGrantUsage, getGrant } from "./ledger.ts";
import { resolveProviderKey, resolveRowKey } from "./credentials.ts";
import { PROVIDER_KIND, checkKey, clampMaxTokens, forwardBody, parseFill, parseGrant } from "./validate.ts";
import { PICTURE_CHARS, checkPictures } from "./pictures.ts";
import { AutoSync } from "./autosync.ts";
import { connectLocal, download, isLocalKind, localRoom, localView, lookUp, readyLocal, stopDownload } from "./local.ts";
import type { LocalKind } from "./local.ts";
import { Pace, planAllowed, setProviderPlan } from "./plan.ts";
import { listCatalog, removeProviderKey, requireOwnKey, saveProviderKey, storeKey } from "./accounts.ts";
import {
  addProvider,
  createGrant,
  contextTokensFor,
  createRouteToken,
  deleteProvider,
  getProvider,
  grantsWithPending,
  listGrants,
  listModels as listModelRows,
  listProviders,
  listUsage,
  bucketUsage, reportUsage, summarizeUsage,
  lookupRouteToken,
  openGateDb,
  resolveRoute,
  revokeRouteToken,
  setEffort,
  upsertModels,
} from "./registry.ts";

const HOST = "127.0.0.1";
const PORT = Number(process.env.INFAIX_GATE_PORT ?? 4319);

const adminToken =
  process.env.INFAIX_GATE_ADMIN_TOKEN ??
  readJson<{ token?: string }>(gateAdminTokenPath())?.token ??
  randomToken(32);
// Read once: no program the gate starts may find it here.
delete process.env.INFAIX_GATE_ADMIN_TOKEN;

ensureDir(dataPath("run"));
writeJson(gateAdminTokenPath(), { token: adminToken }, { mode: 0o600 });
ensureKeysFolder();
// An earlier version kept them as plain text.
sealSecrets();

const db = openGateDb();

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
  res.end(text);
}

function safeEqual(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

const JSON_LIMIT = 10 * 1024 * 1024;
/** Chat requests may carry up to 20 MB of pictures, which is about 27 MB as base64, plus the text. */
const CHAT_LIMIT = 30 * 1024 * 1024;

async function readBody(req: IncomingMessage, limit = JSON_LIMIT): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = chunk as Buffer;
    size += buffer.length;
    if (size > limit) throw new ApiError(ErrorCodes.BAD_REQUEST, "request body too large", 413);
    chunks.push(buffer);
  }
  if (chunks.length === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
  } catch {
    throw new ApiError(ErrorCodes.BAD_REQUEST, "invalid JSON body");
  }
}

function bearer(req: IncomingMessage): string {
  const header = req.headers.authorization ?? "";
  return header.startsWith("Bearer ") ? header.slice(7).trim() : "";
}

function requireAdmin(req: IncomingMessage): void {
  if (!safeEqual(bearer(req), adminToken)) throw new ApiError(ErrorCodes.UNAUTHORIZED, "gate admin token required", 401);
}

function providerView(provider: ReturnType<typeof listProviders>[number]): Record<string, unknown> {
  return {
    id: provider.id,
    kind: provider.kind,
    name: provider.name,
    baseUrl: provider.base_url,
    hasKey: Boolean(resolveRowKey(provider).value),
    plan: Boolean(provider.plan),
    planAllowed: planAllowed(provider.kind, provider.base_url),
    createdAt: provider.created_at,
  };
}

function requireStrings(body: Record<string, unknown>, keys: string[]): void {
  for (const key of keys) {
    if (typeof body[key] !== "string" || !body[key]) throw new ApiError(ErrorCodes.BAD_REQUEST, `'${key}' is required`);
  }
}

async function syncProvider(providerId: string, apiKey?: string): Promise<number> {
  const provider = getProvider(db, providerId);
  if (!provider) throw new ApiError(ErrorCodes.NOT_FOUND, "provider not found", 404);
  const key = apiKey ?? resolveRowKey(provider).value;
  const models = await listModels(provider.kind, { kind: provider.kind, baseUrl: provider.base_url, apiKey: key });
  return upsertModels(db, provider.id, models);
}

async function handleAdmin(req: IncomingMessage, res: ServerResponse, segments: string[]): Promise<void> {
  requireAdmin(req);
  const method = req.method ?? "GET";
  const action = segments[1] ?? "health";

  if (action === "health") {
    sendJson(res, 200, { ok: true, version: VERSION, providers: listProviders(db).length, models: listModelRows(db).length });
    return;
  }
  if (action === "catalog" && method === "GET") {
    sendJson(res, 200, listCatalog(db));
    return;
  }
  if (action === "keys" && method === "GET") {
    const location = ensureKeysFolder();
    const kinds = ["openrouter", "nvidia", "experiential", "deepseek", "openai", "ollama", "opencode-go"];
    const configured: Record<string, boolean> = {};
    for (const kind of kinds) {
      const row = listProviders(db).find((provider) => provider.kind === kind);
      configured[kind] = Boolean(resolveProviderKey(kind, row?.key_ref).value) || keysFileHasKind(kind);
    }
    sendJson(res, 200, { folder: location.folder, file: location.file, configured, protected: secretsProtected(), plain: kinds.filter(keysFileHasKind) });
    return;
  }
  if (action === "keys" && method === "POST" && segments[2] === "reload") {
    ensureKeysFolder();
    const kinds = ["openrouter", "nvidia", "experiential", "deepseek", "openai", "ollama", "opencode-go"];
    const results: Array<Record<string, unknown>> = [];
    for (const kind of kinds) {
      const key = readProviderKeyFromFile(kind);
      if (!key) continue;
      let saved: Awaited<ReturnType<typeof saveProviderKey>>;
      try {
        saved = await saveProviderKey(db, { kind, apiKey: key });
      } catch (err) {
        // One bad line in the file must not stop the others.
        results.push({ kind, synced: 0, ok: false, syncError: redactSecrets(err instanceof Error ? err.message : String(err)) });
        continue;
      }
      results.push({
        kind,
        synced: saved.synced,
        ok: saved.test.ok,
        ...(saved.syncError ? { syncError: saved.syncError } : {}),
      });
    }
    sendJson(res, 200, { folder: keysFolder(), file: keysFilePath(), results });
    return;
  }
  if (action === "providers" && method === "POST" && segments[2] && segments[3] === "sync") {
    const count = await syncProvider(segments[2]);
    sendJson(res, 200, { ok: true, synced: count });
    return;
  }
  if (action === "providers" && method === "PUT" && segments[2] && segments[3] === "key") {
    const body = await readBody(req);
    const kind = decodeURIComponent(segments[2]);
    if (!PROVIDER_KIND.test(kind)) {
      throw new ApiError(ErrorCodes.BAD_REQUEST, "'kind' must be lowercase letters, digits, and dashes");
    }
    const result = await saveProviderKey(db, {
      kind,
      apiKey: typeof body.apiKey === "string" ? body.apiKey : "",
      name: typeof body.name === "string" ? body.name : undefined,
      baseUrl: typeof body.baseUrl === "string" ? body.baseUrl : undefined,
    });
    sendJson(res, 200, result);
    return;
  }
  if (action === "providers" && method === "DELETE" && segments[2] && segments[3] === "key") {
    const kind = decodeURIComponent(segments[2]);
    if (!PROVIDER_KIND.test(kind)) throw new ApiError(ErrorCodes.BAD_REQUEST, "'kind' must be lowercase letters, digits, and dashes");
    removeProviderKey(db, kind);
    // A key set as an environment variable is not ours to remove, and still works.
    sendJson(res, 200, { ok: true, stillSet: Boolean(resolveProviderKey(kind, null).value) });
    return;
  }
  if (action === "providers" && method === "GET") {
    sendJson(res, 200, listProviders(db).map(providerView));
    return;
  }
  if (action === "providers" && method === "POST") {
    const body = await readBody(req);
    requireStrings(body, ["kind"]);
    const kind = String(body.kind);
    if (!PROVIDER_KIND.test(kind)) {
      throw new ApiError(ErrorCodes.BAD_REQUEST, "'kind' must be lowercase letters, digits, and dashes");
    }
    const knownUrl = Object.hasOwn(DEFAULT_BASE_URLS, kind) ? DEFAULT_BASE_URLS[kind] : "";
    const baseUrl = typeof body.baseUrl === "string" && body.baseUrl ? body.baseUrl : knownUrl;
    if (kind !== "echo" && !baseUrl) throw new ApiError(ErrorCodes.BAD_REQUEST, "baseUrl is required for this provider kind");
    const apiKey = typeof body.apiKey === "string" && body.apiKey ? checkKey(body.apiKey) : "";
    if (!apiKey) requireOwnKey(db, kind, baseUrl);
    const keyRef = apiKey ? `provider:${ulid()}` : null;
    // Insert the row first: a refused row must not leave a stored key behind.
    const provider = addProvider(db, { kind, name: typeof body.name === "string" ? body.name : undefined, baseUrl, keyRef });
    if (keyRef && apiKey) {
      try {
        storeKey(kind, baseUrl, keyRef, apiKey);
      } catch (err) {
        deleteProvider(db, provider.id);
        throw err;
      }
    }
    let synced = 0;
    let syncError: string | undefined;
    try {
      synced = await syncProvider(provider.id);
    } catch (err) {
      const text = redactSecrets(err instanceof Error ? err.message : String(err));
      syncError = apiKey ? text.split(apiKey).join("[REDACTED]") : text;
    }
    sendJson(res, 201, { ...providerView(provider), synced, syncError });
    return;
  }
  if (action === "providers" && method === "PUT" && segments[2] && !segments[3]) {
    const body = await readBody(req);
    if (typeof body.plan !== "boolean") throw new ApiError(ErrorCodes.BAD_REQUEST, "'plan' must be true or false");
    setProviderPlan(db, decodeURIComponent(segments[2]), body.plan);
    sendJson(res, 200, { ok: true });
    return;
  }
  if (action === "providers" && method === "DELETE" && segments[2]) {
    deleteProvider(db, segments[2]);
    sendJson(res, 200, { ok: true });
    return;
  }
  if (action === "local") {
    const what = segments[2];
    const body = method === "POST" ? await readBody(req) : {};
    if (method === "GET" && !what) return sendJson(res, 200, await localView(db));
    if (method === "POST" && what === "connect" && isLocalKind(String(body.kind))) {
      return sendJson(res, 200, { ok: true, models: await syncProvider(await connectLocal(db, String(body.kind) as LocalKind)) });
    }
    if (method === "POST" && what === "look") return sendJson(res, 200, await lookUp(String(body.name ?? "")));
    if (method === "POST" && what === "download") {
      // The new model shows up in the list by itself.
      const finished = (kind: LocalKind) => void connectLocal(db, kind).then(syncProvider).catch(() => undefined);
      return sendJson(res, 202, await download(db, { kind: String(body.kind), pick: body.pick, repo: body.repo, quant: body.quant }, finished));
    }
    if (method === "DELETE" && what) {
      stopDownload(what);
      return sendJson(res, 200, { ok: true });
    }
  }
  if (action === "models" && method === "GET") {
    sendJson(res, 200, listModelRows(db).map((row) => {
      const { efforts, effortDefault } = levelsFor(db, row);
      // Stored as 1 or 0. Listed as a yes or no, and null while the provider has not said.
      return { ...row, sees: row.sees === null ? null : row.sees === 1, efforts: efforts ?? null, effort_default: effortDefault ?? null, effort: chosenLevel(db, row) ?? null };
    }));
    return;
  }
  if (action === "effort" && method === "PUT") {
    const body = await readBody(req);
    if (typeof body.model !== "string" || (body.level !== null && typeof body.level !== "string")) throw new ApiError(ErrorCodes.BAD_REQUEST, "'model' and 'level' are required");
    setEffort(db, body.model, body.level as string | null);
    sendJson(res, 200, { ok: true });
    return;
  }
  if (action === "usage" && method === "GET" && segments[2] === "summary") {
    sendJson(res, 200, summarizeUsage(db));
    return;
  }
  if (action === "usage" && method === "GET" && segments[2] === "buckets") {
    sendJson(res, 200, bucketUsage(db));
    return;
  }
  if (action === "usage" && method === "GET" && segments[2] === "report") {
    sendJson(res, 200, reportUsage(db));
    return;
  }
  if (action === "usage" && method === "GET") {
    const url = new URL(req.url ?? "/", `http://${HOST}`);
    sendJson(res, 200, listUsage(db, url.searchParams.get("sessionId") ?? undefined));
    return;
  }
  if (action === "routes" && method === "POST") {
    const body = await readBody(req);
    requireStrings(body, ["sessionId"]);
    const token = randomToken(32);
    const budgetUsd = typeof body.budgetUsd === "number" && body.budgetUsd >= 0 ? body.budgetUsd : undefined;
    const parentSessionId = typeof body.parentSessionId === "string" ? body.parentSessionId : undefined;
    createRouteToken(db, String(body.sessionId), token, budgetUsd, parentSessionId);
    // The engine sizes the conversation to this; absent means unknown.
    const room = async (model: string) => {
      const row = resolveRoute(db, model);
      return (row && (await localRoom(row.kind, row.base_url, row.model))) || contextTokensFor(db, model);
    };
    const contextTokens = typeof body.model === "string" ? await room(body.model) : undefined;
    const others = Array.isArray(body.others) ? body.others.filter((model): model is string => typeof model === "string") : [];
    sendJson(res, 201, { token, contextTokens, otherTokens: await Promise.all(others.map(async (model) => (await room(model)) ?? null)) });
    return;
  }
  if (action === "routes" && method === "DELETE" && segments[2]) {
    revokeRouteToken(db, segments[2]);
    sendJson(res, 200, { ok: true });
    return;
  }
  if (action === "grants" && method === "GET") {
    sendJson(res, 200, listGrants(db));
    return;
  }
  if (action === "grants" && method === "POST") {
    const body = await readBody(req);
    const grant = createGrant(db, { ...parseGrant(body), evidence: body.evidence });
    sendJson(res, 201, grant);
    return;
  }
  if (action === "secrets" && method === "GET") {
    const { listSecretNames } = await import("#platform");
    sendJson(res, 200, listSecretNames());
    return;
  }
  if (action === "policy" && method === "GET") {
    const { loadPolicy } = await import("./ledger.ts");
    sendJson(res, 200, loadPolicy());
    return;
  }
  throw new ApiError(ErrorCodes.NOT_FOUND, "unknown admin route", 404);
}

const SSE_HEADERS = { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" };

/** Ends a streamed reply: whatever text was not sent live, then tool calls, finish reason and cost. */
function streamCompletion(
  res: ServerResponse,
  json: Record<string, unknown>,
  meta: { provider: string; model: string; costUsd: number; classification: string; inputTokens: number; outputTokens: number; cacheReadTokens?: number; estimated: boolean },
  sentLive: boolean,
): void {
  if (!res.headersSent) res.writeHead(200, SSE_HEADERS);
  const choices = (json.choices ?? []) as Array<Record<string, unknown>>;
  const message = (choices[0]?.message ?? {}) as Record<string, unknown>;
  const content = !sentLive && typeof message.content === "string" ? message.content : "";
  for (let index = 0; index < content.length; index += 64) {
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: content.slice(index, index + 64) } }] })}\n\n`);
  }
  const toolCalls = (message.tool_calls ?? []) as Array<Record<string, unknown>>;
  if (toolCalls.length > 0) {
    res.write(
      `data: ${JSON.stringify({
        choices: [{ delta: { tool_calls: toolCalls.map((call, index) => ({ index, ...call })) } }],
      })}\n\n`,
    );
  }
  // Without this the agent cannot tell a finished reply from one cut off at max_tokens.
  if (typeof choices[0]?.finish_reason === "string") {
    res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: choices[0].finish_reason }] })}\n\n`);
  }
  res.write(
    `data: ${JSON.stringify({
      usage: { prompt_tokens: meta.inputTokens, completion_tokens: meta.outputTokens },
      infaix: { provider: meta.provider, model: meta.model, costUsd: meta.costUsd, classification: meta.classification, estimated: meta.estimated, cacheReadTokens: meta.cacheReadTokens ?? 0 },
    })}\n\n`,
  );
  res.write("data: [DONE]\n\n");
  res.end();
}

/** How long a provider may be silent. Shorter in tests. */
const SILENCE_MS = Number(process.env.INFAIX_GATE_SILENCE_MS) || 180_000;

/** What NVIDIA's free access takes (ADR-019). One pace for all sessions, as they share the key. */
const nvidiaPace = new Pace(40);

/** One model call: a chat, or with `gap` the text missing at a cursor. Both pass the same checks and are counted alike. */
async function handleChat(req: IncomingMessage, res: ServerResponse, gap = false): Promise<void> {
  const token = bearer(req);
  const routeToken = lookupRouteToken(db, token);
  if (!routeToken) throw new ApiError(ErrorCodes.UNAUTHORIZED, "valid route token required", 401);

  const body = await readBody(req, CHAT_LIMIT);
  const model = typeof body.model === "string" ? body.model : "";
  if (!model) throw new ApiError(ErrorCodes.BAD_REQUEST, "'model' is required");
  const route = resolveRoute(db, model);
  if (!route) {
    throw new ApiError(ErrorCodes.SPEND_DENIED, "unknown price for this model", 402, {
      reason: "unknown_price",
      why: "not_allowed",
      model,
      suggestions: ["run: infaix models sync", "pick a listed route: infaix models"],
    });
  }

  // Pictures are checked before any price, reservation or upstream call.
  const pictures = checkPictures(body.messages);
  if (pictures.count > 0 && route.sees === 0) {
    throw new ApiError(ErrorCodes.BAD_REQUEST, `${model} cannot see pictures.`, 400, { model, why: "no_pictures" });
  }

  // The estimate and the upstream request must use the same output cap, or the budget check can be bypassed.
  const level = gap ? undefined : chosenLevel(db, route);
  const maxTokens = gap ? Math.min(clampMaxTokens(body.max_tokens), 1024) : outputRoom(level, clampMaxTokens(body.max_tokens), route.context_tokens);
  const fill = gap ? parseFill(body) : undefined;
  if (fill && !fillStyle(route.kind, route.base_url)) throw new ApiError(ErrorCodes.BAD_REQUEST, "this model cannot fill gaps", 422);
  // Tool descriptions are sent, and billed, with every request. Counted in bytes: one sign of Chinese is a token by itself.
  // A picture's base64 is left out, and a fixed allowance counted instead: its size in text says nothing about its cost.
  const promptChars = fill
    ? Buffer.byteLength(fill.prompt + fill.suffix)
    : Buffer.byteLength(JSON.stringify(body.messages ?? [])) - pictures.chars + pictures.count * PICTURE_CHARS + Buffer.byteLength(JSON.stringify(body.tools ?? []));
  // Asked again here, not only when the switch was set: the address decides, whatever the row says.
  const plan = Boolean(route.plan) && planAllowed(route.kind, route.base_url);
  const estimatedCostUsd = plan ? 0 : estimateCost(
    { priceIn: route.price_in, priceOut: route.price_out },
    promptChars,
    maxTokens,
  );
  const routeInfo = {
    providerId: route.provider_id,
    providerKind: route.kind,
    model: route.model,
    priceIn: route.price_in,
    priceOut: route.price_out,
    free: Boolean(route.free),
    classification: route.classification,
    verifiedAt: route.verified_at,
    local: isLocalProvider(route.kind, route.base_url) && route.classification === "local",
    plan,
  };
  const eligibility = evaluateEligibility(routeInfo, {
    now: Date.now(),
    freeVerifyTtlMs: 24 * 60 * 60 * 1000,
    priceTtlMs: 7 * 24 * 60 * 60 * 1000,
    estimatedCostUsd,
    grants: grantsWithPending(db),
  });
  if (!eligibility.allowed) {
    throw new ApiError(ErrorCodes.SPEND_DENIED, eligibility.reason, 402, {
      model,
      reason: eligibility.reason,
      why: "not_allowed",
      suggestions: eligibility.suggestions ?? [],
    });
  }

  const budget = checkBudget(db, routeToken.session_id, estimatedCostUsd, routeToken.budget_usd);
  if (!budget.allowed) {
    throw new ApiError(ErrorCodes.SPEND_DENIED, budget.reason, 402, { model, reason: budget.reason, why: "your_limit" });
  }

  const key = resolveRowKey(route);
  if (route.kind !== "echo" && route.classification !== "local" && !key.value) {
    throw new ApiError(ErrorCodes.SPEND_DENIED, `no credential for provider '${route.kind}'`, 402, {
      model,
      reason: "credential_missing",
      why: "not_allowed",
      suggestions: [`infaix providers add ${route.kind}`],
    });
  }

  const reservationId = ulid();
  reserve(db, reservationId, routeToken.session_id, route.model, estimatedCostUsd, eligibility.grantId);
  const controller = new AbortController();
  const onClose = () => controller.abort();
  // The response, not the request: a request emits no "close" on disconnect once its body has been read.
  res.on("close", onClose);
  // A provider that sends nothing for this long will not answer any more. Models on this computer may take their time.
  let lastSign = Date.now();
  let stalled = false;
  const watch = route.classification === "local" || !body.stream ? undefined : setInterval(() => {
    if (Date.now() - lastSign < SILENCE_MS) return;
    stalled = true;
    controller.abort();
  }, Math.min(5_000, SILENCE_MS / 2));
  // Headers go out with the first piece from the provider, so refusals before that keep their HTTP status.
  let replied = false;
  let sentLive = false;
  let lastWrite = 0;
  const write = (text: string) => {
    if (res.destroyed) return;
    if (!res.headersSent) res.writeHead(200, SSE_HEADERS);
    res.write(text);
    lastWrite = Date.now();
  };
  const hooks = {
    onText: (text: string) => {
      sentLive = true;
      write(`data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`);
    },
    // A model can think for minutes without visible text. A comment line keeps the connection from timing out.
    onActivity: () => {
      lastSign = Date.now();
      replied = true;
      if (Date.now() - lastWrite > 5_000) write(": working\n\n");
    },
  };
  let localDone = () => undefined as void;
  // Whether the provider has answered, and whether that is in the books.
  let billed = false;
  let booked = false;
  try {
    const account = { kind: route.kind, baseUrl: route.base_url, apiKey: key.value };
    // Before every attempt, so repeats count too.
    const pace = route.kind !== "nvidia" ? undefined : async () => {
      const wait = nvidiaPace.take(10_000);
      if (wait === undefined) throw new ApiError(ErrorCodes.PROVIDER_ERROR, "NVIDIA takes 40 requests a minute, and they are used", 429, { why: "busy" });
      if (wait > 0) await sleep(wait, controller.signal);
    };
    if (fill) await pace?.();
    // A local model may have to be loaded first. Suggestions are short, so they take it as it is.
    const ready = fill ? undefined : await readyLocal(account, route.model, controller.signal);
    if (ready) localDone = ready.done;
    const result = fill
      ? await fillIn(route.kind, account, route.model, fill, maxTokens, controller.signal)
      : await chat(route.kind, account, forwardBody(body, ready?.model ?? route.model, maxTokens), controller.signal, routeToken.session_id, body.stream ? hooks : undefined, pace, level);
    billed = true;
    const usage = (result.json.usage ?? {}) as Record<string, unknown>;
    const inputTokens = counted(usage.prompt_tokens ?? usage.input_tokens) || Math.ceil(promptChars / 4);
    const outputTokens = counted(usage.completion_tokens ?? usage.output_tokens) || estimateOutputTokens(result.json);
    const costUsd = plan || route.price_in === null || route.price_out === null ? 0 : inputTokens * route.price_in + outputTokens * route.price_out;
    // Prefix-cache hits (DeepSeek reports prompt_cache_hit_tokens, OpenAI-style APIs cached_tokens). Billed at the full
    // input price above, so the budget errs high; the count is passed on so the app can show cache use.
    const details = usage.prompt_tokens_details as Record<string, unknown> | undefined;
    const cacheReadTokens = counted(usage.prompt_cache_hit_tokens ?? details?.cached_tokens);
    const estimated = !result.json.usage;
    const meta = {
      provider: route.kind,
      model: route.model,
      costUsd,
      classification: eligibility.classification,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      estimated,
    };
    recordUsage(db, {
      id: reservationId,
      sessionId: routeToken.session_id,
      provider: route.kind,
      model: route.model,
      inputTokens,
      outputTokens,
      costUsd,
      estimated,
      cachedTokens: cacheReadTokens,
    });
    booked = true;
    if (eligibility.classification === "paid_approved" && eligibility.grantId) {
      incrementGrantUsage(db, eligibility.grantId, costUsd);
    }
    release(db, reservationId);

    if (body.stream && !fill) {
      streamCompletion(res, result.json, meta, sentLive);
    } else {
      sendJson(res, 200, {
        ...result.json,
        usage: { prompt_tokens: inputTokens, completion_tokens: outputTokens },
        infaix: { provider: route.kind, model: route.model, costUsd, classification: eligibility.classification, estimated, cacheReadTokens },
      });
    }
  } catch (err) {
    try {
      const answered = err instanceof ApiError && (err.details as { answered?: boolean } | undefined)?.answered === true;
      if (!booked && (billed || replied || answered || (controller.signal.aborted && !(err instanceof ApiError)))) {
        // Answered with something unreadable, stopped, or broken off while the provider was working. It may still bill, so count the reserved amount: the budget errs high.
        recordUsage(db, {
          id: reservationId,
          sessionId: routeToken.session_id,
          provider: route.kind,
          model: route.model,
          inputTokens: Math.ceil(promptChars / 4),
          outputTokens: 0,
          costUsd: estimatedCostUsd,
          estimated: true,
        });
        if (eligibility.classification === "paid_approved" && eligibility.grantId) incrementGrantUsage(db, eligibility.grantId, estimatedCostUsd);
      }
    } finally {
      release(db, reservationId);
    }
    if (stalled) throw new ApiError(ErrorCodes.PROVIDER_ERROR, `the provider sent nothing for ${Math.round(SILENCE_MS / 1000)} seconds`, 502, { why: "down", answered: replied });
    throw err;
  } finally {
    clearInterval(watch);
    localDone();
    res.off("close", onClose);
  }
}

/** A number of tokens as a provider said it. A negative one would give money back to the budget. */
function counted(value: unknown): number {
  const count = Number(value ?? 0);
  return Number.isFinite(count) && count > 0 ? count : 0;
}

/** For replies without a usage report. Counts reasoning and tool arguments too, which are billed like text. */
function estimateOutputTokens(json: Record<string, unknown>): number {
  const message = ((json.choices as Array<Record<string, unknown>> | undefined)?.[0]?.message ?? {}) as Record<string, unknown>;
  const text = [message.content, message.reasoning_content, message.reasoning].filter((part) => typeof part === "string").join("");
  const calls = Array.isArray(message.tool_calls) ? JSON.stringify(message.tool_calls).length : 0;
  return Math.ceil((text.length + calls + (Number(json.hidden_chars) || 0)) / 4);
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? "/", `http://${HOST}`);
    const segments = url.pathname.split("/").filter(Boolean);
    if (url.pathname === "/health") {
      sendJson(res, 200, { ok: true, version: VERSION, service: "infaix-gate" });
      return;
    }
    if (segments[0] === "admin") {
      await handleAdmin(req, res, segments);
      return;
    }
    if (url.pathname === "/v1/chat/completions" && req.method === "POST") {
      await handleChat(req, res);
      return;
    }
    if (url.pathname === "/v1/completions" && req.method === "POST") {
      await handleChat(req, res, true);
      return;
    }
    throw new ApiError(ErrorCodes.NOT_FOUND, "not found", 404);
  } catch (err) {
    const status = err instanceof ApiError ? err.status : 500;
    const body = errorBody(err);
    if (body.error.message) body.error.message = redactSecrets(body.error.message);
    if (res.headersSent) {
      // Part of the reply is already out, so the failure has to travel in the stream.
      if (!res.writableEnded) res.end(`data: ${JSON.stringify({ error: { message: body.error.message, details: body.error.details } })}\n\n`);
      return;
    }
    sendJson(res, status, body);
  }
});

const autoSync = new AutoSync(db, (id) => syncProvider(id), (line) => console.log(`[gate] ${line}`));

/** At start, and every half hour in case another gate on this database crashed since. */
function settle(running: boolean): void {
  try {
    const unfinished = settleUnfinished(db, running);
    if (unfinished > 0) console.log(`[gate] counted ${unfinished} request(s) another run left unfinished`);
  } catch (err) {
    console.error(`[gate] unfinished requests were not counted: ${redactSecrets(err instanceof Error ? err.message : String(err))}`);
  }
}
const settleTimer = setInterval(() => settle(true), 30 * 60 * 1000);
settleTimer.unref();

server.listen(PORT, HOST, () => {
  settle(false);
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : PORT;
  ensureDir(dataPath("run"));
  writeJson(dataPath("run", "gate.json"), { port, pid: process.pid, root: APP_ROOT, startedAt: new Date().toISOString() }, { mode: 0o600 });
  console.log(`[gate] listening on http://${HOST}:${port}`);
  autoSync.start();
});

function shutdown(): void {
  autoSync.stop();
  clearInterval(settleTimer);
  server.close(() => {
    try {
      db.close();
    } catch {
      // already closed
    }
    process.exit(0);
  });
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
