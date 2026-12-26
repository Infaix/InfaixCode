# STATE — read first, update last

Last updated: 2026-12-24 · by: Claude (FU-01 security reviews, desktop/web review fixes, updater test, web model order UI, P3-09 F1/F2 fix)

## Snapshot

New agent? Read `docs/ai/HANDOFF.md` first — it is the start-here guide (first 10 minutes, plan-vs-reality, traps, next work per phase).

- Architecture v2: complete, 8 docs, agreed by Cedric (formal "Accepted" marking pending OD-01).
- Plan: `docs/ai/PHASES.md` (every step to "harness ready"), `docs/HARNESS_FEATURES.md` (HF-01…16), `docs/CLIENTS_SPEC.md`.
- Code: engine, gate, worker, Node CLI, Rust CLI/TUI, web app, Tauri desktop shell, and a Rust GPUI desktop (`apps/desktop-gpui`) with Chat, Dev, and Cowork. The terminal client stays `apps/cli-rs`, including `infaix acp`. Built: P1-01…P1-15 (reduced form, see OD-17…OD-22), P2-01, P2-03, P2-07, P2-08…P2-11, P3-09, P3-10, NA-01…NA-06 and NA-09 in reduced form (`review`). FU-01 independent security reviews are in `docs/ai/reviews/` (P2-09 and P3-10 passed with Low/Info findings; P3-09 F1 and F2 are fixed and covered, with Low items F3–F6 open; P2-07 has one Medium finding and stays in `review`). `npm test` → 721 pass, 0 fail (Windows 11, Node 24.19.0). OpenCode Go is a paste-key provider (`OPENCODE_API_KEY`). The web app is an IDE workbench with a token tracker and eight theme skins; its model list starts with Automatic and Settings, Tools, Models holds the model order with resting state, Try again now and Add to order. The Rust TUI and GPUI desktop still use the Hermes navy portal palette.
- Plan deviations (open, Cedric decides): OD-17 built before Phase 0 exit · OD-18 no pnpm/tsconfig/typecheck/lint/depcruise/CI, zero deps · OD-19 own agent loop instead of Pi SDK · OD-20 no Zod · OD-21 no sandbox, bypass disabled · OD-22 provider keys in a 0600 file, not the keyring · OD-23 ADR-018 (Experiential Labs) is stale — they now have a public API · OD-24 clients in Rust, engine/gate/worker stay Node · OD-25 human-editable keys file in `%USERPROFILE%\InfaixCode`.
- Spikes: Wave A on Windows — P0-06 review, P0-14 done, P0-16 partial, P0-08 partial. Not run: P0-01, P0-07, Waves B–D, cross-OS.
- Git: `main` is at `107efa2` (2026-12-24) and matches `origin/main`. Branch **`P1-11-P3-10-harness-features`** is merged (an ancestor of `main`). The working tree holds uncommitted changes (desktop `flow.rs`/`main.rs`/`order_view.rs`, web `app.js`/`index.html`/`style.css` incl. the Automatic and model order UI, `packages/runtime/src/hooks.ts` with `tests/hf-07-hooks.test.ts` for P3-09 F1/F2, `tests/p2-updater.test.ts`, `docs/ai/STATE.md`/`TASKS.md`/`HANDOFF.md`, new `tests/p2-web-events.test.ts` with 8 tests) and the untracked `docs/ai/reviews/`. Remote `origin` is `https://github.com/Infaix/InfaixCode.git`.
- Machine: Windows 11, Node 24.19.0, npm 11.17.0, git 2.54.0, Ollama present (no tool-calling model pulled), Rust 1.100.1 + MSVC VS 2022 Community + WebView2. **Missing**: pnpm. No `node_modules` in the repo.
- Subagents: `sonnet`/`opus`/`fable`/default subagent models 404 in this environment (env overrides); pass `model: "haiku"` explicitly and verify every Haiku result yourself.

## Awaiting Cedric (agents must not act on these as decided)

1. OD-17…OD-25 (plan deviations above).
2. OD-01 (Doc 1 "Accepted"), OD-02 (move docs to `docs/architecture/`), and the recommended OD-03…OD-10, OD-13, OD-14 (working assumptions until approved, `WORKING_DECISIONS.md`).
3. Installs (M0-04): Ollama tool-calling model (e.g. `qwen3:4b`), pnpm via corepack, Rust + MSVC build tools. Free provider keys via env vars for P0-07.
4. Phase 3 entry decisions: OD-04, OD-05, OD-08.

## Recommended next steps (in order)

1. Cedric: items 1–2 above, then 3.
2. Agents, no approval needed: the list in `docs/ai/HANDOFF.md` §6.1. FU-01 is done (`docs/ai/reviews/`); next fix the review findings (P2-07 F1 agent tools reading the keys folder, P2-09 LOW-1, then the Low items, incl. P3-09 F3–F6), then checkpoint retention, session delete, rewind vs todos, Doc 04 test IDs, P0-09 spike.
3. After installs/keys: Phase 0 steps 0.3–0.9 in `PHASES.md` (P0-01, P0-07, Waves B–C, cross-OS, M0-06 incl. OD-17…OD-22, doc move).
4. Then Phase 2 open tickets (P2-01…P2-07, P2-12, P2-13) per `HANDOFF.md` §6.2.

## Blockers / risks to keep in view

- Types are never checked (OD-18): a type error only shows when the code path runs.
- Pi SDK churns weekly (R-01) — only relevant if OD-19 moves to Pi.
- Windows sandbox is alpha (R-02): decided by P0-05; until then bypass stays off (OD-21).
- Spend leakage via runtime retries/compaction (R-03): P0-15; compaction already goes through the gate.
- Windows process-tree cleanup mechanism undecided (OD-11); code uses `taskkill /T /F`.

## Session log (newest first, append only)

### 2026-12-27 — Claude: version 1.0.1, first release through GitHub
- **Cedric chose** GitHub builds (docs/RELEASING.md) over uploading by hand. The `release` environment exists; the tag `v1.0.1` waits until "Required reviewers" is on.
- **Rehearsal:** every step of `release.yml` ran on a fresh clone without a Git identity and passed. It found one test that needed a Git name (fixed), and the CLI is now built before `npm test`, which would run out of time on a cold computer.
- **First run on GitHub failed** in `npm test`: tests compared `%TEMP%` in its short form (`RUNNER~1`), and the first DPAPI call through PowerShell took over 20 s. The workflow now sets a long temp folder, starts PowerShell once, runs the tests before the slow build, and shows failed tests as annotations. Known: a key that cannot be sealed in time is kept as plain text until "Encrypt them".
- **Not tried:** an update from GitHub.

### 2026-12-26 (5) — Claude: updates, shared models, CLI lists and activity, floating glass
- **Updates:** installed copies could not update because they had no key and GitHub has no release. The key exists now: private half in `%USERPROFILE%\InfaixCode-release` (never in the repo), public half `apps/updater/update-key.pub`. App and CLI show installed and newest version, progress and errors. `infaix update` asks first; without a terminal it needs `--yes`.
- **Shared choices:** favourites and recent models are engine settings (`/v1/models/mine`, event `models.mine`). OD-42.
- **CLI:** `picker.rs` (lists for model, effort, mode, skills, chats, questions), `activity.rs` (fading dot, subagents, commands, tokens, time), `models.rs`, `secrets.rs` (also used by the desktop), `--skill`, `--stdin`. New event `subagent.updated` on the parent chat.
- **References:** Cline (Apache-2.0), AnythingLLM, crewAI, browser-use (MIT), Firecrawl, Postiz (AGPL-3.0) and the design skills of jakubkrehel and emilkowalski (MIT) were read for ideas. Nothing was copied or installed.
- **Review:** a separate agent. Its main finding: typing a letter in a question moved the "yes" answer to the front, so Enter could install an update. Fixed with a test, like the gaps in hiding secrets. The fixes themselves were not reviewed. Left as is: marking a favourite in the CLI waits for the engine, and times are off if the engine's clock is.
- **Not tried:** a real update from GitHub, a real paid model, a Mac, terminals other than a simulated one on Windows.

### 2026-12-26 (4) — Claude: live agent activity, Stats, achievements, pet
- **Asked by Cedric**, with TokenTracker as the reference. Only its public README was read; no code was taken.
- **Agent activity:** `working.rs` shows three dots, time, skills and tokens while a job runs. Guesses say "about"; the engine's count replaces them.
- **Stats (Ctrl+6, `/stats`):** `stats.ts`, `stats-read.ts`, `stats-worker.ts`, `stats_view.rs`. Reads Claude Code, Codex, OpenCode and Gemini CLI only after a yes, keeps counts, model and skill names and times, and file names only as a hash. InfaixCode's own numbers come from the gate (`/admin/usage/buckets`, new column `usage.cached_tokens`). Prices: LiteLLM list or the user's own. See OD-41, D-43.
- **Each request counts once:** Claude Code by message and request id, Codex by its running totals, OpenCode by its message ids. Codex and OpenCode were compared with their own totals and match.
- **Review:** a separate agent; its findings are fixed with tests, except that a price can fall back to the same model name of another provider. The fixes themselves were not reviewed.
- **Not tried:** a real Gemini CLI record, a real paid model, a Mac.

### 2026-12-26 (3) — Claude: speech models, dictation everywhere, GitHub search, languages, Open Folder (`ccd90ea`)
- Voice: `apps/engine/src/voice.ts` lists, downloads and removes the engine (transcribe.cpp 0.6.0) and four models, all pinned by SHA-256; models Handy already downloaded are used where they are. `speech.rs` runs them in a helper process (`--voice-helper`), `voice.rs` talks to it, `words.rs` corrects names and drops fillers, `voice_view.rs` is the settings page. On 6 real recordings (485 words) the Windows recognizer differed from Parakeet Ultra in 82% of the words.
- Dictation (`dictation.rs`, `--dictation`, Windows only, off by default): shortcut, bar that never takes the focus, types into the window that was in front when it began, otherwise clipboard. The updater ends it (`endDictation`), the uninstaller removes its own start entry only. OD-40.
- GitHub search: `searchPacks` with kind, language, activity, licence, sorting and pages. "Look at it" also shows repositories that cannot be installed, with the start of their README as text.
- Languages: `languages.rs` colours 61 languages without a grammar, plus your own from `languages/*.json` in the data folder. `run_view.rs`: Run, Preview and Settings, Languages. The app now tells the engine which file is open (`follow_file`); before, running one file was never offered.
- Open Folder (`folder_view.rs`): Ctrl+O, recent folders, `--folder`, reasons when it fails. The old window closes unless it has unsaved files, a working agent or an open terminal.
- An independent review found no high finding. Fixed: curly quotes in file names reached PowerShell as arguments, a crafted README could block the engine, two downloads of the engine at once, another copy's start entry, words typed into a window you switched to, keys in the helper's environment. Not changed: a model another program downloaded is recognised by name and size, not by checksum.
- Not tried: a real microphone, typing into a real program, the downloads from inside the app, macOS.

### 2026-12-26 (2) — Claude: marketplace, protected keys, attachments, live voice, glass (`9eb0f03`)
- Keys: `packages/platform/src/secrets.ts` encrypts with DPAPI on Windows (OD-22, OD-25 updated). A damaged file is set aside, a value Windows will not open is not asked for again for five minutes.
- Extensions from GitHub: `apps/engine/src/packs.ts` (search, look, install at the commit you looked at, update, remove). Text only: skills and commands. A pack's command runs no shell line, reads no `@file` and picks no model, and never replaces your own command.
- Always-on skills (`alwaysSkills`): infaix-router, using-superpowers, ponytail; left out for models with less than 32k. Superpowers 7.0.2 is vendored under `apps/engine/skills/third-party`.
- Model switch: more than 8,000 tokens of history are summarised for the new model. `message.user` now carries the model asked for; the usage record is not used for this (it has another name for the model, and every message would have been summarised).
- Desktop: `market_view.rs`, `attach.rs`, `icons.rs`, new recording panel in `voice.rs`/`transcript_view.rs`, Ctrl+Enter sends, order favourites / free / all, glass window and rounded corners (DESIGN.md). Web UI: Ctrl+Enter. Installer: the command line app is a named choice, on by default in a fresh install with windows.
- An independent review found one critical (a pack command could run a shell line without asking), one high (the summary at every message) and more; all fixed with tests where practical. A second one found files that could tag along with a later message of the same words, and set-aside `secrets.json.*` files that agents could read; both fixed with tests, not reviewed again.
- Not tried: a real microphone (loudness bars), picking a file in the real dialog, real models. Only text files can be attached. Enter still sends in the CLIs: many terminals cannot tell Ctrl+Enter from Enter.

