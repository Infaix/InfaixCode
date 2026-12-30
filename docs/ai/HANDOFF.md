# HANDOFF — start here, next agent

Written 2026-12-17 after the P1-11…P3-10 build. Read this whole file once (10 minutes). It tells you what is real, what the plan docs get wrong about the code, which traps cost the last agent hours, and exactly what to work on next in each phase. `AGENTS.md` rules still apply; where this file and an older doc disagree about **current state**, this file is newer — but record the disagreement (AGENTS.md §2), don't just pick one.

---

## 1. Your first 10 minutes (do these, in order)

1. Read `AGENTS.md`, then this file, then `docs/ai/STATE.md` (Snapshot + newest session-log entry) and `docs/ai/TASKS.md`.
2. Check the branch. The last work lives on branch **`P1-11-P3-10-harness-features`** (commits on top of `main`, not merged; remote `origin` is `https://github.com/Infaix/InfaixCode.git`):
   ```bash
   git branch --show-current
   git log --oneline main..P1-11-P3-10-harness-features   # what is not on main yet
   git status --short        # currently dirty: uncommitted Rust UI redesign plus the web IDE, token tracker, and themes
   ```
   If Cedric has not merged it yet, **ask him** whether to merge before you branch for new work. Never merge, push or create remotes yourself (AGENTS.md rule 9).
3. Check the toolchain and the baseline:
   ```bash
   node --version            # v24.x (repo .nvmrc = 24; last run: 24.19.0)
   npm test                  # Node 24.19.0, cli-rs built once before, nothing heavy beside it; expect: fully green (includes real-process e2e, Rust CLI suite, keys-folder and file-browse tests)
   ```
   If the baseline is not green, stop and fix or report that first — do not build on a red tree.
4. Pick one ticket from §6, set it to `doing` in `docs/ai/TASKS.md` with the date, and work only that ticket. Use the matching prompt in `docs/ai/AGENT_PROMPTS.md` (A spike · B build · C security review · D doc maintenance · E is the starter prompt Cedric pastes to begin a session like this one).

---

## 2. What exists today (one screen)

| Layer | Where | State |
|---|---|---|
| Contracts | `packages/contracts/src/` | events, errors, ids (ULID), API + worker-IPC types (`api.ts`) |
| Platform | `packages/platform/src/` | paths (`INFAIX_HOME` override), atomic writes, secrets file, visible keys folder (`keysfile.ts`), folder open/pick, `shellCommand`/`killTree`/`spawnNode` |
| Security | `packages/security/src/` | `evaluateTool` (modes, allow/deny, hardline), `resolveWithin` (realpath containment), redaction |
| Store | `packages/store/src/`, `migrations/0001,0002` | SQLite via `node:sqlite`; events, sessions, approvals, usage mirror, checkpoints+todos, fork/history |
| Runtime | `packages/runtime/src/` | **own** OpenAI-chat agent loop (`loop.ts`), tool host (`tools.ts` + `tools/*`), compaction, hook runner |
| Gate | `apps/gate/src/` | spend gate, own DB, providers (echo, ollama, openrouter, deepseek, nvidia, experiential, **opencode-go**), catalog + paste-key upsert, eligibility, budgets, route tokens with optional USD cap |
| Worker | `apps/worker/src/main.ts` | one child process per run, JSONL over stdio, env scrubbed |
| Engine | `apps/engine/src/` | HTTP API + SSE (`server.ts`), harness routes (`harness.ts`), supervisor, settings, instructions, commands, `/init`, subagents, contained `/v1/files` `/v1/file` `/v1/mentions` `/v1/workspace`, keys path proxy |
| CLI | `apps/cli/src/` and `apps/cli-rs/` | Node REPL kept for existing tests. Rust TUI/headless client (`infaix`) attaches over HTTP+SSE. TUI is navy: header, transcript, message composer, status line. `infaix acp` speaks Agent Client Protocol on stdio and drives the engine. OD-24, OD-28 |
| Web app | `apps/engine/public/` | IDE workbench: activity rail, files/sessions/changes/tools, editor with before/after, agent chat. Token strip for today, this week, and this month from `GET /v1/usage/summary`. Themes: Hermes, Studio, Ocean, Sky, Tree, City, Cyberpunk, Gaming. Folder Open/Browse, `@` mentions, paste-key cards including OpenCode Go. Design data: `DESIGN.md` |
| Desktop | `apps/desktop/src-tauri/` and `apps/desktop-gpui/` | Tauri shell still opens the web UI. GPUI app (OD-26, OD-28) has Chat (sessions, conversation, activity), Dev (files, code, agent, separate terminal), and Cowork (team, board). Navy chrome. Commands strip. Attaches to the engine and leaves it running on close. The terminal client stays `apps/cli-rs`. No tray or single-instance on the GPUI app yet |
| Tests | `tests/*.test.ts` | `node:test`; `tests/e2e-harness.test.ts` runs real engine+gate+worker processes |

