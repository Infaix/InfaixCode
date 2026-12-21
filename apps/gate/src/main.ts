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
  writeJson,
} from "#platform";
import { ApiError, ErrorCodes, errorBody, ulid } from "#contracts";
import { redactSecrets } from "#security";
import { DEFAULT_BASE_URLS, chat, isLocalProvider, listModels } from "./providers.ts";
import { estimateCost, evaluateEligibility } from "./eligibility.ts";
import { checkBudget, recordUsage, release, reserve, incrementGrantUsage, getGrant } from "./ledger.ts";
import { resolveProviderKey } from "./credentials.ts";
import { listCatalog, saveProviderKey } from "./accounts.ts";
import {
  addProvider,
  createGrant,
  createRouteToken,
  deleteProvider,
  getProvider,
  listGrants,
  listModels as listModelRows,
  listProviders,
  listUsage,
  lookupRouteToken,
  openGateDb,
  resolveRoute,
  revokeRouteToken,
  upsertModels,
} from "./registry.ts";

const HOST = "127.0.0.1";
const PORT = Number(process.env.INFAIX_GATE_PORT ?? 4319);
const VERSION = "0.1.0";

const adminToken =
  process.env.INFAIX_GATE_ADMIN_TOKEN ??
  readJson<{ token?: string }>(gateAdminTokenPath())?.token ??
  randomToken(32);

ensureDir(dataPath("run"));
writeJson(gateAdminTokenPath(), { token: adminToken }, { mode: 0o600 });
ensureKeysFolder();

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

async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = chunk as Buffer;
    size += buffer.length;
    if (size > 10 * 1024 * 1024) throw new ApiError(ErrorCodes.BAD_REQUEST, "request body too large", 413);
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
    hasKey: Boolean(provider.key_ref) || Boolean(resolveProviderKey(provider.kind, provider.key_ref).value),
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
  const key = apiKey ?? resolveProviderKey(provider.kind, provider.key_ref).value;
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
    sendJson(res, 200, { folder: location.folder, file: location.file, configured });
    return;
  }
  if (action === "keys" && method === "POST" && segments[2] === "reload") {
    ensureKeysFolder();
    const kinds = ["openrouter", "nvidia", "experiential", "deepseek", "openai", "ollama", "opencode-go"];
    const results: Array<Record<string, unknown>> = [];
    for (const kind of kinds) {
      const key = readProviderKeyFromFile(kind);
      if (!key) continue;
      const saved = await saveProviderKey(db, { kind, apiKey: key });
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
    const result = await saveProviderKey(db, {
      kind: decodeURIComponent(segments[2]),
      apiKey: typeof body.apiKey === "string" ? body.apiKey : "",
      name: typeof body.name === "string" ? body.name : undefined,
      baseUrl: typeof body.baseUrl === "string" ? body.baseUrl : undefined,
    });
    sendJson(res, 200, result);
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
    const baseUrl = typeof body.baseUrl === "string" && body.baseUrl ? body.baseUrl : DEFAULT_BASE_URLS[kind] ?? "";
    if (kind !== "echo" && !baseUrl) throw new ApiError(ErrorCodes.BAD_REQUEST, "baseUrl is required for this provider kind");
    const keyRef = typeof body.apiKey === "string" && body.apiKey ? `provider:${ulid()}` : typeof body.keyRef === "string" ? body.keyRef : null;
    if (keyRef && typeof body.apiKey === "string" && body.apiKey) {
      const { setSecret, writeProviderKeyToFile } = await import("#platform");
      setSecret(keyRef, body.apiKey);
      writeProviderKeyToFile(kind, body.apiKey);
    }
    const provider = addProvider(db, { kind, name: typeof body.name === "string" ? body.name : undefined, baseUrl, keyRef });
    let synced = 0;
    let syncError: string | undefined;
    try {
      synced = await syncProvider(provider.id);
    } catch (err) {
      syncError = err instanceof Error ? err.message : String(err);
    }
    sendJson(res, 201, { ...providerView(provider), synced, syncError });
    return;
  }
  if (action === "providers" && method === "DELETE" && segments[2]) {
    deleteProvider(db, segments[2]);
    sendJson(res, 200, { ok: true });
    return;
  }
  if (action === "models" && method === "GET") {
    sendJson(res, 200, listModelRows(db));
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
    createRouteToken(db, String(body.sessionId), token, budgetUsd);
    sendJson(res, 201, { token });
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
    if (!Array.isArray(body.routes)) throw new ApiError(ErrorCodes.BAD_REQUEST, "'routes' must be an array");
    const grant = createGrant(db, {
      routes: body.routes as Array<{ provider?: string; model: string }>,
      maxUsd: Number(body.maxUsd ?? 0),
      expiresAt: typeof body.expiresAt === "string" ? body.expiresAt : new Date(Date.now() + 7_200_000).toISOString(),
      evidence: body.evidence,
    });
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

function streamCompletion(
  res: ServerResponse,
  json: Record<string, unknown>,
  meta: { provider: string; model: string; costUsd: number; classification: string; inputTokens: number; outputTokens: number; estimated: boolean },
): void {
  res.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
    connection: "keep-alive",
  });
  const choices = (json.choices ?? []) as Array<Record<string, unknown>>;
  const message = (choices[0]?.message ?? {}) as Record<string, unknown>;
  const content = typeof message.content === "string" ? message.content : "";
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
  res.write(
    `data: ${JSON.stringify({
      usage: { prompt_tokens: meta.inputTokens, completion_tokens: meta.outputTokens },
      infaix: { provider: meta.provider, model: meta.model, costUsd: meta.costUsd, classification: meta.classification, estimated: meta.estimated },
    })}\n\n`,
  );
  res.write("data: [DONE]\n\n");
  res.end();
}