### 2026-12-26 — Claude: two findings of the push review (`28ac532`)
- **Links out of a project:** a project's instruction files, commands, subagents and skills could be links to any file on the computer, whose text then went to the model provider. They must now lie inside the project (`resolveWithin`). Test in `tests/p2-keys-files.test.ts`; it fails on the old code.
- **Update key:** `package.mjs` takes the key out of its environment before it starts cargo, NSIS or signtool. On GitHub the installer is made without the key (`--from-app --unsigned`), and a step of its own signs (`--sign`), which starts no other program. A failed NSIS run leaves no half installer. Tried here with a throwaway key; the workflow itself has still never run.
- **Known, not done:** NSIS comes from Chocolatey, pinned by version but not by our own checksum.
- **Uninstall button** in Settings, Updates and about. It asks once, closes the app and starts `uninstall.exe /YES`. A copy that was not installed says how to remove it.
- **Tried in the real window** with a test copy: Update, Restart to finish (1.0.0 to 1.0.1, about 14 seconds), then Uninstall. The chat stayed. The source was a server on this computer, not GitHub, which has no release yet.
- **Build folder** of `package:windows` is now in `%TEMP%`: cargo was refused its folder on Cedric's USB stick.

### 2026-12-25 (3) — Claude: Windows installer, release updater, v1.0.0
- **Built:** version 1.0.0 in one place (`package.json`, `scripts/release/version.mjs`), a per-user NSIS installer with its own Node (`packaging/`, `scripts/release/package.mjs`), an updater for installed copies that takes only releases signed with an Ed25519 key (`apps/updater/src/release.ts`), a release workflow that ends in a draft, and `docs/RELEASING.md`. Checkouts still update through git. Plan: `docs/superpowers/plans/2026-12-25-windows-release.md`.
- **Tried for real on Windows 11:** `npm run test:installer` installs, updates over HTTP, blocks, cuts off and removes a copy under another name.
- **Agents:** four haiku researchers, two sonnet reviewers (plan, then code). All code is from the lead session.
- **Needs Cedric:** the update key (`npm run release:key`), a licence (OD-39), OD-38 before others get the app, and pushing the tag. No release was made.

### 2026-12-25 (2) — Claude: the rest of the harness and IDE report
- **Built:** a sandbox for commands (`apps/cli-rs/src/boxed.rs`, `packages/platform/src/box.ts`, `packages/runtime/src/box-guard.ts`), other agents in the model menu (`packages/runtime/src/outside-agent.ts`, `apps/engine/src/agents.ts`), language server errors for the agent (`apps/engine/src/checks.ts`), taking back a waiting message, reads side by side, daily tidying (`apps/engine/src/tidy.ts`), guard hooks that block when they fail. Settings pages "Other agents" and "Sandbox and checks".
- **Reviews:** seven haiku reviews, four of them of fixes, and several rounds of the automatic security review. After `443c729`: after a crash in the middle of a sandboxed command the project loses its trust and the user is told what is different; no file is changed. Settings are not read while one runs. After `d8b42b3`: every read of project settings, commands, subagents and skills holds the lock of the sandbox (`readTrusted`), a crash always takes the trust away, and the lock and journal moved out of the shared temp folder on macOS and Linux. P2-07 F1 is fixed: `isSecretPath` (platform) guards the editor, `resolveWithin`, search, other agents, "@" files and instruction files. A project's instruction file can no longer import from `~/.infaix`, which worked in any project, trusted or not. Fixed among others: a boxed command could replace the program that builds the box, Git settings in unusual places, a request that calls itself "read" but runs a command, a fork that shared the other agent's conversation, first errors lost when a file changed twice, sentences starting with "/" that the CLI swallowed.
- **Known, not done:** no real agent, model, language server, Mac or Linux was used. The browser version has no pages for this. OD-37 and OD-38 need Cedric.

### 2026-12-25 — "/" commands, effort levels, build and test, messages during a run (Claude, UNCOMMITTED)
- Report: `docs/HARNESS_AND_IDE_REPORT.md` (DeepSeek Harness, Hermes, OpenCode, Pi, Void, VS Code against ours). Ideas only, no code copied.
- Gate: `effort.ts` (levels per model from OpenRouter, LM Studio, Ollama and DeepSeek; NVIDIA and OpenCode Go publish none), more room for the answer at high levels (counted before the budget check), a provider that is silent for 3 minutes counts as down, two indexes on the usage table.
- Engine: `build.ts` (listed commands only, trusted folders only, problems from the output) with `/v1/tasks` and `/v1/build`; `POST /v1/sessions/:id/steer`: words for a working agent, read between two steps, same prompt hook. Unread words start the next turn or come back as `message.unheard`.
- Runtime: edits forgive spaces, look-alike signs and a shared indentation when exactly one place fits; `syntax-check.ts` after a change; search says when it is incomplete; per-message context left the instructions, so they stay the same between messages. A hook answer that is cut off blocks.
- Desktop: `slash.rs`, `effort.rs`, `steps.rs`, `build_view.rs`. Rust CLI: the same commands with values, `/effort`, `/build`, `/test`, `/run`, `/update`. Node CLI: Tab completes commands, answers and messages work during a run (they used to wait for its end).
- Two haiku reviewers, 19 findings: 14 fixed, most with tests. Kept on purpose: a failed guard hook lets the tool run (OD-36), a build error is hidden when a language server reports the same line, switching chats while an agent works.
- Not tried: a real model or provider, a Mac, a real compiler other than through npm scripts.


### 2026-12-25 — Harness: tool work kept between messages, notes, skills, background commands (Claude, commit `570dbbb`)
- From five haiku studies of Hermes and DeepSeek Harness (ideas only): `packages/store/src/history.ts` rebuilds the tool calls and results for the next message (24,000 characters, newest first); `search_sessions` also finds what the agent wrote; `find_skills`/`load_skill`; `apps/engine/src/learn.ts` (project notes and skill drafts, both only after the user's yes, OD-35); `jobs.ts` (bash `background: true`, `background_command`); `outputs.ts` (`read_output`).
- Desktop: `learn_view.rs`, a bar above the message box and Settings, Memory. The CLIs and the web app have no screens for these yet.
- Three haiku reviewers; fixed with tests: NUL in a background command took the engine down; `resolveWithin` looked at `\\\\host\\share` paths before refusing them (Windows would sign in to that host); forking copied only the first 5,000 events; a summary dropped the last tool steps; damaged note files. Skill search re-ranked (rare words count more).
- Tests: engine 718, updater 16, Rust CLI 5, desktop 86, all passing. Clicked through with a stand-in model in both themes and at 1040x640.
- Open: these fixes have no second review. Background commands stay running if the engine is killed hard on Windows. Not tried with a real model.

### 2026-12-24 — P3-09 F1 and F2: hook stdin write error and failed spawn no longer crash or hang
- `packages/runtime/src/hooks.ts` (`runHook`): an `error` listener on `child.stdin` is attached before the payload is written. A hook that exits before it reads stdin (`exit 2`, `exit 0`) closes the pipe; the write then fails with `EPIPE` (POSIX) or `EOF` (Windows), and the hook now reports its own exit code instead of an uncaught exception that killed the worker or the engine. The promise also settles on the child `error` event when the child has no pid (a failed spawn sends no `exit`), on `close` as a fallback, and in the timeout when no child started; only the first of these settles. When the child did start, the timeout still kills the tree and the result comes on `exit`. The result shape is unchanged (`HookOutcome` type local to the file).
- Tests (`tests/hf-07-hooks.test.ts`, 2 new): "a hook that exits without reading a large payload still returns its exit code" runs `exit 2` and `exit 0` with a 70,000-character `UserPromptSubmit` text (over the pipe buffer) and checks exit code, `timedOut: false` and `blocked`; "a hook whose shell cannot start settles at once instead of hanging" points `ComSpec` at a missing path on Windows (a missing working folder on POSIX) and checks that the result settles with `error` set, `exitCode: null`, `timedOut: false`, well under the timeout, with a 4 s guard. Both fail on HEAD `107efa2` (proved with a temporary copy of HEAD `hooks.ts`, removed afterwards): the first with uncaught `Error: write EOF` (exit 1), the second with "runHooks did not settle after a failed hook spawn" after 4 s.
- Commands: `node --test tests/hf-07-hooks.test.ts` → 19 pass, 0 fail; `npm test` → 721 pass, 0 fail (exit 0, 88 s). Real isolated engine check (temp home with user `settings.json` hook `exit 2`, free gate port, throwaway project; engine killed and temp dirs removed): 1,000-character and 70,000-character prompts both got HTTP 400 `prompt blocked by hook: blocked by hook`, and the engine stayed up (`/health` 200, pid alive). Not run on macOS/Linux: the POSIX branch of the spawn test and F6 (POSIX timed-out hook children) were not run.
- Board: `docs/ai/TASKS.md` P3-09 row says F1 and F2 fixed and covered, F3–F6 Low open; `HANDOFF.md` §6.1 and the STATE snapshot are refreshed. Next security work: P2-07 F1, P2-09 LOW-1, then the Low items (P3-09 F3–F6 need the settings work and a POSIX machine).

### 2026-12-24 — web app: Automatic and the model order in the browser UI
- `apps/engine/public/app.js`, `index.html`, `style.css`: the top-bar model list starts with Automatic, then the models in the order, then the others. Automatic reads "Automatic (your order, N resting)" or "Automatic (your order, carries on at a limit)"; with an empty order it reads "Automatic (set up your order first)" and is disabled unless it is the chosen model. A resting model in the list gets its reason: "resting until HH:MM", "not reachable, waiting until HH:MM", "key refused", "no longer offered" or "check its key and plan". Choosing Automatic saves `model: "auto"` in settings. Choosing it with an empty order toasts the engine's words "Set up your order first, in Settings, Models." and changes nothing.
- Settings, Tools, Models has an "Automatic: your order" section before the model cards: the desktop explanation, each model with its number, resting text and Up/Down/Remove buttons, "Try again now" (shown only when a model rests; `POST /v1/models/order/wake`, then reload), and a status line (trying, "It is in your order now.", "Not added. …", or the empty-order note). Each model card has an "Add to order" button (or "In your order"): it first calls `POST /v1/models/order/try`; only `ok: true` then sends `PUT /v1/models/order` with the model added. The order holds at most 12 models.
- The order loads with `refreshSettings()` (which also redraws the model cards) and reloads in `showTab("models")`, on every `model.switched` event (also when another chat is open), on `agent.settled`, and after a failed send (every model resting). A try note stays on background refreshes and clears when the Models tab opens. `armOrderTimer()` asks the engine again when the first timed rest ends, so a "resting until HH:MM" label does not outstay its time.
- Audit fixes: Up/Down/Remove redraws put keyboard focus back on the same row's button (or the next row's Remove); `req` errors carry `status` and `details`; the all-resting refusal in the chat keeps its line breaks (`white-space: pre-wrap`); `#composerError` holds `#composerErrorText` and `#retryOrder`, so "Try again now" shows beside the refusal, wakes the order (`POST /v1/models/order/wake`) and sends the kept words again when they are still in the box; static `aria-busy` removed from `#orderList`.
- Tests: `tests/p2-web-events.test.ts` (new `findAction` helper, 6 new cases) checks Automatic and resting labels in the model list, Automatic refused with an empty order, Up/Down/Remove/wake calls (method and body), the try-first add flow (success, failure, note clearing in `showTab`, 12-model limit), the refresh on `model.switched` (list, order rows, cards, `refreshSettings` card update), and the all-resting refusal with Try again now resending the kept words. Commands: `node --test tests/p2-web-events.test.ts` → 8 pass, 0 fail; `node --check apps/engine/public/app.js` → ok; `npm test` → 719 pass, 0 fail (exit 0, 90 s).
- Real browser, two passes (playwright-cli, isolated engine, temp home, free gate port, `echo/echo` and an unconfigured `no/such` model for resting rows; each time browser closed, engine killed, temp dirs and `.playwright-cli/` removed). Pass 1: order section layout, resting rows and labels, Automatic chosen (toast "model: Automatic", settings `model: "auto"`), Try again now, Down, Remove, empty-order state (Automatic disabled when another model is chosen), failed Add to order (echo cannot use tools: "Not added. echo from echo answered, but did not use the tool it was given. An agent needs that."), note cleared on tab switch. Pass 2: all-resting send showed the multi-line refusal with "Try again now" and the words kept in the box; the button woke the order, cleared the error and sent the words again; keyboard Enter on Up/Down/Remove kept focus on the moved row's button and on the next row's Remove. The success path of Add to order ("It is in your order now.") was not seen in a browser because the free echo model cannot pass the tool test; the fake-DOM test covers it.
- Not done: no browser run of a timed rest ending (the timer was not waited out); no Mac/Linux check.

