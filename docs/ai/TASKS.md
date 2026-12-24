# TASKS — ticket board

Status: `todo` · `ready` (all deps met, can start now) · `blocked` · `doing` · `review` · `done`. Update status + date when you start or finish. Full task cards: `docs/IMPLEMENTATION_PLAN.md` (M0–M2) and Doc 06 (all phases). Spike specs: `docs/PHASE_0_VALIDATION.md`.

"Gate" column = what must be true before starting.

## M0 — baseline and tooling

| ID | Task | Status | Gate | Writer |
|---|---|---|---|---|
| M0-01 | Git baseline commit (OD-12) | blocked | Cedric approval + safe.directory fix | Cedric / 1 agent |
| M0-02 | `git mv` architecture docs → `docs/architecture/` (OD-02) | blocked | M0-01, approval | single |
| M0-03 | `AGENTS.md` + `CLAUDE.md` | **done 2026-12-16** | — | — |
| M0-03b | `docs/ai/*`, root README, ignore/attributes files | **done 2026-12-16** | — | — |
| M0-04 | Install pnpm (corepack), Rust + MSVC build tools, Ollama + small tool-calling model | blocked | Cedric approval (global installs) | Cedric |
| M0-05 | Run Phase 0 spikes | see below | M0-04 (per spike) | parallel |
| M0-06 | Fold spike results into Docs 1–7, close OD/ADRs (Phase 0 exit) | todo | all core spikes | **single writer** |

## Phase 0 spikes (spec: PHASE_0_VALIDATION.md §2; pass criteria there are binding)

| ID | Wave | Spike | Folder | Needs | Status |
|---|---|---|---|---|---|
| P0-01 | A | Pi SDK in worker child process; 50-cycle cancel/orphan test; Windows cleanup options (OD-11) | `spikes/P0-01-pi-worker` | Node, Ollama | blocked (M0-04) |
| P0-06 | A | `node:sqlite` FTS5 + WAL, 3 concurrent writers, 3 OSes; keyring headless Linux | `spikes/P0-06-sqlite` | Node | **review** 2026-12-16: Windows pass; macOS/Linux not run (see `docs/spikes/P0-06.md`) |
| P0-07 | A | Provider probes → redacted fixtures; models.dev licence | `spikes/P0-07-providers` | free keys from Cedric (via env, never committed) | blocked (keys) |
| P0-14 | A | Worktrees + sequential integrator + locks | `spikes/P0-14-worktrees` | git | **done** 2026-12-16 (Windows pass; see docs/spikes/P0-14.md) |
| P0-16 | A | Brain retrieval smoke (50 notes, 15 queries, recall@5) | `spikes/P0-16-retrieval` | Node | **done 2026-12-16 (partial pass: recall@5 14/15, B-01 identical; see docs/spikes/P0-16.md)** |
| P0-08 | A | TUI: pi-tui vs Ink 8 | `spikes/P0-08-tui` | Node | partial 2026-12-16 (CPU/width done on fake terminal; flicker + real terminals not verified; see `docs/spikes/P0-08.md`) |
| P0-02 | B | Minimal Hono gate (OpenAI Chat inbound, token auth, deny unknown price) | `spikes/P0-02-gate` | P0-01 worker | todo |
| P0-03 | B | sandbox-runtime on macOS/Linux | `spikes/P0-03-srt-posix` | P0-01, mac/Linux machine | todo |
| P0-05 | B | Windows sandbox reality check (+ file-tool traversal test) | `spikes/P0-05-srt-windows` | P0-01 | todo |
| P0-13 | B | 3 concurrent workers + SQLite writes | `spikes/P0-13-concurrency` | P0-01, P0-06 | todo |
| P0-09 | B | Engine stub + two clients, SSE replay, Host/Origin | `spikes/P0-09-two-clients` | — | todo |
| P0-15 | C | Gate under retries, compaction, parallel workers | `spikes/P0-15-gate-stress` | P0-02 | todo |
| P0-04 | C | Tauri packaging + bundled Node, engine survives quit | `spikes/P0-04-tauri` | Rust, P0-09 | todo |
| P0-10 | D | Roblox Studio MCP via engine path + lock (Windows) | `spikes/P0-10-roblox-mcp` | P0-01, P0-07 | todo |
| P0-11 | D | Godot MCP candidates | `spikes/P0-11-godot-mcp` | P0-01 | todo |
| P0-12 | D | Eval variance, 10 tasks × 3 runs × 2 free models | `spikes/P0-12-eval-variance` | P0-01, P0-07 | todo |

