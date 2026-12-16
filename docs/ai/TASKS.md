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
| P0-06 | A | `node:sqlite` FTS5 + WAL, 3 concurrent writers, 3 OSes; keyring headless Linux | `spikes/P0-06-sqlite` | Node | **ready** (Windows part) |
| P0-07 | A | Provider probes → redacted fixtures; models.dev licence | `spikes/P0-07-providers` | free keys from Cedric (via env, never committed) | blocked (keys) |
| P0-14 | A | Worktrees + sequential integrator + locks | `spikes/P0-14-worktrees` | git | **ready** |
| P0-16 | A | Brain retrieval smoke (50 notes, 15 queries, recall@5) | `spikes/P0-16-retrieval` | Node | **ready** |
| P0-08 | A | TUI: pi-tui vs Ink 8 | `spikes/P0-08-tui` | Node | **ready** |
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

## M1 (Phase 1) — starts only after Phase 0 exit (M0-06)

Sequence: P1-01 → P1-02 → (P1-03 ∥ P1-04) → (P1-05 ∥ P1-06 → P1-07) → P1-08 → P1-09 → P1-10. All `todo`. Cards: IMPLEMENTATION_PLAN §5.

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

## M2–M7

Work-package level in IMPLEMENTATION_PLAN §6–§7. Expand to full cards at phase entry. All `todo`.

## How to claim a ticket

1. Check status and deps above; confirm no other agent is `doing` in the same single-writer zone.
2. Set status `doing` with date. 3. Work. 4. Set `review` or `done`, add evidence to `STATE.md` session log.
