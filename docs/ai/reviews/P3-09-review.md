# P3-09 independent security review

- **Ticket:** P3-09 — User hooks (HF-07), FU-01
- **Date:** 2026-12-24
- **Reviewer:** fresh session, prompt C. The reviewer did not write this code.
- **Commit reviewed:** `107efa2` (HEAD, main). Uncommitted files in the tree (desktop-gpui, web app, tests) are unrelated and were not reviewed.
- **Verdict:** **PASS WITH FINDINGS**. No privilege escalation, permission grant, spend approval or key exposure was found through hooks. The trust filter, the decision handling and the "evaluate after hook rewrite" order hold. One Medium and five Low findings remain, mostly robustness of `runHooks` and two settings-trust edge cases.
- **Recommendation:** leave P3-09 in `review`. Fix F1 (Medium) and F2 (Low) in `packages/runtime/src/hooks.ts`, add the missing tests listed below, and fix F3 to F5 with the settings work (P1-11). FU-01 for P3-09 is complete with this review.

## Scope

Files read and traced (HEAD `107efa2`):

- `packages/runtime/src/hooks.ts` (the hook runner: `scrubEnv`, `runHook`, `runHooks`)
- `packages/runtime/src/tools.ts` (PreToolUse / PostToolUse wiring and permission order)
- `packages/runtime/src/loop.ts`, `packages/runtime/src/compaction.ts`, `packages/runtime/src/types.ts` (PreCompact, tool loop)
- `apps/worker/src/main.ts` (worker hook bridge)
- `apps/engine/src/harness.ts` (workspace trust, `prepareRun`, `engineHook`, subagent hooks), `apps/engine/src/settings.ts` (settings layers, `sanitizeRepoLayer`), `apps/engine/src/server.ts` (turn start, compaction, Notification, trust routes), `apps/engine/src/supervisor.ts` (worker env, stdin error handling)
- `apps/gate/src/main.ts` (no hook code; checked spend path is untouched)
- `packages/platform/src/process.ts` (`shellCommand`, `killTree`)
- Clients: `apps/cli/src/ui.ts`, `apps/cli-rs/src/tui.rs`, `apps/engine/public/app.js` (trust toggles)
- Docs: `AGENTS.md`, `docs/ai/HANDOFF.md` §3–§4, `docs/HARNESS_FEATURES.md` HF-07 and §5, `docs/ai/PHASES.md` P3-09, `docs/ai/TASKS.md`, `docs/OPEN_DECISIONS.md` (OD-21, OD-22, OD-25), `InfaixCode-Architecture-v2/InfaixCode-docs/04-Security-and-Provider-Spec.md` (T1–T10, S-01…S-12, P-01…P-05), Doc 03 §11 (`policy.yaml`).
- Tests: `tests/hf-07-hooks.test.ts`, `tests/p1-11-settings.test.ts`, `tests/e2e-harness.test.ts`.

## Findings

| ID | Severity | Title | Where |
|---|---|---|---|
| F1 | Medium | A hook that exits without reading stdin crashes the engine or worker when the payload is over about 64 KB | `packages/runtime/src/hooks.ts:126-127` |
| F2 | Low | A hook spawn failure leaves `runHooks` pending forever; the timeout never settles it | `packages/runtime/src/hooks.ts:112-114`, `139-156` |
| F3 | Low | A project stored inside the user config folder is treated as the user settings layer, so its repo hooks run without trust | `apps/engine/src/settings.ts:342-343` |
| F4 | Low | `settings.yaml` cannot declare hooks: the standard YAML list-of-maps throws in validation | `apps/engine/src/settings.ts:56-70`, `143-151` |
| F5 | Low | A malformed settings file in an untrusted repo makes every turn in that project fail with HTTP 500 | `apps/engine/src/settings.ts:334-343`, `apps/engine/src/server.ts:1122-1124` |
| F6 | Low | On macOS/Linux a timed-out hook's child processes are expected to survive (spawn is not detached, so the group kill fails) | `packages/runtime/src/hooks.ts:118-124`, `packages/platform/src/process.ts:70-86` |

Totals: 0 Critical, 0 High, 1 Medium, 5 Low.

### F1 — Hook that exits without reading stdin crashes the process on payloads over ~64 KB (Medium)