async function handleChat(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const token = bearer(req);
  const routeToken = lookupRouteToken(db, token);
  if (!routeToken) throw new ApiError(ErrorCodes.UNAUTHORIZED, "valid route token required", 401);

  const body = await readBody(req);
  const model = typeof body.model === "string" ? body.model : "";
  if (!model) throw new ApiError(ErrorCodes.BAD_REQUEST, "'model' is required");
  const route = resolveRoute(db, model);
  if (!route) {
    throw new ApiError(ErrorCodes.SPEND_DENIED, "unknown price for this model", 402, {
      reason: "unknown_price",
      model,
      suggestions: ["run: infaix models sync", "pick a listed route: infaix models"],
    });
  }

  const maxTokens = Math.min(Math.max(Number(body.max_tokens ?? 2048), 1), 32_768);
  const promptChars = JSON.stringify(body.messages ?? []).length;
  const estimatedCostUsd = estimateCost(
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
  };
  const eligibility = evaluateEligibility(routeInfo, {
    now: Date.now(),
    freeVerifyTtlMs: 24 * 60 * 60 * 1000,
    priceTtlMs: 7 * 24 * 60 * 60 * 1000,
    estimatedCostUsd,
    grants: listGrants(db),
  });
  if (!eligibility.allowed) {
    throw new ApiError(ErrorCodes.SPEND_DENIED, eligibility.reason, 402, {
      model,
      reason: eligibility.reason,
      suggestions: eligibility.suggestions ?? [],
    });
  }

  const budget = checkBudget(db, routeToken.session_id, estimatedCostUsd, routeToken.budget_usd);
  if (!budget.allowed) {
    throw new ApiError(ErrorCodes.SPEND_DENIED, budget.reason, 402, { model, reason: budget.reason });
  }

  const key = resolveProviderKey(route.kind, route.key_ref);
  if (route.kind !== "echo" && route.classification !== "local" && !key.value) {
    throw new ApiError(ErrorCodes.SPEND_DENIED, `no credential for provider '${route.kind}'`, 402, {
      model,
      reason: "credential_missing",
      suggestions: [`infaix providers add ${route.kind}`],
    });
  }

  const reservationId = ulid();
  reserve(db, reservationId, routeToken.session_id, route.model, estimatedCostUsd);
  const controller = new AbortController();
  const onClose = () => controller.abort();
  req.on("close", onClose);
  try {
    const result = await chat(
      route.kind,
      { kind: route.kind, baseUrl: route.base_url, apiKey: key.value },
      body,
      controller.signal,
      routeToken.session_id,
    );
    const usage = (result.json.usage ?? {}) as Record<string, unknown>;
    const inputTokens = Number(usage.prompt_tokens ?? usage.input_tokens ?? 0) || Math.ceil(promptChars / 4);
    const outputTokens =
      Number(usage.completion_tokens ?? usage.output_tokens ?? 0) ||
      Math.ceil(
        String(
          ((result.json.choices as Array<Record<string, unknown>> | undefined)?.[0]?.message as Record<string, unknown> | undefined)?.content ?? "",
        ).length / 4,
      );
    const costUsd = route.price_in === null || route.price_out === null ? 0 : inputTokens * route.price_in + outputTokens * route.price_out;
    const estimated = !result.json.usage;
    const meta = {
      provider: route.kind,
      model: route.model,
      costUsd,
      classification: eligibility.classification,
      inputTokens,
      outputTokens,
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
    });
    if (eligibility.classification === "paid_approved" && eligibility.grantId) {
      incrementGrantUsage(db, eligibility.grantId, costUsd);
    }
    release(db, reservationId);

    if (body.stream) {
      streamCompletion(res, result.json, meta);
    } else {
      sendJson(res, 200, {
        ...result.json,
        usage: { prompt_tokens: inputTokens, completion_tokens: outputTokens },
        infaix: { provider: route.kind, model: route.model, costUsd, classification: eligibility.classification, estimated },
      });
    }
  } catch (err) {
    release(db, reservationId);
    throw err;
  } finally {
    req.off("close", onClose);
  }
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
    throw new ApiError(ErrorCodes.NOT_FOUND, "not found", 404);
  } catch (err) {
    const status = err instanceof ApiError ? err.status : 500;
    const body = errorBody(err);
    if (body.error.message) body.error.message = redactSecrets(body.error.message);
    sendJson(res, status, body);
  }
});

server.listen(PORT, HOST, () => {
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : PORT;
  ensureDir(dataPath("run"));
  writeJson(dataPath("run", "gate.json"), { port, pid: process.pid, startedAt: new Date().toISOString() }, { mode: 0o600 });
  console.log(`[gate] listening on http://${HOST}:${port}`);
});

function shutdown(): void {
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
