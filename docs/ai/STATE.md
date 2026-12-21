# STATE — read first, update last

Last updated: 2026-12-21 · by: Grok (OpenCode Go keys, Hermes navy UI)

## Snapshot

New agent? Read `docs/ai/HANDOFF.md` first — it is the start-here guide (first 10 minutes, plan-vs-reality, traps, next work per phase).

- Architecture v2: complete, 8 docs, agreed by Cedric (formal "Accepted" marking pending OD-01).
- Plan: `docs/ai/PHASES.md` (every step to "harness ready"), `docs/HARNESS_FEATURES.md` (HF-01…16), `docs/CLIENTS_SPEC.md`.
- Code: engine, gate, worker, Node CLI, Rust CLI/TUI, web app, Tauri desktop shell, and a Rust GPUI desktop (`apps/desktop-gpui`) with Chat, Dev, and Cowork. The terminal client stays `apps/cli-rs`, including `infaix acp`. Built: P1-01…P1-15 (reduced form, see OD-17…OD-22), P2-01, P2-03, P2-07, P2-08…P2-11, P3-09, P3-10, NA-01…NA-06 and NA-09 in reduced form (`review`). `npm test` → 494 pass, 0 fail (Windows 11, Node 24.19.0). OpenCode Go is a paste-key provider (`OPENCODE_API_KEY`). The web app and GPUI chrome use the Hermes navy portal palette.
- Plan deviations (open, Cedric decides): OD-17 built before Phase 0 exit · OD-18 no pnpm/tsconfig/typecheck/lint/depcruise/CI, zero deps · OD-19 own agent loop instead of Pi SDK · OD-20 no Zod · OD-21 no sandbox, bypass disabled · OD-22 provider keys in a 0600 file, not the keyring · OD-23 ADR-018 (Experiential Labs) is stale — they now have a public API · OD-24 clients in Rust, engine/gate/worker stay Node · OD-25 human-editable keys file in `%USERPROFILE%\InfaixCode`.
- Spikes: Wave A on Windows — P0-06 review, P0-14 done, P0-16 partial, P0-08 partial. Not run: P0-01, P0-07, Waves B–D, cross-OS.
- Git: `main` has docs, spikes and the P1-01…P1-10 slice (`0f0f69e`). Branch **`P1-11-P3-10-harness-features`** has the HF build and two security fixes on top of `main` (`git log --oneline main..P1-11-P3-10-harness-features`), **not merged**. Remote `origin` is `https://github.com/Infaix/InfaixCode.git`.
- Machine: Windows 11, Node 24.19.0, npm 11.17.0, git 2.54.0, Ollama present (no tool-calling model pulled), Rust 1.100.1 + MSVC VS 2022 Community + WebView2. **Missing**: pnpm. No `node_modules` in the repo.
- Subagents: `sonnet`/`opus`/`fable`/default subagent models 404 in this environment (env overrides); pass `model: "haiku"` explicitly and verify every Haiku result yourself.

## Awaiting Cedric (agents must not act on these as decided)

1. Merge `P1-11-P3-10-harness-features` into `main`.
2. OD-17…OD-25 (plan deviations above).
3. OD-01 (Doc 1 "Accepted"), OD-02 (move docs to `docs/architecture/`), and the recommended OD-03…OD-10, OD-13, OD-14 (working assumptions until approved, `WORKING_DECISIONS.md`).
4. Installs (M0-04): Ollama tool-calling model (e.g. `qwen3:4b`), pnpm via corepack, Rust + MSVC build tools. Free provider keys via env vars for P0-07.
5. Phase 3 entry decisions: OD-04, OD-05, OD-08.

## Recommended next steps (in order)

1. Cedric: items 1–2 above, then 4.
2. Agents, no approval needed: the list in `docs/ai/HANDOFF.md` §6.1 (security reviews of P2-09/P3-09/P3-10; checkpoint retention; session delete; rewind vs todos; Doc 04 test IDs; P0-09 spike).
3. After installs/keys: Phase 0 steps 0.3–0.9 in `PHASES.md` (P0-01, P0-07, Waves B–C, cross-OS, M0-06 incl. OD-17…OD-22, doc move).
4. Then Phase 2 open tickets (P2-01…P2-07, P2-12, P2-13) per `HANDOFF.md` §6.2.

