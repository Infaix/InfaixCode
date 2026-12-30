# InfaixCode

Your own AI coding harness, designed from the OpenCode and DeepSeek Harness lineage plus Pi, Qwen Code and Hermes ideas. One local **engine** owns all state and agent processes. A **spend gate** is the only thing that holds provider keys or talks to model providers. **Workers** (one process per agent) run the Pi SDK. The **CLI** and the **Tauri desktop app** are equal clients of the same engine.

**What it becomes:** your own Claude Code–style coding agent under the InfaixCode name. It covers `INFAIX.md` instructions, slash and custom commands, hooks, checkpoints/rewind, plan mode, subagents, MCP and headless JSON output. On top of that it adds a free-first multi-provider spend gate, desktop + CLI on one live session, parallel agents in worktrees, domain profiles, and long-term memory. It is built from DeepSeek Harness patterns, Hermes memory/skills ideas and the Qwen Code subagent format; the Pi SDK is a replaceable loop library. Nothing is copied from Claude Code. Feature spec: [`docs/HARNESS_FEATURES.md`](docs/HARNESS_FEATURES.md).

**Status (2026-12-21):** architecture v2 complete; Phase 0 partly validated; **working code** — engine, gate, worker, Node CLI, Rust CLI/TUI, web app, a Tauri shell, and a Rust GPUI desktop (`apps/desktop-gpui`) with Chat, Dev, and Cowork. The terminal client stays separate. Built ahead of the Phase 0 exit with recorded deviations (OD-17…OD-28). Run Node CLI: `npm run infaix` (REPL) or `npm run infaix -- -p "<task>"`. Rust CLI: [`apps/cli-rs/README.md`](apps/cli-rs/README.md). GPUI desktop: [`apps/desktop-gpui/README.md`](apps/desktop-gpui/README.md). Tauri shell: [`apps/desktop/README.md`](apps/desktop/README.md). Test: `npm test`. The TUI and the GPUI window use the navy palette in `DESIGN.md`. The web app is an IDE workbench: files, editor, before/after changes, agent chat, token spend for today, this week, and this month, and theme skins.

API keys: paste them in the app under **Providers**, or edit `%USERPROFILE%\InfaixCode\api-keys.env` in Notepad and click **Reload keys**. `infaix keys` prints that path. OpenCode Go uses `OPENCODE_API_KEY`. Open a local folder from the top bar (**Open** / **Browse**); the Files rail lists it.

## Install on Windows

Once there is a release: download `InfaixCode-Setup-x.y.z.exe` from the [releases page](https://github.com/Infaix/InfaixCode/releases) and open it. It needs 64-bit Windows 10 (version 1903) or newer and no administrator rights. The update button in the app gets later versions. Building and publishing releases: [`docs/RELEASING.md`](docs/RELEASING.md).

## Start here

| You are… | Read |
|---|---|
| An AI agent | [`AGENTS.md`](AGENTS.md) → [`docs/ai/HANDOFF.md`](docs/ai/HANDOFF.md) → [`docs/ai/STATE.md`](docs/ai/STATE.md) → [`docs/ai/TASKS.md`](docs/ai/TASKS.md) |
| A reviewer | [`docs/README.md`](docs/README.md) (document index) and [`docs/OPEN_DECISIONS.md`](docs/OPEN_DECISIONS.md) |
| Looking for the design | [`InfaixCode-Architecture-v2/InfaixCode-docs/`](InfaixCode-Architecture-v2/InfaixCode-docs/README.md) (moves to `docs/architecture/` once OD-02 is approved) |

## Layout today

```text
AGENTS.md  CLAUDE.md  README.md  package.json (imports aliases, npm scripts; no dependencies)
apps/engine/      HTTP API + SSE, supervisor, settings, commands, hooks wiring; public/ = web app
apps/gate/        spend gate (only holder of provider keys), own SQLite DB
apps/worker/      one process per agent run (JSONL over stdio)
apps/cli/         Node infaix CLI: REPL, headless -p, engine client
apps/cli-rs/      Rust infaix CLI/TUI: same engine over HTTP+SSE
apps/desktop/     Tauri 2 shell around the engine web UI
apps/desktop-gpui/ Rust GPUI desktop: Chat, Dev, Cowork. Terminal client stays apps/cli-rs
apps/updater/     Updates: an installed copy from signed GitHub releases, a checkout through git; never touches your data
packaging/        Windows installer (NSIS), pinned Node, licences    scripts/release/  version, key, package, installer test
packages/         contracts, platform, security, store (+ migrations), runtime (agent loop, tools, compaction, hooks)
tests/            node:test suites incl. tests/e2e-harness.test.ts (real processes)
docs/             audit, plan, decisions, HARNESS_FEATURES, CLIENTS_SPEC; docs/ai/ = agent working files
docs/spikes/      Phase 0 result notes          spikes/  throwaway Phase 0 experiments
DESIGN.md         web, TUI, and GPUI visual direction (Hermes navy plus named theme skins)
InfaixCode-Architecture-v2/InfaixCode-docs/   eight architecture documents (authoritative)
```

Planned monorepo layout (pnpm workspace, P1-01): `docs/REPO_AUDIT.md` §8.2 — not adopted yet (OD-18).

## Licence

InfaixCode is open source under the [MIT License](LICENSE), from version 1.0.1. Parts made by others keep their own licences; an installed copy has their texts in its `licenses` folder. The names INFAIX and InfaixCode and their logos are not part of the licence.