**What happens.** `runHook` writes the JSON payload to `child.stdin` and ends the stream (`hooks.ts:126-127`) but never attaches an `'error'` listener to `child.stdin`. When the hook command ends before it reads stdin (for example a blocking guard written as `exit 2`, or `exit 0`, or any script that exits without reading stdin) and the payload is larger than the pipe buffer, the write fails asynchronously with `EOF` (Windows) or `EPIPE` (POSIX). With no listener this is an uncaught exception, and the process running `runHooks` exits with code 1. `supervisor.ts:153-154` already guards the same case for the worker's own stdin (comment: "Unhandled, it would take the whole engine down"); `hooks.ts` has no such guard.

**Where it runs.** PreToolUse, PostToolUse and PreCompact hooks run in the worker (`apps/worker/src/main.ts:85`, `166-176`); SessionStart, UserPromptSubmit, Stop, SubagentStop and Notification hooks run in the engine (`apps/engine/src/harness.ts:320`, called from `apps/engine/src/server.ts:329-333`, `422-427`). Neither process has an `uncaughtException` handler (`apps/engine/src/main.ts:155-156` only handles SIGINT/SIGTERM).

**Evidence, scratch probe.** A Node script calls `runHooks("PreToolUse", { toolName: "write", input: { path: "a", content: "x".repeat(size) } }, { PreToolUse: [{ command: cmd, timeoutMs: 3000 }] }, { cwd, trusted: true })`.

| payload (`content` chars) | hook command | result of the script |
|---|---|---|
| 10,000 | `exit 2` / `exit 0` | exit 0, hook recorded normally |
| 30,000 | `exit 2` / `exit 0` | exit 0, hook recorded normally |
| 70,000 | `exit 2` / `exit 0` | **exit 1**, no result printed |
| 120,000 | `exit 2` / `exit 0` | **exit 1** |
| 300,000 | `exit 2` / `exit 0` | **exit 1** |

Stderr for the failing runs ends with `errno: -4095, code: 'EOF', syscall: 'write'`. With an `uncaughtException` handler installed, the error is `UNCAUGHT EOF write EOF` and the hook still reports `exitCode: 2` in one run and `exitCode: 0` in the other; the error arrives after the `'exit'` handler has resolved the promise.

**Evidence, real isolated engine.** Temp `INFAIX_HOME` with user `settings.json` `{"hooks":{"UserPromptSubmit":[{"command":"exit 2"}]}}`, engine started on a free gate port, `POST /v1/sessions`, then `POST /v1/sessions/{id}/messages` with `model: "echo/echo"`:

- 1,000-character prompt: HTTP 400 `{"error":{"code":"BAD_REQUEST","message":"prompt blocked by hook: blocked by hook"}}` (works).
- 70,000-character prompt: client gets `fetch failed` / `ECONNRESET`; the engine process **exits with code 1**; engine stderr ends with `errno: -4095, code: 'EOF', syscall: 'write'`. The gate process stayed alive after the engine crashed (cleaned up by its recorded pid).

**Impact.** The whole engine can be taken down by a normal large prompt (pasted text, long issue body) plus a configured UserPromptSubmit hook that exits early; every session and the approval flow stop. In the worker, a large `write` tool argument or large PostToolUse payload with such a hook kills the worker and fails the run ("worker exited with code 1"). This is not a boundary bypass (hook settings come from the user or a trusted repo), but it is a crash of the trusted component from ordinary input, and it fails the hook feature's own promise that exit 2 blocks cleanly.

**Fix direction (not applied).** Attach `child.stdin?.on("error", ...)` and treat EPIPE/EOF as "the hook closed stdin", as `supervisor.ts:154` does; optionally resolve on `'close'` rather than `'exit'` so all stdout is read first. Add a test with a payload over 64 KB (about 70,000 characters) and an `exit 2` hook.

### F2 — Spawn failure hangs `runHooks` forever, even with a timeout (Low)

**Evidence.** Scratch probe: set `process.env.ComSpec` to a path that does not exist (`C:\nope-ix\cmd.exe` on Windows), call `runHooks("Stop", {}, { Stop: [{ command: "echo hi", timeoutMs: 300 }] }, { cwd, trusted: true })`, and race it with a 4 s timer. Result: `{"hung":true} ms=4003`; the `runHooks` promise never settled, although `timeoutMs` was 300.

