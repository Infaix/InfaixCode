# InfaixCode docs index

## Architecture (authoritative, precedence high → low)

Location: `../InfaixCode-Architecture-v2/InfaixCode-docs/` (will move to `docs/architecture/`, OD-02).

| Precedence | Doc | Use for |
|---|---|---|
| 1 | 07 Architecture Decision Records | Decisions. Wins ties |
| 2 | 03 Technical Implementation Spec | Packages, API, DB schema, runtime interfaces |
| 2 | 04 Security & Provider Spec | Spend gate, eligibility, permissions, sandbox, tests S-xx/P-xx |
| 2 | 05 InfaixBrain & Learning Spec | Vault, memory, curator, skills, evals |
| 3 | 01 Final Architecture v2 | System design and v1 scope |
| 4 | 06 Implementation Roadmap | Ticket IDs and phase order |
| 5 | 02 Repository Research Report | Evidence only |

## Product features (2026-12-16)

[HARNESS_FEATURES.md](HARNESS_FEATURES.md) — the Claude Code–style daily-driver features (HF-01…HF-16), lineage (DeepSeek Harness, Hermes, Qwen Code, OpenCode, Pi), new tickets. Normative, same rank as Docs 03–05 until folded in (OD-15).

[CLIENTS_SPEC.md](CLIENTS_SPEC.md) — desktop app and CLI: layouts, views, keybindings, parity matrix, P2-12/P2-13 (OD-16).

[NATIVE_APP_SPEC.md](NATIVE_APP_SPEC.md) — GPUI desktop: Chat, Dev, Cowork. Adopted for the client (OD-26, OD-28). The terminal client stays separate.

## Phase 0 audit set (2026-12-07)

| File | Purpose |
|---|---|
| [REPO_AUDIT.md](REPO_AUDIT.md) | What exists, validation of the architecture, contradictions C-01…C-14, risks R-01…R-12 |
| [IMPLEMENTATION_PLAN.md](IMPLEMENTATION_PLAN.md) | Milestones M0–M7, task cards for M0–M2, single-writer zones |
| [PHASE_0_VALIDATION.md](PHASE_0_VALIDATION.md) | Spike specs P0-01…P0-16, exit criteria, waves |
| [DEPENDENCY_REGISTER.md](DEPENDENCY_REGISTER.md) | Packages, versions, install needs |
| [OPEN_DECISIONS.md](OPEN_DECISIONS.md) | POC-gated decisions and OD-01…OD-14 |

## AI working files (`docs/ai/`)

| File | Purpose |
|---|---|
| [ai/HANDOFF.md](ai/HANDOFF.md) | **Start here (agents):** first 10 minutes, plan-vs-reality (OD-17…22), traps, definition of done, next work per phase |
| [ai/STATE.md](ai/STATE.md) | Current status, awaiting-approval list, session log. **Update at the end of every session** |
| [ai/TASKS.md](ai/TASKS.md) | Ticket board with status, owner, dependencies, spike cards ready to run |
| [ai/PHASES.md](ai/PHASES.md) | Every step from today to a ready harness: Phase 0 remainder, Phase 1–7 task cards, Wave A findings, "harness ready" definition |
| [ai/WORKING_DECISIONS.md](ai/WORKING_DECISIONS.md) | Recommended decisions agents may assume until Cedric decides |
| [ai/CONVENTIONS.md](ai/CONVENTIONS.md) | Code, test, naming, commit and spike conventions |
| [ai/AGENT_PROMPTS.md](ai/AGENT_PROMPTS.md) | Copy-paste prompts for spike, build, review and doc agents |
| [spikes/TEMPLATE.md](spikes/TEMPLATE.md) | Result note template for each P0 spike |

## Glossary

- **Engine** — single local process: API, event bus, store, orchestrator, supervisor.
- **Gate** — separate process; sole holder of provider keys; enforces eligibility and budgets.
- **Worker** — one child process per agent, runs Pi SDK; has no keys.
- **ToolHost** — engine-side service every tool call goes through (permissions, scope, audit).
- **Spike** — throwaway Phase 0 experiment in `spikes/P0-NN-*`.
- **Single-writer zone** — files only one agent may edit at a time (see IMPLEMENTATION_PLAN §3).
