// Coding-agent features wired into the engine: settings/instructions per run (HF-01/02), checkpoints and
// rewind (HF-05), fork/continue (HF-06), manual compaction (HF-04), hooks (HF-07), subagents (HF-08).
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import type { IncomingMessage, ServerResponse } from "node:http";
import { ApiError, AUTO, ErrorCodes, createEvent } from "#contracts";
import type { InfaixEvent, RunRequest, Settings } from "#contracts";
import {
  createCheckpoint,
  createSession,
  forkSession,
  getProject,
  getSession,
  getSettings,
  lastSessionForProject,
  listCheckpoints,
  listSessionChanges,
  lastEventId,
  listSessionsForProject,
  loadTodos,
  rewind,
} from "#store";
import type { Db } from "#store";
import { boxTemp, dataPath, infaixHome, killTree, readJson, shellCommand, writeJson } from "#platform";
import { evaluateTool, redactSecrets } from "#security";
import { boxState, changedSince, endJournal, holdBox, runHooks } from "#runtime";
import type { HookConfig, HookEvent } from "#runtime";
import { loadInstructionSet } from "./instructions.ts";
import { loadSettings } from "./settings.ts";
import type { InfaixSettings } from "./settings.ts";
import { eccAgents, eccAgentsFor, eccCommands } from "./ecc.ts";
import { builtinsReady } from "./skills.ts";
import { loadSubagents, loadSubagentsWithErrors, runTask } from "./subagents.ts";
import { BUILTIN_COMMANDS, expandCommand, loadCommandsWithErrors } from "./commands.ts";
import { initProject } from "./init.ts";
import { getRun, startRun } from "./supervisor.ts";
import type { SupervisorDeps } from "./supervisor.ts";

/** Every tool name a subagent could be granted (P1-10 + P1-12). */
const ALL_TOOLS = ["read", "write", "edit", "multi_edit", "notebook_edit", "ls", "grep", "glob", "bash", "todo_write", "web_fetch"];
const MAX_SUBAGENT_BUDGET_USD = 0.5;

export function checkpointBlobDir(): string {
  return dataPath("checkpoints", "blobs");
}

// --- workspace trust (HF §5.1): repo hooks, repo subagents and repo allow rules need it ---

function trustFile(): string {
  return dataPath("trusted-projects.json");
}

export function isTrusted(rootPath: string): boolean {
  // Not while it is open what a command that was cut off has left there.
  return (readJson<string[]>(trustFile()) ?? []).includes(rootPath) && boxState(boxTemp(rootPath)) !== "cut off";
}

export function setTrusted(rootPath: string, trusted: boolean): void {
  const current = new Set(readJson<string[]>(trustFile()) ?? []);
  if (trusted) current.add(rootPath);
  else current.delete(rootPath);
  writeJson(trustFile(), [...current], { mode: 0o600 });
}

// --- permission modes (HF-09) ---

const MODES = ["default", "accept-edits", "plan", "bypass"] as const;

export function isMode(value: unknown): value is Settings["mode"] {
  return typeof value === "string" && (MODES as readonly string[]).includes(value);
}

/** bypass auto-allows tool asks and is only safe inside the OS sandbox (HF-09); there is none yet (P0-05/P1-09). */
export function sandboxAvailable(): boolean {
  // ponytail: always guarded mode until sandbox-runtime is wired; then return its probe result.
  return false;
}

export function assertModeAllowed(mode: Settings["mode"]): void {
  if (mode === "bypass" && !sandboxAvailable()) {
    throw new ApiError(ErrorCodes.BAD_REQUEST, "bypass mode needs the sandbox, which is not available (guarded mode); use accept-edits");
  }
}

/** Latest mode the user set for a session via PUT /mode, if any. */
export function sessionMode(db: Db, sessionId: string): Settings["mode"] | undefined {
  const row = db
    .prepare("SELECT payload_json AS payload FROM events WHERE session_id = ? AND type = 'mode.changed' ORDER BY id DESC LIMIT 1")
    .get(sessionId) as { payload: string } | undefined;
  if (!row) return undefined;
  try {
    const payload = JSON.parse(row.payload) as { mode?: unknown; source?: unknown };
    return payload.source === "user" && isMode(payload.mode) ? payload.mode : undefined;
  } catch {
    return undefined;
  }
}

