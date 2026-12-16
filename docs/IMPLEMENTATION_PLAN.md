# InfaixCode — Implementation Plan

Date: 2026-12-07 · Status: **draft for Cedric's approval — no implementation starts until approved**

Basis: Doc 6 roadmap (phase order and ticket IDs kept, so "implement P1-04" still means the same thing), Doc 3 package rules, Doc 4/5 acceptance tests, and the audit's open decisions. Where this plan depends on an open decision it names it (`→ OD-xx`); the recommended option is assumed until Cedric decides otherwise.

---

## 1. Milestones

| Milestone | Doc 6 phase | Outcome | Gate to start |
|---|---|---|---|
| **M0** Repository baseline + Phase 0 | Phase 0 | Git baseline, spikes run, ADRs settled | Cedric approves this plan and the baseline commit |
| **M1** Core engine, gate, single agent | Phase 1 | `curl` can run one sandboxed/guarded agent through the gate with persistence and live events | Phase 0 exit criteria met |
| **M2** CLI + desktop on one live session | Phase 2 | Daily single-agent work from either client | M1 done |
| **M3** Profiles + skills | Phase 3 | Domain specialisation, quarantine | M2 done |
| **M4** Multi-agent orchestration | Phase 4 | Parallel worktrees, locks, integrator | M3 done |
| **M5** InfaixBrain + Curator | Phase 5 | Memory pipeline | M3 done (can overlap M4) |
| **v1 release cut** | — | Doc 1 §10 scope: M1–M4 + Brain core (P5-01…P5-03, P5-05) on Windows | M4 + Brain core |
| **M6** Learning + evaluation | Phase 6 | Measured, bounded improvement | M3–M5 |
| **M7** Packaging + polish | Phase 7 | Signed installers on 3 OSes | M6 (packaging work can start after M2) |

Detail level: M0–M2 are specified task by task below. M3–M7 are specified at work-package level and will be expanded to full task cards at their phase entry, after Phase 0 evidence and M1/M2 learnings — planning them in full now would bake in assumptions Phase 0 may overturn.

---

## 2. Task card format

Each task has: **ID · Objective · Files/packages · Depends on · Requirements · Tests · Acceptance · Done when · Risks · Parallel?**

"Done when" (definition of done) for every task also includes the global DoD: CI green on Windows/macOS/Linux for the affected packages; dependency-cruiser passes; no secrets in code, fixtures or logs; docs updated if an interface changed; security-relevant tasks (gate, security, policy, credentials) reviewed by a separate agent session that did not write the code (Doc 6 rule 2).

---

## 3. Single-writer rules

Parallel agents must never edit the same files or shared foundations at the same time.

**Single-writer zones (one agent at a time, serialised, reviewed):**
1. Root configuration: `package.json`, `pnpm-workspace.yaml`, `turbo.json`, `tsconfig.base.json`, `.dependency-cruiser.cjs`, `.github/workflows/*`, lockfile.
2. `packages/contracts` — events, DTOs, error codes, IPC message types. Every other package depends on it.
3. `packages/store/migrations/*` — migrations are numbered and forward-only; two writers would collide on numbers.
4. `apps/gate/src/{eligibility,budget,ledger,pipeline}.ts` and `gate.db` migrations — the spend boundary.
5. `packages/security` policy evaluation and hardline list.
6. `packages/orchestrator/stateMachine.ts` (Phase 4).
7. Architecture docs (Docs 1–7, ADRs) and `docs/OPEN_DECISIONS.md`.

**Change protocol for single-writer zones:** an agent that needs a contract change files it as a separate small task to the zone owner; it does not edit the zone in its own branch.

**Safe to parallelise:** individual provider adapters (one file each), separate apps once `contracts` and `client` exist (CLI vs desktop UI), profile and skill content, eval suites, Phase 0 spikes, per-view desktop UI components, documentation of non-shared areas.

---

## 4. M0 — Repository baseline and Phase 0

