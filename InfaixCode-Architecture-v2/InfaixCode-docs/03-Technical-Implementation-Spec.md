# InfaixCode — Technical Implementation Specification

Date: 2026-12-07 · Audience: the developer and AI coding agents implementing InfaixCode
Tags: [R] decision · [A] assumption · [POC] prove first. Interfaces below are normative unless marked [A].

## 1. Monorepo layout

pnpm workspaces + Turborepo. TypeScript strict, ESM, Node LTS pinned in `.nvmrc` and `engines`.

```text
infaixcode/
├── apps/
│   ├── engine/            # infaix-engine: API server, orchestrator host, worker supervisor
│   ├── gate/              # infaix-gate: spend gate + provider adapters + sync (own process)
│   ├── worker/            # infaix-worker: child-process entry hosting one AgentRuntime
│   ├── cli/               # `infaix` binary: TUI + headless commands
│   └── desktop/           # Tauri 2 app (src-tauri/ Rust shell, src/ React UI)
├── packages/
│   ├── contracts/         # Zod schemas, event types, API DTOs, error codes (no runtime deps)
│   ├── platform/          # OS abstraction: paths, shells, process trees, keyring, autostart
│   ├── store/             # SQLite access, migrations, event log, projections
│   ├── security/          # permission engine, policy evaluation, sandbox wrapper, redaction
│   ├── models/            # model registry, eligibility rules, selector (pure logic)
│   ├── runtime/           # AgentRuntime interfaces + PiRuntimeAdapter + worker IPC protocol
│   ├── orchestrator/      # planner contract, task graph, scheduler, locks, worktrees, integrator
│   ├── brain/             # vault I/O, indexer, retrieval, reflection, curator
│   ├── skills/            # SKILL.md parser/validator, registry, quarantine scanner
│   ├── profiles/          # profile schema, inheritance resolver, compiler
│   ├── learning/          # signal collection, stats, proposals, eval runner glue
│   ├── client/            # generated typed API client + SSE helper (used by cli/desktop)
│   └── ui/                # shared React components for desktop (and future web)
├── profiles/              # shipped profiles (general, coder, roblox-studio, godot, blender)
├── skills/                # shipped built-in skills
├── evals/                 # eval suites per profile + fixtures
├── docs/                  # these specs, ADRs, runbooks
└── scripts/               # build, release, codegen
```

### 1.1 Dependency direction (enforced by lint rule) [R]

```text
contracts
   ▲
platform ◄──────────────┐
   ▲                    │
store   security   models   skills   profiles
   ▲       ▲         ▲        ▲         ▲
   └───────┴────┬────┴────────┴─────────┘
                │
       brain   runtime   learning
          ▲       ▲         ▲
          └───────┼─────────┘
              orchestrator
                  ▲
   apps/engine  apps/worker  apps/gate(uses contracts, platform, store, models, security only)
   apps/cli, apps/desktop  → client → contracts   (never import engine internals)
```

Rules:
- `contracts` imports nothing internal.
- Clients depend only on `client`, `contracts` and `ui`.
- `apps/gate` must not depend on `runtime`, `orchestrator`, `brain`, `skills` or `profiles`. It is a small, auditable codebase.
- No circular imports. CI runs `dependency-cruiser` (or an equivalent) with these rules.

## 2. Processes and lifecycle

| Process | Binary | Started by | Stops when |
|---|---|---|---|
| Engine | `infaix-engine` | CLI or desktop if not running; optional autostart | Explicit shutdown, or idle timeout with no clients and no running tasks (default 30 min) |
| Gate | `infaix-gate` | Engine (supervised child) | Engine shutdown |
| Worker | `infaix-worker` | Engine, one per active agent | Task end, cancel, or engine shutdown |
| Desktop | Tauri | User | User; does not stop the engine |
| CLI | `infaix` | User | User; does not stop the engine |

