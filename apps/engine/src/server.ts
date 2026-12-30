import fs from "node:fs";
import path from "node:path";
import { agentFor, agentList, agentModels, isAgentRoute } from "./agents.ts";
import { Checker } from "./checks.ts";
import { timingSafeEqual } from "node:crypto";
import { fileURLToPath } from "node:url";
import type { IncomingMessage, ServerResponse } from "node:http";
import { ApiError, AUTO, ErrorCodes, createEvent, ulid, errorBody, modelText, timeText, whyText } from "#contracts";
import type { InfaixEvent, RunRequest, Settings } from "#contracts";
import {
  appendEvent,
  createProject,
  createSession,
  findProjectByRoot,
  getApproval,
  getProject,
  getSession,
  getSettings,
  sessionHistory,
  listApprovals,
  listEvents,
  listProjects,
  listSessions,
  putSettings,
  deleteSession,
  renameSession, newestEventId } from "#store";
import type { Db } from "#store";
import { redactSecrets } from "#security";
import { GateError, callGate } from "#runtime";
import { Selector, changeMyModels, myModels, readOrder } from "./selector.ts";
import type { MyModels } from "./selector.ts";
import type { ModelRoute } from "./harness.ts";
import { boxFor, dataPath, ensureKeysFolder, keysFilePath, keysFolder, openDisks, openPath, pickFolder, replacePictures, unmark, VERSION } from "#platform";
import { codeMap } from "./codemap.ts";
import { listProjectFiles, mentionProjectFiles, openProjectFile, readProjectFile, requireProjectDir, saveProjectFile } from "./files.ts";
import { sessionTrace } from "./trace.ts";
import { abortRun as abortSessionRun, anyRun, decideToolApproval, getRun, startRun, steerRun, unsteerRun, waitingFor, type RunOutcome, type SupervisorDeps } from "./supervisor.ts";
import { hasCopy } from "./copies.ts";
import { TEMPLATES } from "./templates.ts";
import { assertModeAllowed, checkpointBlobDir, checkpointForTurn, cutOffNotice, engineHook, readTrusted, handleHarnessRoute, isMode, isTrusted, prepareRun, sessionMode, subagentRunner } from "./harness.ts";
import { MAX_ATTACHED, takeAttachment } from "./attach.ts";
import { Waits } from "./waits.ts";
import type { Wait } from "./waits.ts";
import { dropSynced, skillSyncState, syncOnLaunch, syncSkills } from "./skill-sync.ts";
import { MAX_PINNED, builtinsReady, listSkills, pinnedSkillText, skillBody } from "./skills.ts";
import { McpHub } from "./mcp.ts";
import { Team } from "./team.ts";
import { MissionRunner, checksRunning } from "./missions.ts";
import { IdempotencyKeys } from "./idempotency.ts";
import { Ide } from "./ide.ts";
import { OWN_SERVER, callOwnTool, ownTools } from "./own-tools.ts";
import { Jobs } from "./jobs.ts";
import { DRAFT_GUIDE, DRAFT_REQUEST, decideDraft, decideNote, forgetNote, notesText, notesView, readDrafts, writeNote } from "./learn.ts";
import { forgetOutputs, outputDir } from "./outputs.ts";

const PUBLIC_DIR = fileURLToPath(new URL("../public/", import.meta.url));
const STATIC_FILES: Record<string, { file: string; type: string }> = {
  "/": { file: "index.html", type: "text/html; charset=utf-8" },
  "/app": { file: "index.html", type: "text/html; charset=utf-8" },
  "/app/": { file: "index.html", type: "text/html; charset=utf-8" },
  "/app.js": { file: "app.js", type: "text/javascript; charset=utf-8" },
  "/style.css": { file: "style.css", type: "text/css; charset=utf-8" },
  "/fonts/Inter.ttf": { file: "fonts/Inter.ttf", type: "font/ttf" },
  "/fonts/SpaceGrotesk.ttf": { file: "fonts/SpaceGrotesk.ttf", type: "font/ttf" },
};

const hubs = new WeakMap<EngineState, McpHub>();
export function mcpFor(state: EngineState): McpHub {
  let hub = hubs.get(state);
  if (!hub) hubs.set(state, (hub = new McpHub(state.broadcast)));
  return hub;
}

const ides = new WeakMap<EngineState, Ide>();
function ideFor(state: EngineState): Ide {
  let ide = ides.get(state);
  if (!ide) {
    ide = new Ide({
      gateUrl: state.gateUrl,
      createRoute: (sessionId, model, budgetUsd) => createRoute(state, sessionId, model, budgetUsd),
      revokeRoute: (token) => depsFor(state).revokeRoute(token),
      mcp: mcpFor(state),
      jobs: () => jobsFor(state),
      usage: () => gateAdmin(state, "/usage/buckets"),
      db: state.db,
      model: () => getSettings(state.db).model,
      pick: (model) => (model === AUTO ? readyModels(state)[0] : model),
      // A command left running keeps files of its folder open.
      busy: (sessionId) => Boolean(getRun(sessionId)) || startingTurns.has(sessionId) || jobsFor(state).list(sessionId).some((job) => job.running),
      newSession: (rootPath, title) => {
        const project = findProjectByRoot(state.db, rootPath) ?? createProject(state.db, { name: path.basename(rootPath), rootPath });
        const session = createSession(state.db, { projectId: project.id, title });
        state.broadcast(createEvent("session.created", session, { sessionId: session.id, projectId: project.id }));
        return session.id;
      },
    });
    ides.set(state, ide);
  }
  return ide;
}

const teams = new WeakMap<EngineState, Team>();
export function teamFor(state: EngineState): Team {
  let team = teams.get(state);
  if (!team) {
    team = new Team({
      startTurn: (sessionId, input, onSettled) => startTurn(state, sessionId, { ...input, onSettled }),
      openSession: (root, title) => openSession(state, root, title).id,
      sessionExists: (id) => Boolean(getSession(state.db, id)),
      abort: (sessionId) => void abortSessionRun(depsFor(state), sessionId),
      trusted: isTrusted,
      requireRoot: requireProjectDir,
      broadcast: state.broadcast,
    });
    teams.set(state, team);
  }
  return team;
}

/** A new session in the project at `rootPath`, which is registered when it is new. */
function openSession(state: EngineState, rootPath: string, title: string, profile?: string) {
  let project = findProjectByRoot(state.db, rootPath);
  if (!project) {
    const real = requireProjectDir(rootPath);
    project = findProjectByRoot(state.db, real) ?? createProject(state.db, { name: path.basename(real) || real, rootPath: real });
  }
  const session = createSession(state.db, { projectId: project.id, title, profile });
  state.broadcast(createEvent("session.created", session, { sessionId: session.id, projectId: project.id }));
  return session;
}

export interface EngineState {
  db: Db;
  token: string;
  port: number;
  version: string;
  startedAt: number;
  gateUrl: string;
  gateAdminToken: string;
  listeners: Set<(event: InfaixEvent) => void>;
  broadcast: (event: InfaixEvent) => void;
  shutdown?: () => void;
}

function safeEqual(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
  res.end(text);
}

function bearer(req: IncomingMessage): string {
  const header = req.headers.authorization ?? "";
  return header.startsWith("Bearer ") ? header.slice(7).trim() : "";
}

const rawBodies = new WeakMap<IncomingMessage, Promise<string>>();

/** The request body as text. It can only be read once from the socket, so it is kept for a second reader. */
function readRaw(req: IncomingMessage): Promise<string> {
  let raw = rawBodies.get(req);
  if (!raw) rawBodies.set(req, (raw = collectBody(req)));
  return raw;
}

async function collectBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  // Files come as text, which makes them a third longer.
  const most = req.url === "/v1/attachments" ? MAX_ATTACHED * 1.5 : 5 * 1024 * 1024;
  for await (const chunk of req) {
    const buffer = chunk as Buffer;
    size += buffer.length;
    if (size > most) throw new ApiError(ErrorCodes.BAD_REQUEST, "request body too large", 413);
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const raw = await readRaw(req);
  if (!raw) return {};
  try {
    return JSON.parse(raw) as Record<string, unknown>;
  } catch {
    throw new ApiError(ErrorCodes.BAD_REQUEST, "invalid JSON body");
  }
}

function checkHostAndOrigin(req: IncomingMessage, port: number): void {
  const host = req.headers.host ?? "";
  const allowedHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`]);
  if (host && !allowedHosts.has(host)) {
    throw new ApiError(ErrorCodes.FORBIDDEN_ORIGIN, `foreign Host header: ${host}`, 403);
  }
  const origin = req.headers.origin;
  if (origin) {
    const allowedOrigins = new Set([
      `http://127.0.0.1:${port}`,
      `http://localhost:${port}`,
      "tauri://localhost",
      "http://tauri.localhost",
    ]);
    if (!allowedOrigins.has(origin)) throw new ApiError(ErrorCodes.FORBIDDEN_ORIGIN, `foreign Origin: ${origin}`, 403);
  }
}

