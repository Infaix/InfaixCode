# InfaixCode — Repository Research Report

Date: 2026-12-07 · Tags: [V] verified from cited source · [A] assumption · [U] could not verify

## 0. Method and limits

- Sources: each project's architecture docs and README, published npm package docs (unpkg or jsDelivr mirrors of the exact released files), official docs sites, issue trackers and vendor pages, all fetched on 2026-12-07. Some fetches returned cached copies dated October to December 2026; dates are noted where they matter.
- **Not done:** cloning repositories, running code, reading every source file. The research environment had no shell network access. Where this report names files or APIs, they come from the projects' own docs and package files, not from executing them.
- Every claim not tagged [V] must be re-checked in Phase 0 before code depends on it.

---

## 1. DeepSeek Harness (dsh)

Repo: https://github.com/deepseek-ai/deepseek-harness · Licence: **MIT** [V] · Status: **developer preview, "THERE WILL BE COMPATIBILITY-BREAKING CHANGES"** [V]

### 1.1 What it is [V]
- A Node/TypeScript agent harness (with a `python/` SDK area) built on the **Cordis** plugin kernel. Top-level directories: `apps`, `packages`, `native`, `python`, `docs`, `vendor`, `benchmarks`, plus `AGENTS.md` and `SAFETY.md`.
- "Everything is a plugin": the model adapter, tool registry, session log and the agent loop itself are plugins with "no privileged core". Registrations are reversible effects that unwind when their plugin unloads.
- Very high adoption (about 273k stars at the time of fetch) and fast-moving (about 25.8k commits).

### 1.2 Architecture, from `docs/architecture.md` and the subsystem index [V]
- **Layering:** a shared base bundle `dsh-base` (model adapters, tools, persistence, sandbox and approval policy, settings, credentials, telemetry). Product bundles: `dsh-web-app`, `dsh-headless`, `dsh-sdk-app` (JSON-RPC server), `dsh-acp-app`, `dsh-sdk-minimal`. Profiles: `web`, `headless`, `sdk`, `sdk-minimal`, `acp`. Configuration is composed through `cordis.patch.yml` layers.
- **Core packages:** `core/session`, `core/system-prompt`, `core/tools`, `core/agent`, `core/agent-loop`, `core/scope`, `llm/llm`.
- **Agent loop:** a turn is made of steps, and each step is one model request plus its tool calls. Hooks: `agent/pre-step` (waterfall; can reject or rewrite), `agent/request`, `llm/stream`, `tools/pre-execute`, `tools/execute`, `tools/post-execute` (waterfalls), `agent/turn-stopping`.
- **Session log:** an append-only `SessionEvent` log, with model history derived via `deriveMessages()`. Invariant: *anything model-visible must be reconstructable from the log*. Durable events (`turn/*`, `step/*`, `tool/*`, messages) are separated from live-only events (`agent/assistant-stream`).
- **Persistence:** `SessionPersistence` interface; JSONL with optional zstd. Each format version has its own migration package. Released formats migrate on open, and future formats are refused.
- **Subsystems (about 70):** approval, permission presets, plan mode, sandbox, ssh, terminal, subprocess, filesystem, lsp, mcp, skills, compaction, subagent (named provider registry), agent-team (experimental: lead, teammates, peer messaging, shared task graph), worktrees (experimental), credentials (references, not values), token-meter, session-query (full-text search), feedback, schedule, jobs, webhook, otel and telemetry, plus web-client UI composition.
- **Interfaces:** Web UI (`npx @deepseek-ai/dsh web`, default `127.0.0.1:3080`), a "Desktop" target via `make help`, a JSON-RPC SDK (TypeScript and Python), and ACP. No terminal UI is documented. The `dsh` CLI is the only supported launcher.
- **Memory:** no memory subsystem appears in the subsystem index.
- **Contribution:** an earlier report says external pull requests were not accepted at launch (The New Stack, Aug 2026); the current README points to `CONTRIBUTING.md` and Discussions [V for both statements, but current PR policy is U].

