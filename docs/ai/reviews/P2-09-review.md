# P2-09 independent security review — permission modes (HF-09)

- **Ticket:** P2-09 — permission modes: `default`, `accept-edits`, `plan` + `exit_plan`, `bypass` (HF-09). FU-01.
- **Date:** 2026-12-24.
- **Reviewer:** fresh session using prompt C (`docs/ai/AGENT_PROMPTS.md`); did **not** write this code.
- **Commit reviewed:** `main` at `107efa2`. The worktree also has unrelated uncommitted changes (`apps/desktop-gpui/src/{flow,main,order_view}.rs`, `apps/engine/public/app.js`, `docs/ai/STATE.md`, `tests/p2-updater.test.ts`, untracked `tests/p2-web-events.test.ts`); the `app.js` edit is the chat-line session check, not mode logic.
- **Spec read:** `docs/HARNESS_FEATURES.md` HF-09 (line 40) and §5 (lines 61, 69); Doc 04 §2 (T1–T10), §5.2, §6.1–6.3, S-09, S-10; P2-09 card (`docs/ai/PHASES.md` 2.7b and the HF card summary); `docs/OPEN_DECISIONS.md` OD-21 (no sandbox, bypass off), OD-06, OD-22/OD-25.

## Verdict

**PASS WITH FINDINGS.** No security bypass was found.

- `bypass` is refused on every reachable API path and cannot be stored through settings files, a message body, a command, a teammate, a subagent, a hook or the model.
- `plan` mode blocks every tool with a workspace, shell or network side effect, and `exit_plan` needs a real, pending approval that is bound to the live run. A refused or missing approval leaves plan mode in place.
- `accept-edits` auto-allows only edit tools, only inside the real worktree, and never on protected paths (`.infaix`, `.git`, short names, alternate streams); shell commands still ask.
- Counts: **0 Critical, 0 High, 0 Medium, 1 Low, 3 Info.**
- **Recommendation:** P2-09 can move out of `review` after LOW-1 is fixed or recorded as an accepted gap. There is no security blocker. Tests S-09/S-10 are not yet named with their Doc 04 IDs (FU-05).

## Scope (files read)

Engine and policy: `packages/security/src/policy.ts`, `paths.ts`, `index.ts`; `packages/runtime/src/tools.ts`, `tools/{ls,multi-edit,notebook-edit,todo-write,web}.ts`, `types.ts`, `tool-args.ts`, `approval-text.ts`, `loop.ts`; `apps/engine/src/harness.ts`, `server.ts`, `settings.ts`, `subagents.ts`, `team.ts`, `supervisor.ts`, `own-tools.ts`, `templates.ts`, `commands.ts` (command expansion path via `harness.ts`); `apps/engine/src/main.ts` (env and gate start, for what the worker gets); `apps/worker/src/main.ts`.

Clients (mode selection and reporting only): `apps/cli/src/{ui,args,headless}.ts`; `apps/cli-rs/src/tui.rs`; `apps/engine/public/{app.js,index.html}`; `apps/desktop-gpui/src/{prefs,worker,dev_extra,main}.rs`.

Tests read: `tests/core.test.ts`, `tests/e2e-harness.test.ts`, `tests/p1-11-settings.test.ts`, `tests/p2-headless-approval.test.ts`, `tests/p2-harness-loop.test.ts`, `tests/p2-rust-cli.test.ts`, `tests/p2-team.test.ts`, `tests/runtime-integration.test.ts`.

## What holds

### 1. `bypass` is unreachable in guarded mode (HF-09, OD-21)

- `sandboxAvailable()` always returns `false` while no sandbox exists (`apps/engine/src/harness.ts:74-77`).
- `assertModeAllowed()` throws 400 for `bypass` (`harness.ts:79-83`). It is called on every turn through `prepareAndStartTurn` (`apps/engine/src/server.ts:408-411`), on `PUT /v1/sessions/{id}/mode` (`harness.ts:236-242`), and on `PUT /v1/settings` (`server.ts:1073-1079`). The mode string is first checked with `isMode` (`harness.ts:69-71`), so an unknown string is also 400.
- Every route that starts a run goes through `startTurn` → `prepareAndStartTurn`: messages (`server.ts:840-849`), custom commands (`harness.ts:275`), compaction (`server.ts:791`, mode from DB settings), teams (`server.ts:91-95` → `startTurn`), missions (`server.ts:361`), and subagents (§8). None builds a `RunRequest` with an unchecked mode.
- Live experiment (isolated home, free echo model): `PUT /v1/settings {mode:"bypass"}` → 400, `PUT /v1/sessions/{id}/mode {mode:"bypass"}` → 400, `POST /v1/sessions/{id}/messages {mode:"bypass"}` → 400, `PUT /v1/sessions/{id}/mode {mode:"nonsense"}` → 400; saved settings mode stayed `default`.

