# PHASES — every step from today to a ready harness

Date: 2026-12-16 · Owner of this file: single writer (Cedric or one doc agent).
Sources: Doc 06 (ticket IDs, unchanged), `docs/IMPLEMENTATION_PLAN.md` (full cards for M0–M2), Docs 03/04/05 (normative), `docs/ai/WORKING_DECISIONS.md`, Wave A spike notes (`docs/spikes/P0-06/08/14/16.md`).

**How to use:** pick a ticket whose dependencies are `done` in `docs/ai/TASKS.md`, read its card here, read the spec sections it cites, and use prompt B (or A for spikes) from `AGENT_PROMPTS.md`. Cards after Phase 2 are written now so work can be planned, but **re-confirm each card at phase entry**: Phase 0 evidence may change details. Never change a ticket ID.

**Current code vs these cards (2026-12-17):** Phases 1 and parts of 2–3 are already built, in a reduced form that differs from several cards (tooling, runtime, schemas, sandbox, key storage, sequencing — OD-17…OD-22). Before starting any card, read `docs/ai/HANDOFF.md` §3 and §6: it says which cards are built, which deviate, and what is ready now.

Card fields: **Goal · Files · Needs · Spec · Do · Tests · Accept · Lane**. "Lane" says whether it can run in parallel and whether it is a single-writer or security-review ticket.

---

## 0. What "harness ready" means

InfaixCode is Cedric's own coding-agent harness: a complete Claude Code–style daily driver, with its own engine, built from DeepSeek Harness patterns, Hermes memory/skills and the Qwen Code subagent format. The Pi SDK is used as a replaceable agent-loop library. Lineage and the full feature checklist: `docs/HARNESS_FEATURES.md` (HF-01…HF-16).

**v1 ready** (Doc 01 §10, adjusted by OD-04 and OD-15): Phases 1–4 complete, including all HF tickets in those phases, plus Brain core (P5-01, P5-02, P5-03, P5-05), on Windows. Concretely:
0. The everyday coding-agent experience works: `INFAIX.md` instructions, settings hierarchy, full tool set, compaction, checkpoints/rewind, resume/fork, slash and custom commands, plan/accept-edits/bypass modes, `@` mentions and image input, headless `-p` with JSON output, user hooks, and subagents (HF-01…HF-15).
1. One engine, CLI and desktop on the same live session (Phase 2 acceptance).
2. All model calls go through the gate: free-first, deny by default, paid only with a local-confirm grant (S-01…S-11 pass).
3. Profiles `general`, `coder`, `roblox-studio` change behaviour measurably (Phase 3 acceptance).
4. Multi-agent plans run in parallel worktrees with locks and sequential integration (Phase 4 acceptance).
5. Memory is captured, reviewed and retrieved from the vault (B-01…B-04, B-10).
6. Cedric has used it for a week of real work (Phase 2 DoD) and for the Planet 0 demonstration (Phase 4).

**Full release:** v1 + rest of Phase 5 + Phase 6 + Phase 7 (signed installers on 3 OSes).

## 1. Phase map

| Phase | Outcome | Entry gate | Exit gate | Parallel lanes (max useful agents) |
|---|---|---|---|---|
| 0 Validation | Risky assumptions answered | docs + toolchain | PHASE_0_VALIDATION §3 | 4–6 (one per spike) |
| 1 Core | `curl` runs one safe agent via the gate | Phase 0 exit | M1 acceptance | 1 → 2 → 3 (spine widens) |
| 2 Clients | Daily work in CLI or desktop | Phase 1 | week of real use | 3–4 (CLI, desktop shell, UI views, terminal) |
| 3 Profiles/skills | Domain specialisation | Phase 2 | nightly evals with baselines | 3–5 (profiles, skills, evals) |
| 4 Orchestration | Safe parallel agents | Phase 3 | Planet 0 demo | 2–3 |
| 5 Brain | Memory pipeline | Phase 3 (overlaps 4) | B-01…B-07, B-10 | 2–3 |
| 6 Learning | Measured improvement | Phases 3–5 | B-08, B-09 + significance rule | 2–3 |
| 7 Packaging | Signed installers, polish | Phase 2 for start, Phase 6 to finish | fresh installs on 3 OSes onboard | 3 (one per OS) |

