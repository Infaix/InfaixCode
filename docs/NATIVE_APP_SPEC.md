# InfaixCode Native App — Chat · Dev · Cowork (spec sheet)

Status: **adopted for the client, 2026-12-21 (OD-26, OD-28).** The desktop app is Rust. The terminal client stays separate. The Node engine, gate, and worker stay. It changes CLIENTS_SPEC §2 (Tauri 2 + React desktop) OD-26 is decided; OD-27 (box backend) is still recommended. Tickets NA-01…NA-10 are on `docs/ai/TASKS.md`; cards in `docs/ai/PHASES.md` → "Native app track". The Tauri shell and web UI stay the shipped desktop until the Chat and Dev tabs are usable.

Rank: same as `CLIENTS_SPEC.md`. Doc 04 wins on anything security-related. Orchestration rules come from Doc 03 §6 and Phase 4 in `docs/ai/PHASES.md`; this spec builds the Cowork tab on top of Phase 4, it does not replace it.

---

## 1. Goal

A native Rust desktop app (GPUI) with three top-level tabs:

| Tab | What it is | Feels like |
|---|---|---|
| **Chat** | Plain multi-model conversations. No project needed. | ChatGPT / Claude app |
| **Dev** | Editor + agent that shows everything the agent reads, runs and changes, with per-hunk accept/reject. | Cursor, Zed agent panel |
| **Cowork** | A team of AI agents (Dots) that lock onto one goal and keep working, together, each inside its own isolated box, until a check proves the goal is met. | OpenDots / OpenBot coworkers + a swarm |

The Rust CLI/TUI (`apps/cli-rs`) stays as it is and keeps parity with Chat and Dev (CLIENTS_SPEC §4). Cowork gets read/control commands in the CLI (§8.4), not a full TUI board in v1.

## 2. Architecture

```
┌──────────────── apps/desktop-gpui (Rust, GPUI) ────────────────┐
│  Chat tab      Dev tab                    Cowork tab           │
│  ── shared: engine client · event store · theme · palette ──   │
└──────────────┬─────────────────────────────────────────────────┘
               │ HTTP + SSE (today's engine API), later ACP
┌──────────────┴──────── Node engine (unchanged core, OD-24) ────┐
│ sessions · agent loop · tools · checkpoints · hooks · subagents │
│ orchestrator (Phase 4) · missions (§6) · MCP manager (P3-06)   │
└───────┬─────────────────────────────┬──────────────────────────┘
        │ every model call             │ box lifecycle
   gate (spend, keys)            box manager (§7) → microVM per Dot
```

Rules:
1. **The core stays in Node** (OD-24). The GPUI app is a client. It imports nothing from `packages/*`; it speaks the engine's wire contracts only (dependency rule, AGENTS.md §3.2).
2. Rust-native pieces that live **in the client**, because they are UI: text buffer, syntax highlight, terminal grid, git status/diff view.
3. Rust-native pieces that live **next to the engine** as separate binaries, because Node is weak there: the box manager (§7). The engine talks to it over a local socket.
4. Keys never leave the gate. Boxes and the app never see a provider key (Doc 04).
5. Protocols: the engine adds an **ACP** server adapter (so Zed and this app can drive it) and keeps **MCP** for tools (P3-06). The event stream uses **AG-UI** event names where one fits, so a web client can reuse it.

## 3. Shared shell (all tabs)

- Title bar: tab switcher (Chat · Dev · Cowork), project ▾, model ▾, mode ▾, spend meter (today / this run), engine status dot.
- Command palette Ctrl+K: commands, sessions, files, missions.
- Approvals tray: one place for every pending approval from any tab, with the tab and agent that asked.
- Notifications: Cowork mission done/stuck/out of budget; approval waiting.
- Starts or attaches to the engine exactly like the Tauri shell (P2-03): reads `INFAIX_HOME` / `run/engine.json`, leaves the engine running on close, single instance, tray.
- Keyboard first; every action has a palette entry. Dark and light themes from `DESIGN.md` tokens.

