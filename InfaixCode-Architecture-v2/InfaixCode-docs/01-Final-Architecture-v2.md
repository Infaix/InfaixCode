# InfaixCode — Final Architecture v2

Status: Proposed for build · Date: 2026-12-07 · Owner: Infaix

## How to read these documents

Every significant statement carries one of these tags:

| Tag | Meaning |
|---|---|
| **[V]** | Verified from the project's own docs, package files or official documentation (source cited in Doc 2) |
| **[R]** | Recommendation — a design decision made in these documents |
| **[A]** | Assumption — believed true but not verified; must be checked |
| **[POC]** | Must be proven by a Phase 0 proof of concept before relying on it |

Research method and its limits: projects were examined through their repositories' architecture docs, published package documentation (npm/unpkg), official docs sites and issue trackers, fetched over the web. The research environment could not clone repositories or run code, so no claim here rests on executing any of these projects. Where a source file was not reachable, Doc 2 says so.

---

## 1. Product definition

InfaixCode is a standalone, local-first, cross-platform AI coding harness with two first-class clients:

- **InfaixCode Desktop** — Tauri 2 app (React UI).
- **InfaixCode CLI (`infaix`)** — interactive TUI plus headless/scripting commands.

Both are thin clients of one local process, the **Infaix Engine**, which owns all state: sessions, agents, tasks, permissions, memory, profiles, skills, providers, usage and learning. A task started in one client is visible and controllable in the other, live.

InfaixCode owns its product experience, orchestration, permissions, memory, profiles and learning. It reuses open-source *libraries* where they are better than anything it would write, behind interfaces InfaixCode controls. It does not embed or reskin another harness's product.

## 2. The decision in one paragraph

After examining DeepSeek Harness, Qwen Code, Hermes Agent and Pi, the recommended architecture is: **InfaixCode's own TypeScript engine and orchestration layer, with Pi's agent libraries as the initial single-agent runtime behind an Infaix-owned `AgentRuntime` interface, each worker agent running in its own child process; a separate spend-gate process that alone holds provider credentials; OS-level sandboxing of agent tools via Anthropic's open-source sandbox-runtime; and memory, curator and skill systems modelled on Hermes but implemented natively.** DeepSeek Harness is the primary *architectural* reference (append-only event log, scoped reversible registrations, hook waterfalls, versioned persistence) but is not a dependency. Qwen Code contributes its subagent file format and fork-context ideas, and Qwen models are a provider. Reasoning is in §12 and Doc 7 (ADR-001 to ADR-004).

## 3. System context

```text
 ┌──────────────────────┐      ┌───────────────────────┐
 │ InfaixCode Desktop    │      │ infaix CLI (TUI +      │
 │ Tauri 2 + React       │      │ headless commands)     │
 └──────────┬───────────┘      └──────────┬────────────┘
            │  HTTP/JSON + SSE (loopback, bearer token)  │
            └───────────────────┬────────────────────────┘
                                ▼
 ┌───────────────────────────────────────────────────────────────┐
 │ INFAIX ENGINE  (Node.js process, one per user)                 │
 │                                                               │
 │  API layer ── Event bus ── Session/Event store (SQLite)        │
 │      │                                                         │
 │  Orchestrator: planner → task graph → scheduler → locks        │
 │      │          → worktrees → integrator → validator           │
 │      │                                                         │
 │  Profiles · Skills registry · Brain (memory) · Curator         │
 │  Permissions engine · Approvals · Learning/Feedback            │
 │  Model registry · Provider sync · Model selector               │
 └──────┬──────────────────────────┬─────────────────────────────┘
        │ spawn/IPC (JSONL)         │ local HTTP (gate token)
        ▼                          ▼
 ┌──────────────────┐        ┌──────────────────────────────────┐
 │ WORKER processes  │──LLM──▶│ SPEND GATE process (infaix-gate)  │
 │ one per agent     │ calls  │ holds keys (OS credential store), │
 │ AgentRuntime      │        │ eligibility + budgets + approvals,│
 │ (Pi SDK adapter)  │        │ usage metering, provider adapters │
 │ tools run inside  │        └───────────────┬──────────────────┘
 │ SANDBOX (srt)     │                        ▼
 └──────┬───────────┘     OpenRouter · NVIDIA NIM · OpenAI · Anthropic ·
        │                 Gemini · DeepSeek · Qwen/DashScope · OmniRoute ·
        ▼                 Ollama · custom OpenAI-compatible
  Project worktrees, git, MCP servers (Roblox Studio, Godot, Blender…)
```

