# P2-07 independent security review

- **Ticket:** P2-07, Models & Providers UI and credentials (reduced web form; paste-key cards, visible keys folder under OD-25, file-backed secrets under OD-22, catalog, Check models, `infaix keys`).
- **Review:** FU-01, prompt C, fresh session. The reviewer did not write this code.
- **Date:** 2026-12-24.
- **Commit reviewed:** `main` at `107efa2`, current working tree. Uncommitted changes in the tree are outside P2-07 code except `apps/engine/public/app.js` (review fix 5: session check for chat lines and early event subscribe); the paste-key code in `app.js` was not changed by them.
- **Verdict:** **PASS WITH FINDINGS** (1 Medium, 3 Low, 1 Info). Keep P2-07 in `review` until F1 is fixed. F2 to F5 are small follow-ups.

## Scope

Code read: `packages/platform/src/secrets.ts`, `keysfile.ts`, `paths.ts`, `atomic.ts`; `packages/security/src/redact.ts`; `apps/gate/src/main.ts`, `providers.ts`, `accounts.ts`, `credentials.ts`, `validate.ts`, `catalog.ts`, `plan.ts`, `registry.ts`, `autosync.ts`; `apps/engine/src/main.ts`, `server.ts` (auth, keys and providers routes, file routes), `files.ts`, `supervisor.ts` (`cleanEnv`), `idempotency.ts`; `apps/engine/public/app.js` (Providers tab, paste, Reload keys, token handling); `apps/cli/src/main.ts`, `apps/cli-rs/src/commands.rs` (keys, providers set-key); `apps/updater/src/update.ts` (`answers`, for comparison); tests `p2-07-accounts`, `p2-07-providers`, `p2-keys-files`, `p2-keys-default-home`, `p2-opencode-go`.

## What holds (checked, with evidence)

| Control | Where | Evidence |
|---|---|---|
| Engine API needs the bearer token and loopback Host/Origin | `apps/engine/src/server.ts:181`, `:570`, `:583` | Ran: `GET /v1/providers/catalog` without token → 401; with `Origin: http://evil.example` → 403. Code read: `checkHostAndOrigin` rejects any `Host` other than `127.0.0.1:<port>`, `localhost:<port>`, `[::1]:<port>` (not run separately). |
| Gate admin routes need the gate-admin token, separate from the engine token | `apps/gate/src/main.ts:100-101`, `:583` | Ran: `GET /admin/keys` on the gate with no token → 401, with the engine token → 401, with the admin token → 200; the response holds paths and booleans only. |
| Admin token does not come back through API responses, logs or DB | `apps/gate/src/main.ts:53-58` (env deleted at gate start), `gate-admin.token` mode 0600 | Grep of the whole isolated home after a run: admin token only in `run/gate-admin.token`. |
| Keys never come back from the API | `providerView`, `listCatalog`, `/v1/keys` (`apps/gate/src/main.ts:107-116`, `:144-153`; `accounts.ts:82-99`, `:118-138`) | Ran: `PUT /v1/providers/openai/key` and `PUT /v1/providers/openai-compatible/key` → 200, key absent from the response; `GET /v1/providers`, `/v1/providers/catalog`, `/v1/keys` → 200, neither key in the body. Same via focused tests. |
| Key at rest only in the documented files | `secrets.ts`, `keysfile.ts`, OD-22, OD-25 | Grep of the isolated home after the run: key 1 (loopback `openai` row) only in `secrets.json`; key 2 (`openai-compatible` row) in `secrets.json` and `keys/api-keys.env`; nothing in `gate.db`, `infaix.db`, `logs/gate.log`, `logs/worker.log`, `run/*.json`. |
| Worker env scrubbed; no provider keys, engine token or admin token in workers | `apps/engine/src/supervisor.ts:49-70`, `:99` | Code read: `cleanEnv()` keeps only PATH, SystemRoot, TEMP/TMP, HOME, USERPROFILE, APPDATA, LOCALAPPDATA, ComSpec, SHELL, LANG, TERM. |
| A known provider's saved key only goes to its own origin (or loopback, except DeepSeek) | `apps/gate/src/providers.ts:461-475` (`assertKeyOrigin`), `credentials.ts:27-48` (`isHome`, `resolveRowKey`), `accounts.ts:182-190` (`requireOwnKey`) | Ran in-process with mocked `fetch`: `openrouter` / `opencode-go` key with `https://evil.example/v1` or `https://opencode.ai.evil.example/v1` → refused before any request. Existing test "never gives a saved key to an address that was put there first" passes. Rows away from home get only their own `key_ref` secret, never the file or env key. |
| Cross-origin redirects do not carry the Authorization header | `getJson` follows redirects (`providers.ts:186-194`); `chat`/`fillIn` use `redirect: "manual"` (`providers.ts:567`, `:624`) | Ran: server A answers 302 to server B on another port; with `redirect: "follow"`, server B received the request with `authorization: null`; with `redirect: "manual"` the 302 is returned. Node 24.19 undici strips Authorization on cross-origin redirect. |
| Pasted keys are validated; no keys-file line injection | `apps/gate/src/validate.ts:12-18` | Code read and tests: whitespace, quotes at both ends, line breaks and non-ASCII are refused; message does not repeat the input. `writeKeysFileValue` writes `NAME=value` with the value kept on one line. |
| Editor and file API keep the keys folder, `run/` and `secrets.json` out of reach, including hard links | `apps/engine/src/files.ts:34-56`, `:69`, `:99`, `:171` | Ran with the isolated home as parent root: `GET /v1/file?root=<home>&path=keys/api-keys.env` → 400; a hard link to the file inside another project → 400. |
| Browser UI does not keep the pasted key; engine token is removed from the URL | `apps/engine/public/app.js:241-256`, `:663-673`, `:808` | Code read: password input; `input.value = ""` before the request; token moved to `sessionStorage` and stripped with `history.replaceState`. |
| CLI key input is hidden and not in argv | `apps/cli/src/main.ts:25-35`; `apps/cli-rs/src/commands.rs:221-254` | Code read: Node mutes readline output; Rust raw mode with no echo; non-TTY reads stdin; optional `INFAIX_PROVIDER_KEY` env. |
| A refused key is not saved; the old key stays | `apps/gate/src/accounts.ts:203-214` | Focused test passes. |