async function gateAdmin<T>(
  state: EngineState,
  pathname: string,
  init: { method?: string; body?: string } = {},
): Promise<T> {
  let response: Response;
  let text: string;
  try {
    response = await fetch(`${state.gateUrl}/admin${pathname}`, {
      method: init.method ?? "GET",
      headers: { authorization: `Bearer ${state.gateAdminToken}`, "content-type": "application/json" },
      body: init.body,
      // A turn waits for its route, and its chat takes no other message meanwhile. The rest may ask every provider.
      signal: AbortSignal.timeout(pathname === "/routes" ? 30_000 : 300_000),
    });
    text = await response.text();
  } catch (err) {
    if ((err as Error).name !== "TimeoutError") throw err;
    throw new ApiError(ErrorCodes.PROVIDER_ERROR, "The spend gate did not answer in time. Try again.", 504);
  }
  if (!response.ok) {
    let message = text.slice(0, 400);
    let code: string = ErrorCodes.PROVIDER_ERROR;
    try {
      const parsed = JSON.parse(text) as { error?: { code?: string; message?: string } };
      if (parsed.error?.code) code = parsed.error.code;
      if (parsed.error?.message) message = parsed.error.message;
    } catch {
      // plain text
    }
    throw new ApiError(code, message, response.status);
  }
  return (text ? JSON.parse(text) : {}) as T;
}

async function gateUp(state: EngineState): Promise<boolean> {
  try {
    const response = await fetch(`${state.gateUrl}/health`, { signal: AbortSignal.timeout(1200) });
    return response.ok;
  } catch {
    return false;
  }
}

/** Largest conversation we keep, even on bigger models: every step resends all of it, and that is what costs money. */
const MAX_CONTEXT_TOKENS = 200_000;

async function createRoute(
  state: EngineState,
  sessionId: string,
  model: string,
  budgetUsd?: number,
  parentSessionId?: string,
): Promise<ModelRoute> {
  if (isAgentRoute(model)) throw new ApiError(ErrorCodes.BAD_REQUEST, "Another agent cannot do this. Choose a model first");
  const [first, ...others] = model === AUTO ? readyModels(state) : [model];
  const route = await gateAdmin<{ token: string; contextTokens?: number; otherTokens?: Array<number | null> }>(state, "/routes", {
    method: "POST",
    body: JSON.stringify({ sessionId, model: first, others, budgetUsd, parentSessionId }),
  });
  const limit = (tokens: number | null | undefined) => (tokens ? Math.min(tokens, MAX_CONTEXT_TOKENS) : undefined);
  return {
    token: route.token,
    model: first,
    contextLimit: limit(route.contextTokens),
    fallbacks: model === AUTO ? others.map((other, at) => ({ model: other, contextLimit: limit(route.otherTokens?.[at]) })) : undefined,
  };
}

const selectors = new WeakMap<EngineState, Selector>();
function selectorFor(state: EngineState): Selector {
  let selector = selectors.get(state);
  if (!selector) selectors.set(state, (selector = new Selector()));
  return selector;
}

const waitTables = new WeakMap<EngineState, Waits>();
/** The words a chat goes on with when a turn broke off. */
const GO_ON = "Continue from where you stopped.";

const waitView = (wait: Wait | undefined) => (wait ? { model: wait.model, at: wait.at, time: timeText(wait.at), starting: wait.state === "starting" } : {});

/** When a model, or one of the order, can be asked. Undefined when only the user can change that. */
const nextAsk = (state: EngineState, model: string) => selectorFor(state).nextAt(model === AUTO ? getSettings(state.db).modelOrder : [model]);

/** Chats that wait until a model can be asked again. */
export function waitsFor(state: EngineState): Waits {
  let waits = waitTables.get(state);
  if (!waits) {
    waits = new Waits({
      file: () => dataPath("waits.json"),
      start: (wait) => startTurn(state, wait.sessionId, { text: wait.text, model: wait.model, mode: wait.mode, skills: wait.skills, waited: true }),
      readyAt: (model) => {
        const at = nextAsk(state, model);
        return at === "now" ? undefined : (at ?? new Date(Date.now() + 3_600_000).toISOString());
      },
      busy: (id) => Boolean(getRun(id)) || startingTurns.has(id),
      exists: (id) => Boolean(getSession(state.db, id)),
      changed: (id, wait) => state.broadcast(createEvent("chat.wait", waitView(wait), { sessionId: id })),
      gaveUp: (wait) => {
        // Kept in the chat, because nobody may be looking when it happens.
        const lost = wait.text === GO_ON ? "" : ` This message was not sent:\n\n${replacePictures(wait.text, (name) => `\n\n[Picture: ${name}]`)}`;
        state.broadcast(createEvent("agent.note", { text: `This chat has stopped waiting for a model.${lost}` }, { sessionId: wait.sessionId }));
      },
    });
    waitTables.set(state, waits);
  }
  return waits;
}

/** Ends the waiting. Words that never reached the chat go back into the message box. */
function stopWaiting(state: EngineState, sessionId: string): void {
  const wait = waitsFor(state).cancel(sessionId);
  if (wait && wait.text !== GO_ON) state.broadcast(createEvent("message.unheard", { text: wait.text }, { sessionId }));
}

/** From most careful to least. */
const CARE: Settings["mode"][] = ["plan", "default", "accept-edits", "bypass"];

/** A message is in the chat. One that waited goes on from there next time, never from the start; yours ends the waiting. */
function arrived(state: EngineState, sessionId: string, input: TurnInput): void {
  if (input.waited) waitsFor(state).continueWith(sessionId, GO_ON);
  else stopWaiting(state, sessionId);
}

/** A turn ended: a chat that waited is done, or waits again; one that broke off at a limit may start to wait. */
function waitOrNot(state: EngineState, sessionId: string, model: string, mode: string, input: TurnInput, result: RunOutcome): void {
  const waits = waitsFor(state);
  const limit = !result.ok && !result.aborted && (result.why === "busy" || result.why === "used_up" || result.why === "down" || (model === AUTO && result.why !== undefined && result.why !== "your_limit"));
  // A turn that may use only some tools must not go on with all of them.
  if (!limit || input.allowedTools !== undefined || nextAsk(state, model) === undefined) return waits.done(sessionId);
  if (waits.get(sessionId)) {
    waits.failed(sessionId, result.retryAt);
  } else if (getSettings(state.db).waitAtLimits) {
    try {
      waits.add({ sessionId, text: GO_ON, model, mode, skills: Array.isArray(input.skills) ? (input.skills as string[]) : undefined });
    } catch {
      // Fifty chats wait already. This one stops, as it would without waiting.
    }
  }
}

/** The user's order without the models that are resting. Refuses instead of asking one that said to wait. */
function readyModels(state: EngineState): string[] {
  const order = getSettings(state.db).modelOrder;
  if (order.length === 0) throw new ApiError(ErrorCodes.BAD_REQUEST, "Set up your order first, in Settings, Models");
  const ready = selectorFor(state).ready(order);
  if (ready.length === 0) throw new ApiError(ErrorCodes.CONFLICT, `No model in your order can be asked right now.\n${selectorFor(state).explain(order)}`, 503, { resting: true });
  return ready;
}

/** Asks a model to call a tool, as an agent will. Lists do not say which models can. */
async function tryModel(state: EngineState, model: string): Promise<{ ok: boolean; detail: string }> {
  const { token } = await createRoute(state, `try-${Date.now()}`, model, 0.02);
  try {
    const tools = [{ type: "function", function: { name: "ready", description: "Say that you are ready.", parameters: { type: "object", properties: {} } } }];
    const turn = await callGate({ gateUrl: state.gateUrl, routeToken: token, sessionId: "try", model, signal: AbortSignal.timeout(60_000) }, [{ role: "user", content: "Call the tool named ready. Do not answer in words." }], tools, 1024);
    if (!turn.toolCalls.some((call) => call.name === "ready")) return { ok: false, detail: `${modelText(model)} answered, but did not use the tool it was given. An agent needs that.` };
    selectorFor(state).worked(model);
    return { ok: true, detail: `${modelText(model)} works` };
  } catch (err) {
    if (err instanceof GateError && err.why) {
      selectorFor(state).rest(model, err.why, err.retryAt);
      return { ok: false, detail: whyText(model, err.why, err.retryAt) };
    }
    return { ok: false, detail: (err as Error).name === "TimeoutError" ? `${modelText(model)} did not answer in a minute` : redactSecrets(err instanceof Error ? err.message : String(err)) };
  } finally {
    await depsFor(state).revokeRoute(token);
  }
}

/** What may wait for a client that does not read. */
const MAX_UNREAD = 64_000_000;

/** Routes that can make a model usable again. */
const WAKES = /^\/v1\/(models\/sync|keys\/reload|providers(\/.*)?)$/;

/** The page only runs its own files, and no other page can show it in a frame and steal a click on Allow. */
const PAGE_HEADERS = {
  "content-security-policy": "default-src 'self'; img-src 'self' data: blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
};

function serveStatic(pathname: string, res: ServerResponse): boolean {
  const entry = STATIC_FILES[pathname];
  if (!entry) return false;
  try {
    const content = fs.readFileSync(path.join(PUBLIC_DIR, entry.file));
    res.writeHead(200, { "content-type": entry.type, "cache-control": "no-store", ...PAGE_HEADERS });
    res.end(content);
    return true;
  } catch {
    return false;
  }
}

const checkers = new WeakMap<EngineState, Checker>();
export function checkerFor(state: EngineState): Checker {
  let checker = checkers.get(state);
  if (!checker) checkers.set(state, (checker = new Checker()));
  return checker;
}