### 1.3 Assessment
| | |
|---|---|
| Strongest features | The most rigorous decomposition of a harness into replaceable seams; an event-sourced session log; reversible scoped registration; credentials as references; versioned persistence with per-version migrations; a wide subsystem coverage map |
| Weaknesses for InfaixCode | Developer preview with announced breaking changes; the deep Cordis dependency means building *inside* DSH's world rather than InfaixCode's; very large surface (about 70 subsystems, web-first UI); no memory system; multi-agent features are marked experimental |
| Reuse directly | Nothing as a hard dependency in v1 |
| Reuse conceptually | Append-only event log as the source of truth; the live-only vs durable event split; hook waterfalls around steps and tools; scoped registrations that unwind; `credentials.md` references-not-values; persistence migration policy; the subsystem list as a coverage checklist |
| Licence concerns | MIT. Third-party notices exist and must be checked if any code is vendored |
| Verdict | **Primary architectural reference. Not the foundation.** Re-evaluate once DSH declares API stability. |

---

## 2. Pi (pi-mono)

Repo: https://github.com/badlogic/pi-mono · npm scope: `@earendil-works/*` · Licence: **MIT** [V] · Docs: https://pi.dev/docs

### 2.1 Packages [V]
| Package | Purpose (from repo) |
|---|---|
| `pi-ai` | Unified multi-provider LLM API (OpenAI, Anthropic, Google, etc.) |
| `pi-agent-core` | Agent runtime with tool calling and state management |
| `pi-coding-agent` | Interactive coding agent CLI plus SDK |
| `pi-tui` | Terminal UI library with differential rendering |
| `pi-durable` | Durable conversation, task and document runtime |
| `chord` | Typed host runtime for hot-reloadable plugins, contracts, replicated state, RPC over JSON links |
| `pi-telemetry` | Vendor-neutral telemetry contracts and adapters |

Requires Node.js ≥ 22.19 [V]. Windows install via PowerShell (`install.ps1`) and a Windows platform doc [V]. The repo had about 118k stars and 7.1k commits at the time of fetch. The `pi-coding-agent` version moved from 0.80.x to 1.5.2 during 2026 [V from npm versions], so the API moves quickly.

### 2.2 SDK — `docs/sdk.md` (v1.5.2) [V]
- `createAgentSession()` returns `{ session }` and owns one conversation, model, tools, queues, compaction state and extension runtime. `session.dispose()` cleans up.
- `session.prompt()`, `session.steer()` (queued after the current turn), `session.followUp()`, `session.abort()`, `session.waitForIdle()`.
- `session.subscribe(handler)` events: `message_update` (`text_delta`), `message_end`, `agent_end`, `agent_settled`, plus tool, queue, compaction and retry events.
- `SessionManager` keeps a JSONL **entry tree** with an active leaf, so branching does not delete branches. `SessionManager.inMemory()` is available. `AgentSessionRuntime` supports `newSession`, `switchSession`, `fork` and `importFromJsonl`.
- Options: `model`, `thinkingLevel`, `settingsManager`, `sessionManager`, `resourceLoader`, `tools`, `excludeTools`, `customTools`, `cwd`.
- MCP, code-mode and tool search ship as extensions (`createMcpExtension()` and others) and are not loaded by SDK sessions by default.

### 2.3 RPC mode — `docs/rpc.md` [V]
`pi --mode rpc` speaks JSONL over stdin and stdout. Commands include `prompt`, `steer`, `follow_up`, `abort`, `get_state`, `get_messages`, `set_model`, `get_available_models`, `compact`, `set_auto_compaction`, `bash`, `get_session_stats`, `switch_session`, `fork`, `get_tree` and `get_commands`. Events include `message_update`, `agent_end`, `agent_settled` and `compaction_start` / `compaction_end`. Responses are correlated by `id`. Callers must wait for `agent_settled`, not `agent_end`.

### 2.4 Extensions — `docs/extensions.md` [V]
- A TypeScript module exporting `function (pi: ExtensionAPI)`, discovered from `~/.pi/agent/extensions/` and `.pi/extensions/`. Extensions **run with full user permissions**.
- Interception points relevant to InfaixCode:
  - `tool_call` can **block** (`{ block: true, reason }`) or mutate input.
  - `tool_result` can patch results.
  - `before_agent_start` can set `systemPrompt`.
  - `context` can replace messages.
  - `before_provider_request`, `before_provider_headers`, `after_provider_response`.
  - `session_before_compact`, `model_select`, `input`.