Process boundaries are deliberate:

| Process | Why separate |
|---|---|
| Engine | Single source of truth; survives client restarts |
| Worker (per agent) | Crash containment, hard cancellation (kill process tree), memory isolation, per-worker sandbox and env |
| Spend gate | Credential custody and spend enforcement outside anything an agent can influence |
| Clients | Pure presentation; can come and go |

## 4. Core components

### 4.1 Engine API and event bus [R]
- HTTP/JSON for commands and queries, Server-Sent Events for live state, with `Last-Event-ID` replay so a reconnecting client misses nothing.
- Contracts defined once in `packages/contracts` (Zod schemas), with an OpenAPI document generated from them and a typed client generated for both apps.
- Binds to `127.0.0.1` only. Requires a bearer token. Rejects requests whose `Host` is not loopback and whose `Origin` is not an allowed client origin, which blocks DNS-rebinding and drive-by browser requests.
- The engine writes `~/.infaix/run/engine.json` (port, token, pid) with user-only permissions. Clients read it to connect, or start the engine if it is absent or stale.

### 4.2 Session and event store [R, modelled on DeepSeek Harness [V]]
- Every meaningful state change is an append-only event (`session.*`, `task.*`, `agent.*`, `tool.*`, `approval.*`, `usage.*`, `memory.*`). Anything shown to a model or to the user must be reconstructable from the log.
- High-frequency token deltas are live-only (broadcast, not persisted). Completed messages, tool calls, results, usage and decisions are persisted.
- Projections (session list, task board, usage dashboards) are derived from events and can be rebuilt.
- Schema versions migrate forward on open. Newer-than-known formats are refused, never guessed. This is DeepSeek Harness's persistence rule, adopted as-is.

### 4.3 Agent runtime [R]
- Infaix defines `AgentRuntime`, `AgentSession` and `ToolHost` interfaces (Doc 3 §5).
- **v1 implementation: `PiRuntimeAdapter`**, which uses Pi's SDK (`createAgentSession`, `session.prompt/steer/followUp/abort`, `session.subscribe`) inside a worker child process. [V for the API names; POC for the worker-process packaging]
- Infaix injects its behaviour through Pi's extension hooks: `tool_call` for permission gating (can block with a reason) [V], `before_agent_start` and `context` for profile, skills and memory injection [V], and `before_provider_request` for request tagging [V]. Pi's model calls are pointed at the spend gate's local endpoint, never at a provider directly.
- **Contingency [R]:** if Pi's SDK churns too fast or blocks a requirement, replace the adapter with an Infaix loop built on `pi-ai` (provider layer) alone, or on the Vercel AI SDK. The interface makes this a contained change.

### 4.4 Orchestrator [R]
Plans, schedules, isolates and integrates multi-agent work.
- **Planner:** a primary agent turns a goal into a task graph (JSON, schema-validated) via a `plan_tasks` tool. The user approves or edits the plan. Small tasks skip planning and run as a single agent.
- **Scheduler:** deterministic code, no model in the loop. A task becomes READY when its dependencies are done, its exclusive resources are free and its budget is available.
- **Isolation:** each writing task gets its own git worktree and branch. Read-only tasks can share the base checkout.
- **Exclusive resource locks:** `roblox-studio:<placeId>`, `godot-editor:<project>`, `blender:<file>`, `gpu:0`, and so on. A task declares the resources it needs, and the scheduler serialises tasks that conflict.
- **Integrator:** one queue merges finished branches into the integration branch in dependency order, runs validation, and escalates conflicts. Agents never merge their own work.
- **Recovery:** task state is in SQLite. After an engine restart, RUNNING tasks are marked INTERRUPTED and resumed or re-queued according to their retry policy.