### 2. `bypass` cannot come from settings files

- An untrusted repo layer keeps only `model`, `permissionMode: plan|default`, and `permissions.deny` (`apps/engine/src/settings.ts:312-322`); `accept-edits`/`bypass` are dropped unless the repo is trusted.
- `applyPolicyCeiling` drops `bypass` unless the policy allow list contains `mode:bypass` (`settings.ts:275-278`). The engine's only `loadSettings` call (`harness.ts:297`) passes no policy, so `mode:bypass` never survives. `prepared.mode` was also still guarded by `assertModeAllowed` at `server.ts:411`.
- Live experiment: a user `settings.yaml` with `permissionMode: bypass` plus DB settings `default` gave a write approval request (not a silent write, file absent before the decision). An untrusted repo `.infaix/settings.yaml` with `permissionMode: accept-edits` in a fresh session also asked for approval and wrote nothing before the decision.

### 3. Evaluation order is fail-closed (`packages/security/src/policy.ts:58-101`)

Order: hardline blocklist (line 64) → `policy.deny` (67) → `SAFE_TOOLS` (70) → **plan mode deny** (73) → protected path ask (76) → **bypass allow** (79) → allow list (82) → read-only allow (85) → accept-edits allow (88) → bash ask (91) → edit ask (94) → network ask (97) → unknown tool ask (100).

- Hardline is checked first, so even the library-level `bypass` branch cannot run `rm -rf /`, formatting, fork bombs, etc. (`tests/core.test.ts:64-72`).
- The plan deny runs after `SAFE_TOOLS` (see INFO-1) but before `accept-edits`, allow list, bypass and every "ask", so extra `allow` entries (`server.ts:453`: own tools and auto-allowed MCP servers) cannot open plan mode.
- The check is in the worker tool host (`packages/runtime/src/tools.ts:445`), not in a client. A client can only choose a valid stored mode.

### 4. Plan mode blocks every workspace, shell and network tool

- Offered specs include `exit_plan` only in plan mode (`tools.ts:334-336`), and `evaluateTool` denies any tool not in `READ_TOOLS = {read, ls, grep, glob}` (`policy.ts:25, 73-75`). That covers `write`, `edit`, `multi_edit`, `notebook_edit`, `bash`, `web_fetch`, `web_search`, own tools (`ask_user`, `search_sessions`), MCP tools and unknown tools.
- MCP servers are not even loaded in plan mode (`server.ts:433`: `servers = allowedTools || mode === "plan" ? { tools: [], allow: [] } : ...`).
- Hooks cannot grant permission: a `PreToolUse` hook may block or rewrite arguments; the rewrite is re-checked against the tool schema and `evaluateTool` runs on the rewritten input (`tools.ts:410-445`). Hooks cannot change the tool name.
- Live experiment: in plan mode, `write` and `bash` each produced `tool.denied` with reason `plan mode is read-only`; the file was not created.
- Existing tests: `plan mode denies write tools` (`tests/core.test.ts:59-62`), `plan mode denies new write tools` (multi_edit, `tests/e2e-harness.test.ts:423-426`), `mode: PUT persists for later turns` (write denied after PUT `plan`, `tests/e2e-harness.test.ts:346-357`).

### 5. `exit_plan` needs a live, pending human approval

- `exitPlan()` (`tools.ts:343-353`) refuses when the tool host's local mode is not `plan`, refuses an empty plan, emits `plan.proposed`, and asks `ctx.requestApproval`. With no approval channel (library use), it stays in plan (`:348`).
- In the worker, `requestApproval` creates a pending entry, sends `approval.request`, and expires it after 300 s (`apps/worker/src/main.ts:60-77`). The engine stores it as a pending approval (`apps/engine/src/supervisor.ts:207-218`), expires pending approvals when the run finishes (`supervisor.ts:114`) or aborts, and `decideToolApproval` only delivers a decision while that session's run is live and the approval is still pending (`supervisor.ts:307-325`). A second decision returns 409 (`tests/e2e-harness.test.ts:374`).
- Approval text goes through `visibleText` (`packages/runtime/src/approval-text.ts`) which escapes control, direction and invisible characters; the plan is shown in full.
- Approved: only the tool host's local `mode` becomes `default`; edits and commands then follow the default rules (still ask). Refused: no `mode.changed` is emitted and the model is told to stay in plan.
- Live experiments: `exit_plan` in accept-edits mode → `tool.finished` with `ok:false`, 0 approvals added, no `plan.proposed`, no `mode.changed`. In plan mode with a denied approval → `plan.proposed`, `tool.finished` `ok:false`, no `mode.changed`. Approved (e2e test + experiments) → `mode.changed {mode:"default"}` and writes are allowed for the rest of the run.