Critical path: P0 core spikes → M0-06 → P1-01 → P1-02 → P1-04 → P1-06 → P1-08 → P1-09 → P1-10 → P1-11 → P1-14 → P2-01/P2-04 → P2-08/P2-09 → P2-06 → P3-01 → P3-09/P3-10 → P4-02 → P4-05 → v1.

---

## Phase 0 — finish validation

Done (Windows): P0-06, P0-14, P0-16 (partial), P0-08 (partial). Remaining steps in order:

| Step | Ticket | Do | Needs |
|---|---|---|---|
| 0.1 | M0-04 | Pull one small tool-calling Ollama model; install pnpm via corepack; Rust + MSVC build tools (only for P0-04) | Cedric approval |
| 0.2 | P0-08 follow-up | 2-minute real-terminal check (Windows Terminal; macOS/Linux when available) | Cedric |
| 0.3 | P0-01 | Pi worker child process, block/abort/kill, 50-cycle orphan test, OD-11 cleanup options | 0.1 |
| 0.4 | P0-07 | Provider probes → redacted fixtures; models.dev licence | free keys in env vars |
| 0.5 | Wave B | P0-02 gate, P0-05 Windows sandbox, P0-13 concurrency, P0-09 two clients, P0-03 (mac/Linux) | P0-01 |
| 0.6 | Wave C | P0-15 gate under retries/compaction/parallel, P0-04 Tauri packaging | P0-02, P0-09, Rust |
| 0.7 | Cross-OS | Re-run P0-01/06/08/14 scripts on macOS + Linux (CI runner or borrowed machine) | access |
| 0.8 | M0-06 | Single writer folds results into Docs 01–07, decides ODs with Cedric, updates DEPENDENCY_REGISTER (pi-tui 1.10.0, keyring 2.1.2, better-sqlite3 13.2.0), records Wave A design findings (§Findings below) | all above |
| 0.9 | M0-02 | `git mv` docs to `docs/architecture/` (rename-only commit) | approval |
| later | P0-10/11/12 | Roblox MCP, Godot MCP, eval variance | before Phase 3 / 6 |

**Findings from Wave A that later cards must honour** (fold into Docs at 0.8):
- F-1 (P0-06) Store writes use `BEGIN IMMEDIATE`; `busy_timeout=5000`; WAL. `node:sqlite` prints ExperimentalWarning — suppress per-warning, not globally.
- F-2 (P0-16) Indexing must walk files in sorted order so rebuilds are byte-identical (B-01).
- F-3 (P0-16) Retrieval eval set needs ~30% zero-overlap paraphrase queries; if recall@5 < 0.8, try note keywords/tags and query expansion before vectors.
- F-4 (P0-14) Worktree deps: junction on Windows, symlink elsewhere, copy fallback, reinstall only when lockfile differs; `-c core.longpaths=true` on every git call; unlink junction before `git worktree remove`, then verify the dir is gone; install tasks take a `deps:<project>` lock.
- F-5 (P0-14) Lock = SQLite row with expiry; acquire by conditional upsert; never steal a live lock.
- F-6 (P0-08) pi-tui is the TUI default (≈2.5% vs Ink ≈16% CPU at 50 ev/s); cap rendered history; wrap frames in synchronized output.

---

## Phase 1 — core engine, gate, single agent

Full cards: `docs/IMPLEMENTATION_PLAN.md` §5. Order and deltas from Wave A:

