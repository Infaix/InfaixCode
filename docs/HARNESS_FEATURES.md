# InfaixCode — Coding-Agent Experience Spec (HF)

Date: 2026-12-16 · Status: **Accepted by Cedric's instruction (2026-12-16); to be folded into Doc 03/06 at M0-06 (OD-15).** Until then this file is normative for the features below and ranks with Docs 03/04/05. Where it conflicts with Doc 04 (security), Doc 04 wins.

## 1. Purpose

InfaixCode is Cedric's own coding agent harness: a full replacement for a Claude Code–style workflow, under his name, with his own engine. Docs 01–07 specify the engine, spend gate, orchestration, memory and learning, but not the **day-to-day coding-agent experience**: instruction files, slash commands, hooks, checkpoints, plan mode and so on. This spec adds those features as InfaixCode-owned features with ticket IDs, so v1 is a complete daily driver and not only infrastructure.

**What InfaixCode is built from:**

| Source | What InfaixCode takes | How |
|---|---|---|
| **DeepSeek Harness** (ADR-003) | Event-sourced session log, live vs durable events, pre/post hook waterfalls, scoped reversible registrations, versioned persistence, credential references | Re-implemented as InfaixCode code (engine, store, hooks HF-07) |
| **Hermes Agent** (ADR-004) | Frozen-snapshot memory, write-time scanning, FTS5 session search, curator, skills guard and quarantine | Partly re-implemented: undo points, context compression, search in past sessions, notes per project that the user approves, skills the agent suggests. Not built: the Brain (FTS5 index, frozen snapshot), curator, skills guard and quarantine |
| **Qwen Code** (ADR-004) | Subagent definition format (Markdown + frontmatter), fork-context idea | Import format for profiles and subagents (HF-08) |
| **OpenCode** | Product reference only: client/server split, TUI-first UX, multi-provider (ADR-001 rejected embedding it) | Patterns only |
| **Claude Code** (public behaviour only) | Feature checklist for the user experience in §3. **No code, prompts or assets copied**; Claude Code is proprietary | Behaviour re-specified here |
| **Pi SDK** (ADR-002) | The single-agent tool loop (streaming, compaction, provider plumbing) | Library behind `AgentRuntime`; replaceable (`pi-ai` + own loop contingency) |

Everything a user sees or configures (commands, instruction files, hooks, permissions, settings, UI) is InfaixCode's own and must not depend on Pi-specific behaviour leaking through. If Pi is swapped, these features keep working.

## 2. Naming

- Product: **InfaixCode**. CLI binary: `infaix`. Desktop: InfaixCode Desktop.
- Project folder: `<repo>/.infaix/` (Doc 03 §12). Project instruction file: **`INFAIX.md`**.
- User folder: logical `<config>/` (OD-03).

## 3. Feature set (parity checklist)

