# Maximum Unblocked Progress Implementation Plan

> **For agentic workers:** Use superpowers:subagent-driven-development or superpowers:executing-plans. Steps use checkbox (`- [ ]`) syntax for tracking. Controller ruling: no commits, pushes, branch merges or canonical-Brain edits unless Cedric explicitly requests them; worktree changes are transported as patches to the existing checkout.

**Goal:** Complete and verify all currently unblocked InfaixCode follow-ups, close confirmed security/contract defects, and build the largest honest reduced slices possible for every later phase.

**Architecture:** Preserve the engine/gate/worker boundary and package direction. Independent streams run in isolated Git worktrees and return source/test diffs; store, migration, engine harness and documentation changes integrate sequentially.

**Tech Stack:** Node 24 ESM, TypeScript type stripping, `node:test`, `node:sqlite`, zero runtime dependencies.

**Spec:** `docs/ai/HANDOFF.md`, `docs/ai/PHASES.md`, `docs/HARNESS_FEATURES.md`, `docs/PHASE_0_VALIDATION.md`, `docs/CLIENTS_SPEC.md`, architecture Docs 03/04/05.

## Global Constraints

- No paid model calls, provider credentials, global installs, external publishes or automatic fallback.
- No `enum`, `namespace`, parameter properties or decorators; use `import type` and `.ts` imports.
- Windows is first-class; shell commands go through `#platform`.
- One ticket per work stream; store/migrations remain single-writer; security changes require independent review.
- Every new or changed path must execute in a test; `npm test` must finish green before integration.
- Mark blocked work honestly as reduced/incomplete; spike findings are throwaway and never imported by `apps/` or `packages/`.
- Preserve existing uncommitted documentation edits in the main checkout.
- Do not modify canonical Brain notes or architecture Docs 01-07.

## Review Focus

- Secrets in live SSE payloads, hook output, tool output and persisted events.
- Concurrent gate reservations across sessions and exact-vs-estimated budget limits.
- Parent abort/delete while a child subagent is running.
- Checkpoint deletion across rewind, retention and session deletion, including shared blob references.
- Truncated event history/replay and stale UI state after rewind or session deletion.
- Cross-ticket integration against the existing dirty checkout and generated/untrusted paths.

## Wave 1 — Ready follow-ups and confirmed defects

### Task 1: Independent security reviews (FU-01)

**Files:** Review output proposed for `docs/ai/reviews/P2-09-review.md`, `P3-09-review.md`, `P3-10-review.md`.

**Interfaces:** Fresh reviewer sessions return severity-ranked findings with evidence.

- [ ] Review P2-09 modes/plan exit/bypass refusal.
- [ ] Review P3-09 hooks.
- [ ] Review P3-10 subagents and route budgets.
- [ ] Convert concrete confirmed findings into regression tests in their owning streams.

### Task 2: Checkpoint retention (FU-02)

**Files:** `apps/engine/src/main.ts`, `packages/store/src/checkpoints.ts`, tests.

**Interfaces:** `pruneCheckpoints(db, blobDir, { olderThanDays, sessionId })`.

- [ ] Test engine startup removes >30-day checkpoints and unreferenced blobs while retaining fresh/shared blobs.
- [ ] Invoke retention after DB opening and before worker execution.

### Task 3: Session deletion (FU-03)

**Files:** `packages/store/src/sessions.ts`, `apps/engine/src/server.ts`, `apps/engine/src/harness.ts`, CLI/web clients, E2E test.

**Interfaces:** `DELETE /v1/sessions/{id}` -> `{deleted:true}`; refuses active runs with 409.

- [ ] Add a store operation deleting session checkpoints/files/todos/approvals/events/session in one transaction, then GC blobs.
- [ ] Add route, CLI `/sessions` delete and browser delete control.
- [ ] Test active-run refusal and complete cleanup through the real API.

### Task 4: Rewind restores todos (FU-04)

**Files:** `packages/store/src/checkpoints.ts`, tests.

- [ ] Add failing tests for conversation and both scopes: restore latest `todo.updated` strictly before the rewound prompt event; clear when none exists.
- [ ] Update rewind atomically with existing event/checkpoint removal.

### Task 5: Doc 04 security IDs (FU-05)