### 4.5 Profiles and skills [R]
- **Profiles** are YAML files in git (`profiles/<name>/profile.yaml`) with inheritance via `extends`. They define instructions, model policy, skills, tools, permissions, MCP connections, execution environment, validation commands and resource requirements. v1 profiles: `general`, `coder`, `roblox-studio`, `godot`, `blender`.
- **Skills** follow the Agent Skills `SKILL.md` specification [V]. Infaix-specific fields live in the spec's `metadata` map, so skills stay portable. Loading is progressive: names and descriptions at start, the body on activation, resources on demand [V spec guidance].
- External skills enter **quarantine** and are scanned, licence-checked and approved before use. Agent-authored skills are **proposals** until approved and committed.

### 4.6 InfaixBrain and Curator [R, modelled on Hermes [V]]
- A Markdown vault (Obsidian-compatible, separate from the personal vault) is canonical. SQLite FTS5 is the index.
- Global and project scopes. Typed notes carry provenance (`source`, `verified_at`, `refs` to file@commit).
- Bounded retrieval per task (top-k within a token budget), logged per run.
- **Reflection** after sessions (and every N turns in long sessions) proposes memories. Duplicate and contradiction checks run before anything is promoted.
- **Curator** tracks usage and staleness of memories and agent-created skills, recommends archival, never deletes, snapshots before changes and keeps an audit ledger. These behaviours mirror Hermes's curator [V].

### 4.7 Spend gate, providers and model sync [R]
- A separate process holds all provider credentials (OS credential store) and is the **only** path to model providers.
- The unified model registry is fed by provider adapters (live catalogues and account APIs) plus a metadata baseline (models.dev [V]).
- Every request is classified at the gate: verified-free, promotional-verified, paid-approved, or denied. Unknown pricing is denied. There is no fallback to a paid route without a live approval.
- Account sync covers credits, balances, free quotas and rate limits wherever an authenticated API exposes them. Each value is labelled `api-verified`, `estimated`, `public-docs` or `unavailable`.
- Full design in Doc 4.

### 4.8 Permissions and sandbox [R]
- Tiered permissions: read, write, execute, install, network, git, publish, credentials, and live-app control (Roblox Studio, Godot, Blender).
- Policy layers are global, project, profile, task and tool. The narrowest one wins, and denies always beat allows.
- Agent shell and tool processes run inside **sandbox-runtime** (Apache-2.0): Seatbelt on macOS, bubblewrap on Linux, a dedicated sandbox user with a restricted token and a WFP egress fence on Windows (alpha) [V]. Network egress goes through a domain allowlist that excludes provider API hosts.
- Exact per-OS guarantees are in Doc 4 §6.

### 4.9 Learning and feedback [R]
- Captures outcomes (accept, reject, revert, hand-edit, retries, test results, cost, time) and explicit feedback.
- Computes per profile × task type × model statistics.
- **Auto-applies** only routing weights and retrieval and ranking tuning within approved bounds, gated by evaluation and automatic rollback.
- Changes to skills, instructions and profiles are **proposals** that need approval. Permissions, spend, credentials and security policy can never be changed automatically.

## 5. Key data flows

### 5.1 Single task
1. A client sends `POST /sessions/{id}/messages`.
2. The engine resolves the project and profile and selects a model (registry plus selector). The gate pre-checks eligibility.
3. The engine builds the context package: profile instructions, the skill index, bounded memory and project files.
4. The engine spawns or reuses a worker. The worker's runtime calls the model via the gate. The gate authorises, forwards, meters and writes a usage record.
5. A tool call goes through the permission engine (allow, ask, or deny), then executes inside the sandbox in the task's worktree.
6. Events stream to every connected client. Usage events update the status bars live.
7. When the session ends, reflection queues memory proposals and the feedback collector records the outcome.