| Step | Ticket | Goal | Lane | Wave A / OD deltas |
|---|---|---|---|---|
| 1.1 | P1-01 | Monorepo, depcruise rules, 3-OS CI, secret-grep | single (root) | Node 24 (D7-NODE); exact pins (OD-13) |
| 1.2 | P1-02 | `contracts` + generated client | single (contracts) | IPC carries idempotency key (OD-10); proxied tool specs instead of `mcpServers` (OD-08) |
| 1.3a | P1-03 | `platform` | ∥ 1.3b | data roots (OD-03); junction/symlink helper + longpaths git wrapper (F-4); cleanup per OD-11 |
| 1.3b | P1-04 | `store` | ∥ 1.3a; migrations single | `BEGIN IMMEDIATE` (F-1); lock table per F-5 |
| 1.4a | P1-05 | Engine API, SSE replay, discovery, auth | ∥ 1.4b | — |
| 1.4b | P1-06 | Gate v1 | single (gate policy) + security review | OD-06, OD-07, OD-10 |
| 1.5 | P1-07 | Provider adapters | one agent per adapter | fixtures from P0-07 |
| 1.6 | P1-08 | Runtime + worker | no parallel | OD-09, OD-10 |
| 1.7 | P1-09 | Security package | single + security review | ADR-008 outcome |
| 1.8 | P1-10 | Infaix tools via `ToolHost` | split per tool after `host.ts` | traversal + symlink/junction escape tests |
| 1.9a | P1-11 | `INFAIX.md` instruction loading (HF-01) + settings hierarchy (HF-02) | single (settings schema in contracts) | `AGENTS.md`/`CLAUDE.md` fallback |
| 1.9b | P1-12 | Extra tools: `ls`, `multi_edit`, `notebook_edit`, `todo_write`, `web_fetch`, `web_search` (HF-03) | split per tool | after P1-10 `host.ts` |
| 1.9c | P1-13 | Context meter, auto/manual compaction, metered (HF-04) | ∥ 1.9b | OD-10 |
| 1.9d | P1-14 | Checkpoints + rewind store and API (HF-05) | single (store migration) | security rule HF §5.5 |
| 1.9e | P1-15 | Session continue/resume/fork in engine (HF-06) | ∥ 1.9d | |
| 1.10 | — | M1 acceptance run + `STATE.md` entry | 1 agent | S-01…S-05, S-07, S-09…S-11 + HARNESS_FEATURES §6 Phase 1 |

## Phase 2 — CLI and desktop

Full cards: `docs/IMPLEMENTATION_PLAN.md` §6.

| Step | Ticket | Goal | Lane | Notes |
|---|---|---|---|---|
| 2.1 | P2-01 | CLI core (pi-tui per F-6) | ∥ 2.2/2.3 | capped history render |
| 2.2 | P2-03 | Tauri shell | ∥ | ADR-010 outcome |
| 2.3 | P2-05 | Integrated terminal (node-pty + xterm.js) | ∥ | |
| 2.4 | P2-04 | Desktop UI views | per view after layout shell | |
| 2.5 | P2-02 | CLI management commands | per command group | |
| 2.6 | P2-07 | Models & Providers UI | ∥ | Doc 04 §9 |
| 2.7 | P2-06 | Local-confirm flow + spend grants | **single + security review** | S-08 moves here (OD-06) |
| 2.7a | P2-08 | Command registry: built-in slash commands, custom commands, `/init`, `infaix doctor` (HF-10, HF-15) | registry single, commands parallel | same registry for CLI + desktop |
| 2.7b | P2-09 | Permission modes: default, accept-edits, plan + `exit_plan`, bypass (HF-09) | **single + security review** (touches `packages/security`) | bypass sandbox-only |
| 2.7c | P2-10 | Input UX: `@` mentions, images, `!` shell, `#` memory, Esc/Esc Esc (HF-11) | per client | |
| 2.7d | P2-11 | Headless `-p`, `--output-format text/json/stream-json`, SDK publish (HF-12) | ∥ | extends P2-01 |
| 2.0 | P2-13 | Design system: `packages/ui` tokens + core components + gallery (CLIENTS_SPEC §2.4) | single, before P2-04 views split | dark + light, contrast check in CI |
| 2.7e | P2-12 | Client parity suite: every CLIENTS_SPEC §4 row tested in both clients | 1 agent, grows per view | CI |
| 2.8 | — | Cross-client sync test in CI (P0-09 promoted); HARNESS_FEATURES §6 Phase 2; CLIENTS_SPEC §5 acceptance; week of real use | Cedric | DoD |

Client layouts, views, keybindings and the parity matrix: `docs/CLIENTS_SPEC.md`. Desktop views that belong to later phases are built in those phases' tickets (CLIENTS_SPEC §2.3).