- Registration: `registerTool` (TypeBox parameters, `execute(toolCallId, params, signal, onUpdate, ctx)`), `registerCommand`, `registerProvider` (with `refreshModels`), `registerMcpServer`, renderers. `pi.appendEntry()` persists extension state in the session tree. `pi.exec()` runs commands without a shell.
- A permission gate is a documented pattern: intercept `tool_call`, call `ctx.ui.confirm`, then block.

### 2.5 What Pi does not do [V]
- The README states that Pi "skips features like sub-agents and plan mode". These are left to packages.
- There is no built-in permission popup system; gating is done through extensions, and community permission packages exist.
- The docs include Security and Containerization pages, but there is no built-in OS sandbox.

### 2.6 Assessment
| | |
|---|---|
| Strongest features | Small, coherent loop; SDK, RPC and JSON modes; a session tree with branching and compaction; strong, explicit extension hooks; multi-provider layer; skills and prompt templates; TypeScript and MIT |
| Weaknesses | Fast version churn (0.8x → 1.5.x in a year); the npm scope moved to `@earendil-works`, so governance changed during 2026 [V scope, A on implications]; no subagents, permissions or sandbox by design; extensions run with full privileges |
| Reuse directly | `pi-coding-agent` SDK as the v1 worker runtime; `pi-ai` as the contingency provider layer; `pi-tui` as a TUI candidate |
| Must build on top | Orchestration, worktrees, permissions, sandbox, spend gate, profiles, memory, learning, the multi-client engine |
| Verdict | **Best runtime foundation for a harness that wants to own its higher layers. Adopt as a pinned library behind `AgentRuntime`.** |

---

## 3. Qwen Code and Qwen models

### 3.1 Qwen Code (the agent) — https://github.com/QwenLM/qwen-code
- Licence: Apache-2.0 [V, secondary source rywalker.com, June 2026; the README links `LICENSE` without naming it].
- A fork of Google's Gemini CLI. The README says its main contribution is "parser-level adaptations to better support Qwen-Coder models" [V].
- Very active: weekly update posts through October 2026, and a desktop version announced in August 2026 [V from blog titles]. Requires Node ≥ 22 [V].
- **Auth:** API key (recommended), Alibaba Coding Plan, or Qwen OAuth. **The Qwen OAuth free tier was discontinued on 2026-04-15**, after being cut from 1,000 to 100 requests per day [V].
- **Providers:** `modelProviders` in `~/.qwen/settings.json`. It supports OpenAI-compatible (ModelStudio, ModelScope, OpenAI, OpenRouter), Anthropic, Google GenAI and Vertex, plus Ollama and vLLM examples [V].
- **Subagents** [V, docs `users/features/sub-agents`]:
  - Markdown files with YAML frontmatter in `.qwen/agents/` or `~/.qwen/agents/`.
  - Fields: `name`, `description`, `model` (`inherit`, `fast`, an id, or `authType:modelId`), `approvalMode`, `tools` (allowlist), `disallowedTools`. Claude Code compatibility fields are also accepted.
  - Subagents run in the background by default and can be continued with `send_message`.
  - **Fork subagents** inherit the parent conversation and share the prompt cache.
  - Documented limitation: forks have **no worktree isolation** and share the working directory.