### 6. `accept-edits` is limited to contained, real edit paths

- Only `EDIT_TOOLS = {write, edit, multi_edit, notebook_edit}` are auto-allowed (`policy.ts:26, 88-90`). Each declares `path`, checked by the schema (`tool-args.ts`).
- Before `evaluateTool`, for every mutating tool the request path is resolved through `resolveWithin(projectRoot, …)` (realpath, symlinks/junctions and broken links handled in `packages/security/src/paths.ts`) and replaced with the real relative path (`tools.ts:438-444`); `dispatch` resolves it again (`tools.ts:365-367`). This blocks `..`, absolute paths, symlinks/junctions pointing out, and broken links.
- Protected paths (any `.infaix`/`.git` segment, trailing dots/spaces, `:stream`, `~1` short names) always return `ask`, before accept-edits and bypass (`policy.ts:44-49, 76-78`). `isProtectedPath` is unit-tested (`tests/p2-harness-loop.test.ts:222-223`).
- Live experiment in accept-edits: `write .infaix/settings.yaml` raised a write approval and the file did not exist before the decision nor after denial; `write ok.txt` was written with no approval. `bash` still asks in accept-edits (`policy.ts:91-93`).
- A custom command's `!`cmd`` shell line is evaluated with the same mode (`harness.ts:120-131, 272`): plan denies it even for user-level or trusted-repo commands (consent only satisfies `ask`, never `deny`).

### 7. Mode cannot be persisted by the model or a hook

- Only `PUT /v1/sessions/{id}/mode` emits `mode.changed` with `source: "user"` (`harness.ts:236-242`). `exit_plan`'s event has no `source` (`tools.ts:351`).
- `sessionMode()` honors only a latest `mode.changed` whose payload has `source === "user"` and a valid mode (`harness.ts:86-97`). A model or hook cannot emit events, and hook output is only block / argument rewrite / extra context.
- `PUT /mode` during a live run appends an event and affects only later turns: the current run's mode was captured in the `RunRequest` and lives in the worker's tool host (`tools.ts:341`). So a mode change cannot loosen a run in progress.
- A stale `bypass` value in DB settings would still be refused by `assertModeAllowed` at `server.ts:411`.

### 8. Delegation and teams cannot widen the mode

- Subagent child mode is `parent.mode` (bypass mapped to default) (`harness.ts:372`); a restricted parent's tool list is intersected into the child's (`harness.ts:355`), `resolveSubagentTools` defaults to read-only tools and always removes `task` (`subagents.ts:242-262`), and children get no subagents list, so no recursion. Project subagent definitions are trust-filtered (`harness.ts:337-345`). Plan mode is inherited, so a plan-mode parent cannot get a write-capable child.
- Team teammate mode is validated to `default|accept-edits|plan` at the type and the setter (`team.ts:20, 198`); tests reject `bypass` (`tests/p2-team.test.ts:314`). Team and mission runs enter through `startTurn` and are checked again.
- Headless has nobody to ask: it answers every approval with `approved:false` in all four modes (`tests/p2-headless-approval.test.ts:42-70`); the Rust headless test shows accept-edits still asks/escapes nothing and a write to `.infaix/settings.json` fails (`tests/p2-rust-cli.test.ts:132-146`, not rerun here).

## Findings

### LOW-1 — An approved `exit_plan` does not end plan mode for the next turn in the web UI, Node CLI and desktop