Feature status by ticket: `docs/ai/TASKS.md` (the "Pulled forward" table lists every HF ticket with what exists and what doesn't). HF spec: `docs/HARNESS_FEATURES.md`.

---

## 3. Plan vs reality — read before trusting any plan doc

The plan (`IMPLEMENTATION_PLAN.md`, `PHASES.md`, Docs 01–07) describes the intended build. The code took shortcuts. Each row is recorded as an open decision for Cedric; **do not silently "fix" or silently build on top of a row — check its OD status first.**

| Area | Plan says | Code actually does | Tracked |
|---|---|---|---|
| Phase order | Phase 0 exit (M0-06) before any Phase 1 code | Phase 1 and parts of Phases 2–3 were built while Phase 0 is still open | OD-17 |
| Tooling (P1-01) | pnpm workspace, turbo, `tsconfig` strict, dependency-cruiser, lint, 3-OS CI | one root `package.json` with `imports` aliases (`#contracts` …), Node's type **stripping**, zero npm dependencies; **no typecheck, no lint, no depcruise, no CI** | OD-18 |
| Runtime (P1-08, ADR-002) | Pi SDK behind an `AgentRuntime` interface with a contract suite | own loop in `packages/runtime/src/loop.ts` (close to the P7-09 contingency); no `AgentRuntime` interface, no fake-runtime contract suite | OD-19 |
| Schemas | Zod 4 in `packages/contracts` | hand-written validators | OD-20 |
| Sandbox (P1-09) | sandbox-runtime, or a defined guarded mode | no sandbox; `bash` runs unsandboxed after approval; **`bypass` mode is refused everywhere** until a sandbox exists | OD-21 |
| Package boundaries | clients import only `client`/`contracts`/`ui`; no `process.platform` outside platform | CLI imports `#platform`; worker imports `#store` (`writeBlob`); the CLI's client is `apps/cli/src/client.ts` (no `packages/client`) | OD-18 |
| Provider keys | OS keyring, read only by the gate (AGENTS.md rule 4, Doc 04) | gate-only. Also a human-editable `api-keys.env` in `%USERPROFILE%\InfaixCode` (or `$INFAIX_HOME/keys`). Hidden `<data>/secrets.json` remains the 0600 fallback | OD-22, OD-25 |
| Providers | probed with real fixtures (P0-07) | only the free `echo` provider has ever been exercised; other adapters exist but were never run against a real model | P0-07 |
| Desktop | Tauri app (P2-03/P2-04) | Tauri shell loads the existing web UI; tray + single-instance exist; P2-04 native views not built | P2-04 |
| CLI TUI | pi-tui (P2-01, F-6) | Rust ratatui TUI in `apps/cli-rs`; Node REPL remains | OD-24 |

Consequence you must design for: **types are never checked**. A wrong type, a missing import or a typo in an unexecuted branch only shows up when that code runs. Exercise the code path (unit test or e2e) — reading it is not enough.

---

## 4. Traps that cost the last agent hours

1. **Type-stripping syntax limits.** No `enum`, `namespace`, parameter properties or decorators. Use `import type` for type-only imports and import local files **with** the `.ts` extension.
2. **Two files run when imported.** `apps/cli/src/main.ts` and `apps/engine/src/main.ts` start the CLI/engine on import. Never `import()` them to "check they load": it once connected to Cedric's real engine and created a stray session. Check other modules by importing them; check `apps/engine/public/app.js` with `node --check`.
3. **Cedric's real engine may be running** (default home `~/.infaix`, gate port 4319). Every manual or e2e engine run must use an isolated home and a free gate port:
   ```bash
   H=$(cygpath -m "$(mktemp -d)")   # isolated data home
   R=$(cygpath -m "$(mktemp -d)")   # throwaway project: without --project the repo itself is the project and tool calls edit real files
   INFAIX_HOME="$H" INFAIX_GATE_PORT=44871 node apps/engine/src/main.ts &   # discovery: $H/run/engine.json (port, token, pid)
   INFAIX_HOME="$H" node apps/cli/src/main.ts -p "hello" --model echo/echo --output-format json --project "$R"
   taskkill //PID <pid from $H/run/engine.json> //T //F                   # Git Bash; kills engine + gate
   rm -rf "$H" "$R"
   ```
4. **A free model for everything.** Model `echo/echo` costs nothing. The prompt `tool <name> <json-args>` makes it call any tool (e.g. `tool write {"path":"a.txt","content":"x"}`), and `read <path>` calls `read`. This is how the e2e tests drive tools — no paid model, ever (AGENTS.md rule 5).
5. **Git Bash path mangling.** `/tmp/x` means nothing to Node on Windows — convert with `cygpath -m`. Git Bash also rewrites arguments that start with `/` (for example `/rewind`) into Windows paths.
6. **Patch scripts and escaping.** Shell heredocs repeatedly ate backslashes, `\n` and backticks in regexes and template strings, producing broken TypeScript that the unit tests did not import. Make multi-line or regex-heavy edits with your editor/Write tool, not through shell quoting, and re-import the edited module afterwards.
7. **Windows shell commands.** Always spawn shell lines via `shellCommand()` from `#platform` and pass its `windowsVerbatimArguments` into `spawn` options, otherwise `cmd.exe` mangles quoted commands.
8. **Subagent models.** In this environment `ANTHROPIC_DEFAULT_SONNET_MODEL`, `ANTHROPIC_DEFAULT_OPUS_MODEL` and `CLAUDE_CODE_SUBAGENT_MODEL` point at models that do not exist, so `sonnet`, `opus`, `fable` and the default subagent fail with 404. Only `model: "haiku"` works — always pass it explicitly. Haiku reports overclaimed tests several times (dropped or weakened assertions, "all pass" on wrong behaviour). Rerun their tests yourself and read the assertions before accepting any result.
9. **Line endings** are LF (`.gitattributes`). Some scripts normalised CRLF→LF; keep it that way.
10. **Reference repos** (read-only, git-excluded via `.git/info/exclude`, not `.gitignore`): `deepseek-harness/` is an incomplete checkout — read it with `git -C deepseek-harness show HEAD:<path>` and list with `git -C deepseek-harness ls-tree -r HEAD --name-only`; `hermes-agent/` is plain Python files (git commands there hit `safe.directory`; just read the files). Re-implement patterns, never copy code.
11. **An automated security reviewer** (security-guidance plugin) reviews every change and every commit. It found two real holes after commit (command-argument shell injection, subagents skipping hooks). Treat each finding seriously: fix it with a test that fails before the fix, or write down why it does not apply.

---

## 5. Definition of done in this repo (what "verified" means here)

1. `npm test` is fully green. Paste the `tests / pass / fail` lines in your handoff.
2. New behaviour has a test at the layer it lives in; a bug or security fix has a test that **fails before the fix** (show it).
3. Anything reachable through the engine API gets a case in `tests/e2e-harness.test.ts` (isolated home, echo model). Keep the test order in mind: cases share one session and the trust/hook state of earlier cases.
4. Web-app changes: check them in a real browser with `playwright-cli` against an isolated engine (open `http://127.0.0.1:<port>/?token=<token>` from `engine.json`), then `playwright-cli close`, kill the engine, delete the `.playwright-cli/` folder it creates in the repo.
5. Security-relevant changes (gate, security, policy, credentials, hooks, modes, subagents, `web_fetch`, checkpoint/rewind paths, custom-command shell lines) get an independent review in a fresh session (prompt C in `AGENT_PROMPTS.md`) before the ticket leaves `review`.
6. `docs/ai/STATE.md` session log entry + `docs/ai/TASKS.md` status updated (AGENTS.md §6).
7. Commit only when Cedric asks. Branch `<ticket-id>-<slug>`, title `<ticket-id>: <summary>`, attribution trailer as your harness requires.

---

## 6. What to work on next, phase by phase

### 6.0 Ask Cedric first (do not act on these yourself)

| # | Decision / action | Unblocks |
|---|---|---|
| 1 | Merge branch `P1-11-P3-10-harness-features` into `main` | clean base for all new work |
| 2 | Decide OD-17…OD-25 (sequencing, tooling, runtime, schemas, sandbox, key storage, visible keys file) | anything touching root config, runtime, contracts, security |
| 3 | Approve installs (M0-04): an Ollama tool-calling model (e.g. `qwen3:4b`), pnpm via corepack. Rust + MSVC are now present on this machine | P0-01, P0-04, OD-18 tooling |
| 4 | Provide free provider keys via env vars (never committed) | P0-07, real-model testing |
| 5 | OD-01, OD-02 (doc status/move); OD-04, OD-05, OD-08 | doc move; Phase 3 entry |
| 6 | Access to macOS/Linux | cross-OS reruns (step 0.7), P0-03 |

### 6.1 Doable now without Cedric (in this order; board rows FU-01…FU-06 in `TASKS.md`)

1. **FU-01 (done 2026-12-24) — independent security reviews** are in `docs/ai/reviews/` (P2-09, P3-09, P3-10, P2-07). The security part of `review` is met for P3-10 (no Critical/High/Medium; Low/Info follow-ups) and for P2-09 (no security blocker; one Low that fails closed), so both stay in `review` only for Cedric's look (and, for P2-09, fixing or accepting LOW-1). P3-09 F1 (Medium: a hook that exits without reading stdin crashed the worker, or the engine for `UserPromptSubmit`, on payloads over about 64 KB) and F2 (a spawn failure hung `runHooks`) are fixed and covered (2026-12-24, `tests/hf-07-hooks.test.ts`); its Low items F3–F6 stay open. P2-07 stays in `review` until F1 is fixed. Next security work, in this order: P2-07 F1 (agent tools and `@` mentions can read the keys folder, `run/` and `secrets.json` when the project root contains the home folder); P2-09 LOW-1 (an approved `exit_plan` does not end plan mode for the next turn when the stored settings mode is `plan`); then the Low/Info items in the four review files (P3-09 F3–F6: settings trust/YAML, and POSIX hook children).
2. **FU-02 — HF-05 retention is missing:** `pruneCheckpoints()` (`packages/store/src/checkpoints.ts`) is never called. Call it at engine start (30 days) and when a session is deleted; add a test. (P1-14 follow-up.)
3. **FU-03 — no way to delete a session:** add `DELETE /v1/sessions/{id}` (events, checkpoints + blob GC via `pruneCheckpoints({ sessionId })`, todos), a CLI `/sessions` delete and a web-app button; e2e test. Refuse while a run is active.
4. **FU-04 — rewind and todos:** rewinding the conversation does not roll back the `todos` row. Decide (restore from the last `todo.updated` event before the checkpoint) and test.
5. **FU-05 — Doc 04 test IDs:** map existing security tests to Doc 04 IDs (S-01…S-12, P-01…P-05) by renaming test titles (`S-03 …`), and list the missing ones as a gap table in your handoff (CONVENTIONS: security tests carry their IDs).
6. **FU-06 — P0-09 two-clients spike** needs only Node (`spikes/P0-09-two-clients/`, prompt A). Much of it is answered by the real engine now — say so in `docs/spikes/P0-09.md` and test only what the engine does not already prove (SSE replay after reconnect, Host/Origin rejection).

Everything else in Phases 0–7 needs an item from §6.0.

### 6.2 Phase notes (what each phase needs from you when it opens)

- **Phase 0 — finish validation** (`PHASES.md` §Phase 0, steps 0.1–0.9). Remaining spikes need installs, keys or other OSes (§6.0). Use prompt A; one spike per session; results in `docs/spikes/P0-NN.md`. M0-06 (doc fold-in) is single-writer and must also fold in OD-17…OD-22 and `HARNESS_FEATURES.md`/`CLIENTS_SPEC.md`.
- **Phase 1 — core.** P1-01…P1-15 exist in a reduced form (see §3). Re-confirm each card against OD-17…OD-22 once decided. If OD-18 chooses the planned tooling, P1-01 is redone first (single writer: root config), then a typecheck pass across the whole tree — expect real type errors, because types were never checked.
- **Phase 2 — clients.** P2-08…P2-11 are built for the CLI and web app (`review`). P2-07 web paste-key UI is in `review`. P2-01 exists as a Rust ratatui TUI (`apps/cli-rs`, OD-24). P2-03 exists with tray, single-instance and hide-on-close (`apps/desktop`); updater and bundled Node still open. Open: P2-02 CLI management commands (partly present in both CLIs), P2-04 desktop views, P2-05 terminal (node-pty), P2-06 local-confirm + spend grants (single writer, security review, OD-06), P2-12 parity suite, P2-13 design system. Launch: `apps/cli-rs/README.md`, `apps/desktop/README.md`. Exit: Cedric's week of real use.
- **Phase 3 — profiles and skills.** Entry needs Phase 2 done, P0-10 recorded, OD-04/05/08 decided. P3-09 and P3-10 are already built (review). MCP (P3-06/HF-14) is not started.
- **Phases 4–7** — not started. Cards in `PHASES.md`; re-confirm each at phase entry.

---

## 7. When you finish

Append a dated entry to `docs/ai/STATE.md` → Session log (what you did, files, commands + results, what is blocked, the exact next step), update `docs/ai/TASKS.md`, and update §2/§3/§6 of **this file** if anything you did changes them. Leave the tree clean (`git status --short` empty, no stray temp dirs, no running engines you started).