### 2.1 Discovery file [R]
`~/.infaix/run/engine.json` (Windows: `%LOCALAPPDATA%\Infaix\run\engine.json`), written atomically with user-only ACL:
```json
{ "pid": 1234, "port": 47100, "token": "<random 256-bit>", "version": "0.4.0", "startedAt": "2026-12-07T09:00:00Z" }
```
A client checks that the pid is alive and calls `GET /v1/health` with the token. If either check fails, it removes the file and starts a new engine. A single-instance lock file (`engine.lock`, exclusive OS lock) prevents races.

### 2.2 Shutdown and cleanup [R] [POC]
- The engine owns a process registry. Workers are spawned in a new process group (POSIX) or a Job Object configured to kill on close (Windows) [A].
- Cancel sequence: `runtime.abort` RPC, wait 5 s, then kill the process tree. The worktree is kept for inspection unless the task is discarded.
- On startup, the engine reaps orphans recorded in the registry table, then marks interrupted tasks.

## 3. Engine API (v1)

Base `http://127.0.0.1:<port>/v1`. Auth: `Authorization: Bearer <token>`. JSON bodies. Errors use `{ error: { code, message, details? } }` with codes listed in `contracts/errors.ts`.

### 3.1 Resources
| Method & path | Purpose |
|---|---|
| `GET /health` | Version, uptime, gate status |
| `GET /events?since=<eventId>` | **SSE** stream of all events visible to the client; supports `Last-Event-ID` |
| `GET/POST /projects`, `GET/PATCH/DELETE /projects/{id}` | Register repos (path, default profile, policies) |
| `GET/POST /sessions`, `GET /sessions/{id}` | Sessions (project, profile, title, status) |
| `POST /sessions/{id}/messages` | Send user input `{ text, attachments?, deliverAs?: "prompt"|"steer"|"followUp" }` |
| `POST /sessions/{id}/abort` | Abort the active run |
| `GET /sessions/{id}/transcript?cursor=` | Paged messages and tool calls |
| `POST /sessions/{id}/plan` | Ask the planner for a task graph |
| `POST /plans/{id}/approve` · `/reject` · `PATCH /plans/{id}` | Plan review |
| `GET /tasks?session=` · `GET /tasks/{id}` · `POST /tasks/{id}/cancel` · `/retry` | Task control |
| `GET /agents?state=running` | Live agent list (profile, model, task, tokens, cost) |
| `GET /approvals?status=pending` · `POST /approvals/{id}/decide` | Tool, plan, spend and skill approvals |
| `GET /diffs/{taskId}` · `POST /integrations/{id}/merge` | Review and integration |
| `GET /providers` · `POST /providers` · `POST /providers/{id}/test` · `DELETE /providers/{id}` | Proxied to the gate's admin API (secrets never returned) |
| `GET /models?free=true&capability=tools` · `POST /models/sync` · `GET /models/recommend?task=` | Registry views |
| `GET /promotions` · `GET /credits` · `GET /usage?groupBy=model,day` | Account and usage views |
| `GET/PUT /profiles/{name}` · `POST /profiles/{name}/test` | Profiles |
| `GET /skills` · `POST /skills/import` · `POST /skills/{id}/approve` | Skills lifecycle |
| `GET /brain/search?q=&project=` · `GET/PUT /brain/notes/{id}` · `GET /brain/proposals` | Brain |
| `GET /learning/proposals` · `POST /learning/proposals/{id}/decide` | Learning |
| `GET/PUT /settings` | Settings (policy changes require local confirmation, see Doc 4) |
| `POST /terminals` · `WS /terminals/{id}` | PTY sessions for the integrated terminal (WebSocket justified: bidirectional byte stream) |

