# InfaixCode — Clients Spec: Desktop App and CLI

Date: 2026-12-16 · Status: adopted (Cedric, OD-16); fold into Doc 01 §8–9 and Doc 03 §9–10 at M0-06. Ranks with Docs 03–05; Doc 04 wins on security.

InfaixCode has **two first-class clients**: the desktop app and the CLI. Both attach to the **same engine and the same live sessions**: start in one, continue in the other, approve in either. Neither client holds business logic. Everything goes through `packages/client` (typed API + SSE), so any feature exists in both or is explicitly marked single-client below.

## 1. Shared rules

- **Parity:** every action in §4 exists in both clients unless marked *Desktop-only* or *CLI-only*. A feature is not done until it works in both.
- **Same command registry** (HF-10): slash commands, keybindings meaning and command palette entries come from one engine-served list (`GET /commands`).
- **Same events:** clients render the same event stream; no client-side state that the other client can't reconstruct.
- **Approvals** (tool, plan, spend, skill) appear in every attached client; first decision wins, others update live. Spend/policy approvals require local confirm (Doc 04 §5.2).
- **Performance:** batch token streams to ≤60 Hz; virtualise long lists; cap rendered history (F-6); never block input on the engine.
- **Accessibility:** full keyboard operation in both; desktop meets WCAG AA contrast; respects reduced motion.

## 2. Desktop app — InfaixCode Desktop (Tauri 2 + React)

### 2.1 Shell
- Tray icon (engine status, open, quit app; quitting leaves engine running), single instance, deep links `infaix://session/<id>`, auto-update (signed in Phase 7).
- Starts or attaches to the engine (P2-03). Shows a clear banner if the engine or gate is down, with "Restart engine".

### 2.2 Main layout (Workspace view)
```
┌ Title bar: project ▾ · session title · profile ▾ · model ▾ · mode ▾ · cost/context meter ┐
├────────────┬──────────────────────────────────────────────┬──────────────────────┤
│ Left rail  │ Conversation                                 │ Right panel (tabs)   │
│ Projects   │  messages, streamed                          │  Agents (live tree)  │
│ Sessions   │  tool calls (collapsible, with output)       │  Todos               │
│  (search,  │  inline diffs (accept / reject per hunk)     │  Context & cost      │
│  fork,     │  approvals inline                            │  Checkpoints         │
│  resume)   │ Composer: @mentions, images, / commands,     │                      │
│            │  ! shell, mode switch, send / steer / queue  │                      │
├────────────┴──────────────────────────────────────────────┴──────────────────────┤
│ Bottom panel (toggle): Terminal (xterm.js ↔ engine PTY) · Logs · Problems          │
└──────────────────────────────────────────────────────────────────────────────────────┘
```
- Command palette: Ctrl/Cmd+K (all commands + views + sessions).
- Composer: Enter send, Shift+Enter newline, Esc interrupt, Esc Esc rewind picker, Shift+Tab cycle mode; while running, choose *steer* (inject now) or *queue* (follow-up) (`deliverAs`).

### 2.3 Views (left nav or palette)
| View | Contents | Ticket |
|---|---|---|
| Workspace | §2.2 | P2-04 |
| Command Centre | plan review: task graph, edit, approve/reject | P4-01, P4-08 |
| Agent Monitor | all running agents across sessions; kill, open transcript | P2-04, P4-08 |
| Task Board | graph + kanban by state; retry/cancel | P4-08 |
| Diff Review | per task / per session diffs, integrate, conflicts | P4-05, P4-08 |
| Approvals | pending + history; local-confirm dialogs | P2-04, P2-06 |
| Models & Providers | accounts, keys (via gate, never displayed), models with eligibility, free quota, promotions, sync | P2-07 |
| Usage | cost/tokens by model/day/session/profile | P2-07 |
| Profiles | list, inspect compiled profile, test, default per project | P3-05 |
| Skills | installed, quarantine with findings, approve | P3-04 |
| Agents & Commands | subagent definitions, custom commands, hooks list (read + open in editor) | P2-08, P3-09, P3-10 |
| MCP | servers, status, auth, tools | P3-06 |
| Brain | search notes, inbox/proposals, review, curator flags | P5-05, P5-07 |
| Learning | proposals, eval results, rollback | P6-02, P6-04 |
| Settings | settings layers (user/project/local) editor; policy shown read-only with "change via local confirm" | P2-04, P2-06 |

### 2.4 Visual identity
Dark near-black base, violet accent, dense but readable (Doc 01 §8). Light theme supported. Design tokens in `packages/ui` (colour, spacing, type, radius), shared components (message, tool call, diff, approval card, agent node, meters). Profile colours identify agents.