// --- custom commands: !`cmd` lines are permission-checked (HF-10, §5.1) ---

function runShell(command: string, cwd: string, timeoutMs = 30_000): Promise<{ ok: boolean; output: string }> {
  return new Promise((resolve) => {
    const shell = shellCommand(command);
    const child = spawn(shell.file, shell.args, { cwd, windowsHide: true, windowsVerbatimArguments: shell.windowsVerbatimArguments });
    let output = "";
    const add = (chunk: Buffer) => {
      if (output.length < 20_000) output += chunk.toString();
    };
    child.stdout?.on("data", add);
    child.stderr?.on("data", add);
    const timer = setTimeout(() => killTree(child), timeoutMs);
    child.on("error", (err) => resolve({ ok: false, output: err.message }));
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ ok: code === 0, output: output.slice(0, 20_000) });
    });
  });
}

function bangRunner(root: string, mode: Settings["mode"], policy: { allow?: string[]; deny?: string[] }, consent: boolean) {
  return async (cmd: string) => {
    const verdict = evaluateTool({ tool: "bash", command: cmd }, { mode, policy });
    if (verdict.decision === "deny") return { ok: false, output: `shell line \`${cmd}\` denied: ${verdict.reason}` };
    // "ask": the command file is the consent only for user-level commands or a trusted repo.
    if (verdict.decision === "ask" && !consent) {
      return { ok: false, output: `shell line \`${cmd}\` needs approval: trust this repo (/trust) to let its commands run shell lines` };
    }
    const result = await runShell(cmd, root);
    return result.ok ? result : { ok: false, output: `shell line \`${cmd}\` failed:\n${result.output}` };
  };
}

const AGENT_NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/i;

function projectRootParam(url: URL): string {
  const root = url.searchParams.get("projectRoot") ?? "";
  if (!root || !path.isAbsolute(root) || !fs.existsSync(root)) {
    throw new ApiError(ErrorCodes.BAD_REQUEST, "'projectRoot' must be an existing absolute path");
  }
  return root;
}