### 3.2 Event envelope (`contracts/events.ts`) [R]
```ts
interface InfaixEvent<T extends string = string, P = unknown> {
  id: string;            // monotonic ULID; also SSE id
  type: T;               // e.g. "agent.started", "usage.recorded"
  ts: string;            // ISO time
  sessionId?: string; taskId?: string; agentId?: string; projectId?: string;
  durable: boolean;      // false = live-only (deltas), not persisted
  payload: P;
}
```
Event families:
- `session.*` (created, renamed, closed)
- `message.*` (user, assistant.delta [live], assistant.final)
- `tool.*` (requested, approved, denied, started, output [live], finished)
- `agent.*` (spawned, state, settled, crashed)
- `task.*` (created, state, retry, escalated)
- `plan.*`, `approval.*`
- `usage.recorded`, `budget.*`
- `model.*` (synced, eligibility.changed)
- `promotion.*` (detected, verified, expiring, expired)
- `memory.*` (proposed, accepted, flagged)
- `skill.*` (imported, quarantined, approved, archived)
- `learning.*`, `integration.*`, `system.*`

## 4. Database schema (SQLite, `~/.infaix/infaix.db`) [R]

WAL mode, `foreign_keys=ON`, `busy_timeout=5000`. Migrations live in `packages/store/migrations/NNNN_name.sql`, are forward-only and are checked by tests. The gate has its **own** database (`gate.db`, Doc 4), so the engine cannot rewrite spend state.

```sql
CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT, root_path TEXT NOT NULL, default_profile TEXT,
  policy_json TEXT NOT NULL DEFAULT '{}', created_at TEXT, updated_at TEXT);

CREATE TABLE sessions (id TEXT PRIMARY KEY, project_id TEXT REFERENCES projects(id), title TEXT,
  profile TEXT, status TEXT CHECK(status IN ('active','idle','closed')), created_at TEXT, updated_at TEXT);

CREATE TABLE events (id TEXT PRIMARY KEY, type TEXT NOT NULL, ts TEXT NOT NULL, session_id TEXT, task_id TEXT,
  agent_id TEXT, project_id TEXT, payload_json TEXT NOT NULL);
CREATE INDEX events_session ON events(session_id, id);
CREATE INDEX events_task ON events(task_id, id);

CREATE TABLE plans (id TEXT PRIMARY KEY, session_id TEXT, status TEXT, graph_json TEXT NOT NULL,
  created_at TEXT, decided_at TEXT);

CREATE TABLE tasks (id TEXT PRIMARY KEY, plan_id TEXT, session_id TEXT, parent_id TEXT, title TEXT, brief TEXT,
  profile TEXT, model_policy_json TEXT, status TEXT NOT NULL, priority INTEGER DEFAULT 0,
  workspace_kind TEXT CHECK(workspace_kind IN ('base','worktree','none')), worktree_path TEXT, branch TEXT,
  path_scope_json TEXT, resources_json TEXT, budget_json TEXT, validation_json TEXT,
  retry_policy_json TEXT, attempts INTEGER DEFAULT 0, output_summary TEXT, created_at TEXT, updated_at TEXT);
CREATE TABLE task_deps (task_id TEXT REFERENCES tasks(id), depends_on TEXT REFERENCES tasks(id),
  PRIMARY KEY(task_id, depends_on));

CREATE TABLE agents (id TEXT PRIMARY KEY, task_id TEXT, session_id TEXT, profile TEXT, model_route TEXT,
  pid INTEGER, state TEXT, started_at TEXT, ended_at TEXT, exit_reason TEXT);

CREATE TABLE resource_locks (resource TEXT PRIMARY KEY, task_id TEXT, acquired_at TEXT, expires_at TEXT);

CREATE TABLE approvals (id TEXT PRIMARY KEY, kind TEXT CHECK(kind IN ('tool','plan','spend','skill','memory','learning','policy')),
  session_id TEXT, task_id TEXT, request_json TEXT, status TEXT, decision_json TEXT,
  requested_at TEXT, decided_at TEXT, expires_at TEXT);

CREATE TABLE usage_mirror (request_id TEXT PRIMARY KEY, ts TEXT, session_id TEXT, task_id TEXT, agent_id TEXT,
  profile TEXT, provider TEXT, account_id TEXT, model TEXT, input_tokens INTEGER, output_tokens INTEGER,
  cached_tokens INTEGER, reasoning_tokens INTEGER, est_cost_usd REAL, reported_cost_usd REAL,
  classification TEXT, latency_ms INTEGER);   -- read-only mirror of gate ledger for dashboards

CREATE TABLE feedback (id TEXT PRIMARY KEY, ts TEXT, session_id TEXT, task_id TEXT, agent_id TEXT,
  kind TEXT, value TEXT, note TEXT);          -- thumbs, revert, hand_edit, retry, test_pass, test_fail...

CREATE TABLE profile_versions (profile TEXT, version TEXT, git_sha TEXT, created_at TEXT, PRIMARY KEY(profile, version));
CREATE TABLE skills (id TEXT PRIMARY KEY, name TEXT, path TEXT, source TEXT, licence TEXT, trust TEXT,
  status TEXT CHECK(status IN ('active','quarantined','proposed','archived','disabled')), content_sha TEXT,
  created_by TEXT, created_at TEXT);
CREATE TABLE skill_usage (skill_id TEXT PRIMARY KEY, use_count INTEGER DEFAULT 0, view_count INTEGER DEFAULT 0,
  patch_count INTEGER DEFAULT 0, last_used_at TEXT, last_viewed_at TEXT, last_patched_at TEXT, pinned INTEGER DEFAULT 0);

CREATE TABLE memory_index (note_id TEXT PRIMARY KEY, path TEXT, type TEXT, scope TEXT, project_id TEXT,
  profile TEXT, status TEXT, verified_at TEXT, review_after TEXT, content_sha TEXT, last_retrieved_at TEXT,
  retrieve_count INTEGER DEFAULT 0);
CREATE VIRTUAL TABLE memory_fts USING fts5(note_id UNINDEXED, title, body, tags, tokenize='porter unicode61');
CREATE VIRTUAL TABLE transcript_fts USING fts5(session_id UNINDEXED, message_id UNINDEXED, role, text);

CREATE TABLE retrievals (id TEXT PRIMARY KEY, ts TEXT, task_id TEXT, note_ids_json TEXT, tokens INTEGER);
CREATE TABLE learning_proposals (id TEXT PRIMARY KEY, kind TEXT, target TEXT, diff TEXT, evidence_json TEXT,
  eval_json TEXT, risk TEXT, status TEXT, created_at TEXT, decided_at TEXT);
CREATE TABLE process_registry (pid INTEGER PRIMARY KEY, kind TEXT, owner_id TEXT, started_at TEXT);
CREATE TABLE settings (key TEXT PRIMARY KEY, value_json TEXT);
```

