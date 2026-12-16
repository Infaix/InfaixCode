# InfaixCode Architecture v2 — Document Set

| # | Document | Use it for |
|---|---|---|
| 01 | [Final Architecture v2](01-Final-Architecture-v2.md) | System design, components, data flows, stack, v1 scope |
| 02 | [Repository Research Report](02-Repository-Research-Report.md) | DeepSeek Harness, Pi, Qwen Code, Hermes, plus supporting repos and services, with sources |
| 03 | [Technical Implementation Spec](03-Technical-Implementation-Spec.md) | Monorepo, package boundaries, API, DB schema, runtime interfaces, orchestrator, profiles, CLI |
| 04 | [Security & Provider Spec](04-Security-and-Provider-Spec.md) | Spend gate, model and promotion sync, selection, permissions, sandboxing, credentials, tests |
| 05 | [InfaixBrain & Learning Spec](05-InfaixBrain-and-Learning-Spec.md) | Vault, memory pipeline, curator, skills lifecycle, learning and evals |
| 06 | [Implementation Roadmap](06-Implementation-Roadmap.md) | Phase 0 POCs and Phases 1–7 with tickets and acceptance criteria |
| 07 | [Architecture Decision Records](07-Architecture-Decision-Records.md) | ADR-001…019, open decisions, final answer |

Tags used throughout: **[V]** verified from cited source · **[R]** recommendation/decision · **[A]** assumption to check · **[POC]** must be proven in Phase 0.

Research date: 2026-12-07. Research used docs, package files and official pages fetched over the web. No repository was cloned or executed, so Phase 0 exists to verify every [A] and [POC] item before building on it.

Suggested placement: copy this folder to `infaixcode/docs/architecture/` so AI coding agents read it before implementing tickets.