/** Routes not tied to one session: commands, hooks, agents, init. */
async function handleGlobalRoute(ctx: HarnessRouteContext, req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
  const { sendJson } = ctx;
  const pathname = url.pathname;
  if (pathname === "/v1/commands" && req.method === "GET") {
    const builtins = BUILTIN_COMMANDS.map((c) => ({ ...c, name: c.name.startsWith("/") ? c.name : `/${c.name}`, source: "builtin" }));
    if (!url.searchParams.get("projectRoot")) {
      sendJson(res, 200, builtins);
      return true;
    }
    const root = projectRootParam(url);
    await builtinsReady();
    const { commands } = readTrusted(root, (includeProject) => loadCommandsWithErrors({ projectRoot: root, userConfigDir: infaixHome(), includeProject }));
    const custom = [...commands.values(), ...(ctx.getSettings().ecc ? eccCommands().values() : [])].map((c) => ({ name: `/${c.name}`, description: c.description, argumentHint: c.argumentHint, source: c.scope }));
    sendJson(res, 200, [...builtins, ...custom]);
    return true;
  }
  if (pathname === "/v1/hooks" && req.method === "GET") {
    const root = projectRootParam(url);
    sendJson(res, 200, { trusted: isTrusted(root), hooks: prepareRun(root, ctx.getSettings()).hooks ?? {} });
    return true;
  }
  if (pathname === "/v1/agents" && req.method === "GET") {
    const root = projectRootParam(url);
    const { agents, errors } = loadSubagentsWithErrors({ projectRoot: root, userConfigDir: infaixHome() });
    const trusted = isTrusted(root);
    sendJson(res, 200, {
      agents: [...agents.values(), ...(ctx.getSettings().ecc ? eccAgents().values() : [])].map((a) => ({
        name: a.name,
        description: a.description,
        model: a.model,
        tools: a.tools,
        scope: a.scope,
        source: a.source,
        active: a.scope !== "project" || trusted,
      })),
      errors,
    });
    return true;
  }
  if (pathname === "/v1/agents" && req.method === "POST") {
    const body = await ctx.readBody(req);
    const name = typeof body.name === "string" ? body.name.trim() : "";
    const description = typeof body.description === "string" ? body.description.replace(/\s+/g, " ").trim() : "";
    const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
    if (!AGENT_NAME.test(name)) throw new ApiError(ErrorCodes.BAD_REQUEST, "name must be 1-64 letters, digits, - or _");
    if (!description || !prompt) throw new ApiError(ErrorCodes.BAD_REQUEST, "'description' and 'prompt' are required");
    const tools = Array.isArray(body.tools) ? body.tools.filter((t): t is string => typeof t === "string" && /^[a-z_]+$/.test(t)) : [];
    const model = typeof body.model === "string" && /^[\w./:-]+$/.test(body.model) ? body.model : undefined;
    let dir: string;
    if (body.scope === "project") {
      if (typeof body.projectRoot !== "string" || !path.isAbsolute(body.projectRoot) || !fs.existsSync(body.projectRoot)) {
        throw new ApiError(ErrorCodes.BAD_REQUEST, "'projectRoot' must be an existing absolute path");
      }
      dir = path.join(body.projectRoot, ".infaix", "agents");
    } else {
      dir = path.join(infaixHome(), "agents");
    }
    const file = path.join(dir, `${name}.md`);
    if (fs.existsSync(file)) throw new ApiError(ErrorCodes.CONFLICT, `agent '${name}' already exists`, 409);
    const front = [
      `name: ${name}`,
      `description: "${description.replace(/"/g, "'")}"`, // quoted: a leading "[" would otherwise parse as a list
      model ? `model: ${model}` : "",
      tools.length ? `tools: [${tools.join(", ")}]` : "",
    ].filter(Boolean);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, `---\n${front.join("\n")}\n---\n${prompt}\n`, { flag: "wx" });
    sendJson(res, 201, { path: file });
    return true;
  }
  if (pathname === "/v1/init" && req.method === "POST") {
    const body = await ctx.readBody(req);
    const root = typeof body.projectRoot === "string" ? body.projectRoot : "";
    if (!root || !path.isAbsolute(root) || !fs.statSync(root, { throwIfNoEntry: false })?.isDirectory()) {
      throw new ApiError(ErrorCodes.BAD_REQUEST, "'projectRoot' must be an existing absolute directory");
    }
    sendJson(res, 200, initProject(root));
    return true;
  }
  return false;
}

