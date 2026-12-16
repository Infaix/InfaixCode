# InfaixCode — Phase 0 Validation Plan

Date: 2026-12-07 · Source of truth for tickets P0-01…P0-12: Doc 6 (`06-Implementation-Roadmap.md`). This plan keeps those IDs and pass criteria unchanged, adds P0-13…P0-16 (OD-14), and orders everything by Cedric's risk priorities.

## 1. Rules for Phase 0

1. **Smallest experiment that can prove or disprove the assumption.** No UI polish, no abstractions beyond what the test needs, no shared library between spikes.
2. Each spike lives in `spikes/P0-NN-<slug>/` with its own `package.json`, and produces exactly one result note `docs/spikes/P0-NN.md`: hypothesis, setup (OS, versions), commands, results, verdict (**pass / fail / partial**), and the ADR change it implies.
3. Spike code is throwaway. Nothing under `spikes/` is imported by `apps/` or `packages/`. Phase 1 rewrites what survives, properly.
4. Windows first, then macOS and Linux (CI runners or a borrowed machine). A spike is not "pass" until it passes on every OS its pass criterion names.
5. Free/local models only (Ollama first, OpenRouter `:free` second). No paid calls in Phase 0.
6. One writer per spike folder. Spikes are independent, so they parallelise well (see §4).

## 2. Experiments in priority order

Priority follows Cedric's list. "Settles" names the ADR or open decision.

### Priority 1 — Agent runtime and lifecycle
**P0-01 — Pi SDK in a worker child process** (Doc 6, unchanged pass criteria)
- Hypothesis: Pi 1.8.0 can be driven from a child process over JSONL stdio; an inline extension blocks a tool via `tool_call`; abort mid-stream works; killing the tree leaves no orphans.
- Minimal build: `worker.mjs` (≈150 lines) that creates a session with `excludeTools` = all built-ins, one custom `echo` tool, `registerProvider` pointing at Ollama (later the P0-02 gate); `driver.mjs` that spawns it, sends prompt/abort/shutdown, and loops 50 cancel cycles counting surviving PIDs.
- Also record: memory per idle worker (ADR-009 assumes 50–100 MB), cold start time, Pi's own retry behaviour (input to OD-10), and whether `prompt()` during a run is rejected (it is, per 1.8.0 docs).
- Pass: prompt, stream, block, abort and kill work on Win/mac/Linux; 0 orphans after 50 cycles.
- Settles: ADR-002, D7-NODE, input to OD-11.

### Priority 2 — Multiple concurrent sessions
**P0-13 — Concurrent workers (new)**
- Hypothesis: one supervisor can run 3 workers at once (the `maxParallel` default) on independent sessions without cross-talk, and SQLite accepts their event writes.
- Minimal build: reuse P0-01 worker; supervisor spawns 3, streams to one event log table (`node:sqlite`, WAL), interleaved; abort one mid-stream.
- Pass: 3 concurrent streams with correct per-session ordering; aborting one does not disturb the others; no `SQLITE_BUSY` at this load; total RSS recorded.
- Settles: ADR-009 resource assumptions; part of ADR-007.

### Priority 3 — Streaming, cancellation and process cleanup
Covered by **P0-01** (abort, 50-cycle orphan test) plus:
- Windows: test the three cleanup options of OD-11 — `taskkill /T /F` from the PID registry, and a Job Object helper (either a minimal N-API addon or a ~50-line Rust launcher) — by spawning a worker that itself spawns `node`, `git` and `cmd` grandchildren, then killing the engine process abruptly (not gracefully).
- Pass: no surviving descendants after abrupt engine death on Windows with the chosen mechanism; process-group kill on POSIX.
- Settles: OD-11, D-21.

### Priority 4 — Tool execution and permission enforcement
**P0-03 — sandbox-runtime on macOS/Linux** (Doc 6, unchanged)
- Minimal build: wrap `bash -c` from the worker's custom `bash` tool in srt 0.0.83 with a worktree write root and an allowlist containing `registry.npmjs.org` but not `openrouter.ai`.
- Pass: `curl https://openrouter.ai` blocked; `npm install` allowed; write outside worktree denied.

