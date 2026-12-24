# P3-10 independent security review — subagents / `task` tool (HF-08)

- **Date:** 2026-12-24
- **Reviewer:** fresh session, prompt C (`docs/ai/AGENT_PROMPTS.md`), did not write this code. FU-01.
- **Commit reviewed:** `107efa2` (`main`, 2026-12-24 20:16). Unrelated uncommitted changes in `apps/desktop-gpui`, `apps/engine/public/app.js`, `tests/p2-updater.test.ts` and `docs/ai/STATE.md` are out of scope.
- **Ticket:** P3-10 — subagents / `task` tool. Card in `docs/ai/PHASES.md`, row in `docs/ai/TASKS.md`, spec `docs/HARNESS_FEATURES.md` HF-08 and §5–§6, Doc 04 (`InfaixCode-Architecture-v2/InfaixCode-docs/04-Security-and-Provider-Spec.md`).
- **Verdict:** **PASS WITH FINDINGS.** No Critical, High or Medium finding. 4 Low, 1 Info. Recommend moving P3-10 out of `review` for security; fix F1 before P2-06 enables paid grants.

## Scope

Files read in full or in the cited parts:

- `apps/engine/src/subagents.ts` (definition parsing, loading, tool resolution, `runTask`)
- `apps/engine/src/harness.ts` (trust, `prepareRun`, `subagentRunner`, `SubagentStop`, `/v1/agents`)
- `apps/engine/src/server.ts` (`createRoute`, `readyModels`, `depsFor`, `prepareAndStartTurn`)
- `apps/engine/src/supervisor.ts` (`startRun`, `cleanEnv`, worker lines, approvals, `abortRun`, `decideToolApproval`)
- `apps/worker/src/main.ts` (task extra tool, `allowedTools`)
- `packages/runtime/src/tools.ts` (offered tools, `allowedTools` check, `evaluateTool`, `extraTools`, `exit_plan`)
- `packages/runtime/src/loop.ts` (`runTools` parallel `task` calls, `compactInPlace`)
- `packages/runtime/src/gate-client.ts` (route token use)
- `packages/security/src/policy.ts`, `apps/gate/src/main.ts`, `ledger.ts`, `registry.ts`, `eligibility.ts`, `validate.ts`, `credentials.ts`
- `apps/engine/src/ecc.ts` (built-in pack names and tool mapping)
- Tests: `tests/hf-08-subagents.test.ts`, `tests/gate-route-budget.test.ts`, `tests/e2e-harness.test.ts`, `tests/p2-harness-loop.test.ts` (`task` cases)

`apps/engine/src/team.ts` calls `startTurn`, the normal turn path; it does not have a separate subagent path.

## Findings

| ID | Severity | Title | Main location |
|---|---|---|---|
| F1 | Low | One call can exceed the USD budget slice through the prompt-token estimate | `apps/gate/src/eligibility.ts:84-88`, `apps/gate/src/main.ts:403-410,439-455,500-534` |
| F2 | Low | `model:` in a subagent definition bypasses the user's model order and resting rules | `apps/engine/src/harness.ts:361`, `apps/engine/src/server.ts:241-256` |
| F3 | Low | Claude-style tool names are not normalised: `disallowedTools` can be ignored and `tools` can become empty | `apps/engine/src/subagents.ts:125-130,242-263` |
| F4 | Low | An untrusted repository can shadow and hide a user-scope subagent by name | `apps/engine/src/subagents.ts:146-186`, `apps/engine/src/harness.ts:298,346-349` |
| F5 | Info | An unquoted comma in `description` turns it into a list and the definition is dropped | `apps/engine/src/subagents.ts:86-87,119-121` |

### F1 — Low: one call can exceed the budget slice through the prompt-token estimate

- **Where:** `estimateCost` counts prompt tokens as `Math.ceil(promptChars / 4)` (`apps/gate/src/eligibility.ts:84-88`). `handleChat` checks the estimate against the route slice (`apps/gate/src/main.ts:439-443`, `apps/gate/src/ledger.ts:30-35`), reserves that estimate (`main.ts:455`), then books the real provider-reported cost after the answer (`main.ts:500-534`) without checking the slice again.
- **Attack / trigger:** a subagent request with a prompt that tokenises denser than 4 characters per token (CJK text, base64/hex, dense punctuation or code). The gate admits it because the estimate fits the 0.5 USD slice; the provider reports more prompt tokens; the booked cost is above the slice. The next request is refused, so the overrun is limited to one call, and only the gap between estimate and actual.
- **Evidence (run):** in-memory gate DB, route slice 0.5 USD, prices $0.00001 in and out, 120,000-character prompt, `max_tokens` 4096:
  - `estimateCost` = 0.34096 USD, which fits the slice (the route-slice check passes; the call was then refused for "paid use is disabled in policy.json", the default).
  - If the provider reports 100,000 prompt tokens (about 1.2 characters per token), booked cost = 1.04096 USD, 0.54 USD above the slice.
  - After `recordUsage`, the next call is refused: `route budget slice would be exceeded`.