### Card summaries for HF tickets (Phases 1–2)
Spec for each: `docs/HARNESS_FEATURES.md` §3–§6. Tests and acceptance: HF §6.
- **P1-11** Files `packages/profiles/src/instructions.ts` (or `apps/engine/src/context/instructions.ts`), `packages/contracts/src/settings.ts`, engine settings loader. Needs P1-08. Tests: precedence table, `@` import depth limit, fallback order, settings can only tighten `policy.yaml`.
- **P1-12** Files `apps/engine/src/tools/{ls,multi-edit,notebook-edit,todo,web-fetch,web-search}.ts`. Needs P1-10. Tests: per tool + permission + egress denial; `web_search` hidden with no backend.
- **P1-13** Files runtime adapter config + engine context meter. Needs P1-08, P1-06. Tests: compaction at threshold, compaction request appears in ledger.
- **P1-14** Files `packages/store/migrations/00NN_checkpoints.sql`, `apps/engine/src/checkpoints/*`. Needs P1-10. Tests: rewind code/conversation/both byte-exact; bash side effects labelled; store permissions user-only.
- **P1-15** Files `apps/engine/src/api/sessions.ts` (+ projection). Needs P1-05. Tests: fork identical up to event; resume after engine restart.
- **P2-08** Files `packages/commands` or `apps/engine/src/commands/*`, `apps/cli`, desktop palette. Needs P2-01, P2-04. Tests: every built-in, custom command args, `!cmd` permission-checked, untrusted-repo first-run confirm (HF §5.1).
- **P2-09** Files `packages/security/src/modes.ts`, both clients. Needs P1-09, P2-01. Tests: plan mode blocks every write tool; bypass unavailable in guarded mode; bypass never affects spend/hardline.
- **P2-10** Files `apps/cli/src/input/*`, desktop composer. Tests: mention picker git-aware; image refused on non-vision route.
- **P2-11** Files `apps/cli/src/headless.ts`, `packages/client` publish config. Tests: stream-json validates against contracts; exit codes.

---

## Phase 3 — profiles and skills

Entry: Phase 2 done; P0-10 (Roblox MCP) result recorded; OD-04, OD-05, OD-08 decided.
Order: P3-01 → (P3-02 ∥ P3-03 ∥ P3-06) → (P3-04 ∥ P3-05 ∥ P3-07) → P3-08.

### P3-01 — Profile schema, resolver, compiler
- **Goal:** load `profiles/<name>/profile.yaml`, resolve inheritance, compile permission presets to allow/ask/deny rules, snapshot the compiled profile per run.
- **Files:** `packages/profiles/src/{schema,resolve,compile,snapshot}.ts`.
- **Needs:** Phase 2. **Spec:** Doc 03 §7, Doc 04 §6.1, OD-05.
- **Do:** Zod schema; inheritance with restrictive merge for permissions (child can only tighten); preset table (`worktree-only`, `ask-unknown`, `allowlist`, `live-app`/`liveApps`) → rules; snapshot stored with the run id.
- **Tests:** table tests for every preset; a child loosening a parent permission → rejected; snapshot is immutable after run start.
- **Accept:** all five planned profiles parse; compiled output matches golden files.
- **Lane:** single (schema). Security review (permissions).

### P3-02 — Profiles content
- **Goal:** `general`, `coder`, `roblox-studio` (v1 gate) plus `godot`, `blender` (non-gating, OD-04).
- **Files:** `profiles/<name>/{profile.yaml,instructions.md}`.
- **Needs:** P3-01 schema merged. **Spec:** Doc 03 §7, Doc 01 §4.5.
- **Do:** instructions, tool lists, validation commands (e.g. `rojo build`, `dotnet build`), MCP allowlists, platform guards.
- **Tests:** each profile compiles; validation commands exist on the OS or are guarded.
- **Accept:** P3-08 evals can run against `coder` and `roblox-studio`.
- **Lane:** parallel, one agent per profile.

### P3-03 — Skills parser, registry, progressive loading
- **Goal:** Agent Skills spec support: parse `SKILL.md`, validate, register, expose `skill_view` so only summaries sit in context until loaded.
- **Files:** `packages/skills/src/{parse,validate,registry,tools}.ts`.
- **Needs:** P3-01. **Spec:** Doc 03 §8, Doc 05 §5, ADR-015.
- **Tests:** valid/invalid skill fixtures; context dump shows summaries only until `skill_view`.
- **Accept:** Phase 3 acceptance bullet 2.
- **Lane:** parallel with P3-02/P3-06.