function depsFor(state: EngineState): SupervisorDeps {
  return {
    db: state.db,
    broadcast: state.broadcast,
    gateUrl: state.gateUrl,
    revokeRoute: async (token: string) => {
      try {
        await fetch(`${state.gateUrl}/admin/routes/${encodeURIComponent(token)}`, {
          method: "DELETE",
          headers: { authorization: `Bearer ${state.gateAdminToken}` },
        });
      } catch {
        // gate gone
      }
    },
    onApprovalRequested: (request, approval) =>
      void engineHook(state.broadcast, "Notification", prepareRun(request.projectRoot, getSettings(state.db)).hooks, request.sessionId, request.projectRoot, {
        message: "InfaixCode needs your approval",
        approval,
      }).catch(() => undefined),
    checkFile: (request, file, before, after) => checkerFor(state).check(request.projectRoot, file, before, after),
    callTool: async (server, tool, args, request) =>
      server === OWN_SERVER
        ? callOwnTool(
            {
              db: state.db,
              sessionId: request.sessionId,
              projectId: request.projectId,
              broadcast: state.broadcast,
              projectRoot: request.projectRoot,
              jobs: jobsFor(state),
              skills: () => readTrusted(request.projectRoot, (trusted) => skillsFor(state, request.projectRoot, trusted)),
            },
            tool,
            args,
          ).catch((err: unknown) => ({ ok: false, output: err instanceof Error ? err.message : String(err) }))
        : mcpFor(state).call(server, tool, args),
    startJob: (request, command) => jobsFor(state).start(request.sessionId, command, request.projectRoot),
    onModel: (model, failure) => (failure?.why ? selectorFor(state).rest(model, failure.why, failure.retryAt) : selectorFor(state).worked(model)),
    runTask: subagentRunner(() => depsFor(state), state.db, (...route) => createRoute(state, ...route)),
  };
}


export interface TurnInput {
  text: string;
  mode?: unknown;
  model?: unknown;
  maxTurns?: unknown;
  allowedTools?: unknown;
  /** Skill ids pinned to this turn (built-in Infaix skills, user or trusted-project skills). */
  skills?: unknown;
  /** You pressed "Save as a skill": the agent may propose one in this turn. */
  draft?: boolean;
  /** Started by itself, after waiting for a model. */
  waited?: boolean;
  /** Called once the turn ends, after the Stop hook is queued. */
  onSettled?: (outcome: RunOutcome) => void;
}

const jobTables = new WeakMap<EngineState, Jobs>();
export function jobsFor(state: EngineState): Jobs {
  let jobs = jobTables.get(state);
  if (!jobs) {
    jobs = new Jobs((sessionId) => state.broadcast(createEvent("jobs.updated", { jobs: jobs!.list(sessionId) }, { sessionId })));
    jobTables.set(state, jobs);
  }
  return jobs;
}

function skillsFor(state: EngineState, projectRoot: string, trusted: boolean) {
  const all = listSkills({ projectRoot, trusted });
  return getSettings(state.db).ecc ? all : all.filter((skill) => skill.source !== "ecc");
}

/** A turn with this many steps that ended well may be worth writing down. Offered once per chat, and only drafted when you ask. */
const SKILL_WORTH_STEPS = 8;
const offeredSkill = new Set<string>();

function offerSkill(state: EngineState, sessionId: string, since: string): void {
  if (offeredSkill.has(sessionId)) return;
  const steps = listEvents(state.db, { sessionId, since, limit: 5000 }).filter((event) => event.type === "tool.finished");
  const last = steps.at(-1)?.payload as { ok?: boolean } | undefined;
  if (steps.length < SKILL_WORTH_STEPS || !last?.ok) return;
  offeredSkill.add(sessionId);
  state.broadcast(createEvent("skill.offer", { steps: steps.length }, { sessionId }));
}

const missionRunners = new WeakMap<EngineState, MissionRunner>();
export function missionsFor(state: EngineState): MissionRunner {
  let runner = missionRunners.get(state);
  if (!runner) {
    runner = new MissionRunner({
      startTurn: (sessionId, text, skills, model, onSettled) => startTurn(state, sessionId, { text, skills, model, onSettled }),
      projectRootOf: (sessionId) => {
        const s = getSession(state.db, sessionId);
        if (!s) return undefined;
        return (s.projectId ? getProject(state.db, s.projectId)?.rootPath : undefined) ?? process.cwd();
      },
      trusted: (root) => isTrusted(root),
      abort: (sessionId) => void abortSessionRun(depsFor(state), sessionId),
      broadcast: state.broadcast,
    });
    missionRunners.set(state, runner);
  }
  return runner;
}

/** Sessions whose turn is being prepared (hooks, route token) but not yet handed to the supervisor. */
const startingTurns = new Set<string>();
/** Of those, the ones you stopped before the agent was running. */
const stoppedEarly = new Set<string>();

function goOnUnlessStopped(sessionId: string): void {
  if (stoppedEarly.has(sessionId)) throw new ApiError(ErrorCodes.CONFLICT, "Stopped before the agent started", 409, { reason: "stopped" });
}

/** Skills that are always on need about 3000 tokens. A model with less room than this is better off without them. */
const ALWAYS_NEEDS = 32_000;

/** The skills that go with every message, without the ones you pinned anyway. */
function alwaysText(ids: string[], pinned: unknown): string {
  const all = listSkills();
  const wanted = ids.filter((id) => !(Array.isArray(pinned) && pinned.includes(id)) && all.some((skill) => skill.id === id));
  return pinnedSkillText(wanted, all, 'These skills are always on. Where one of them names a "Skill" tool, use find_skills and load_skill. What the user says comes before any skill.').text;
}

/** The model that answered last in this chat. */
function lastModel(state: EngineState, sessionId: string): string | undefined {
  // Not from the usage records: those also hold summaries and subagents, and a provider's own name for a model.
  const rows = state.db.prepare("SELECT type, payload_json AS payload FROM events WHERE session_id = ? AND type IN ('message.user', 'model.switched') ORDER BY id DESC LIMIT 40").all(sessionId) as Array<{ type: string; payload: string }>;
  for (const row of rows) {
    const { model, to } = JSON.parse(row.payload) as { model?: unknown; to?: unknown };
    const found = row.type === "model.switched" ? to : model;
    if (typeof found === "string") return found;
  }
  return undefined;
}

/** Saves the favourites and the models used last, and tells every open app and terminal. */
function keepMyModels(state: EngineState, patch: Partial<Settings>): MyModels {
  const mine = myModels(putSettings(state.db, patch));
  state.broadcast(createEvent("models.mine", mine, {}));
  return mine;
}

/** Start one agent turn in a session (messages + custom commands). Throws ApiError on refusal. */
export async function startTurn(state: EngineState, sessionId: string, input: TurnInput): Promise<void> {
  const session = getSession(state.db, sessionId);
  if (!session) throw new ApiError(ErrorCodes.NOT_FOUND, "session not found", 404);
  // Reserve the session before the first await, so two concurrent sends cannot both pass this check.
  if (getRun(sessionId) || startingTurns.has(sessionId)) {
    throw new ApiError(ErrorCodes.CONFLICT, "a run is already active for this session", 409);
  }
  startingTurns.add(sessionId);
  try {
    await prepareAndStartTurn(state, sessionId, session, input);
  } finally {
    startingTurns.delete(sessionId);
    stoppedEarly.delete(sessionId);
  }
}