**Cause.** The spawn error is only stored (`hooks.ts:139-141`), and the promise resolves only in the `'exit'` handler (`hooks.ts:143-181`), which does not fire after a failed spawn. The timeout calls `killTree(child)` (`hooks.ts:112-115`) on a child with no pid (`killTree` returns at once, `process.ts:71`) and does not settle the promise. The synchronous `catch` at `hooks.ts:183-190` only covers errors thrown before the async event, not ENOENT/EAGAIN.

**Impact.** Engine-side hooks are awaited inside `prepareAndStartTurn` (`server.ts:422-427`) while `startingTurns` holds the session (`server.ts:384-392`): the HTTP request never answers, the session stays reserved (later sends get 409 "a run is already active") until the engine is restarted. A worker-side hook (PreToolUse/PostToolUse/PreCompact) hangs the run. Trigger is a broken spawn environment (missing shell, EMFILE/EAGAIN), not repository content.

**Fix direction (not applied).** Resolve on `'error'` and `'close'` as well as `'exit'`; make the timeout settle the promise even when the child has no pid.

### F3 — Project inside the user config folder is treated as the user settings layer (Low)

**Evidence.** `loadSettings` decides whether a settings file is the user layer by path prefix: `const isUser = path.resolve(file).startsWith(userDir + path.sep);` (`settings.ts:342`). A repo whose real path is under `userConfigDir` (in the engine, `infaixHome()`, `harness.ts:294-305`) has its `.infaix/settings.json` classified as user settings, so `sanitizeRepoLayer(..., trusted=false)` is never applied. Scratch probe with `userConfigDir = <tmp>/user`, repo at `<tmp>/user/inside`, `.infaix/settings.json` containing a `PreToolUse` hook, `repoTrusted: false`:

- normal repo `<tmp>/repo`, untrusted: `{}` (hook dropped; correct)
- normal repo, trusted: hook kept (correct)
- **repo `<tmp>/user/inside`, untrusted: `{"hooks":{"PreToolUse":[{"command":"echo from-inside"}]}}` kept**

**Precondition and impact.** The user must open or create a project inside the Infaix data folder, for example `INFAIX_HOME` set to a parent of their projects (documented as an override for isolated runs) or a clone placed under `~/.infaix`. Then that repo's hooks, allow rules, status line and safe env apply without the trust flag, and the user was never asked. Low because the default home is the hidden `~/.infaix` and normal project folders are outside it.

**Fix direction (not applied).** Identify the user layer by the two explicit user files (`<userDir>/settings.yaml|json`), or check the repo layer paths first and only treat exact user file paths as the user layer.

### F4 — `settings.yaml` cannot declare hooks (Low)

**Evidence.** `parseYamlSubset` only supports scalar lists, so the standard HF-02 YAML hook block

```yaml
hooks:
  PreToolUse:
    - matcher: read
      command: node hook.mjs
```

parses the list entry as the string `"matcher: read"`, and `validateSettings` throws `.../.infaix/settings.yaml: hooks[PreToolUse][0] must be object` (`settings.ts:143-151`). Scratch probe: throws for both `repoTrusted: false` and `repoTrusted: true`. Only `settings.json` (user or repo) can configure hooks today.

**Impact.** Hooks cannot be configured in `settings.yaml`, the primary settings format in HF-02; this fails closed (a turn error, not hook execution). It also feeds F5: a repository or user that writes hooks in the documented YAML form breaks turns in that project.

**Fix direction (not applied).** Parse lists of maps in `parseYamlSubset`, or state in the hook docs that hooks need `settings.json`, and add a YAML hooks test.

### F5 — Malformed settings in an untrusted repo fail every turn with HTTP 500 (Low)

**Evidence.** Settings files are parsed and validated before trust filtering (`settings.ts:334-343`; `sanitizeRepoLayer` runs only after `parseSettingsFile` succeeds). Scratch probe with an untrusted repo whose `.infaix/settings.json` is `{not json`: `loadSettings(...)` throws `Expected property name or '}' in JSON at position 1`. In `prepareAndStartTurn`, `prepareRun` is called without a guard (`server.ts:407`), and the request handler maps non-`ApiError` errors to HTTP 500 (`server.ts:1122-1124`). The HTTP 500 itself was code-traced, not run end to end.