[POC] Confirm that the chosen SQLite binding ships with FTS5 enabled on all three OSes. If `node:sqlite` lacks it, use `better-sqlite3` (prebuilt binaries).

## 5. Runtime interfaces (`packages/runtime`) [R]

```ts
export interface AgentRuntime {
  readonly id: "pi" | string;
  createSession(opts: CreateSessionOptions): Promise<AgentSession>;
}

export interface CreateSessionOptions {
  cwd: string;                         // worktree path
  systemPrompt: string;                // compiled from profile + memory package
  modelRoute: ModelRoute;              // { provider, model, baseUrl: gateUrl, gateToken, routeId }
  tools: ToolSpec[];                   // allowed tool set after policy filter
  skillsIndex: SkillSummary[];         // name+description only
  mcpServers: McpServerSpec[];
  limits: { maxTurns?: number; maxTokens?: number; timeoutMs?: number };
  transcriptPath?: string;             // runtime-owned transcript file
}

export interface AgentSession {
  prompt(input: UserInput): Promise<void>;
  steer(input: UserInput): Promise<"queued" | "handled">;
  followUp(input: UserInput): Promise<"queued" | "handled">;
  abort(): Promise<void>;
  compact(): Promise<void>;
  onEvent(cb: (e: RuntimeEvent) => void): () => void;   // normalized events
  dispose(): Promise<void>;
}

export interface ToolHost {             // implemented by engine, called by runtime via IPC
  authorize(call: ToolCallRequest): Promise<{ allow: true } | { allow: false; reason: string }>;
  execute(call: ToolCallRequest, signal: AbortSignal): AsyncIterable<ToolOutputChunk>;
}
```

