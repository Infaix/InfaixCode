# STATE — read first, update last

Last updated: 2026-12-17 · by: Claude (wave 2: P2-08…P2-11 + gaps)

## Snapshot

New agent? Read `docs/ai/HANDOFF.md` first — it is the start-here guide (first 10 minutes, plan-vs-reality, traps, next work per phase).

- Architecture v2: complete, 8 docs, agreed by Cedric (formal "Accepted" marking pending OD-01).
- Plan: `docs/ai/PHASES.md` (every step to "harness ready"), `docs/HARNESS_FEATURES.md` (HF-01…16), `docs/CLIENTS_SPEC.md`.
- Code: engine, gate, worker, CLI, web app. Built: P1-01…P1-15 (reduced form, see OD-17…OD-22), P2-08…P2-11, P3-09, P3-10 (these six in `review`). `npm test` → 457 pass, 0 fail, incl. real-process e2e (Windows 11, Node 24.19.0).
- Plan deviations (open, Cedric decides): OD-17 built before Phase 0 exit · OD-18 no pnpm/tsconfig/typecheck/lint/depcruise/CI, zero deps · OD-19 own agent loop instead of Pi SDK · OD-20 no Zod · OD-21 no sandbox, bypass disabled · OD-22 provider keys in a 0600 file, not the keyring.
- Spikes: Wave A on Windows — P0-06 review, P0-14 done, P0-16 partial, P0-08 partial. Not run: P0-01, P0-07, Waves B–D, cross-OS.
- Git: `main` has docs, spikes and the P1-01…P1-10 slice (`0f0f69e`). Branch **`P1-11-P3-10-harness-features`** has the HF build and two security fixes on top of `main` (`git log --oneline main..P1-11-P3-10-harness-features`), **not merged**. No remote.
- Machine: Windows 11, Node 24.19.0, npm 11.17.0, git 2.54.0, Ollama present (no tool-calling model pulled). **Missing**: pnpm, Rust/MSVC build tools. No `node_modules` in the repo.
- Subagents: `sonnet`/`opus`/`fable`/default subagent models 404 in this environment (env overrides); pass `model: "haiku"` explicitly and verify every Haiku result yourself.

## Awaiting Cedric (agents must not act on these as decided)

1. Merge `P1-11-P3-10-harness-features` into `main`.
2. OD-17…OD-22 (plan deviations above).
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