### P3-04 — Quarantine pipeline and review
- **Goal:** imported or agent-authored skills land in quarantine, are statically scanned, and need local confirm before activation; approval commits to git.
- **Files:** `packages/skills/src/quarantine/*`, desktop Skills view, CLI `skills review`.
- **Needs:** P3-03, P2-06. **Spec:** Doc 04 §7, Doc 05 §5, S-12, B-06.
- **Do:** scanner rules (pipe-to-shell, network fetches, injection phrases, scripts); findings report; local-confirm gate; git commit on approval.
- **Tests:** S-12; B-06; scanner rule table tests.
- **Accept:** an imported skill with a script is quarantined.
- **Lane:** single (scanner) + security review.

### P3-05 — Profile auto-selection
- **Goal:** pick a profile from project defaults plus a classifier, with user override.
- **Files:** `packages/orchestrator/src/select-profile.ts`.
- **Needs:** P3-02. **Spec:** Doc 03 §7.
- **Do:** project config default → keyword/file-marker rules (`default.project.json` → roblox-studio, `project.godot` → godot) → free-model classifier only if ambiguous.
- **Tests:** fixture repos for each profile.
- **Accept:** a Roblox task selects `roblox-studio`; a Godot task selects `godot`.
- **Lane:** parallel.

### P3-06 — Engine MCP manager
- **Goal:** engine-owned MCP servers, per-profile allowlists, platform guards, tools proxied to workers through `ToolHost` (OD-08).
- **Files:** `apps/engine/src/mcp/*`.
- **Needs:** P3-01, P0-10 result. **Spec:** Doc 03 §5, OD-08.
- **Do:** launch MCP servers (through the sandbox wrapper where possible), register their tools as proxied specs, route calls through permission evaluation and `live-app` locks.
- **Tests:** fake MCP server; a non-allowlisted tool is invisible; Studio guard on Linux.
- **Accept:** P0-10 flow works through the engine path.
- **Lane:** parallel; security review (new tool surface).

### P3-07 — Starter skills
- **Goal:** `luau-architecture`, `rojo-workflow`, `studio-testing`, `roblox-asset-licensing`, `godot-csharp-architecture`, `godot-build-test`.
- **Files:** `skills/<name>/SKILL.md` (+ references).
- **Needs:** P3-03. **Lane:** parallel, one agent per skill. **Accept:** all pass the validator and the scanner.

### P3-08 — Eval suites v0
- **Goal:** fixed tasks for `coder` and `roblox-studio` with graders; nightly run on free models; baselines stored.
- **Files:** `evals/<suite>/*`, runner script.
- **Needs:** P3-02, P0-12 result. **Spec:** Doc 05 §7.2.
- **Accept:** nightly run produces baseline scores (Phase 3 DoD).
- **Lane:** parallel per suite.

### P3-09 — User hooks (HF-07)
- **Files:** `apps/engine/src/hooks/*`, `packages/contracts/src/hooks.ts`.
- **Needs:** P1-11 (settings), P1-09 (sandbox). **Spec:** HARNESS_FEATURES HF-07, §5; ADR-003 hook waterfalls.
- **Do:** event points SessionStart, UserPromptSubmit, PreToolUse, PostToolUse, Notification, PreCompact, Stop, SubagentStop; JSON stdin; exit 0/2 semantics; JSON output can add context or modify tool input; timeout; run in sandbox/guarded mode; untrusted-repo first-run confirm.
- **Tests:** exit 2 blocks `bash` and the reason reaches the agent; a hook can't approve spend, grant permissions or edit `policy.yaml`; timeout kills the hook tree.
- **Lane:** single + security review.

### P3-10 — Subagents / `task` tool (HF-08)
- **Files:** `apps/engine/src/tools/task.ts`, `packages/profiles/src/subagents.ts` (Qwen/Claude frontmatter import), `/agents` command.
- **Needs:** P3-01, P1-08; uses orchestrator child-task path (ADR-012). **Spec:** HF-08, ADR-004.
- **Do:** spawn child worker with its own route token and budget slice; read-only default; returns summary; `SubagentStop` hook; visible in agent tree.
- **Tests:** budget slice enforced by gate; child can't use parent token; summary returned; definition import round-trip.
- **Lane:** parallel with P3-09; security review (new route-token path).

### P3-06 extension (HF-14)
Add settings-configured `mcpServers` (stdio + Streamable HTTP), `/mcp` list/auth/toggle, MCP prompts as slash commands.