## 4. Chat tab

- Left: conversation list (search, pin, folders). Right: conversation.
- Any model the gate lists; switch model mid-conversation; compare mode (same prompt to 2–3 models side by side).
- Attachments: images, files, pasted text. Markdown, code blocks with copy, math.
- No tools by default (read-only `web_fetch` opt-in). A conversation can be **promoted** to a Dev session (keeps history, adds a project root) or to a Cowork mission (becomes the goal text).
- Memory: per-conversation only in v1. Project memory belongs to Dev.

Acceptance: send/stream/stop, model switch, compare mode on 2 models, promote to Dev keeps all messages.

## 5. Dev tab — "shows you everything"

### 5.1 Layout
```
┌ Files │ Editor (tabs, splits)                          │ Agent panel ┐
│ tree  │  inline diff hunks: ✓ accept  ✗ reject  ↺ edit │ conversation │
│ git ● │  gutter: git change, agent change, diagnostics │ tool timeline│
│ search│                                                │ todos        │
├───────┴────────────────────────────────────────────────┴──────────────┤
│ Terminal · Problems · Agent activity · Checkpoints                    │
└───────────────────────────────────────────────────────────────────────┘
```

### 5.2 What "everything" means
Every agent step is visible and clickable, live:
- **Reads:** each file read opens a ghost tab and highlights the read range.
- **Searches:** grep/glob queries and hit lists.
- **Edits:** shown as diff hunks in the editor, not just in chat. Accept/reject per hunk, per file, or all. Rejected hunks are reported back to the agent as feedback.
- **Commands:** each bash/tool command appears in the Agent activity panel with its live output; long-running ones get their own terminal tab.
- **Checkpoints:** a timeline; click to preview the tree at that point, rewind (existing rewind API).
- **Context:** what is in the model context right now (files, instructions, tokens, cost).

### 5.3 Editor
- Buffer: `ropey`. Syntax and outline: `tree-sitter` (bundled grammars for TS/JS, Rust, Python, JSON, TOML, Markdown, GDScript, Lua first).
- Multi-cursor, find/replace, go-to-file, go-to-symbol (tree-sitter), splits.
- LSP client: spawns language servers (`rust-analyzer`, `typescript-language-server`, …) as separate processes; diagnostics feed the Problems panel and the agent's context on request.
- Inline AI: select code → Ctrl+K → instruction → diff hunk in place (same accept/reject).
- Autocomplete is **out of v1** (cost and latency; revisit with a local model).

### 5.4 Terminal
- PTY: `portable-pty` (ConPTY on Windows). Grid/VT: `alacritty_terminal`. Rendered in GPUI. Replaces the node-pty plan for P2-05 in this app.
- Agent commands and user terminals are separate tabs; the agent never types into a user terminal.

### 5.5 Git
- `gix` for status, diff, blame, log in the UI (read-only). Writes (commit, branch) go through the engine's existing git path so permissions and hooks apply.

Acceptance: open a folder; agent edits two files; both appear as hunks; accept one, reject one; rejected hunk reaches the agent; every read/command of that turn is listed in Agent activity; rewind to before the turn restores both files byte-exact.

## 6. Cowork tab — persistent swarms

### 6.1 Concepts
- **Dot**: a named agent with a role, a profile/model, a memory log, permissions, and its own **box** (§7).
- **Mission**: a goal + a **done-check** + a budget + a team of Dots. A mission runs until the done-check passes or a stop rule fires (§6.4).
- **Board**: the mission's shared blackboard: subtasks (claim/doing/done/blocked), findings, decisions, check history.