Parallel-safe: each spike writes only to its own `spikes/P0-NN-*/` and `docs/spikes/P0-NN.md`.
Ready now without approvals: P0-06 (Windows), P0-14, P0-16, P0-08 — they need only Node 24 and git (spike dependency installs happen inside the spike folder only).
Note: P0-14 and any git command need the safe.directory fix, or run the spike in a temp repo outside this folder (recommended).

## M1 (Phase 1) — planned to start after Phase 0 exit (M0-06); built early, see OD-17

Sequence: P1-01 → P1-02 → (P1-03 ∥ P1-04) → (P1-05 ∥ P1-06 → P1-07) → P1-08 → P1-09 → P1-10. All **built 2026-12-16 in reduced form** (vertical slice works end to end; 457 tests). Not met as carded: P1-01 tooling/CI (OD-18), P1-02 Zod + generated client (OD-20), P1-08 Pi runtime + contract suite (OD-19), P1-09 sandbox (OD-21), P1-07 real-provider fixtures (P0-07). Built before the Phase 0 exit (OD-17). Cards: IMPLEMENTATION_PLAN §5.

| ID | Task | Writer rule |
|---|---|---|
| P1-01 | Monorepo scaffold, depcruise, 3-OS CI | single (root config) |
| P1-02 | `contracts` + generated client | single (contracts) |
| P1-03 | `platform` | parallel with P1-04 |
| P1-04 | `store` + migrations | migrations single |
| P1-05 | Engine API | parallel with P1-06 |
| P1-06 | Gate v1 | single (gate policy), security review |
| P1-07 | Provider adapters | one agent per adapter |
| P1-08 | Runtime + worker | no parallel |
| P1-09 | Security package | single, security review |
| P1-10 | Infaix tools | after `host.ts` split by tool |
| P1-11 | `INFAIX.md` instructions + settings hierarchy (HF-01/02) — **done 2026-12-16** | single (settings schema) |
| P1-12 | Extra tools: ls, multi_edit, notebook_edit, todo_write, web_fetch, web_search (HF-03) — **done 2026-12-16** (web_search hidden: no backend configured) | split per tool |
| P1-13 | Context meter + compaction (HF-04) — **done 2026-12-16** | parallel with P1-12 |
| P1-14 | Checkpoints + rewind (HF-05) — **done 2026-12-16** (engine + CLI; desktop/web UI not yet) | single (migration) |
| P1-15 | Session continue/resume/fork (HF-06) — **done 2026-12-16** (engine + CLI `-c`/`-r`/`/fork`) | parallel with P1-14 |

## Phases 2–7

Cards for every ticket: `docs/ai/PHASES.md` (re-confirm each card at phase entry). All `todo`.

| Phase | Tickets (order; ∥ = parallel) | Single-writer / security review |
|---|---|---|
| 2 | P2-13 ∥ P2-01 ∥ P2-03 ∥ P2-05 → P2-04 ∥ P2-02 ∥ P2-07 → P2-08 ∥ P2-10 ∥ P2-11 → P2-09 → P2-06; P2-12 parity suite grows alongside | P2-06, P2-09 single + review; P2-13 single |
| 3 | P3-01 → P3-02 ∥ P3-03 ∥ P3-06 → P3-04 ∥ P3-05 ∥ P3-07 ∥ P3-09 ∥ P3-10 → P3-08 | P3-01, P3-04, P3-09 single + review; P3-06, P3-10 review |
| 4 | P4-01 → P4-02 → P4-03 ∥ P4-04 → P4-05 → P4-06 ∥ P4-07 → P4-08 → Planet 0 demo | P4-02, P4-05 single |
| 5 | P5-01 → P5-02 → P5-03 ∥ P5-06 → P5-04 ∥ P5-05 → P5-07 (v1 needs 01, 02, 03, 05) | P5-01 single (note schema) |
| 6 | P6-01 ∥ P6-03 → P6-02 → P6-04 → P6-06 → P6-05 | P6-06 single + review; P6-05 single |
| 7 | P7-01 ∥ P7-02 ∥ P7-03 → P7-04; P7-05 ∥ P7-06 ∥ P7-07 ∥ P7-08; P7-09 optional | P7-04 signing keys single; P7-09 single |

HF tickets (P1-11…15, P2-08…11, P3-09, P3-10, P7-08) come from `docs/HARNESS_FEATURES.md`.