**Phase 3 exit:** Doc 06 Phase 3 acceptance + HARNESS_FEATURES §6 Phase 3 + nightly evals with baselines.

---

## Phase 4 — multi-agent orchestration

Entry: Phase 3 done; F-4/F-5 in Doc 03 §6.4.
Order: P4-01 → P4-02 → (P4-03 ∥ P4-04) → P4-05 → (P4-06 ∥ P4-07) → P4-08 → demo.

### P4-01 — Task graph, validator, planner
- **Files:** `packages/orchestrator/src/graph/*`, `plan_tasks` tool, plan review in both clients.
- **Spec:** Doc 03 §6.1, ADR-012. **Do:** schema (`mode` sequential/parallel/hybrid), cycle/path-scope validation, planner tool that only proposes; user approves the plan.
- **Tests:** invalid graphs rejected (cycles, overlapping write scopes in parallel tasks).
- **Lane:** sequential start.

### P4-02 — State machine and deterministic scheduler
- **Files:** `packages/orchestrator/src/{stateMachine,scheduler}.ts`.
- **Spec:** Doc 03 §6.2–6.3. **Do:** states from §6.2 as an explicit transition table; deterministic tick; `maxParallel` (default 3; v1 practical limit 2 — name it in config).
- **Tests:** transition table exhaustive tests; same inputs → same schedule; dependent tasks wait.
- **Lane:** **single writer**.

### P4-03 — Worktree manager
- **Files:** `packages/orchestrator/src/worktrees/*`.
- **Spec:** Doc 03 §6.4, F-4. **Do:** short roots on Windows, per-command longpaths, deps strategy junction→copy→reinstall, cleanup that unlinks junctions first and verifies removal.
- **Tests:** port the P0-14 script to integration tests with real git repos.
- **Lane:** parallel with P4-04.

### P4-04 — Exclusive resource locks
- **Files:** `packages/orchestrator/src/locks/*`.
- **Spec:** F-5, Doc 03 §6. **Do:** locks for Studio, Godot editor, Blender, GPU, `deps:<project>`; expiry + heartbeat; reaped on worker death.
- **Tests:** contention with 4 processes; expired takeover; live lock never stolen; crash releases.
- **Lane:** parallel with P4-03.

### P4-05 — Integrator queue
- **Files:** `packages/orchestrator/src/integrator/*`.
- **Spec:** Doc 03 §6.5, ADR-012. **Do:** sequential merge in dependency order, validation command per profile, conflicts → conflict-resolution task or user escalation, never auto-resolve; abort leaves HEAD unchanged.
- **Tests:** P0-14 cases (clean, conflict, validation failure) as integration tests.
- **Lane:** **single writer**.

### P4-06 — Retry and escalation
- **Files:** `packages/orchestrator/src/retry/*`. **Do:** policies: same profile retry → sibling profile → stronger free model → user. Never escalates to paid without a grant.
- **Tests:** each policy path; paid escalation requires grant (S-08 style).
- **Lane:** parallel with P4-07.

### P4-07 — Restart recovery
- **Files:** engine supervisor + orchestrator. **Do:** on start mark running tasks INTERRUPTED, reap orphans (OD-11 mechanism), release dead locks, resume or ask.
- **Tests:** kill engine mid-run → restart → no data loss, no orphans.
- **Lane:** parallel with P4-06.

### P4-08 — Agent tree, task board, diff review in both clients
- **Files:** `apps/cli`, `apps/desktop`, `packages/ui`. **Lane:** parallel per client.

**Phase 4 exit:** Doc 06 Phase 4 acceptance + the Planet 0 demonstration ("Inspect Planet 0, identify the highest-priority engineering improvements, and prepare an implementation plan") visible live in both clients. **= v1 cut once Brain core is in.**

---

## Native app track (NA) — Chat · Dev · Cowork

Spec: `docs/NATIVE_APP_SPEC.md` (proposal). Decisions: OD-26 (GPUI client), OD-27 (box backend). Runs alongside Phases 2–4; Cowork needs Phase 4 core.
Order: NA-01 → NA-02 → (NA-03 ∥ NA-04) → NA-05 → NA-06 → P4-01…P4-07 → NA-07 → NA-08 → NA-09 → NA-10.