### 5.2 Multi-agent task
1. The planner produces a graph, and the user approves it.
2. The scheduler creates worktrees and acquires locks. Workers start in parallel, each with its own profile, model and budget.
3. Finished tasks enter REVIEW. Validation commands run, and an optional review agent checks the diff.
4. The integrator merges in order and runs integration validation. Conflicts go to a resolver agent (in its own worktree) or to the user.
5. Cleanup removes worktrees after a successful merge, or after a retention period if the task failed.

### 5.3 Paid model needed
1. The selector finds no verified-free model that meets the task's requirements, or a free quota is exhausted.
2. The engine emits `approval.requested` with the candidates, estimated cost, scope options and an expiry. The task waits in BLOCKED (approval).
3. The user approves in either client. The gate records a scoped grant (session, task, time window, or cost cap).
4. Requests proceed until the grant expires or is used up. When it does, the task blocks again. Nothing silently continues on a paid route.

## 6. Technology stack

| Area | Choice | Status |
|---|---|---|
| Engine runtime | Node.js LTS (24.x as of late 2026) | [R] [A] pin exact LTS in Phase 0 |
| Language | TypeScript (strict), ESM | [R] |
| Agent runtime v1 | Pi SDK (`@earendil-works/pi-coding-agent`, pinned) behind `AgentRuntime` | [R] [POC] |
| Provider wire layer | Gate-owned adapters; OpenAI-compatible and Anthropic and Gemini formats | [R] |
| Database | SQLite (WAL, FTS5) via `node:sqlite` or `better-sqlite3` | [R] [POC] FTS5 availability |
| API | Hono + Zod + OpenAPI-generated client; SSE | [R] |
| Desktop | Tauri 2, React, TypeScript, Tailwind, shadcn/ui, xterm.js | [R] |
| CLI TUI | `pi-tui` (MIT, differential rendering) — Ink as fallback | [R] [POC] |
| Credentials | OS store via `@napi-rs/keyring` (Windows Credential Manager, macOS Keychain, Linux Secret Service) | [R] [POC] headless Linux |
| Sandbox | `@anthropic-ai/sandbox-runtime` (Apache-2.0) | [R] [POC] Windows alpha |
| PTY | `node-pty` in the engine (ConPTY on Windows) | [R] [POC] |
| File watching | `@parcel/watcher` | [R] [A] |
| Git | git CLI (worktrees), wrapped | [R] |
| Model metadata baseline | models.dev `api.json` | [R] [V] schema; licence to confirm |
| Evals | Infaix eval runner; promptfoo optional | [R] |
| Packaging | Tauri bundler (MSI or NSIS, dmg, deb/rpm/AppImage); engine shipped as Node runtime + bundle | [R] [POC] |

## 7. Cross-platform design rules [R]

1. No path, shell or process assumptions in core code. Use a `platform` package that abstracts shell selection (PowerShell, bash or zsh), path normalisation, process-tree kill, credential store, sandbox backend and autostart.
2. Paths are stored POSIX-style in the database and converted at the edge. Case-insensitivity on Windows and macOS is handled in path comparisons.
3. Long paths on Windows: worktrees are created under a short root (for example `C:\ix\wt\…`), and `core.longpaths` is set [A].
4. The engine never relies on signals for shutdown. It uses an explicit shutdown RPC, then tree-kill. On Windows, workers are placed in a Job Object so they die with the engine [A, POC].
5. CI runs the full suite on Windows, macOS (arm64) and Linux (x64) from day one.

Domain tool availability by OS:

| Tool | Windows | macOS | Linux | Note |
|---|---|---|---|---|
| Roblox Studio + Studio MCP | ✓ | ✓ | ✗ | Studio docs show Windows and macOS configs only [V]. Rojo/Luau tooling works everywhere |
| Godot 4 (.NET) | ✓ | ✓ | ✓ | MCP choice is a Phase 0 item |
| Blender | ✓ | ✓ | ✓ | MCP choice is a Phase 0 item |
| sandbox-runtime | alpha | ✓ | ✓ | Windows: Schannel-based TLS clients fail inside the sandbox [V] |