### 6.2 Roles (v1 set)
| Role | Does | Writes code? |
|---|---|---|
| Lead | Splits the goal into subtasks (Phase 4 task graph), assigns, replans after failures | no |
| Scout | Reads code/docs/web, posts findings to the board | no |
| Builder | Implements one subtask in its box/worktree | yes |
| Critic | Reviews builders' diffs, attacks weak spots, files new subtasks | no |
| Verifier | Runs the done-check and reports evidence | no (runs commands) |

Default team: 1 Lead, 1 Scout, 2 Builders, 1 Critic, 1 Verifier. `maxParallel` from Phase 4 config caps how many run at once.

### 6.3 The loop
1. **Define.** User writes the goal and picks a done-check (required). Types: `command` (exit 0, e.g. `npm test`), `tests` (named test files pass), `http` (URL returns 200 + text), `review` (a Critic verdict — weakest, warned in UI). User approves the Lead's plan (P4-01 rule: planner only proposes).
2. **Swarm.** Scheduler (P4-02) runs Dots on subtasks. Builders work in their own worktree (P4-03) inside their own box. Findings and diffs post to the board.
3. **Integrate.** Integrator queue (P4-05) merges builder branches in dependency order; conflicts become subtasks, never auto-resolved.
4. **Check.** Verifier runs the done-check on the integrated tree.
5. **Persist.** Fail → failure output becomes new subtasks; Dots retry with a different approach or rewind to a checkpoint (P4-06 retry policies). Pass → mission done, summary + diff for user review.
6. **Resume.** All state is in the store. A heartbeat resumes running missions after app/engine restart (P4-07).

### 6.4 Stop rules (persistence must not burn money)
A mission stops when the first of these fires, and says which:
- done-check passes → **Done** (user still reviews before anything lands in the main branch);
- mission budget spent → **Out of budget** (gate enforces per-mission cap, same mechanism as `route_tokens.budget_usd`);
- attempt limit (default 8 check runs) → **Stuck**;
- no progress: same failure signature N times (default 3) or no board change for M heartbeats → **Stuck, needs you**;
- user pause/stop.
Paid escalation follows P4-06: never without a grant.

### 6.5 Cowork UI
```
┌ Missions │ Mission: "make CI green"   ● running  $0.42 / $2.00  check 3/8 ┐
│ list     ├──────────────┬────────────────────────────┬──────────────────┤
│          │ Team         │ Board                      │ Selected Dot      │
│          │ ◉ Lead       │ todo │ doing │ done │ block│  live screen of   │
│          │ ◉ Scout      │ cards with owner Dot       │  its box (term /  │
│          │ ◉ Builder×2  │ Findings feed              │  browser / files) │
│          │ ◉ Critic     │ Check history (pass/fail,  │  its notes log    │
│          │ ◉ Verifier   │  output, timing)           │  chat with it     │
└──────────┴──────────────┴────────────────────────────┴──────────────────┘
```
- Talk to the whole team (goes to Lead) or to one Dot. Messages are steering, not restarts.
- Each Dot card: state, current subtask, spend, last action, box status.
- "Watch box" shows the Dot's terminal and, if enabled, its browser.

Acceptance: mission "make failing test X pass" with a `tests` check on a fixture repo, echo/local model: plan approved, ≥2 Dots work in parallel, one failed check produces a new subtask, second check passes, mission Done; kill the engine mid-mission → restart → mission resumes from the board; budget cap of $0 with a paid route → Out of budget, no paid call.

## 7. Boxes — isolated computer per Dot

Each Dot runs tools inside a **box**: a small Linux microVM with the project mounted (or a worktree copied in), a shell, optional headless browser, CPU/memory limits and an egress allow-list.

| Backend | Platforms | Why |
|---|---|---|
| **microsandbox** (Rust, Apache-2.0) | Windows (WHP), macOS (Apple Silicon), Linux (KVM) | Only candidate with native Windows; Rust SDK + MCP server |
| **BoxLite** (Apache-2.0) | macOS, Linux, Windows via WSL2 | Embeddable, no daemon, secret injection, `allow_net` |
| `none` (today) | all | Worktree only, no isolation. Allowed only in `default`/`plan` modes with approvals on (OD-21 stays) |