async function prepareAndStartTurn(
  state: EngineState,
  sessionId: string,
  session: NonNullable<ReturnType<typeof getSession>>,
  input: TurnInput,
): Promise<void> {
  const text = input.text.trim();
  if (!text) throw new ApiError(ErrorCodes.BAD_REQUEST, "'text' is required");
  const project = session.projectId ? getProject(state.db, session.projectId) : undefined;
  const projectRoot = project?.rootPath ?? process.cwd();
  const cutOff = cutOffNotice(projectRoot);
  if (cutOff) throw new ApiError(ErrorCodes.CONFLICT, cutOff, 409);
  const settings = getSettings(state.db);
  await builtinsReady();
  const prepared = prepareRun(projectRoot, settings);
  const requested = typeof input.mode === "string" ? input.mode : undefined;
  if (requested !== undefined && !isMode(requested)) throw new ApiError(ErrorCodes.BAD_REQUEST, `unknown mode '${requested}'`);
  const mode = requested ?? sessionMode(state.db, sessionId) ?? prepared.mode ?? settings.mode;
  assertModeAllowed(mode);
  const model = typeof input.model === "string" && input.model ? input.model : (prepared.model ?? settings.model);
  const maxTurns =
    typeof input.maxTurns === "number" ? Math.min(Math.max(Math.floor(input.maxTurns), 1), 50) : settings.maxTurns;
  const allowedTools = Array.isArray(input.allowedTools) ? input.allowedTools.filter((t): t is string => typeof t === "string") : undefined;
  const pinned = readTrusted(projectRoot, (trusted) => pinnedSkillText(input.skills, listSkills({ projectRoot, trusted })));
  if (pinned.unknown.length) throw new ApiError(ErrorCodes.BAD_REQUEST, `unknown skill '${pinned.unknown[0]}'`);
  // Kept with the message, so the app can say which skills a job had.
  const skillsUsed = pinned.text && Array.isArray(input.skills) ? { skills: input.skills as string[] } : {};
  const history = sessionHistory(state.db, sessionId);
  const before = lastModel(state, sessionId);
  const extraContext: string[] = [];
  if (pinned.text) extraContext.push(pinned.text);
  const first: string[] = [];
  if (history.length === 0) {
    const started = await engineHook(state.broadcast, "SessionStart", prepared.hooks, sessionId, projectRoot);
    first.push(...started.additionalContext);
  }
  const submit = await engineHook(state.broadcast, "UserPromptSubmit", prepared.hooks, sessionId, projectRoot, { input: text, prompt: text });
  if (submit.blocked) throw new ApiError(ErrorCodes.BAD_REQUEST, `prompt blocked by hook: ${submit.reason ?? "no reason given"}`);
  const now = [...submit.additionalContext];
  if (input.draft) extraContext.push(DRAFT_GUIDE);
  // A chat without a project has nothing its notes could be about.
  extraContext.push(project ? notesText(projectRoot) : "");
  now.unshift(...first);
  now.push(jobsFor(state).note(sessionId));

  const onFinish = (result: RunOutcome) => {
    void engineHook(state.broadcast, "Stop", prepared.hooks, sessionId, projectRoot).catch(() => undefined);
    input.onSettled?.(result);
    if (!input.onSettled && !input.draft) waitOrNot(state, sessionId, model, mode, input, result);
    if (result.unread?.length) goOnWith(state, sessionId, result, input);
    if (result.ok && !result.aborted && !result.cut && !input.onSettled && !input.draft) offerSkill(state, sessionId, asked);
  };
  let asked = "";
  if (isAgentRoute(model)) {
    if (allowedTools) throw new ApiError(ErrorCodes.BAD_REQUEST, "This limits which tools may be used, and another agent cannot promise that. Choose a model");
    const agent = agentFor(model, settings, mode, prepared.trusted);
    agent.resume = ownConversation(state, sessionId, agent.id);
    goOnUnlessStopped(sessionId);
    const userEvent = createEvent("message.user", { text, agent: agent.id, ...skillsUsed }, { sessionId, projectId: project?.id });
    state.broadcast(userEvent);
    arrived(state, sessionId, input);
    asked = userEvent.id;
    jobsFor(state).heard(sessionId);
    if (session.title === "New session") renameSession(state.db, sessionId, text.slice(0, 60));
    const started = startRun(depsFor(state), {
      type: "run", sessionId, projectId: project?.id, projectRoot, text, history, model, mode, maxTurns,
      gateUrl: "", routeToken: "", instructions: "",
      // It has its own instructions. It gets what you pinned, and the project's notes the first time.
      context: [...now, pinned.text, project && !agent.resume ? notesText(projectRoot) : ""].filter(Boolean).join("\n\n") || undefined,
      policy: prepared.policy, hooks: prepared.hooks, checkpoint: checkpointForTurn(state.db, sessionId, userEvent.id), outside: agent,
    }, onFinish);
    if (!started) throw new ApiError(ErrorCodes.CONFLICT, "a run is already active for this session", 409);
    return;
  }
  const servers = allowedTools || mode === "plan" ? { tools: [], allow: [] } : await mcpFor(state).tools();
  const background = !allowedTools && mode !== "plan";
  const own = allowedTools ? [] : ownTools({ watched: !input.onSettled, skills: skillsFor(state, projectRoot, prepared.trusted), notes: Boolean(project) && mode !== "plan", background, draft: input.draft });
  await startWithRoute(state, sessionId, model, ({ token: routeToken, model: first, contextLimit }) => {
    goOnUnlessStopped(sessionId);
    // Only now: a message that no model can take must not stay in the history without an answer.
    const always = allowedTools || (contextLimit ?? 0) < ALWAYS_NEEDS ? [] : settings.alwaysSkills;
    const userEvent = createEvent("message.user", { text, model: first, ...(model === AUTO ? { auto: true } : {}), ...skillsUsed, ...(always.length ? { always } : {}) }, { sessionId, projectId: project?.id });
    state.broadcast(userEvent);
    arrived(state, sessionId, input);
    asked = userEvent.id;
    jobsFor(state).heard(sessionId);
    if (session.title === "New session") renameSession(state.db, sessionId, text.slice(0, 60));
    return {
      type: "run",
      sessionId,
      projectId: project?.id,
      projectRoot,
      text,
      history,
      model: first,
      mode,
      maxTurns,
      gateUrl: state.gateUrl,
      routeToken,
      // The same from message to message, so a provider that remembers the beginning of a request can use it again.
      instructions: [prepared.instructions, allowedTools || (contextLimit ?? 0) < ALWAYS_NEEDS ? "" : alwaysText(settings.alwaysSkills, input.skills), ...extraContext].filter(Boolean).join("\n\n"),
      switched: before !== undefined && before !== first,
      context: now.filter(Boolean).join("\n\n") || undefined,
      policy: { ...prepared.policy, allow: [...(prepared.policy.allow ?? []), ...servers.allow, ...own.map((tool) => tool.name)] },
      mcpTools: [...own, ...servers.tools],
      background,
      // The servers build the project, so only where its code may run.
      box: settings.box ? boxFor(projectRoot).box : undefined,
      checks: prepared.trusted && settings.checks && mode !== "plan" ? checkerFor(state).endings() : undefined,
      outputDir: own.length ? outputDir(sessionId) : undefined,
      hooks: prepared.hooks,
      checkpoint: checkpointForTurn(state.db, sessionId, userEvent.id),
      subagents: prepared.subagents,
      tools: allowedTools,
    };
  }, onFinish);
}

/** The conversation another agent has of this chat. Only while nobody else answered in between and nothing was taken back. */
function ownConversation(state: EngineState, sessionId: string, agent: string): string | undefined {
  const last = (type: string) => state.db.prepare("SELECT id, payload_json AS payload FROM events WHERE session_id = ? AND type = ? ORDER BY id DESC LIMIT 1").get(sessionId, type) as { id: string; payload: string } | undefined;
  const [own, said, rewound] = [last("agent.session"), last("message.user"), last("session.rewound")];
  if (!own || !said || (rewound && rewound.id > own.id) || JSON.parse(said.payload).agent !== agent) return undefined;
  // Stopped before it had heard the last message: then it must be told.
  if (own.id < said.id) return undefined;
  const { agent: of, id } = JSON.parse(own.payload) as { agent: string; id: string };
  // It becomes an argument of a program.
  return of === agent && /^[A-Za-z0-9][\w-]{0,99}$/.test(id) ? id : undefined;
}

/** Words that came too late for the run: they start the next one, or go back into the box when the run was stopped or failed. */
function goOnWith(state: EngineState, sessionId: string, result: RunOutcome, input: TurnInput): void {
  const text = result.unread!.join("\n\n");
  const giveBack = () => state.broadcast(createEvent("message.unheard", { text }, { sessionId }));
  // A goal loop or a team flow starts its own next turn; two at once would collide.
  if (!result.ok || result.aborted || input.onSettled) return giveBack();
  // The run is taken off the list right after this.
  setImmediate(() => void startTurn(state, sessionId, { ...input, text, draft: undefined }).catch(giveBack));
}

/** A message for an agent that is working. It reads it before its next step. False when no run can take it. */
async function steer(state: EngineState, sessionId: string, text: string): Promise<boolean> {
  if (!text.trim()) throw new ApiError(ErrorCodes.BAD_REQUEST, "'text' is required");
  if (text.length > 600_000) throw new ApiError(ErrorCodes.BAD_REQUEST, "the message is too long");
  if (!getRun(sessionId)) return false;
  const session = getSession(state.db, sessionId);
  const project = session?.projectId ? getProject(state.db, session.projectId) : undefined;
  const projectRoot = project?.rootPath ?? process.cwd();
  // The same guard as for any other message.
  const { hooks } = prepareRun(projectRoot, getSettings(state.db));
  const submit = await engineHook(state.broadcast, "UserPromptSubmit", hooks, sessionId, projectRoot, { input: text, prompt: text });
  if (submit.blocked) throw new ApiError(ErrorCodes.BAD_REQUEST, `prompt blocked by hook: ${submit.reason ?? "no reason given"}`);
  const id = ulid();
  if (!steerRun(sessionId, id, text.trim(), submit.additionalContext.join("\n") || undefined)) return false;
  state.broadcast(createEvent("message.waiting", { id, text: text.trim() }, { sessionId }));
  return true;
}

/**
 * Creates a route token, builds the run, and hands it to the supervisor.
 * The token is revoked on every path where no run starts, so it never outlives a refused turn.
 */
async function startWithRoute(
  state: EngineState,
  sessionId: string,
  model: string,
  build: (route: ModelRoute) => RunRequest,
  onFinish?: (result: RunOutcome) => void,
): Promise<void> {
  const route = await createRoute(state, sessionId, model);
  let started = false;
  try {
    started = startRun(depsFor(state), { ...build(route), contextLimit: route.contextLimit, fallbacks: route.fallbacks, compactAt: getSettings(state.db).compactAt }, onFinish);
  } finally {
    if (!started) await depsFor(state).revokeRoute(route.token).catch(() => undefined);
  }
  if (!started) throw new ApiError(ErrorCodes.CONFLICT, "a run is already active for this session", 409);
}

/** The usual test command of a project, by the files in it. Empty when there is no telling. */
function testCommand(root: string): string {
  const has = (name: string) => fs.existsSync(path.join(root, name));
  if (has("package.json")) return "npm test";
  if (has("Cargo.toml")) return "cargo test";
  if (has("go.mod")) return "go test ./...";
  if (has("pyproject.toml") || has("pytest.ini")) return "pytest";
  return "";
}

/** Deletes a chat for good. Refused while something still works in it. */
function removeSession(state: EngineState, id: string): void {
  const inUse = (message: string) => new ApiError(ErrorCodes.CONFLICT, message, 409);
  if (getRun(id) || startingTurns.has(id)) throw inUse("This chat is still working. Stop it first");
  if (missionsFor(state).uses(id)) throw inUse("A goal loop still uses this chat. Stop the loop first");
  if (teamFor(state).uses(id)) throw inUse("A team flow still uses this chat. Stop the flow first");
  if (hasCopy(id)) throw inUse("This agent has its own copy of the project. Bring the work in or delete the copy first");
  const unused = deleteSession(state.db, id);
  missionsFor(state).forget(id);
  teamFor(state).forget(id);
  jobsFor(state).stopChat(id);
  waitsFor(state).done(id);
  forgetOutputs(id);
  // A running turn may be about to point at the same saved file, so its content is only removed when all is quiet.
  if (!anyRun() && !startingTurns.size) for (const sha of unused) if (/^[0-9a-f]{64}$/.test(sha)) fs.rmSync(path.join(checkpointBlobDir(), sha), { force: true });
  state.broadcast(createEvent("session.deleted", { id }, {}));
}

