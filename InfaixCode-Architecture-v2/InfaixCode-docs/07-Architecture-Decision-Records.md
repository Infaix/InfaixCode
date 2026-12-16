# InfaixCode — Architecture Decision Records

Format: Context → Decision → Alternatives → Consequences → Status. "Pending POC" means a Phase 0 ticket can overturn the decision.

---

## ADR-001 — InfaixCode owns its engine, orchestration and product layers
- **Context:** the product must be its own harness, not a reskin. Four candidate foundations were examined (Doc 2).
- **Decision:** build the Infaix Engine (API, events, orchestration, permissions, profiles, memory, learning, gate) as InfaixCode code. Use external projects only as libraries behind Infaix interfaces.
- **Alternatives:**
  - adopt DeepSeek Harness as the platform;
  - fork Qwen Code;
  - embed OpenCode;
  - build everything including the agent loop from scratch.
- **Consequences:** more code to own, but full control of UX and policy. External churn is contained at adapter boundaries.
- **Status:** Accepted.

## ADR-002 — Pi SDK as the v1 single-agent runtime behind `AgentRuntime`
- **Context:** a reliable tool-calling loop with streaming, compaction, sessions and providers is expensive to write. Pi provides these as an MIT TypeScript SDK and RPC mode, with interception hooks (`tool_call` block, `before_agent_start`, `context`, provider hooks) and no built-in subagents or permissions [V].
- **Decision:** v1 workers run `@earendil-works/pi-coding-agent` (pinned) through `PiRuntimeAdapter`. Contingency: an Infaix loop on `pi-ai` or another provider SDK.
- **Alternatives:**
  - the DeepSeek Harness loop (developer preview, kernel-coupled);
  - the Qwen Code core (heavy Gemini CLI fork);
  - our own loop from day one.
- **Consequences:**
  - Fast start, and Pi's design doesn't fight Infaix-owned orchestration.
  - Risks: rapid version churn (0.8x → 1.5.x in 2026) and a changed npm scope [V]. Mitigated by pinning and contract tests.
- **Status:** Accepted, pending POC P0-01.

## ADR-003 — DeepSeek Harness as architectural reference, not dependency
- **Context:** DSH has the best-documented seam decomposition (event-sourced session log, reversible scoped registrations, hook waterfalls, versioned persistence, about 70 subsystems) but is a developer preview with announced breaking changes [V].
- **Decision:** adopt its patterns:
  - append-only event log, with model-visible state reconstructable from it;
  - live-only vs durable events;
  - pre and post hooks around steps and tools;
  - credentials as references;
  - forward-only migrations that refuse unknown future formats.

  No code dependency.
- **Consequences:** InfaixCode gets proven structure without inheriting DSH's product and kernel. Re-evaluate once DSH declares stable APIs.
- **Status:** Accepted.

## ADR-004 — Hermes as the memory and skills reference; Qwen Code as the subagent-format reference
- **Decision:**
  - Hermes ideas: frozen-snapshot memory injection; write-time injection and secret scanning; FTS5 session search with summarisation; curator usage fields, thresholds, pin/lock, snapshots and sha256 ledger; skills guard and quarantine [V].
  - Qwen Code / Claude Code-compatible subagent definitions (Markdown + frontmatter: name, description, model, tools, disallowedTools) are an *import* format for Infaix profiles. Fork-with-shared-cache is a later optimisation [V].
- **Consequences:** no Python or Gemini CLI runtime dependencies.
- **Status:** Accepted.

## ADR-005 — Custom spend gate as a separate process
- **Context:** paid spend must be impossible without explicit, scoped approval, and agents must never hold keys. Router configs (OmniRoute combos fall back automatically [V]) are not security boundaries. LiteLLM's richer budget features are partly enterprise-only and add Python plus Redis/DB [V].
- **Decision:** `infaix-gate` is a small TypeScript process that holds credentials, enforces eligibility, budgets and grants, meters usage and owns `gate.db`. OmniRoute is optional *behind* it with free-only combos.
- **Alternatives:** LiteLLM proxy; Bifrost; OmniRoute as the gate; in-engine policy module.
- **Consequences:** a small codebase to audit and test exhaustively. Provider wire translation is our responsibility.
- **Status:** Accepted, pending POC P0-02.