| Ticket | Goal | Files | Spec | Tests / accept | Lane |
|---|---|---|---|---|---|
| NA-01 | GPUI spike on Windows 11 | `spikes/NA-01-gpui/` | §2 | window, text input, 10k-line scroll at 60 fps, IME, high-DPI; note `docs/spikes/NA-01.md`; go/no-go for OD-26 | single |
| NA-02 | Shell: engine attach, tab switcher, palette, approvals tray, tray/single instance | `apps/desktop-gpui` | §3 | engine stays up on close; second launch attaches | single |
| NA-03 | Chat tab | `apps/desktop-gpui/src/chat` | §4 | stream/stop, model switch, compare 2 models, promote to Dev keeps messages | ∥ NA-04 |
| NA-04 | ACP adapter (`infaix acp`, stdio) | `apps/cli-rs/src/acp.rs` | §8.5 | echo turn over newline JSON-RPC; permissions go through the engine | ∥ NA-03; security review |
| NA-05 | Dev tab: ropey editor, tree-sitter, file tree, agent panel, activity timeline, per-hunk accept/reject | `apps/desktop-gpui/src/dev` | §5.1–5.3 | §5 acceptance incl. byte-exact rewind | single |
| NA-06 | Dev tab: terminal, git read, LSP | `apps/desktop-gpui/src/{terminal,git,lsp}` | §5.4–5.5 | ConPTY shell works; diagnostics in Problems; git status matches CLI | ∥ per piece |
| NA-07 | Missions: migration, API + SSE, done-check runner, stop rules, heartbeat, per-mission gate budget | `apps/engine`, `packages/store/migrations`, `apps/gate` | §6, §8.1–8.3 | §6.5 acceptance: parallel Dots, failed check → new subtask, restart resumes, $0 budget → no paid call | migration single; security review |
| NA-08 | Box manager + microsandbox backend, `none` fallback with banner | `apps/boxd` | §7 | Dot runs `npm test` in a box; no key in box env; egress denied by default | single; security review |
| NA-09 | Cowork tab: missions list, team, board, check history, watch box | `apps/desktop-gpui/src/cowork` | §6.5 | live board updates; message to one Dot steers it | single |
| NA-10 | CLI `infaix mission new/list/show/pause/resume/stop/say/watch` | `apps/cli-rs` | §8.4 | commands + exit codes | ∥ NA-09 |

---

## Phase 5 — InfaixBrain and Curator

Entry: Phase 3 done (scopes/profiles). Can overlap Phase 4.
Order: P5-01 → P5-02 → (P5-03 ∥ P5-06) → (P5-04 ∥ P5-05) → P5-07. v1 needs P5-01, 02, 03, 05.

| Ticket | Goal | Files | Spec | Must include | Tests / accept | Lane |
|---|---|---|---|---|---|---|
| P5-01 | Vault I/O, note schema, FTS5 indexer, rebuild | `packages/brain/src/{vault,indexer}` | Doc 05 §2–3 | atomic writes, file locks, sorted indexing (F-2), `<data>/infaix.db` logical path | B-01, B-10 | single (note schema) |
| P5-02 | Retrieval, packing, frozen snapshot, retrieval log | `packages/brain/src/retrieval` | Doc 05 §4.4 | re-rank formula; port P0-16 harness as eval | recall@5 ≥ 0.8 on eval set with ~30% zero-overlap queries (F-3), B-02 | after P5-01 |
| P5-03 | `memory_propose`, write-time scanning, Inbox | `packages/brain/src/capture` | Doc 05 §4.1 | secret/injection scan before write | proposal lands in Inbox, secrets rejected | ∥ P5-06 |
| P5-04 | Reflection job (session end, every N turns), free models | `packages/brain/src/reflection` | Doc 05 §4.2 | metered via gate, free routes only | produces proposals, no direct writes | ∥ P5-05 |
| P5-05 | Duplicate/contradiction checks, promotion rules, review UI | `packages/brain/src/promote`, Brain view | Doc 05 §4.3 | deterministic rules first | B-03, B-04 | ∥ P5-04 |
| P5-06 | `session_search` tool | `packages/brain/src/session-search` | Doc 05 §4.5 | FTS5 over transcripts + summary | finds past session by paraphrase | ∥ P5-03 |
| P5-07 | Curator: usage, staleness, ref-staleness, archive recs, snapshots, ledger, rollback | `packages/brain/src/curator` | Doc 05 §6 | never deletes; archive/rollback post-v1 (C-03) | B-05, B-07 | after P5-05 |

