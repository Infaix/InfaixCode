# InfaixCode — Open Decisions

Date: 2026-12-07 · Source: Phase 0 audit ([REPO_AUDIT.md](REPO_AUDIT.md))

Two kinds of entries:
- **POC-gated** decisions already recorded in the architecture (ADR "pending POC" and the Doc 7 open-decisions table). They are settled by a Phase 0 experiment.
- **Audit-raised** decisions (OD-xx): gaps or contradictions found in the documents. Each has a recommendation; none has been applied to the source documents. Cedric decides.

Status values: `open` · `recommended` (audit has a recommendation, awaiting Cedric) · `decided` · `superseded`.

---

## 1. POC-gated decisions (from the architecture)

| ID | Decision | Options | Default if POC passes | Settled by | Status |
|---|---|---|---|---|---|
| ADR-002 | Single-agent runtime | Pi SDK (pinned) · `pi-ai` + own loop · other SDK | Pi `@earendil-works/pi-coding-agent`, exact pin (currently 1.8.0) | P0-01 | open |
| ADR-005 | Spend gate | Custom TS gate · LiteLLM · Bifrost · OmniRoute | Custom gate | P0-02, P0-15 | open |
| ADR-006 | Client↔engine transport | HTTP+SSE (+WS for PTY) · WS everywhere · pipes | HTTP+SSE | P0-09 | open |
| ADR-007 | SQLite binding | `node:sqlite` · `better-sqlite3` | **`node:sqlite`** — FTS5 verified on Windows/Node 24.19 during the audit; confirm macOS/Linux | P0-06 | recommended |
| ADR-008 | Sandbox / Windows mode | srt on all OSes · srt mac/Linux + guarded mode on Windows | Decided by P0-05 results | P0-03, P0-05 | open |
| ADR-010 | Desktop packaging | Tauri 2 + bundled Node runtime · single-binary compiler | Tauri + bundled Node | P0-04 | open |
| ADR-011 | TUI library | pi-tui · Ink 8 · OpenTUI | pi-tui | P0-08 | open |
| ADR-019 | NVIDIA free classification | user-confirmed · API-verified | user-confirmed + 40 rpm local limit | P0-07 | open |
| D7-NODE | Node LTS major | 24.x · 22.x | **24.x** (24.19.0 "Krypton" installed; all deps accept ≥22) | P0-01 | recommended |
| D7-GODOT | Godot MCP | IvanMurzak (self-host) · hybridindie · headless CLI only | Decided by P0-11 | P0-11 | open |
| D7-LEARN | Learning significance thresholds | Doc 5 §7.2 as written · adjusted | Decided by P0-12 variance data | P0-12 | open |
| ADR-014-L | models.dev licence | redistribute · runtime fetch only | runtime fetch only until licence confirmed | Licence check (P0-07 side task) | open |

---

## 2. Audit-raised decisions

### OD-01 — Formal status of the architecture
- **Issue:** Doc 1 says "Proposed for build"; ADRs say Accepted; Cedric says agreed (C-01).
- **Recommendation:** mark Doc 1 "Accepted (v2), 2026-12-07"; keep POC-pending ADRs as they are.
- **Blocks:** nothing technically; clarity for agents. **Status:** recommended.

### OD-02 — Where the architecture documents live
- **Issue:** README suggests `docs/architecture/`; files are in `InfaixCode-Architecture-v2/InfaixCode-docs/`; agent rule says "read `docs/` first" (C-10).
- **Options:** (a) leave in place and reference it from `AGENTS.md`; (b) `git mv` to `docs/architecture/` after the baseline commit.
- **Recommendation:** (b), as a separate commit after the baseline so history records the move. Keep file names unchanged.
- **Blocks:** P1-01 (AGENTS.md references). **Status:** recommended.