### 2026-12-24 — FU-01: independent security reviews of P2-09, P3-09, P3-10 and P2-07
- Four fresh prompt-C sessions reviewed HEAD `107efa2` and wrote `docs/ai/reviews/P2-09-review.md`, `docs/ai/reviews/P3-09-review.md`, `docs/ai/reviews/P3-10-review.md` and `docs/ai/reviews/P2-07-review.md`. No source file was changed.
- Verdicts: **P2-09** PASS WITH FINDINGS (0 Critical/High/Medium, 1 Low, 3 Info; can leave `review` once LOW-1 is fixed or accepted). **P3-10** PASS WITH FINDINGS (0 Critical/High/Medium, 4 Low, 1 Info; can leave `review` for security; fix F1 before paid grants). **P3-09** PASS WITH FINDINGS (1 Medium, 5 Low; stays in `review`). **P2-07** PASS WITH FINDINGS (1 Medium, 3 Low, 1 Info; stays in `review`).
- Main open findings: P3-09 F1 — `packages/runtime/src/hooks.ts` writes the hook payload to `child.stdin` with no `error` listener, so a hook that exits without reading stdin (`exit 2`) crashes the worker, or the whole engine for `UserPromptSubmit`, on payloads over about 64 KB (reproduced on an isolated engine); F2 a hook spawn failure leaves `runHooks` pending forever. P2-07 F1 — the editor blocks the keys folder, `run/` and `secrets.json`, but the agent `read` tool (and `@` mentions) do not when the project root contains the home folder (reproduced: the key reaches `tool.finished` and `agent.settled`). P2-09 LOW-1 — after an approved `exit_plan`, the next message starts in plan mode again when the stored settings mode is `plan` (web UI, Node CLI, desktop); fails closed. P3-10 Low: one call can pass the USD slice through the prompt-token estimate; definition `model:` bypasses the model order and rests; Claude tool names are not normalised; an untrusted repo can shadow a user agent.
- Verified by this session: the hooks stdin/exit trace and the missing keys guard in `tools.ts` (present only in `files.ts`) in the code. Reviewers ran focused suites: P2-09 91 + 22 pass; P3-09 60 + 22 pass; P3-10 40 + 22 pass; P2-07 33 pass, all 0 fail. Full `npm test` was not run for this review session (no code changed); macOS/Linux and real provider keys were not run.
- Board: FU-01 `done`; the findings stay on the ticket rows (no new FU id: other worktrees already use `FU-07-cli-web-contracts` and `FU-08-gate-budgets`). `HANDOFF.md` §6.1 updated. Snapshot Git bullet, test count, Awaiting Cedric and next steps refreshed. Next step: fix P3-09 F1/F2 and P2-07 F1 first, then the Low items.