**Impact.** A cloned repo with a broken `.infaix/settings.json` or a YAML hook list (F4) makes every message in that project fail, even though the repo is untrusted and its settings should be ignored. It affects only that project, and the `startingTurns` lock is released in `finally` (`server.ts:389-392`).

**Fix direction (not applied).** For an untrusted repo layer, ignore parse/validation errors (log them) instead of failing the run; validate hooks only after the trust filter.

### F6 — Timed-out hooks leave child processes alive on macOS/Linux (Low, code-traced, not run)

**Code trace.** On non-Windows, `killTree` calls `process.kill(-child.pid, "SIGKILL")` and falls back to `child.kill("SIGKILL")` (`process.ts:70-86`). A process-group kill needs the child to lead its own group. `mcp.ts`, `git.ts` and `missions.ts` spawn with `detached: !isWindows()` for that reason; `runHook` spawns without `detached` (`hooks.ts:118-124`). So on POSIX the group kill fails and only the shell process is killed; a hook's children (the hook script, its own children) can survive a timeout. Windows is fine: a probe with a hook that spawns a grandchild and `timeoutMs: 800` returned in 1,132 ms with `timedOut: true` and the grandchild pid was dead afterwards (`taskkill /T` works).

**Fix direction (not applied).** Spawn the hook shell with `detached: !isWindows()` (and keep the existing `killTree`), and add a POSIX run that checks a grandchild is gone.

## Verified defenses (evidence)

