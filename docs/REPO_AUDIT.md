# InfaixCode — Repository Audit (Phase 0)

Date: 2026-12-07 · Scope: `D:\Infaix\Infaix-Projects\InfaixCode` · Type: audit and planning only (no application code written)

Companion documents: [IMPLEMENTATION_PLAN.md](IMPLEMENTATION_PLAN.md) · [PHASE_0_VALIDATION.md](PHASE_0_VALIDATION.md) · [DEPENDENCY_REGISTER.md](DEPENDENCY_REGISTER.md) · [OPEN_DECISIONS.md](OPEN_DECISIONS.md)

---

## 1. What is in the repository

| Item | Finding |
|---|---|
| Files | 8 Markdown files, 1,934 lines, all under `InfaixCode-Architecture-v2/InfaixCode-docs/` (plus the five files this audit adds under `docs/`) |
| Source code | None |
| Configuration (`package.json`, `tsconfig`, lint, CI, `.nvmrc`) | None |
| Tests | None |
| Dependencies / lockfile | None |
| Git | **Not initialised.** No `.git` in the folder or any parent. No history, no working-tree status, nothing to lose or conflict with |
| Other conventions (`CLAUDE.md`, `AGENTS.md`, `CONTRIBUTING.md`, `.editorconfig`) | None |

### 1.1 The document set

| # | File | Role | Authority |
|---|---|---|---|
| — | `README.md` | Index and tag legend (`[V]` verified, `[R]` decision, `[A]` assumption, `[POC]` prove first) | Index |
| 01 | `01-Final-Architecture-v2.md` | System design, components, flows, stack, v1 scope | **Authoritative** (design) |
| 02 | `02-Repository-Research-Report.md` | Evidence about DeepSeek Harness, Pi, Qwen Code, Hermes, supporting libraries | Supporting evidence, not decisions |
| 03 | `03-Technical-Implementation-Spec.md` | Monorepo, package rules, API, DB schema, runtime interfaces, orchestrator, profiles, CLI | **Authoritative** (normative interfaces) |
| 04 | `04-Security-and-Provider-Spec.md` | Spend gate, eligibility, sync, selection, credentials, permissions, sandbox, tests | **Authoritative** (normative rules) |
| 05 | `05-InfaixBrain-and-Learning-Spec.md` | Vault, memory pipeline, curator, skills lifecycle, learning, evals | **Authoritative** |
| 06 | `06-Implementation-Roadmap.md` | Phase 0 POCs (P0-01…P0-12) and Phases 1–7 tickets | **Authoritative** (sequence) |
| 07 | `07-Architecture-Decision-Records.md` | ADR-001…ADR-019, open decisions, final answer | **Authoritative** (decisions; wins ties) |

**Precedence used by this audit:** ADRs (Doc 7) > normative specs (Docs 3, 4, 5) > architecture overview (Doc 1) > roadmap (Doc 6) > research (Doc 2). No older proposal or conversation outside these files was treated as overriding them. Where documents disagree, the disagreement is listed in §5 and in `OPEN_DECISIONS.md`, not silently resolved.

All eight documents carry the date 2026-12-07 and were produced together, so there is no older/newer version split inside the repository. The research behind them was web-only: no project was cloned or run (Doc 2 §0), which is exactly why Phase 0 exists.

---

## 2. Current state

### 2.1 Completed
- Architecture design (v2) with process boundaries, component responsibilities and data flows.
- Normative interface specs: engine HTTP API, event envelope, both SQLite schemas (`infaix.db`, `gate.db`), `AgentRuntime`/`AgentSession`/`ToolHost`, worker IPC message set, task graph schema, task states, profile YAML, skill metadata, CLI command table.
- Security model: threat model T1–T10, eligibility rules, grants, budgets, local-confirm flow, permission tiers, per-OS guarantee table, test IDs S-01…S-12 and P-01…P-05.
- Brain/learning model: vault layout, note format, promotion rules, retrieval formula, curator rules, learning auto-apply bounds, acceptance B-01…B-10.
- 19 ADRs, of which 11 are Accepted outright and 8 are Accepted pending a named POC.
- A phased roadmap with ticket IDs.