| ID | Objective | Files | Depends | Acceptance | Parallel? |
|---|---|---|---|---|---|
| M0-01 | Git baseline (→ OD-12) | `.gitattributes`, `.gitignore`, `.git/` | Cedric approval | `git log` shows one commit with the 8 architecture docs + 5 audit docs, unchanged | No (first) |
| M0-02 | Move architecture docs to `docs/architecture/` (→ OD-02) | 8 files via `git mv` | M0-01 | Rename-only commit; content hashes unchanged | No |
| M0-03 | Agent rules file | `AGENTS.md` (+ `CLAUDE.md` pointer) | M0-02 | States doc precedence, single-writer zones, ticket-ID convention, "Read docs/ first" | No |
| M0-04 | Install toolchain | — (machine) | — | pnpm, Rust, build tools, Ollama present (DEPENDENCY_REGISTER §1) | Yes |
| M0-05 | Run Phase 0 spikes | `spikes/P0-*`, `docs/spikes/P0-*.md` | M0-01, M0-04 | Per PHASE_0_VALIDATION §2 | Yes, in waves |
| M0-06 | Fold results into Docs 1–7 + decisions | architecture docs, OPEN_DECISIONS | M0-05 | Phase 0 exit criteria (PHASE_0_VALIDATION §3) | **No — single writer** |

---

## 5. M1 — Core engine, gate and single-agent execution

Sequential spine: **P1-01 → P1-02 → (P1-03 ∥ P1-04) → (P1-05 ∥ P1-06 → P1-07) → P1-08 → P1-09 → P1-10**. Parallel windows are marked.

### P1-01 — Monorepo scaffold and CI
- **Objective:** buildable empty workspace with enforced package boundaries and a 3-OS CI matrix.
- **Files:** root `package.json` (`packageManager`, `engines`), `pnpm-workspace.yaml`, `turbo.json`, `tsconfig.base.json`, `.nvmrc`, `.editorconfig`, `.dependency-cruiser.cjs`, lint config, `.github/workflows/ci.yml`, empty `apps/*` and `packages/*` with `package.json` + `src/index.ts`.
- **Depends:** M0 complete.
- **Requirements:** TypeScript strict ESM; Node 24 (→ D7-NODE); exact pins for runtime-critical deps (→ OD-13); dependency-cruiser encodes Doc 3 §1.1 including "gate must not import runtime/orchestrator/brain/skills/profiles" and "clients import only client/contracts/ui"; CI runs build, lint, depcruise, test on `windows-latest`, `macos-latest`, `ubuntu-latest`; secret-grep step.
- **Tests:** a deliberately illegal import in a fixture package fails depcruise (test of the rule itself).
- **Acceptance:** `pnpm install && pnpm build && pnpm test` green locally on Windows and in CI on 3 OSes.
- **Risks:** pnpm + native prebuild resolution on Windows.
- **Parallel?** No — single-writer zone 1.

### P1-02 — Contracts and generated client
- **Objective:** one definition of events, DTOs, errors and worker IPC; OpenAPI and typed client generated from it.
- **Files:** `packages/contracts/src/{events,api,errors,ipc,ids}.ts`, `packages/client/src/*`, `scripts/codegen.ts`.
- **Depends:** P1-01.
- **Requirements:** Doc 3 §3.2 event envelope and families; Doc 3 §5.2 IPC messages; ULID ids; `durable` flag; Zod 4 + an OpenAPI generator compatible with it (D-14); SSE helper in client with `Last-Event-ID` resume; IPC includes idempotency key and route metadata fields (→ OD-10); `mcpServers` replaced by proxied tool specs (→ OD-08).
- **Tests:** schema round-trip tests; generated client compiles; snapshot of OpenAPI document.
- **Acceptance:** `contracts` has zero internal imports; client generation is reproducible in CI.
- **Risks:** Zod 4 / OpenAPI tooling maturity.
- **Parallel?** No — single-writer zone 2.

### P1-03 — Platform package
- **Objective:** all OS-specific behaviour behind one package.
- **Files:** `packages/platform/src/{paths,shell,process,keyring,fs}.ts` (+ `win/`, `posix/`).
- **Depends:** P1-02.
- **Requirements:** data roots per OS with `INFAIX_HOME` override (→ OD-03); POSIX-normalised stored paths with case-insensitive comparison on Win/mac; shell detection; process-tree kill using the Phase 0-chosen mechanism (→ OD-11); spawn helper that puts workers in a process group / Job Object; keyring wrapper used **only by the gate** (enforced by depcruise rule on importers); atomic write + user-only permissions for discovery files.
- **Tests:** unit per OS in CI; process test: spawn worker with grandchildren, kill, assert none survive; path normalisation table tests.
- **Acceptance:** no `process.platform` checks anywhere outside `packages/platform` (lint rule).
- **Risks:** Windows Job Objects (R-04).
- **Parallel?** Yes, with P1-04 (different package, both only import contracts).