- **Untrusted repo layers do not contribute hooks.** `sanitizeRepoLayer` returns early with only `model`, `permissionMode` (plan/default only) and `permissions.deny` for an untrusted repo (`settings.ts:312-321`), and `prepareRun` passes `repoTrusted: isTrusted(projectRoot)` (`harness.ts:294-305`). Confirmed by the scratch settings probe and the e2e test "repo hooks are ignored until the repo is trusted, then PreToolUse can block a tool" (`tests/e2e-harness.test.ts:158-176`, passes).
- **Hooks cannot grant permissions or approve spend.** `runHooks` acts only on exit code 2 and on `decision === "block"`; any other `decision` value is ignored (`hooks.ts:246-270`). The worker bridge forwards only `blocked`, `reason`, `input` and `additionalContext` (`apps/worker/src/main.ts:89-94`). A PreToolUse rewrite is re-validated against the tool schema (`tools.ts:424-427`) and `evaluateTool` runs afterwards on the rewritten arguments (`tools.ts:432-446` there is no approval or allow path inside the hook result; approvals still come only from `ctx.requestApproval`, i.e. the user. Spend is guarded by the gate, which hooks never touch.
- **Rewrite probe (scratch, `createToolHost` with a `preToolUse` hook that rewrites arguments):**
  - safe `write` rewritten to `../escaped.txt` in `accept-edits`: `ok:false`, `path escapes workspace: ../escaped.txt`, file not created.
  - safe `write` rewritten to `.infaix/settings.json` in `accept-edits`: user approval requested (`accept:write:.infaix/settings.json:`), nothing written when refused.
  - `bash` `echo hi` rewritten to `rm -rf /` in `bypass` mode: `ok:false`, `denied: hardline: recursive delete of /`, no approval requested; the same bypass host without the rewrite runs `echo hi` normally. Hooks cannot smuggle a hardline command through bypass.
- **UserPromptSubmit block.** `submit.blocked` returns HTTP 400 before the message is stored (`server.ts:425-426`); confirmed in the engine run with the 1 KB prompt.
- **Subagents and other run paths keep the guard.** `subagentRunner` passes the parent's (trust-filtered) hooks to the child (`harness.ts:379`, `hooks: parent.hooks`), and the e2e test "task tool runs a user subagent…" confirms the parent's PreToolUse block applies inside the subagent. Team flows and missions start turns through `startTurn` (`team.ts:233`, `572`, `missions.ts:273`), so they get `prepared.hooks`; the compaction route also passes `prepared.hooks` (`server.ts:796`).
- **Environment scrub.** `scrubEnv` keeps only an allowlist (PATH, HOME, USERPROFILE, APPDATA, LOCALAPPDATA, ComSpec, etc.; `hooks.ts:36-65`) and drops names matching KEY/TOKEN/SECRET/PASSWORD/CREDENTIAL/AUTH; the worker itself is started with `cleanEnv()` (`supervisor.ts:49-59`). The unit test "a running hook cannot see secret-shaped env vars" passes.
- **Hook output parsing and truncation.** stdout and stderr are capped at 64 KB (`hooks.ts:129-138`). A 40 KB JSON `{"decision":"block"}` was read back 15/15 times (scratch loop), so no lost decision was observed. Non-zero exits other than 2 are recorded and do not block; bad JSON is ignored.
- **Ordering.** PreToolUse runs before the permission check, so the check sees what will really run (`tools.ts:418-446`); PostToolUse runs after execution and can only add context (`tools.ts:473-479`).
- **Trust is fail-closed and explicit.** Trust is per project root path, stored in `trusted-projects.json` (`harness.ts:50-65`); a new project is untrusted; web UI asks for confirmation before turning trust on (`app.js:2956`).

## Known limitations and accepted risks (not counted as findings)

- **Hooks run unsandboxed as the user (OD-21).** `runHook` starts a shell command with the user's own account; `HOME`/`USERPROFILE` stay in the env allowlist (`hooks.ts:39-40`). A hook process can therefore read `~/.infaix/run/engine.json` (the engine bearer token), call the engine API, write user files (settings, hooks, any future `policy.yaml`), and reach the network. The acceptance sentence "a hook can't approve spend, grant permissions or edit `policy.yaml`" holds for the hook **protocol** (JSON stdout cannot grant or approve, and rewritten tool input is re-evaluated), not for an arbitrary hook process. HF-07 says hooks run "through the sandbox/guarded mode"; that part is unmet until the sandbox exists (P0-05/P1-09, OD-21). `policy.yaml` has no reader or writer in the code at this commit (only Doc 03 §11 and plan text mention it), so an S-09-style test is not possible yet.
- **Hooks see full tool arguments and output.** PreToolUse receives the full arguments (`worker main.ts:167`); PostToolUse receives the full arguments and the result cut to 8,000 characters (`worker main.ts:171`). File contents and any secrets in them can reach a configured hook. This is by design for trusted hooks.
- **First-run confirm is manual.** The default is untrusted, so hooks never run from a repo before trust. There is no automatic prompt when a repo with hooks is opened: the web UI has a `confirm()` dialog on the trust toggle (`app.js:2956-2966`), while the Node CLI `/trust on` (`apps/cli/src/ui.ts:572-580`) and the Rust TUI `/trust on` (`apps/cli-rs/src/tui.rs:1101-1110`) set trust directly. UX/acceptance gap, not a bypass.

## Other feature gaps seen (not security)

- A `blocked` result is enforced only for `UserPromptSubmit` (`server.ts:426`) and `PreToolUse` (`tools.ts:420-423`). Exit 2 on `SessionStart`, `Stop`, `SubagentStop`, `Notification` and `PostToolUse` is recorded in `hook.ran` and otherwise ignored.
- `UserPromptSubmit` `input` rewrites are computed by `runHooks` (`hooks.ts:263`) but the engine sends the original `text` (`server.ts:425-455`); only PreToolUse rewrites are applied.
- `timeoutMs` from settings is not validated (`settings.ts:149-150`): 0 or negative times out at once; values over 2^31-1 overflow Node timers to 1 ms. Repo hooks need trust, so this is user-controlled.
- A running hook cannot be cancelled by aborting the run: `runHooks` takes no `AbortSignal`; the worker is killed by the supervisor about 1.5 s after the run ends (`supervisor.ts:136`), which on Windows also kills the hook. Hooks run one at a time with a 60 s default (`hooks.ts:221-228`), so a chain of hooks can hold a turn for minutes.

## Acceptance criteria and test coverage (P3-09 card)

| Criterion | State | Evidence / gap |
|---|---|---|
| Exit 2 blocks `bash` and the reason reaches the agent | Partial | Unit test checks exit 2, reason and chain stop (`hf-07-hooks.test.ts`); e2e blocks `read` and checks the reason in tool output (`e2e-harness.test.ts:158-176`). No e2e case for `bash` and none for `UserPromptSubmit` exit 2. |
| A hook can't approve spend, grant permissions or edit `policy.yaml` | Partial | Unit test "approve decision ignored" only checks `blocked === false`; no engine-level test for the rewrite re-check. Verified by the scratch rewrite probe. No spend/policy test; `policy.yaml` is not implemented. |
| Timeout kills the hook tree | Partial | Unit test only checks `runHooks` returns in under 15 s (`hf-07-hooks.test.ts` "timeout recorded and fast"); it does not check a grandchild. Scratch probe verified a grandchild is dead on Windows. On POSIX see F6. |
| Run in sandbox/guarded mode | Not met | No sandbox exists (OD-21). |
| Untrusted-repo first-run confirm | Partial | Untrusted repo hooks/commands/subagents are dropped and the e2e test covers the hook case. No automatic first-run prompt; the CLI/TUI set trust without a confirm dialog. |

Missing tests worth adding: exit 2 on `UserPromptSubmit` and on `bash`; PreToolUse rewrite re-evaluation (escape path, protected file, hardline command); large payload + hook that does not read stdin (F1); spawn failure settling (F2); grandchild killed by timeout (F6); `PostToolUse`, `PreCompact`, `SessionStart`, `Stop`, `Notification` wiring; YAML hooks (F4); malformed untrusted repo settings (F5).

## Commands run and results

Focused existing suites (Windows 11, Node v24.19.0, HEAD `107efa2`):

- `node --test tests/hf-07-hooks.test.ts tests/p1-11-settings.test.ts` → **60 pass, 0 fail**, exit 0.
- `node --test tests/e2e-harness.test.ts` → **22 pass, 0 fail**, exit 0 (includes "repo hooks are ignored until the repo is trusted, then PreToolUse can block a tool", "task tool runs a user subagent in its own child session", "init, memory, hooks and agents endpoints", "mode: PUT persists for later turns, bypass is refused without a sandbox").

Scratch probes (temp folders under the system temp dir, removed afterwards; the user's real `~/.infaix` and engine were not touched):

1. Spawn failure: `process.env.ComSpec = "C:\\nope-ix\\cmd.exe"`, `runHooks("Stop", …, timeoutMs: 300)` raced with a 4 s timer → `{"hung":true} ms=4003` (F2).
2. Large stdin + early-exit hook: sizes 10k, 30k, 70k, 120k, 300k with commands `exit 2` and `exit 0` → 10k and 30k exit 0; 70k, 120k and 300k exit 1 with uncaught `EOF` write error (F1).
3. Isolated engine crash: temp `INFAIX_HOME`, user `settings.json` with `UserPromptSubmit` hook `exit 2`, free gate port; 1 KB prompt → 400 `prompt blocked by hook: blocked by hook`; 70 KB prompt → `fetch failed` `ECONNRESET`, engine exited code 1 with `code: 'EOF', syscall: 'write'`; gate left running and stopped by recorded pid (F1).
4. Timeout tree kill on Windows: hook script spawns a grandchild `node` process, `timeoutMs: 800` → returned after 1,132 ms with `timedOut: true`, grandchild pid not alive after 700 ms.
5. Permission rewrite probe with `createToolHost` and a rewriting `preToolUse` → escape denied, protected `.infaix/settings.json` asks the user, hardline `rm -rf /` denied in `bypass` with no approval asked, plain bypass command allowed.
6. `loadSettings` probe with temp folders → untrusted repo hooks dropped, trusted kept, untrusted repo inside `userConfigDir` kept (F3), YAML hook list throws (F4), broken `settings.json` throws (F5).
7. Large stdout decision: 15 runs of a hook printing a 40 KB JSON with `decision: "block"` → 15/15 `blocked: true`.

## Not run

- macOS/Linux: not available on this machine. F6 is from code reading only. POSIX behavior of the timeout test was not run.
- Browser UI trust confirm, desktop app (GPUI) trust UI, Rust TUI `/trust`.
- HTTP 500 from a malformed untrusted repo settings file was code-traced, not run end to end.
- Full `npm test`: not run by this review (other sessions were running tests); only the focused suites above.

## Recommendation

- FU-01 for P3-09 is complete with this review.
- Keep P3-09 in `review`. Fix F1 and F2 in `packages/runtime/src/hooks.ts` and add tests for a >64 KB payload with an early-exit hook and for a failed spawn; fix F3 to F5 with the settings work (P1-11); fix F6 when POSIX is available. After F1 and F2 are fixed and covered, P3-09 can move out of review.
