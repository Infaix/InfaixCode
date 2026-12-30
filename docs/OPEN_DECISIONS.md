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

### OD-17 — Phase 1–3 code was built before the Phase 0 exit
- **Issue:** the plan gates Phase 1 on M0-06 (Phase 0 exit). On 2026-12-16/17, at Cedric's request to "continue the code", P1-01…P1-15, P2-08…P2-11, P3-09 and P3-10 were built while P0-01, P0-07 and Waves B–D are still open. Spike results may now contradict code that already exists.
- **Options:** (a) keep the code; run the remaining spikes as validation of it and change the code where a spike disagrees; (b) freeze feature work until Phase 0 exits, then reconcile; (c) treat the code as a prototype and rebuild per plan.
- **Recommendation:** (a) — the code has 457 passing tests incl. real-process e2e; record each spike-vs-code conflict as its own OD at M0-06.
- **Blocks:** M0-06 wording; whether new feature tickets may start before Phase 0 exits. **Status:** open — Cedric decides.

### OD-18 — Build tooling and package boundaries differ from P1-01
- **Issue:** P1-01 specifies a pnpm workspace, turbo, `tsconfig` strict, dependency-cruiser, lint and 3-OS CI. The code uses one root `package.json` with `imports` aliases (`#contracts`, `#platform`, `#store`, `#security`, `#runtime`, `#gate`), runs TypeScript through Node's type stripping and has zero npm dependencies. There is **no typecheck, lint, depcruise or CI**, so types are never checked. Boundary drift found: the CLI imports `#platform`; the worker imports `#store` (`writeBlob`); the typed client lives in `apps/cli/src/client.ts`, not `packages/client`.
- **Options:** (a) do P1-01 as planned (needs pnpm + dev deps: TypeScript, dependency-cruiser, a linter) and fix the type errors it will surface; (b) keep zero-dep, add only `typescript` as a dev dependency for `tsc --noEmit` plus a small script enforcing import direction; (c) keep as is.
- **Recommendation:** (b) now (smallest change that makes types and boundaries checked), (a) when packaging (Phase 7) needs workspaces. Either way, add CI.
- **Blocks:** reliable refactoring; AGENTS.md §4 "CI-equivalent checks". **Status:** open — needs Cedric (installs).

### OD-19 — Agent runtime is an own loop, not the Pi SDK
- **Issue:** ADR-002 (POC-gated, P0-01 not run) and P1-08 specify the Pi SDK behind an `AgentRuntime` interface with a fake-runtime contract suite. The code has its own OpenAI-Chat-compatible loop (`packages/runtime/src/loop.ts`) calling the gate, i.e. close to the optional P7-09 contingency; there is no `AgentRuntime` interface and no contract suite.
- **Options:** (a) keep the own loop and formally adopt P7-09 as the v1 runtime; (b) run P0-01 and switch to Pi behind an `AgentRuntime` interface; (c) introduce the `AgentRuntime` interface now with the own loop as the first implementation, decide Pi after P0-01.
- **Recommendation:** (c) — the interface costs little and keeps ADR-002 open honestly.
- **Blocks:** P1-08 acceptance, ADR-002, P0-01 scope. **Status:** open.

### OD-20 — Schemas are hand-written validators, not Zod 4
- **Issue:** CONVENTIONS and Doc 03 say Zod 4 in `packages/contracts`; the code validates by hand (settings, subagent/command frontmatter, API bodies) because no dependencies are installed.
- **Options:** (a) adopt Zod 4 together with OD-18; (b) keep hand-written validation and amend CONVENTIONS.
- **Recommendation:** decide together with OD-18; until then keep validating at every trust boundary by hand.
- **Blocks:** P1-02 acceptance (generated client/OpenAPI). **Status:** open.