### P1-04 — Store
- **Objective:** SQLite access, forward-only migrations, event log, projections.
- **Files:** `packages/store/src/{db,migrate,events,projections}.ts`, `packages/store/migrations/0001_init.sql`.
- **Depends:** P1-02.
- **Requirements:** binding per ADR-007 outcome (expected `node:sqlite`); WAL, `foreign_keys=ON`, `busy_timeout=5000`; schema from Doc 3 §4 (initial tables needed for M1: projects, sessions, events, agents, approvals, usage_mirror, process_registry, settings — others in later migrations); refuse newer-than-known schema versions (ADR-003 rule); live-only events never persisted.
- **Tests:** migration up from empty; refusal of unknown future version; event append + replay ordering; projection rebuild equals incremental projection; FTS5 smoke.
- **Acceptance:** deleting projections and rebuilding from events yields identical rows.
- **Risks:** low.
- **Parallel?** Yes, with P1-03. Migrations folder is single-writer zone 3.

### P1-05 — Engine API
- **Objective:** loopback HTTP API with SSE, discovery and auth.
- **Files:** `apps/engine/src/{main,api/*,auth,discovery,sse}.ts`.
- **Depends:** P1-03, P1-04.
- **Requirements:** Doc 3 §3.1 subset for M1: health, projects, sessions, messages (`deliverAs`), abort, transcript, events (SSE with replay), approvals list/decide (tool kind only); bind 127.0.0.1; bearer token; Host and Origin validation; discovery file + exclusive lock; idle shutdown rule; supervises the gate as a child.
- **Tests:** integration: start engine, connect two SSE clients, reconnect with `Last-Event-ID`, no loss; S-10 (no token → 401); S-11 (foreign Origin/Host rejected); stale discovery file recovery.
- **Acceptance:** `curl` flow works end to end with a fake runtime.
- **Risks:** SSE through proxies/webviews (R-11).
- **Parallel?** Yes, with P1-06 (different app).

### P1-06 — Gate v1
- **Objective:** the only path to providers; credential custody; eligibility; budgets; ledger.
- **Files:** `apps/gate/src/{main,pipeline,eligibility,budget,ledger,tokens,admin,credentials}.ts`, gate migrations.
- **Depends:** P1-03, P1-04 (store primitives), P1-02.
- **Requirements:** Doc 4 §3 pipeline; inbound OpenAI Chat Completions only (→ OD-07); per-agent route tokens; separate admin token; eligibility `local` + `verified_free` live, `paid_approved` implemented but grants only creatable via test fixtures until P2-06 (→ OD-06); fail closed; reservations; idempotency keys; retries on same route only, single retry layer (→ OD-10); usage from provider fields else estimated; own `gate.db`; keys only from keyring; no client auth headers forwarded.
- **Tests:** unit table tests for every eligibility rule; S-03, S-04, S-05, S-07; P-03, P-04; reservation race test (two concurrent requests vs one budget); ledger equals sum of fixtures.
- **Acceptance:** unknown-price model denied with `SPEND_DENIED/unknown_price`; no plaintext key in db/logs (grep test).
- **Risks:** streaming usage differences per provider (R-03).
- **Parallel?** Yes with P1-05. Policy files are single-writer zone 4. Security review required.

### P1-07 — Provider adapters
- **Objective:** OpenRouter, Ollama, custom OpenAI-compatible; NVIDIA and DeepSeek if P0-07 green.
- **Files:** `apps/gate/src/providers/{openrouter,ollama,openai-compatible,nvidia,deepseek}.ts`, `apps/gate/test/fixtures/*` (redacted from P0-07).
- **Depends:** P1-06 (adapter interface).
- **Requirements:** Doc 4 §4.1 interface; sync of model list, prices, account state where available; source labels (`api_verified` etc.); TTLs; diffing (new → unclassified).
- **Tests:** contract tests on recorded fixtures; P-01, P-02.
- **Acceptance:** OpenRouter sync populates routes/prices/eligibility and a `sync_runs` row.
- **Parallel?** **Yes — one agent per adapter file**, after the interface is merged.