**Files:** security test files and review handoff.

- [ ] Prefix existing security tests with exact Doc 04 IDs where coverage exists.
- [ ] Record missing S-01..S-12/P-01..P-05 coverage without weakening assertions.

### Task 6: P0-09 reduced two-client spike (FU-06)

**Files:** `spikes/P0-09-two-clients/*`, `docs/spikes/P0-09.md`.

- [ ] Prove SSE replay after reconnect and Host/Origin rejection against the current engine using only Node/stdlib.
- [ ] Record original Tauri scope as not run and why the reduced evidence is partial.

### Task 7: Confirmed CLI/web contract repairs (proposed FU-07)

**Files:** `apps/cli/src/client.ts`, `apps/cli/src/ui.ts`, `apps/engine/public/*`, targeted tests.

- [ ] Resolve project roots to project IDs before project-scoped CLI requests; fresh REPL selects current-project session.
- [ ] Align todo/agent/checkpoint response fields with engine responses; preserve new history entries on close.
- [ ] Enable/use browser Stop state, fix context percentage scaling and session-scope live context/todo events.
- [ ] Test every changed path without adding new dependencies.

### Task 8: Gate daily reservations and route-cap hardening (proposed FU-08)

**Files:** `apps/gate/src/ledger.ts`, `apps/gate/src/main.ts`, targeted tests.

- [ ] Include reservations from every session in the daily check.
- [ ] Document/estimate route caps consistently and test concurrent-session reservations plus actual-over-cap response handling.

### Task 9: Live event redaction and subagent lifecycle (proposed FU-09)

**Files:** `apps/engine/src/main.ts`, `apps/engine/src/supervisor.ts`, `apps/engine/src/harness.ts`, tests.

- [ ] Redact durable event payloads before both persistence and live publication.
- [ ] Link child runs to parents so parent abort cancels descendants; expose child approval prompts to the parent client or record a clear blocked policy.
- [ ] Test parent abort with child process and secret-shaped live payloads.

### Task 10: Bounded `web_fetch` and engine lock race (proposed FU-10)

**Files:** `packages/runtime/src/tools/web.ts`, `apps/engine/src/discovery.ts`, tests.

- [ ] Stream/cancel body reads at `maxBytes` and keep a body-read deadline; reject oversized binary bodies before buffering.
- [ ] Check the lock-file owner PID and test concurrent acquisition.

## Wave 2 — Reduced slices for blocked phases

Only after Wave 1 integration is green. Build the smallest useful tested slice per phase as cards allow; leave blocked acceptance explicitly open.

### Task 11: Phase 0/1 portable validation

- [ ] P0-13 three-worker SQLite concurrency using the own runtime/echo where Pi is unavailable; mark Pi-specific criteria not run.
- [ ] P0-15 gate retry/compaction stress using echo and safe synthetic ledger tests; no paid calls.
- [ ] Add type-free import smoke checks only for modules that do not auto-start processes.

### Task 12: Phase 2 reduced client completion

- [ ] Structured CLI management tests against a seeded engine.
- [ ] Design tokens and parity checklist without adding Tauri/Rust.
- [ ] Clearly mark pi-tui, Tauri, node-pty and image input blocked.

### Task 13: Phase 3 profiles/skills/MCP reduced slice

- [ ] Profile load/compile/restrictive merge plus general/coder/roblox-studio fixtures.
- [ ] Skill parser/registry with progressive summaries only.
- [ ] Engine-owned stdio MCP client with allowlist and timeout tests against a local fixture server.

### Task 14: Phase 4 orchestration reduced slice

- [ ] Worktree/task lock primitives and sequential integration test using temporary repositories and echo workers.
- [ ] No canonical project changes.

### Task 15: Phase 5 Brain-core reduced slice

- [ ] Vault indexer, deterministic rebuild, retrieval and inbox-capture modules tested on synthetic fixtures.
- [ ] No canonical Brain writes or duplicate knowledge store.

### Task 16: Phase 6/7 reduced slices

- [ ] Eval-variance statistics and proposal/guard tests using deterministic local data.
- [ ] Packaging verification scripts/documentation for Node-only components; signed installers and 3-OS acceptance remain blocked.