- **Files:** `apps/engine/src/harness.ts:86-97`, `apps/engine/src/server.ts:410`; clients: `apps/engine/public/app.js:2325-2329, 2381-2385, 2923-2934`, `apps/cli/src/ui.ts:355-358, 390, 454-465`, `apps/desktop-gpui/src/worker.rs:316`, `apps/desktop-gpui/src/{main.rs:1149,prefs.rs:108-112,dev_extra.rs:662-687}`.
- **What happens:** The web mode select writes both `PUT /v1/settings {mode}` and `PUT /v1/sessions/{id}/mode`; the Node CLI `/mode` writes only `/v1/settings`; the desktop sends its local `prefs.mode` with each message and never updates it from events. After `exit_plan` is approved, `mode.changed {mode:"default", reason:"plan approved"}` has no `source`, so `sessionMode()` ignores it and returns `undefined`. `prepareAndStartTurn` (`server.ts:410`) then falls back to `prepared.mode` and then DB `settings.mode`, which is still `plan`. The next message without an explicit `mode` starts in plan mode again; write tools are denied. The web UI shows the select as `default` after the event while the engine runs the next turn in plan. Only the Rust TUI updates its local mode from `mode.changed` and sends `mode` with every message (`apps/cli-rs/src/tui.rs:1258, 1609-1611`).
- **Evidence (live run, isolated home, echo/echo model):** `PUT /v1/settings {mode:"plan"}` + `PUT /v1/sessions/{id}/mode {mode:"plan"}`; send `tool exit_plan` (no mode) → approve → settle; send `tool write` (no mode) → `tool.denied` with reason `plan mode is read-only`, 0 approval requests, file not created. With DB settings left at `default`, the same sequence asked for a write approval (fallback `default`).
- **Impact:** no privilege escalation; it fails closed. It breaks HF-09's "plan mode ends when the plan is approved" across turns for three clients and makes the UI disagree with the engine. The existing e2e test only covers the run in which the approval happens (`tests/e2e-harness.test.ts:359`: "an approved plan ends plan mode inside the run").
- **Suggested fix direction (not made):** on an approved `exit_plan`, make the stored plan default end for the next turn (for example have `sessionMode`/the fallback treat an approved `exit_plan` as the latest user choice, or have the clients clear the setting/session mode on the `mode.changed` event; the web select, Node CLI `/mode`, and desktop `prefs.mode` each keep their own copy today). Add an e2e test: exit_plan approved → next message without `mode` can edit.

### INFO-1 — `todo_write` and `task` are allowed in plan mode (deliberate exemption)