### P1-08 — Runtime and worker
- **Objective:** `AgentRuntime` interfaces, worker IPC, `PiRuntimeAdapter`, supervisor.
- **Files:** `packages/runtime/src/{interfaces,ipc,pi-adapter,fake-runtime}.ts`, `apps/worker/src/main.ts`, `apps/engine/src/supervisor.ts`, `packages/runtime/test/contract.spec.ts`.
- **Depends:** P1-05, P1-06.
- **Requirements:** Doc 3 §5; Pi pinned to the Phase 0 version; all Pi built-in tools excluded, Infaix tools registered as custom tools calling `ToolHost` (→ OD-09); model calls via `registerProvider("infaix-gate")`; idempotency header injection and Pi retries disabled (→ OD-10); worker env scrubbed (no keys, no engine token); cancel = abort RPC, 5 s, tree kill; orphan reaper at engine start.
- **Tests:** contract suite runs against fake runtime and Pi; 50-cycle cancel test in CI on 3 OSes; crash containment (worker throws → `agent.crashed`, engine fine); S-02 env/filesystem key search from a worker finds nothing.
- **Acceptance:** prompt → streamed reply → abort → usage recorded, over the real API.
- **Risks:** R-01 Pi churn.
- **Parallel?** No (touches engine supervisor + runtime interface).

### P1-09 — Security package
- **Objective:** permission evaluation, hardline blocklist, tool approvals, sandbox wrapper or guarded mode.
- **Files:** `packages/security/src/{policy,evaluate,hardline,sandbox,guarded,redact}.ts`.
- **Depends:** P1-08 (ToolHost call site), ADR-008 outcome.
- **Requirements:** Doc 4 §6.1 evaluation order (deny wins, then most specific ask, then allow); preset compilation for profile values (→ OD-05); hardline patterns; smart approval off; sandbox via srt behind an interface (pre-1.0, R-09); Windows mode per P0-05; redaction for logs.
- **Tests:** table tests for evaluation; S-01 per OS; S-09 (`policy.yaml` edit denied); path-traversal and symlink escape for file tools; hardline patterns.
- **Acceptance:** Doc 6 P1 acceptance "a worker can't find any provider key" passes on all OSes (Windows per chosen mode, labelled).
- **Parallel?** No — single-writer zone 5. Security review required.

### P1-10 — Infaix tools
- **Objective:** read/edit/write/bash/grep/glob through `ToolHost`.
- **Files:** `apps/engine/src/tools/{read,edit,write,bash,grep,glob,host}.ts`.
- **Depends:** P1-09.
- **Requirements:** every call authorised then executed; file tools enforce worktree root + `pathScope` with realpath; bash through sandbox; streaming output as live `tool.output` events; results persisted as durable events.
- **Tests:** unit per tool; integration via Pi in a worker editing a temp repo.
- **Acceptance:** M1 acceptance (below).
- **Parallel?** Partly — after `host.ts` lands, individual tool files can be split between agents.

**M1 acceptance (Doc 6, adjusted by OD-06):** `curl` can start a session, send a prompt, stream, abort, see usage recorded; unknown-price model denied; a worker can't find any provider key; CI green on 3 OSes; S-01…S-05, S-07, S-09…S-11 pass.

---

## 6. M2 — CLI and desktop on one live session