Rules:
- Box manager is a separate Rust binary (`apps/boxd`), owned by the engine, one box per Dot per mission, destroyed on mission end (kept on Stuck for inspection, with a TTL).
- **No provider keys in a box.** Model calls go box → engine → gate. Other secrets only through the gate's injection path (Doc 04).
- Network default deny; allow-list per mission (package registries on by default, editable).
- Files leave a box only as a diff on the Dot's branch, through the integrator.
- If no backend works on the machine, Cowork still runs with `none` and shows a red "not isolated" banner; bypass stays disabled.
- macOS desktop boxes (Cua / Lume) are out of v1.

## 8. Engine additions (wire contracts)

8.1 **Missions API**: `POST /v1/missions`, `GET /v1/missions[/:id]`, `POST /v1/missions/:id/{approve-plan,pause,resume,stop,message}`, `GET /v1/missions/:id/events` (SSE). Events: `mission.*`, `dot.*`, `board.*`, `check.*`, `box.*`.
8.2 **Store**: new migration — `missions`, `dots`, `board_items`, `check_runs`, `dot_notes`, `boxes` (forward-only; `packages/store/migrations` is single-writer).
8.3 **Gate**: per-mission budget scope (reuse the route budget mechanism), spend events tagged with mission + Dot.
8.4 **CLI**: `infaix mission new|list|show|pause|resume|stop|say` and `infaix mission watch <id>` (streams board events).
8.5 **ACP adapter**: engine speaks ACP over stdio (`infaix acp`) so Zed and the GPUI app can use it as an agent.

## 9. Reference repos (verified 2026-12-21)

| Repo | License | Take |
|---|---|---|
| zed-industries/gpui | Apache-2.0 | UI framework |
| Gentleman-Programming/gentle-shell-gpui no license file — read only, do not copy | GPUI workspace with tiling panes, terminals, git — closest template |
| zed-industries/zed | GPL/AGPL (mostly) | **Design reference only** — agent panel, inline diffs, terminal in GPUI. Do not copy code |
| lapce/lapce | Apache-2.0 | Rust editor whose code we may reuse (LSP client, editor model) |
| ropey/ropey · tree-sitter/tree-sitter | MIT | Buffer, syntax |
| helix-editor/helix | MPL-2.0 | Selection/syntax patterns; file-level copyleft if copied |
| alacritty/alacritty (`alacritty_terminal`) · wezterm/wezterm (`portable-pty`) | Apache-2.0 / MIT | Terminal |
| GitoxideLabs/gitoxide · rust-lang/git2-rs | Apache-2.0/MIT | Git read |
| voideditor/void · cline/cline · continuedev/continue | MIT / Apache-2.0 | Dev-tab UX: hunk review, approvals, checkpoints |
| anomalyco/opencode · openai/codex | MIT / Apache-2.0 | Agent loop and TUI reference (Codex is Rust) |
| CopilotKit/OpenDots → CopilotKit/OpenBot | MIT | Dots model: persistent coworker with its own computer, roles, permissions. OpenDots is unmaintained; follow OpenBot |
| paperclipai/paperclip | MIT | Org/goal/budget/heartbeat model for missions |
| OpenHands/OpenHands | MIT | Sandboxed agent runtime, event stream |
| ruvnet/ruflo (ex claude-flow) · crewAIInc/crewAI | MIT | Swarm roles and coordination patterns |
| superradcompany/microsandbox · boxlite-ai/boxlite · libkrun/libkrun · firecracker-microvm/firecracker | Apache-2.0 | Boxes |
| trycua/cua | MIT | Later: GUI/computer-use inside boxes |
| bytecodealliance/wasmtime · denoland/deno | Apache-2.0 / MIT | Sandboxed skills/plugins (later) |
| agentclientprotocol/agent-client-protocol · modelcontextprotocol/rust-sdk · ag-ui-protocol/ag-ui | Apache-2.0 / MIT | Protocols |
| everruns/everruns · liquidos-ai/autoagents · 0xPlaygrounds/rig | MIT/Apache | Durable runs; Rust agent libs only if the core ever moves to Rust |
| tokio-rs/tracing · open-telemetry/opentelemetry-rust · langfuse/langfuse | MIT / Apache / MIT | Tracing; gate → OTel → Langfuse |