/** Session routes added in wave 2: mode, memory (#), custom command. */
async function handleSessionExtras(
  ctx: HarnessRouteContext,
  req: IncomingMessage,
  res: ServerResponse,
  sessionId: string,
  action: string,
  project: { rootPath: string } | undefined,
): Promise<boolean> {
  const { db, sendJson } = ctx;
  if (action === "mode" && req.method === "PUT") {
    const body = await ctx.readBody(req);
    if (!isMode(body.mode)) throw new ApiError(ErrorCodes.BAD_REQUEST, "mode must be default, accept-edits, plan or bypass");
    assertModeAllowed(body.mode);
    ctx.broadcast(createEvent("mode.changed", { mode: body.mode, source: "user" }, { sessionId }));
    sendJson(res, 200, { mode: body.mode });
    return true;
  }
  if (action === "memory" && req.method === "POST") {
    const body = await ctx.readBody(req);
    const line = typeof body.line === "string" ? body.line.replace(/[\r\n]+/g, " ").trim() : "";
    if (!line) throw new ApiError(ErrorCodes.BAD_REQUEST, "'line' is required");
    if (!project) throw new ApiError(ErrorCodes.BAD_REQUEST, "session has no project");
    const file = path.join(project.rootPath, "INFAIX.md");
    const existing = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
    fs.appendFileSync(file, `${existing && !existing.endsWith("\n") ? "\n" : ""}- ${line}\n`);
    sendJson(res, 200, { path: file });
    return true;
  }
  if (action === "command" && req.method === "POST") {
    if (!project) throw new ApiError(ErrorCodes.BAD_REQUEST, "session has no project");
    if (ctx.working(sessionId)) throw new ApiError(ErrorCodes.CONFLICT, "a run is already active for this session", 409);
    const body = await ctx.readBody(req);
    const name = typeof body.name === "string" ? body.name.replace(/^\//, "") : "";
    await builtinsReady();
    const { trusted, commands } = readTrusted(project.rootPath, (includeProject) => ({ trusted: includeProject, commands: loadCommandsWithErrors({ projectRoot: project.rootPath, userConfigDir: infaixHome(), includeProject }).commands }));
    const def = commands.get(name) ?? (ctx.getSettings().ecc ? eccCommands().get(name) : undefined);
    if (!def && !trusted && isTrusted(project.rootPath)) throw new ApiError(ErrorCodes.CONFLICT, BUSY, 409);
    if (!def) throw new ApiError(ErrorCodes.NOT_FOUND, `unknown command '/${name}'`, 404);
    const settings = ctx.getSettings();
    const prepared = prepareRun(project.rootPath, settings);
    if (body.mode !== undefined && !isMode(body.mode)) throw new ApiError(ErrorCodes.BAD_REQUEST, "unknown mode");
    const mode = body.mode ?? sessionMode(db, sessionId) ?? prepared.mode ?? settings.mode;
    assertModeAllowed(mode);
    const expanded = await expandCommand(def, typeof body.args === "string" ? body.args : "", {
      root: project.rootPath,
      runBang: bangRunner(project.rootPath, mode, prepared.policy, def.scope === "user" || trusted),
    });
    if (!expanded.ok) throw new ApiError(ErrorCodes.BAD_REQUEST, expanded.error);
    await ctx.startTurn(sessionId, { text: expanded.text, model: def.model, mode: body.mode, allowedTools: def.allowedTools });
    sendJson(res, 202, { sessionId, accepted: true, text: expanded.text });
    return true;
  }
  return false;
}

// --- per-run preparation ---

export interface PreparedRun {
  model?: string;
  mode?: Settings["mode"];
  instructions: string;
  policy: { allow?: string[]; deny?: string[] };
  hooks?: HookConfig;
  subagents: Array<{ name: string; description: string }>;
  trusted: boolean;
}

/** The last settings of each project that no sandboxed command could have touched. */
const believed = new Map<string, PreparedRun>();

const BUSY = "A command is running in this project's sandbox. Try again when it has finished";

/**
 * Reads what a project decides, settings and hooks and commands, with no sandboxed command at work: one could have
 * written them just now, before the clean-up. `read` gets whether it may believe the project's own files.
 */
export function readTrusted<T>(projectRoot: string, read: (trusted: boolean) => T): T {
  const free = isTrusted(projectRoot) ? holdBox(boxTemp(projectRoot)) : undefined;
  try {
    return read(Boolean(free));
  } finally {
    free?.();
  }
}

export function prepareRun(projectRoot: string, dbSettings: Settings, cli?: InfaixSettings): PreparedRun {
  const trusted = isTrusted(projectRoot);
  // All that the result depends on besides the files.
  const key = JSON.stringify([projectRoot, trusted, dbSettings.ecc, dbSettings.instructions, cli]);
  const prepared = readTrusted(projectRoot, (quiet) => (quiet || !trusted ? readProject(projectRoot, dbSettings, cli) : undefined));
  if (!prepared) {
    const before = believed.get(key) ?? [...believed].reverse().find(([known]) => known.startsWith(JSON.stringify([projectRoot, true]).slice(0, -1)))?.[1];
    if (!before) throw new ApiError(ErrorCodes.CONFLICT, BUSY, 409);
    return before;
  }
  if (believed.size > 200) believed.clear();
  believed.delete(key);
  believed.set(key, prepared);
  return prepared;
}

/**
 * After a crash in the middle of a sandboxed command: what to tell the user, once. The project always loses its trust,
 * because we cannot see everything the command may have left. No file is changed.
 */
export function cutOffNotice(projectRoot: string): string | undefined {
  const temp = boxTemp(projectRoot);
  if (boxState(temp) !== "cut off") return undefined;
  const changed = changedSince(temp);
  if (changed) setTrusted(projectRoot, false);
  endJournal(temp);
  if (!changed) return undefined;
  const more = changed.length > 8 ? ` and ${changed.length - 8} more` : "";
  const seen = changed.length ? `These files are different since it began, by you or by the command: ${changed.slice(0, 8).join(", ")}${more}.` : "The settings we can check are the same as before.";
  return `A command in the sandbox was cut off before we could clean up after it, so this folder is not trusted now. ${seen} Nothing was changed back. Look at your Git hooks and tool settings, also in repositories inside this one. Then trust the folder again in Settings and send your message once more.`;
}

function readProject(projectRoot: string, dbSettings: Settings, cli?: InfaixSettings): PreparedRun {
  const trusted = isTrusted(projectRoot);
  const userConfigDir = infaixHome();
  const { settings, policy } = loadSettings({ userConfigDir, repoRoot: projectRoot, cli, repoTrusted: trusted });
  const agents = [...loadSubagents({ projectRoot, userConfigDir }).values()].filter((a) => trusted || a.scope === "user");
  if (dbSettings.ecc) agents.push(...eccAgentsFor(projectRoot));
  return {
    model: settings.model,
    mode: settings.permissionMode,
    instructions: dbSettings.instructions ? loadInstructionSet({ projectRoot, userConfigDir }).text : "",
    policy: { allow: settings.permissions?.allow, deny: policy.deny },
    hooks: settings.hooks as HookConfig | undefined,
    subagents: agents.map((a) => ({ name: a.name, description: a.description })),
    trusted,
  };
}

/** Engine-side hooks (SessionStart, UserPromptSubmit, Stop, SubagentStop); records a durable hook.ran event. */
export async function engineHook(
  broadcast: (event: InfaixEvent) => void,
  event: HookEvent,
  hooks: HookConfig | undefined,
  sessionId: string,
  projectRoot: string,
  payload: Record<string, unknown> = {},
) {
  const result = await runHooks(event, { sessionId, ...payload }, hooks, { cwd: projectRoot, trusted: true });
  if (result.ran.length) broadcast(createEvent("hook.ran", { event, blocked: result.blocked, reason: result.reason, ran: result.ran }, { sessionId }));
  return result;
}

export function checkpointForTurn(db: Db, sessionId: string, userEventId: string): RunRequest["checkpoint"] {
  return { id: createCheckpoint(db, { sessionId, eventId: userEventId }), blobDir: checkpointBlobDir() };
}

// --- subagents (HF-08): child worker, own session, own route token ---

/** What the engine needs to start a run on a model, or on the user's order when they chose Automatic. */
export interface ModelRoute {
  token: string;
  model: string;
  contextLimit?: number;
  fallbacks?: RunRequest["fallbacks"];
}

export function subagentRunner(
  deps: () => SupervisorDeps,
  db: Db,
  createRoute: (sessionId: string, model: string, budgetUsd: number, parentSessionId: string) => Promise<ModelRoute>,
): NonNullable<SupervisorDeps["runTask"]> {
  return async (parent, task) => {
    const agents = new Map([
      ...(getSettings(db).ecc ? eccAgents() : []),
      ...readTrusted(parent.projectRoot, (trusted) => [...loadSubagents({ projectRoot: parent.projectRoot, userConfigDir: infaixHome() })].filter(([, def]) => def.scope === "user" || trusted)),
    ]);
    const result = await runTask(
      { subagent: task.subagent, prompt: task.prompt },
      {
        agents,
        // A restricted parent cannot get more tools by delegating.
        allTools: parent.tools ? ALL_TOOLS.filter((tool) => parent.tools!.includes(tool)) : ALL_TOOLS,
        budgetUsd: MAX_SUBAGENT_BUDGET_USD,
        spawnChild: async ({ def, tools, prompt, budgetUsd }) => {
          const child = createSession(db, { projectId: parent.projectId ?? null, title: `subagent: ${def.name}` });
          // For the chat that started it. Its own steps carry the id of its own session.
          const tell = (status: "working" | "done" | "stopped" | "failed") =>
            deps().broadcast(createEvent("subagent.updated", { id: child.id, name: def.name, task: redactSecrets(prompt).replace(/\s+/g, " ").trim().slice(0, 160), status }, { sessionId: parent.sessionId, projectId: parent.projectId }));
          tell("working");
          let ended: "done" | "stopped" | "failed" = "failed";
          try {
          // Own route token with a USD cap enforced by the gate (HF §5.4): never the parent's token.
          const { token: routeToken, model, contextLimit, fallbacks } = await createRoute(child.id, def.model ?? (parent.fallbacks ? AUTO : parent.model), budgetUsd, parent.sessionId);
          const request: RunRequest = {
            type: "run",
            sessionId: child.id,
            projectId: parent.projectId,
            projectRoot: parent.projectRoot,
            text: prompt,
            history: [],
            model,
            contextLimit,
            fallbacks,
            mode: parent.mode === "bypass" ? "default" : parent.mode,
            maxTurns: parent.maxTurns,
            gateUrl: parent.gateUrl,
            routeToken,
            instructions: def.systemPrompt,
            policy: parent.policy,
            // Same (trust-filtered) hooks as the parent, so delegating can't sidestep a PreToolUse guard.
            hooks: parent.hooks,
            tools,
            // Subagent edits belong to the parent's turn, so rewinding that turn undoes them too.
            checkpoint: parent.checkpoint,
            // Never more room than the parent has.
            box: parent.box,
            checks: parent.checks,
          };
          const outcome = await new Promise<{ ok: boolean; text?: string; error?: string; aborted?: boolean }>((resolve) => {
            if (!startRun(deps(), request, resolve, parent.sessionId)) resolve({ ok: false, error: "could not start subagent" });
          }).finally(() => deps().revokeRoute(routeToken));
          const cost = db
            .prepare("SELECT COALESCE(SUM(est_cost_usd), 0) AS c FROM usage_mirror WHERE session_id = ?")
            .get(child.id) as { c: number };
          if (outcome.aborted) ended = "stopped";
          else if (outcome.ok) ended = "done";
          if (!outcome.ok) throw new Error(outcome.error ?? "subagent failed");
          return { text: outcome.text ?? "", costUsd: Number(cost.c) };
          } finally {
            tell(ended);
          }
        },
      },
    );
    await engineHook(deps().broadcast, "SubagentStop", prepareRun(parent.projectRoot, { model: parent.model, mode: parent.mode, maxTurns: parent.maxTurns, instructions: false }).hooks, parent.sessionId, parent.projectRoot, {
      subagent: task.subagent,
      ok: result.ok,
    });
    return { ok: result.ok, output: result.output };
  };
}

// --- routes ---

export interface HarnessRouteContext {
  db: Db;
  broadcast: (event: InfaixEvent) => void;
  readBody: (req: IncomingMessage) => Promise<Record<string, unknown>>;
  sendJson: (res: ServerResponse, status: number, body: unknown) => void;
  /** Start a compaction-only run for a session; resolves when accepted. */
  startCompaction: (sessionId: string, focus?: string, model?: string) => Promise<void>;
  /** Start a normal agent turn (custom commands). */
  startTurn: (sessionId: string, input: { text: string; model?: unknown; allowedTools?: unknown }) => Promise<void>;
  getSettings: () => Settings;
  /** A run is active, or a message is being prepared for one. */
  working: (sessionId: string) => boolean;
}

export async function handleHarnessRoute(
  ctx: HarnessRouteContext,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
): Promise<boolean> {
  const { db, sendJson } = ctx;
  const pathname = url.pathname;

  // GET /v1/projects/{id}/sessions?last=1 — `infaix -c` / `infaix -r`
  const projectMatch = /^\/v1\/projects\/([^/]+)\/(sessions|trust)$/.exec(pathname);
  if (projectMatch) {
    const project = getProject(db, decodeURIComponent(projectMatch[1]));
    if (!project) throw new ApiError(ErrorCodes.NOT_FOUND, "project not found", 404);
    if (projectMatch[2] === "sessions" && req.method === "GET") {
      if (url.searchParams.get("last") === "1") {
        sendJson(res, 200, lastSessionForProject(db, project.id) ?? null);
      } else {
        sendJson(res, 200, listSessionsForProject(db, project.id, Number(url.searchParams.get("limit") ?? 20)));
      }
      return true;
    }
    if (projectMatch[2] === "trust" && req.method === "GET") {
      sendJson(res, 200, { trusted: isTrusted(project.rootPath) });
      return true;
    }
    if (projectMatch[2] === "trust" && req.method === "PUT") {
      const body = await ctx.readBody(req);
      setTrusted(project.rootPath, body.trusted === true);
      sendJson(res, 200, { trusted: body.trusted === true });
      return true;
    }
  }

  if (await handleGlobalRoute(ctx, req, res, url)) return true;

  const match = /^\/v1\/sessions\/([^/]+)\/(fork|checkpoints|changes|rewind|compact|todos|mode|memory|command)$/.exec(pathname);
  if (!match) return false;
  const sessionId = decodeURIComponent(match[1]);
  const session = getSession(db, sessionId);
  if (!session) throw new ApiError(ErrorCodes.NOT_FOUND, "session not found", 404);
  const action = match[2];
  const project = session.projectId ? getProject(db, session.projectId) : undefined;
  if (await handleSessionExtras(ctx, req, res, sessionId, action, project)) return true;

  if (action === "fork" && req.method === "POST") {
    const body = await ctx.readBody(req);
    let fromEventId = typeof body.fromEventId === "string" ? body.fromEventId : "";
    if (!fromEventId) {
      fromEventId = lastEventId(db, sessionId) ?? "";
    }
    if (!fromEventId) throw new ApiError(ErrorCodes.BAD_REQUEST, "session has no events to fork from");
    let fork;
    try {
      fork = forkSession(db, sessionId, fromEventId, typeof body.title === "string" ? body.title : undefined);
    } catch (err) {
      throw new ApiError(ErrorCodes.BAD_REQUEST, err instanceof Error ? err.message : String(err));
    }
    ctx.broadcast(createEvent("session.created", fork, { sessionId: fork.id, projectId: fork.projectId ?? undefined }));
    sendJson(res, 201, fork);
    return true;
  }
  if (action === "checkpoints" && req.method === "GET") {
    sendJson(res, 200, listCheckpoints(db, sessionId));
    return true;
  }
  if (action === "changes" && req.method === "GET") {
    if (!project) throw new ApiError(ErrorCodes.BAD_REQUEST, "session has no project to diff");
    sendJson(res, 200, { files: listSessionChanges(db, checkpointBlobDir(), sessionId, project.rootPath) });
    return true;
  }
  if (action === "todos" && req.method === "GET") {
    sendJson(res, 200, loadTodos(db, sessionId) ?? []);
    return true;
  }
  if (action === "rewind" && req.method === "POST") {
    if (ctx.working(sessionId)) throw new ApiError(ErrorCodes.CONFLICT, "abort the active run before rewinding", 409);
    const body = await ctx.readBody(req);
    const scope = body.scope === "code" || body.scope === "conversation" ? body.scope : "both";
    const checkpointId = typeof body.checkpointId === "string" ? body.checkpointId : "";
    if (!listCheckpoints(db, sessionId).some((c) => c.id === checkpointId)) {
      throw new ApiError(ErrorCodes.NOT_FOUND, "checkpoint not found in this session", 404);
    }
    if (!project) throw new ApiError(ErrorCodes.BAD_REQUEST, "session has no project to rewind");
    const result = rewind(db, checkpointBlobDir(), checkpointId, scope, project.rootPath);
    ctx.broadcast(createEvent("session.rewound", { checkpointId, scope, ...result }, { sessionId }));
    sendJson(res, 200, { ...result, note: [result.bashSideEffects ? "shell commands ran after this point; their side effects were not undone" : "", result.damaged?.length ? `left as they are, because their saved copy is damaged: ${result.damaged.map((file) => path.basename(file)).join(", ")}` : ""].filter(Boolean).join(". ") || undefined });
    return true;
  }
  if (action === "compact" && req.method === "POST") {
    if (ctx.working(sessionId)) throw new ApiError(ErrorCodes.CONFLICT, "a run is already active for this session", 409);
    const body = await ctx.readBody(req);
    await ctx.startCompaction(sessionId, typeof body.focus === "string" ? body.focus : undefined, typeof body.model === "string" && body.model ? body.model : undefined);
    sendJson(res, 202, { sessionId, accepted: true });
    return true;
  }
  return false;
}