**P0-05 — Windows sandbox reality check** (Doc 6, unchanged)
- Run under srt on Windows: `git clone/fetch` (default Schannel and with `-c http.sslBackend=openssl`), `rojo build`, `dotnet build`, `npm install`, `python -m pip install`, `curl.exe`.
- Pass: either usable for Planet 0 and Shatter Wild toolchains, or guarded mode adopted for Windows v1 (record which commands fail and why).

**Added to P0-03/P0-05 (from OD-09):** a non-shell file tool implemented in the "engine" side of the spike refuses `..\..\` traversal and a symlink/junction that points outside the worktree.
- Settles: ADR-008, OD-09.

### Priority 5 — Provider adapters and capability discovery
**P0-07 — Provider probes** (Doc 6, unchanged)
- Scripts only (no adapter framework): OpenRouter `/api/v1/models` + `/api/v1/key`; NVIDIA `/v1/models` + one inference call; DeepSeek `/user/balance`; Ollama `/api/tags`; Gemini model list. Save redacted response fixtures for Phase 1 contract tests.
- Also: confirm streamed usage fields per provider (input to metering), tool-call support flags, and the models.dev licence (ADR-014).
- Pass: every `[A]` row in Doc 4 §4.2 confirmed or corrected.
- Settles: v1 adapter scope, ADR-019, ADR-014 licence item.

### Priority 6 — Spend gate enforcement, including retries and subagents
**P0-02 — Minimal gate** (Doc 6, unchanged)
- Minimal build: one Hono process, OpenAI Chat Completions inbound only (OD-07), forwards to OpenRouter; route-token auth; deny unknown price; meter usage for streaming and non-streaming; key read from the OS keyring by the gate only.
- Pass: worker never sees the key; usage recorded both ways; denial surfaces cleanly in Pi as an error event.

**P0-15 — Gate under retries, compaction and parallel workers (new)**
- Cases: (a) upstream returns 429/5xx → only one retry layer fires, on the same route, no double count (idempotency key injected by the adapter via `before_provider_headers`); (b) Pi auto-compaction call is metered and counted against the task budget; (c) two workers ("subagents") with separate route tokens and a shared session budget of N tokens cannot exceed it together (reservation race); (d) a route token from worker A cannot be used for worker B's route.
- Pass: all four hold; ledger totals equal the sum of provider-reported usage.
- Settles: ADR-005, OD-10, threat T1.

### Priority 7 — Shared desktop/CLI communication
**P0-09 — Engine + two clients** (Doc 6, unchanged)
- Minimal build: engine stub with `/v1/health`, `/v1/events` (SSE with `Last-Event-ID`), `POST /sessions/{id}/messages`; a 50-line Node CLI client and a bare Tauri webview page as the second client; discovery file + lock; Host/Origin checks.
- Pass: both show the same state; killing and reconnecting a client loses nothing; a browser page POSTing to the port is rejected (S-11 smoke).
- Settles: ADR-006.

**P0-04 — Tauri packaging** (Doc 6, unchanged) and **P0-08 — TUI spike** (Doc 6, unchanged) run here because they share the client side.
- P0-04 pass: clean start/stop/upgrade on Windows (NSIS or MSI); quitting the desktop leaves the engine running; native modules (keyring, node-pty) load from the bundled Node runtime.
- P0-08 pass: no flicker, <10% CPU at a 50 events/s stream, correct Unicode width, on Windows Terminal, macOS Terminal and a Linux terminal.
- Settles: ADR-010, ADR-011.

### Priority 8 — Cross-platform compatibility
Not a separate spike: every spike above records its result on Windows, macOS and Linux. Additionally:
- **P0-06 — SQLite binding** (Doc 6, unchanged): `node:sqlite` FTS5 + WAL with 3 concurrent writers on all three OSes. Windows FTS5 is already confirmed by the audit (Node 24.19.0, SQLite 3.53.3).
- Keyring on headless Linux (no Secret Service) → confirm the encrypted-file fallback is needed and works.
- Settles: ADR-007, D-09 headless item.

### Priority 9 — Git worktree isolation and integration
**P0-14 — Worktrees and integrator (new)**
- Minimal build: a script that, on a temp repo with a `node_modules`-sized ignored folder, creates two worktrees under a short root (`C:\ix\wt\…` on Windows), makes conflicting and non-conflicting edits, then runs a sequential merge queue with a validation command; also takes and contends an exclusive lock row.
- Pass: parallel edits isolated; non-conflicting branches merge in dependency order; a conflict is detected and reported, never auto-resolved; deep paths work with `core.longpaths`; the dependency-folder strategy (link vs reinstall) is measured for time and disk.
- Settles: ADR-012 assumptions, Doc 3 §6.4 `[A]`.

### Priority 10 — Memory storage and retrieval
**P0-16 — Brain retrieval smoke (new)**
- Minimal build: 50 hand-written Markdown notes in the Doc 5 §3 format, an indexer into `memory_fts`, the Doc 5 §4.4 re-rank formula, and 15 queries with expected note ids.
- Pass: rebuild from vault gives identical results (B-01 shape); recall@5 measured and recorded (target ≥0.8, but here we only need the number to know whether ADR-017 holds).
- Settles: ADR-017 early signal.

### After the core ten (gate Phase 3 / Phase 6, not Phase 1)
- **P0-10** Roblox Studio MCP via the engine path (OD-08), with an exclusive lock — Windows.
- **P0-11** Godot MCP candidates, self-hosted only — choose one or defer to headless CLI.
- **P0-12** Eval variance: 10 tasks × 3 runs on 2 free models.

## 3. Phase 0 exit criteria (definition of a successful Phase 0)

Phase 0 succeeds when **all** of the following are true — success means every high-risk assumption has a recorded answer, not that every spike passed:

1. Each of P0-01…P0-09 and P0-13…P0-16 has a result note with a verdict on the OSes its criterion names.
2. Every ADR marked "pending POC" is updated in Doc 7 to **Accepted** (with pinned versions) or **Revised** (with the alternative chosen). This includes ADR-002, 005, 006, 007, 008, 010, 011, 019.
3. OD-01…OD-14 are each decided or explicitly deferred with an owner and a trigger.
4. The Windows isolation mode for v1 (srt or guarded) is decided and the per-OS guarantee table in Doc 4 §6.3 is updated to match evidence.
5. The runtime contract (`AgentRuntime`/worker IPC) and gate inbound API are frozen at v0 for Phase 1, including how idempotency, retries and compaction are metered.
6. DEPENDENCY_REGISTER has exact versions for every runtime-critical package, and the Windows process-cleanup mechanism is chosen.
7. Docs 1–5 and Doc 7 are updated with the outcomes (fixing C-11), and IMPLEMENTATION_PLAN Phase 1 is re-confirmed or adjusted.
8. No paid model call was made.

**Fail-forward rule:** a failed spike is a successful Phase 0 outcome if it triggers its documented contingency (e.g. P0-01 fails → `pi-ai` + own loop; P0-05 fails → guarded mode) and that contingency is itself smoke-tested.

## 4. Parallelisation of Phase 0

All spikes write only inside their own `spikes/P0-NN-*/` folder and their own `docs/spikes/P0-NN.md`, so they can run in parallel agents. Dependencies:

| Wave | Spikes (parallel) | Needs |
|---|---|---|
| A | P0-01, P0-06, P0-07, P0-14, P0-16, P0-08 | nothing |
| B | P0-02, P0-03, P0-05, P0-13, P0-09 | P0-01 worker (for 02/03/05/13), P0-06 result (for 13) |
| C | P0-15, P0-04 | P0-02 gate (for 15); P0-09 engine stub (for 04) |
| D | P0-10, P0-11, P0-12 | P0-01, P0-07; domain toolchains installed |

Updating Docs 1–7 at the end is **single-writer** (one agent or Cedric), because those files are the shared architectural foundation.

Estimated duration: Doc 6 says 3–4 weeks `[A]`; with waves A–C in parallel agents, the core ten are plausible in about 2 weeks of wall-clock time, gated mostly by macOS/Linux access and Windows sandbox investigation.