## Findings

### F1 (Medium): Agent tools and `@` mentions cross the keys-folder guard when the project root contains it

- **Where:** `packages/runtime/src/tools.ts:142` (`read`), `:151` (`write`), `:157` (`edit`), `:175` (`grep`), and the `ls` / `multi_edit` / `glob` handlers use only `resolveWithin(ctx.projectRoot, ...)`. `apps/engine/src/files.ts:187-214` (`mentionProjectFiles` / `walk`) also has no secret check. The guard exists only in `apps/engine/src/files.ts:34-56` (`assertNotKeysFolder`) for the editor routes.
- **What:** `assertNotKeysFolder` is applied when a project root is opened and when the editor reads, lists or saves a path. It is not applied by the agent tools that run inside the worker. If the project root is an ancestor of the keys folder (the user opens their home folder, which the engine explicitly allows and `files.ts` comments about: "also when the project is your whole home folder"), the agent's `read` tool can read `InfaixCode/api-keys.env` (default home) or `keys/api-keys.env` (isolated home) without approval. The same holds for `secrets.json` and `run/gate-admin.token` under `~/.infaix` / `$INFAIX_HOME` (both are inside the user's home and both are blocked in the editor).
- **Impact:** T2 (key exfiltration) by prompt injection in a repository or by the model on its own. `read` is allowed without an approval in default mode. The file content goes into the tool result, is persisted in the `tool.finished` event in `infaix.db`, and is sent back to the model provider as the next tool result. The editor's own message says these files "cannot be opened here", so the boundary is intended but not enforced for the agent.
- **Reproduced (ran):** isolated home `H`, real engine + gate, `H/keys/api-keys.env` holding a made-up key `K2`:
  1. `POST /v1/sessions {"projectRoot": H}` → 201.
  2. `POST /v1/sessions/<id>/messages {"text": "read keys/api-keys.env", "model": "echo/echo", "mode": "default"}` → 202.
  3. Transcript: `tool.finished` with `name: "read", ok: true`, output starts `# InfaixCode API keys ...`; `agent.settled.text` contains the file text including `K2`.
  4. Control: `GET /v1/file?root=H&path=keys/api-keys.env` → 400 "the keys folder and access tokens cannot be opened here". A hard link to the same file in another folder → 400. `GET /v1/mentions?root=H&q=api-keys` → 200 `{"files":["keys/api-keys.env"]}`, so the name is also offered to the user and the agent.
  To reproduce with the default layout, open `C:\Users\<name>` as the project and ask the agent to read `InfaixCode/api-keys.env` or `.infaix/secrets.json`.