### OD-21 — No sandbox: bash runs unsandboxed after approval; bypass disabled
- **Issue:** P1-09 expects sandbox-runtime or a defined guarded mode (Doc 04). No sandbox exists; `bash` runs in the project directory after a per-call approval (or automatically in `accept-edits` only for file edits, never for bash). HF-09 allows `bypass` only inside the sandbox, so the engine refuses `bypass` everywhere (`sandboxAvailable()` returns false in `apps/engine/src/harness.ts`).
- **Options:** (a) run P0-05 (Windows) / P0-03 (macOS/Linux) and wire sandbox-runtime; (b) define "guarded mode" formally in Doc 04 as the v1 posture (approval per shell call, hardline blocklist, worktree containment for file tools) and keep bypass off.
- **Recommendation:** (b) for now, written into Doc 04 at M0-06; (a) before bypass is ever enabled.
- **Blocks:** HF-09 bypass, P1-09 acceptance. **Status:** open.

### OD-22 — Provider keys are stored in a file, not the OS keyring
- **Issue:** AGENTS.md rule 4 and Doc 04 say provider keys are read only by the gate, from the OS keyring. `packages/platform/src/secrets.ts` stores them in `<data>/secrets.json` with mode 0600, which is advisory on Windows (any process running as the user can read it). Only the gate reads it (gate-only holds), but at-rest protection is weaker than specified. P0-06 verified `@napi-rs/keyring@2.1.2` works on Windows.
- **Options:** (a) switch to `@napi-rs/keyring` (exact pin, OD-13) with the file as an explicit, warned fallback for headless Linux; (b) keep the file and amend Doc 04.
- **Recommendation:** (a), together with the OD-18 dependency decision; security-reviewed (prompt C) as a credentials change.
- **Update 2026-12-26:** Cedric asked for keys to be stored securely. On Windows `secrets.json` now holds values encrypted with DPAPI for the signed-in account (Windows PowerShell, values through stdin), no new dependency. Programs running as the same user can still ask Windows to decrypt them. macOS and Linux still use the 0600 file.
- **Blocks:** Doc 04 compliance for P1-06; any real provider key use. **Status:** open for macOS and Linux.

