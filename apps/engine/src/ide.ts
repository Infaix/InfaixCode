// The part of the API behind the editor window: Git, search, file actions, extensions and short model answers.
import fs from "node:fs";
import { dataPath } from "#platform";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { IncomingMessage, ServerResponse } from "node:http";
import { ApiError, ErrorCodes } from "#contracts";
import { Completer } from "./complete.ts";
import type { CompleteDeps } from "./complete.ts";
import { bringBack, discardCopy, listCopies, makeCopy, takeBack } from "./copies.ts";
import { Extensions } from "./extensions.ts";
import { requireProjectDir } from "./files.ts";
import { gitAction, gitBranches, gitCommitFiles, gitDiffText, gitHub, gitLines, gitLog, gitSides, gitStatus, restoreCopies } from "./git.ts";
import type { McpHub } from "./mcp.ts";
import { findProblems, pickTask, languageTools, projectTasks } from "./build.ts";
import type { Jobs } from "./jobs.ts";
import { checkPacks, enablePack, installPack, listPacks, lookAtPack, removePack, searchPacks } from "./packs.ts";
import { deleteFile, editFiles, makeFolder, moveFile, replaceInProject, searchProject } from "./search.ts";
import { daysOf, readAgain, refreshPrices, setPrice, setSource, statsReport } from "./stats.ts";
import type { GateRow } from "./stats.ts";
import { installVoice, listVoice, removeVoice, stopVoice } from "./voice.ts";

export interface IdeDeps extends CompleteDeps {
  mcp: McpHub;
  jobs: () => Jobs;
  /** Starts an empty session for a project folder and returns its id. */
  newSession: (projectRoot: string, title: string) => string;
  busy: (sessionId: string) => boolean;
  /** What the gate has counted, and the engine's own database. */
  usage: () => Promise<GateRow[]>;
  db: DatabaseSync;
  /** The model used when the request names none. */
  model: () => string;
  /** The model that Automatic means right now. Suggestions and commit messages do not move on to another by themselves. */
  pick: (model: string) => string;
}

/** Builds are kept beside the agents' background commands, under the folder they belong to. */
const buildOf = (folder: string) => `build:${folder}`;

export class Ide {
  private deps: IdeDeps;
  private completer: Completer;
  private found?: Extensions;

  constructor(deps: IdeDeps) {
    this.deps = deps;
    this.completer = new Completer(deps);
  }

  private get extensions(): Extensions {
    return (this.found ??= new Extensions());
  }

  /** The last build of a folder: whether it runs, what it printed last, and the problems in it. */
  private build(folder: string): unknown {
    const job = this.deps.jobs().list(buildOf(folder), 60_000)[0];
    if (!job) return { build: null };
    // null: still running, or stopped before it could end by itself.
    const ended = /^exit (\d+)$/.exec(job.exit ?? "");
    // A command that is printed can look like an error in a file that is not there.
    const problems = findProblems(folder, job.tail).filter((problem) => fs.existsSync(path.join(folder, problem.file)));
    return { build: { root: folder, command: job.command, startedAt: job.startedAt, running: job.running, exit: ended ? Number(ended[1]) : null, output: job.tail.slice(-20_000), problems } };
  }