### 2.2 Exists only as design
Everything. Every package in Doc 3 §1 (`apps/engine`, `apps/gate`, `apps/worker`, `apps/cli`, `apps/desktop`, all 13 `packages/*`, `profiles/`, `skills/`, `evals/`, `scripts/`) is unbuilt.

### 2.3 Partially implemented
Nothing.

### 2.4 Missing (needed before or during Phase 1, not specified anywhere)
1. **Per-OS data-root rule.** Docs mix `~/.infaix/…` (db, policy, skills, quarantine, curator) with `%LOCALAPPDATA%\Infaix\run` (Windows discovery file only). See OD-03.
2. **Windows Job Object mechanism.** Node has no Job Object API; the docs assume one (ADR-009, Doc 3 §2.2) but list no native module or helper for it. See DEPENDENCY_REGISTER D-21.
3. **Gate inbound wire format for v1.** Doc 4 §3.1 promises OpenAI Chat, OpenAI Responses, Anthropic and Gemini inbound formats. Pi only needs one. See OD-07.
4. **Where MCP servers run** (worker via Pi `registerMcpServer`, or engine MCP manager). See OD-08.
5. **Where file tools run and how they are confined.** Only `bash` is said to be replaced and sandboxed (Doc 3 §5.1); `read/edit/write/grep/glob` are routed to `ToolHost` in P1-10, but the engine runs unsandboxed, so path confinement for those tools must be enforced in code. Not specified. See OD-09.
6. **Idempotency key source.** The gate expects a client-generated idempotency key (Doc 4 §3.2); Pi does not generate one. The adapter must inject it. See OD-10.
7. **Retry layering.** Pi has its own retry events; the gate also retries on the same route. Double retries can double-reserve budget. See OD-10.
8. **Phase 1 vs local-confirm sequencing.** `paid_approved` grants require the local-confirm flow (Doc 4 §3.4) but that flow is ticket P2-06. See OD-06.
9. **Repository bootstrap files**: root `package.json`, `pnpm-workspace.yaml`, `turbo.json`, `tsconfig.base.json`, `.nvmrc`, `.gitattributes`, `.gitignore`, `.editorconfig`, dependency-cruiser config, CI workflow, `AGENTS.md`/`CLAUDE.md` for agent rules. Listed by name in Doc 3/6 but not authored.
10. **Local toolchain**: pnpm, Rust (for Tauri), and Windows build tools are not installed on this machine (§6).

### 2.5 Final decisions (do not reopen without a new ADR)
ADR-001 own engine · ADR-003 DSH as reference only · ADR-004 Hermes/Qwen as references · ADR-009 worker process per agent · ADR-012 deterministic scheduler, no peer messaging, worktree per writer, sequential integrator · ADR-013 free-first deny-by-default · ADR-014 models.dev baseline (licence check open) · ADR-015 Agent Skills spec · ADR-016 bounded learning auto-apply · ADR-017 no vector store in v1 · ADR-018 Experiential Labs excluded · plus the non-goals in Doc 1 §11.

### 2.6 Decisions still open (POC-dependent or unspecified)
ADR-002 Pi runtime (P0-01) · ADR-005 custom gate (P0-02) · ADR-006 HTTP+SSE (P0-09) · ADR-007 SQLite binding (P0-06) · ADR-008 sandbox / Windows guarded mode (P0-03, P0-05) · ADR-010 Tauri + Node runtime packaging (P0-04) · ADR-011 TUI library (P0-08) · ADR-019 NVIDIA free classification (P0-07) · Doc 7 open table (Node major, Godot MCP, learning thresholds) · plus OD-01…OD-14 raised by this audit. Full list: `OPEN_DECISIONS.md`.

---

## 3. Architecture validation

Verdict per capability. "Supported" means the chosen design and dependencies can deliver it as specified; caveats are named.