### 5.1 PiRuntimeAdapter mapping [R] [V for Pi API names]
| Infaix | Pi |
|---|---|
| `createSession` | `createAgentSession({ cwd, model, customTools, excludeTools, sessionManager, resourceLoader })` |
| `prompt/steer/followUp/abort` | `session.prompt/steer/followUp/abort` |
| `onEvent` | `session.subscribe` → map `message_update`, `message_end`, `agent_settled`, tool events, compaction events |
| Permission gate | Inline extension: `pi.on("tool_call", …)` → `ToolHost.authorize` → `{ block: true, reason }` on deny |
| System prompt injection | Inline extension: `before_agent_start` returns `systemPrompt` |
| Memory or context injection | `context` hook (bounded package) |
| Model endpoint | `pi.registerProvider("infaix-gate", { baseUrl: gateUrl, ... })`; all models resolve through it |
| Shell or bash execution | Replace built-in bash with an Infaix `bash` tool that calls `ToolHost.execute`, which wraps commands in the sandbox |

Pin the exact Pi version. Adapter contract tests (`packages/runtime/test/contract.spec.ts`) run against both a fake runtime and Pi, so upgrades are caught by CI.

### 5.2 Worker IPC protocol (engine ↔ worker) [R]
JSONL over stdio, mirroring Pi's RPC conventions [V]: requests carry `id` and `type`, responses repeat `id`, events have no `id`.
- Engine → worker: `init`, `prompt`, `steer`, `follow_up`, `abort`, `compact`, `shutdown`, `tool_result`, `authorize_result`.
- Worker → engine: `ready`, `event`, `authorize_request`, `tool_request`, `log`, `fatal`.

The worker never receives provider keys. It holds only `gateUrl` and a per-agent gate token scoped to its route and budget.

## 6. Orchestrator (`packages/orchestrator`) [R]

### 6.1 Task graph schema
```ts
const TaskNode = z.object({
  key: z.string(), title: z.string(), brief: z.string().max(8000),
  profile: z.string(), dependsOn: z.array(z.string()).default([]),
  writes: z.boolean(), pathScope: z.array(z.string()).default([]),
  resources: z.array(z.string()).default([]),       // e.g. "roblox-studio:place:123"
  validation: z.array(z.object({ cmd: z.string(), cwd: z.string().optional(), timeoutS: z.number().default(600) })).default([]),
  budget: z.object({ maxUsd: z.number().default(0), maxTokens: z.number().optional() }),
  retry: z.object({ max: z.number().default(2), escalate: z.enum(["sibling-profile","stronger-free-model","user"]).default("user") }),
});
const TaskGraph = z.object({ goal: z.string(), mode: z.enum(["single","sequential","parallel","hybrid"]), nodes: z.array(TaskNode).min(1) });
```
Validation: the graph is acyclic, every profile exists, every resource name is known, and the budget sum is ≤ the session budget. `maxUsd: 0` means the task may use free routes only.

### 6.2 Task states
`PENDING → READY → RUNNING → REVIEW → VALIDATING → DONE`, with `BLOCKED` (dependency, lock, approval or budget), `FAILED`, `CANCELLED` and `INTERRUPTED` (after an engine restart). The transitions live in one place, `stateMachine.ts`, and are covered by table-driven tests.

### 6.3 Scheduler loop (deterministic)
On every relevant event:
1. Recompute ready tasks.
2. Order them by priority, then critical path.
3. For each, try to acquire its locks and budget reservation.
4. Spawn workers up to `maxParallel` (default 3, configurable per machine).

