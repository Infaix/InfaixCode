# AGENTS.md — rules for every AI agent working on InfaixCode

InfaixCode is Cedric's own AI coding harness (engine + spend gate + worker-per-agent, CLI and desktop clients). **No application code exists yet.** The repo currently holds the architecture and the Phase 0 plan. Read this file fully, then `docs/ai/STATE.md`.

## 1. Read order (stop when you have enough for your ticket)

1. `docs/ai/STATE.md` — what is done, what is next, what is blocked.
2. `docs/ai/TASKS.md` — ticket board. Pick or confirm your ticket here. Its card is in `docs/ai/PHASES.md` (Phase 1–2 full cards also in `docs/IMPLEMENTATION_PLAN.md`).
3. `docs/ai/WORKING_DECISIONS.md` — recommended-but-unapproved decisions you may assume, labelled.
4. The architecture doc sections your ticket cites (index: `docs/README.md`). For HF tickets, `docs/HARNESS_FEATURES.md` (same rank as Docs 03–05; Doc 04 wins on security).
5. `docs/OPEN_DECISIONS.md` only if your ticket is blocked by an `OD-xx` / ADR.

## 2. Document precedence (when documents disagree)

ADRs (Doc 07) > normative specs (Docs 03, 04, 05) > overview (Doc 01) > roadmap (Doc 06) > research (Doc 02).
Cedric's explicit instruction in the current conversation beats all of them.

**Never silently resolve a contradiction.** Record it in `docs/OPEN_DECISIONS.md` (new `OD-xx`) and tell Cedric.

## 3. Hard rules

1. **Ticket IDs are stable** (`P0-01`, `P1-06`, `M0-03` …). Branch, commit and PR titles start with the ID. Work one ticket at a time.
2. **Respect package dependency direction** (Doc 03 §1.1). The gate imports only `contracts`, `platform`, `store`, `models`, `security`. Clients import only `client`, `contracts`, `ui`. No `process.platform` checks outside `packages/platform`.
3. **Single-writer zones** (see `docs/IMPLEMENTATION_PLAN.md` §3): root config, `packages/contracts`, `packages/store/migrations`, gate policy files, `packages/security` policy, orchestrator state machine, architecture docs, `docs/OPEN_DECISIONS.md`. Do not edit these in a parallel branch. File a small request task to the zone owner instead.
4. **Secrets**: never in code, fixtures, logs, commits or test output. Fixtures must be redacted. Provider keys are read only by the gate, from the OS keyring.
5. **Spend safety**: no paid model call, ever, during Phase 0. Free/local models only (Ollama first).
6. **Pin exact versions** for Pi, sandbox-runtime, keyring, node-pty. Upgrades must pass contract + security suites.
7. **Security-relevant code** (gate, security, policy, credentials) needs review by a *different* agent session that did not write it.
8. **Spikes are throwaway**: `spikes/P0-NN-*/` is never imported by `apps/` or `packages/`. One result note per spike: `docs/spikes/P0-NN.md` (template: `docs/spikes/TEMPLATE.md`).
9. **Do not install global software, change global git config, create remotes, push, or commit** unless Cedric explicitly asks.
10. **Do not edit architecture docs (01–07)** except as a recorded, approved doc-maintenance task. Report findings; do not rewrite history.

## 4. Definition of done (every ticket)

- Acceptance criteria from the ticket card pass, with the command you ran and its result in your handoff.
- Tests at the layer the ticket lists exist and pass. Report failures honestly; never claim a passing run you did not see.
- CI-equivalent checks for affected packages pass (build, lint, depcruise, test) once P1-01 exists.
- Docs updated if you changed an interface.
- `docs/ai/STATE.md` and `docs/ai/TASKS.md` updated (status, date, what next agent should do).

## 5. Conventions

- TypeScript strict, ESM, Node 24 (working assumption D7-NODE). Zod 4 for schemas. ULID ids. See `docs/ai/CONVENTIONS.md`.
- Windows is the first-class dev platform (PowerShell/Git Bash). Stored paths are POSIX-normalised.
- Keep replies and diffs small. Prefer the simplest thing that satisfies the spec; do not add abstractions the ticket does not need.

## 6. Handoff protocol

At the end of your session, append a dated entry to `docs/ai/STATE.md` → "Session log": what you did, files touched, evidence (commands + results), what is blocked, the exact next step. Use `docs/ai/AGENT_PROMPTS.md` templates for delegation.

## 7. When to stop and ask Cedric

Ambiguous spec, contradiction between documents, anything needing money, credentials, global installs, remotes, or a decision listed as `open` / `recommended` in `docs/OPEN_DECISIONS.md` that blocks you and has no entry in `WORKING_DECISIONS.md`.