## 8. Desktop experience [R]

Primary layout: **chat-and-task view**.
- **Left rail:** projects and sessions.
- **Centre:** conversation, with inline diffs, tool calls and approvals.
- **Right panel:** live agent tree. Each agent shows profile colour, model, state, current tool, tokens and cost. Click an agent to open its transcript.
- **Bottom panel:** integrated terminal (xterm.js connected to an engine-owned PTY) and logs.

Views: Workspace, Command Centre (plan review and approval), Agent Monitor, Task Board (graph), Diff Review, Models & Providers, Usage, Profiles, Skills, Brain, Learning, Approvals, Settings.

Visual identity: dark, near-black base, violet accents, dense but readable. Responsiveness: token streams are batched into frames of at most 30–60 Hz, large lists are virtualised, and the UI never blocks on the engine.

## 9. CLI experience [R]

- `infaix` opens the TUI attached to the engine. It starts the engine if needed.
- `infaix run "<task>" [--profile] [--model] [--json]` runs headless and streams JSON events for scripting.
- Management commands cover providers, models, usage, credits, profiles, skills, brain, tasks and approvals (full list in Doc 3 §9).
- The TUI shows the same agent tree, status line (tokens, cost, budget, free-quota remaining) and approval prompts as the desktop.

## 10. What v1 (first usable release) contains [R]

1. Engine, gate and workers on Windows (macOS and Linux CI green, packaging later).
2. CLI TUI and desktop app, both attached to the same live sessions.
3. A single agent with profiles `general`, `coder`, `roblox-studio`.
4. Spend gate with OpenRouter, NVIDIA NIM, DeepSeek, Ollama and generic OpenAI-compatible adapters; model sync; usage ledger; approvals.
5. Permission engine and sandbox (Windows alpha backend, or a documented unsandboxed mode with stricter approvals if Phase 0 shows the alpha is unusable for the toolchains).
6. Two-agent parallel execution with worktrees, an exclusive Studio lock and a sequential integrator.
7. A Brain with FTS5 retrieval and manual plus reflection-proposed notes.

Deferred: curator automation beyond stale flags, auto-applied learning, Video Studio, Hardware and Web profiles, plugin marketplace, remote access, Agent Teams-style peer messaging.

## 11. Non-goals for v1

- No cloud backend, accounts or sync service.
- No peer-to-peer agent chat. Communication is orchestrator-mediated only.
- No vector database until FTS5 retrieval demonstrably fails the evaluation queries.
- No reinforcement-learning or model training.
- No third-party plugin execution outside the permission and sandbox model.

## 12. Why this architecture (summary of ADRs)

| Question | Answer | Main reason |
|---|---|---|
| Own runtime vs adopt one | Own orchestration and interfaces; Pi libraries for the single-agent loop | Pi is minimal, MIT, TypeScript and SDK-first, and deliberately leaves out subagents and permissions — exactly what InfaixCode must own [V] |
| Why not DeepSeek Harness as the foundation | Reference only | Developer preview with announced breaking changes [V]; adopting it makes InfaixCode a distribution of DSH's kernel, its plugin model and its product decisions |
| Why not Qwen Code | Reference and provider | A Gemini CLI fork [V] whose differentiation is model support; heavy to embed; its free tier ended 2026-04-15 [V] |
| Why not Hermes | Ideas only | Python runtime with a messaging-gateway focus; its memory and curator designs transfer well as ideas [V] |
| Why a separate gate process | Security boundary | A router config is not a boundary; key custody must sit outside agent processes |
| Why worker processes | Reliability | Hard cancel, crash containment, per-worker sandbox and env |
| Why sandbox-runtime | Cross-platform OS isolation | One TypeScript library spanning Seatbelt, bubblewrap and a Windows sandbox user plus WFP [V] |

See Doc 7 for the full decision records, and Doc 6 for the Phase 0 tests that can overturn any of the above.