### 6.4 Worktrees
- Created with `git worktree add <root>/<project>/<taskKey> -b ix/<session>/<taskKey> <base>`.
- Ignored dependency folders (`node_modules`, `Packages`, `.godot`) are linked or rebuilt per a project rule [A].
- Removed after merge.
- Windows uses a short worktree root.

### 6.5 Integrator
A sequential queue:
1. Rebase or merge the task branch onto the integration branch.
2. Run the task's validation commands, then the project's integration validation.
3. Fast-forward on success.
4. On conflict, create a resolution task (worktree, `coder` profile) or ask the user.

The base branch is never force-pushed. Pushing to remotes requires `publish` permission.

### 6.6 Context hand-off
- A child receives: the brief, relevant file paths, a bounded memory package and its parent's acceptance criteria.
- A child returns: a handoff note (summary, changed files, open issues, test results) and a commit range.
- Raw transcripts are not passed between agents.

## 7. Profiles (`profiles/<name>/profile.yaml`) [R]

```yaml
schema: 1
name: roblox-studio
extends: coder
description: Roblox, Luau and Rojo development for Planet 0
instructions: instructions.md          # appended after parent instructions
models:
  tier: free-strong                     # selector hint; never authorises paid
  require: [tool_call]
  minContext: 64000
skills:
  include: [luau-architecture, rojo-workflow, studio-testing, roblox-asset-licensing]
tools:
  allow: [read, edit, write, bash, grep, glob, mcp:roblox-studio]
  deny: []
permissions:
  write: worktree-only
  execute: ask-unknown                  # allow known build/test cmds, ask others
  network: allowlist                    # e.g. create.roblox.com docs
  liveApps: { roblox-studio: ask }
mcp:
  - name: roblox-studio
    command: { windows: "cmd.exe /c %LOCALAPPDATA%\\Roblox\\mcp.bat", macos: "/Applications/RobloxStudio.app/Contents/MacOS/StudioMCP" }
    platforms: [windows, macos]
resources: ["roblox-studio:{project.placeId}"]
validation:
  - "selene src"
  - "rojo build default.project.json -o build/test.rbxl"
memory:
  retrieve: { scopes: [global, project], tags: [roblox, luau], maxTokens: 2500 }
```

The Studio MCP commands above are the documented Windows and macOS launch commands [V]. Selene and Rojo commands are illustrative [A].

Inheritance:
- Scalars: the child overrides the parent.
- Lists: merged, unless the child sets `replace: true`.
- `permissions`: the **most restrictive** value wins, so a child cannot loosen a parent's deny.

The compiler outputs a `ResolvedProfile` that is snapshotted per run (stored in the event log) for reproducibility.

## 8. Skills (`packages/skills`) [R]

- Parse `SKILL.md` per the Agent Skills spec. Required: `name` (≤64 characters, lowercase and hyphens, must match the directory) and `description` (≤1024 characters). Optional: `license`, `compatibility`, `metadata`, `allowed-tools` [V].
- Infaix metadata (string values only, per the spec [V]):
  ```yaml
  metadata:
    infaix.version: "3"
    infaix.profiles: "roblox-studio,coder"
    infaix.requires: "rojo-workflow"
    infaix.source: "local|agent|import:<url>@<sha>"
    infaix.trust: "builtin|local|approved|quarantined"
  ```
- Locations by precedence: project `.infaix/skills/`, user `~/.infaix/skills/`, shipped `skills/`.
- Context injection: a summary index (name and description, about 100 tokens per skill [V spec guidance]). The body loads on activation via a `skill_view` tool, and resources load on demand.
- The quarantine scanner is specified in Doc 4 §7.

## 9. CLI command specification [R]