**Phase 5 exit:** B-01…B-07, B-10; recall decision recorded (ADR-017 holds or revised).

---

## Phase 6 — learning and evaluation

Entry: Phases 3–5; P0-12 variance data; D7-LEARN decided.
Order: (P6-01 ∥ P6-03) → P6-02 → P6-04 → P6-06 → P6-05 (guards before auto-apply).

| Ticket | Goal | Spec | Must include | Tests / accept | Lane |
|---|---|---|---|---|---|
| P6-01 | Signal collectors: git watcher (reverts, hand edits), validation results, feedback UI | Doc 05 §7.1 | no content leaves the machine | signals recorded per run | parallel per collector |
| P6-02 | Stats tables + dashboards (profile × task type × route) | Doc 05 §7.1 | | dashboard renders from fixtures | parallel |
| P6-03 | Eval runner with variance reporting; fixture repos (Planet 0, Shatter Wild) | Doc 05 §7.2 | significance rule from D7-LEARN | reproducible report | parallel |
| P6-04 | Proposal generator (skills, instructions) with eval deltas; approve → git commit; rollback | Doc 05 §7.3–7.4 | proposals need approval | one measured improvement passes significance rule | after P6-03 |
| P6-06 | Hard guard tests | Doc 05 §7.3, B-09 | learning cannot touch policy, permissions, budgets, credentials | B-09 | **single + security review** |
| P6-05 | Auto-apply engine for routing weights + retrieval params, bounded, auto-rollback | Doc 05 §7.3, ADR-016 | bounds + rollback | B-08 fault-injection rollback | **single**, after P6-06 |

**Phase 6 exit:** Doc 06 Phase 6 acceptance.

---

## Phase 7 — packaging and polish

Entry: packaging can start after Phase 2 (ADR-010 outcome); finishing needs Phase 6.

| Ticket | Goal | Must include | Accept | Lane |
|---|---|---|---|---|
| P7-01 | macOS signed + notarised dmg | Keychain flows; Seatbelt sandbox on | fresh install onboarding | per OS |
| P7-02 | Linux AppImage + deb + rpm | Secret Service + headless keyring fallback (P0-06 open item); bubblewrap prereq check | fresh Ubuntu LTS onboarding | per OS |
| P7-03 | Windows signed installer | srt one-time elevated setup or guarded mode (ADR-008); autostart option | fresh Windows 11 onboarding | per OS |
| P7-04 | Signed desktop updater; CLI distribution (winget/scoop/brew/npm) sharing engine payload | signing keys single-writer | upgrade keeps data | single (keys) |
| P7-05 | Promotions watcher (curated official URLs), alerts, expiry | Doc 04 §4.5 | S-06 | parallel |
| P7-06 | Performance pass: 5 parallel agents, UI frame budget, event batching, vacuum/retention | F-6 history cap | budgets met | parallel |
| P7-07 | User docs: guide, security model page with per-OS guarantee table, troubleshooting | Doc 04 §6.3 | reviewed by Cedric | parallel |

| P7-08 | IDE bridge: VS Code extension (diff view, selection/diagnostics as context, attach to engine) (HF-16) | uses `packages/client` only | edit accepted from VS Code diff view | parallel |
| P7-09 | Optional: own agent loop on `pi-ai` behind `AgentRuntime` (ADR-002 contingency) if Pi churn or limits justify it | contract suite must pass unchanged | all runtime contract tests green with own loop | single |

**Phase 7 exit:** fresh installs on Windows 11, macOS (Apple Silicon) and Ubuntu LTS: add a provider, sync models, run a task, run a two-agent plan.

---

## Standing rules for every phase

- Before starting a phase: a single writer re-reads this file against current evidence, updates cards, and records the change in `STATE.md`.
- Security-review tickets (P1-06, P1-09, P2-06, P2-09, P3-01, P3-04, P3-06, P3-09, P3-10, P6-06, plus any change to gate/security/policy/credentials) use prompt C in a fresh session.
- Each phase exit is recorded in `STATE.md` with the acceptance commands and results.