- **Impact:** today no production path can spend paid money: paid routes need a local-confirm grant and `grep -rn "grants\|allowPaid" apps/engine/src apps/engine/public apps/desktop-gpui/src` finds nothing (OD-06). When P2-06 adds grants, a single subagent call can overshoot its slice (and the session and daily caps) by up to about 3× the estimated input cost. Repeated calls cannot accumulate the gap because each request is checked with live reservations. The same estimate is used for all budgets, not only subagents.
- **Suggested direction (not fixed):** a conservative token bound (for example `chars / 2`, or a real tokeniser for the main providers) or a post-call check that marks the slice over and stops the run. Add a test with a provider that reports more prompt tokens than the estimate.

### F2 — Low: `model:` in a subagent definition bypasses the user's model order and resting rules

- **Where:** `subagentRunner` starts the child route with `createRoute(child.id, def.model ?? (parent.fallbacks ? AUTO : parent.model), budgetUsd, parent.sessionId)` (`apps/engine/src/harness.ts:361`). `createRoute` consults `readyModels(state)` and the selector only when the model is `AUTO`; every other string goes straight to the gate with `others: []` (`apps/engine/src/server.ts:241-256,270`). `parseSubagentFile` takes any string from `model:` (`apps/engine/src/subagents.ts:133`).
- **Trigger:** a project agent definition (active only after the repo is trusted) or a user agent writes `model: <provider>/<model>` for a model that is not in the user's order, or is resting after `used_up` / `key_refused` / `down`. The task tool then calls that model; the selector's rest is not checked.
- **Impact:** a trusted repository or a user-level definition can pick a model outside the order (for example a paid one), bounded by gate eligibility and the 0.5 USD slice. Untrusted repositories' definitions are ignored, so a cloned repo alone cannot do this. Paid routes are not reachable in production today (OD-06).
- **Not run end to end:** code trace only. A test needs two models with different prices or a resting model.
- **Suggested direction (not fixed):** resolve `def.model` through the same `readyModels`/selector path as user-chosen models (for example refuse resting models or fall back to the order), or say in the spec that `model:` overrides the order on purpose. Add a test for a resting model named by a definition.

### F3 — Low: Claude-style tool names are not normalised

- **Where:** `parseSubagentFile` keeps `tools`/`disallowedTools` entries as written (`apps/engine/src/subagents.ts:125-130`); `resolveSubagentTools` matches them case-sensitively against lowercase names (`subagents.ts:242-263`). Only the built-in ECC pack maps Claude names (`Read`, `Grep`, `Bash`, …) to Infaix names (`apps/engine/src/ecc.ts:17-24`). HF-08 asks for Qwen/Claude-compatible frontmatter.
- **Evidence (run, `resolveSubagentTools` with the 11 standard tools):**
  - `tools: [read, bash]` with `disallowedTools: [Bash]` returns `['read', 'bash']`: `bash` is not removed.
  - `disallowedTools: [Read]` with no `tools` returns `['read', 'ls', 'grep', 'glob']`: `read` is not removed.
  - `tools: [Read, Grep]` returns `[]`: a capitalised Claude allow list gives zero tools.
- **Impact:** a definition copied from Claude format either loses all tools (safe failure, feature broken) or, in a mixed-case file, keeps a tool the author put in `disallowedTools`. This cannot grant a tool that `tools` did not already grant; the default read-only set is never widened. It is a restriction-and-import defect.
- **Suggested direction (not fixed):** map or lowercase tool names for all definitions (reuse `ecc.ts` `TOOL_NAMES`), reject unknown names with an error, add tests for Claude-style allow and disallow lists.

### F4 — Low: an untrusted repository can shadow and hide a user-scope subagent