### OD-23 — ADR-018 (Experiential Labs excluded) is stale
- **Issue:** ADR-018 decided Experiential Labs has no public inference API, so keep a disabled adapter slot. As of 2026-12-19 they ship an OpenAI-compatible API at `https://api.experientiallabs.ai/v1` (keys `xpl_`, `GET /v1/models`, `POST /v1/chat/completions`; docs: https://docs.experientiallabs.ai/docs/quickstart). P2-07 (web) added a native `experiential` adapter and a paste-key card. Architecture Docs 01–07 were not edited (single-writer / AGENTS.md rule 10).
- **Options:** (a) supersede ADR-018 at M0-06 and document Experiential as a first-class provider; (b) keep ADR-018 and treat the adapter as experimental-only.
- **Recommendation:** (a). The code path is already experimental-badged in the UI.
- **Blocks:** nothing technically. **Status:** recommended.

### OD-24 — Clients are Rust; engine, gate and worker stay Node
- **Issue:** CLIENTS_SPEC and P2-01/P2-03 plan a pi-tui CLI and a Tauri + React desktop. Cedric asked (2026-12-20) to finish the desktop app and CLI and to put the clients in Rust where possible. The working engine, spend gate, worker and 482-test suite are Node 24. Rewriting those in Rust would put spend safety and the only automated check at risk.
- **Options:** (a) keep engine/gate/worker in Node; ship a Rust CLI/TUI (`apps/cli-rs`) and a Rust Tauri shell (`apps/desktop`) that attach over HTTP+SSE, leaving the Node CLI in place for existing tests; (b) follow the plan literally (pi-tui + React) and defer Rust clients; (c) rewrite the whole stack in Rust.
- **Recommendation:** (a). Matches DeepSeek Harness / OpenCode (one local host, many clients) and Cedric's current instruction. Record P2-01 as ratatui rather than pi-tui until Cedric decides otherwise.
- **Blocks:** P2-01 card wording; P2-13 React design system if desktop stays a webview of the engine UI. **Status:** recommended.

### OD-25 — Human-editable API keys file lives in a visible folder
- **Issue:** Doc 04 and AGENTS.md rule 4 say provider keys live in the OS keyring, read only by the gate. OD-22 already records the 0600 `secrets.json` fallback under the hidden data home (`~/.infaix` or `INFAIX_HOME`). Cedric could not find that path and asked (2026-12-21) for a Notepad-editable keys folder, plus paste-in-app. The code now also reads and writes `%USERPROFILE%\InfaixCode\api-keys.env` (or `$INFAIX_HOME/keys/api-keys.env` when isolated). The gate still owns the values; the engine and UI only see the path and whether a kind has a key.
- **Options:** (a) keep the visible keys file as the human-editable source, with paste-in-app writing the same file; (b) drop the visible file and teach Cedric the hidden `secrets.json` path; (c) move to the OS keyring and keep a visible export.
- **Recommendation:** (a) until the keyring lands. File mode 0600 is still advisory on Windows.
- **Update 2026-12-26:** on Windows the file is now a way in, not the store: a key saved in the app is encrypted, and "Read it again" takes over what was typed in the file and empties the line.
- **Blocks:** FU-01 credentials review must cover the keys file. **Status:** recommended.

### OD-26 — Native desktop client in GPUI with Chat · Dev · Cowork tabs
- **Issue:** CLIENTS_SPEC §2 plans a Tauri 2 + React desktop; today `apps/desktop` is a Tauri shell around the engine web UI (P2-03, OD-24). Cedric asked (2026-12-21) for a native Rust app with three tabs: Chat, Dev (Cursor-style editor that shows every agent step) and Cowork (persistent AI swarms in isolated boxes). Spec: `docs/NATIVE_APP_SPEC.md`.
- **Options:** (a) new `apps/desktop-gpui` client on the unchanged Node engine (OD-24 holds), Tauri shell kept until the Chat and Dev tabs pass (NA-03, NA-05); (b) keep Tauri and build the three tabs in the web UI; (c) move the engine core to Rust along with the client.
- **Recommendation:** (a), gated on the NA-01 GPUI-on-Windows spike. If NA-01 fails, fall back to (b) with the same tab design.
- **Decision:** option (a). Approved by Cedric 2026-12-21 after NA-01 (window, 10k-line list at 165 fps pass; IME and high-DPI still to check by hand). Same choice as OD-28.
- **Blocks:** NA-02…NA-10; P2-04/P2-05/P2-13 wording. **Status:** decided.

### OD-28 — The desktop app is Rust; the terminal stays a separate client; mix languages where that is easier
- **Issue:** Cedric (2026-12-21) said the app is made in Rust, that other languages are allowed where they are easier, and that the terminal stays separate. OD-24 keeps the engine, gate, and worker in Node. OD-26 recommends a GPUI client on that Node core. A full Rust rewrite of the gate would put the spend boundary and the 488-test suite at risk.
- **Decision (Cedric, this session):** the desktop product is a Rust GPUI app (`apps/desktop-gpui`) with Chat, Dev, and Cowork. The terminal client remains `apps/cli-rs` and is not folded into the window. The Dev tab may host its own user terminal pane; the agent does not type into it. Node stays for the engine, gate, and worker. Language servers, MCP tools, and later Deno or Wasmtime skills may be other languages. This adopts OD-26 option (a) and rejects a wholesale rewrite (option c) for this phase.
- **Follow-up:** Tauri shell stays until Chat and Dev are usable. Boxes stay OD-27.
- **Status:** decided.

### OD-27 — Sandbox backend for Cowork boxes
- **Issue:** Cowork gives each Dot its own isolated box (NATIVE_APP_SPEC §7). OD-21 records that no sandbox exists today and bypass is disabled. Windows is the first-class platform; most microVM runtimes need KVM or Hypervisor.framework.
- **Options:** (a) microsandbox first (native Windows via WHP, macOS, Linux), BoxLite second (macOS/Linux, Windows via WSL2), `none` fallback with a "not isolated" banner and approvals on; (b) Docker containers; (c) worktrees only, no isolation.
- **Recommendation:** (a). Box manager as a separate Rust binary `apps/boxd`; no provider keys inside a box; network default deny. Bypass stays disabled outside a box (OD-21 unchanged for normal sessions).
- **Blocks:** NA-08 (security review required). **Status:** recommended.

### OD-29 — Updates come from the git remote and are built on the user's computer
- **Issue:** Cedric (2026-12-22) asked for an update button that syncs the app with the repo without deleting user data. There are no signed releases yet.
- **What was built:** `apps/updater` fetches, fast-forwards and runs `cargo build --locked`. It trusts whatever the configured remote branch holds, so anyone who can push there can run code on every updated computer. Data is backed up first, keys are not copied.
- **Options:** (a) keep this for a one-person project; (b) only accept signed commits or tags; (c) signed release downloads (needs code signing for Windows and a Mac).
- **Recommendation:** (a) now, (c) before anyone else uses the app. **Status:** open.
- **Built since (2026-12-25), after Cedric asked for an installable app:** (c) for Windows. Installed copies take only releases signed with an Ed25519 update key (`apps/updater/src/release.ts`, `docs/RELEASING.md`). Checkouts still use (a). Cedric makes and keeps the key; a Windows certificate is optional and missing.

### OD-30 — Tool servers (MCP) run outside a sandbox
- **Issue:** Cedric asked for Playwright and other tools. A tool server is a program that runs with the user's rights; there is no sandbox (OD-21, OD-27).
- **What was built:** off until turned on, only the user can add one, the version of Playwright is fixed, provider keys are removed from its environment, every call asks unless the user turns that off per server, none in plan mode or for subagents. A server the user adds can still read files the user can read.
- **Recommendation:** keep, and move servers into the box once OD-27 is decided. **Status:** open.

### OD-31 — Team flows are our own, not Flowise
- **Issue:** Cedric named Flowise and Rakazo for Cowork. Flowise's owners archived the project, and it is a separate Node server with its own database.
- **What was built:** teammates and flows in the engine (`apps/engine/src/team.ts`) with the ideas of both and none of their code. The goal loop stays as a second view.
- **Recommendation:** keep. **Status:** open.

### OD-32 — Extensions are data, not VS Code programs
- **Issue:** Cedric (2026-12-23) asked for extensions and plugins like VS Code. Those extensions are JavaScript programs written for VS Code's own API and run with the user's rights. Microsoft's marketplace may only be used by Microsoft's products.
- **What was built:** colour themes and snippets from Open VSX, read as data (`apps/engine/src/extensions.ts`). Agent tools from the MCP registry, added switched off and asking before every use. Nothing inside a VS Code extension runs.
- **Options:** (a) keep; (b) an extension API of our own in a sandbox (WebAssembly, as Zed does), after OD-27; (c) VS Code's extension host, which means shipping Electron-like machinery beside the Rust app.
- **Recommendation:** (a) now, (b) later. **Status:** open.

### OD-33 — Void and Zed are the models for the editor, not its code base
- **Issue:** Cedric (2026-12-23) asked for Void as editor and swarm base, Zed as text editor and Cursor's layout, with our own harness. Zed's editor is GPL: using its code would put InfaixCode under the GPL. Void's editor (Apache-2.0, now in `void-legacy`) is TypeScript inside VS Code; its current app (MIT) is Electron and React. Cursor is closed source.
- **What was built:** their behaviour, written anew in our Rust editor and engine: changes kept or undone one by one, "@" context, agents in worktrees of their own (Void); folding, references, rename (Zed); the arrangement of the window (Cursor). No code was copied from any of them.
- **Options:** (a) keep; (b) accept the GPL and build on Zed's crates; (c) leave Rust and build on Void.
- **Recommendation:** (a). **Status:** open.

### OD-34 — A plan the user confirmed counts as covered
- **Issue:** ADR-013 allows only `local`, `verified_free`, `promo_verified` and `paid_approved` models. OpenCode Go is a monthly plan and NVIDIA's free access has no price list, so the gate refuses both, also with a working key.
- **Decision (Cedric, 2026-12-24):** a fifth kind, `plan`. The user turns it on per provider, for `opencode-go` and `nvidia` only, at the provider's own address. Such a request counts as $0, its tokens are still counted, and a model sync never turns it on. NVIDIA stays at 40 requests a minute (ADR-019). Pay-per-use models stay refused, and an automatic change of model never reaches one.
- **Known limit:** OpenCode's own "Use balance" charges after the plan's limit, and the app cannot see it. The setting says to leave it off.
- **Design:** `docs/superpowers/specs/2026-12-24-model-switching-design.md`. **Status:** decided.

### OD-35 — Project notes and suggested skills before the Brain
- **Issue:** Cedric (2026-12-24) asked for project memory he approves and for skills the agent suggests. The plan has the Brain in Phase 5 and the skills guard in Phase 6.
- **What was built:** a short list of notes per project (3,000 characters at most) in `~/.infaix/memory`, sent with every message of that project, and skills saved to `~/.infaix/skills`. The agent can only propose; nothing is used before the user says yes. Keys and hidden characters are refused.
- **Known limit:** without a sandbox (OD-21, OD-27), an agent that may run shell commands could write these files itself.
- **Options:** (a) keep as the first step and let the Brain take the notes over; (b) replace it when Phase 5 starts.
- **Recommendation:** (a). **Status:** open.

### OD-36 — What happens when a guard hook fails
- **Issue:** a `PreToolUse` or `UserPromptSubmit` hook blocks with exit 2 or a "block" answer. HF-07 does not say what happens when the hook itself times out, crashes or ends with another code. Until now the tool then ran. A reviewer (2026-12-25) rated that high, because a broken guard protects nothing.
- **Options:** (a) keep it: a broken hook never stops your work, as in Claude Code; (b) block: safer, but one broken hook stops every tool until it is fixed; (c) block, with a setting per hook to let it pass.
- **What was built (2026-12-25):** (c). A guard that fails now blocks, also with exit code 1, and `"onFailure": "allow"` in the hook lets it pass. Hooks written for the old behaviour may need that line.
- **Recommendation:** keep (c). **Status:** open, built as recommended.

### OD-37 — A sandbox for agent commands
- **Issue:** Cedric (2026-12-25) asked for the sandbox of DeepSeek Harness and Hermes. OD-21 left it out, OD-27 plans whole boxes (microsandbox, BoxLite) for Cowork. Those need a download and virtualisation.
- **What was built:** a fence of the operating system around single commands, off until turned on. Inside it commands run without asking; `outside: true` asks as before. It does not unlock bypass mode, which stays disabled. Changes to `.infaix`, Git's hooks and settings and other agents' settings are undone after each command; what was there is kept beside the temp folder. One sandboxed command at a time per project.
- **Limits on Windows:** reads of other files, the network and logins that Windows keeps for you stay open. A disk without permissions (FAT32, exFAT) cannot be fenced, so a project there keeps asking, and commands elsewhere can still write to that disk. The project folder and the folders with keys keep a mark that programs of low integrity respect; turning the sandbox off takes it off the projects. A project that contains the running InfaixCode is refused. Installing Git hooks (husky) is undone, so that has to run outside. Code an agent wrote still runs unfenced when you build the project yourself, or when the editor's own language server does. The checks for agents use servers without build scripts, macros or a compiler from the project.
- **Limits elsewhere:** the plans for macOS and Linux have tests for their rules, but never ran.
- **Options:** (a) keep it off by default; (b) on by default for trusted projects; (c) wait for OD-27.
- **Recommendation:** (a) now, (b) after some weeks of real use. **Status:** open.

### OD-38 — Other agents inside InfaixCode
- **Issue:** Cedric chose "both" on 2026-12-24 and asked for Claude Code, Codex and others in the same list on 2026-12-25. They have their own logins, costs and rules.
- **What was built:** InfaixCode starts the program that is already installed and talks to it. It never sees a login, passes no key on, and offers no sign-in. Off until turned on per agent. Their questions go through our rules and our question box. In a folder that is not trusted, Claude Code and OpenCode ignore the project's own settings.
- **Known limits:** our spending caps cannot stop them. Rules in their own settings can let steps through without a question. Undo covers the files they name before a change.
- **Terms:** Anthropic does not allow other products to offer Claude login or its plan limits without approval. Starting your own Claude Code for yourself is not clearly covered either way, so it has to be settled before friends or the public get this part.
- **Options:** (a) keep for own use; (b) leave Claude Code out until Anthropic answers; (c) only API keys for Claude.
- **Recommendation:** (a) now, (b) before the first release to others. **Status:** open.

---

### OD-44 — Chats that go on by themselves after a limit
- **Issue:** the design for model switching left waiting overnight for later. Cedric asked on 2026-12-27 to expand the app.
- **What was built:** when no model can be asked, a button lets the chat wait; a setting does it for every chat (off by default). It keeps the permission mode, the trust of the folder and all spending caps, stops with Stop or a new message, and gives up after 12 tries or two days. A cap of the user is never waited for.
- **Risk:** work goes on while nobody looks. An action that needs a yes still waits for one.
- **Options:** (a) keep as built; (b) only by button, no setting; (c) also on by default.
- **Recommendation:** (a). **Status:** open.

---

### OD-43 — Newer skills from GitHub at every start
- **Issue:** Cedric asked on 2026-12-27 for the app to update the Infaix skills and to sync them on launch.
- **What was built:** when an app or the command line connects, at most every half hour, the engine asks GitHub for the newest commit of `Infaix/Skills` and takes its text (`SKILL.md`, guides, licences, search words) into `~/.infaix/extensions/infaix-skills`. Scripts and quarantine stay out. A version with hidden characters, or one that is not complete, is refused and the old one stays. On by default, with a switch in Settings, Skills.
- **Risk:** who can push to `Infaix/Skills` changes what agents are told on every computer that runs InfaixCode, within half an hour and without a review. The router skill is even part of every message. Skills get no rights of their own, so an agent still asks as before. Protect that repository like this one: two-factor login and a protected main branch.
- **Options:** (a) keep as built; (b) take only tagged versions of Infaix/Skills; (c) ask before each new version.
- **Recommendation:** (a) now, (b) before the public gets it. **Status:** open.

---

### OD-42 — Shared model choices, and the mouse in the command line
- **Issue:** Cedric asked on 2026-12-26 for the command line to share its models with the app and to have clickable lists.
- **What was built:** favourites and recent models live in the engine's settings (`GET/POST /v1/models/mine`). Each app adds what it knew before, once. The command line takes the mouse while it is open, so marking text needs Shift or `/mouse off`. A click never answers a request for permission.
- **Options:** (a) keep as built; (b) leave the mouse off until `/mouse on`.
- **Recommendation:** (a). **Status:** open.

---

### OD-41 — Counting other tools, and prices from a public list
- **Issue:** Cedric asked on 2026-12-26 to track the use of all coding tools, with TokenTracker (MIT) as the reference for ideas. No code was taken.
- **What was built:** readers for Claude Code, Codex, OpenCode and Gemini CLI, off until the user agrees. They keep counts, model names, skill names and times in `stats/usage.db`, never text or file contents. Prices come from LiteLLM's public JSON on GitHub, at most once a day while Stats is used, and can be replaced per model.
- **Known limits:** Cursor keeps its counts online; Antigravity's format is not read; Grok saves no split into input and output. Prices leave out discounts and the higher prices of very long requests. Gemini CLI was only tested with made-up files.
- **Options:** (a) keep as built; (b) ship a price list with each release instead of fetching it.
- **Recommendation:** (a). **Status:** open.

---

### OD-40 — Speech engine and dictation in every program
- **Issue:** Cedric asked on 2026-12-26 for better voice input with a choice of models, usable in the whole computer, with Handy as the example.
- **What was built:** the engine Handy uses (transcribe.cpp, MIT), as a download of 18 MB on request, and four models to choose from. Everything runs on the computer. Dictation is a background process of the desktop app with a shortcut and a small bar; it types into the program in front. Windows only, off until turned on.
- **Known limits:** Windows does not let it type into programs that run as administrator; the text is then on the clipboard. macOS and Linux need another way to type and a permission, and have voice input only inside InfaixCode.
- **Options:** (a) keep as built; (b) put the engine into the installer (18 MB more, no download); (c) leave dictation to Handy.
- **Recommendation:** (a). **Status:** open.

---

### OD-39 — The repository has no licence
- **Issue:** the repository is public and v1.0.0 can be installed by anybody, but there is no `LICENSE` file, so nobody is told what they may do with InfaixCode. The Rust packages, Node, the fonts, ECC and the skills inside the installer all allow shipping it; their texts are in `licenses\` of the program folder.
- **Options:** (a) an open licence such as MIT or Apache-2.0; (b) a licence that lets people use it but not sell or change it; (c) no licence, and keep releases to people Cedric knows.
- **Recommendation:** decide before the first public release. The installer shows the file as soon as it is there. **Status:** decided by Cedric on 2026-12-30: (a), MIT, from version 1.0.1.
