# InfaixCode

Cedric's own AI coding harness, designed from the OpenCode and DeepSeek Harness lineage plus Pi, Qwen Code and Hermes ideas. One local **engine** owns all state and agent processes. A **spend gate** is the only thing that holds provider keys or talks to model providers. **Workers** (one process per agent) run the Pi SDK. The **CLI** and the **Tauri desktop app** are equal clients of the same engine.

**What it becomes:** your own Claude Code–style coding agent under the InfaixCode name. It covers `INFAIX.md` instructions, slash and custom commands, hooks, checkpoints/rewind, plan mode, subagents, MCP and headless JSON output. On top of that it adds a free-first multi-provider spend gate, desktop + CLI on one live session, parallel agents in worktrees, domain profiles, and long-term memory. It is built from DeepSeek Harness patterns, Hermes memory/skills ideas and the Qwen Code subagent format; the Pi SDK is a replaceable loop library. Nothing is copied from Claude Code. Feature spec: [`docs/HARNESS_FEATURES.md`](docs/HARNESS_FEATURES.md).

**Status (2026-12-16):** architecture v2 complete; Phase 0 audit and validation plan written; **no code yet**. Next step is Phase 0 spikes, after Cedric approves `docs/ai/STATE.md` §"Awaiting approval".

## Start here

| You are… | Read |
|---|---|
| An AI agent | [`AGENTS.md`](AGENTS.md) → [`docs/ai/STATE.md`](docs/ai/STATE.md) → [`docs/ai/TASKS.md`](docs/ai/TASKS.md) |
| Cedric / a reviewer | [`docs/README.md`](docs/README.md) (document index) and [`docs/OPEN_DECISIONS.md`](docs/OPEN_DECISIONS.md) |
| Looking for the design | [`InfaixCode-Architecture-v2/InfaixCode-docs/`](InfaixCode-Architecture-v2/InfaixCode-docs/README.md) (moves to `docs/architecture/` once OD-02 is approved) |

## Layout today

```text
AGENTS.md  CLAUDE.md  README.md  .gitignore  .gitattributes
docs/                      audit, plan, Phase 0 validation, decisions, dependencies
docs/ai/                   state, task board, working decisions, conventions, agent prompts
docs/spikes/               result notes per Phase 0 spike (template inside)
InfaixCode-Architecture-v2/InfaixCode-docs/   eight architecture documents (authoritative)
spikes/                    (created by the first spike) throwaway Phase 0 experiments
```

Target monorepo layout after P1-01: see `docs/REPO_AUDIT.md` §8.2.