## ADR-006 — HTTP + SSE API, loopback-only, token-protected; WebSocket only for PTY
- **Decision:** REST/JSON plus SSE with `Last-Event-ID` replay. Zod contracts generate OpenAPI and a typed client. Bind to 127.0.0.1, bearer token, Host and Origin validation. A WebSocket is used only for terminal byte streams.
- **Alternatives:** WebSocket for everything; tRPC; named pipes or Unix sockets.
- **Consequences:** simple multi-client fan-out, easy to debug with curl, and a future remote mode is possible behind an explicit opt-in.
- **Status:** Accepted, pending POC P0-09.

## ADR-007 — SQLite (WAL + FTS5) for state; Markdown canonical for knowledge
- **Decision:** `infaix.db` (engine) and `gate.db` (gate) are separate SQLite files. The Brain vault and skills are Markdown in git. The index is rebuildable.
- **Consequences:** no server database. Clear ownership: the engine can't rewrite spend records.
- **Status:** Accepted. Binding choice pending POC P0-06.

## ADR-008 — OS sandbox via sandbox-runtime; guarded mode fallback on Windows
- **Context:** same-user processes can generally read the user's credential store [A], so real isolation needs a separate principal or kernel confinement. sandbox-runtime (Apache-2.0) covers Seatbelt, bubblewrap and a Windows sandbox user with a WFP egress fence (alpha; Schannel TLS gap) [V].
- **Decision:** agent tool execution runs through sandbox-runtime with worktree write roots and an egress allowlist that excludes provider API hosts. If P0-05 fails on Windows, v1 Windows ships "guarded mode": scrubbed env, route tokens, a per-executable firewall block for provider hosts [A], and stricter `ask` defaults. The UI labels this as weaker isolation.
- **Alternatives:** containers by default (heavy on Windows and macOS); our own sandbox per OS (very large effort; Codex's Windows design shows the complexity [V]).
- **Status:** Accepted, pending POC P0-03 and P0-05.

## ADR-009 — Worker process per agent
- **Decision:** each agent runs in `infaix-worker` (child process) speaking JSONL IPC. Process groups on POSIX and Job Objects on Windows ensure cleanup.
- **Alternatives:** in-process sessions; worker_threads.
- **Consequences:** hard cancellation and crash isolation, at the cost of about 50–100 MB per worker [A]. `maxParallel` defaults to 3.
- **Status:** Accepted.

## ADR-010 — Tauri 2 desktop with an engine shipped as Node runtime + bundle
- **Decision:** a Tauri 2 shell with minimal Rust and a React UI. The engine, gate and worker ship as a pinned Node runtime plus bundled JS and prebuilt native modules, launched by Tauri or the CLI. Single-binary compilers are avoided until native modules are proven.
- **Consequences:** a larger install, but predictable native-module behaviour. Watch NSIS sidecar replacement issues [V].
- **Status:** Accepted, pending POC P0-04.

## ADR-011 — `pi-tui` for the CLI TUI (Ink fallback)
- **Decision:** use `pi-tui` (MIT, differential rendering [V]; used by Pi's own interactive agent [V]). Fall back to Ink if P0-08 shows problems. OpenTUI is a strong option (used by OpenCode [V]), but its Zig native core and Bun-centred tooling add packaging risk for a Node engine [A].
- **Status:** Accepted, pending POC P0-08.

## ADR-012 — Deterministic scheduler; orchestrator-mediated communication; worktree isolation
- **Decision:**
  - Models plan; code schedules.
  - Agents don't message each other in v1.
  - Every writing task gets its own git worktree.
  - Live apps are guarded by exclusive resource locks.
  - One integrator merges sequentially.
- **Alternatives:** peer messaging teams (DSH Agent Teams is experimental [V]); shared working directories (Qwen forks share the cwd [V], which is unsafe for parallel writes).
- **Status:** Accepted.

## ADR-013 — Free-first, deny-by-default model eligibility
- **Decision:**
  - Routes are allowed only when classified `local`, `verified_free`, `promo_verified` or `paid_approved` per Doc 4 §3.3.
  - Unknown or stale price means deny.
  - New models are unclassified.
  - Public "free" labels need account verification.
  - The gate never switches routes; the selector proposes.
- **Status:** Accepted.

## ADR-014 — models.dev as metadata baseline; provider APIs override
- **Decision:** seed capabilities, limits and indicative prices from `models.dev/api.json` [V schema]. Provider API values always override it. Eligibility never relies on models.dev pricing alone for paid routes.
- **Open item:** confirm the models.dev licence before redistribution of its data in installers. Fetching at runtime avoids redistribution.
- **Status:** Accepted, with an open licence check.

## ADR-015 — Agent Skills spec with Infaix metadata in `metadata`
- **Decision:** skills are spec-compliant `SKILL.md` [V]. Infaix fields use namespaced string keys inside `metadata`. Agent-authored skills are proposals, and approved skills are git-versioned.
- **Status:** Accepted.

## ADR-016 — Learning auto-applies only bounded routing and retrieval parameters
- **Decision:** auto-apply is limited to model-ranking weights (within the eligible free pool), retrieval parameters and skill ranking, with sample minimums, step bounds and auto-rollback. Skills, instructions and profiles need approval. Permissions, spend, credentials and policy are never changed automatically and can't be loosened by proposals.
- **Status:** Accepted.

## ADR-017 — No vector store in v1
- **Decision:** FTS5 plus structured filters plus re-ranking. Add embeddings only if retrieval recall@5 < 0.8 on the eval set.
- **Status:** Accepted.

## ADR-018 — "Experimental Labs" excluded as a provider until it ships an API
- **Context:** experientiallabs.ai is Experiential Labs, a world-model research lab with no public inference API [V].
- **Decision:** keep a disabled adapter slot. Re-check quarterly.
- **Status:** Accepted.

## ADR-019 — NVIDIA NIM free usage treated as user-confirmed, not API-verified
- **Context:** free access at about 40 rpm is reported in NVIDIA forums by users, but no official statement was found [V that the reports exist].
- **Decision:** NVIDIA routes become `verified_free` only with `account_confirmed_by_user` evidence, plus local rate limiting at 40 rpm by default.
- **Status:** Accepted, pending P0-07.

---

## Open decisions (to settle in Phase 0)

| Topic | Options | Settled by |
|---|---|---|
| SQLite binding | `node:sqlite` vs `better-sqlite3` | P0-06 |
| TUI library | `pi-tui` vs Ink vs OpenTUI | P0-08 |
| Windows isolation mode for v1 | srt alpha vs guarded mode | P0-05 |
| Godot MCP | IvanMurzak (self-host) vs hybridindie vs headless CLI only | P0-11 |
| Node LTS major | 24.x vs 22.x (Pi needs ≥ 22.19 [V]) | P0-01 |
| Learning significance thresholds | As in Doc 5 §7.2 or adjusted | P0-12 |

## Final architectural answer

**If building InfaixCode from scratch today, after researching DeepSeek Harness, Qwen Code, Hermes and Pi:**

1. **Strongest runtime foundation:** **Pi**. It is a minimal, SDK-first, MIT TypeScript loop with hooks that let InfaixCode own everything above it.
2. **Strongest plugin and extension architecture:** **DeepSeek Harness** (Cordis: scoped, reversible, everything-is-a-plugin, with hook waterfalls). Adopt the patterns, not the kernel.
3. **Strongest coding-agent implementation:** **Qwen Code** is the most feature-complete coding product of the four (subagents, forks, background agents, SDKs, daemon, desktop) [V]. **Pi** is the most reusable. InfaixCode reuses Pi and borrows Qwen Code's subagent format and features.
4. **Strongest memory and skill architecture:** **Hermes** (bounded memory, frozen snapshot, FTS5 recall, curator, skills guard).
5. **Strongest terminal experience to build on:** **Pi's `pi-tui`**, a library designed for exactly this. OpenTUI is the alternative.
6. **Reuse:**
   - Pi SDK (worker runtime);
   - `pi-tui`;
   - sandbox-runtime;
   - models.dev data;
   - `@napi-rs/keyring`;
   - Tauri 2;
   - the Roblox Studio built-in MCP.
7. **Develop independently:**
   - engine API and event store;
   - orchestrator (graph, scheduler, worktrees, locks, integrator);
   - spend gate and provider adapters;
   - permission engine;
   - profiles;
   - Brain, curator and skills lifecycle;
   - learning system;
   - both clients' UX.
8. **Defer:**
   - vector search;
   - peer agent messaging;
   - plugin marketplace;
   - remote access;
   - Video Studio, Hardware and Web profiles;
   - LLM curator consolidation;
   - a promotions watcher beyond curated official URLs;
   - container sandbox backend.
9. **Smallest genuinely usable release (v1):** on Windows:
   - engine, gate and worker;
   - CLI TUI and desktop on shared live sessions;
   - single agent plus two-agent parallel worktrees with a Studio lock;
   - profiles `general`, `coder` and `roblox-studio`;
   - OpenRouter, NVIDIA, DeepSeek, Ollama and custom adapters with model sync, usage, credits and approvals;
   - permissions with sandbox or guarded mode;
   - a Brain with FTS5 retrieval and reviewed memory proposals.