Pulled forward 2026-12-16/17 (status **review** = built and tested, needs Cedric's look; security-relevant ones need a fresh-session review, AGENTS.md rule 7):

| ID | Status | What exists | Not done |
|---|---|---|---|
| P2-03 | review (reduced shell) | Tauri 2 window starts/attaches the engine, opens the web UI, tray Open/Restart/Quit, single-instance, hide-on-close, quit leaves engine running (`apps/desktop`) | updater wiring; bundled Node is P0-04 |
| P2-01 | review (Rust TUI, OD-24) | `apps/cli-rs` ratatui TUI + headless `-p`, attach/`-c`/`-r`, slash commands, SSE | pi-tui as carded; P2-12 parity suite; `@` picker and image paste |
| P2-07 | review (web reduced; security review 2026-12-24: 1 Medium, 3 Low, 1 Info — `docs/ai/reviews/P2-07-review.md`; blocked until F1 is fixed) | Paste-key Providers tab plus visible keys folder (`%USERPROFILE%\InfaixCode\api-keys.env`), Reload keys, `infaix keys`. OpenCode Go card and `OPENCODE_API_KEY`. `GET /v1/providers/catalog`, `PUT /v1/providers/:kind/key` (gate-only secrets, never returned). Isolated Check models: OpenRouter 450, Experiential 330 | **Security F1 (Medium):** agent `read`/`grep`/`ls`/`glob`/`multi_edit` and `@` mentions cross the keys-folder guard when the project root contains the home (`files.ts` guards only the editor). F2 custom-provider key copied to `api-keys.env`; F3 engine adopts any 200 `/health` server on the gate port; F4 home key sent to any path on the provider's origin; F5 sync error redaction. NVIDIA paste still needed; OpenCode Go live key not probed; desktop-native Models view; NVIDIA still unclassified without prices (ADR-019); real-key probes are P0-07; OD-25 covered by the review |
| P2-08 | review | Command registry: built-ins + custom `.infaix/commands` / `<home>/commands` (`$ARGUMENTS`, `$1..$9`, `@file`, permission-checked `!\`cmd\``), `/init` (deterministic INFAIX.md draft), `infaix doctor`; CLI + web palette (desktop loads the same web UI) | native desktop palette (P2-04) |
| P2-09 | review (security review 2026-12-24: no security blocker; 1 Low that fails closed, 3 Info — `docs/ai/reviews/P2-09-review.md`; stays for Cedric's look; fix or accept LOW-1) | Modes default/accept-edits/plan; `exit_plan` tool needs user approval to leave plan mode; `PUT /sessions/{id}/mode`; **bypass refused** everywhere while no sandbox exists (guarded mode) | LOW-1: an approved `exit_plan` does not end plan mode for the next turn when the stored settings mode is `plan` (web, Node CLI, desktop; fails closed). Info: `todo_write`/`task` allowed in plan mode by `SAFE_TOOLS`; `ask_user`/`search_sessions` denied in plan. bypass inside sandbox (needs P0-05/sandbox-runtime) |
| P2-10 | review | CLI: `@` path completion (git-aware), `!cmd`, `# note` → INFAIX.md, multiline, persisted history, Esc abort, Esc Esc rewind, Shift+Tab modes | image paste (no vision route yet), desktop composer |
| P2-11 | review | `infaix -p` / `run`, `--output-format text|json|stream-json`, `--input-format stream-json`, piped stdin prompt, `--max-turns --allowed-tools --permission-mode -c --resume`, exit codes 0/1/2/3/130 | publishing `packages/client` as SDK (package doesn't exist yet) |
| P3-09 | review (security review 2026-12-24: F1 Medium and F2 Low fixed and covered 2026-12-24; F3–F6 Low open — `docs/ai/reviews/P3-09-review.md`; stays for Cedric's look) | Hook runner for all 8 events incl. Notification; `/hooks` | F1 (a hook that exits without reading stdin crashed the worker or engine on payloads over about 64 KB) and F2 (a spawn failure left `runHooks` pending) are fixed in `packages/runtime/src/hooks.ts` with tests in `tests/hf-07-hooks.test.ts`. F3 a repo under the home folder counts as user settings; F4 hooks fail in `settings.yaml`; F5 malformed untrusted repo settings give HTTP 500; F6 POSIX timed-out hook children survive (code-traced, not run). Sandbox not built (OD-21) |
| P3-10 | review (security review 2026-12-24: no security blocker; 4 Low, 1 Info — `docs/ai/reviews/P3-10-review.md`; stays for Cedric's look; fix F1 before P2-06 paid grants) | Subagent defs, `task` tool, child worker with own route token and a **gate-enforced USD cap** (`budget_usd`), subagent edits join the parent turn's checkpoint; `/agents` list + create | F1 prompt-token estimate lets one call pass the slice; F2 definition `model:` bypasses the user's order and rests; F3 Claude tool names not normalised; F4 untrusted repo can shadow a user agent; fix F1 before P2-06 paid grants |

## NA — native app: Chat · Dev · Cowork (spec `docs/NATIVE_APP_SPEC.md`, cards in `PHASES.md` → "Native app track")

Order: NA-01 → NA-02 → (NA-03 ∥ NA-04) → NA-05 → NA-06 → P4-01…P4-07 → NA-07 → NA-08 → NA-09 → NA-10. NA-04 can start now (no OD needed).

| ID | Task | Status | Gate | Writer / review |
|---|---|---|---|---|
| NA-01 | GPUI spike on Windows 11 → `docs/spikes/NA-01.md` | **review 2026-12-21** (pass: window, 10k list at 165 fps; partial: IME, high-DPI; a11y gap found) | — | spike folder only |
| NA-02 | `apps/desktop-gpui` shell: engine attach, tabs, palette, approvals tray | review 2026-12-21 (reduced: attach, three tabs, Commands strip, engine stays up on close. No tray, no single-instance, Ctrl+K not bound) | NA-01 | single |
| NA-03 | Chat tab | review 2026-12-21 (reduced: send and show the echo turn. No compare, no promote) | NA-02 | ∥ NA-04 |
| NA-04 | ACP adapter (`infaix acp` in `apps/cli-rs`, not the engine) | review 2026-12-21 | — | security review |
| NA-05 | Dev tab: editor, file tree, agent panel, activity timeline, hunk review | review 2026-12-24 (editor, menus, panels, agent changes per hunk, copies per agent, code map. No tree-sitter, no word wrap) | NA-02 | single |
| NA-06 | Dev tab: terminal (portable-pty + alacritty_terminal), git (gix), LSP | review 2026-12-23 (terminal, Git through the installed `git`, language servers. No gix, no alacritty grid) | NA-05 | ∥ per piece |
| NA-07 | Missions engine: tables, API, done-check, stop rules, heartbeat | blocked | P4-01…P4-07 | migration single; security review (budget) |
| NA-08 | Box manager `apps/boxd` + microsandbox backend, `none` fallback | blocked | OD-27 | single; security review |
| NA-09 | Cowork tab UI | review 2026-12-21 (reduced: team list and one Lead session. Isolation is none. Real board waits on NA-07) | NA-02, NA-07 | single |
| NA-10 | CLI `infaix mission *` | blocked | NA-07 | ∥ NA-09 |

## Follow-ups ready now (no approval needed) — details in `docs/ai/HANDOFF.md` §6.1

| ID | Task | Status | Writer / review |
|---|---|---|---|
| FU-01 | Independent security reviews of P2-09, P3-09, P3-10, P2-07 → `docs/ai/reviews/<ID>-review.md` (prompt C, one fresh session each) | **done 2026-12-24** — all four files written; open findings are in the ticket rows and review files (P2-09 and P3-10 passed with Low/Info only; P3-09 and P2-07 have one Medium each) | reviewer ≠ author |
| FU-02 | HF-05 retention: call `pruneCheckpoints()` at engine start (30 days) and on session delete; test | ready | single (store) |
| FU-03 | `DELETE /v1/sessions/{id}` (events, checkpoints + blob GC, todos; refuse while running) + CLI + web button; e2e | ready | after FU-02 |
| FU-04 | Conversation rewind also restores the todo list (last `todo.updated` before the checkpoint); test | ready | single (store) |
| FU-05 | Name security tests with Doc 04 IDs (S-01…S-12, P-01…P-05); list missing ones as a gap table | ready | test files only |
| FU-06 | P0-09 two-clients spike, Node only, scoped to what the real engine does not already prove | ready | spike folder only |

Blocked on Cedric (installs/keys/decisions): P2-04/P2-05 desktop views + terminal (node-pty), P2-06 local-confirm + spend grants (security single-writer, after OD-06), P2-07 desktop Models & Providers view (web paste-key UI is in review), P2-12 parity suite and P2-13 design system; Phase 0 spikes P0-01/P0-07/Waves B–D (Ollama model, free keys, macOS/Linux machines); Phase 3+ entry (OD-04/05/08). P2-01 Rust TUI and P2-03 reduced shell are in `review`. OD-24 records the Rust-client choice.

## How to claim a ticket

1. Check status and deps above; confirm no other agent is `doing` in the same single-writer zone.
2. Set status `doing` with date. 3. Work. 4. Set `review` or `done`, add evidence to `STATE.md` session log.