| Capability | Verdict | Basis / caveat |
|---|---|---|
| Standalone desktop app | **Supported, POC-gated** | Tauri 2 (CLI 2.13.0 current) + React; engine as bundled Node runtime (ADR-010). Requires Rust toolchain (not installed). Packaging and NSIS sidecar replacement are P0-04 |
| First-class terminal interface | **Supported, POC-gated** | `pi-tui` 1.8.0 / Ink 8.0.0 both current and Node ≥22. Same API client as desktop, so not second-class by construction. P0-08 |
| One shared engine and state | **Supported** | Single engine process, SQLite event log, SSE fan-out with `Last-Event-ID` replay, discovery file + lock. Sound design; P0-09 confirms |
| Windows, macOS, Linux | **Supported with an honest gap** | All runtime deps publish for all three. Gaps: Roblox Studio is Windows/macOS only (accepted in Doc 1 §7); Windows sandbox is alpha; Job Object mechanism unspecified (§2.4 #2) |
| Independent agent runtime and lifecycle | **Supported, POC-gated** | Worker child process per agent + JSONL IPC; Pi SDK 1.8.0 still exposes `createAgentSession`, `prompt/steer/followUp/abort`, `subscribe`, `dispose` (checked in the 1.8.0 docs). Note: 1.8.0 rejects `prompt()` during a run unless steer/follow-up is chosen, which matches `deliverAs` in Doc 3 §3.1 |
| Sequential, parallel, hybrid orchestration | **Supported** | `TaskGraph.mode` enum and deterministic scheduler cover all four modes. v1 caps practical use at two parallel agents (Doc 1 §10) while `maxParallel` defaults to 3 — not a contradiction, but name the v1 limit in config |
| Tool execution and permissions | **Supported with a spec gap** | Pi `tool_call` can block with a reason (confirmed in 1.8.0 docs). Gap: confinement of non-bash file tools (OD-09) and profile permission vocabulary vs allow/ask/deny (OD-05) |
| Model provider integrations | **Supported, POC-gated** | Gate-owned adapters. Scope risk if all four inbound wire formats are built in v1 (OD-07). Adapter fields with `[A]` are verified by P0-07 |
| Model sync, promotions, usage tracking | **Supported** | Registry schema, TTLs, diffing, ledger well specified. OpenRouter `/key` and DeepSeek `/user/balance` are the only API-verified account sources; others degrade to `unavailable`, which the design already allows |
| Free-first routing and secure spend gate | **Supported, highest-stakes** | Separate process, credential custody, route tokens, deny-by-default, reservations. Must be tested against Pi's own retries and auto-compaction calls (OD-10), and subagent fan-out (each worker gets its own route token and budget) |
| InfaixBrain, FTS5, reflection | **Supported** | `node:sqlite` on this machine (Node 24.19.0, SQLite 3.53.3) creates and queries an FTS5 table — verified during this audit on Windows. macOS/Linux still to confirm (P0-06) |
| Hermes-inspired Curator and skill proposals | **Supported** | Pure engine logic + git; no external dependency |
| Profiles and external skill quarantine | **Supported** | YAML + Zod; static scanner is in-house. Profile permission schema needs alignment (OD-05) |
| Git worktrees and exclusive resource locks | **Supported, not in roadmap Phase 0** | git 2.54 present. Worktrees on Windows need short roots and `core.longpaths`; dependency-folder strategy is `[A]`. This audit adds a worktree experiment to Phase 0 (P0-14) because Cedric's priority list includes it |
| Learning, evaluation, controlled improvement | **Supported, deferred** | Eval runner in-house; variance experiment P0-12. Auto-apply is post-v1 by Doc 1 §10 |

**Overall:** the architecture is internally coherent and technically deliverable with the selected stack. No selected dependency was found to be missing, abandoned or incompatible with Node 24. The risks are concentrated in four places: Pi churn, Windows isolation, the spend gate's interaction with the runtime's own retries/compaction, and cross-platform process cleanup.

---

## 4. Findings from live dependency checks (2026-12-07)

| Finding | Impact |
|---|---|
| Pi packages are at **1.8.0** (docs pinned 1.5.2). Releases: 1.5.0 Nov 2, 1.6.0 Nov 20, 1.7.0 Nov 27, 1.8.0 Dec 3 | Churn is roughly weekly, faster than Doc 2 states. Pin exactly; contract tests are mandatory (ADR-002 mitigation holds) |
| `@anthropic-ai/sandbox-runtime` is **0.0.83**, repository now `github.com/anthropics/sandbox-runtime` (Docs 2 and 4 cite `anthropic-experimental/…`) | Pre-1.0; API breakage possible. Doc URLs need correcting. Windows backend (srt-sandbox user, WFP, ACEs) still documented |
| `node:sqlite` works with FTS5 on Windows, Node 24.19.0 (LTS "Krypton") | Strong evidence for `node:sqlite` over `better-sqlite3` (removes one native module from packaging). Still verify macOS/Linux |
| `node-pty` 1.1.0 ships `prebuilds/` | Reduces Windows build-tool risk for PTY |
| Ink is **8.0.0**, Zod **4.6.7**, Vitest **5.1.2**, Hono **4.13.23**, better-sqlite3 **13.2.0** | Docs name no versions; register in DEPENDENCY_REGISTER and pin at P1-01 |
| Local machine: Node 24.19.0, npm 11.17.0, git 2.54.0; **no pnpm, no Rust/cargo, no Bun** | Install pnpm (Corepack) before P1-01; install Rust + MSVC build tools before P0-04 |

---

## 5. Contradictions and inconsistencies between documents

Each item is listed with a recommendation. None has been resolved in the source documents.

| ID | Contradiction | Where | Recommendation |
|---|---|---|---|
| C-01 | Doc 1 header says **"Status: Proposed for build"**; ADRs say **Accepted**; Cedric states the architecture is agreed | Doc 1 line 3 vs Doc 7 | Treat as agreed; change Doc 1 status to "Accepted (v2)" once Cedric approves (OD-01) |
| C-02 | **v1 profile set**: Doc 1 §10 and Doc 7 final answer say v1 = `general, coder, roblox-studio`; Doc 1 §4.5 says "v1 profiles: general, coder, roblox-studio, godot, blender"; P3-02 ships all five | Doc 1 §4.5 vs §10 | Keep §10 (three profiles for v1). `godot` and `blender` ship as profiles in Phase 3 but are not v1 acceptance items (OD-04) |
| C-03 | **Curator scope**: Doc 1 §10 defers "curator automation beyond stale flags"; Phase 5 P5-07 builds ref-staleness, archive recommendations, snapshots, ledger, rollback | Doc 1 §10 vs Doc 6 P5-07 | Not blocking (Phase 5 is after v1 core). Mark P5-07's archive/rollback parts as post-v1 or amend §10 |
| C-04 | **Profile permission vocabulary**: Doc 4 §6.1 defines tiers with values `allow/ask/deny`; Doc 3 §7 YAML uses `worktree-only`, `ask-unknown`, `allowlist`, and a `liveApps` key not in the tier list (`live-app`) | Doc 3 §7 vs Doc 4 §6.1 | Define composite values as named presets that compile to allow/ask/deny rules plus scopes; rename `liveApps` → `live-app` or document the mapping (OD-05) |
| C-05 | **Spend grants in Phase 1**: P1-06 gate v1 includes `paid_approved` eligibility; grants can only be created via local-confirm (Doc 4 §3.4, §5.2), which is P2-06 | Doc 6 P1-06 vs P2-06 | Phase 1 ships `local` and `verified_free` only; `paid_approved` code path exists but no grant can be created until P2-06; S-08 moves to Phase 2 (OD-06) |
| C-06 | **MCP host**: Doc 3 §5 passes `mcpServers` into the runtime session (worker); P3-06 builds the MCP manager in `apps/engine/src/mcp`; P0-10 tests Studio MCP "from a worker" | Doc 3 §5 vs Doc 6 P3-06/P0-10 | Decide one host (OD-08). Recommendation: engine-owned MCP manager, tools exposed to workers through `ToolHost`, so permissions, locks and audit stay in one place |
| C-07 | **File tool confinement**: Doc 3 §5.1 replaces only `bash`; P1-10 routes read/edit/write/grep/glob via `ToolHost`; Doc 4 §6.3 claims writes are confined to the worktree | Doc 3 §5.1 vs Doc 6 P1-10 vs Doc 4 §6.3 | Exclude all Pi built-in tools; every tool goes through `ToolHost`; non-shell tools enforce path scope in code; shell goes through the sandbox (OD-09) |
| C-08 | **Gate inbound formats**: Doc 4 §3.1 exposes OpenAI Chat, OpenAI Responses, Anthropic and Gemini formats to workers; Doc 1 §6 says gate-owned adapters for those formats outbound | Doc 4 §3.1 | v1 inbound = OpenAI Chat Completions only (what `registerProvider` targets); outbound adapters per provider. Add other inbound formats only when a runtime needs them (OD-07) |
| C-09 | **Data root paths**: `~/.infaix/…` for db, policy, skills, quarantine, curator; `%LOCALAPPDATA%\Infaix\run` for the Windows discovery file only; Brain vault at `~/InfaixBrain/` | Doc 1 §4.1, Doc 3 §2.1/§4/§12, Doc 4 §7, Doc 5 §2/§6 | One `platform.paths` rule: config/data/run/cache roots per OS (Windows `%LOCALAPPDATA%\Infaix\…`, macOS `~/Library/Application Support/Infaix`, Linux XDG), `INFAIX_HOME` override; vault stays user-visible at `~/InfaixBrain` (OD-03) |
| C-10 | **Document location**: README suggests `infaixcode/docs/architecture/`; files live in `InfaixCode-Architecture-v2/InfaixCode-docs/`; Phase 0 deliverables go in `docs/`; the cross-cutting rule says "Read `docs/` first" | README vs actual tree vs Doc 6 rules | Move the eight files to `docs/architecture/` with `git mv` **after** the baseline commit, so history shows the move (OD-02). Not done in this audit |
| C-11 | **Phase 0 exit** says "Docs 1–5 are updated", but most POC-dependent decisions live in Doc 7 | Doc 6 Phase 0 exit | Exit criterion should read "Docs 1–5 and ADRs in Doc 7 updated" |
| C-12 | **Sandbox-runtime repository URL** is `anthropic-experimental/sandbox-runtime` in Docs 2/4; the npm package now points to `anthropics/sandbox-runtime` | Doc 2 §6, Doc 2 sources | Correct the URL in a doc-maintenance pass |
| C-13 | **Pi version** cited as 1.5.2 in Doc 2; current is 1.8.0 | Doc 2 §2 | Pin the version chosen in P0-01 and record it in Doc 7 ADR-002 |
| C-14 | **Cedric's Phase 0 priorities vs roadmap Phase 0**: the request prioritises concurrent sessions, spend-gate retries/subagents, worktree isolation and memory retrieval; the roadmap's P0 list has no worktree experiment, no explicit concurrency or retry/subagent spend test, and no memory retrieval test beyond FTS5 availability | Request vs Doc 6 Phase 0 | `PHASE_0_VALIDATION.md` keeps P0-01…P0-12 and adds P0-13…P0-16 to cover the gap. Not a contradiction in the repo, but a scope gap |

---

## 6. Technical risks

| ID | Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|---|
| R-01 | Pi SDK churn (weekly minors) breaks the adapter | High | High | Exact pin; contract tests vs fake + Pi; upgrade only through the contract suite; `pi-ai`/own-loop contingency is real, not theoretical |
| R-02 | Windows sandbox alpha breaks required toolchains (Schannel TLS: curl.exe, .NET HttpClient, winget; git with Schannel) | High | High | P0-05 early; guarded mode fallback (ADR-008) with honest UI labelling; consider `git -c http.sslBackend=openssl` inside the sandbox |
| R-03 | Spend leakage via runtime-internal calls (Pi retries, auto-compaction, tool-search/code-mode extensions) or double retries | Medium | High | Every call goes through the gate with route token + idempotency key; disable Pi retries or gate retries (one layer only); count compaction against budgets; P0-15 |
| R-04 | Orphaned processes on Windows (no Job Object API in Node) | Medium | Medium | Native helper or addon for Job Objects (D-21); `taskkill /T /F` fallback; process registry + reaper at startup; P0-01's 50-cycle test |
| R-05 | Packaging native modules (keyring, node-pty, sqlite if `better-sqlite3`, `@parcel/watcher`) inside Tauri with a bundled Node runtime across 3 OSes | Medium | Medium | Prefer `node:sqlite`; prebuilt binaries only; P0-04 |
| R-06 | Gate scope creep (four inbound wire formats + N outbound adapters) | Medium | Medium | v1 inbound = OpenAI Chat only (OD-07) |
| R-07 | Same-user credential store readable by worker process (worker itself is not sandboxed; only commands are) | Medium | High | Worker env scrubbed; worker never calls keyring; all tool I/O via engine `ToolHost`; on Windows guarded mode this guarantee is explicitly "no" (Doc 4 §6.3) |
| R-08 | Free-tier rate limits slow Phase 0 and evals (OpenRouter free 20 rpm, 50/day without credits) | High | Low | Ollama local model for most spikes; fixtures for adapter tests |
| R-09 | `sandbox-runtime` pre-1.0 API change | Medium | Medium | Wrap behind `packages/security` sandbox interface; pin |
| R-10 | Single developer + parallel agents corrupt shared foundations | Medium | High | Single-writer rules in IMPLEMENTATION_PLAN §3 |
| R-11 | Tauri webview SSE / CSP issues (issue #15134 family) | Low | Medium | P0-04 / P0-09 include SSE through the Tauri webview |
| R-12 | models.dev licence unknown | Low | Low | Fetch at runtime, never redistribute in installers (ADR-014) |

---

## 7. Dependencies to install or evaluate
Full table in `DEPENDENCY_REGISTER.md`. Install before Phase 0 spikes: **pnpm** (via `corepack enable`), **Rust stable + MSVC build tools** (Tauri, P0-04), **Ollama** with one small tool-calling model (free, local spikes). Evaluate in Phase 0: Pi 1.8.0, sandbox-runtime 0.0.83, `node:sqlite` vs better-sqlite3, pi-tui vs Ink, `@napi-rs/keyring` on headless Linux, a Windows Job Object helper.

---

## 8. Repository preparation

### 8.1 Git
- Git is **not initialised**. There are no uncommitted changes because there is no repository.
- **Recommendation: yes, create a clean baseline commit before any implementation**, containing exactly the existing eight architecture files plus these five audit documents, so every later change (including the doc move in OD-02) is diffable. This audit did not run `git init` or commit; that waits for Cedric's approval.
- Proposed baseline steps (for approval, not executed):
  1. `git init -b main` in `D:\Infaix\Infaix-Projects\InfaixCode`.
  2. Add `.gitattributes` (`* text=auto eol=lf`, binary rules) and a minimal `.gitignore` (`node_modules/`, `dist/`, `target/`, `.turbo/`, `spikes/**/node_modules`, `*.db`, `*.db-wal`, `*.db-shm`, `.env*`).
  3. Commit 1: `docs: import architecture v2 and Phase 0 audit` (no file moves).
  4. Commit 2 (only if OD-02 approved): `docs: move architecture v2 into docs/architecture` via `git mv`.
  5. `git config core.longpaths true` (Windows).
- Remote (GitHub) creation is a separate decision for Cedric.

### 8.2 Recommended initial structure (target after P1-01)
Follows Doc 3 §1 exactly, with the additions marked `+`.

```text
InfaixCode/                         repo root (this folder)
├── AGENTS.md                     + agent rules: read docs/, single-writer, ticket IDs (CLAUDE.md may point to it)
├── README.md                     + short project readme
├── package.json · pnpm-workspace.yaml · turbo.json · tsconfig.base.json
├── .nvmrc (24) · .gitattributes · .gitignore · .editorconfig · .dependency-cruiser.cjs
├── .github/workflows/ci.yml        Windows / macOS arm64 / Linux matrix
├── apps/   engine · gate · worker · cli · desktop
├── packages/ contracts · platform · store · security · models · runtime · orchestrator
│             brain · skills · profiles · learning · client · ui
├── profiles/ · skills/ · evals/ · scripts/
├── spikes/                       + Phase 0 throwaway experiments, one folder per P0 ticket (Doc 6 already names it)
└── docs/
    ├── REPO_AUDIT.md · IMPLEMENTATION_PLAN.md · PHASE_0_VALIDATION.md
    ├── DEPENDENCY_REGISTER.md · OPEN_DECISIONS.md
    ├── architecture/             + the eight v2 files, moved with git mv (OD-02)
    └── spikes/                   + one result note per P0 ticket (P0-01.md …)
```

Nothing in this layout requires deleting or renaming existing content except the optional, approved move in OD-02. Until then, `InfaixCode-Architecture-v2/InfaixCode-docs/` stays where it is and remains authoritative.