## Blockers / risks to keep in view

- Types are never checked (OD-18): a type error only shows when the code path runs.
- Pi SDK churns weekly (R-01) — only relevant if OD-19 moves to Pi.
- Windows sandbox is alpha (R-02): decided by P0-05; until then bypass stays off (OD-21).
- Spend leakage via runtime retries/compaction (R-03): P0-15; compaction already goes through the gate.
- Windows process-tree cleanup mechanism undecided (OD-11); code uses `taskkill /T /F`.

## Session log (newest first, append only)

### 2026-12-21 — OpenCode Go keys and Hermes navy UI (Grok)
- Did: added OpenCode Go as a featured gate provider. Key name `OPENCODE_API_KEY`. Models from `https://opencode.ai/inference/go/v1/models`. Chat at `https://opencode.ai/inference/go/openai/v1/chat/completions` with `User-Agent: InfaixCode/0.1` and `x-opencode-session`. Prices converted from USD per 1M tokens to USD per token. Chat models only. Existing keys files gain a blank `OPENCODE_API_KEY=` line and keep current values. Restyled the web app and GPUI chrome to the Hermes desktop portal navy (`#07071a`) and brand blue (`#0000f2`), reimplemented from the published Hermes tokens, not copied as their stylesheet.
- Evidence: `npm test` → 494 pass, 0 fail, including `tests/p2-opencode-go.test.ts`. Isolated browser on port 51000: Connect, Providers shows the OpenCode Go paste card, Send is brand blue. Isolated engine killed. Default `~/.infaix` `/health` stayed 200.
- Not done: no real OpenCode Go key was used, so no live model list. Paid Go models stay `unclassified` like other paid routes, so chat stays spend-denied until a grant path classifies them. Free 0/0 Go models can pass as `verified_free`. GPUI binary was not rebuilt. Full-repo graphify was not run. Credentials still need a fresh-session security review.
- Next: Cedric pastes an OpenCode Go key in Providers or in `api-keys.env`, clicks Reload keys, then picks a free Go route. Paid routes need the existing spend-grant path.

### 2026-12-21 — GPUI desktop, ACP, native architecture (Grok)
- Did: adopted OD-26 and recorded OD-28. The desktop app is Rust GPUI. The terminal client stays `apps/cli-rs`. The Node engine, gate, and worker stay. Expanded `docs/NATIVE_APP_SPEC.md` §12 with Cedric's reference repos. Finished NA-01 (`docs/spikes/NA-01.md`): GPUI 0.3.0 window, 10,000-line scroll at 165 fps, p99 8.61 ms, 0 frames over 16.7 ms, scale 1.0. IME is wired and was not typed. Built `apps/desktop-gpui` (Chat, Dev with ropey and a separate ConPTY terminal, Cowork team list). Added `infaix acp` (newline JSON-RPC, echo turns, approvals forwarded). Pins D-31…D-34.
- Evidence: `spikes\NA-01-gpui\target\release\na01-gpui-spike.exe --bench` → avg 165.0 fps. Isolated GPUI launch: `/health` 200, engine still up after the window closed, then that engine was killed. `npm test` → 489 pass, 0 fail, including the ACP echo turn. `cargo test --manifest-path apps/cli-rs/Cargo.toml` → 11 pass.
- Incident: a smoke script assigned `$home` in PowerShell, which is the user profile, and its cleanup line ran `Remove-Item` on `C:\Users\Cewet`. `C:\Users\Cewet\.cargo` was deleted. Desktop, Documents, AppData, `.gitconfig`, `.infaix`, and `InfaixCode` were still there afterwards. `.ssh` is absent; this session does not know if it existed before. Cargo and rustc were put back as proxies to the existing toolchain at `.rustup\toolchains\stable-x86_64-pc-windows-msvc\bin`. `rustup.exe` itself is not restored. The mistaken engine files under the profile (`run`, `logs`, `keys`, `infaix.db`, `gate.db`) were removed. The real `~/.infaix` engine was left running (`/health` 200).
- Not done: GPUI tray, single-instance, bound command palette, compare mode, hunk review, tree-sitter, alacritty grid, gix, LSP, real mission tables, boxes. ACP still needs a fresh-session security review. Not committed.
- Next: Cedric checks the profile (especially `.ssh` and whether `rustup` should be reinstalled). Then NA-05 hunk review, or FU-01.