### OD-03 — Per-OS data roots
- **Issue:** paths mix `~/.infaix/…` and `%LOCALAPPDATA%\Infaix\…` (C-09).
- **Recommendation:** `packages/platform` defines four roots — config, data (dbs, skills, quarantine, curator), run (discovery, lock), cache — per OS: Windows `%LOCALAPPDATA%\Infaix\{config,data,run,cache}` (consider `%APPDATA%` for config), macOS `~/Library/Application Support/Infaix/…`, Linux XDG dirs. `INFAIX_HOME` overrides all. Brain vault stays at a user-visible `~/InfaixBrain`. Docs refer to logical names (`<data>/infaix.db`).
- **Blocks:** P1-03, P1-04, P1-05. **Status:** recommended.

### OD-04 — v1 profile set
- **Issue:** three profiles (Doc 1 §10, Doc 7) vs five (Doc 1 §4.5, P3-02) (C-02).
- **Recommendation:** v1 acceptance = `general`, `coder`, `roblox-studio`. `godot` and `blender` may ship in Phase 3 but are not v1 gates.
- **Blocks:** Phase 3 scope. **Status:** recommended.

### OD-05 — Permission vocabulary in profiles
- **Issue:** tiers use allow/ask/deny; profile YAML uses `worktree-only`, `ask-unknown`, `allowlist`, `liveApps` (C-04).
- **Recommendation:** keep the readable YAML values as **presets** with a documented compile step to allow/ask/deny + scope rules in `packages/profiles`; canonical tier key is `live-app`; YAML may accept `liveApps` as an alias. Restrictive merge applies after compilation.
- **Blocks:** P1-09 (rule model), P3-01. **Status:** recommended.

### OD-06 — Paid approvals before the local-confirm flow exists
- **Issue:** P1-06 includes `paid_approved`, but grants need local confirm (P2-06) (C-05).
- **Recommendation:** Phase 1 gate supports `local` and `verified_free` end to end; `paid_approved` is implemented and unit-tested with test-only grant fixtures, but no production path can create a grant until P2-06. S-08 runs in Phase 2.
- **Blocks:** P1-06 acceptance wording. **Status:** recommended.

### OD-07 — Gate inbound wire formats in v1
- **Issue:** Doc 4 §3.1 lists four inbound formats (C-08).
- **Recommendation:** v1 inbound = OpenAI Chat Completions (streaming + usage). Outbound per-provider adapters translate. Add inbound Anthropic/Gemini/Responses only when a runtime needs them.
- **Blocks:** P0-02, P1-06. **Status:** recommended.

### OD-08 — Where MCP servers run
- **Issue:** session options pass `mcpServers` to the worker runtime; P3-06 puts the MCP manager in the engine (C-06).
- **Options:** (a) engine-owned MCP manager, MCP tools proxied to workers through `ToolHost`; (b) worker-owned via Pi `registerMcpServer`.
- **Recommendation:** (a). Permissions, `live-app` locks, platform guards and audit stay in one process; MCP servers can be launched through the sandbox wrapper. Remove `mcpServers` from `CreateSessionOptions` or make it a list of proxied tool specs. P0-10 tests via the engine path.
- **Blocks:** P1-08 interface, P0-10, P3-06. **Status:** recommended.

### OD-09 — Confinement of non-shell tools
- **Issue:** only `bash` is replaced and sandboxed in Doc 3 §5.1 (C-07).
- **Recommendation:** worker sets `excludeTools` for every Pi built-in; Infaix registers `read/edit/write/grep/glob/bash` as custom tools that call `ToolHost`. `ToolHost` enforces task `pathScope` + worktree root with realpath and symlink checks for file tools; `bash` runs through the sandbox. Add a security test: file tool asked to read `..\..\policy.yaml` or a symlink out of the worktree → denied.
- **Blocks:** P1-08, P1-09, P1-10. **Status:** recommended.