- **Programmatic access:** TypeScript, Python and Java SDKs; headless `qwen -p`; `qwen serve` exposes ACP over HTTP+SSE on `127.0.0.1:4170` (experimental), with optional bearer token `QWEN_SERVER_TOKEN` [V].
- **Assessment:** a capable, heavy product (inheriting Gemini CLI's architecture). Useful references:
  - the subagent file format, compatible with Claude Code's;
  - fork subagents that share the prompt cache;
  - background agents with message continuation;
  - a daemon with token-protected loopback.

  It is not a good embedding base for InfaixCode.
  **Verdict:** architectural reference and optional external-agent adapter later (via ACP). Not the runtime.

### 3.2 Qwen models (provider)
- **[U] Not researched in depth in this pass:** the current Qwen coder model lineup, context sizes and benchmark claims as of December 2026. Treat model names as data from provider catalogues (OpenRouter, DashScope, NVIDIA, Ollama) synchronised at runtime, not hard-coded.
- Integration rule [R]: Qwen is just a provider route (DashScope/Model Studio with an API key, OpenRouter, NVIDIA where listed, or local via Ollama or vLLM). Tool-call format quirks are handled in the gate's provider adapter and recorded as model capability flags.
- There is no free hosted Qwen tier through Qwen Code any more [V]. Free access, where it exists, comes via other providers' free routes or local inference.

---

## 4. Hermes Agent

Repo: https://github.com/NousResearch/hermes-agent · Licence: **MIT** [V] · Language: Python [V]

### 4.1 Memory [V, from secondary docs mirror and the official docs site]
- `MEMORY.md` (agent observations, 2,200-character limit) and `USER.md` (user profile, 1,375-character limit) under `~/.hermes/memories/`. Entries are separated by `§`. Tool actions: `add`, `replace`, `remove`, `read`.
- Writes are **scanned for injection and exfiltration patterns** and blocked if they match. File locking and atomic replace are used.
- **Frozen snapshot:** memory is loaded into the system prompt at session start. Mid-session writes go to disk but not into the prompt, which keeps the prefix cache stable.
- Nudges: `nudge_interval` (example: 10 user turns) and `flush_min_turns`.
- Session search: transcripts in SQLite with **FTS5**. `session_search` groups hits by session, takes the top N (default 3), truncates around matches and summarises each with an auxiliary model.

### 4.2 Curator — official docs page [V]
- Operates on **agent-created skills only**. Bundled skills are excluded unless explicitly enabled, and hub-installed skills are always exempt. It **never auto-deletes**; archive goes to `~/.hermes/skills/.archive/`.
- Triggered by inactivity, not cron: `interval_hours` 168, `min_idle_hours` 2.
- Usage telemetry in `.usage.json`: `use_count`, `view_count`, `patch_count`, `last_used_at`, `last_viewed_at`, `last_patched_at`, `created_at`, `state`, `pinned`, `archived_at`.
- Phase 1 is deterministic: stale after 14 days unused, archived after 30. Pinned skills and skills referenced by cron jobs are skipped.
- Phase 2 is LLM consolidation, **off by default**, typically 50–100 API calls per sweep.
- Safeguards: `pin`; `lock` (blocks agent writes even in YOLO mode); tar.gz snapshots before consolidation (keep 2); an audit ledger `.curator_ledger.jsonl` with before/after sha256 per mutation; per-entry rollback; purge only on explicit request.

### 4.3 Skills [V, secondary docs mirror; official skills page could not be fetched — U on details]
- Directory per skill with `SKILL.md` and optional `references/`, `templates/`, `scripts/`, `assets/`.
- Three-tier progressive disclosure: `skills_list`, `skill_view(name)`, `skill_view(name, file)`.
- `skill_manage` actions: `create`, `edit`, `patch`, `write_file`, `remove_file`, `delete`.
- **Skills guard** scans on create and edit and rolls back if blocked. Hub installs are scanned, recorded in a lock file, and suspicious ones quarantined. Trust order: builtin > trusted > community.
- Skills are auto-created after complex tasks (5+ tool calls).

### 4.4 Security — official docs [V]
- Approval modes `smart` (an auxiliary LLM rates risk), `manual`, `off`. The timeout fails closed.
- A hardline blocklist that cannot be overridden (`rm -rf /`, fork bombs, `mkfs` on root, and so on).
- Pattern detection for destructive commands.
- Protected write paths (`~/.ssh`, `~/.aws`, `.env`…). The docs **explicitly say this denylist does not sandbox a hostile agent**, because the terminal tool can still reach those paths.
- A hardened Docker backend: `--cap-drop ALL`, `no-new-privileges`, pids limit.
- `hermes approvals suggest` mines approval history into allowlist *proposals* that are never auto-applied.

### 4.5 Assessment
| | |
|---|---|
| Strongest features | A practical, bounded memory (small files, frozen snapshot); FTS5 session search with summarised recall; a curator with conservative defaults and an auditable, reversible design; a skills guard with quarantine; honest security docs |
| Weaknesses for InfaixCode | Python runtime; a messaging-gateway focus; memory is small flat files with no provenance or verification dates found [U]; no duplicate or contradiction detection found [U]; agent auto-creates skills without approval by default |
| Adopt (as ideas) | Frozen-snapshot injection; write-time injection scanning; FTS5 session search with summarisation; curator usage fields, thresholds, pin/lock, snapshots and sha256 ledger; skills guard and quarantine; approvals-suggest as proposals |
| Change | Add provenance, scope, `verified_at` and refs to every memory; make agent-created skills proposals; add contradiction checks |
| Verdict | **Memory and skill architecture reference. No code reuse** (different language). |

---

## 5. Comparison matrix

| Category | DeepSeek Harness | Qwen Code | Hermes | Pi |
|---|---|---|---|---|
| Agent runtime | Plugin loop (`core/agent-loop`), step model, hooks [V] | Gemini CLI loop [V] | Python agent loop [V] | Minimal loop, SDK-first [V] |
| Tool execution | Guarded pipeline, waterfalls [V] | Built-ins + approval modes [V] | Toolsets + approval gate [V] | Built-ins (read, bash, edit, write) + custom [V] |
| Extensions | Cordis plugins, reversible [V] | Extensions, hooks (Claude Code compat) [V partial] | Plugins, memory providers [V partial] | TS extensions with rich interception [V] |
| Multi-agent | Subagent registry; Agent Teams experimental [V] | Subagents, forks, background agents [V] | Delegation tools [U detail] | None by design [V] |
| Terminal UI | None documented | Yes (Ink lineage) [A] | Yes [V] | Yes (`pi-tui`) [V] |
| Desktop | "Desktop" make target [V] | Desktop app (Aug 2026) [V] | Desktop app [V] | No |
| Model abstraction | `llm/llm` adapter seam [V] | Multi-protocol providers [V] | Provider config [V] | `pi-ai` [V] |
| Memory | None found | Context files [A] | Strongest [V] | Sessions + compaction only [V] |
| Skills | Skills subsystem [V] | Skills + `/learn` [V] | Strongest lifecycle [V] | Agent Skills support [V] |
| Context mgmt | Compaction engine, spill storage [V] | Compaction [A] | Compression at threshold [V] | Compaction + branch summaries [V] |
| Security | Approval, presets, sandbox seams [V] | Approval/YOLO modes [V] | Approvals, hardline list, Docker [V] | Project trust, extensions [V] |
| Cross-platform | Node; Windows status U | Win/mac/Linux [V] | Windows native installer now; earlier WSL2 advice [V conflicting] | Win/mac/Linux [V] |
| Programmatic access | JSON-RPC SDK, ACP, Python SDK [V] | TS/Py/Java SDK, ACP serve [V] | CLI, gateway, API [A] | SDK, RPC, JSON [V] |
| Licence | MIT [V] | Apache-2.0 [V secondary] | MIT [V] | MIT [V] |
| Maintenance | Very active, unstable API [V] | Very active [V] | Active [V] | Active, fast churn [V] |
| Reusability for InfaixCode | Ideas | Ideas + format | Ideas | **Library** |

### Final take per project
- **DeepSeek Harness:** event-sourcing, hooks, reversible registration and persistence policy.
- **Qwen Code:** the subagent definition format (Claude Code compatible) and the fork-with-shared-cache idea; Qwen models as a provider.
- **Hermes:** frozen-snapshot memory, FTS5 recall, curator mechanics, skills guard and quarantine.
- **Pi:** the single-agent runtime library, SDK patterns, the session tree and `pi-tui`.

---

## 6. Additional repositories and services

Licences are as stated by the source at fetch time. "Use" values: adopt, adapt, study, avoid.

| Name | URL | Licence | Status | Use | Why / notes |
|---|---|---|---|---|---|
| Anthropic sandbox-runtime | https://github.com/anthropic-experimental/sandbox-runtime | Apache-2.0 [V] | Beta research preview [V] | **Adopt** | TS library and CLI. macOS Seatbelt, Linux bubblewrap, **Windows alpha** (sandbox user, restricted token, WFP egress fence, one-time elevated install). Domain-allowlist proxy. Known Windows gap: Schannel-based TLS clients fail inside the sandbox [V] |
| Codex Windows sandbox (design) | https://openai.com/index/building-codex-windows-sandbox/ | n/a | 2026 | Study | Sandbox users (offline and online), ACL write roots, firewall egress block, DPAPI-stored creds; AppContainer rejected for dev tooling [V] |
| models.dev | https://github.com/anomalyco/models.dev | U (README silent; verify LICENSE) | Active | **Adopt (data)** | `https://models.dev/api.json`: cost per million tokens, `limit.context/input/output`, `tool_call`, `reasoning`, `structured_output`, modalities, `open_weights`, `knowledge`, `status` [V] |
| OpenRouter API | https://openrouter.ai/docs | n/a | Active | Adopt (provider) | `/api/v1/models` (pricing, `supported_parameters`, `expiration_date`); `/api/v1/key` (`limit_remaining`, `usage_*`, `is_free_tier`, `free_model_daily_requests`) [V]. Free models: 20 rpm, 50/day under 10 credits purchased, 1000/day otherwise [V] |
| LiteLLM | https://github.com/BerriAI/litellm | MIT core; some features enterprise [V] | Very active | Study | Budgets at many scopes. Several budget features are enterprise-only. Python plus Redis/DB footprint [V]. Too heavy as a local gate |
| Bifrost | https://github.com/maximhq/bifrost | Apache-2.0, open core [V secondary] | Active | Study | Go gateway with governance and budgets. A second runtime to ship |
| OmniRoute | https://github.com/diegosouzapw/OmniRoute | MIT badge [V earlier session] | Active, many forks | Adapt (optional upstream) | Free-tier catalogue in `open-sse/config/freeModelCatalog.data.ts`, live quota preflight for some providers, combos fall back automatically [V]. Use behind the gate with free-only combos. Check provider terms for its stealth and subscription-reuse features |
| OpenTUI | https://github.com/anomalyco/opentui | MIT [V] | Active; used by OpenCode [V] | Study | Zig core with TS bindings; React and Solid renderers. Bun used for development; Node runtime support U |
| Ink | https://github.com/vadimdemedes/ink | MIT [A] | Active | Fallback | React for terminals; historic flicker issues in heavy streaming UIs |
| `@napi-rs/keyring` | https://www.npmjs.com/package/@napi-rs/keyring | MIT [A] | Active | Adopt | Node binding to Rust `keyring`; replaces archived `keytar` [A] |
| Tauri 2 | https://v2.tauri.app | MIT/Apache-2.0 [A] | Active | Adopt | Sidecars via `externalBin` with target-triple naming and `shell:allow-execute` capability [V]. Known NSIS sidecar-replacement issue #15134 [V] |
| Agent Skills spec | https://agentskills.io/specification | Open spec [V] | Active | Adopt | Fields `name`, `description`, `license`, `compatibility`, `metadata`, `allowed-tools` (experimental); `skills-ref validate` [V] |
| Roblox Studio MCP (built-in) | https://create.roblox.com/docs/studio/mcp | n/a | Current | **Adopt** | stdio. Tools include `script_read`, `multi_edit`, `execute_luau`, `start_stop_play`, `get_console_output`, `screen_capture`, `insert_asset`, `list_roblox_studios`; multi-instance via `studio_id` [V] |
| Roblox studio-rust-mcp-server | https://github.com/Roblox/studio-rust-mcp-server | U | No longer actively developed [V] | Avoid | Superseded by the built-in server |
| Godot-MCP (IvanMurzak) | https://github.com/IvanMurzak/Godot-MCP | Apache-2.0; some deps PolyForm Shield [V] | Active | Adapt (self-host only) | Cloud backend by default conflicts with local-first |
| godot-mcp (hybridindie) | https://github.com/hybridindie/godot-mcp | U | Active | Study | Python FastMCP, stdio, toolsets |
| promptfoo | https://github.com/promptfoo/promptfoo | MIT [V] | Active (joined OpenAI, remains OSS) [V] | Optional | Coding-agent eval providers |
| DeepSeek API | https://api-docs.deepseek.com | n/a | Active | Adopt (provider) | `GET /user/balance` → `is_available`, `balance_infos[]` (total, granted, topped-up) [V] |

### Not usable as described
- **"Experimental Labs" (experientiallabs.ai):** this is **Experiential Labs**, a YC S26 world-model research lab. It "does not yet publish a public API, developer portal, or SDKs" [V via apis.io listing]. It can't be integrated as a model provider. Keep a placeholder adapter slot and re-check later.
- **NVIDIA build.nvidia.com free tier:** widely reported as free with about 40 requests per minute, but the sources found were **user forum posts, not NVIDIA staff or official docs** [V that the reports exist; U on policy]. Treat it as "free with limits, unverified terms" until an authenticated check or official page confirms it.

### Not researched in this pass (to do in Phase 0)
- The video-production toolchain (FFmpeg MCPs, ComfyUI, open video models and their licences) and Blender MCP licences.
- Godot headless testing frameworks.
- Observability stacks.
- The current Qwen model lineup.

---

## Sources

- DeepSeek Harness: [repo](https://github.com/deepseek-ai/deepseek-harness), [architecture.md (v0.1.3-alpha.2)](https://raw.githubusercontent.com/deepseek-ai/deepseek-harness/dsh-v0.1.3-alpha.2/docs/architecture.md), [subsystem index](https://cdn.jsdelivr.net/npm/dsh-plugin-guide@0.3.33/references/official-docs/docs/subsystems/README.md), [The New Stack](https://thenewstack.io/deepseek-harness-open-source-plugins/), [developer preview page](https://deepseek.com/harness/en/)
- Pi: [repo](https://github.com/badlogic/pi-mono), [SDK docs 1.5.2](https://unpkg.com/@earendil-works/pi-coding-agent@1.5.2/docs/sdk.md), [RPC docs](https://app.unpkg.com/@earendil-works/pi-coding-agent@1.5.2/files/docs/rpc.md), [extensions docs](https://unpkg.com/@earendil-works/pi-coding-agent@1.5.2/docs/extensions.md), [docs index](https://app.unpkg.com/@earendil-works/pi-coding-agent@0.83.0/files/docs/index.md)
- Qwen Code: [README 0.17.0](https://cdn.jsdelivr.net/npm/@qwen-code/qwen-code@0.17.0/README.md), [sub-agents docs](https://qwenlm.github.io/qwen-code-docs/en/users/features/sub-agents/), [research summary](https://rywalker.com/research/qwen-code), [weekly updates](https://qwenlm.github.io/qwen-code-docs/en/blog/updates/weekly-update-2026-10-15/)
- Hermes: [curator](https://hermes-agent.nousresearch.com/docs/user-guide/features/curator), [security](https://hermes-agent.nousresearch.com/docs/security), [skills/memory mirror](https://codedocs-2gm.pages.dev/raw/hermes-agent/05-skills-memory-learning), [site](https://hermes-agent.org/)
- Providers: [OpenRouter models API](https://www.openrouter.ai/docs/api/api-reference/models/list-all-models-and-their-properties.md), [OpenRouter key API](https://openrouter.ai/docs/api/api-reference/api-keys/get-current-key.md), [OpenRouter limits](https://openrouter.ai/docs/limits.md), [DeepSeek balance](https://api-docs.deepseek.com/api/get-user-balance.md), [models.dev README](https://raw.githubusercontent.com/anomalyco/models.dev/HEAD/README.md), [LiteLLM budgets](https://docs.litellm.ai/docs/proxy/budgets.md), [OmniRoute quota tracking](https://instagit.com/diegosouzapw/OmniRoute/omniroute-free-tier-quota-tracking.md), [NVIDIA forum thread](https://forums.developer.nvidia.com/t/is-nim-free/369368), [Experiential Labs listing](https://apis.io/providers/experiential-labs/)
- Platform: [sandbox-runtime](https://github.com/anthropic-experimental/sandbox-runtime), [Codex Windows sandbox](https://openai.com/index/building-codex-windows-sandbox/), [Tauri Node sidecar](https://v2.tauri.app/learn/sidecar-nodejs/), [Tauri issue #15134](https://github.com/tauri-apps/tauri/issues/15134), [OpenTUI README](https://raw.githubusercontent.com/anomalyco/opentui/main/README.md), [Agent Skills spec](https://agentskills.io/specification.md), [Roblox Studio MCP](https://create.roblox.com/docs/studio/mcp.md)