### 2026-12-21 — NA-01 GPUI spike (Claude)
- Did: built `spikes/NA-01-gpui` (gpui 0.3.0 + gpui_platform 0.3.0; text input copied from gpui's Apache-2.0 `input` example; 10k-line `uniform_list`; `--bench` auto-scroll with frame timing). Grok ran the same spike in parallel and wrote `docs/spikes/NA-01.md`; Claude appended a second run, idle cost, and the accessibility gap there. NA-01 → review.
- Evidence: `cargo build --release` exit 0, no warnings, exe 13.1 MB. `--bench` → 3266 frames, 165 fps avg (165 Hz display), p99 9.08 ms, 0 frames > 16.7 ms. Idle 49 MB private, ~3.6 % of one core. UIA sees no app content. `npm test` → see below.
- Not done: IME composition (no IME installed), high-DPI (only scale 1.0 here). Cedric then approved OD-26 (2026-12-21); NA-02 is unblocked.
- Note: Grok is working in this checkout at the same time (`apps/desktop-gpui/`, `apps/cli-rs/src/acp.rs`, OD-28). Coordinate before editing those.

### 2026-12-21 — native app spec: Chat · Dev · Cowork (Claude)
- Did: wrote `docs/NATIVE_APP_SPEC.md` (proposal): GPUI desktop client with Chat, Dev (Cursor-style, shows every read/edit/command, per-hunk review) and Cowork (persistent Dot swarms with a done-check, stop rules, one microVM box per Dot) tabs, built on the Node engine and Phase 4 orchestration. Proposed tickets NA-01…NA-10 and decisions OD-26 (GPUI client) / OD-27 (box backend). Reference repos verified on GitHub (stars, licence, activity).
- Then, at Cedric's request: recorded OD-26 (GPUI client) and OD-27 (box backend) in `OPEN_DECISIONS.md` as **recommended**; added NA-01…NA-10 to `TASKS.md` and a "Native app track" section of cards to `PHASES.md`. No code.
- Evidence: `npm test` → 488 pass, 0 fail.
- Next: Cedric decides OD-26/OD-27. Ready now without a decision: NA-01 GPUI Windows spike, NA-04 ACP adapter.

### 2026-12-21 — keys folder default-home fix (Grok)
- Did: the engine always passes `INFAIX_HOME` to the gate, so the gate was reading `~/.infaix/keys/api-keys.env` instead of `%USERPROFILE%\InfaixCode\api-keys.env`. `keysFolder()` now keeps the visible folder for the default data home.
- Files: `packages/platform/src/keysfile.ts`, `tests/p2-keys-default-home.test.ts`, `docs/ai/STATE.md`.
- Evidence: NVIDIA key in the visible file authenticated and listed 33 models. OpenRouter env key listed 451. Experiential env key listed 331. `npm test` → 488 pass, 0 fail. Default engine left running.
- Next: pick a listed NVIDIA/OpenRouter/Experiential route in the app. NVIDIA chat may still be spend-denied while prices are unclassified.

### 2026-12-21 — folder workspace, keys file, UI revamp (Grok)
- Did: added a visible Notepad keys folder at `%USERPROFILE%\InfaixCode\api-keys.env` (isolated runs use `$INFAIX_HOME/keys`). Gate reads that file; paste-in-app writes it; UI shows the path, Open folder, Reload keys. App can Open/Browse a local folder, list/preview files, `@` mention files, and start the session on that root. Web UI restyled toward Hermes-quiet / DeepSeek three-column with a deep-sea palette. Recorded OD-25.
- Files: `packages/platform/src/{keysfile,desktop,index}.ts`, `apps/gate/src/{credentials,accounts,main}.ts`, `apps/engine/src/{files,server,main}.ts`, `apps/engine/public/{index.html,app.js,style.css}`, `apps/cli/src/main.ts`, `apps/cli-rs/src/{args,commands}.rs`, `tests/p2-keys-files.test.ts`, `DESIGN.md`, `README.md`, `apps/desktop/README.md`, `docs/OPEN_DECISIONS.md`, `docs/ai/{STATE,TASKS,HANDOFF,CONVENTIONS}.md`.
- Evidence: `npm test` → 487 pass, 0 fail. Isolated browser: Open folder listed `hello.txt`/`src`, previewed `hello.txt`, `@hello` inserted the mention, echo turn replied, Reload keys reported an empty file, Providers showed the keys path and paste fields. Default keys folder created at `C:\Users\Cewet\InfaixCode\api-keys.env` with empty values. Isolated engine killed. Default `~/.infaix` was not touched.
- Not done: NVIDIA paste (Cedric), FU-01 credentials review covering OD-25, updater, bundled Node, P2-04 native views, P2-05 terminal. Not committed.
- Next: Cedric pastes NVIDIA in Providers or in `C:\Users\Cewet\InfaixCode\api-keys.env`, clicks Reload keys, reviews OD-25 and the uncommitted tree, then FU-01.

### 2026-12-20 — Rust CLI/TUI and desktop tray (Grok)
- Did: kept the Node engine/gate/worker. Added `apps/cli-rs` (ratatui TUI, headless `-p`, `-c`/`-r`/`attach`, management commands, hidden `providers set-key`). Desktop gained tray, single-instance, hide-on-close. Recorded OD-24. Fixed Windows TUI key-release doubling.
- Files: `apps/cli-rs/**`, `tests/p2-rust-cli.test.ts`, `apps/desktop/**`, `docs/OPEN_DECISIONS.md`, `docs/DEPENDENCY_REGISTER.md`, `docs/ai/{STATE,TASKS,HANDOFF,CONVENTIONS}.md`, `README.md`.
- Evidence: `cargo test --manifest-path apps/cli-rs/Cargo.toml` → 9 pass. Isolated Rust CLI `-p` json echo exit 0; TUI typed `hello from tui` once (no doubled keys), echo reply, `/help`, `/quit`; engine stayed up; `-c` continued the same session. Desktop showed that session; hide-on-close left process + `/health` 200; second launch stayed one instance. Browser on the isolated engine continued the TUI session and showed Providers paste cards. `npm test` → 482 pass, 0 fail.
- Not done: updater, bundled Node, P2-04 native views, P2-05 terminal, NVIDIA paste (Cedric), FU-01 credentials review. Tray icon click was not visually confirmed. Not committed.
- Next: Cedric pastes NVIDIA, reviews OD-24 and the uncommitted tree, then FU-01.

### 2026-12-19 — desktop UI, CLI, provider sync (Grok)
- Did: redesigned the engine web UI into a Claude Code layout (sessions | conversation | code pane + Approvals/Models/Providers/Usage/Doctor) using `DESIGN.md` copper-on-graphite. Session heading now follows the live title after the first turn. Mobile stack keeps Send on the first screen. CLI REPL uses an InfaixCode banner, compact tool lines, and a model · mode · ctx status line. Isolated engines synced OpenRouter (450) and Experiential Labs (330) from env keys; NVIDIA stayed Not configured (Cedric pastes that key). Tauri window loaded the redesigned UI and left the engine running after close.
- Files: `DESIGN.md`, `apps/engine/public/{index.html,style.css,app.js}`, `apps/cli/src/{ui.ts,main.ts}`, `tests/p2-cli-ui.test.ts`, `apps/desktop/**`, plus prior uncommitted P2-07 paste-key files.
- Evidence: isolated browser at `http://127.0.0.1:49804/app`: OpenRouter Check models → 450, Experiential Check models → 330, picker 781 routes; echo `tool ls` filled the Code pane; Doctor ran; Usage showed echo $0. Isolated Tauri home: window title InfaixCode, OpenRouter 450 + Experiential 330, close left `/health` 200. CLI `-p` echo json exit 0. `npm test` → 479 pass, 0 fail. Isolated engines killed and temp homes deleted. Default `~/.infaix` engine was not touched.
- Not done: NVIDIA listing until Cedric pastes the key; tray/single-instance/updater/bundled Node; full pi-tui (P2-01); P2-04 native views. Not committed. Credentials still need FU-01 review.
- Next: Cedric pastes NVIDIA in Providers, reviews the uncommitted tree, then FU-01.

### 2026-12-19 — P2-03 Tauri desktop shell (Grok)
- Did: added a reduced P2-03 Tauri 2 shell in `apps/desktop`. Native window titled InfaixCode starts or attaches to the local engine, reads `INFAIX_HOME`/`~/.infaix/run/engine.json`, opens `http://127.0.0.1:{port}/app?token=…`, and leaves the engine running on close. No React/npm frontend; placeholder then webview navigate. Root `package.json` unchanged.
- Files: `apps/desktop/README.md`, `apps/desktop/src-tauri/{Cargo.toml,Cargo.lock,build.rs,tauri.conf.json,src/main.rs,capabilities/default.json,placeholder/index.html,icons/*,.gitignore}`.
- Evidence: `cargo build --manifest-path apps/desktop/src-tauri/Cargo.toml` → Finished `dev` (exit 0). Isolated `INFAIX_HOME` + unused `INFAIX_GATE_PORT`: window title InfaixCode, engine `/health` 200, web UI loaded (sessions/composer visible), close left engine running, second launch attached to the same pid. Isolated engine killed; temp home deleted. `npm test` → 479 pass, 0 fail.
- Not done: tray, single-instance, updater, bundled Node (P0-04/ADR-010), P2-04 native views. Not committed.
- Next: Cedric launches with `cargo run --manifest-path apps/desktop/src-tauri/Cargo.toml`; then P2-04 desktop views or P2-03 tray/single-instance.

### 2026-12-19 — P2-07 paste-key providers (Grok)
- Did: Grok Build-style API key cards in the web Providers tab. Native OpenRouter, NVIDIA NIM, and Experiential Labs adapters (`listModels` + `testAccount` + chat). Gate upsert-by-kind `PUT /admin/providers/:kind/key` (secrets never returned); engine `GET /v1/providers/catalog` + `PUT /v1/providers/:kind/key`; CLI `infaix providers set-key <kind>`. Env keys (`OPENROUTER_API_KEY`, `EXPLABS_API_KEY`, `NVIDIA_API_KEY`) are detected without pasting. Recorded OD-23 (ADR-018 stale).
- Evidence: `npm test` → 469 pass, 0 fail. Isolated engine + browser: Providers tab shows paste cards; OpenRouter **Check models** listed 450 routes into the model picker. No keys in responses/toasts. Isolated home deleted.
- Not committed. Security review still required (credentials). NVIDIA models stay unclassified without prices (ADR-019) so chat is spend-denied until a grant / user-confirmed free.
- Next: paste NVIDIA (and Experiential if you want those routes) in the Providers tab, or FU-01 security review of P2-07.

### 2026-12-17 — handoff for the next agent (Claude)
- Did: wrote `docs/ai/HANDOFF.md` (start-here: first 10 minutes, plan-vs-reality, traps, definition of done, next work per phase); recorded plan deviations OD-17…OD-22 in `docs/OPEN_DECISIONS.md`; added follow-up tickets FU-01…FU-06 to TASKS; made P1-01…P1-10 status honest ("built in reduced form"); fixed stale statements in AGENTS.md ("no code"), README.md, CONVENTIONS.md (Zod, type stripping, next OD), AGENT_PROMPTS.md (prompt B no longer asks for build/lint/depcruise; new starter prompt E), docs/README.md, PHASES.md (pointer to HANDOFF).
- Evidence: every file path cited in the edited docs exists; HANDOFF §4.3 isolated-engine recipe run as written (exit 0, engine killed); `npm test` → 457 pass, 0 fail (12 s).
- Not committed (no request this time). Next: Cedric reviews, commits, merges; then HANDOFF §6.

### 2026-12-17 — wave 2: P2-08…P2-11, gap closure (Claude Opus + Haiku workers)
- Built: custom commands + `/init` (`apps/engine/src/commands.ts`, `init.ts`); modes + `exit_plan` + bypass guarded (`harness.ts` assertModeAllowed, `tools.ts`); CLI input UX (`apps/cli/src/input.ts`, `ui.ts`); headless (`apps/cli/src/headless.ts`, `args.ts`); web app: fork/compact/rewind panel, todos, ctx meter, trust toggle, slash palette (`apps/engine/public/*`); routes in `harness.ts`: /v1/commands, /v1/sessions/{id}/command|mode|memory, /v1/init, /v1/hooks, /v1/agents.
- Gaps closed: Notification hook (approval requests); gate per-route USD cap `route_tokens.budget_usd` (forward-only ALTER) used for subagents; subagent edits recorded under the parent turn's checkpoint; web_fetch connects through a pinned, re-validated DNS lookup (`pinnedFetch`, DNS rebinding); compaction replay keeps the verbatim tail (`context.compacted.kept`).
- Bugs found and fixed while verifying: `infaix` ignored exit codes (always 0); headless never exited (30-min timer held the loop) and its stream-json input loop was broken; piped stdin prompt never read; web app never set projectRoot (palette, /init, trust dead) and sent the project path as the trust id; todo status mismatch; /init used raw script bodies and listed node_modules.
- Evidence: `npm test` → 456 pass, 0 fail (Windows 11, Node 24.19.0), incl. 14 real-process e2e cases (commands, untrusted-repo commands, init/memory/hooks/agents, mode persistence + bypass refusal, exit_plan approval, headless -p stream-json/json/stream-json input/exit code 2). Web app checked in a real browser with playwright-cli on an isolated engine: session open, todos, trust toggle, rewind panel (file restored), slash palette.
- Note: one stray empty "New session" was created in Cedric's real engine DB while import-checking `apps/cli/src/main.ts` (it runs the CLI on import). Harmless; delete it in the app if wanted.
- Next: Cedric reviews and commits; fresh-session security review of P2-09/P3-09/P3-10; everything else in TASKS "Blocked on Cedric".

### 2026-12-16 — P1-11…P1-15, P3-09, P3-10 (Claude Opus orchestrating Haiku workers)
- Model note: env `ANTHROPIC_DEFAULT_SONNET_MODEL`/`ANTHROPIC_DEFAULT_OPUS_MODEL`/`CLAUDE_CODE_SUBAGENT_MODEL` point at non-existent free models, so `sonnet`/`opus`/`fable` subagents 404. Only `haiku` works; Opus orchestrated and integrated directly.
- References: DeepSeek Harness read via `git -C deepseek-harness show HEAD:<path>` (checkout incomplete); Hermes Agent cloned to `hermes-agent/` (both git-excluded locally via .git/info/exclude, not .gitignore).
- Built: settings hierarchy + untrusted-repo sanitising (`apps/engine/src/settings.ts`); INFAIX.md/AGENTS.md/CLAUDE.md loader with realpath-contained @imports (`instructions.ts`); tools ls/multi_edit/notebook_edit/todo_write/web_fetch (`packages/runtime/src/tools/*`, SSRF-hardened); compaction + live `context.usage` + metered summary through the gate (`compaction.ts`, `loop.ts`); checkpoints/rewind (migration 0002, `packages/store/src/checkpoints.ts`, worker blob snapshots, engine rows); fork/continue (`packages/store/src/fork.ts`); hook waterfall runner (`packages/runtime/src/hooks.ts`); subagents + task tool (`apps/engine/src/subagents.ts`); engine routes in `apps/engine/src/harness.ts` (fork, checkpoints, rewind, compact, todos, project sessions, trust); CLI `-c`, `-r`, `/compact /rewind /fork /resume /todos /trust`.
- Fixed pre-existing bugs: gate did not load (`await import` in sync `deleteProvider`); `npm test` script did not find tests; Windows `shellCommand` mangled quoted commands (bash tool + hooks) — now `windowsVerbatimArguments`.
- Security fixes after automated + independent review: web_fetch mandatory DNS check, IPv6 mapped/NAT64/hex forms, *.localhost, redirect re-validation; repo settings can't add hooks/env/allow or loosen mode until `/trust`; dangerous env names dropped; rewind restores only inside project root and only rows from the run's own checkpoint; hooks get an allowlisted env (e2e-verified) and can never grant permission.
- Echo provider gained a test script `tool <name> <json>` so e2e tests drive any tool without a paid model.
- Evidence: `npm test` → 318 pass, 0 fail (Windows 11, Node 24.19.0), incl. `tests/e2e-harness.test.ts` (real engine+gate+worker on isolated INFAIX_HOME: write→checkpoint→rewind byte-exact, multi_edit, todos, fork, last-session, manual compact, trusted PreToolUse block, subagent task, plan-mode denial).
- Not done / known gaps: desktop/web UI for rewind/fork/todos; Notification hook; `/hooks`, `/agents` commands; per-subagent USD cap in the gate (child session cap applies instead); DNS-rebinding pinning in web_fetch; subagent runs with write tools are not checkpointed; compaction replay keeps only the summary (not the verbatim tail).
- Not committed (AGENTS.md rule 9). Next: Cedric reviews + commits; fresh-session security review of P3-09/P3-10 (prompt C); then Phase 2 (P2-08 command registry, P2-09 modes).

### 2026-12-16 — core implementation pass (InfaixCode agent)
- Built complete vertical slice: `packages/contracts`, `platform`, `security`, `store`, `runtime`; `apps/gate`, `engine`, `worker`, `cli`, `engine/public` (web app).
- Key fixes from review: CLI entry point (`apps/cli/src/main.ts`); gate provider sync route reachable; edit tool `$` corruption fixed (split/join); read size cap + grep file handling; event payload redaction in engine broadcast.
- Spend control hardened: budget now includes reservations; grant `used_usd` increments on paid requests; deleteProvider cleans secrets store; abort listener leak fixed.
- CLI exit codes: `runHeadless` returns 1 on agent error, 0 on success.
- Test suite created: 21 tests covering contracts, security, store, eligibility — all pass.
- Verified end-to-end: `infaix doctor` passes; `infaix run "test" --mode plan --json` returns valid event stream.
- Next: git commit, DeepSeek Harness/Hermes reverse engineering, STATE.md/TASKS.md updates, Phase 1 tickets.

### 2026-12-16 — handoff commit (Claude)
- Did: refreshed Snapshot/Awaiting/Next steps; committed all docs, specs and Wave A spikes at Cedric's request (`spikes/**/node_modules` ignored).
- Next: §Recommended next steps.

### 2026-12-16 — clients spec (Claude)
- Did: `docs/CLIENTS_SPEC.md` (desktop layout + 15 views, CLI modes + TUI layout + keys, parity matrix); OD-16 decided; tickets P2-12 parity suite, P2-13 design system added to PHASES/TASKS.

### 2026-12-16 — harness feature gap fixed (Claude)
- Cedric asked that InfaixCode be his own Claude Code–style harness built from DeepSeek Harness, Hermes and Qwen Code. Gap found: Docs 01–07 lacked the daily-driver features.
- Did: wrote `docs/HARNESS_FEATURES.md` (HF-01…HF-16, lineage, interfaces, security rules, acceptance); OD-15 decided; added tickets P1-11…15, P2-08…11, P3-09, P3-10, P7-08, P7-09 (optional own loop) to PHASES.md and TASKS.md; updated README, docs/README, AGENTS.md.
- Next: M0-06 folds HF §4 into Doc 03 and tickets into Doc 06.

### 2026-12-16 — full phase plan (Claude)
- Did: wrote `docs/ai/PHASES.md` (harness-ready definition, phase map, Phase 0 remaining steps, Wave A findings F-1…F-6, step tables for Phases 1–2, task cards for every ticket P3-01…P7-07); linked it from TASKS.md, docs/README.md, AGENTS.md.
- Did not: edit architecture docs (F-1…F-6 wait for M0-06), commit.
- Next: Cedric decisions in "Awaiting approval"; then Phase 0 steps 0.1–0.8 in PHASES.md.

### 2026-12-16 — P0-08 TUI spike, pi-tui vs Ink 8 (Claude)
- Did: built `spikes/P0-08-tui/` (same chat log + status + input in both, fake 50 ev/s source, fake terminal/xterm-headless sink); wrote `docs/spikes/P0-08.md`; set P0-08 partial in TASKS.
- Evidence (Windows 11, Node 24.19.0; pi-tui 1.10.0, ink 8.0.0, react 19.3.0): 30 s CPU pi-tui 2.2-2.8%, Ink 15-18% (41% with uncapped log); pi-tui 1 full redraw, differential; CJK width correct in both, 0 overwidth rows; Enter/typed CJK input works in both.
- Verdict: partial. Not verified: flicker, Windows Terminal/macOS/Linux, emoji width (emulator limitation). Recommend keeping pi-tui for ADR-011, not marking Accepted until a manual real-terminal check.
- Note: DEPENDENCY_REGISTER D-04 says pi-tui 1.8.0, npm current is 1.10.0. `npm install` here is very slow (Ink's es-toolkit); do not run overlapping installs in the spike folder.
- Did not: touch apps/, packages/, architecture docs, Doc 07; commit; global installs.
- Next: Cedric/agent does 2-min manual run in real terminals (doc §Open questions 1).

### 2026-12-16 — P0-14 worktrees/integrator spike, Windows (Claude)
- Did: `spikes/P0-14-worktrees/run.mjs` on temp repo `C:\ix\p14` (deleted after): 4 worktrees, sequential merge queue (clean, clean, conflict detected+aborted, validation fail aborted), `core.longpaths`, 4-process SQLite lock contention, junction/copy/hardlink dependency strategies. Note: `docs/spikes/P0-14.md`; TASKS P0-14 set done.
- Evidence: `node run.mjs` (git 2.54.0.windows.1, Node 24.19.0) -> all pass criteria met; junction 1.5 ms vs copy 3.4 s for 31 MB; deep paths fail commit/worktree-add without longpaths. `results.json` alongside.
- Findings for the doc pass: junction (Windows) with copy fallback; set `core.longpaths=true` per command; unlink junction before `worktree remove` (dir otherwise left behind); shared deps need `deps:<project>` lock for install tasks.
- Not done: macOS/Linux, real-size deps, rebase integration, pnpm reinstall timing. No commits, no global config, no installs.

### 2026-12-16 — P0-06 SQLite spike, Windows part (Claude)
- Did: `spikes/P0-06-sqlite/` (own package.json; deps `@napi-rs/keyring@2.1.2`, `better-sqlite3@13.2.0` local only) and `docs/spikes/P0-06.md`. TASKS row P0-06 -> review.
- Evidence: `node run.mjs` x3 on Node 24.19.0 / SQLite 3.53.3: 3 writer processes, 0 busy errors at busy_timeout=5000, 4500/4500 rows and FTS hits; control with busy_timeout=0 gave ~400 lock errors. `node probe.mjs`: keyring roundtrip true; better-sqlite3 installs from prebuilds, FTS5 ok.
- Not run: macOS, Linux, headless-Linux keyring fallback. Verdict Windows pass, overall partial.
- Next: run the two scripts on macOS/Linux; then settle ADR-007 at M0-06 (single writer). Store code must use `BEGIN IMMEDIATE` for writes.

### 2026-12-16 — documentation and handoff pass (Claude)
- Did: read all Phase 0 audit docs; created `AGENTS.md`, `CLAUDE.md`, root `README.md`, `.gitignore`, `.gitattributes`, `docs/README.md`, `docs/spikes/TEMPLATE.md`, and `docs/ai/{STATE,TASKS,WORKING_DECISIONS,CONVENTIONS,AGENT_PROMPTS}.md`.
- Did not: edit architecture docs, run spikes, install software, commit, change git config.
- Evidence: files exist on disk; no tests apply (docs only).
- Next: see "Recommended next steps".

### 2026-12-16 — P0-16 Brain retrieval smoke (Claude, spike agent)
- Did: built `spikes/P0-16-retrieval/` (50 synthetic notes in Doc 5 §3 format, node:sqlite FTS5 indexer, Doc 5 §4.4 re-rank, 15 queries). Result note: `docs/spikes/P0-16.md`. Set P0-16 done in TASKS.md.
- Evidence (Windows 11, Node 24.19.0, SQLite 3.53.3): `node --no-warnings run.mjs` -> recall@5 = 14/15 = 0.933; B-01 delete-db-and-rebuild gives identical results (sha256 match); cross-project and non-active filters OK. One miss (q11, line-endings vs CRLF/LF vocabulary mismatch). Extra zero-overlap probe (exploratory, 6 queries): 3/6.
- Verdict: partial pass. ADR-017 holds as early signal only; query set mostly shares vocabulary with notes, so real gate is the Doc 5 §7.2 eval set. Suggested follow-up (for Doc owner, not edited): note-writer should add user-phrasing keywords/tags; query expansion before embeddings.
- Did not: touch apps/, packages/, architecture docs; commit; install anything.
- Next: rerun on a real vault once it exists; fold into M0-06.