### 2.5 Desktop-only
Integrated terminal panel, drag-and-drop images/files, side-by-side diff with per-hunk accept, notifications (OS toasts on approval needed / task done).

## 3. CLI — `infaix`

### 3.1 Modes
| Invocation | Behaviour |
|---|---|
| `infaix` | Interactive TUI (pi-tui, F-6), new session in the current repo; starts the engine if needed |
| `infaix -c` / `infaix -r [id]` | Continue last / resume picker (HF-06) |
| `infaix "<prompt>"` | TUI with first prompt sent |
| `infaix -p "<prompt>"` / `infaix run` | Headless (HF-12): `--output-format text|json|stream-json`, stdin piping, exit codes |
| `infaix attach <session>` | Attach to a session started elsewhere (e.g. desktop) |
| `infaix <management command>` | Doc 03 §9 table + `doctor`, `commands`, `agents`, `hooks`, `mcp`, `checkpoints` |

### 3.2 TUI layout
```
 conversation (scrollback; tool calls collapsed to one line, expand with Ctrl+O;
               diffs coloured; approvals as inline prompts)
 ─────────────────────────────────────────────────────────────────────────
 todos (when present, ≤5 lines)          agents: ● coder qwen3 editing a.ts
 ─────────────────────────────────────────────────────────────────────────
 > composer (multiline; @ picker; / menu; ! shell; # memory)
 ─────────────────────────────────────────────────────────────────────────
 status: profile · model · mode · ctx 42% · $0.00 · free 31/50 · engine ok
```
- Keys: Enter send, Shift+Enter or `\`+Enter newline, Esc interrupt, Esc Esc rewind, Shift+Tab mode, Ctrl+O expand tool output, Ctrl+T toggle todos, Ctrl+A agent tree full screen, Ctrl+R history search, Ctrl+C twice exit, Ctrl+D exit.
- Agent tree full screen (Ctrl+A) shows the same data as the desktop right panel.
- Approvals: inline y/n/always/explain; spend approvals require local TTY (never in `-p` without a policy entry, Doc 03 §9).
- Works in Windows Terminal, PowerShell, cmd, macOS Terminal/iTerm2, common Linux terminals; degrades gracefully without colour/Unicode (`--no-color`, ASCII fallback).

### 3.3 CLI-only
Headless/scripting output, piping, shell completion (`infaix completion <shell>`), `doctor`.

## 4. Parity matrix (acceptance checklist)

| Action | Desktop | CLI |
|---|---|---|
| Chat, stream, interrupt, steer/queue | ✔ | ✔ |
| Tool calls with output, diffs | ✔ side-by-side | ✔ unified |
| Approvals (tool/plan/spend/skill) | ✔ | ✔ (TTY) |
| Modes default/accept-edits/plan/bypass | ✔ | ✔ |
| Slash + custom commands, palette | ✔ palette | ✔ `/` menu |
| `@` mentions, images | ✔ | ✔ (images by path/paste where terminal supports) |
| Checkpoints / rewind / fork / resume | ✔ | ✔ |
| Agent tree, todos, context & cost | ✔ | ✔ |
| Plan review (task graph) | ✔ graph | ✔ list/tree + edit in $EDITOR |
| Models, providers, usage, credits | ✔ views | ✔ commands |
| Profiles, skills, MCP, hooks, subagents | ✔ views | ✔ commands |
| Brain, learning | ✔ views | ✔ commands |
| Integrated terminal | ✔ | n/a (is a terminal) |
| Headless JSON | n/a | ✔ |

## 5. Tickets and acceptance

Already planned: P2-01 CLI core, P2-02 CLI management, P2-03 desktop shell, P2-04 desktop UI + `packages/ui`, P2-05 terminal, P2-06 local confirm, P2-07 Models & Providers, P2-08…P2-11 (HF), P4-08 orchestration views, plus the per-view tickets in §2.3.

Added:
- **P2-12 — Client parity suite.** Scripted E2E that runs each §4 row against both clients (CLI via headless driver + PTY harness; desktop via Playwright on the web build) on one engine. Runs in CI. A row may be `n/a` only as listed in §4.
- **P2-13 — Design system.** `packages/ui` tokens and core components (§2.4) with a component gallery page; dark + light; contrast check in CI. Must land before P2-04 views are split between agents.

Phase 2 acceptance adds: the parity suite is green for all rows available in Phase 2; a session started in desktop is continued in `infaix -c` with identical history and vice versa; an approval raised while both clients are open is decided in one and disappears from the other within 1 s.