### OD-10 — Retries, idempotency and runtime-internal model calls
- **Issue:** Pi has its own retries and auto-compaction; the gate retries on the same route and expects client idempotency keys that Pi does not send.
- **Recommendation:** exactly one retry layer — disable Pi's provider retries in the adapter and let the gate retry (same route only); the adapter injects `Idempotency-Key` and route metadata through `before_provider_headers`/`before_provider_request`; compaction and any extension model calls are treated as ordinary metered requests against the same budgets. Proven in P0-15.
- **Blocks:** P1-06, P1-08. **Status:** recommended.

### OD-11 — Windows process-tree cleanup mechanism
- **Issue:** Job Objects are assumed but Node has no API for them.
- **Options:** (a) small native addon / N-API package; (b) tiny launcher helper (Rust/C) that creates a kill-on-close Job Object and spawns the worker; (c) `taskkill /T /F` + PID registry only.
- **Recommendation:** decide from P0-01 results; (b) is attractive because Tauri already brings a Rust toolchain, (c) is the minimum fallback and is needed anyway for reaping.
- **Blocks:** P1-03. **Status:** open.

### OD-12 — Baseline commit and remote
- **Issue:** no git repository exists.
- **Recommendation:** `git init -b main`, `.gitattributes`/`.gitignore`, baseline commit of current docs (REPO_AUDIT §8.1). GitHub remote and visibility are Cedric's choice.
- **Blocks:** everything after Phase 0 doc acceptance. **Status:** recommended — awaiting Cedric's approval.

### OD-13 — Exact package versions to pin
- **Issue:** docs name packages without versions; Pi has moved 1.5.2 → 1.8.0.
- **Recommendation:** record versions verified in Phase 0 in DEPENDENCY_REGISTER; pin exactly (no `^`) for Pi, sandbox-runtime, keyring, node-pty; caret allowed for dev tooling. Renovate-style upgrades only through contract + security suites.
- **Blocks:** P1-01. **Status:** recommended.

### OD-14 — Phase 0 scope additions
- **Issue:** Cedric's priority list includes concurrency, spend-gate retries/subagents, worktree isolation and memory retrieval, which the roadmap's P0 list covers only partly (C-14).
- **Recommendation:** add P0-13 (concurrent sessions), P0-14 (worktree isolation + integrator), P0-15 (spend gate under retries, compaction and parallel workers), P0-16 (memory retrieval smoke). Keep P0-10/P0-11/P0-12 but schedule them after the core ten (they gate Phase 3/6, not Phase 1).
- **Blocks:** Phase 0 plan. **Status:** recommended.

### OD-15 — Coding-agent experience features (Claude Code–style daily driver)
- **Issue:** Docs 01–07 specify engine, gate, orchestration, memory and learning, but not the everyday harness features: instruction files, settings hierarchy, slash/custom commands, user hooks, checkpoints/rewind, permission modes incl. plan mode, resume/fork, headless JSON, subagent tool, IDE bridge.
- **Decision (Cedric, 2026-12-16):** InfaixCode must be a complete Claude Code–style harness of his own. `docs/HARNESS_FEATURES.md` (HF-01…HF-16) is adopted; new tickets P1-11…P1-15, P2-08…P2-11, P3-09, P3-10, P7-08, optional P7-09. v1 includes HF-01…HF-15.
- **Follow-up:** fold HF §4 interfaces into Doc 03 and the tickets into Doc 06 at M0-06 (single writer).
- **Status:** decided.

### OD-16 — Desktop app and CLI as equal, fully specified clients
- **Issue:** Doc 01 §8–9 and Doc 03 §9–10 describe the clients only at overview level.
- **Decision (Cedric, 2026-12-16):** InfaixCode ships both a desktop app and a CLI with feature parity. `docs/CLIENTS_SPEC.md` adopted (layouts, views, keybindings, parity matrix); new tickets P2-12 (parity suite) and P2-13 (design system).
- **Follow-up:** fold into Doc 01 §8–9 and Doc 03 §9–10 at M0-06.
- **Status:** decided.