| HF | Feature | Behaviour (normative) | Ticket | Phase |
|---|---|---|---|---|
| HF-01 | **Project instructions** | Load and concatenate, in order: `<config>/INFAIX.md` (user), `<repo>/INFAIX.md`, `<repo>/.infaix/INFAIX.local.md` (git-ignored), and `INFAIX.md` in subdirectories when files there are touched. Compatibility: if no `INFAIX.md` exists, read `AGENTS.md`, then `CLAUDE.md`. `@path` imports inside these files (max depth 4). Injected via `before_agent_start`. Shown and editable via `/memory`. | P1-11 | 1 |
| HF-02 | **Settings hierarchy** | `<config>/settings.yaml` < `<repo>/.infaix/settings.yaml` (committed) < `<repo>/.infaix/settings.local.yaml` (ignored) < CLI flags. Settings cover model defaults, permission mode, allow/deny rules, hooks, env, status line. Security/spend policy stays in `policy.yaml` (Doc 04), which settings can only tighten, never loosen. | P1-11 | 1 |
| HF-03 | **Full tool set** | Beyond P1-10 (`read, edit, write, bash, grep, glob`): `ls`, `multi_edit` (atomic multiple edits to one file), `notebook_edit` (.ipynb), `todo_write` (task list shown in both clients), `web_fetch` (engine fetch → markdown, egress permission, size cap), `web_search` (pluggable search backend; none configured → tool hidden). All via `ToolHost`, all permission-checked. | P1-12 | 1 |
| HF-04 | **Context management** | Live context-usage meter (tokens/limit) in events; auto-compaction at a configurable threshold (default 85%); manual `/compact [focus]`; compaction is a metered gate request (OD-10); a `PreCompact` hook point. | P1-13 | 1 |
| HF-05 | **Checkpoints and rewind** | Before each turn's first file mutation, snapshot affected files into a per-session shadow store (content-addressed under `<data>/checkpoints/`, not the user's git). `/rewind` (or Esc Esc) lists turns and restores **code**, **conversation**, or **both**. Bash side effects are not reversible and are labelled so. Retention: 30 days or session delete. | P1-14 | 1 |
| HF-06 | **Sessions: continue, resume, fork** | `infaix -c` continues the last session in this project; `infaix -r [id]` picks a session; fork a session from any message into a new session (copy events up to that point). Engine endpoints: `POST /sessions/{id}/fork {fromEventId}`. | P1-15 (engine), P2-01 (CLI) | 1–2 |
| HF-07 | **User hooks** | Configured in settings (HF-02). Events: `SessionStart`, `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `Notification`, `PreCompact`, `Stop`, `SubagentStop`. A hook is a command run with JSON on stdin; exit 0 = continue, exit 2 = block with stderr shown to the agent, JSON stdout may modify input/add context. Runs through the sandbox/guarded mode, with a timeout, as the user. Hooks can never grant permissions, approve spend or edit `policy.yaml` (Doc 04 wins). Implements DSH-style waterfalls. | P3-09 | 3 |
| HF-08 | **Subagents (single-agent delegation)** | A `task` tool lets the main agent hand a sub-task to a subagent definition (`.infaix/agents/*.md`, `<config>/agents/*.md`; Qwen/Claude-compatible frontmatter: name, description, model, tools, disallowedTools). The engine spawns it as a child worker with its own context, route token and budget slice, read-only by default, and returns a summary. It runs through the orchestrator as a one-node child task (ADR-012: no peer messaging). `/agents` lists and creates definitions. | P3-10 | 3 |
| HF-09 | **Permission modes** | Session modes: `default` (ask per rules), `accept-edits` (file edits in worktree auto-allowed), `plan` (read-only tools only; agent must call `exit_plan` with a plan the user approves), `bypass` (all tool asks auto-allowed **inside the sandbox only**; unavailable in guarded mode; never affects spend or hardline rules). Shift+Tab cycles modes in the CLI. | P2-09 | 2 |
| HF-10 | **Slash commands** | Built-ins: `/help /clear /compact /model /profile /cost /context /rewind /resume /fork /permissions /mode /memory /init /agents /mcp /skills /hooks /status /config /doctor /bug /exit`. `/init` analyses the repo and drafts `INFAIX.md`. Custom commands: `.infaix/commands/*.md` and `<config>/commands/*.md` with frontmatter (`description`, `argument-hint`, `allowed-tools`, `model`), `$ARGUMENTS`/`$1..$n`, `@file` and `!cmd` expansion (the latter permission-checked). Same command registry in CLI and desktop. | P2-08 | 2 |
| HF-11 | **Input UX** | `@` fuzzy file/folder mention (git-aware), image paste/drag for multimodal models (sent only to routes with image capability), `!` prefix runs a shell command and adds output to context, multiline input, prompt history, Esc to interrupt, Esc Esc to rewind, `#` to append a line to `INFAIX.md`. Desktop equivalents. | P2-10 | 2 |
| HF-12 | **Headless and scripting** | `infaix -p "<prompt>"` / `infaix run` with `--output-format text|json|stream-json`, `--input-format stream-json`, stdin piping, `--max-turns`, `--allowed-tools`, `--permission-mode`, exit codes. The typed `packages/client` is published as the InfaixCode SDK. | P2-11 | 2 |
| HF-13 | **Status line and cost** | Default status line: profile, model, mode, context %, session cost, free-quota left. User-configurable command status line (settings). `/cost` and `/context` breakdowns. | P2-01 (extend) | 2 |
| HF-14 | **MCP client** | Engine-owned MCP manager (OD-08) with stdio and Streamable HTTP servers configured in settings (`mcpServers`), per-profile allowlists, `/mcp` to list/auth/toggle. MCP prompts appear as slash commands. | P3-06 (extend) | 3 |
| HF-15 | **Doctor and diagnostics** | `infaix doctor`: engine/gate health, Node version, sandbox mode, keyring, git longpaths, provider reachability, disk. | P2-08 | 2 |
| HF-16 | **IDE bridge** | VS Code extension: diff view for agent edits, send selection/diagnostics as context, attach to the running engine. JetBrains later. | P7-08 | post-v1 |

**Beyond Claude Code (already in Docs 01–07, kept):** free-first multi-provider spend gate, desktop + CLI on one live session, worker-per-agent isolation, parallel worktrees with integrator, domain profiles (Roblox/Godot/Blender), InfaixBrain + Curator, bounded learning.

## 4. Interfaces this spec adds (fold into Doc 03 at M0-06)

- Events: `context.usage`, `checkpoint.created`, `session.forked`, `mode.changed`, `hook.ran` (durable), `todo.updated` (durable).
- API: `POST /sessions/{id}/fork`, `GET /sessions/{id}/checkpoints`, `POST /sessions/{id}/rewind {checkpointId, scope: code|conversation|both}`, `PUT /sessions/{id}/mode`, `GET /commands`, `POST /sessions/{id}/compact`.
- Store tables: `checkpoints(id, session_id, event_id, created_at)`, `checkpoint_files(checkpoint_id, path, blob_sha, existed)`, `todos(session_id, json, updated_at)`.
- Contracts: `SubagentDefinition`, `HookConfig`, `CommandDefinition`, `Settings` (Zod).

## 5. Security rules for these features (Doc 04 wins on conflict)

1. Hooks, custom commands, subagent definitions and instruction files from a repo are **untrusted on first open**: the first session in a new repo shows them and asks once (local confirm) before hooks or `!cmd` expansions run.
2. `bypass` mode never applies to spend, hardline blocklist, `policy.yaml`, or paths outside the worktree.
3. `web_fetch` content is marked untrusted in context; it can't trigger approvals.
4. Subagents get their own route token and a budget slice, never the parent's token.
5. Checkpoint store has user-only permissions and is excluded from sandbox write roots.

## 6. Acceptance (added to phase exits)

- Phase 1: HF-01 loads `INFAIX.md` hierarchy and `AGENTS.md` fallback; HF-03 tools pass unit + permission tests; HF-04 auto-compaction fires and is metered; HF-05 rewind restores code and conversation exactly (byte compare); HF-06 fork produces identical history up to the fork point.
- Phase 2: every HF-10 built-in works in CLI and desktop; a custom command with `$ARGUMENTS` runs; plan mode blocks all write tools; `-p --output-format stream-json` output validates against the event schema.
- Phase 3: hook exit 2 blocks a `bash` call and the agent sees the reason; a hook can't approve spend (test); a subagent returns a summary within its budget slice and can't exceed it.
- v1: Cedric runs a week of real work using only `infaix` / desktop, without needing another coding harness.