/** Notes, skill drafts and background commands. */
async function handleLearnRoute(state: EngineState, req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
  const { pathname } = url;
  const done = (value: unknown = { ok: true }) => (sendJson(res, 200, value), true);
  const jobMatch = /^\/v1\/sessions\/([^/]+)\/jobs(?:\/([^/]+)\/stop)?$/.exec(pathname);
  if (jobMatch) {
    const session = decodeURIComponent(jobMatch[1]);
    if (!jobMatch[2] && req.method === "GET") return done({ jobs: jobsFor(state).list(session) });
    if (jobMatch[2] && req.method === "POST") return done(jobsFor(state).stop(session, decodeURIComponent(jobMatch[2])));
    return false;
  }
  const draftMatch = /^\/v1\/sessions\/([^/]+)\/draft-skill$/.exec(pathname);
  if (draftMatch && req.method === "POST") {
    const body = await readBody(req);
    await startTurn(state, decodeURIComponent(draftMatch[1]), { text: DRAFT_REQUEST, model: body.model, draft: true });
    return done();
  }
  if (!pathname.startsWith("/v1/learn")) return false;
  const body = req.method === "POST" ? await readBody(req) : {};
  const root = String(req.method === "POST" ? (body.root ?? "") : (url.searchParams.get("root") ?? ""));
  const id = typeof body.id === "string" ? body.id : undefined;
  if (pathname !== "/v1/learn/draft") requireProjectDir(root);
  const view = () => ({ ...notesView(root), drafts: readDrafts() });
  switch (`${req.method} ${pathname}`) {
    case "GET /v1/learn":
      return done(view());
    case "POST /v1/learn/decide":
      decideNote(root, id ?? "", body.keep === true, typeof body.text === "string" ? body.text : undefined);
      break;
    case "POST /v1/learn/note":
      writeNote(root, String(body.text ?? ""), id);
      break;
    case "POST /v1/learn/forget":
      forgetNote(root, id ?? "");
      break;
    case "POST /v1/learn/draft":
      decideDraft(id ?? "", body.keep === true);
      state.broadcast(createEvent("learn.updated", {}, {}));
      return done();
    default:
      return false;
  }
  state.broadcast(createEvent("learn.updated", { root }, {}));
  return done(view());
}

async function handleTeamRoute(req: IncomingMessage, res: ServerResponse, pathname: string, team: Team, mcp: McpHub): Promise<boolean> {
  const [, , area, rawId, action] = pathname.split("/");
  const id = rawId === undefined ? undefined : decodeURIComponent(rawId);
  const route = `${req.method} ${area}${id === undefined ? "" : "/:id"}${action ? `/${action}` : ""}`;
  const send = (status: number, value: unknown) => (sendJson(res, status, value), true);
  switch (route) {
    case "GET team":
      return send(200, team.view());
    case "POST teammates":
      return send(201, team.saveTeammate(undefined, await readBody(req)));
    case "PUT teammates/:id":
      return send(200, team.saveTeammate(id!, await readBody(req)));
    case "DELETE teammates/:id":
      team.removeTeammate(id!);
      return send(200, { ok: true });
    case "POST teammates/:id/ask":
      return send(202, await team.ask(id!, await readBody(req)));
    case "POST flows":
      return send(201, team.saveFlow(undefined, await readBody(req)));
    case "PUT flows/:id":
      return send(200, team.saveFlow(id!, await readBody(req)));
    case "DELETE flows/:id":
      team.removeFlow(id!);
      return send(200, { ok: true });
    case "GET flow-templates":
      return send(200, TEMPLATES.map(({ key, name, about }) => ({ key, name, about })));
    case "POST flows/:id/copy":
      return send(201, team.copyFlow(id!));
    case "DELETE flow-runs/:id":
      team.removeRun(id!);
      return send(200, { ok: true });
    case "POST flow-templates": {
      const body = await readBody(req);
      return send(201, team.fromTemplate(body.template, body.projectRoot, testCommand(String(body.projectRoot ?? ""))));
    }
    case "POST flows/:id/run":
      return send(201, team.run(id!, (await readBody(req)).input));
    case "POST flow-runs/:id/stop":
      return send(200, team.stop(id!));
    case "POST flow-runs/:id/answer":
      return send(200, team.answer(id!, await readBody(req)));
    case "POST flow-runs/:id/retry":
      return send(200, team.retry(id!));
    case "GET mcp":
      return send(200, { servers: mcp.list() });
    case "PUT mcp/:id":
      return send(200, mcp.save(id!, await readBody(req)));
    case "DELETE mcp/:id":
      mcp.remove(id!);
      return send(200, { ok: true });
    default:
      return false;
  }
}

