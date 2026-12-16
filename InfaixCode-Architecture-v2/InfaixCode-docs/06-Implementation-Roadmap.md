# InfaixCode — Implementation Roadmap

Date: 2026-12-07 · Developer: one primary developer + AI coding agents
Order follows the requested phases, with one change: **the spend gate moves into Phase 1**. Every model call depends on it, and building it later would mean retrofitting the security boundary.

Ticket IDs are stable references for AI agents (for example "implement P1-04"). Each ticket should become one or a few pull requests.

---

## Phase 0 — Research validation and proofs of concept

**Objective:** settle the highest-risk decisions with running code on Windows first, then macOS and Linux CI. Throwaway code lives in `spikes/`.

| Ticket | Proof of concept | Pass criteria | Decision it settles |
|---|---|---|---|
| P0-01 | Pi SDK in a worker child process: `createAgentSession` driven over JSONL stdio; inline extension blocks a tool via `tool_call`; abort mid-stream; kill the tree | Prompt, stream, block, abort and kill all work on Win/mac/Linux; no orphans after 50 cancel cycles | ADR-002 (Pi as runtime) — else switch to the `pi-ai` + own-loop contingency |
| P0-02 | Minimal gate: OpenAI-compatible passthrough to OpenRouter; route token; deny unknown price; meter usage from streamed responses | Worker never sees the key; usage recorded for streaming and non-streaming; denial surfaces cleanly in Pi | ADR-005 (custom gate) |
| P0-03 | sandbox-runtime wrapping the worker's shell commands; egress allowlist excludes provider hosts | On mac/Linux: `curl openrouter.ai` blocked, `npm install` from the registry allowed | ADR-008 |
| P0-04 | Tauri 2 shell launches the engine from bundled resources (Node runtime + JS); single-instance; quit leaves the engine running; reinstall replaces binaries (watch Tauri issue #15134) | Clean start/stop/upgrade on Windows (NSIS or MSI) | ADR-010 packaging |
| P0-05 | **Windows sandbox reality check:** srt alpha with git, Rojo, dotnet build, npm, Python; note Schannel failures | Either usable for Planet 0 and Shatter Wild toolchains, or guarded mode is adopted for Windows v1 | ADR-008 Windows mode |
| P0-06 | SQLite binding: FTS5 available in `node:sqlite` vs `better-sqlite3` on all 3 OSes; WAL with 3 concurrent writers | FTS5 queries work everywhere; no lock errors at target load | ADR-007 |
| P0-07 | Provider adapter probes: OpenRouter `/models` + `/key`; NVIDIA `/v1/models` + an inference call; DeepSeek `/user/balance`; Ollama tags; Gemini model list | Fields documented in Doc 4 §4.2 confirmed or corrected; all [A] rows resolved | Adapter scope for v1 |
| P0-08 | TUI spike: streaming chat + agent tree in `pi-tui` vs Ink, fed by a fake SSE stream at 50 events/s, on Windows Terminal, macOS Terminal and a Linux terminal | No flicker; <10% CPU at idle stream; correct Unicode width | ADR-011 |
| P0-09 | Engine + two clients: CLI and desktop attached to one session; reconnect with `Last-Event-ID` | Both show the same state; reconnect loses nothing | ADR-006 |
| P0-10 | Roblox Studio MCP from a worker: `list_roblox_studios`, `script_read`, `start_stop_play` against a Rojo project; exclusive lock | Works on Windows; second agent blocked by lock | Domain fit |
| P0-11 | Godot MCP candidates (self-hosted only) with a .NET project: inspect scene, run headless tests | One candidate chosen, or MCP deferred in favour of headless CLI | Domain fit |
| P0-12 | Eval variance: 10 fixed coding tasks × 3 runs on 2 free models | Variance measured; thresholds in Doc 5 §7.2 confirmed or adjusted | Learning gate |

**Exit:** each ADR marked "pending POC" is accepted or revised; Docs 1–5 are updated.
**Risks:** Pi API churn; Windows sandbox alpha; free-tier rate limits slowing spikes.
**Duration estimate [A]:** 3–4 weeks.

---

## Phase 1 — Core engine, gate and single-agent execution

**Objective:** a working engine that runs one agent safely through the gate, with persistence and live events.

| Ticket | Deliverable | Files/packages |
|---|---|---|
| P1-01 | Monorepo scaffold, lint (dependency rules), CI matrix (Win/mac/Linux) | root config, `scripts/`, `.github/workflows/ci.yml` |
| P1-02 | `contracts`: events, DTOs, errors; OpenAPI generation; `client` codegen | `packages/contracts`, `packages/client` |
| P1-03 | `platform`: paths, shell detection, process-tree kill, Job Object/pgid, keyring wrapper | `packages/platform` |
| P1-04 | `store`: SQLite, migrations runner, event log, projections | `packages/store` |
| P1-05 | Engine API: health, sessions, messages, abort, SSE with replay, discovery file, auth/Host/Origin checks | `apps/engine/src/api/*` |
| P1-06 | Gate v1: route tokens, eligibility (local, verified_free, paid_approved), reservations, metering, ledger, admin API | `apps/gate/src/{pipeline,eligibility,budget,ledger,admin}.ts` |
| P1-07 | Provider adapters: OpenRouter, Ollama, custom OpenAI-compatible (+ NVIDIA and DeepSeek if P0-07 is green) | `apps/gate/src/providers/*` |
| P1-08 | `runtime`: interfaces, worker IPC, `PiRuntimeAdapter`, worker supervisor | `packages/runtime`, `apps/worker` |
| P1-09 | `security`: permission evaluation, hardline blocklist, approvals (tool kind), sandbox wrapper or guarded mode | `packages/security` |
| P1-10 | Infaix tools: read/edit/write/bash/grep/glob routed via `ToolHost` | `apps/engine/src/tools/*` |

**External deps:** Pi SDK (pinned), Hono, Zod, `@napi-rs/keyring`, `@anthropic-ai/sandbox-runtime`, SQLite binding, `node-pty` (Phase 2).
**Tests:** unit for eligibility/permissions/state machines; contract tests for the runtime adapter and provider fixtures; integration engine+gate+fake provider; security tests S-01 to S-05 and S-10/S-11.
**Acceptance:**
- `curl` against the API can start a session, send a prompt, stream the reply, abort it, and see usage recorded.
- An unknown-price model is denied.
- A worker can't find any provider key.

**Definition of done:** CI green on 3 OSes; security tests pass (Windows in guarded or srt mode); docs updated.
**Risks:** adapter streaming-usage differences across providers; Windows process cleanup.
**Depends on:** Phase 0.

---

## Phase 2 — Working CLI and desktop app

**Objective:** you can do daily single-agent work from either client on the same live session.

| Ticket | Deliverable | Files |
|---|---|---|
| P2-01 | CLI: engine discovery/start, TUI chat, status line (tokens, cost, free quota), approvals prompt, `run --json` | `apps/cli` |
| P2-02 | CLI management: `providers`, `models`, `usage`, `credits`, `sessions`, `approvals` | `apps/cli/src/commands/*` |
| P2-03 | Desktop shell: Tauri launcher, tray, single-instance, updater wiring (unsigned dev builds first) | `apps/desktop/src-tauri` |
| P2-04 | Desktop UI: sessions, chat with inline tool calls and diffs, agent panel, approvals, usage view | `apps/desktop/src`, `packages/ui` |
| P2-05 | Integrated terminal: engine PTY (`node-pty`) + xterm.js over WebSocket | `apps/engine/src/terminals`, desktop terminal panel |
| P2-06 | Local-confirm flow (client session keys, challenges) for spend grants | engine + both clients |
| P2-07 | Models & Providers UI (accounts, models, credits) | desktop views |

**Tests:** E2E headless CLI run; Playwright smoke on the desktop web build; cross-client sync test (P0-09 promoted to CI).
**Acceptance:**
- Start a task in the desktop app, close it, continue in `infaix`, and see identical history.
- A paid-model request triggers an approval in whichever client is open.
- Approving in one client unblocks the agent.

**Definition of done:** you (the developer) use InfaixCode for a full week of real work on Windows.
**Risks:** TUI rendering on Windows; WebView2 quirks; SSE through Tauri's CSP [V related issue on CSP in #15134].
**Depends on:** Phase 1.

---

## Phase 3 — Profiles and skills

**Objective:** domain specialisation that measurably changes behaviour.

| Ticket | Deliverable | Files |
|---|---|---|
| P3-01 | Profile schema, inheritance resolver (restrictive-merge for permissions), compiler, snapshot per run | `packages/profiles` |
| P3-02 | Profiles: `general`, `coder`, `roblox-studio`, `godot`, `blender` (instructions, tools, validation, MCP) | `profiles/*` |
| P3-03 | Skills parser/validator (Agent Skills spec), registry, progressive loading tools (`skill_view`) | `packages/skills` |
| P3-04 | Quarantine pipeline + review UI + local confirm + git commit | `packages/skills/quarantine`, desktop Skills view |
| P3-05 | Profile auto-selection (project defaults + classifier) with user override | `packages/orchestrator/select-profile.ts` |
| P3-06 | MCP manager with per-profile allowlists, platform guards (Studio Win/mac only) | `apps/engine/src/mcp` |
| P3-07 | Starter skills: luau-architecture, rojo-workflow, studio-testing, roblox-asset-licensing, godot-csharp-architecture, godot-build-test | `skills/*` |
| P3-08 | Eval suites v0 for `coder` and `roblox-studio` | `evals/*` |

**Acceptance:**
- A Roblox task selects `roblox-studio`; a Godot task selects `godot`.
- Only the matching skills' summaries are in context (verified by a context dump).
- An imported skill with a script is quarantined.

**Definition of done:** the eval suite runs nightly on free models, with baseline scores recorded.
**Depends on:** Phase 2.

---

## Phase 4 — Multi-agent orchestration

**Objective:** safe parallel work with isolation, locks and sequential integration.

| Ticket | Deliverable | Files |
|---|---|---|
| P4-01 | Task graph schema, validator, planner tool (`plan_tasks`), plan review UI and CLI | `packages/orchestrator/graph`, clients |
| P4-02 | State machine + deterministic scheduler + `maxParallel` | `packages/orchestrator/scheduler` |
| P4-03 | Worktree manager (short roots on Windows, dependency-folder strategy, cleanup) | `packages/orchestrator/worktrees` |
| P4-04 | Exclusive resource locks (Studio, Godot editor, Blender, GPU) | `packages/orchestrator/locks` |
| P4-05 | Integrator queue: merge, validate, conflict-resolution task, user escalation | `packages/orchestrator/integrator` |
| P4-06 | Retry/escalation policies (sibling profile, stronger free model, user) | `packages/orchestrator/retry` |
| P4-07 | Restart recovery (INTERRUPTED handling, orphan reaping) | engine |
| P4-08 | Agent tree, task board and diff review in both clients | clients |

**Tests:**
- An integration suite with real git repos covering parallel edits, conflicts, lock contention and an engine kill mid-run.
- The **first full demonstration** (from the vision doc): "Inspect Planet 0, identify the highest-priority engineering improvements, and prepare an implementation plan", with parallel research/analysis agents visible live in both clients.

**Acceptance:**
- Independent tasks run in parallel; dependent tasks wait.
- Two Studio tasks never overlap.
- Every merge passes validation.
- An engine restart resumes without data loss.

**Depends on:** Phase 3.

---

## Phase 5 — InfaixBrain and Curator

| Ticket | Deliverable | Files |
|---|---|---|
| P5-01 | Vault I/O (atomic writes, locks), note schema, indexer (FTS5), rebuild command | `packages/brain/vault`, `indexer` |
| P5-02 | Retrieval + packing + frozen snapshot + retrieval log | `packages/brain/retrieval` |
| P5-03 | `memory_propose`, write-time scanning, Inbox | `packages/brain/capture` |
| P5-04 | Reflection job (session end and every N turns) on free models | `packages/brain/reflection` |
| P5-05 | Duplicate and contradiction checks, promotion rules, review UI | `packages/brain/promote`, Brain view |
| P5-06 | `session_search` tool (FTS5 + summarisation) | `packages/brain/session-search` |
| P5-07 | Curator: usage, staleness, ref-staleness, archive recommendations, snapshots, ledger, rollback | `packages/brain/curator` |

**Acceptance:** B-01 to B-07 and B-10 (Doc 5 §8). Retrieval eval recall@5 ≥ 0.8 without vectors, or a recorded decision to add them.
**Depends on:** Phase 3 (profiles and scopes). Can overlap with Phase 4.

---

## Phase 6 — Learning and evaluation

| Ticket | Deliverable |
|---|---|
| P6-01 | Signal collectors (git watcher for reverts/hand edits, validation results, feedback UI) |
| P6-02 | Stats tables + dashboards (profile × task type × route) |
| P6-03 | Eval runner with variance reporting and fixture repos for Planet 0 and Shatter Wild |
| P6-04 | Proposal generator (skills, instructions) with eval deltas; approval + git commit + rollback |
| P6-05 | Auto-apply engine for routing weights and retrieval params, with bounds and auto-rollback |
| P6-06 | Hard guard tests: learning can't touch policy, permissions, budgets or credentials |

**Acceptance:**
- One measured improvement is demonstrated on an eval suite and passes the significance rule.
- One auto-applied routing change is rolled back automatically in a fault-injection test.
- B-08 and B-09 pass.

**Depends on:** Phases 3–5.

---

## Phase 7 — Cross-platform packaging and polish

| Ticket | Deliverable |
|---|---|
| P7-01 | macOS: signed and notarised dmg; Keychain flows; Seatbelt sandbox default on |
| P7-02 | Linux: AppImage + deb + rpm; Secret Service and headless fallback; bubblewrap prerequisites check with guidance |
| P7-03 | Windows: signed installer; srt one-time elevated setup flow (or guarded mode); autostart option |
| P7-04 | Desktop updater (signed); CLI distribution (winget/scoop/brew/npm) sharing the engine payload |
| P7-05 | Promotions watcher (curated official URLs), alerts, expiry notifications |
| P7-06 | Performance pass: 5 parallel agents, UI frame budget, event batching, DB vacuum and retention |
| P7-07 | Docs: user guide, security model page (including per-OS guarantees table), troubleshooting |

**Acceptance:** fresh installs on Windows 11, macOS (Apple Silicon) and Ubuntu LTS complete onboarding: add a provider, sync models, run a task and run a two-agent plan.
**Risks:** code-signing costs and processes; Linux desktop fragmentation (WebKitGTK).

---

## Cross-cutting rules for AI coding agents working on this repo

1. Read `docs/` first. Never cross package dependency rules (Doc 3 §1.1).
2. Every ticket ships with tests at the layer listed. Security-relevant code (gate, security, policy) needs a second review pass by a separate agent session that hasn't seen the implementation.
3. Never put secrets in code, fixtures or logs. Recorded HTTP fixtures must be redacted (CI grep check).
4. Pin dependency versions. Upgrades to the Pi SDK or sandbox-runtime run the contract and security suites before merge.
5. Windows is the first-class development platform, but no Windows-only code outside `packages/platform`.
