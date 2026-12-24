# Reverse Engineering Summary: DeepSeek Harness, Hermes, Qwen Code

Date: 2026-12-16

## Sources Analyzed

| Source | Repo | Key Files Referenced | Patterns Extracted |
|--------|------|---------------------|-------------------|
| **DeepSeek Harness** (DSH) | `deepseek-harness/` (local git mirror) | `packages/session-query/`, `packages/compaction/` | Event-sourced session log, live/durable events, hook waterfalls, scoped registrations, versioned persistence |
| **Hermes Agent** | `hermes-agent/` (local, Python) | `agent/checkpoints/`, `agent/context_compressor.py`, `acp_adapter/tools.py` | Checkpoint manager, context compression, tools registry, memory indexing |
| **Qwen Code** | ADR-004 | Subagent patterns | Subagent Markdown + frontmatter, fork-context |

> Note: Both reference repos are local mirrors. Only patterns actually implemented in InfaixCode are marked below.

---

## Patterns Adopted in InfaixCode

### From DeepSeek Harness

| Pattern | InfaixCode Implementation | Files |
|---------|---------------------------|-------|
| **Event-sourced session log** | All agent interactions persisted as immutable events | `packages/store/src/events.ts`, `packages/contracts/src/events.ts` |
| **Live vs durable events** | `durable: false` for deltas (tool.output, assistant.delta); `true` for state changes | `packages/contracts/src/events.ts` `isLiveOnly()` |
| **Pre/post hook waterfalls** | HF-07: `SessionStart`, `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `PreCompact`, `Stop`, `SubagentStop` | `docs/HARNESS_FEATURES.md` §3 (HF-07), `apps/engine/src/instructions.ts` |
| **Scoped reversible registrations** | Settings hierarchy (user < repo < local < CLI); tools registered per-session | `docs/HARNESS_FEATURES.md` HF-02, `apps/engine/src/server.ts` settings API |
| **Versioned persistence** | Forward-only SQL migrations with schema version tracking | `packages/store/src/migrate.ts`, `packages/store/migrations/0001_init.sql` |
| **Credential references** | Gate stores keys in `secrets.json` (0600); workers receive route tokens only | `packages/platform/src/secrets.ts`, `apps/gate/src/credentials.ts`, `apps/gate/src/registry.ts` |
| **Session manager** | Engine manages session lifecycle, transcript, compaction | `apps/engine/src/server.ts` sessions API |
| **Resource loader** | INFAIX.md hierarchy loaded at session start, injected via `before_agent_start` | `apps/engine/src/instructions.ts`, `apps/engine/src/server.ts` |

### From Hermes Agent

| Pattern | InfaixCode Implementation | Files | Status |
|---------|---------------------------|-------|--------|
| **Checkpoint manager** | Session snapshot + rewind logic | `packages/store/src/checkpoints.ts`, `packages/store/migrations/0002_checkpoints.sql` | ✅ Done |
| **Context compression** | Compaction at 85% context usage | `packages/runtime/src/compaction.ts`, `packages/store/src/index.ts` | ✅ Done |
| **Write-time scanning** | Brain indexer (planned on session end) | Planned Phase 5 | 🔄 Planned |
| **FTS5 session search** | Full-text search on memory/transcript | Planned Phase 5 (P5-02) | 🔄 Planned |
| **Curator** | Archive/promote notes background process | Planned Phase 5 (P5-07) | 🔄 Planned |
| **Skills guard & quarantine** | Skill validation + quarantine on error | Planned Phase 6 (P6-04) | 🔄 Planned |

### From Qwen Code

| Pattern | InfaixCode Implementation | Files |
|---------|---------------------------|-------|
| **Subagent definition format** | `.infaix/agents/*.md` with frontmatter (name, description, model, tools, disallowedTools) | `docs/HARNESS_FEATURES.md` HF-08 |
| **Fork-context** | `POST /sessions/{id}/fork {fromEventId}` copies events up to fork point | `apps/engine/src/harness.ts` fork route, `packages/store/src/fork.ts`, `docs/HARNESS_FEATURES.md` HF-06 |

---

## Architecture Alignment Check

| DSH/Hermes Pattern | InfaixCode | Match |
|--------------------|------------|-------|
| Event-sourced log | ✅ | `events` table + `listEvents`/`appendEvent` |
| Live/durable split | ✅ | `isLiveOnly()` + `durable` field |
| Hook waterfalls | ✅ | Defined + runner in `packages/runtime/src/hooks.ts` |
| Scoped registrations | ✅ | Settings hierarchy (HF-02) |
| Versioned persistence | ✅ | Forward-only migrations |
| Credential refs | ✅ | Gate-only secrets, route tokens |
| Checkpoint manager | ✅ | `checkpoints.ts` + migration 0002 |
| Context compression | ✅ | `compaction.ts` |
| Fork-context | ✅ | `/fork` endpoint + `fork.ts` |
| Write-time scanning | 🔄 | Planned Phase 5 (P5-02) |
| FTS5 search | 🔄 | Planned Phase 5 (P5-02); a plain search in past sessions exists (`own-tools.ts`) |
| Project notes | ✅ | `apps/engine/src/learn.ts`: the agent proposes, the user approves (OD-35) |
| Skills by the agent | ✅ | `find_skills`, `load_skill`, and a draft after a job, saved only by the user |
| Background commands | ✅ | `apps/engine/src/jobs.ts`, bash with `background: true` |
| Saved long output | ✅ | `apps/engine/src/outputs.ts`, `read_output` |
| Tool work between messages | ✅ | `packages/store/src/history.ts` |
| Curator | 🔄 | Planned Phase 5 (P5-07) |
| Skills quarantine | 🔄 | Planned Phase 6 (P6-04) |
| Subagent spawning | ✅ | Definition format (HF-08) + runner in `harness.ts` |

---

## Implementation Status

| Category | Status | Details |
|----------|--------|---------|
| **Core infrastructure** | ✅ Done | Event log, session manager, spend gate, CLI, web, security |
| **Session control** | ✅ Done | Fork/rewind logic, checkpoints, compaction, checkpoint store |
| **Hook system** | ✅ Done | Hook runner with pre/post waterfall, timeout, stdin/exit handling |
| **Tool registration** | ✅ Done | Per-session scoping, 5 tool implementations (web, notebook, todo, ls, multi-edit) |
| **Subagent framework** | ✅ Done | Definition format, harness runner, task + tool for spawning |
| **Settings hierarchy** | ✅ Done | User/repo/local/CLI scopes with untrusted-repo sanitizing |
| **Brain/FTS memory** | 🔄 Phase 5 | Planned: checkpoint scanner, write-time indexing, FTS5 (P5-02) |
| **Curator** | 🔄 Phase 5 | Planned: archive/promote notes, background job (P5-07) |
| **Skills quarantine** | 🔄 Phase 6 | Planned: skill validation guard, error quarantine (P6-04) |
| **Desktop/web UI** | 🔄 Phase 5+ | Rewind/fork UI, settings editor, skill manager |
| **MCP server support** | ❌ Not planned | Out of Phase 1 scope |
| **Per-route USD budget** | ❌ Phase TBD | Subagent spend slicing, per-child budget enforcement |

---

## Files Added This Session

New implementations from P1-11..P1-15 (checkpoints, fork, compaction, hooks, tools, subagents):

- `apps/engine/src/settings.ts` — Settings hierarchy with untrusted-repo sanitizing
- `apps/engine/src/instructions.ts` — INFAIX.md loader with @import hierarchy
- `apps/engine/src/harness.ts` — Harness runner for session lifecycle + hook waterfalls
- `apps/engine/src/subagents.ts` — Subagent spawning engine with budget slicing
- `packages/runtime/src/hooks.ts` — Hook runner with pre/post waterfalls, timeout, stdin/exit
- `packages/runtime/src/compaction.ts` — Context compression at 85% usage
- `packages/runtime/src/tools/*.ts` — Tool implementations (web, notebook, todo, ls, multi-edit)
- `packages/store/src/checkpoints.ts` — Checkpoint manager with shadow store
- `packages/store/src/fork.ts` — Fork session at event boundary
- `packages/store/migrations/0002_checkpoints.sql` — Checkpoint schema

## References

- `hermes-agent/agent/checkpoints/manager.py` — Checkpoint pattern source
- `hermes-agent/agent/context_compressor.py` — Compaction pattern source
- `deepseek-harness/packages/session-query/` — Session log export patterns
- `deepseek-harness/packages/compaction/` — Compaction command framework