export function createHandler(state: EngineState) {
  const idempotency = new IdempotencyKeys();
  return async function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const url = new URL(req.url ?? "/", `http://127.0.0.1:${state.port}`);
      const pathname = url.pathname;
      checkHostAndOrigin(req, state.port);

      if (req.method === "GET" && Object.hasOwn(STATIC_FILES, pathname)) {
        if (serveStatic(pathname, res)) return;
      }
      if (pathname === "/health") {
        sendJson(res, 200, { ok: true, service: "infaix-engine", version: VERSION });
        return;
      }
      if (!pathname.startsWith("/v1")) {
        throw new ApiError(ErrorCodes.NOT_FOUND, "not found", 404);
      }

      if (!safeEqual(bearer(req) || "", state.token)) {
        throw new ApiError(ErrorCodes.UNAUTHORIZED, "engine token required", 401);
      }
      if (await idempotency.replay(req, res, pathname, () => readRaw(req))) return;

      if (pathname === "/v1/health" && req.method === "GET") {
        sendJson(res, 200, {
          ok: true,
          version: VERSION,
          uptimeMs: Date.now() - state.startedAt,
          gate: (await gateUp(state)) ? "up" : "down",
          home: dataPath(),
        });
        return;
      }

      // For the updater: stops cleanly, so missions resume with the next start.
      if (pathname === "/v1/shutdown" && req.method === "POST") {
        if (anyRun() || checksRunning()) throw new ApiError(ErrorCodes.CONFLICT, "an agent is still working", 409);
        res.on("finish", () => setImmediate(() => state.shutdown?.()));
        sendJson(res, 200, { ok: true });
        return;
      }

      if (pathname === "/v1/events" && req.method === "GET") {
        const since = url.searchParams.get("since") ?? (typeof req.headers["last-event-id"] === "string" ? req.headers["last-event-id"] : undefined);
        res.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
          connection: "keep-alive",
        });
        res.write(": connected\n\n");
        let closed = false;
        const write = (event: InfaixEvent) => {
          if (closed) return;
          // It has stopped reading, for example in a computer that sleeps. It asks for the rest when it is back.
          if (res.writableLength > MAX_UNREAD) return void res.destroy();
          try {
            res.write(`id: ${event.id}\ndata: ${JSON.stringify(event)}\n\n`);
          } catch {
            closed = true;
          }
        };
        // "now" asks for what happens from here on, without the past.
        if (since === "now") {
          // Where "now" is, so a connection that breaks before the first event can still go on from here.
          const newest = newestEventId(state.db);
          if (newest) res.write(`id: ${newest}\n\n`);
        } else {
          for (let from = since; ; ) {
            const page = listEvents(state.db, { since: from, limit: 1000 });
            page.forEach(write);
            // Without a place to start from it is only the first part, not everything there ever was.
            if (!since || page.length < 1000 || closed || res.destroyed) break;
            from = page[page.length - 1].id;
          }
        }
        state.listeners.add(write);
        syncOnLaunch(() => getSettings(state.db).syncSkills, () => state.broadcast(createEvent("skills.synced", { commit: skillSyncState().commit }, {})));
        const ping = setInterval(() => {
          if (!closed) {
            try {
              res.write(": ping\n\n");
            } catch {
              closed = true;
            }
          }
        }, 15_000);
        req.on("close", () => {
          closed = true;
          clearInterval(ping);
          state.listeners.delete(write);
        });
        return;
      }

      if (WAKES.test(pathname) && req.method !== "GET") selectorFor(state).wake();
      if (pathname === "/v1/keys" && req.method === "GET") {
        try {
          sendJson(res, 200, await gateAdmin(state, "/keys"));
        } catch {
          const location = ensureKeysFolder();
          sendJson(res, 200, { folder: location.folder, file: location.file, configured: {}, gate: "down" });
        }
        return;
      }
      if (pathname === "/v1/keys/reload" && req.method === "POST") {
        sendJson(res, 200, await gateAdmin(state, "/keys/reload", { method: "POST", body: "{}" }));
        return;
      }
      if (pathname === "/v1/keys/open" && req.method === "POST") {
        const location = ensureKeysFolder();
        openPath(location.folder);
        sendJson(res, 200, { ok: true, folder: location.folder, file: location.file });
        return;
      }

      if (pathname === "/v1/files" && req.method === "GET") {
        const root = url.searchParams.get("root") ?? "";
        const relative = url.searchParams.get("path") ?? "";
        sendJson(res, 200, listProjectFiles(root, relative));
        return;
      }
      if (pathname === "/v1/code-map" && req.method === "GET") {
        sendJson(res, 200, await codeMap(url.searchParams.get("root") ?? ""));
        return;
      }
      if (pathname === "/v1/file" && req.method === "GET") {
        const root = url.searchParams.get("root") ?? "";
        const relative = url.searchParams.get("path") ?? "";
        sendJson(res, 200, url.searchParams.get("edit") === "1" ? openProjectFile(root, relative) : readProjectFile(root, relative));
        return;
      }
      if (pathname === "/v1/file" && req.method === "PUT") {
        const body = await readBody(req);
        sendJson(res, 200, saveProjectFile(String(body.root ?? ""), body.path, body.text, body.version));
        return;
      }
      if (pathname === "/v1/mentions" && req.method === "GET") {
        const root = url.searchParams.get("root") ?? "";
        const query = url.searchParams.get("q") ?? "";
        sendJson(res, 200, { files: mentionProjectFiles(root, query) });
        return;
      }
      if (pathname === "/v1/workspace/pick" && req.method === "POST") {
        const picked = await pickFolder();
        sendJson(res, 200, { path: picked ?? null });
        return;
      }
      if (pathname === "/v1/workspace" && req.method === "POST") {
        const body = await readBody(req);
        const rootPath = typeof body.rootPath === "string" ? body.rootPath.trim() : "";
        const real = requireProjectDir(rootPath);
        const existing = findProjectByRoot(state.db, real) ?? findProjectByRoot(state.db, rootPath);
        if (existing) {
          sendJson(res, 200, existing);
          return;
        }
        const project = createProject(state.db, { name: path.basename(real) || real, rootPath: real });
        sendJson(res, 201, project);
        return;
      }

      if (pathname === "/v1/projects" && req.method === "GET") {
        sendJson(res, 200, listProjects(state.db));
        return;
      }
      if (pathname === "/v1/projects" && req.method === "POST") {
        const body = await readBody(req);
        const asked = typeof body.rootPath === "string" && body.rootPath ? body.rootPath : process.cwd();
        const existing = findProjectByRoot(state.db, asked);
        if (existing) {
          sendJson(res, 200, existing);
          return;
        }
        // New project roots must be real folders, same rule as /v1/workspace.
        const rootPath = requireProjectDir(asked);
        const known = findProjectByRoot(state.db, rootPath);
        if (known) {
          sendJson(res, 200, known);
          return;
        }
        const project = createProject(state.db, {
          name: typeof body.name === "string" ? body.name : path.basename(rootPath) || rootPath,
          rootPath,
          defaultProfile: typeof body.defaultProfile === "string" ? body.defaultProfile : undefined,
        });
        sendJson(res, 201, project);
        return;
      }

      if (pathname === "/v1/sessions" && req.method === "GET") {
        const projectId = url.searchParams.get("projectId") ?? undefined;
        sendJson(res, 200, listSessions(state.db, projectId).map((row) => ({ ...row, running: Boolean(getRun(row.id)) })));
        return;
      }
      if (pathname === "/v1/sessions" && req.method === "POST") {
        const body = await readBody(req);
        const rootPath = typeof body.projectRoot === "string" && body.projectRoot ? body.projectRoot : process.cwd();
        let projectId = typeof body.projectId === "string" ? body.projectId : undefined;
        if (!projectId) {
          let existing = findProjectByRoot(state.db, rootPath);
          if (!existing) {
            const real = requireProjectDir(rootPath);
            existing = findProjectByRoot(state.db, real) ?? createProject(state.db, { name: path.basename(real) || real, rootPath: real });
          }
          projectId = existing.id;
        }
        const session = createSession(state.db, {
          projectId,
          title: typeof body.title === "string" ? body.title : "New session",
          profile: typeof body.profile === "string" ? body.profile : undefined,
        });
        state.broadcast(createEvent("session.created", session, { sessionId: session.id, projectId }));
        sendJson(res, 201, session);
        return;
      }

      const harnessCtx = {
        db: state.db,
        broadcast: state.broadcast,
        readBody,
        sendJson,
        startTurn: (sessionId: string, input: TurnInput) => startTurn(state, sessionId, input),
        getSettings: () => getSettings(state.db),
        working: (sessionId: string) => Boolean(getRun(sessionId)) || startingTurns.has(sessionId),
        startCompaction: async (sessionId: string, focus?: string, wanted?: string) => {
          const session = getSession(state.db, sessionId);
          const project = session?.projectId ? getProject(state.db, session.projectId) : undefined;
          const projectRoot = project?.rootPath ?? process.cwd();
          const settings = getSettings(state.db);
          const prepared = prepareRun(projectRoot, settings);
          if (getRun(sessionId) || startingTurns.has(sessionId)) throw new ApiError(ErrorCodes.CONFLICT, "a run is already active for this session", 409);
          const model = wanted ?? prepared.model ?? settings.model;
          if (isAgentRoute(model)) throw new ApiError(ErrorCodes.BAD_REQUEST, "This agent looks after its own memory. There is nothing to summarise here");
          // Reserved like a message, so that one sent at the same moment is refused before it is stored.
          startingTurns.add(sessionId);
          await startWithRoute(state, sessionId, model, ({ token: routeToken, model }) => (goOnUnlessStopped(sessionId), {
            type: "run",
            sessionId,
            projectId: project?.id,
            projectRoot,
            text: "",
            history: sessionHistory(state.db, sessionId),
            model,
            mode: settings.mode,
            maxTurns: 1,
            gateUrl: state.gateUrl,
            routeToken,
            instructions: prepared.instructions,
            hooks: prepared.hooks,
            compactOnly: { focus },
          })).finally(() => (startingTurns.delete(sessionId), stoppedEarly.delete(sessionId)));
        },
      };
      if (await handleHarnessRoute(harnessCtx, req, res, url)) {
        const changed = /^\/v1\/sessions\/([^/]+)\/(rewind|mode)$/.exec(pathname);
        if (changed && req.method !== "GET" && res.statusCode < 300) {
          const id = decodeURIComponent(changed[1]);
          // What it would go on with is not there any more, or it may do something else now.
          if (changed[2] === "rewind") stopWaiting(state, id);
          else waitsFor(state).setMode(id, () => sessionMode(state.db, id) ?? "default");
        }
        return;
      }
      if (await handleLearnRoute(state, req, res, url)) return;
      const waitingMatch = /^\/v1\/sessions\/([^/]+)\/steer\/([^/]+)$/.exec(pathname);
      if (waitingMatch && req.method === "DELETE") {
        const [sessionId, id] = [decodeURIComponent(waitingMatch[1]), decodeURIComponent(waitingMatch[2])];
        const text = await unsteerRun(sessionId, id);
        if (text === undefined) throw new ApiError(ErrorCodes.CONFLICT, "the agent has read it already", 409);
        state.broadcast(createEvent("message.taken", { id }, { sessionId }));
        sendJson(res, 200, { text });
        return;
      }

      const sessionMatch = /^\/v1\/sessions\/([^/]+)(?:\/(messages|steer|abort|transcript|trace|wait))?$/.exec(pathname);
      if (sessionMatch) {
        const sessionId = decodeURIComponent(sessionMatch[1]);
        const action = sessionMatch[2] ?? "";
        const session = getSession(state.db, sessionId);
        if (!session) throw new ApiError(ErrorCodes.NOT_FOUND, "session not found", 404);

        if (!action && req.method === "GET") {
          sendJson(res, 200, session);
          return;
        }
        if (!action && req.method === "DELETE") {
          removeSession(state, sessionId);
          sendJson(res, 200, { ok: true });
          return;
        }
        if (!action && (req.method === "PATCH" || req.method === "PUT")) {
          const body = await readBody(req);
          const title = typeof body.title === "string" ? body.title.replace(/\s+/g, " ").trim().slice(0, 120) : "";
          if (!title) throw new ApiError(ErrorCodes.BAD_REQUEST, "'title' is required");
          renameSession(state.db, sessionId, title);
          sendJson(res, 200, getSession(state.db, sessionId));
          return;
        }
        if (action === "transcript" && req.method === "GET") {
          const cursor = url.searchParams.get("cursor") ?? undefined;
          const events = listEvents(state.db, { sessionId, since: cursor, limit: 2000, newest: !cursor });
          sendJson(res, 200, { session, events });
          return;
        }
        if (action === "trace" && req.method === "GET") {
          sendJson(res, 200, sessionTrace(state.db, sessionId, getRun(sessionId) !== undefined));
          return;
        }
        if (action === "abort" && req.method === "POST") {
          const starting = !getRun(sessionId) && startingTurns.has(sessionId);
          if (starting) stoppedEarly.add(sessionId);
          stopWaiting(state, sessionId);
          const aborted = abortSessionRun(depsFor(state), sessionId) || starting;
          sendJson(res, 200, { ok: true, aborted });
          return;
        }
        if (action === "steer" && req.method === "GET") {
          sendJson(res, 200, { waiting: waitingFor(sessionId), later: waitView(waitsFor(state).get(sessionId)) });
          return;
        }
        if (action === "wait" && req.method === "POST") {
          const body = await readBody(req);
          if (getRun(sessionId) || startingTurns.has(sessionId)) throw new ApiError(ErrorCodes.CONFLICT, "the agent is working already", 409);
          const model = typeof body.model === "string" && body.model.length < 300 ? body.model : "";
          if (!model || isAgentRoute(model)) throw new ApiError(ErrorCodes.BAD_REQUEST, "Choose a model first. Other agents cannot wait");
          if (body.mode !== undefined && !isMode(body.mode)) throw new ApiError(ErrorCodes.BAD_REQUEST, "unknown mode");
          if (nextAsk(state, model) === undefined) throw new ApiError(ErrorCodes.BAD_REQUEST, "Waiting does not help here. Check your keys and your order in Settings");
          const said = typeof body.text === "string" && body.text.trim() ? body.text.trim() : GO_ON;
          // Words that wait already are not thrown away for the new ones.
          const before = waitsFor(state).get(sessionId);
          const earlier = before && before.text !== GO_ON && before.text !== said ? before : undefined;
          const text = earlier ? [earlier.text, ...(said === GO_ON ? [] : [said])].join("\n\n") : said;
          const skills = [...new Set([...(earlier?.skills ?? []), ...(Array.isArray(body.skills) ? body.skills : [])])];
          if (text.length > 600_000) throw new ApiError(ErrorCodes.BAD_REQUEST, "The message is too long to wait");
          try {
            sendJson(res, 200, waitView(waitsFor(state).add({ sessionId, text, model, mode: isMode(body.mode) ? body.mode : undefined, skills })));
          } catch (err) {
            throw new ApiError(ErrorCodes.BAD_REQUEST, (err as Error).message);
          }
          return;
        }
        if (action === "wait" && req.method === "DELETE") {
          // It may be starting right now: then it must not go out as well.
          if (startingTurns.has(sessionId) && waitsFor(state).get(sessionId)) stoppedEarly.add(sessionId);
          const wait = waitsFor(state).cancel(sessionId);
          // Words that never reached the chat go back to the person.
          sendJson(res, 200, wait && wait.text !== GO_ON ? { text: wait.text } : {});
          return;
        }
        if (action === "steer" && req.method === "POST") {
          const body = await readBody(req);
          if (!(await steer(state, sessionId, typeof body.text === "string" ? body.text : ""))) throw new ApiError(ErrorCodes.CONFLICT, "the agent is not working any more", 409, { reason: "no_run" });
          sendJson(res, 202, { sessionId, accepted: true });
          return;
        }
        if (action === "messages" && req.method === "POST") {
          const body = await readBody(req);
          await startTurn(state, sessionId, {
            text: typeof body.text === "string" ? body.text : "",
            mode: body.mode,
            model: body.model,
            maxTurns: body.maxTurns,
            allowedTools: body.allowedTools,
            skills: body.skills,
          });
          const used = body.model === AUTO ? undefined : changeMyModels(getSettings(state.db), { used: body.model });
          if (used) keepMyModels(state, used);
          sendJson(res, 202, { sessionId, accepted: true });
          return;
        }
      }

      if (pathname === "/v1/waits/mode" && req.method === "PUT") {
        // The desktop app has one mode for all chats. The open chat gets it as it is; a chat nobody looks at can only
        // become more careful from it.
        const body = await readBody(req);
        const mode = body.mode;
        if (!isMode(mode)) throw new ApiError(ErrorCodes.BAD_REQUEST, "unknown mode");
        assertModeAllowed(mode);
        for (const { sessionId } of waitsFor(state).list()) {
          waitsFor(state).setMode(sessionId, (now) => (sessionId === body.sessionId || CARE.indexOf(mode) < CARE.indexOf(isMode(now) ? now : "default") ? mode : isMode(now) ? now : "default"));
        }
        sendJson(res, 200, { ok: true });
        return;
      }
      if (pathname === "/v1/attachments" && req.method === "POST") {
        sendJson(res, 200, await takeAttachment(await readBody(req)));
        return;
      }
      if (pathname === "/v1/skills/sync" && req.method === "GET") {
        sendJson(res, 200, { ...skillSyncState(), on: getSettings(state.db).syncSkills });
        return;
      }
      if (pathname === "/v1/skills/sync" && req.method === "POST") {
        const isNew = await syncSkills();
        if (isNew) state.broadcast(createEvent("skills.synced", { commit: skillSyncState().commit }, {}));
        sendJson(res, 200, { ...skillSyncState(), on: getSettings(state.db).syncSkills, isNew });
        return;
      }
      if (pathname === "/v1/skills" && req.method === "GET") {
        const root = url.searchParams.get("root") ?? "";
        await builtinsReady();
        const skills = root ? readTrusted(root, (trusted) => listSkills({ projectRoot: root, trusted })) : listSkills();
        sendJson(res, 200, skills.map(({ dir: _dir, ...s }) => s));
        return;
      }
      const skillMatch = /^\/v1\/skills\/([^/]+)$/.exec(pathname);
      if (skillMatch && req.method === "GET") {
        const root = url.searchParams.get("root") ?? "";
        const id = decodeURIComponent(skillMatch[1]);
        await builtinsReady();
        const skill = (root ? readTrusted(root, (trusted) => listSkills({ projectRoot: root, trusted })) : listSkills()).find((s) => s.id === id);
        if (!skill) throw new ApiError(ErrorCodes.NOT_FOUND, "skill not found", 404);
        const { dir: _dir, ...info } = skill;
        sendJson(res, 200, { ...info, body: skillBody(skill) });
        return;
      }
      if (pathname === "/v1/missions" && req.method === "GET") {
        const sessionId = url.searchParams.get("sessionId");
        sendJson(res, 200, missionsFor(state).list().filter((m) => !sessionId || m.sessionId === sessionId));
        return;
      }
      if (pathname === "/v1/missions" && req.method === "POST") {
        const body = await readBody(req);
        sendJson(res, 201, missionsFor(state).create(body));
        return;
      }
      const missionMatch = /^\/v1\/missions\/([^/]+)(?:\/(stop|resume))?$/.exec(pathname);
      if (missionMatch) {
        const id = decodeURIComponent(missionMatch[1]);
        const runner = missionsFor(state);
        if (!missionMatch[2] && req.method === "GET") {
          const m = runner.get(id);
          if (!m) throw new ApiError(ErrorCodes.NOT_FOUND, "mission not found", 404);
          sendJson(res, 200, m);
          return;
        }
        if (missionMatch[2] === "stop" && req.method === "POST") {
          sendJson(res, 200, runner.stop(id));
          return;
        }
        if (missionMatch[2] === "resume" && req.method === "POST") {
          const body = await readBody(req);
          sendJson(res, 200, runner.resume(id, typeof body.rounds === "number" ? Math.max(1, Math.floor(body.rounds)) : 4));
          return;
        }
      }

      const answer = await ideFor(state).handle(req, url, () => readBody(req));
      if (answer !== undefined) {
        sendJson(res, 200, answer);
        return;
      }

      const costMatch = /^\/v1\/flow-runs\/([^/]+)\/cost$/.exec(pathname);
      if (costMatch && req.method === "GET") {
        const id = decodeURIComponent(costMatch[1]);
        const rows = await Promise.all(teamFor(state).sessionsOf(id).map((session) => gateAdmin<Array<Record<string, unknown>>>(state, `/usage?sessionId=${encodeURIComponent(session)}`)));
        const sum = (keys: string[]) => rows.flat().reduce((all, row) => all + keys.reduce((n, key) => n + (Number(row[key]) || 0), 0), 0);
        sendJson(res, 200, { id, costUsd: sum(["cost_usd"]), tokens: sum(["input_tokens", "output_tokens"]) });
        return;
      }
      if (await handleTeamRoute(req, res, pathname, teamFor(state), mcpFor(state))) return;

      if (pathname === "/v1/approvals" && req.method === "GET") {
        const status = url.searchParams.get("status") as "pending" | "approved" | "denied" | "expired" | null;
        sendJson(res, 200, listApprovals(state.db, status ?? undefined));
        return;
      }
      const approvalMatch = /^\/v1\/approvals\/([^/]+)\/decide$/.exec(pathname);
      if (approvalMatch && req.method === "POST") {
        const body = await readBody(req);
        if (typeof body.approved !== "boolean") throw new ApiError(ErrorCodes.BAD_REQUEST, "'approved' must be true or false", 400);
        const approved = body.approved;
        const id = decodeURIComponent(approvalMatch[1]);
        const decided = decideToolApproval(depsFor(state), id, approved);
        if (decided === "unknown") throw new ApiError(ErrorCodes.NOT_FOUND, "approval not found", 404);
        if (decided === "closed") throw new ApiError(ErrorCodes.CONFLICT, "this request is no longer waiting for an answer", 409);
        sendJson(res, 200, { ok: true, approval: getApproval(state.db, id) });
        return;
      }

      if (pathname === "/v1/models" && req.method === "GET") {
        const rows = await gateAdmin<Array<Record<string, unknown>>>(state, "/models");
        sendJson(
          res,
          200,
          [...rows.map((row) => ({
            provider: row.kind,
            providerName: row.provider_name,
            providerId: row.provider_id,
            model: row.model,
            route: `${row.kind}/${row.model}`,
            free: Boolean(row.free),
            classification: row.classification,
            priceIn: row.price_in,
            priceOut: row.price_out,
            verifiedAt: row.verified_at,
            contextTokens: row.context_tokens ?? undefined,
            sees: row.sees ?? undefined,
            efforts: row.efforts ?? undefined,
            effortDefault: row.effort_default ?? undefined,
            effort: row.effort ?? undefined,
          })), ...agentModels(getSettings(state.db))],
        );
        return;
      }
      if (pathname === "/v1/models/effort" && req.method === "PUT") {
        const body = await readBody(req);
        sendJson(res, 200, await gateAdmin(state, "/effort", { method: "PUT", body: JSON.stringify({ model: body.model, level: body.level ?? null }) }));
        return;
      }
      if (pathname === "/v1/models/mine" && req.method === "GET") {
        sendJson(res, 200, myModels(getSettings(state.db)));
        return;
      }
      if (pathname === "/v1/models/mine" && req.method === "POST") {
        const patch = changeMyModels(getSettings(state.db), await readBody(req));
        if (!patch) throw new ApiError(ErrorCodes.BAD_REQUEST, "use 'add', 'remove', 'first' or 'used' with a model such as ollama/qwen3");
        sendJson(res, 200, keepMyModels(state, patch));
        return;
      }
      if (pathname === "/v1/models/order" && req.method === "GET") {
        sendJson(res, 200, { order: selectorFor(state).state(getSettings(state.db).modelOrder) });
        return;
      }
      if (pathname === "/v1/models/order" && req.method === "PUT") {
        const order = readOrder((await readBody(req)).order);
        if (!order) throw new ApiError(ErrorCodes.BAD_REQUEST, "'order' must be a list of models such as nvidia/meta/llama");
        putSettings(state.db, { modelOrder: order });
        sendJson(res, 200, { order: selectorFor(state).state(order) });
        return;
      }
      if (pathname === "/v1/models/order/wake" && req.method === "POST") {
        selectorFor(state).wakeAll();
        sendJson(res, 200, { ok: true });
        return;
      }
      if (pathname === "/v1/models/order/try" && req.method === "POST") {
        const [model] = readOrder([(await readBody(req)).model]) ?? [];
        if (!model) throw new ApiError(ErrorCodes.BAD_REQUEST, "'model' is required");
        sendJson(res, 200, await tryModel(state, model));
        return;
      }
      if (pathname === "/v1/models/sync" && req.method === "POST") {
        const body = await readBody(req);
        if (typeof body.providerId === "string") {
          const result = await gateAdmin<Record<string, unknown>>(state, `/providers/${encodeURIComponent(body.providerId)}/sync`, { method: "POST" });
          sendJson(res, 200, result);
          return;
        }
        const providers = await gateAdmin<Array<{ id: string; kind: string }>>(state, "/providers");
        const results: Array<Record<string, unknown>> = [];
        for (const provider of providers) {
          try {
            const result = await gateAdmin<Record<string, unknown>>(state, `/providers/${provider.id}/sync`, { method: "POST" });
            results.push({ provider: provider.kind, ...result });
          } catch (err) {
            results.push({ provider: provider.kind, error: err instanceof Error ? err.message : String(err) });
          }
        }
        sendJson(res, 200, { results });
        return;
      }

      const localMatch = /^\/v1\/local(?:\/([\w-]+))?$/.exec(pathname);
      if (localMatch && ["GET", "POST", "DELETE"].includes(req.method ?? "")) {
        const body = req.method === "POST" ? JSON.stringify(await readBody(req)) : undefined;
        const result = await gateAdmin(state, `/local${localMatch[1] ? `/${localMatch[1]}` : ""}`, { method: req.method, body });
        if (localMatch[1] === "connect") selectorFor(state).wake();
        sendJson(res, 200, result);
        return;
      }
      if (pathname === "/v1/providers/catalog" && req.method === "GET") {
        sendJson(res, 200, await gateAdmin(state, "/catalog"));
        return;
      }
      const providerKeyMatch = /^\/v1\/providers\/([^/]+)\/key$/.exec(pathname);
      if (providerKeyMatch && req.method === "PUT") {
        const body = await readBody(req);
        const result = await gateAdmin(state, `/providers/${encodeURIComponent(providerKeyMatch[1])}/key`, {
          method: "PUT",
          body: JSON.stringify(body),
        });
        sendJson(res, 200, result);
        return;
      }
      if (providerKeyMatch && req.method === "DELETE") {
        sendJson(res, 200, await gateAdmin(state, `/providers/${encodeURIComponent(providerKeyMatch[1])}/key`, { method: "DELETE" }));
        return;
      }
      if (pathname === "/v1/providers" && req.method === "GET") {
        sendJson(res, 200, await gateAdmin(state, "/providers"));
        return;
      }
      if (pathname === "/v1/providers" && req.method === "POST") {
        const body = await readBody(req);
        const result = await gateAdmin(state, "/providers", { method: "POST", body: JSON.stringify(body) });
        sendJson(res, 201, result);
        return;
      }
      const providerMatch = /^\/v1\/providers\/([^/]+)$/.exec(pathname);
      if (providerMatch && req.method === "PUT") {
        const body = await readBody(req);
        sendJson(res, 200, await gateAdmin(state, `/providers/${encodeURIComponent(providerMatch[1])}`, { method: "PUT", body: JSON.stringify({ plan: body.plan }) }));
        return;
      }
      if (providerMatch && req.method === "DELETE") {
        await gateAdmin(state, `/providers/${encodeURIComponent(providerMatch[1])}`, { method: "DELETE" });
        sendJson(res, 200, { ok: true });
        return;
      }

      if (pathname === "/v1/usage/summary" && req.method === "GET") {
        sendJson(res, 200, await gateAdmin(state, "/usage/summary"));
        return;
      }
      if (pathname === "/v1/usage/report" && req.method === "GET") {
        sendJson(res, 200, await gateAdmin(state, "/usage/report"));
        return;
      }
      if (pathname === "/v1/usage" && req.method === "GET") {
        const sessionId = url.searchParams.get("sessionId");
        const query = sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : "";
        sendJson(res, 200, await gateAdmin(state, `/usage${query}`));
        return;
      }

      if (pathname === "/v1/outside-agents" && req.method === "GET") {
        sendJson(res, 200, { agents: agentList(getSettings(state.db)) });
        return;
      }
      // Whether commands can run in a box for this project, and why not.
      if (pathname === "/v1/box" && req.method === "GET") {
        const root = url.searchParams.get("root") ?? "";
        if (!path.isAbsolute(root) || !fs.existsSync(root)) throw new ApiError(ErrorCodes.NOT_FOUND, "no such folder");
        const { box, missing } = boxFor(root);
        sendJson(res, 200, { on: getSettings(state.db).box, works: Boolean(box), missing, network: box?.kind === "windows", open: box?.kind === "windows" ? openDisks() : [] });
        return;
      }
      if (pathname === "/v1/settings" && req.method === "GET") {
        sendJson(res, 200, getSettings(state.db));
        return;
      }
      if (pathname === "/v1/settings" && req.method === "PUT") {
        const body = await readBody(req);
        const patch: Partial<Settings> = {};
        if (typeof body.model === "string" && body.model) patch.model = body.model;
        if (isMode(body.mode)) {
          assertModeAllowed(body.mode);
          patch.mode = body.mode;
        }
        if (typeof body.maxTurns === "number") patch.maxTurns = Math.min(Math.max(Math.floor(body.maxTurns), 1), 50);
        if (typeof body.instructions === "boolean") patch.instructions = body.instructions;
        if (typeof body.ecc === "boolean") patch.ecc = body.ecc;
        if (typeof body.syncSkills === "boolean") {
          patch.syncSkills = body.syncSkills;
          if (!body.syncSkills) dropSynced();
        }
        if (Array.isArray(body.alwaysSkills)) patch.alwaysSkills = [...new Set(body.alwaysSkills.filter((id): id is string => typeof id === "string" && id.length < 200))].slice(0, MAX_PINNED);
        if (typeof body.checks === "boolean") patch.checks = body.checks;
        if (typeof body.waitAtLimits === "boolean") patch.waitAtLimits = body.waitAtLimits;
        if (typeof body.box === "boolean") patch.box = body.box;
        if (Array.isArray(body.agents)) patch.agents = agentList(getSettings(state.db)).map((agent) => agent.id).filter((id) => (body.agents as unknown[]).includes(id));
        if (typeof body.compactAt === "number" && body.compactAt >= 0.4 && body.compactAt <= 0.95) patch.compactAt = body.compactAt;
        if (patch.box === false && getSettings(state.db).box) unmark(listProjects(state.db).map((project) => project.rootPath));
        sendJson(res, 200, putSettings(state.db, patch));
        return;
      }

      if (pathname === "/v1/status" && req.method === "GET") {
        sendJson(res, 200, {
          ok: true,
          version: VERSION,
          port: state.port,
          home: dataPath(),
          gate: (await gateUp(state)) ? "up" : "down",
          settings: getSettings(state.db),
          uptimeMs: Date.now() - state.startedAt,
        });
        return;
      }
      if (pathname === "/v1/doctor" && req.method === "GET") {
        const up = await gateUp(state);
        let providers: Array<Record<string, unknown>> = [];
        let models: Array<Record<string, unknown>> = [];
        try {
          providers = await gateAdmin(state, "/providers");
          models = await gateAdmin(state, "/models");
        } catch {
          // gate down
        }
        const checks = [
          { name: "node", ok: Number(process.versions.node.split(".")[0]) >= 24, detail: process.version },
          { name: "home", ok: fs.existsSync(dataPath()), detail: dataPath() },
          { name: "keys", ok: fs.existsSync(keysFilePath()), detail: keysFolder() },
          { name: "gate", ok: up, detail: state.gateUrl },
          { name: "providers", ok: providers.length > 0, detail: `${providers.length} provider(s)` },
          { name: "models", ok: models.length > 0, detail: `${models.length} model(s)` },
        ];
        sendJson(res, 200, { ok: checks.every((check) => check.ok), checks });
        return;
      }

      throw new ApiError(ErrorCodes.NOT_FOUND, "not found", 404);
    } catch (err) {
      // An answer that has begun cannot turn into an error any more.
      if (res.headersSent) return void res.destroy();
      const status = err instanceof ApiError ? err.status : 500;
      const body = errorBody(err);
      if (body.error.message) body.error.message = redactSecrets(body.error.message);
      sendJson(res, status, body);
    }
  };
}