### 2026-12-24 — updater test: a failed engine start kills the engine it spawned (test fix)
- `tests/p2-updater.test.ts`: new `waitForEngine()` waits up to 60 s (the engine's own gate wait) for `run/engine.json` with the child's pid and stops at once when the child ends. On a timeout or an early exit it kills the process tree with `endEngine()` before it throws. Before, `start()` threw before the test's `try`, so the engine it spawned (and its gate) stayed alive and kept the test file process open; `node --test` hung and showed no failure. `endEngine()` waits up to 5 s after `killTree()`, then sends SIGKILL and waits 1 s more, and only then calls `unref()`, so a child that will not die cannot hold the runner.
- The "stops a running engine and gate…" test now starts both engines inside `try`, keeps every child in one list, and its `finally` calls `finish("test")` and then `endEngine()` for each child. An engine that ends before it is ready fails at once with its exit code instead of waiting 30 s.
- New tests: "kills an engine whose start fails instead of leaving it running" (a script that exits at once rejects with `ended before it was ready (code 3)`; `tests/fixtures/idle.mjs`, which never writes `engine.json`, rejects after 300 ms and is dead afterwards) and "gives up at once on a real engine that cannot start, and leaves nothing behind" (the real engine with its gate port held rejects with `code 1`, is dead, and writes no `engine.json` or `gate.json`).
- Commands: `node --test tests/p2-updater.test.ts` → 16 pass, 0 fail; `npm test` → 713 pass, 0 fail (exit 0, 72 s). Not run on macOS or Linux. An independent audit found the race after SIGKILL and the missing real-engine case; both changed.

### 2026-12-24 — web app: session check for chat lines, no lost startup events (review fix 5)
- `apps/engine/public/app.js` (`handleEvent`): a chat line shows only when a session is open and the event belongs to it (`forCurrent = Boolean(state.current) && sid === state.current.id`). Before, `forCurrent` was true whenever no session was open, so another session's `model.switched` line could land in the chat view. The `model.switched` branch itself was already after `if (!forCurrent) return;`.
- `apps/engine/public/app.js` (`init`): `subscribe()` now runs before the first awaited loads (sessions, models, settings, providers, approvals, usage). The stream starts with `last-event-id: now` at the start of `init()`, so events that arrive during startup are handled instead of lost. If the first loads fail, `init()` aborts the stream, so a failed start does not leave a reconnecting stream behind.
- Tests: new `tests/p2-web-events.test.ts` loads `app.js` in a small fake DOM (`node:vm`). It checks that a `model.switched` event from another session adds no line (with no session open and with one open) and the open session's own switch shows, that `/v1/events` is already open while `/v1/sessions` is still loading and an event sent then is handled, and that the live stream keeps another session's switch out of the open chat. Both tests fail on the old `app.js`. Command: `node --test tests/p2-web-events.test.ts` → 2 pass, 0 fail; `tests/e2e-harness.test.ts` → 22 pass, 0 fail (run by the audit). An independent audit found the aborted-stream point on a failed start and the missing note at the `model.switched` arm; both changed. Full `npm test` and the browser by hand were not run. Uncommitted desktop changes in the tree are from the earlier review fix 4.

### 2026-12-24 — desktop: prefetch keeps the open chat, "Try again now" retries (review fix 4)
- `apps/desktop-gpui/src/flow.rs` (`lines_from`): while it replays stored events it saves the open chat's `question`, `order.in_use` and `order.stuck` (with `live`, `approval` and `status`, which line building needs) and puts them back afterwards. A hover prefetch (`take_transcript` with `ahead`) can therefore not change the open chat's order state or stuck button. `take_transcript` for the open chat sets `order.in_use` from the last `message.user` of its stored events (`Order::last_sent_auto`). Opening a chat shows Automatic again when its last message used it, and the picked model otherwise.
- `apps/desktop-gpui/src/main.rs` (`ingest`): replay guards keep live-only state alone (`context`, `missions`, status, toasts); the shared `message.user` and `question.asked` code still runs on replay and `lines_from` restores what it touches. A `replaying` flag on `Shell` stops `push_line` and `message.assistant.delta` from scrolling the open chat to the end during a replay (`follows`).
- "Try again now" (`apps/desktop-gpui/src/order_view.rs`, `keys_view.rs`): `Stuck` keeps the words for the button. After a refused send they are the message that did not go out (`Stuck::unsent`); after a failed turn, `Continue from where you stopped.` (`Stuck::after`). The button wakes every model; when the wake succeeds it sends the kept words on Automatic and takes them out of the message box if they were there. A failed wake, or a send the engine cannot take (not ready, busy), keeps the button and puts the words in the box if it is empty. After a successful resend the note "Message not sent…" is removed; "This turn failed…" stays. "Go on with X" sends the kept words and keeps the button when the send fails. `send_text` returns whether it sent; `Msg::SendFailed` is now `Shell::send_failed`.
- Tests (`#[cfg(test)] mod tests` in `main.rs`, a test `Shell` with a real `Cmd` channel): `a_prefetch_leaves_the_open_chats_order_and_question_alone` (picked and Automatic prefetch; question, context, missions, toasts), `opening_a_chat_sets_the_order_from_its_last_message`, `try_again_now_sends_the_unsent_message_once_the_models_are_awake`, `a_refused_send_is_sent_again_after_try_again_now`, `a_failed_turn_on_automatic_is_sent_again_after_try_again_now`, `a_failed_wake_keeps_the_button_and_a_failed_turn_goes_on`, `a_retry_the_engine_cannot_take_keeps_the_button_and_puts_the_words_in_the_box`, `a_replay_never_moves_the_open_chat_to_the_end`; `order_view::tests::reads_whether_the_last_message_used_the_order`. Command: `cargo test --manifest-path apps/desktop-gpui/Cargo.toml --offline` with `CARGO_TARGET_DIR` on C: → 85 pass, 0 fail, no warnings. An independent audit found the failed-message capture untested, the stale "Message not sent" note, and the `context`/`missions` leak on prefetch; all three fixed and covered. The app was not opened to try this by hand.

### 2026-12-24 (night) — an engine older than its code (Claude)
- The engine and gate outlive the window, so after an update the app could keep talking to old code for days. On connecting, the desktop app compares the start of both (the time of `run/engine.json` and `run/gate.json`) with the newest `.ts` in `apps/engine/src`, `apps/gate/src` and `packages/*/src`, and shows **Restart engine** in the top bar.
- `apps/updater`: new command `stop [--force]`, sharing `stopEngine` with `finish`. A working agent is a refusal, also with `--force`. An engine from before `/v1/shutdown` (23 December) answers 404 and cannot say whether an agent works, so the app asks first and only then forces it.
- Checked on screen with a real engine from before 23 December in a scratch home. Tests: engine, gate and Node CLI 689 (five new ones from another session), updater 14, desktop 76. Not reviewed by another session. The CLIs do not check this yet.

### 2026-12-24 — selector rest rules (review fix 3)
- `apps/engine/src/selector.ts`: `key_refused`, `gone` and `not_allowed` rest with no end time until a model sync, key change or plan change (no 6 hours). Timed rests: `busy` 1 min (third in a row 1 h), `used_up` 1 h, `down` 5 min. A later failure keeps the longer rest, and a rest with no end time is the longest. `wake()` clears only the reasons that wait for a sync, key or plan change; new `wakeAll()` clears every rest and the busy count for "try again now".
- `apps/engine/src/server.ts`: `POST /v1/models/order/wake` calls `wakeAll()`; the automatic wake on `/v1/models/sync`, `/v1/keys/reload` and `/v1/providers…` calls `wake()`.
- Tests: `tests/p2-model-plan.test.ts` pins the rest time per reason, wake vs wakeAll, and the longer-rest rule; `tests/p2-model-switch.test.ts` checks that a refused key rests with no time and is woken by a sync, and that a used-up rest survives a sync but not "try again now". Command: `node --test tests/p2-model-plan.test.ts tests/p2-model-switch.test.ts tests/p2-model-switch-loop.test.ts tests/p2-gate-streaming.test.ts` → 42 pass, 0 fail. Full `npm test` not run.

### 2026-12-24 — string error codes and unknown error chunks (review fix 2)
- Gate: `apps/gate/src/failure.ts` adds `failureOfError`. It reads `status`/`code` as a number or a 3-digit string, else reads `code`, `type`, `status`, `message` as words (`insufficient_quota` → used_up, `rate_limit_exceeded` → busy, auth → key_refused, `model_not_found` → gone, overloaded/server → down). Request errors such as `invalid_request_error` or context length give no reason; an error nobody can place is `down`. `apps/gate/src/stream.ts` (error chunks) and `apps/gate/src/providers.ts` (`parseCompletion`) use it.
- Runtime: `packages/runtime/src/gate-client.ts` calls an error chunk with no `details` at all `down`; an explicit empty `details: {}` from the gate keeps meaning "the request itself was wrong" (no rest, no switch).
- Tests: `tests/p2-model-plan.test.ts` maps string codes, types, numbers and messages (rate/quota words beat request words in a message); `tests/p2-model-switch-loop.test.ts` covers an error chunk without details switching to the next model and an explicit `details: {}` chunk not switching; `tests/p2-model-switch.test.ts` covers a 200 JSON error with `code: "insufficient_quota"`, a stream error chunk with `type: "rate_limit_exceeded"`, and an unknown error chunk after shown text (`agent.settled` has model and `why: down`). Command: `node --test tests/p2-model-plan.test.ts tests/p2-model-switch.test.ts tests/p2-model-switch-loop.test.ts tests/p2-harness-loop.test.ts tests/p2-gate-streaming.test.ts` → 60 pass, 0 fail. An independent audit found the `details: {}` override and message precedence; both fixed and covered. Full `npm test` not run.

### 2026-12-24 (late night) — models on this computer, and compacting that fits them (Claude)
- Gate `local.ts`: LM Studio (new kind `lmstudio`) and Ollama. Finds or starts the app (`localProgram` in platform), lists a fixed set of recommended models with sizes read from Hugging Face on this day, looks up any other GGUF repo, downloads through the app itself with progress. Routes `/admin/local*`, passed on by the engine as `/v1/local*`.
- Room: Ollama gives 4k tokens on cards under 24 GB and takes no size on `/v1`, so the app makes a variant `infaix-room/...` with 32k (same file, hidden from the list). LM Studio models are loaded with 32k. A model the user loaded is used as it is and never unloaded.
- Compacting existed; new: it uses the real room of a local model, the request for a summary is cut to what the model can read, `compactAt` in the settings (50 to 90%), a meter in the chat that compacts when pressed, and a line in the chat when it happened.
- Haiku review, now changed with tests (no second review of the changes): models that run on Ollama's servers had counted as free and local; the variant was made again for every request and kept a deleted model's file; two versions of one model counted as one download; a stuck LM Studio download was watched for ever; loads and unloads could overlap.
- Tests: engine, gate and Node CLI 684 (three of them from another session working on broken-off replies), updater 13, Rust CLI 5, desktop 74.
- Checked against the real LM Studio on this computer: list, load, unload, error of an unknown model. Not tried for real: a chat model there, Ollama, any download, a Mac.

### 2026-12-24 — broken stream names and rests its model (review fix)
- Gate: a provider stream that drops, ends with no finish marker, or breaks off in a 200 body's read is a 502 with `why: down` and `answered: true` (`apps/gate/src/providers.ts` wraps `readCompletionStream` and `response.text()`; `apps/gate/src/stream.ts` for an incomplete stream). A stop by the user is rethrown unchanged.
- Runtime: `packages/runtime/src/gate-client.ts` marks a dropped or incomplete stream, and an unreadable or unfinished plain reply body, as `why: down`, so `packages/runtime/src/loop.ts` wraps it in `ModelError`: `agent.settled` carries `model` and `why`, the selector rests the model, and the desktop offers "Go on with".
- Tests: `tests/p2-model-switch.test.ts` now asserts `agent.settled` has `model` and `why: down` and the model is rested when part of a reply was shown; new cases: a stream that drops before any text, and a non-streamed body cut off midway, move on to the next model. `tests/p2-model-switch-loop.test.ts` covers a stream ending with no finish marker and a body that breaks while read. Command: `node --test tests/p2-model-switch.test.ts tests/p2-model-switch-loop.test.ts tests/p2-gate-streaming.test.ts` → 25 pass, 0 fail. Full `npm test` not run. Independent audit of the first pass found the non-streamed body gap; fixed and covered. Other uncommitted files in the tree (local models, `compactAt`) are from another session.

### 2026-12-24 (night) — going on with the next model (Claude)
- Design `docs/superpowers/specs/2026-12-24-model-switching-design.md`, approved by Cedric with OD-34. Plan beside it under `plans/`.
- Gate: a provider the user marks as covered (`plan.ts`: OpenCode Go and NVIDIA, exact address only) counts as $0. `failure.ts` sorts what providers say into reasons. NVIDIA is spread over 40 requests a minute, repeated attempts included.
- Engine: `selector.ts` holds who rests; the model name `auto` stands for the user's order. The loop goes on with the next model between two requests, never after text was shown and never past a spending cap. Who rests is kept in memory only, so a restarted engine asks everyone again. A message is stored only once a model can take it.
- Desktop: Automatic in the model dropdown, `order_view.rs` in Settings, Models (a model joins after it used a tool in a real test), the plan switch under API keys, "Go on with" and "Try again now". CLIs, ACP and browser UI show the change as one line.
- Haiku review: a plan had counted for the provider's whole host, where OpenCode also sells pay-per-use; repeated attempts skipped the NVIDIA count; an answer that broke off did not name its model. All three changed, with tests. A second look at those found one more, also changed with a test: a message sent at the same moment as a compaction could stay in the chat without an answer (that last change has no review). Known, left: the OpenCode key goes to any path on its own host, as before.
- Tests on this code: engine, gate and Node CLI 666, updater 13, Rust CLI 50 and 5, desktop 72. By hand with stand-in models on Windows: a change in the middle of a job, "Go on with", all models resting, reordering, the dropdown in light at 1040x640, both CLIs, "Try again now", the plan switch.
- Not tried: a real provider, the browser UI and an ACP editor by hand, a Mac. What OpenCode Go and NVIDIA send at a limit is unknown.

### 2026-12-24 (evening) — closing older security gaps (Claude)
- Desktop: text that goes back into the message box after a failed send, or that a button puts there, never counts as typed by hand (`agent_edits::harmless`, `put_in_box` only for words written in the app).
- Team: what a teammate learns is kept per project folder (`learned`). `memory` is now only what the user writes. Notes learned before this stay in `memory` until the user edits them.
- Editor: a hard link to a key or token file is refused. Engine token no longer accepted in an address; the browser UI follows events with a header, and links to it use `#token=`.
- An independent haiku review then found, now fixed: "Ask about this code" could attach the terminal, the map read hard links, a model address could redirect a message elsewhere, and the browser UI started from its oldest events.
- Hook timeout test: its cleanup now waits for the stopped process instead of failing now and then.
- Still known: scheduled flows open a new session per run and nothing deletes old ones; on Mac and Linux a hook that times out may leave its own child processes; an unchecked key replaces a good one.

### 2026-12-24 (later) — map of the code, model dropdown, app icon, more useful buttons (Claude)
- Engine: `GET /v1/code-map` (`codemap.ts`, `codemap-worker.ts`, `coderefs.ts`) reads import lines on a worker thread with a one minute limit. Desktop: Map tab (`map_view.rs`, layout in `graph.rs`), Obsidian's look only.
- Desktop: model dropdown over the message box, an agent goes on with its last model, app icon through `build.rs` and `infaix.rc`. New buttons on existing features: Insert, To terminal, Open file, Ask to fix it, Fix a problem, Run again, Run tests, Commit, Ask for a review, read the key file again, check the setup.
- Slow computers: the app, both CLIs and the engine wait 60 to 75 s instead of 15 to 20 s for a start, and stop waiting when the process has ended. A failed start always offers "Start the engine again".
- Gate, found by two haiku reviews: a provider entry put at another address before a key was saved got that key. Now `resolveRowKey` gives a key from the keys file or environment only to that kind's own address; any other entry needs the key it was added with. A key for "openai-compatible" needs its address. Ollama outside this computer and its network is no longer free and local. The key change was reviewed again; the Ollama change was not.
- After the commit review: "/" commands and "@" names now count only in messages typed by hand. An answer the agent offers, and program output put into the message box, are sent as plain words.
- Known, not changed: NVIDIA, OpenCode and openai-compatible keys cannot be checked, so a mistyped one replaces a good one.
- Tests: engine and gate 654, Rust CLI 5, desktop 69. Not tried by hand: typing in the dropdown, dragging dots, wheel zoom, sliders with a mouse, Mac, high DPI.

### 2026-12-24 — deleting chats, model picker, API keys, team room, title bar (Claude)
- Engine: `DELETE` and `PATCH /v1/sessions/:id`, `running` on session rows, `DELETE /v1/providers/:kind/key`, flow templates (`templates.ts`), copy a flow, delete a run, cost of a run, messages to one teammate. Deleting is refused while a run, goal loop, flow or agent copy uses the chat; spend records stay.
- Gate: a key the provider refuses is not saved and the old one stays (`keyState`). NVIDIA and OpenCode cannot be checked for free. `fromEnv` marks keys from environment variables.
- Desktop: `chats.rs`, `keys_view.rs`, `room_view.rs`, `title_bar.rs`; `models_view.rs` rewritten with favourites. Up to three models side by side. Transparent logo.
- Found by clicking through and fixed: API keys kept loading when opened before the engine was up; the app replayed up to 1,000 old events at every start (old "Finished" notices, chats wrongly shown as working). `GET /v1/events?since=now` skips the past.
- Tests: engine 648, Rust CLI 5, desktop 62. Run on a copy on C:, in parts. Clicked through on Windows with stand-in models, both themes, down to 1040 x 640. Not tried: real provider keys, paid models, Mac, high DPI, IME, dragging the window by the new bar.
- Two haiku security reviews: deletion, keys and flows, then the key check. The second found that a provider added at another web address got the key already saved for its kind. Fixed: keys of known providers only go to their own address or a program on this computer (DeepSeek: only DeepSeek), a new address needs its own key (`requireOwnKey`), and `keyRef` is no longer accepted from requests. These last fixes have tests but no review.
- Known, not changed: when a provider is offline or cannot be asked, a new key replaces the old one unchecked; the browser UI passes the engine token in the address of its event stream.

### 2026-12-23 — editor overhaul: menus, Git, extensions, suggestions, agents in copies (Claude)
- Desktop: the editor is the main window with Editor, Chat and Cowork on a side strip; menu bar (`menubar.rs`), panels that move and resize (`docks.rs`), Git, search, extensions, outline and problems (`panels.rs`), language servers (`lsp.rs`), 16 settings sections, multi-cursor, snippets, minimap, folding, split editors, light, dark and system theme in Settings.
- Agent changes are kept or undone one by one in the file, "@" context, agents in a worktree of their own (`agent_edits.rs`, `apps/engine/src/copies.ts`).
- Engine: `git.ts`, `search.ts` (search, replace, rename, file actions, all with undo), `extensions.ts`, `complete.ts` (suggestions, commit messages, rewrite), `own-tools.ts` (`ask_user`, `search_sessions`; ideas from Hermes and DeepSeek Harness), usage report. Gate: `/v1/completions` for fill in the middle, under the same caps as chat.
- The engine read about 450 built-in files one by one on the first request and answered nobody for 11 s on a slow disk. It now reads them in the background (`builtinsReady`).
- Security: haiku reviews of Git and files, gate and extensions, and of the fixes. Confirmed findings fixed with tests: key files in commit messages (also renamed ones), Git's folder under other Windows names, links, tasks in folders that are not trusted, passwords in remote addresses, slow patterns, half finished replaces, archive sizes, unreadable answers not counted as spend.
- Clicked through on Windows with a stand-in model: menus, `@`, agent edits, undo of one change, a copy brought in, staging, commit, history, search, live extension list, folding, resizing, moving a panel, light theme, Chat, Cowork. Not clicked: extension install, rename with a real language server, push to GitHub, high DPI, IME.
- **Slow drive:** the repo is on a USB stick that gets very slow under load. Full `npm test` there timed out; a copy on C: passes in about 80 s. Build with `CARGO_TARGET_DIR` on a fast drive.
- New open decisions: OD-32, OD-33.

### 2026-12-23 — review fixes for 2eb8be5 (Claude)
- Two haiku reviews plus the automatic one on `2eb8be5`; every finding was checked in the code first. A third reviewer checked the fixes and found four small gaps, fixed with tests; only those last four have had no review.
- Updater: journal and lock in `.git/infaix-update.json`, clean up of a cut-off update on the next check, old program stays in place while building, ignored files and renames count as clashes, backup with `VACUUM INTO`, `POST /v1/shutdown` answers 409 while an agent or check works. `infaix update --finish`.
- Flows: limits over all runs (3 per folder, 6 in total), Stop ends commands, random tag around results, memory only from the closing lines, entries with a wrong shape are set aside.
- Tool servers: a changed program asks again; approvals list every argument. Editor: `run/` and `secrets.json` are closed too. Terminal: control characters removed from a paste. Rust apps no longer look for the engine in the current folder.
- Known, not changed: teammate memory is shared across projects; scheduled flows open a new session per run and nothing deletes old ones; a restart sends unfinished agent steps again; hard links are not detected by the editor guard; on Mac and Linux a hook that times out may leave its own child processes running.
- `hf-07` "timeout recorded and fast" missed its 2 s limit when the whole suite ran on a busy computer (0.8 s alone, same with and without the new flush). The hook now sleeps 60 s and must be stopped within 15 s. The mission test in `p2-skills-missions` gave up after 3 s for the same reason; it now waits up to 20 s. "cancels the provider request" in `p2-harness-loop` stopped after a fixed 200 ms, sometimes before the gate had called the provider; it now stops once the provider has the request.

### 2026-12-23 — editor, team flows, tool servers, updater, CLI redesign, Activity (Claude)
- Desktop Dev tab: real editor (`buffer.rs`, `editor.rs`, `syntax.rs`, `workspace.rs`), agent bar with a tab per agent, terminal emulator (`term.rs`), Activity pane (`activity.rs`) with go back to a message. `PUT /v1/file` refuses with 409 when the file changed on disk.
- Cowork: team flows (`team.ts`, `flow_view.rs`) next to the goal loop. A command that was running when the engine stopped is not run again by itself.
- Tool servers: `mcp.ts`, Playwright preset pinned at 0.0.88. Approvals show every argument sent to a server.
- `GET /v1/sessions/:id/trace` (`trace.ts`) is derived from stored events; used by the desktop, `/trace` and `infaix trace`.
- Updater: `apps/updater`, button in the desktop app, `infaix update`. `POST /v1/shutdown`.
- CLI: start screen with the wordmark, side panel, command menu, 256 colour and NO_COLOR support, `infaix mcp|flows|trace|update`. Rust headless refuses every approval.
- Mac: `font-kit` and `runtime_shaders` turned on, Cmd shortcuts, system dictation instead of Windows speech, `.github/workflows/build.yml` (started by hand). **Never built or run on a Mac.**
- Two haiku reviews; confirmed findings fixed with tests (undo after a failed build, busy engine during a backup, reads inside the keys folder, hidden tool arguments, endless tool lists, damaged team files, interrupted commands, trace totals). Those fixes have had no second review. Not changed: `bypass` would skip the per-server question, but bypass is disabled (OD-21).
- New open decisions: OD-29, OD-30, OD-31.
- `tests/e2e-harness.test.ts` "stopping a run stops its subagent" timed out once while two builds ran beside it; it passed on its own three times.

### 2026-12-22 — free-model run and headless approval fix (Claude)
- First tool-using turn on a real model: openrouter nemotron-3.5-lightning:free, isolated home, $0 (read, edit, approved bash, answer).
- Fixed: Node headless left approvals unanswered under accept-edits/bypass (each waited 5 min). It now always denies. Test: `tests/p2-headless-approval.test.ts` (2 of 4 failed before).
- Fixed: Ctrl+C on Node headless left the run going. It now aborts the run and exits 130. Unit test in the same file; checked on an isolated engine by emitting SIGINT, not with a real keypress. A force kill still leaves the run.
- `npm test` full: 566/566.
- Seen, not fixed: force-killing the CLI leaves the run going; glm/gemma free routes returned 429; Lyria routes classed free (billing unchecked); headless json `turns` counts durable events.

### 2026-12-22 — approval prompts hardened (Claude)
- Requests carry only arguments the tool declares: `command`, `path`, `url`, `query`, and `change` for the file change and every other option (first 20000 characters, with a warning on top when cut). Hidden and direction characters are spelled out once, in `packages/runtime/src/approval-text.ts`.
- New worker line `approval.expired`. Requests expire after 5 minutes, when their run ends and at engine start. A second or late answer gets 409.
- Clients ignore a yes in the first 600 ms, and close only the request that was answered. The Rust TUI wants the whole request read first. ECC commands keep their `allowed-tools`.
- A subagent's requests are broadcast in the session that started it. The Rust TUI and the desktop queue several requests.
- Both headless CLIs refuse every request (Cedric's decision, 2026-12-22). Scripts that need the shell add `bash` to the allow list.

### 2026-12-22 — automatic model sync, ECC built in, UI round (Claude)
- Gate: `autosync.ts` refreshes model lists older than 6 h at start and every 30 min, with backoff. A DeepSeek key is only sent to DeepSeek for model lists too. `settleUnfinished` books crashed requests on today's date, leaves another live gate's requests alone (`reservations.pid`), and repeats every 30 min.
- Engine: ECC vendored as text at a fixed commit (`apps/engine/ecc`, `scripts/vendor-ecc.mjs`, `ecc.ts`), setting `ecc` (default on). `Idempotency-Key` on POST (`idempotency.ts`), used by the desktop app and the CLI for messages, commands and missions.
- Desktop: formatted replies, multi-line message box, Stop, model picker by provider, approvals with their command, command menu, optimistic send, cached data first, undo, sheets, back, pictures. The full list with reasons is in `DESIGN.md`.
- CLI: wrapped and formatted transcript, growing composer, approvals with detail, no blocking engine calls, `/ecc:` commands. Browser UI: brand palette and the matching behaviours.

### 2026-12-22 — subagent spend counts to the parent's session cap (Claude)

- On Cedric's call. `POST /admin/routes` takes `parentSessionId`; the gate keeps the link in `session_roots` and `checkBudget` sums a session with all its subagents, spent and pending, for `maxUsdPerSession`. The $0.50 slice per subagent and the daily cap still apply. Subagents run before this change are not linked.
- A haiku review of this and of the grant fix found two gaps, both fixed: the daily cap missed requests still running across midnight UTC, and a crashed gate's unfinished requests blocked spending for up to an hour. They are now booked at their estimate when the gate starts (`settleUnfinished`). These two fixes have tests but no separate review.
- Tests: `tests/gate-route-budget.test.ts`, and the task test in `tests/e2e-harness.test.ts`.

### 2026-12-22 — live replies and per-model context size (Claude)

- **Live replies**: the gate streams from the provider (`apps/gate/src/stream.ts`), forwards visible text at once, and sends tool calls, finish reason and cost at the end. It asks for `stream_options.include_usage` and drops that option if the provider refuses it. A reply that breaks off after it started is never retried and is counted at the reserved cost; the agent stores the shown part as `message.assistant.final` with `partial: true`.
- **Context size**: `models.context_tokens` (gate DB, added automatically) is filled at model sync from the provider's list. DeepSeek and OpenAI list no sizes, so theirs come from the synced OpenRouter list; DeepSeek falls back to 128k. `POST /admin/routes` returns `contextTokens`; the engine caps it at 200k (`MAX_CONTEXT_TOKENS` in server.ts) because every step resends the conversation. Unknown stays 32k. Existing model rows have no size until the next model sync. `/v1/models` shows `contextTokens`.
- Ollama stays at 32k: its list does not say what window the server really uses.
- Clients: the Rust CLI and desktop no longer let a second answer replace the first; ACP sends each answer once.
- Run totals now report `estimated` correctly (they always said true).
- A second haiku review covered this and the earlier unreviewed fixes. From it: running requests now count against their spend grant (`reservations.grant_id`), and cost estimates include the tool descriptions. That small fix itself has tests but no separate review.
- Left open: a stopped or broken-off reply is counted by the gate (and in the app's daily total), but not in the per-session or subagent cost the engine keeps.
- Tests: `tests/p2-gate-streaming.test.ts`, `tests/gate-route-budget.test.ts`. Not tried on a real provider.

### 2026-12-22 — agent harness review and refactor (Claude)

- Reviewed `packages/runtime`, worker, supervisor and the gate's chat path against DeepSeek Harness (MIT, read from GitHub; the local `deepseek-harness/` folder is empty) and Hermes (MIT, `hermes-agent/`). Patterns were reimplemented, no code copied.
- **Runtime split**: `loop.ts` (AgentRun), `gate-client.ts`, `tool-args.ts`, `guardrails.ts`, `output.ts`, `edit-text.ts`, `prompt.ts`.
- **Loop**: cut-off tool calls never run; cut-off answers continue (3 max, output limit 4k doubling to 16k); provider errors and double empty replies fail the run; unique call ids; repeated identical calls warned at 3 and refused after 5 (bash only warned); final answer at the step limit; old tool output pruned before a paid summary; one retry on context overflow; failed summary no longer ends the run; up to 3 neighbouring `task` calls in parallel.
- **Tools**: arguments checked against the schema before hooks and approval; glob confined to the workspace; CRLF-safe edits; read before overwrite, and refusal if the file changed since; bash keeps head and tail; read says how to continue; web_fetch size and time limits cover the body.
- **Security**: writes through broken links refused; edits under `.infaix/` and `.git/` always ask, also in accept-edits and with an allow list; subagents limited to the parent's tools.
- **Engine and gate**: stopping a run stops its subagents; a write to an ended worker no longer crashes the engine; the gate forwards `finish_reason`, cancels the provider request when the client leaves and counts the reserved cost; daily cap counts pending requests of all sessions; route tokens expire after 24 h.
- New events: `context.pruned`, `context.compact_failed`. Clients may ignore them.
- Tests: `tests/p2-harness-loop.test.ts`, plus cases in e2e-harness and gate-route-budget. One haiku security review ran; its findings are fixed except the design point below. The fixes made after it (paths.ts, policy.ts, ledger.ts, registry.ts, web.ts, harness.ts) still need a different-session review (AGENTS.md rule 7).
- Open: repo trust is by path, not by content; not tried on a real model.

### 2026-12-21 — mission loop, skills, voice, settings, brand redesign (Claude)

- **Cowork mission loop** (`apps/engine/src/missions.ts`, routes `/v1/missions`): a goal keeps running agent turns until a check command passes (trusted projects only, trimmed env), the agent ends its reply with `MISSION COMPLETE`, the same result repeats 3 rounds (stuck), or rounds run out (cap 50). Failed turns retry 3 times then pause; Stop aborts the running turn; a turn over 30 min pauses; missions persist in `missions.json` and resume on engine start. Patterns from MausBot (lease/retry), open-cowork (loop guard), DS-Bot (retry time on the record). Not the orchestrator state machine.
- **Skills**: Infaix/Skills (MIT) vendored at `apps/engine/skills` (SKILL.md, LICENSE, NOTICE only, 84 skills; scripts and quarantine left out). `/v1/skills`; a turn takes up to 4 pinned skill ids. User skills in `~/.infaix/skills`, project skills only when trusted, symlinks skipped.
- **Gate (DeepSeek, from DS-Bot)**: a DeepSeek key is only sent to `https://api.deepseek.com`; `reasoning_content` dropped from history; retry only 429 and pre-send network errors (5xx may already be billed); `cacheReadTokens` reported. Needs a different-session security review (AGENTS.md); one haiku review ran and its findings are fixed.
- **Desktop (GPUI)**: Infaix brand palette and fonts (Space Grotesk, Inter, OFL, bundled); accessible controls (AccessKit roles and names, Tab focus, Enter/Space click); voice input (Windows SAPI offline dictation, Ctrl+Space; Handy's transcribe-cpp is the upgrade, needs cmake + LLVM); skills sheet; Cowork loop panel; Dev with changes review diff, breadcrumb, folder navigation, Ctrl+P project search, open file sent as context; Profile and Settings page saved to `~/.infaix/desktop.json`.
- **CLI**: brand palette; `/skills`, `/skill`, `/loop`, `/missions`, `/stop`; a first prompt that is a slash command runs as one.
- Checks: `npm test` 511/511; desktop `cargo test` 14/14, CLI 11/11; both build with no warnings. Click-through done in the background on a separate test home (INFAIX_HOME, gate port 4419). Not checked: typing into fields from automation, high-DPI, IME.
- Open: OD-27 still undecided; the browser UI keeps Hermes; the original engine (pid 23424, started 4:14 PM) was not restarted, so it serves the old routes until restarted.

### 2026-12-21 — engine and gate hardening (Claude)
- Did: per-session start reservation (concurrent sends: one 202, one 409); route tokens revoked on every path where no run starts, turns and compaction (startWithRoute); new project and session roots must be real folders; gate validation moved to apps/gate/src/validate.ts (grants: routes, finite maxUsd, parseable expiry stored as ISO; provider kind regex on POST and PUT key; Object.hasOwn for base URLs; provider row inserted before its key is stored and removed if storing fails).
- Evidence: tests/p2-gate-validate.test.ts (3) and 3 new e2e-harness cases; npm test 503/503. Separate haiku security review: findings applied except the two below.
- Then, on Cedric's call: grants capped at 30 days and $50 (validate.ts MAX_GRANT_DAYS, MAX_GRANT_USD; past expiry refused). Deleting the last provider of a kind empties its keys-file lines (keysfile.ts clearProviderKeyInFile from registry.ts deleteProvider). Review follow-ups applied: providerEnvNames uses Object.hasOwn ("constructor" no longer resolves to Object), and kind names may not start, end, or double a dash, so INFAIX_<KIND>_KEY names never collide. npm test 504/504.
- Still open: env variables (e.g. NVIDIA_API_KEY) still resolve after a delete, by design; keys-file writes are an unlocked read-modify-write across processes (low risk).

### 2026-12-21 — review swarm, fixes, and native UI redesign (Claude)
- Did: three haiku reviewers (desktop-gpui, cli-rs, uncommitted engine/gate/store diff) plus a haiku re-review of the gate fix. Fixed: gate forwarded an unclamped max_tokens, NaN max_tokens skipped the budget check, max_completion_tokens and n still raised output (gate main.ts forwardBody); engine treated "false" as approval (now 400 unless boolean); providerId encoded on models/sync. CLI: multi-byte cursor panic, engine errors closed the TUI, Esc in the picker quit, Ctrl+C in the key prompt, ACP parse error killed the adapter, headless accept-edits never answered approvals, raw mode before the guard. Desktop: Windows file list (backslash), message lost on failed send, HTTP on the UI thread (new worker.rs), SSE blocked the UI 8 s, terminal UTF-8 split, ANSI, prompts without newline, approvals had no controls, constant redraw.
- Did: redesigned the GPUI app (theme.rs, motion.rs, worker.rs, main.rs) and the TUI draw on Hermes navy plus Sky, with the official Infaix logo (apps/desktop-gpui/assets/infaix-logo.png, from Infaix/infaix). Ten motions listed in DESIGN.md, Motion table; reduced motion via INFAIX_REDUCED_MOTION=1 or Ctrl+M.
- Evidence: cargo build --release clean (no warnings) for both; cargo test: cli-rs 11/11, desktop-gpui 9/9; npm test 493 pass + 4 Rust CLI tests cancelled by the 180 s cargo build timeout, rerun alone 4/4 pass. Desktop launched, engine ready, Chat tab and carousel checked by screenshot. TUI launched in a terminal tab.
- Not done: click-through of Dev, Cowork, drag, swipe, wipe in the desktop (GPUI exposes no accessibility, and the window was minimized mid-check). ACP still sends echo/echo (left: changing it risks paid calls in tests). OD-27 still undecided. Nothing committed.

### 2026-12-21 — Web IDE, token tracker, and theme skins (Grok)
- Did: added gate `GET /admin/usage/summary` and engine `GET /v1/usage/summary` with today, this week (Monday start), this month, and all-time tokens and cost from the usage table. Added `GET /v1/sessions/{id}/changes` from the first checkpoint snapshot against the file on disk. Rebuilt the web/Tauri workbench as an IDE: activity rail, files/sessions/changes/tools, editor, before/after, agent chat, token strip, sliding side panels, and themes Hermes, Studio, Ocean, Sky, Tree, City, Cyberpunk, Gaming. Hermes desktop `src` is still missing, so the navy tokens were reimplemented from DESIGN.md. DeepSeek harness checkout has notes, not a UI tree.
- Files: `apps/gate/src/{registry,main}.ts`, `apps/engine/src/{server,harness}.ts`, `packages/store/src/checkpoints.ts`, `apps/engine/public/{index.html,app.js,style.css}`, `tests/{p2-usage-summary,p2-session-changes,e2e-harness}.test.ts`, `DESIGN.md`, `README.md`, `docs/ai/{STATE,HANDOFF}.md`.
- Evidence: `npm test` → 497 pass, 0 fail. Isolated engine on port 45222: token strip showed 72 then 108 echo tokens at $0.0000. Changes showed `hello.txt` before `original line` and after `changed line`. Sky and Ocean themes applied. Hide side and Hide chat collapsed the panes. Send produced the echo reply. Isolated engine killed. Default `~/.infaix` `/health` stayed 200.
- Not done: this is not a full VS Code or Void clone. The editor is a read-only preview. GPUI and the TUI were not given the new themes. No commit.
- Next: Cedric opens the web app or Tauri shell and picks a theme. Then FU-01, or bind Ctrl+K.

### 2026-12-21 — Rust CLI and GPUI UI redesign (Grok)
- Did: restyled the Rust TUI and the GPUI desktop to the Hermes navy tokens in `DESIGN.md`. TUI: navy ground, transcript panel, message composer, labelled status line, empty-state copy. GPUI: Chat is sessions, conversation, and activity. Dev is files, code, agent, and a separate terminal. Cowork is the team list and the board. Commands opens a strip of real actions. Empty states are written for each pane. Composer placeholder is "Ask about this folder".
- Files: `apps/cli-rs/src/tui.rs`, `apps/cli-rs/README.md`, `apps/desktop-gpui/src/{main,input,term}.rs`, `apps/desktop-gpui/README.md`, `DESIGN.md`, `docs/ai/{STATE,TASKS,HANDOFF}.md`.
- Evidence: `cargo test --manifest-path apps/cli-rs/Cargo.toml --offline` → 11 pass. `cargo build --manifest-path apps/cli-rs/Cargo.toml --offline` wrote `infaix.exe`. GPUI `cargo build` wrote `infaix-desktop.exe` (cargo then hung after the link, same as the earlier Windows rebuild). Isolated GPUI on port 62353: Chat empty states, Commands strip, Dev files `hello.txt` opened, Send produced the echo reply, Cowork board empty state. Headless `infaix -p` echo turn succeeded. TUI launched in a console: header, transcript, composer, status line. `npm test` → 494 pass, 0 fail. Isolated engine killed. Default `~/.infaix` `/health` stayed 200.
- Not done: GPUI Dev terminal accepted a command and cleared the field, but no command output appeared after a `cmd.exe` 0xc0000142 dialog at launch. Classic console TUI does not show the navy RGB palette. Ctrl+K is still unbound. Tray, single-instance, hunk review, tree-sitter, alacritty grid, gix, LSP, real missions, boxes. Not committed.
- Next: Cedric opens `infaix` in Windows Terminal and `infaix-desktop.exe` against an isolated home if he wants to look at the navy TUI colours. Then FU-01, or bind Ctrl+K.

### 2026-12-21 — OpenCode Go keys and Hermes navy UI (Grok)
- Did: added OpenCode Go as a featured gate provider. Key name `OPENCODE_API_KEY`. Models from `https://opencode.ai/inference/go/v1/models`. Chat at `https://opencode.ai/inference/go/openai/v1/chat/completions` with `User-Agent: InfaixCode/0.1` and `x-opencode-session`. Prices converted from USD per 1M tokens to USD per token. Chat models only. Existing keys files gain a blank `OPENCODE_API_KEY=` line and keep current values. Restyled the web app and GPUI chrome to the Hermes desktop portal navy (`#07071a`) and brand blue (`#0000f2`), reimplemented from the published Hermes tokens, not copied as their stylesheet.
- Evidence: `npm test` → 494 pass, 0 fail, including `tests/p2-opencode-go.test.ts`. Isolated browser on port 51000: Connect, Providers shows the OpenCode Go paste card, Send is brand blue. Isolated engine killed. Default `~/.infaix` `/health` stayed 200.
- Not done: no real OpenCode Go key was used, so no live model list. Paid Go models stay `unclassified` like other paid routes, so chat stays spend-denied until a grant path classifies them. Free 0/0 Go models can pass as `verified_free`. GPUI binary was not rebuilt. Full-repo graphify was not run. Credentials still need a fresh-session security review.
- Next: Cedric pastes an OpenCode Go key in Providers or in `api-keys.env`, clicks Reload keys, then picks a free Go route. Paid routes need the existing spend-grant path.

### 2026-12-21 — GPUI desktop, ACP, native architecture (Grok)
- Did: adopted OD-26 and recorded OD-28. The desktop app is Rust GPUI. The terminal client stays `apps/cli-rs`. The Node engine, gate, and worker stay. Expanded `docs/NATIVE_APP_SPEC.md` §12 with Cedric's reference repos. Finished NA-01 (`docs/spikes/NA-01.md`): GPUI 0.3.0 window, 10,000-line scroll at 165 fps, p99 8.61 ms, 0 frames over 16.7 ms, scale 1.0. IME is wired and was not typed. Built `apps/desktop-gpui` (Chat, Dev with ropey and a separate ConPTY terminal, Cowork team list). Added `infaix acp` (newline JSON-RPC, echo turns, approvals forwarded). Pins D-31…D-34.
- Evidence: `spikes\NA-01-gpui\target\release\na01-gpui-spike.exe --bench` → avg 165.0 fps. Isolated GPUI launch: `/health` 200, engine still up after the window closed, then that engine was killed. `npm test` → 489 pass, 0 fail, including the ACP echo turn. `cargo test --manifest-path apps/cli-rs/Cargo.toml` → 11 pass.
- Incident: a smoke script assigned `$home` in PowerShell, which is the user profile, and its cleanup line ran `Remove-Item` on `C:\Users\Cewet`. `C:\Users\Cewet\.cargo` was deleted. Desktop, Documents, AppData, `.gitconfig`, `.infaix`, and `InfaixCode` were still there afterwards. `.ssh` is absent; this session does not know if it existed before. Cargo and rustc were put back as proxies to the existing toolchain at `.rustup\toolchains\stable-x86_64-pc-windows-msvc\bin`. `rustup.exe` itself is not restored. The mistaken engine files under the profile (`run`, `logs`, `keys`, `infaix.db`, `gate.db`) were removed. The real `~/.infaix` engine was left running (`/health` 200).
- Not done: GPUI tray, single-instance, bound command palette, compare mode, hunk review, tree-sitter, alacritty grid, gix, LSP, real mission tables, boxes. ACP still needs a fresh-session security review. Not committed.
- Next: Cedric checks the profile (especially `.ssh` and whether `rustup` should be reinstalled). Then NA-05 hunk review, or FU-01.



### 2026-12-21 — NA-01 GPUI spike (Claude)
- Did: built `spikes/NA-01-gpui` (gpui 0.3.0 + gpui_platform 0.3.0; text input copied from gpui's Apache-2.0 `input` example; 10k-line `uniform_list`; `--bench` auto-scroll with frame timing). Grok ran the same spike in parallel and wrote `docs/spikes/NA-01.md`; Claude appended a second run, idle cost, and the accessibility gap there. NA-01 → review.
- Evidence: `cargo build --release` exit 0, no warnings, exe 13.1 MB. `--bench` → 3266 frames, 165 fps avg (165 Hz display), p99 9.08 ms, 0 frames > 16.7 ms. Idle 49 MB private, ~3.6 % of one core. UIA sees no app content. `npm test` → see below.
- Not done: IME composition (no IME installed), high-DPI (only scale 1.0 here). Cedric then approved OD-26 (2026-12-21); NA-02 is unblocked.
- Note: Grok is working in this checkout at the same time (`apps/desktop-gpui/`, `apps/cli-rs/src/acp.rs`, OD-28). Coordinate before editing those.

### 2026-12-21 — native app spec: Chat · Dev · Cowork (Claude)
- Did: wrote `docs/NATIVE_APP_SPEC.md` (proposal): GPUI desktop client with Chat, Dev (Cursor-style, shows every read/edit/command, per-hunk review) and Cowork (persistent Dot swarms with a done-check, stop rules, one microVM box per Dot) tabs, built on the Node engine and Phase 4 orchestration. Proposed tickets NA-01…NA-10 and decisions OD-26 (GPUI client) / OD-27 (box backend). Reference repos verified on GitHub (stars, licence, activity).
- Then, at Cedric's request: recorded OD-26 (GPUI client) and OD-27 (box backend) in `OPEN_DECISIONS.md` as **recommended**; added NA-01…NA-10 to `TASKS.md` and a "Native app track" section of cards to `PHASES.md`. No code.
- Evidence: `npm test` → 488 pass, 0 fail.
- Next: Cedric decides OD-26/OD-27. Ready now without a decision: NA-01 GPUI Windows spike, NA-04 ACP adapter.

### 2026-12-21 — keys folder default-home fix (Grok)
- Did: the engine always passes `INFAIX_HOME` to the gate, so the gate was reading `~/.infaix/keys/api-keys.env` instead of `%USERPROFILE%\InfaixCode\api-keys.env`. `keysFolder()` now keeps the visible folder for the default data home.
- Files: `packages/platform/src/keysfile.ts`, `tests/p2-keys-default-home.test.ts`, `docs/ai/STATE.md`.
- Evidence: NVIDIA key in the visible file authenticated and listed 33 models. OpenRouter env key listed 451. Experiential env key listed 331. `npm test` → 488 pass, 0 fail. Default engine left running.
- Next: pick a listed NVIDIA/OpenRouter/Experiential route in the app. NVIDIA chat may still be spend-denied while prices are unclassified.

### 2026-12-21 — folder workspace, keys file, UI revamp (Grok)
- Did: added a visible Notepad keys folder at `%USERPROFILE%\InfaixCode\api-keys.env` (isolated runs use `$INFAIX_HOME/keys`). Gate reads that file; paste-in-app writes it; UI shows the path, Open folder, Reload keys. App can Open/Browse a local folder, list/preview files, `@` mention files, and start the session on that root. Web UI restyled toward Hermes-quiet / DeepSeek three-column with a deep-sea palette. Recorded OD-25.
- Files: `packages/platform/src/{keysfile,desktop,index}.ts`, `apps/gate/src/{credentials,accounts,main}.ts`, `apps/engine/src/{files,server,main}.ts`, `apps/engine/public/{index.html,app.js,style.css}`, `apps/cli/src/main.ts`, `apps/cli-rs/src/{args,commands}.rs`, `tests/p2-keys-files.test.ts`, `DESIGN.md`, `README.md`, `apps/desktop/README.md`, `docs/OPEN_DECISIONS.md`, `docs/ai/{STATE,TASKS,HANDOFF,CONVENTIONS}.md`.
- Evidence: `npm test` → 487 pass, 0 fail. Isolated browser: Open folder listed `hello.txt`/`src`, previewed `hello.txt`, `@hello` inserted the mention, echo turn replied, Reload keys reported an empty file, Providers showed the keys path and paste fields. Default keys folder created at `C:\Users\Cewet\InfaixCode\api-keys.env` with empty values. Isolated engine killed. Default `~/.infaix` was not touched.
- Not done: NVIDIA paste (Cedric), FU-01 credentials review covering OD-25, updater, bundled Node, P2-04 native views, P2-05 terminal. Not committed.
- Next: Cedric pastes NVIDIA in Providers or in `C:\Users\Cewet\InfaixCode\api-keys.env`, clicks Reload keys, reviews OD-25 and the uncommitted tree, then FU-01.

### 2026-12-20 — Rust CLI/TUI and desktop tray (Grok)
- Did: kept the Node engine/gate/worker. Added `apps/cli-rs` (ratatui TUI, headless `-p`, `-c`/`-r`/`attach`, management commands, hidden `providers set-key`). Desktop gained tray, single-instance, hide-on-close. Recorded OD-24. Fixed Windows TUI key-release doubling.
- Files: `apps/cli-rs/**`, `tests/p2-rust-cli.test.ts`, `apps/desktop/**`, `docs/OPEN_DECISIONS.md`, `docs/DEPENDENCY_REGISTER.md`, `docs/ai/{STATE,TASKS,HANDOFF,CONVENTIONS}.md`, `README.md`.
- Evidence: `cargo test --manifest-path apps/cli-rs/Cargo.toml` → 9 pass. Isolated Rust CLI `-p` json echo exit 0; TUI typed `hello from tui` once (no doubled keys), echo reply, `/help`, `/quit`; engine stayed up; `-c` continued the same session. Desktop showed that session; hide-on-close left process + `/health` 200; second launch stayed one instance. Browser on the isolated engine continued the TUI session and showed Providers paste cards. `npm test` → 482 pass, 0 fail.
- Not done: updater, bundled Node, P2-04 native views, P2-05 terminal, NVIDIA paste (Cedric), FU-01 credentials review. Tray icon click was not visually confirmed. Not committed.
- Next: Cedric pastes NVIDIA, reviews OD-24 and the uncommitted tree, then FU-01.

### 2026-12-19 — desktop UI, CLI, provider sync (Grok)
- Did: redesigned the engine web UI into a Claude Code layout (sessions | conversation | code pane + Approvals/Models/Providers/Usage/Doctor) using `DESIGN.md` copper-on-graphite. Session heading now follows the live title after the first turn. Mobile stack keeps Send on the first screen. CLI REPL uses an InfaixCode banner, compact tool lines, and a model · mode · ctx status line. Isolated engines synced OpenRouter (450) and Experiential Labs (330) from env keys; NVIDIA stayed Not configured (Cedric pastes that key). Tauri window loaded the redesigned UI and left the engine running after close.
- Files: `DESIGN.md`, `apps/engine/public/{index.html,style.css,app.js}`, `apps/cli/src/{ui.ts,main.ts}`, `tests/p2-cli-ui.test.ts`, `apps/desktop/**`, plus prior uncommitted P2-07 paste-key files.
- Evidence: isolated browser at `http://127.0.0.1:49804/app`: OpenRouter Check models → 450, Experiential Check models → 330, picker 781 routes; echo `tool ls` filled the Code pane; Doctor ran; Usage showed echo $0. Isolated Tauri home: window title InfaixCode, OpenRouter 450 + Experiential 330, close left `/health` 200. CLI `-p` echo json exit 0. `npm test` → 479 pass, 0 fail. Isolated engines killed and temp homes deleted. Default `~/.infaix` engine was not touched.
- Not done: NVIDIA listing until Cedric pastes the key; tray/single-instance/updater/bundled Node; full pi-tui (P2-01); P2-04 native views. Not committed. Credentials still need FU-01 review.
- Next: Cedric pastes NVIDIA in Providers, reviews the uncommitted tree, then FU-01.

### 2026-12-19 — P2-03 Tauri desktop shell (Grok)
- Did: added a reduced P2-03 Tauri 2 shell in `apps/desktop`. Native window titled InfaixCode starts or attaches to the local engine, reads `INFAIX_HOME`/`~/.infaix/run/engine.json`, opens `http://127.0.0.1:{port}/app?token=…`, and leaves the engine running on close. No React/npm frontend; placeholder then webview navigate. Root `package.json` unchanged.
- Files: `apps/desktop/README.md`, `apps/desktop/src-tauri/{Cargo.toml,Cargo.lock,build.rs,tauri.conf.json,src/main.rs,capabilities/default.json,placeholder/index.html,icons/*,.gitignore}`.
- Evidence: `cargo build --manifest-path apps/desktop/src-tauri/Cargo.toml` → Finished `dev` (exit 0). Isolated `INFAIX_HOME` + unused `INFAIX_GATE_PORT`: window title InfaixCode, engine `/health` 200, web UI loaded (sessions/composer visible), close left engine running, second launch attached to the same pid. Isolated engine killed; temp home deleted. `npm test` → 479 pass, 0 fail.
- Not done: tray, single-instance, updater, bundled Node (P0-04/ADR-010), P2-04 native views. Not committed.
- Next: Cedric launches with `cargo run --manifest-path apps/desktop/src-tauri/Cargo.toml`; then P2-04 desktop views or P2-03 tray/single-instance.

### 2026-12-19 — P2-07 paste-key providers (Grok)
- Did: Grok Build-style API key cards in the web Providers tab. Native OpenRouter, NVIDIA NIM, and Experiential Labs adapters (`listModels` + `testAccount` + chat). Gate upsert-by-kind `PUT /admin/providers/:kind/key` (secrets never returned); engine `GET /v1/providers/catalog` + `PUT /v1/providers/:kind/key`; CLI `infaix providers set-key <kind>`. Env keys (`OPENROUTER_API_KEY`, `EXPLABS_API_KEY`, `NVIDIA_API_KEY`) are detected without pasting. Recorded OD-23 (ADR-018 stale).
- Evidence: `npm test` → 469 pass, 0 fail. Isolated engine + browser: Providers tab shows paste cards; OpenRouter **Check models** listed 450 routes into the model picker. No keys in responses/toasts. Isolated home deleted.
- Not committed. Security review still required (credentials). NVIDIA models stay unclassified without prices (ADR-019) so chat is spend-denied until a grant / user-confirmed free.
- Next: paste NVIDIA (and Experiential if you want those routes) in the Providers tab, or FU-01 security review of P2-07.

### 2026-12-17 — handoff for the next agent (Claude)
- Did: wrote `docs/ai/HANDOFF.md` (start-here: first 10 minutes, plan-vs-reality, traps, definition of done, next work per phase); recorded plan deviations OD-17…OD-22 in `docs/OPEN_DECISIONS.md`; added follow-up tickets FU-01…FU-06 to TASKS; made P1-01…P1-10 status honest ("built in reduced form"); fixed stale statements in AGENTS.md ("no code"), README.md, CONVENTIONS.md (Zod, type stripping, next OD), AGENT_PROMPTS.md (prompt B no longer asks for build/lint/depcruise; new starter prompt E), docs/README.md, PHASES.md (pointer to HANDOFF).
- Evidence: every file path cited in the edited docs exists; HANDOFF §4.3 isolated-engine recipe run as written (exit 0, engine killed); `npm test` → 457 pass, 0 fail (12 s).
- Not committed (no request this time). Next: Cedric reviews, commits, merges; then HANDOFF §6.

### 2026-12-17 — wave 2: P2-08…P2-11, gap closure (Claude Opus + Haiku workers)
- Built: custom commands + `/init` (`apps/engine/src/commands.ts`, `init.ts`); modes + `exit_plan` + bypass guarded (`harness.ts` assertModeAllowed, `tools.ts`); CLI input UX (`apps/cli/src/input.ts`, `ui.ts`); headless (`apps/cli/src/headless.ts`, `args.ts`); web app: fork/compact/rewind panel, todos, ctx meter, trust toggle, slash palette (`apps/engine/public/*`); routes in `harness.ts`: /v1/commands, /v1/sessions/{id}/command|mode|memory, /v1/init, /v1/hooks, /v1/agents.
- Gaps closed: Notification hook (approval requests); gate per-route USD cap `route_tokens.budget_usd` (forward-only ALTER) used for subagents; subagent edits recorded under the parent turn's checkpoint; web_fetch connects through a pinned, re-validated DNS lookup (`pinnedFetch`, DNS rebinding); compaction replay keeps the verbatim tail (`context.compacted.kept`).
- Bugs found and fixed while verifying: `infaix` ignored exit codes (always 0); headless never exited (30-min timer held the loop) and its stream-json input loop was broken; piped stdin prompt never read; web app never set projectRoot (palette, /init, trust dead) and sent the project path as the trust id; todo status mismatch; /init used raw script bodies and listed node_modules.
- Evidence: `npm test` → 456 pass, 0 fail (Windows 11, Node 24.19.0), incl. 14 real-process e2e cases (commands, untrusted-repo commands, init/memory/hooks/agents, mode persistence + bypass refusal, exit_plan approval, headless -p stream-json/json/stream-json input/exit code 2). Web app checked in a real browser with playwright-cli on an isolated engine: session open, todos, trust toggle, rewind panel (file restored), slash palette.
- Note: one stray empty "New session" was created in Cedric's real engine DB while import-checking `apps/cli/src/main.ts` (it runs the CLI on import). Harmless; delete it in the app if wanted.
- Next: Cedric reviews and commits; fresh-session security review of P2-09/P3-09/P3-10; everything else in TASKS "Blocked on Cedric".

### 2026-12-16 — P1-11…P1-15, P3-09, P3-10 (Claude Opus orchestrating Haiku workers)
- Model note: env `ANTHROPIC_DEFAULT_SONNET_MODEL`/`ANTHROPIC_DEFAULT_OPUS_MODEL`/`CLAUDE_CODE_SUBAGENT_MODEL` point at non-existent free models, so `sonnet`/`opus`/`fable` subagents 404. Only `haiku` works; Opus orchestrated and integrated directly.
- References: DeepSeek Harness read via `git -C deepseek-harness show HEAD:<path>` (checkout incomplete); Hermes Agent cloned to `hermes-agent/` (both git-excluded locally via .git/info/exclude, not .gitignore).
- Built: settings hierarchy + untrusted-repo sanitising (`apps/engine/src/settings.ts`); INFAIX.md/AGENTS.md/CLAUDE.md loader with realpath-contained @imports (`instructions.ts`); tools ls/multi_edit/notebook_edit/todo_write/web_fetch (`packages/runtime/src/tools/*`, SSRF-hardened); compaction + live `context.usage` + metered summary through the gate (`compaction.ts`, `loop.ts`); checkpoints/rewind (migration 0002, `packages/store/src/checkpoints.ts`, worker blob snapshots, engine rows); fork/continue (`packages/store/src/fork.ts`); hook waterfall runner (`packages/runtime/src/hooks.ts`); subagents + task tool (`apps/engine/src/subagents.ts`); engine routes in `apps/engine/src/harness.ts` (fork, checkpoints, rewind, compact, todos, project sessions, trust); CLI `-c`, `-r`, `/compact /rewind /fork /resume /todos /trust`.
- Fixed pre-existing bugs: gate did not load (`await import` in sync `deleteProvider`); `npm test` script did not find tests; Windows `shellCommand` mangled quoted commands (bash tool + hooks) — now `windowsVerbatimArguments`.
- Security fixes after automated + independent review: web_fetch mandatory DNS check, IPv6 mapped/NAT64/hex forms, *.localhost, redirect re-validation; repo settings can't add hooks/env/allow or loosen mode until `/trust`; dangerous env names dropped; rewind restores only inside project root and only rows from the run's own checkpoint; hooks get an allowlisted env (e2e-verified) and can never grant permission.
- Echo provider gained a test script `tool <name> <json>` so e2e tests drive any tool without a paid model.
- Evidence: `npm test` → 318 pass, 0 fail (Windows 11, Node 24.19.0), incl. `tests/e2e-harness.test.ts` (real engine+gate+worker on isolated INFAIX_HOME: write→checkpoint→rewind byte-exact, multi_edit, todos, fork, last-session, manual compact, trusted PreToolUse block, subagent task, plan-mode denial).
- Not done / known gaps: desktop/web UI for rewind/fork/todos; Notification hook; `/hooks`, `/agents` commands; per-subagent USD cap in the gate (child session cap applies instead); DNS-rebinding pinning in web_fetch; subagent runs with write tools are not checkpointed; compaction replay keeps only the summary (not the verbatim tail).
- Not committed (AGENTS.md rule 9). Next: Cedric reviews + commits; fresh-session security review of P3-09/P3-10 (prompt C); then Phase 2 (P2-08 command registry, P2-09 modes).

### 2026-12-16 — core implementation pass (InfaixCode agent)
- Built complete vertical slice: `packages/contracts`, `platform`, `security`, `store`, `runtime`; `apps/gate`, `engine`, `worker`, `cli`, `engine/public` (web app).
- Key fixes from review: CLI entry point (`apps/cli/src/main.ts`); gate provider sync route reachable; edit tool `$` corruption fixed (split/join); read size cap + grep file handling; event payload redaction in engine broadcast.
- Spend control hardened: budget now includes reservations; grant `used_usd` increments on paid requests; deleteProvider cleans secrets store; abort listener leak fixed.
- CLI exit codes: `runHeadless` returns 1 on agent error, 0 on success.
- Test suite created: 21 tests covering contracts, security, store, eligibility — all pass.
- Verified end-to-end: `infaix doctor` passes; `infaix run "test" --mode plan --json` returns valid event stream.
- Next: git commit, DeepSeek Harness/Hermes reverse engineering, STATE.md/TASKS.md updates, Phase 1 tickets.

### 2026-12-16 — handoff commit (Claude)
- Did: refreshed Snapshot/Awaiting/Next steps; committed all docs, specs and Wave A spikes at Cedric's request (`spikes/**/node_modules` ignored).
- Next: §Recommended next steps.

### 2026-12-16 — clients spec (Claude)
- Did: `docs/CLIENTS_SPEC.md` (desktop layout + 15 views, CLI modes + TUI layout + keys, parity matrix); OD-16 decided; tickets P2-12 parity suite, P2-13 design system added to PHASES/TASKS.

### 2026-12-16 — harness feature gap fixed (Claude)
- Cedric asked that InfaixCode be his own Claude Code–style harness built from DeepSeek Harness, Hermes and Qwen Code. Gap found: Docs 01–07 lacked the daily-driver features.
- Did: wrote `docs/HARNESS_FEATURES.md` (HF-01…HF-16, lineage, interfaces, security rules, acceptance); OD-15 decided; added tickets P1-11…15, P2-08…11, P3-09, P3-10, P7-08, P7-09 (optional own loop) to PHASES.md and TASKS.md; updated README, docs/README, AGENTS.md.
- Next: M0-06 folds HF §4 into Doc 03 and tickets into Doc 06.

### 2026-12-16 — full phase plan (Claude)
- Did: wrote `docs/ai/PHASES.md` (harness-ready definition, phase map, Phase 0 remaining steps, Wave A findings F-1…F-6, step tables for Phases 1–2, task cards for every ticket P3-01…P7-07); linked it from TASKS.md, docs/README.md, AGENTS.md.
- Did not: edit architecture docs (F-1…F-6 wait for M0-06), commit.
- Next: Cedric decisions in "Awaiting approval"; then Phase 0 steps 0.1–0.8 in PHASES.md.

### 2026-12-16 — P0-08 TUI spike, pi-tui vs Ink 8 (Claude)
- Did: built `spikes/P0-08-tui/` (same chat log + status + input in both, fake 50 ev/s source, fake terminal/xterm-headless sink); wrote `docs/spikes/P0-08.md`; set P0-08 partial in TASKS.
- Evidence (Windows 11, Node 24.19.0; pi-tui 1.10.0, ink 8.0.0, react 19.3.0): 30 s CPU pi-tui 2.2-2.8%, Ink 15-18% (41% with uncapped log); pi-tui 1 full redraw, differential; CJK width correct in both, 0 overwidth rows; Enter/typed CJK input works in both.
- Verdict: partial. Not verified: flicker, Windows Terminal/macOS/Linux, emoji width (emulator limitation). Recommend keeping pi-tui for ADR-011, not marking Accepted until a manual real-terminal check.
- Note: DEPENDENCY_REGISTER D-04 says pi-tui 1.8.0, npm current is 1.10.0. `npm install` here is very slow (Ink's es-toolkit); do not run overlapping installs in the spike folder.
- Did not: touch apps/, packages/, architecture docs, Doc 07; commit; global installs.
- Next: Cedric/agent does 2-min manual run in real terminals (doc §Open questions 1).

### 2026-12-16 — P0-14 worktrees/integrator spike, Windows (Claude)
- Did: `spikes/P0-14-worktrees/run.mjs` on temp repo `C:\ix\p14` (deleted after): 4 worktrees, sequential merge queue (clean, clean, conflict detected+aborted, validation fail aborted), `core.longpaths`, 4-process SQLite lock contention, junction/copy/hardlink dependency strategies. Note: `docs/spikes/P0-14.md`; TASKS P0-14 set done.
- Evidence: `node run.mjs` (git 2.54.0.windows.1, Node 24.19.0) -> all pass criteria met; junction 1.5 ms vs copy 3.4 s for 31 MB; deep paths fail commit/worktree-add without longpaths. `results.json` alongside.
- Findings for the doc pass: junction (Windows) with copy fallback; set `core.longpaths=true` per command; unlink junction before `worktree remove` (dir otherwise left behind); shared deps need `deps:<project>` lock for install tasks.
- Not done: macOS/Linux, real-size deps, rebase integration, pnpm reinstall timing. No commits, no global config, no installs.

### 2026-12-16 — P0-06 SQLite spike, Windows part (Claude)
- Did: `spikes/P0-06-sqlite/` (own package.json; deps `@napi-rs/keyring@2.1.2`, `better-sqlite3@13.2.0` local only) and `docs/spikes/P0-06.md`. TASKS row P0-06 -> review.
- Evidence: `node run.mjs` x3 on Node 24.19.0 / SQLite 3.53.3: 3 writer processes, 0 busy errors at busy_timeout=5000, 4500/4500 rows and FTS hits; control with busy_timeout=0 gave ~400 lock errors. `node probe.mjs`: keyring roundtrip true; better-sqlite3 installs from prebuilds, FTS5 ok.
- Not run: macOS, Linux, headless-Linux keyring fallback. Verdict Windows pass, overall partial.
- Next: run the two scripts on macOS/Linux; then settle ADR-007 at M0-06 (single writer). Store code must use `BEGIN IMMEDIATE` for writes.

### 2026-12-16 — documentation and handoff pass (Claude)
- Did: read all Phase 0 audit docs; created `AGENTS.md`, `CLAUDE.md`, root `README.md`, `.gitignore`, `.gitattributes`, `docs/README.md`, `docs/spikes/TEMPLATE.md`, and `docs/ai/{STATE,TASKS,WORKING_DECISIONS,CONVENTIONS,AGENT_PROMPTS}.md`.
- Did not: edit architecture docs, run spikes, install software, commit, change git config.
- Evidence: files exist on disk; no tests apply (docs only).
- Next: see "Recommended next steps".

### 2026-12-16 — P0-16 Brain retrieval smoke (Claude, spike agent)
- Did: built `spikes/P0-16-retrieval/` (50 synthetic notes in Doc 5 §3 format, node:sqlite FTS5 indexer, Doc 5 §4.4 re-rank, 15 queries). Result note: `docs/spikes/P0-16.md`. Set P0-16 done in TASKS.md.
- Evidence (Windows 11, Node 24.19.0, SQLite 3.53.3): `node --no-warnings run.mjs` -> recall@5 = 14/15 = 0.933; B-01 delete-db-and-rebuild gives identical results (sha256 match); cross-project and non-active filters OK. One miss (q11, line-endings vs CRLF/LF vocabulary mismatch). Extra zero-overlap probe (exploratory, 6 queries): 3/6.
- Verdict: partial pass. ADR-017 holds as early signal only; query set mostly shares vocabulary with notes, so real gate is the Doc 5 §7.2 eval set. Suggested follow-up (for Doc owner, not edited): note-writer should add user-phrasing keywords/tags; query expansion before embeddings.
- Did not: touch apps/, packages/, architecture docs; commit; install anything.
- Next: rerun on a real vault once it exists; fold into M0-06.