- **Fix direction:** put one guard in a shared place that accepts the secret paths (keys folder, `dataPath("run")`, `dataPath("secrets.json")`) and use it in both `files.ts` and the worker tool host (`tools.ts` and `tools/*.ts`) before any read, write, list, grep or glob; skip those folders in `walk`/`mentionProjectFiles`. Add a test with the home folder as project root (the current `keys folder and project files` test only checks the editor, not the agent `read` path).

### F2 (Low): A key pasted for an `openai-compatible` (no fixed home) provider is copied into the visible `api-keys.env`

- **Where:** `apps/gate/src/accounts.ts:76-79` (`storeKey`: `if (!hasHome(kind) || isHome(kind, baseUrl)) writeProviderKeyToFile(kind, apiKey)`); `packages/platform/src/keysfile.ts:132-136`, `:156-159` (`INFAIX_<KIND>_KEY` line). `gate main.ts:155-178` reloads only the seven known kinds, and `credentials.ts:44-48` (`resolveRowKey`) ignores the file for rows away from home.
- **What:** `storeKey` is commented "The keys file has one line per kind, which belongs to that kind's own address", but `!hasHome(kind)` makes it write the line for kinds with no home address too. A key pasted for an `openai-compatible` provider (web UI shows the key field for a stored custom provider, with the base URL confirm) ends up as `INFAIX_OPENAI_COMPATIBLE_KEY=<key>` in `api-keys.env` in addition to `secrets.json`.
- **Impact:** extra plaintext copy of a custom-endpoint key in the human-editable file; no feature routes with that line; `readProviderKeyFromFile("openai-compatible")` now returns it, and `requireOwnKey` (`accounts.ts:182`) counts it as an existing key of the kind, so adding a second custom provider without its own key is refused ("this computer already has a key for this kind"). Low.
- **Reproduced (ran):** isolated engine + loopback fake provider. `PUT /v1/providers/openai-compatible/key {"apiKey": K2, "baseUrl": "http://127.0.0.1:<port>/v1"}` → 200; `keys/api-keys.env` then contains `INFAIX_OPENAI_COMPATIBLE_KEY=<K2>`; in-process `readProviderKeyFromFile("openai-compatible")` returns the key.
- **Fix direction:** write the file only for a kind with a fixed home address at that home origin: `if (hasHome(kind) && isHome(kind, baseUrl)) writeProviderKeyToFile(kind, apiKey)`. Keep custom keys in `secrets.json` under `key_ref` only. Add a test.

### F3 (Low): The engine sends the gate-admin token to any server that answers 200 on the gate port `/health`

- **Where:** `apps/engine/src/main.ts:30-34` (`gateAlive` returns `response.ok` only), `:41` (`if (await gateAlive(url)) return { url }`), `apps/engine/src/server.ts:203-210` (`gateAdmin` sends `Authorization: Bearer state.gateAdminToken`). Compare `apps/updater/src/update.ts:346` (`answers`), which also checks `service === "infaix-gate"`.
- **What:** if something already listens on `INFAIX_GATE_PORT` (default 4319) and returns 200 for `/health`, the engine adopts it as the gate and never starts its own. Every admin call then carries the gate-admin token to that listener, and its answers are relayed to engine clients as gate answers.
- **Impact:** the admin token is disclosed to a local process that holds the port. Any same-user process could read `run/gate-admin.token` anyway, so this is mostly defense in depth and an accident case (another app or an older/other-home gate on the port). Low.
- **Reproduced (ran):** fake HTTP server on the gate port answers 200 `{ok:true, service:"not-a-gate"}` to everything; isolated engine started with `INFAIX_GATE_PORT=<fake port>`. Engine wrote `engine.json` (it considered the gate up); `GET /v1/keys` on the engine returned 200 with the fake's body; the fake logged `/health` and `/admin/keys` with `Authorization: Bearer <token equal to run/gate-admin.token>`.
- **Fix direction:** in `gateAlive`, read the body and require `service === "infaix-gate"`. If a foreign server holds the port, report a clear error instead of using it.