Every new dependency goes into `docs/DEPENDENCY_REGISTER.md` with an exact pinned version before use (AGENTS.md rule 6).

## 10. Tickets (proposed IDs, `NA-xx`)

Order: NA-01 → NA-02 → (NA-03 ∥ NA-04) → NA-05 → NA-06 → Phase 4 core (P4-01…P4-07) → NA-07 → NA-08 → NA-09 → NA-10.

| ID | Title | Depends | Acceptance (short) |
|---|---|---|---|
| NA-01 | GPUI spike on Windows 11 | — | Window, text input, 10k-line scroll at 60 fps, IME, high-DPI; result note `docs/spikes/NA-01.md`. Go/no-go for OD-26 |
| NA-02 | `apps/desktop-gpui` shell: engine attach, tabs, palette, approvals tray | NA-01, OD-26 | §3 behaviours; engine stays up on close |
| NA-03 | Chat tab | NA-02 | §4 acceptance |
| NA-04 | ACP adapter in engine (`infaix acp`) | — | Zed connects and runs an echo turn |
| NA-05 | Dev tab: editor (ropey, tree-sitter), file tree, agent panel, activity timeline, hunk review | NA-02 | §5 acceptance |
| NA-06 | Dev tab: terminal (portable-pty + alacritty_terminal), git (gix), LSP | NA-05 | ConPTY shell works; diagnostics shown; git status matches CLI |
| NA-07 | Missions engine: tables, API, done-check runner, stop rules, heartbeat | P4-01…P4-07 | §6.3–6.4 tests incl. restart and $0 budget |
| NA-08 | Box manager `apps/boxd` + microsandbox backend, `none` fallback | OD-27 | Dot runs `npm test` in a box; no key visible in box env; egress deny verified |
| NA-09 | Cowork tab UI | NA-02, NA-07 | §6.5 acceptance |
| NA-10 | CLI `infaix mission *` | NA-07 | §8.4 commands, exit codes |

Security-relevant (need a separate review session, AGENTS.md rule 7): NA-04, NA-07 (budget), NA-08.

## 11. Decisions needed (to record in `docs/OPEN_DECISIONS.md` by its owner)

- **OD-26** — Desktop client becomes GPUI (`apps/desktop-gpui`) instead of Tauri + React; Tauri shell stays until NA-03 + NA-05 pass. **Decided 2026-12-21.**
- **OD-27** — Sandbox backend for Cowork boxes: microsandbox first (native Windows), BoxLite second, `none` fallback with banner. Recommended; resolves part of OD-21 for Cowork only.
- Open questions for Cedric: compare-mode cost limits in Chat; whether Dots may browse the web by default; mission default budget; whether Cowork needs Slack/voice channels (OpenBot has them; out of v1 here).
- **OD-26** and **OD-28** are decided: the desktop is GPUI, the terminal client stays `apps/cli-rs`, and the Node engine stays.

## 12. How the reference repos fit (2026-12-21)

Cedric named these repositories as the working set. Re-implement the pattern. Do not copy GPL/AGPL code (Zed, and any file we have not checked). `gentle-shell-gpui` has no licence file: read only.