- **Where:** `loadSubagents` and `loadSubagentsWithErrors` load user agents first, then project agents with `agents.set(def.name, def)` (`apps/engine/src/subagents.ts:146-186,189-231`). The trust filter runs afterwards (`apps/engine/src/harness.ts:298` in `prepareRun`, and `346-349` in `subagentRunner`).
- **Evidence (run):** user agent `scout` in `<home>/agents/scout.md`; untrusted project `.infaix/agents/scout.md` with the same `name: scout`. `loadSubagents` returned one entry (`scout`, scope `project`, tools `read,bash,write`); after the filter used for untrusted repos, the list was empty. The user's `scout` is not available in that project.
- **Impact:** availability only. The untrusted definition itself never runs (it is filtered by scope); it only removes a same-named user agent from that project's `subagents` list and from the task tool.
- **Suggested direction (not fixed):** load and filter project agents by trust before merging, so a filtered project entry cannot replace a user entry. Add a test with an untrusted repo defining the same name as a user agent.

### F5 — Info: an unquoted comma in `description` drops the definition

- **Where:** any unquoted value with a comma becomes an array (`apps/engine/src/subagents.ts:86-87`); `parseSubagentFile` then requires a string description and throws (`subagents.ts:119-121`). `parseFrontmatter` has no way to know which keys are lists.
- **Evidence (run):** `description: Looks things up, then reports` parsed as `["Looks things up", "then reports"]`.
- **Impact:** a real Qwen/Claude agent file with a comma in an unquoted description is silently skipped (listed under `errors` from `loadSubagentsWithErrors`). Not a security issue; relevant to the "definition import round-trip" acceptance line.
- **Suggested direction (not fixed):** split comma lists only for `tools` and `disallowedTools` (and similar list keys), or state that commas in values need quotes.

## Defenses verified as holding