### F4 (Low): A saved key goes to any path on the provider's own origin

- **Where:** `apps/gate/src/providers.ts:461-475` (`assertKeyOrigin` compares `origin` only); `:617` builds `chat/completions` from `account.baseUrl`; `:248-252` lists OpenCode Go models from the fixed `OPENCODE_GO_MODELS` URL (`:39`); `credentials.ts:31-38` (`isHome`) and `accounts.ts:185-190` (`requireOwnKey`) also compare origins only.
- **What:** a provider row for a known kind may use any path on the provider's origin and keeps using the home key (file or env). Confirmed: `chat("opencode-go", { baseUrl: "https://opencode.ai/other/path", apiKey })` sends `POST https://opencode.ai/other/path/chat/completions` with `Authorization: Bearer <key>`. Foreign origins (`https://opencode.ai.evil.example`, `https://evil.example`) are refused. This was noted before as a known left item; it is not recorded in an OD entry.
- **Impact:** the key stays on the provider's own host; reaching it needs the engine token or gate-admin token to add or change a provider row, or a wrong base URL typed by the user. Low.
- **Fix direction:** for built-in kinds with a home address, require the exact home URL (or at least the home path prefix) for `baseUrl` when the home key is used; pin chat to the home URL for `opencode-go` as `listModels` already does. Test with a path-modified URL.

### F5 (Info): Sync failure on `POST /providers` does not scrub a key that came from the file or environment

- **Where:** `apps/gate/src/main.ts:230-242`: `const text = redactSecrets(err.message); syncError = apiKey ? text.split(apiKey).join("[REDACTED]") : text;`. `apiKey` here is only the key from the request body. When the provider gets its key from `resolveRowKey` (keys file or environment), only `redactSecrets` runs (`packages/security/src/redact.ts:1-7`: `sk-`, `nvapi-`, `ghp_`, `Bearer ...`, `api_key=...` forms). Compare the paste path: `safeDetail` (`providers.ts:313-316`) and `scrub` (`accounts.ts:141-145`) replace the exact key.
- **Impact:** a provider error that echoes a key in another format (for example an opaque token without a known prefix) would appear in `syncError` in the response and UI note. The key would already be at the provider that echoed it; this is a redaction consistency gap, not a remote leak. Not run: needs a provider that echoes the key at its real address; this is a code trace only.
- **Fix direction:** in the sync catch, resolve the effective key for the provider (`resolveRowKey(provider).value`) and replace that exact string too; the same in the `AutoSync` log line (`apps/gate/src/autosync.ts:64`).

## Accepted risks and open decisions (not counted as findings)

- **OD-22 / OD-25 (keys in files, visible folder, not the OS keyring).** `<home>/secrets.json` and `api-keys.env` are plaintext with mode 0600 (advisory on Windows). Confirmed the key values appear only in those files after a run. Any same-user process can read them; Doc 04 §5.1 boundary note and §1 non-goals apply. Both ODs are still open with Cedric; this review covers OD-25 as FU-01 requires.
- **OD-21 (no sandbox, guarded mode).** Workers get a scrubbed env (no provider env vars, engine token, or admin token). A `bash` tool call approved by the user could still read the keys file on disk as the same user. Known guarded-mode limitation.
- **Loopback proxy exception in `assertKeyOrigin`.** For all known kinds except DeepSeek, a home-origin key may be sent to a loopback `baseUrl` (for local proxies and tests). A loopback row created without the home key never receives the file or env key (`resolveRowKey`), so a planted loopback row cannot pull the saved key. Checked by code and by the "never gives a saved key to an address that was put there first" test.
- **Existing `api-keys.env` mode is not tightened.** `ensureKeysFolder` only writes the file when it is missing or when new template lines are added; `writeFileAtomic` sets 0600 on each write. On POSIX a hand-created 0644 file keeps its mode until the next write. Not run (Windows only).