| Job | Repo | What we take |
|---|---|---|
| Desktop UI | [gpui](https://github.com/zed-industries/gpui) 0.3.0, Apache-2.0 | Window, flex layout, text input, virtual lists. Windows uses Direct3D 11. |
| Shell layout | [gentle-shell-gpui](https://github.com/Gentleman-Programming/gentle-shell-gpui) | Read-only: tiling panes, a terminal pane, git status. |
| Editor UX | [zed](https://github.com/zed-industries/zed), [helix](https://github.com/helix-editor/helix) | Design only for Zed (GPL/AGPL). Helix is MPL-2.0: selection and syntax ideas, file-level copyleft if any file is copied. |
| Buffer and syntax | [ropey](https://github.com/cessen/ropey) 1.6.1, [tree-sitter](https://github.com/tree-sitter/tree-sitter) | Dev editor buffer. Tree-sitter grammars come with NA-05. |
| Language server | [rust-analyzer](https://github.com/rust-lang/rust-analyzer) | Spawned as its own process. Other languages get their own servers the same way. |
| User terminal | [alacritty_terminal](https://github.com/alacritty/alacritty), [portable-pty](https://github.com/wezterm/wezterm/tree/main/pty) | ConPTY on Windows. This pane is not the `infaix` TUI. The agent never writes into it. |
| Git read | [gitoxide](https://github.com/GitoxideLabs/gitoxide) (`gix`), [git2-rs](https://github.com/rust-lang/git2-rs) | Status, diff, blame, log in the UI. Commits still go through the engine so hooks and permissions apply. |
| Agent wire | [agent-client-protocol](https://github.com/agentclientprotocol/agent-client-protocol) | `infaix acp` on stdio. Newline-delimited JSON-RPC. The adapter calls the engine; it never holds provider keys. |
| Tools from other languages | [rust-sdk MCP](https://github.com/modelcontextprotocol/rust-sdk), [AG-UI](https://github.com/ag-ui-protocol/ag-ui) | MCP servers can be TypeScript, Python, or Rust. AG-UI names are used where an engine event already matches. |
| Cowork model | [OpenBot](https://github.com/CopilotKit/OpenBot), [paperclip](https://github.com/paperclipai/paperclip), [OpenHands](https://github.com/All-Hands-AI/OpenHands) | A Dot is a durable role with its own box, like an OpenBot coworker. A mission has a goal, a budget, and a heartbeat, like Paperclip. Tool results are events on the same log the UI already renders, like OpenHands. |
| Boxes and skills | [wasmtime](https://github.com/bytecodealliance/wasmtime), [deno](https://github.com/denoland/deno), [playwright](https://github.com/microsoft/playwright) | Wasmtime or Deno for untrusted skills later. Playwright only inside a box, for a Dot that needs a browser. |
| Memory | [sqlx](https://github.com/launchbadge/sqlx), [rusqlite](https://github.com/rusqlite/rusqlite), [qdrant](https://github.com/qdrant/qdrant) | The store stays `node:sqlite` (ADR-007). A Rust store can use rusqlite or sqlx when the core moves. Qdrant stays out until FTS5 fails the recall bar (ADR-017). |
| Rust agent libs | [rig](https://github.com/0xPlaygrounds/rig), [autoagents](https://github.com/liquidos-ai/autoagents), [everruns](https://github.com/everruns/everruns), [metalcraft](https://github.com/rust4ai/metalcraft) | Not the v1 loop. The engine loop stays. These are candidates only if the core moves to Rust. |
| Observability | [tracing](https://github.com/tokio-rs/tracing), [opentelemetry-rust](https://github.com/open-telemetry/opentelemetry-rust), [langfuse](https://github.com/langfuse/langfuse) | Local traces first. A Langfuse export is optional and must not send prompts off the machine unless Cedric turns it on. |

Process split, after OD-28:

```text
apps/desktop-gpui     Rust UI: Chat, Dev, Cowork, user terminal pane
apps/cli-rs            Rust terminal client, including `infaix acp`
apps/engine            Node: sessions, tools, events, ACP is not reimplemented here
apps/gate              Node: keys and spend
apps/worker            Node: one process per agent
apps/boxd              Rust, later: one box per Dot
```