  /** Answers a request, or returns undefined when it is for someone else. */
  async handle(req: IncomingMessage, url: URL, readBody: () => Promise<Record<string, unknown>>): Promise<unknown> {
    const route = `${req.method} ${url.pathname.replace(/^\/v1\//, "")}`;
    const get = (key: string) => url.searchParams.get(key) ?? "";
    const model = (body: Record<string, unknown>) => this.deps.pick(typeof body.model === "string" && body.model ? body.model : this.deps.model());
    const text = (value: unknown) => (typeof value === "string" ? value : "");
    const root = get("root");
    switch (route) {
      case "GET git/status":
        return gitStatus(root);
      case "GET git/log":
        return gitLog(root, { limit: Number(get("limit")) || undefined, all: get("all") === "1", file: get("path") || undefined });
      case "GET git/commit":
        return gitCommitFiles(root, get("id"));
      case "GET git/sides":
        return gitSides(root, get("path"), { staged: get("staged") === "1", head: get("head") === "1", commit: get("commit") || undefined, from: get("from") || undefined });
      case "GET git/branches":
        return gitBranches(root);
      case "GET git/lines":
        return gitLines(root, get("path"));
      case "GET git/github":
        return gitHub(root);
      case "GET git/copies":
        return listCopies(root);
      case "POST git/copy": {
        const body = await readBody();
        return makeCopy(body.root, (projectRoot) => this.deps.newSession(projectRoot, "Agent in its own copy"));
      }
      case "POST git/copy-bring":
        return bringBack(await this.idle(readBody));
      case "POST git/copy-undo":
        return takeBack(await this.idle(readBody));
      case "POST git/copy-discard":
        return discardCopy(await this.idle(readBody));
      case "POST git/message": {
        const body = await readBody();
        return { message: await this.completer.commitMessage(await gitDiffText(body.root), model(body)) };
      }
      case "POST search":
        return this.search(await readBody());
      case "POST replace": {
        const body = await readBody();
        return replaceInProject(body.root, body);
      }
      case "POST file/edits": {
        const body = await readBody();
        return editFiles(body.root, body);
      }
      case "POST file/restore": {
        const body = await readBody();
        return restoreCopies(body.root, body.id);
      }
      case "POST file/folder": {
        const body = await readBody();
        return makeFolder(body.root, body.path);
      }
      case "POST file/move": {
        const body = await readBody();
        return moveFile(body.root, body.from, body.to);
      }
      case "POST file/delete": {
        const body = await readBody();
        return deleteFile(body.root, body.path);
      }
      case "GET stats":
        return statsReport(this.deps.db, this.deps.usage, { ...daysOf(get("period"), get("day")), source: get("source") });
      case "POST stats/source": {
        const body = await readBody();
        await setSource(body.id, body.on);
        return { ok: true };
      }
      case "POST stats/price": {
        const body = await readBody();
        setPrice(body.provider, body.model, body.price);
        return { ok: true };
      }
      case "POST stats/refresh":
        readAgain();
        await refreshPrices();
        return { ok: true };
      case "GET languages":
        return { tools: languageTools() };
      case "GET tasks":
        return { tasks: projectTasks(root, get("file")) };
      case "POST build": {
        const body = await readBody();
        const folder = requireProjectDir(text(body.root));
        const task = pickTask(folder, body.command, body.file);
        fs.mkdirSync(dataPath("build"), { recursive: true, mode: 0o700 });
        const jobs = this.deps.jobs();
        jobs.stopChat(buildOf(folder));
        const started = jobs.start(buildOf(folder), task.command, folder);
        if (!started.ok) throw new ApiError(ErrorCodes.CONFLICT, started.output, 409);
        return this.build(folder);
      }
      case "GET build":
        return this.build(requireProjectDir(text(root)));
      case "POST build/stop": {
        const folder = requireProjectDir(text((await readBody()).root));
        this.deps.jobs().stopChat(buildOf(folder));
        return this.build(folder);
      }
      case "GET extensions":
        return { extensions: this.extensions.list() };
      case "GET extensions/search":
        return this.extensions.search(get("q"), get("category"), Number(get("offset")));
      case "GET extensions/look":
        return this.extensions.look(...split(get("id")));
      case "GET extensions/theme":
        return this.extensions.colours(get("id"));
      case "GET extensions/snippets":
        return { snippets: this.extensions.snippets(get("language")) };
      case "POST extensions/install":
        return this.extensions.install(...split(text((await readBody()).id)));
      case "POST extensions/enable": {
        const body = await readBody();
        return this.extensions.enable(text(body.id), body.enabled === true);
      }
      case "POST extensions/remove":
        this.extensions.remove(text((await readBody()).id));
        return { ok: true };
      case "GET packs":
        return { packs: listPacks() };
      case "GET packs/search":
        return searchPacks({ q: get("q"), kind: get("kind") || "skills", language: get("language"), sort: get("sort") || "stars", fresh: get("fresh") === "1", licensed: get("licensed") === "1", page: Number(get("page")) || 1 });
      case "GET packs/look":
        return lookAtPack(get("repo"));
      case "POST packs/install": {
        const body = await readBody();
        return installPack(text(body.id), text(body.commit));
      }
      case "POST packs/enable": {
        const body = await readBody();
        return enablePack(text(body.id), body.enabled === true);
      }
      case "POST packs/remove":
        removePack(text((await readBody()).id));
        return { ok: true };
      case "POST packs/check":
        return checkPacks();
      case "GET voice":
        return listVoice();
      case "POST voice/install":
        return installVoice((await readBody()).id);
      case "POST voice/stop":
        return stopVoice((await readBody()).id);
      case "POST voice/remove":
        return removeVoice((await readBody()).id);
      case "GET extensions/tools":
        return this.extensions.tools(get("q"), get("cursor"));
      case "POST extensions/tools":
        return this.addTool(text((await readBody()).id));
      case "POST complete": {
        const body = await readBody();
        return this.completer.inline({ ...body, model: model(body) });
      }
      case "POST rewrite": {
        const body = await readBody();
        return { text: await this.completer.rewrite({ ...body, model: model(body) }) };
      }
      default: {
        const action = /^POST git\/([a-z-]+)$/.exec(route)?.[1];
        return action ? gitAction(action, await readBody()) : undefined;
      }
    }
  }

  /** The session named in the request, once its agent has stopped writing. */
  private async idle(readBody: () => Promise<Record<string, unknown>>): Promise<string> {
    const { session } = await readBody();
    if (typeof session !== "string") throw new ApiError(ErrorCodes.BAD_REQUEST, "'session' is required");
    if (this.deps.busy(session)) throw new ApiError(ErrorCodes.CONFLICT, "This agent is still working. Stop it or wait until it is done.", 409);
    return session;
  }

  private search(body: Record<string, unknown>) {
    return searchProject(body.root, body);
  }

  /** Adds a tool server from the registry. The entry is looked up again here: the client only says which one. */
  private async addTool(id: string) {
    const { servers } = await this.extensions.tools(id, "");
    const entry = servers.find((row) => row.id === id);
    if (!entry) throw new ApiError(ErrorCodes.NOT_FOUND, "that tool is not in the registry any more", 404);
    if (entry.blocked) throw new ApiError(ErrorCodes.BAD_REQUEST, entry.blocked);
    const taken = this.deps.mcp.list();
    const same = taken.find((row) => row.command === entry.command && row.args.join("\0") === entry.args.join("\0"));
    if (same) return same;
    let name = entry.name;
    for (let at = 2; taken.some((row) => row.name === name); at++) name = `${entry.name.slice(0, 20)}-${at}`;
    // Off, and asking before every call: adding it must not start a stranger's program.
    return this.deps.mcp.save(name, { command: entry.command, args: entry.args, enabled: false, askFirst: true });
  }
}

function split(id: string): [string, string] {
  const at = id.indexOf(".");
  if (at < 1) throw new ApiError(ErrorCodes.BAD_REQUEST, "unknown extension");
  return [id.slice(0, at), id.slice(at + 1)];
}