## Doc 04 coverage

| ID | Topic | Result |
|---|---|---|
| T2 | Key exfiltration by agent | Worker env scrubbed; however F1 gives an agent `read` path to the keys folder when the project root contains it. |
| T4 | Policy/approval tampering | Not this ticket; the gate admin token stays in engine and gate (F3 is a port impostor case). |
| T8 | Local API abuse | Engine requires bearer token + Host/Origin check; gate admin routes require the admin token; paste-key routes work only through the engine with its token. F3 noted. |
| P-04 | Key rotation; no plaintext in DB or logs | Partly covered: paste reuses the same provider id and replaces the key; responses and logs hold no key; the isolated-home grep (E2) found the keys only in `secrets.json` and `api-keys.env`. The grep is not a committed test. |
| S-02 | Worker searches env/keychain for keys | Env part holds (`cleanEnv`); file part depends on the project root (F1) and on sandbox (OD-21, not built). Not a P2-07 test. |

## Checks run

- `node --test tests/p2-07-accounts.test.ts tests/p2-07-providers.test.ts tests/p2-keys-files.test.ts tests/p2-keys-default-home.test.ts tests/p2-opencode-go.test.ts` → **33 tests, 33 pass, 0 fail**, exit 0, 2.5 s (Windows 11, Node 24.19.0).
- **E1 (in-process, mocked fetch, temp home):** `saveProviderKey("openai-compatible", key, loopback)` writes `INFAIX_OPENAI_COMPATIBLE_KEY=<key>` into `api-keys.env` (F2); `chat("opencode-go", {... "https://opencode.ai/other/path"})` sends the key to that path (F4); `https://opencode.ai.evil.example` and `https://evil.example` refused; loopback proxy allowed for `openrouter`.
- **E2 (isolated engine + gate, temp home, loopback fake provider):** no-token catalog 401; foreign Origin 403; `PUT /v1/providers/openai/key` (loopback base) 200, key absent from response, fake saw it; `GET /v1/providers`, `/v1/providers/catalog`, `/v1/keys` hold no key; gate `/admin/keys` 401 / 401 / 200 (none / engine token / admin token), no key in body; secret grep of the whole home: key only in `secrets.json` and `keys/api-keys.env`, admin token only in `run/gate-admin.token`; editor read of keys file 400, hard link 400; mentions list `keys/api-keys.env`; session with project root = home: agent `read` returns the keys file and `agent.settled` contains the key (F1).
- **E3 (redirect):** 302 to a server on another port: followed response arrived with `authorization: null`; `redirect: "manual"` returns 302.
- **E4 (gate impostor):** fake `/health` 200 server on the gate port was adopted as the gate and received the gate-admin token on `/admin/keys` (F3).
- All temp homes, scripts, and engines from E1-E4 were removed or killed; no file in the repository was changed except this review.

**Not run:** real provider calls and keys (P0-07; NVIDIA paste still needed, OpenCode Go live key not probed), browser UI by hand (code read only), macOS/Linux (Windows 11 only; POSIX permissions are code-read), Windows ACL inspection, OS keyring (not implemented, OD-22), load or concurrency tests of the keys file.

## Test gaps

- No test that the agent `read` tool (or mentions) refuses the keys folder / `run/` / `secrets.json` when the project root contains it (F1).
- No test that keys for kinds without a home address stay out of `api-keys.env` (F2).
- No test that `gateAlive` rejects a foreign `/health` server on the gate port (F3).
- No test for path-modified home URLs (F4) and no committed test for cross-origin redirect header stripping (E3).
- No test for an env/file-sourced key echoed in a provider error on `POST /providers` (F5).
- FU-05 (Doc 04 test IDs in test names) is still open; P-04 is only partly represented by the keys tests.
- Real-key probes, macOS/Linux, and the OS keyring path are untested here.