| ID | Objective | Files | Depends | Key tests / acceptance | Parallel? |
|---|---|---|---|---|---|
| P2-01 | CLI core: discovery/start, TUI chat, status line, approvals prompt, `run --json` | `apps/cli/src/*` | M1 | headless E2E; exit codes; TTY-only approvals | Yes (vs P2-03/04) |
| P2-02 | CLI management commands | `apps/cli/src/commands/*` | P2-01 | each command against a seeded engine | Yes (per command group) |
| P2-03 | Desktop shell: Tauri launcher, tray, single-instance, updater wiring | `apps/desktop/src-tauri/*` | M1, ADR-010 | start/attach engine; quit leaves engine running | Yes |
| P2-04 | Desktop UI: sessions, chat with tool calls/diffs, agent panel, approvals, usage | `apps/desktop/src/*`, `packages/ui` | P2-03 | Playwright smoke on web build | Yes (per view, after layout shell) |
| P2-05 | Integrated terminal (node-pty + xterm.js over WS) | `apps/engine/src/terminals`, desktop panel | M1 | PTY round trip on 3 OSes | Yes |
| P2-06 | Local-confirm flow + spend grants | engine, gate admin, both clients | P2-01, P2-04 | S-08, S-10; grant only via user gesture; headless cannot approve without policy entry | **No — security, single writer**; review required |
| P2-07 | Models & Providers UI | desktop views | P2-04 | accounts, models, credits views against fixtures | Yes |

**M2 acceptance (Doc 6):** start in desktop, close, continue in `infaix` with identical history; paid request triggers approval in whichever client is open; approving in one client unblocks the agent. **DoD:** Cedric uses InfaixCode for a week of real work on Windows.

---

## 7. M3–M7 work packages (expanded to full cards at phase entry)

| Milestone | Work packages (Doc 6 IDs) | Main dependencies | Parallelisable | Single-writer |
|---|---|---|---|---|
| M3 Profiles + skills | P3-01 schema/resolver/compiler · P3-02 five profiles (v1 gate: three → OD-04) · P3-03 skills parser/registry · P3-04 quarantine + review · P3-05 profile auto-select · P3-06 engine MCP manager (→ OD-08) · P3-07 starter skills · P3-08 evals v0 | M2 | P3-02 per profile, P3-07 per skill, P3-08 per suite | P3-01 schema, P3-04 scanner (security) |
| M4 Orchestration | P4-01 graph + planner · P4-02 state machine + scheduler · P4-03 worktrees · P4-04 locks · P4-05 integrator · P4-06 retry/escalation · P4-07 restart recovery · P4-08 client views | M3; P0-14 evidence | P4-03 ∥ P4-04 after P4-02; P4-08 per client | P4-02 state machine, P4-05 integrator |
| M5 Brain + Curator | P5-01 vault + indexer · P5-02 retrieval + snapshot · P5-03 capture + scanning · P5-04 reflection · P5-05 promotion + review · P5-06 session search · P5-07 curator (archive/rollback post-v1 → C-03) | M3; can overlap M4 | P5-04 ∥ P5-06 after P5-02 | P5-01 note schema |
| M6 Learning | P6-01…P6-06 | M3–M5; P0-12 thresholds | collectors, dashboards | P6-05 auto-apply, P6-06 guard tests |
| M7 Packaging | P7-01…P7-07 | M2 (start early), M6 | per OS | updater signing keys |

---

## 8. What to implement first (after approval)

1. **M0-01 → M0-03:** baseline commit, doc move, `AGENTS.md`.
2. **Phase 0 wave A** in parallel: P0-01 (Pi worker), P0-06 (SQLite), P0-07 (provider probes), P0-14 (worktrees), P0-16 (retrieval), P0-08 (TUI).
3. Then waves B and C (gate, sandbox, Windows sandbox, concurrency, two clients, retries/compaction, packaging).
4. Only after the Phase 0 exit: **P1-01**.

### First files to create (in order)
1. `.gitattributes`, `.gitignore` (M0-01)
2. `AGENTS.md` (M0-03)
3. `spikes/P0-01-pi-worker/{package.json,worker.mjs,driver.mjs}` and `docs/spikes/P0-01.md`
4. `spikes/P0-06-sqlite/…`, `spikes/P0-07-providers/…`, `spikes/P0-14-worktrees/…`, `spikes/P0-16-retrieval/…`, `spikes/P0-08-tui/…` (parallel)
5. After Phase 0: `package.json`, `pnpm-workspace.yaml`, `turbo.json`, `tsconfig.base.json`, `.nvmrc`, `.dependency-cruiser.cjs`, `.github/workflows/ci.yml` (P1-01), then `packages/contracts/src/events.ts` (P1-02).