- `SAFE_TOOLS = {todo_write, task}` is checked before the plan deny (`policy.ts:28, 70-72`). The code comment says this is deliberate ("no workspace or network side effects: todo list state, read-only subagent delegation").
- Live: `todo_write` in plan mode returned `tool.finished` with `ok:true`. It changes only the session todo row/event, not workspace files, commands or the network. `task` starts a subagent under the inherited mode (plan stays plan; bypass→default) and restricted tools; it can spend model tokens through its own route token (0.5 USD cap; gate enforcement is P3-10's review scope).
- **Ask:** confirm this meets HF-09's "read-only tools only" wording. If strict, move the `SAFE_TOOLS` check after the plan check. Not a security bypass.

### INFO-2 — Own read-only/utility tools are denied in plan mode (fails closed; may be unintended)

- `ask_user` and `search_sessions` are added to the run's allow list (`server.ts:453`) but the plan deny (`policy.ts:73`) runs before the allow list, so both return `plan mode is read-only` in plan mode; `search_sessions` is read-only and `ask_user` only shows a question. Not a vulnerability (deny is safe); noted as a functional gap, not run live (code read only).

### INFO-3 — The library-level `bypass` branch does not confine `bash` to the worktree

- `evaluateTool` with `mode:"bypass"` returns `allow` after hardline, deny list, protected paths (`policy.ts:79-81`). File tools still call `resolveWithin`, but `bash` is not confined even today (OD-21). This is not reachable through the engine because bypass is refused everywhere, and `sandboxAvailable()` is hard-coded `false` (`harness.ts:74-77`). Note for the future sandbox ticket: turn `sandboxAvailable()` on only with a real sandbox and a worktree check in the bypass branch; `tests/runtime-integration.test.ts` exercises `mode:"bypass"` directly at the library layer, and `tests/core.test.ts:64-67` asserts bypass allows `write` to `test.txt`.

## Threat / test-ID coverage (Doc 04)

| Item | Relevance | Result |
|---|---|---|
| T4 Policy tampering / approvals | Bypass disabled; exit_plan approval bound to a live pending approval; worker gets no engine token (`supervisor.ts:50-73` scrubbed env; route token only in the run request); mode stored only via validated `PUT /mode`. | Holds. Residual: unsandboxed `bash` after explicit user approval can read the user's files including `INFAIX_HOME/run/engine.json` (OD-21 accepted risk, not introduced by P2-09). |
| T5 Destructive commands | Hardline checked first in every mode (`policy.ts:63-66`); worktree containment for file tools; protected paths always ask. | Holds for the mode feature. Hardline list breadth is P1-09 scope, not re-audited here. |
| T6 Prompt injection via repo/MCP/web | A repo layer cannot set `accept-edits`/`bypass` or `allow`; project subagents and hooks are trust-filtered; hooks cannot grant permission; MCP tools are not loaded in plan mode. | Holds. |
| S-09 agent edits `policy.yaml` | No `policy.yaml` loader exists in engine settings yet; the protected-path rule always asks for edits to `.infaix`, `.git` and aliases in every mode. | Partial: path rule tested (`isProtectedPath`, one live `.infaix/settings.yaml` ask); no checksum test (no policy file yet). |
| S-10 agent calls engine approval API | Worker env is scrubbed and holds only a route token, not the engine token; approval decisions need the engine bearer token; approval ids are per-worker ULIDs, pending-only, and closed at run finish/abort. | Not run as an experiment. Residual same as T4 (same-user file read through approved `bash`, OD-21). |
| T1–T3, T7–T10 | Modes do not change gate eligibility, key storage, skills or the API listener. | Out of P2-09 scope; not re-audited. |

No test carries the Doc 04 S-/P- IDs yet (FU-05 is still `ready` in `docs/ai/TASKS.md`).

## Tests and experiments run

1. `node --test tests/core.test.ts tests/p1-11-settings.test.ts tests/p2-headless-approval.test.ts tests/p2-harness-loop.test.ts` → **91 pass, 0 fail** (2.6 s).
2. `node --test tests/e2e-harness.test.ts` → **22 pass, 0 fail**, including `mode: PUT persists for later turns, bypass is refused without a sandbox`, `exit_plan: an approved plan ends plan mode inside the run`, `plan mode denies new write tools`.
3. Live isolated engine experiment 1 (temp `INFAIX_HOME` and project, free gate port, `echo/echo`, engine shut down and temp dirs removed):
   - bypass refusals: settings 400, session mode 400, message 400, unknown mode 400; settings mode after = `default`.
   - `PUT /mode plan` 200; `tool exit_plan` → approval seen, approve 200; events: `mode.changed plan`, `plan.proposed`, `mode.changed default`, `tool.finished exit_plan`.
   - next message `tool write` with no mode (DB settings still `default`): 1 approval request, no denial, file absent before decision; denial leaves it absent.
   - `tool bash` with explicit `mode:"plan"`: `tool.denied` `plan mode is read-only`.
   - accept-edits: `write .infaix/settings.yaml` asked, file absent before and after denial; `write ok.txt` written without approval.
   - user `settings.yaml` `permissionMode: bypass`: write asked, not written before decision.
   - untrusted repo `.infaix/settings.yaml` `permissionMode: accept-edits`: write asked, not written before decision.
4. Live isolated engine experiment 2 (web client flow, cleaned up):
   - DB settings `plan` + session mode `plan` → exit_plan approved → next `tool write` without mode: `tool.denied` `plan mode is read-only`, 0 approvals, file absent (LOW-1).
   - `exit_plan` outside plan mode (accept-edits): 0 new approvals, `tool.finished exit_plan ok:false`.
   - `exit_plan` denied by the user: approval asked, `plan.proposed`, `tool.finished ok:false`, no `mode.changed`.
   - `todo_write` in plan mode: `tool.finished ok:true` (INFO-1).

**Not run:** macOS/Linux; a real browser or desktop click-through; `tests/p2-rust-cli.test.ts` (builds Rust; skipped by this reviewer); full `npm test` (other reviewers were running tests at the same time). The empty-plan exit_plan refusal (`tools.ts:346`) was checked by code reading only. No paid model was called and no project file was changed by this review.

## Test gaps found

1. No e2e case for `PUT /v1/settings {mode:"bypass"}` refusal or a `permissionMode: bypass` settings file (only `/mode` and message body are covered in `e2e-harness.test.ts`; the policy ceiling has unit tests).
2. No e2e case for `exit_plan` outside plan mode, empty plan, or a denied `exit_plan` followed by a write in the same run.
3. No e2e case for the next turn after an approved `exit_plan` (LOW-1).
4. No e2e case for plan mode denying `bash`, `web_fetch`, MCP tools or own tools; unit tests cover only `write`.
5. No test for accept-edits on a protected path or a symlink escaping the worktree at the tool-host level (unit-level `resolveWithin`/`isProtectedPath` exist).
6. No test that `task`/`todo_write` are allowed in plan mode (INFO-1) or that a plan-mode subagent cannot write.
7. No test that `PUT /mode` during a live run does not change the current run's mode.
8. No test that `mode.changed` without `source:"user"` is ignored by `sessionMode()`.