| Command | Behaviour | Approval |
|---|---|---|
| `infaix` | Open TUI (start engine if needed) | — |
| `infaix run "<task>" [--profile p] [--model m] [--json] [--budget usd]` | Headless run; streams events; exit code reflects task result | Paid use requires `--approve-spend <usd>` **and** interactive confirm unless `--yes-spend` was preconfigured in a policy file |
| `infaix sessions [ls|attach <id>|close <id>]` | Session management | — |
| `infaix tasks [ls|show|cancel|retry]` | Task control | — |
| `infaix approvals [ls|approve <id>|deny <id>]` | Decide pending approvals | Local terminal only |
| `infaix providers` · `providers add <kind>` · `providers test [id]` · `providers rm <id>` · `providers rename` | Accounts; `add` prompts for the key with hidden input and stores it via the gate | Local confirm |
| `infaix models [--free] [--provider] [--capability]` | Registry list with eligibility column | — |
| `infaix models sync [--provider]` | Trigger sync | — |
| `infaix models free` | Verified-free routes with quota remaining | — |
| `infaix models promotions` | Promotions with class, verification, expiry | — |
| `infaix models compare <a> <b>…` | Side-by-side capability, price and eval scores | — |
| `infaix models recommend "<task>" [--profile]` | Ranked candidates with reasons | — |
| `infaix usage [--by model|day|session|profile] [--since]` | Usage report | — |
| `infaix credits` | Balances and quotas with source labels | — |
| `infaix profiles [ls|show|test <name>]` | Profiles | — |
| `infaix skills [ls|import <src>|review <id>|approve <id>|disable <id>]` | Skills | Approve = local confirm |
| `infaix brain [search <q>|show <id>|proposals|accept <id>|reject <id>]` | Memory | — |
| `infaix learn [proposals|show|accept|reject|rollback <id>]` | Learning | Accept = local confirm |
| `infaix engine [status|stop|logs]` | Daemon control | — |

"Local confirm" means an interactive prompt on the same machine. It can't be satisfied by an agent tool call (Doc 4 §5).

## 10. Desktop app structure [R]

- `src-tauri/` keeps Rust minimal: window and tray, single-instance plugin, an engine launcher (spawns `infaix-engine` from bundled resources, or attaches to a running engine), the updater, and deep links.
- No business logic in Rust or React. Everything goes through `packages/client`.
- The React app: routes per view (Doc 1 §8); TanStack Query for queries; an SSE event store (Zustand) feeding live panels; virtualised lists; xterm.js for terminals (WebSocket to the engine PTY).
- Engine packaging [POC]: ship a pinned Node runtime plus the bundled engine and gate JS plus prebuilt native modules under Tauri resources. The CLI installer ships the same engine payload. Avoid single-binary compilers until native-module support is proven.

## 11. Testing strategy [R]

| Layer | What | Tooling |
|---|---|---|
| Unit | State machines, policy evaluation, eligibility rules, profile inheritance, skill parsing | Vitest |
| Contract | `AgentRuntime` adapter, worker IPC, provider adapters (recorded fixtures) | Vitest + recorded HTTP |
| Integration | Engine + gate + fake provider + real git worktrees; cancel and crash recovery | Vitest, temp repos |
| Security | Gate bypass attempts (worker tries direct provider call, reads keychain, env leaks); sandbox escape smoke tests per OS | Custom suite in CI on 3 OSes |
| E2E | CLI headless runs; desktop smoke via Playwright against the web build | Playwright |
| Evals | Profile and skill suites with fixed fixtures and scoring | `evals/` runner (+ promptfoo optional) |

CI matrix: `windows-latest`, `macos-latest` (arm64), `ubuntu-latest`. Every pull request runs unit, contract and integration tests. Nightly runs E2E, security and evals on free models only.

## 12. Configuration files [R]

- `~/.infaix/config.yaml`: user settings (non-secret).
- `<repo>/.infaix/project.yaml`: project policy, default profile, validation, resources (e.g. `placeId`), ignore rules.
- `~/.infaix/policy.yaml`: **security and spend policy**. The engine reads it but only the gate and the local-confirm flow write it. It is checksum-tracked, and changes produce `system.policy_changed` events.
- Secrets never live in any of these files. They are references (`cred://openrouter/main`) resolved by the gate. This follows DeepSeek Harness's "credential references, not values" principle [V].