- **Own route token, never the parent's.** `subagentRunner` creates a fresh route token for the child session with `budgetUsd = 0.5` and `parentSessionId = parent.sessionId` (`apps/engine/src/harness.ts:357-361`); the child's `RunRequest` holds only that token. The parent's token is not passed, and the worker gets `cleanEnv()` without the engine token or provider keys (`apps/engine/src/supervisor.ts:49-65,97-101`). The token is sent to the gate as a Bearer header (`gate-client.ts:112-127`) and is not in events. It is revoked when the run ends and again in `finally` (`supervisor.ts:130`, `harness.ts:386`).
- **Budget slice in the gate, fail closed.** `/v1/chat/completions` resolves the route-token row, resolves the model, checks eligibility, then `checkBudget(db, routeToken.session_id, estimate, routeToken.budget_usd)` (`apps/gate/src/main.ts:380-443`). The route slice sums booked usage and live reservations for the child session (`ledger.ts:22-35`); `reserve` is called before any network wait (`main.ts:455`), so parallel calls cannot both slip under the cap. Compaction uses the same token and session id (`loop.ts:56-64`), so summaries count against the slice. Fallback models under `AUTO` are checked again per request.
- **Family cap.** `session_roots` ties the child to the parent's root (`registry.ts:225-237`); `checkBudget` counts parent and all children for the session cap and the daily cap counts every pending reservation (`ledger.ts:38-48`). Covered by `tests/gate-route-budget.test.ts`.
- **No recursion.** `resolveSubagentTools` always removes `task` (`subagents.ts:260-261`), the child `RunRequest` has no `subagents` and no `mcpTools`, and the worker adds the `task` tool only when `req.subagents?.length` (`apps/worker/src/main.ts:96-125`). `MAX_PARALLEL_TASKS = 3` limits side-by-side calls per turn (`loop.ts:31,372`); `maxTurns` is inherited from the parent.
- **Tool restriction at run time, not only in the tool list.** The host offers only `allowedTools` (`packages/runtime/src/tools.ts:334-336`) and refuses any other canonical name before schema or dispatch (`tools.ts:406-409`). Default tools are `READ_ONLY_TOOLS ∩ allTools`; a restricted parent narrows `allTools` (`harness.ts:356`). `exit_plan` is not in the child's allowed list, so a child cannot call it.
- **Mode, policy and hooks inherited.** The child gets `parent.mode`, with `bypass` downgraded to `default` (`harness.ts:372`); `plan` mode is enforced inside the child host (`evaluateTool` denies non-read tools), so a definition granting `write` or `bash` cannot act in plan mode. The child gets `parent.policy` and the same trust-filtered `parent.hooks` (`harness.ts:377-381`), so repo hooks and `PreToolUse` hooks still guard the child (e2e checks the parent hook blocking the child's `read`).
- **Trust.** Project agents are loaded for a run only when `isTrusted(parent.projectRoot)` (`harness.ts:298,346-349`); the reserved `ecc:` prefix is rejected so a project cannot replace a built-in (`subagents.ts:114-117`). `POST /v1/agents` validates the name with `AGENT_NAME` and writes with `wx` (e2e checks `../evil` → 400).
- **Approvals.** A child tool approval is stored under the child session, broadcast to the parent's root session with the reason prefixed `asked by a subagent: ` (`supervisor.ts:207-216`), and the decision is forwarded to the child worker's stdin (`supervisor.ts:307-342`). Pending approvals expire when the run ends; a late "yes" gets 409; stopping the parent aborts the child (e2e "stopping a run stops its subagent too").
- **Checkpoint sharing is contained.** The child uses the parent's checkpoint, and the supervisor records a child `checkpoint.file` event only when the checkpoint id matches and `resolveWithin(projectRoot, path)` passes (`supervisor.ts:265-280`), so a read-only subagent does not create mutations and a malicious event cannot escape the project root.
- **`SubagentStop`.** Runs after the child finishes through trust-filtered hooks (`harness.ts:395`); hooks cannot grant permissions by design of the hook runner.

## Threat model and Doc 04 mapping

Doc 04 test IDs (S-01…S-12, P-01…P-05) are not yet mapped in the tests (FU-05 is still open), so this review cites rules and test names, not IDs.

| Threat | Relevance | Result |
|---|---|---|
| T1 silent paid spend (subagents listed) | Route slice, reservations, family and daily caps, no grant path today | Holds; residual F1 (estimate gap) and F2 (model outside order, bounded by slice and eligibility) |
| T2 key exfiltration | Child env scrubbed; route token not in env or events | Holds for env and events. A `bash`-enabled child runs as the same user with no sandbox (OD-21) and can read files in the home folder, as the parent can; accepted risk, see below |
| T3 gate bypass | Provider keys only in the gate; worker only holds a route token | Holds |
| T4 policy tampering | Child has no engine or gate-admin token; approvals go to the parent UI; hooks cannot grant | Holds |
| T6 prompt injection via repo | Untrusted repo agents ignored unless the repo is trusted | Holds for execution; F4 (name shadowing) is an availability quirk |

Accepted risks recorded elsewhere, not counted as findings: no sandbox (`OD-21`) so any agent with `bash` can read user files; provider keys in `api-keys.env`/`secrets.json` and route tokens in `gate.db` are readable by same-user processes (OD-22/OD-25, Doc 04 non-goal).

## Commands run and results

Environment: Windows 11, Node v24.19.0, Git Bash.

1. `node --test tests/hf-08-subagents.test.ts tests/gate-route-budget.test.ts` → **40 tests, 40 pass, 0 fail** (297 ms).
2. `node --test tests/e2e-harness.test.ts` → **22 tests, 22 pass, 0 fail** (15.4 s), including "task tool runs a user subagent in its own child session", "stopping a run stops its subagent too, and the session can be used again", and the `/v1/agents` validation case.
3. One-off Node script for F4 (temp user and project agent named `scout`, `loadSubagents` + the untrusted filter) → loaded `scout/project`, available to untrusted repo `[]`.
4. One-off Node script for F3 (`resolveSubagentTools` with capitalised tool names) → outputs quoted in F3.
5. One-off Node script for F1 (`estimateCost`, in-memory `openGateDb`, `createRouteToken`, `checkBudget`, `recordUsage`) → numbers quoted in F1.

## Not run

- A live paid-provider spend test against the run: no paid grant path exists today (OD-06) and paid calls are forbidden for this review. F1 and F2 rest on code traces and the unit-level runs above.
- macOS and Linux.
- A real Claude/Qwen agent file from disk (the format was tested with constructed strings).
- Desktop and web UI display of child approvals (the HTTP event path was checked in e2e).
- Full `npm test` (other reviewers were running tests at the same time).

## Test gaps worth adding

- No end-to-end test that a real gate request with a child route token at the slice boundary is refused (only direct `checkBudget` calls with inserted usage). No test where a provider reports more prompt tokens than the estimate (F1).
- No test that `def.model` is checked against the order or selector rests (F2).
- No test for untrusted project agents being ignored at task time (the e2e test uses a user-scope agent), and no test for the name shadowing in F4.
- No test that a Claude-format definition imports and that `disallowedTools` removes the named tools (F3); no comma-in-description import test (F5).
- No test that the child cannot request the parent's token or tools (structurally true; not asserted), and no test for `SubagentStop` firing.
- No e2e for `AUTO` fallback inside a subagent staying under its slice.

## Recommendation

Move P3-10 out of `review` for security: the required controls (own route token, gate-enforced slice, family budget, read-only default, trust gate, child abort, approval isolation) are present and tested. Record F1–F4 as follow-ups; fix F1 before paid grants ship (P2-06) and F3/F5 as part of the Qwen/Claude import path.
