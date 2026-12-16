# InfaixCode — Security, Spend Gate & Provider Specification

Date: 2026-12-07 · Tags: [V] verified · [R] decision · [A] assumption · [POC] prove first

This document covers:
- the spend gate;
- provider accounts;
- model, promotion and quota synchronisation;
- model selection;
- permissions and sandboxing;
- credentials, auditing and threat model.

It includes the full deliverables for "§17 Model, Provider Account & Promotion Synchronisation".

---

## 1. Security goals and non-goals

**Goals**
1. No model request reaches a provider except through the gate.
2. Paid usage happens only under a live, scoped, explicit user approval.
3. Agents can't read, exfiltrate or change provider credentials, spend policy or security policy.
4. Agent tool execution is confined to its worktree and an egress allowlist, to the extent each OS allows.
5. Everything sensitive is auditable.

**Non-goals (stated honestly)**
- Defending against malware already running as the same OS user outside InfaixCode.
- Perfect sandboxing on Windows in v1 (§6).
- Protecting against a user who deliberately approves a harmful action.

## 2. Threat model (top risks)

| # | Threat | Vector | Primary control |
|---|---|---|---|
| T1 | Silent paid spend | Router fallback, new model with unknown price, expired promotion, retries, subagents | Gate eligibility rules; deny-by-default; per-request classification; budgets with reservations |
| T2 | Key exfiltration | Agent reads env, config files, keychain; prompt injection asks the agent to print keys | Keys only in the gate process; worker env scrubbed; sandbox denies keychain and config reads; redaction |
| T3 | Gate bypass | Agent's shell calls the provider API directly with a key it found, or uses its own key | No keys reachable; sandbox egress allowlist excludes provider API hosts |
| T4 | Policy tampering | Agent edits `policy.yaml`, approves its own spend, calls approval API | Policy writable only by gate and local-confirm flow; approvals require a local user gesture; engine API token is never given to workers |
| T5 | Destructive commands | `rm -rf`, `git push --force`, disk wipes | Permission tiers, hardline blocklist, worktree confinement, sandbox write roots |
| T6 | Prompt injection via repo or MCP or web content | Malicious README, tool output, MCP descriptions | Treat as untrusted; injection scanning for memory and skill writes; no privilege escalation from content; approvals for risky tools |
| T7 | Malicious skills or plugins | Imported `SKILL.md` with scripts | Quarantine, static scan, licence check, approval, trust levels |
| T8 | Local API abuse | A browser page or another local process calls the engine | Loopback bind, bearer token, Host and Origin checks, no CORS for non-client origins |
| T9 | Memory poisoning | An agent writes false "facts" that steer later runs | Provenance, verification, contradiction checks, proposals queue |
| T10 | Provider ToS violations | Gateways that reuse subscriptions or disguise traffic | Provider adapters flag ToS risk; such routes are disabled by default |

## 3. Spend gate architecture

### 3.1 Placement [R]
`infaix-gate` is a separate OS process, started and supervised by the engine, listening on loopback. It exposes:
- **Inference endpoints** compatible with the OpenAI Chat Completions/Responses formats, the Anthropic Messages format and the Gemini format, for workers. Workers authenticate with **per-agent route tokens**.
- **Admin endpoints**, for the engine only. The engine authenticates with a separate gate-admin token, which is never passed to workers.

The gate has its own database, `gate.db`, and is the only process that calls the OS credential store for provider secrets.

### 3.2 Request pipeline [R]
```text
worker request ──► authenticate route token (agentId, taskId, sessionId, routeId, budget refs)
   ──► resolve route → (provider, account, model) from registry snapshot
   ──► ELIGIBILITY CHECK  (see 3.3)  ── deny → 402-style error {code:"SPEND_DENIED", reason, suggestions}
   ──► BUDGET RESERVATION (estimate max cost: prompt tokens counted + max_tokens × output price)
   ──► rate/quota check (local counters + last synced quota)
   ──► inject credential, forward to provider (no client-supplied auth headers forwarded)
   ──► stream back; meter usage from provider usage fields; fallback to local token count, marked "estimated"
   ──► settle reservation with actual (reported cost if provider returns it, else computed)
   ──► write usage record; emit usage.recorded to engine
```
- Retries happen **inside** the gate, on the **same route** only. The gate never switches route. A route change is a new decision made by the engine's selector, and it goes through eligibility again.
- Requests carry a client-generated idempotency key, so a retry is not double-counted.
- The gate fails closed. If the registry snapshot is missing, a price is unknown, the budget state is unavailable or the credential lookup fails, the request is denied.

### 3.3 Eligibility rules (normative) [R]
A route `(provider, account, model)` is allowed only if one of these holds:

| Classification | Conditions (all required) |
|---|---|
| `local` | Provider kind is local (Ollama, llama.cpp, LM Studio) and the endpoint is loopback or private |
| `verified_free` | (a) The provider's authenticated API or catalogue shows a zero price for this exact model id **or** shows it as a free variant (e.g. OpenRouter `:free` with zero `pricing.prompt` and `pricing.completion`) [V for OpenRouter fields]; (b) checked within `freeVerifyTtl` (default 24 h); (c) quota not exhausted per the last account sync and local counters |
| `promo_verified` | A promotion record with `verification = account_api` or `account_confirmed_by_user` (with evidence), `status = active`, now < `expires_at` (if known), and remaining allowance > estimated cost |
| `paid_approved` | A live approval grant matches (scope, route, cost cap, expiry) **and** a known price exists |

Everything else is **denied**. That includes:
- unknown price;
- price present but stale beyond `priceTtl` (default 7 days) for paid routes;
- newly discovered models (state `unclassified`);
- expired promotions;
- public-only promotions without account verification.

A public catalogue labelling a model "free" does not authorise it on its own [R, per requirement]. It must also pass (a) to (c).

### 3.4 Approvals [R]
```ts
interface SpendGrant {
  id: string; createdAt: string; expiresAt: string;            // mandatory expiry (default 2h)
  scope: { kind: "session"|"task"|"window"; id?: string };
  routes: Array<{ provider: string; account?: string; model: string }>;  // explicit, no wildcards in v1
  maxUsd: number; usedUsd: number;
  createdBy: "local-user";                                      // only via local-confirm flow
  evidence: { ui: "desktop"|"cli"; confirmationId: string };
}
```
- Grants are created only through the local-confirm flow (§5.2). The engine forwards approval decisions to the gate's admin API with the confirmation proof. The gate validates the proof.
- When a grant is used up or expires, the gate denies the next request and the engine sets the task to BLOCKED (approval).

### 3.5 Budgets [R]
Budgets can be set at global (monthly), session, task, agent and provider-account levels. Each holds `limitUsd`, `period` (none, day or month), `spentUsd` and `reservedUsd`. A request must fit *every* applicable budget, including the reservation. Free and local requests still count tokens and requests against quota budgets, even at $0.

### 3.6 Why a custom gate, not LiteLLM or Bifrost or OmniRoute [R]
- **LiteLLM:** budgets exist at many scopes, but several (per-model budgets on keys, organisation and tag budgets) are enterprise-only, and it brings a Python runtime plus Redis or database state [V].
- **Bifrost:** capable, but a second runtime (Go) to ship and patch on three OSes [A].
- **OmniRoute:** designed to *fall back automatically* across providers ("combos") [V], which is the opposite of the policy. It may sit *behind* the gate as one upstream with free-only combos, but it can never be the enforcement point.

The policy logic is small: eligibility, reservations, metering and grants. Keeping it in a few auditable TypeScript modules with exhaustive tests is the simplest design that actually enforces the policy. A router configuration is not a security boundary.

## 4. Provider accounts, model registry and synchronisation

### 4.1 Provider adapter interface (`apps/gate/src/providers/*`) [R]
```ts
export interface ProviderAdapter {
  kind: string;                               // "openrouter" | "nvidia" | "deepseek" | "openai" | ...
  capabilities: {
    listModels: boolean; pricing: "api"|"docs"|"none"; accountBalance: boolean;
    keyInfo: boolean; quotaHeaders: boolean; usageHistory: boolean; promotionsApi: boolean;
  };
  testConnection(acct: AccountCtx): Promise<ConnectionResult>;          // auth OK? scopes? expiry?
  listModels(acct: AccountCtx): Promise<ProviderModel[]>;               // raw → normalized
  getAccountState?(acct: AccountCtx): Promise<AccountState>;            // credits, balances, quotas
  parseRateLimitHeaders?(h: Headers): Partial<QuotaSnapshot>;
  wire: "openai-chat" | "openai-responses" | "anthropic" | "gemini";    // request translation
  extractUsage(resp: unknown): UsageFields;                             // tokens + reported cost if any
  tosFlags?: string[];                                                  // e.g. ["subscription-reuse"]
}
```

### 4.2 What each provider exposes (initial adapters)

| Provider | Model list | Pricing | Account / quota | Notes |
|---|---|---|---|---|
| **OpenRouter** | `GET /api/v1/models` [V] | `pricing.*` per model, `expiration_date` [V] | `GET /api/v1/key`: `limit_remaining`, `usage_daily/weekly/monthly`, `is_free_tier`, `free_model_daily_requests{used,limit,remaining}`, `expires_at` [V] | Free models: 20 rpm; 50/day if under 10 credits purchased, else 1000/day [V] |
| **NVIDIA NIM (build.nvidia.com)** | OpenAI-compatible `/v1/models` [A] | Not exposed via API [A] | Not found [U] | Free use with about 40 rpm is reported only in user forums [V that reports exist]. Classify as `verified_free` only after the user confirms the account terms in the UI (`account_confirmed_by_user`), and record that evidence |
| **DeepSeek** | `/models` (OpenAI-compatible) [A] | Docs page only [V page exists] | `GET /user/balance` → `is_available`, `balance_infos[{currency,total_balance,granted_balance,topped_up_balance}]` [V] | `granted_balance` is a promotional credit signal, which can map to `promo_verified` |
| **OpenAI** | `GET /v1/models` [A] | Docs only [A] | Usage/costs APIs need admin keys [A] | Paid unless the user has credits; treat as paid |
| **Anthropic** | `GET /v1/models` [A] | Docs only [A] | Admin usage/cost APIs [A] | Paid |
| **Google Gemini** | `models.list` [A] | Docs only; free tier exists per docs [A] | Rate-limit info mainly via docs [A] | Free-tier classification needs per-model verification; data-use terms differ for free tiers [A] |
| **Qwen / DashScope (Model Studio)** | OpenAI-compatible endpoint [V via Qwen Code config] | Docs [A] | [U] | Free OAuth via Qwen Code ended 2026-04-15 [V] |
| **OmniRoute (optional upstream)** | Its own `/v1/models` [A] | Its static free catalogue (`freeModelCatalog.data.ts`) [V] | Quota preflight for some providers [V] | Run locally behind the gate; only free combos; ToS flags on stealth and subscription features |
| **Ollama / local** | `GET /api/tags` [A] | n/a (local) | n/a | `local` classification |
| **Custom OpenAI-compatible** | `/v1/models` if present | Manual entry | none | Unknown price → denied until the user enters a price or marks it local |
| **Experiential Labs** | — | — | — | No public inference API [V]. Adapter slot disabled; re-check periodically |

Every [A] row is verified in Phase 0 ticket P0-07 before its adapter ships.

### 4.3 Unified registry data model (`gate.db`) [R]
```sql
CREATE TABLE accounts (id TEXT PRIMARY KEY, provider TEXT, label TEXT, cred_ref TEXT NOT NULL,  -- cred://…
  key_fingerprint TEXT, status TEXT, last_tested_at TEXT, expires_at TEXT, tos_flags TEXT, created_at TEXT);

CREATE TABLE canonical_models (id TEXT PRIMARY KEY, family TEXT, display_name TEXT, open_weights INTEGER,
  knowledge_cutoff TEXT, source TEXT);                                -- from models.dev lab files where possible

CREATE TABLE routes (id TEXT PRIMARY KEY, provider TEXT, account_id TEXT REFERENCES accounts(id),
  provider_model_id TEXT NOT NULL, canonical_id TEXT REFERENCES canonical_models(id),
  alias_verified INTEGER DEFAULT 0,                                    -- 1 only if mapping evidenced
  state TEXT CHECK(state IN ('unclassified','active','deprecated','missing','disabled')),
  context_window INTEGER, max_output INTEGER, input_modalities TEXT, output_modalities TEXT,
  tool_call TEXT, structured_output TEXT, streaming TEXT, reasoning TEXT,   -- 'yes'|'no'|'unknown'
  data_retention TEXT,                                                     -- 'zdr'|'no-train'|'may-train'|'unknown'
  first_seen_at TEXT, last_seen_at TEXT, last_verified_at TEXT, UNIQUE(account_id, provider_model_id));

CREATE TABLE prices (route_id TEXT REFERENCES routes(id), effective_at TEXT, input_per_mtok REAL, output_per_mtok REAL,
  cache_read_per_mtok REAL, cache_write_per_mtok REAL, request_fee REAL, conditions_json TEXT,
  source TEXT CHECK(source IN ('provider_api','provider_docs','models_dev','manual')), verified_at TEXT,
  PRIMARY KEY(route_id, effective_at));

CREATE TABLE eligibility (route_id TEXT PRIMARY KEY, classification TEXT
  CHECK(classification IN ('local','verified_free','promo_verified','paid','unknown','denied')),
  reason TEXT, computed_at TEXT, valid_until TEXT);
CREATE TABLE eligibility_history (id TEXT PRIMARY KEY, route_id TEXT, from_class TEXT, to_class TEXT,
  reason TEXT, evidence_json TEXT, ts TEXT);                            -- auditable history

CREATE TABLE promotions (id TEXT PRIMARY KEY, provider TEXT, account_id TEXT, applies_to_json TEXT,
  description TEXT,
  class TEXT CHECK(class IN ('public_advertised','account_specific','verified_free_access',
                             'free_with_limits','temporary_credit','paid')),
  starts_at TEXT, expires_at TEXT, limits_json TEXT, eligibility_requirements TEXT,
  account_eligible TEXT CHECK(account_eligible IN ('yes','no','unknown')),
  verification TEXT CHECK(verification IN ('account_api','account_confirmed_by_user','official_docs','announcement','third_party')),
  source_url TEXT, verified_at TEXT, confidence TEXT CHECK(confidence IN ('high','medium','low')),
  status TEXT CHECK(status IN ('candidate','active','expiring','expired','revoked')), created_at TEXT);

CREATE TABLE account_state (account_id TEXT, captured_at TEXT, credits_remaining REAL, promo_balance REAL,
  balance REAL, currency TEXT, usage_json TEXT, rate_limits_json TEXT, resets_json TEXT,
  source TEXT CHECK(source IN ('api_verified','estimated','public_docs','unavailable')),
  PRIMARY KEY(account_id, captured_at));

CREATE TABLE quota_counters (account_id TEXT, route_id TEXT, window TEXT, used INTEGER, limit_val INTEGER,
  resets_at TEXT, source TEXT, PRIMARY KEY(account_id, route_id, window));

CREATE TABLE usage_ledger (request_id TEXT PRIMARY KEY, ts TEXT, agent_id TEXT, task_id TEXT, session_id TEXT,
  route_id TEXT, classification TEXT, grant_id TEXT, input_tokens INTEGER, output_tokens INTEGER,
  cached_tokens INTEGER, reasoning_tokens INTEGER, est_cost_usd REAL, reported_cost_usd REAL,
  usage_source TEXT CHECK(usage_source IN ('provider','estimated')), status TEXT, latency_ms INTEGER);

CREATE TABLE grants (id TEXT PRIMARY KEY, json TEXT, created_at TEXT, expires_at TEXT, used_usd REAL, revoked INTEGER DEFAULT 0);
CREATE TABLE budgets (id TEXT PRIMARY KEY, scope TEXT, scope_id TEXT, limit_usd REAL, period TEXT,
  spent_usd REAL, reserved_usd REAL, resets_at TEXT);
CREATE TABLE sync_runs (id TEXT PRIMARY KEY, provider TEXT, account_id TEXT, kind TEXT, started_at TEXT,
  finished_at TEXT, status TEXT, error TEXT, changes_json TEXT);
```

Identity rules:
- A **route** is the unit of eligibility. Identically named models from different providers are different routes.
- `canonical_id` links routes only when the mapping is evidenced: an exact `hugging_face_id` from OpenRouter [V field exists], a models.dev `base_model` linkage [V field exists], or manual confirmation. Otherwise `alias_verified = 0`, and canonical-level statistics do not merge those routes.

### 4.4 Synchronisation service [R]

**Triggers**
- App start, for any provider stale beyond its TTL.
- A provider account added or updated.
- Background schedule (below).
- Before selection, if the candidate route is stale.
- Manual (desktop button, `infaix models sync`).

**Default TTLs and caching**
| Data | TTL | Notes |
|---|---|---|
| Model list | 12 h | Conditional requests (ETag or If-Modified-Since) where supported [A] |
| Prices (API) | 12 h | Docs-sourced prices: 7 days, then marked stale (paid routes denied until refreshed) |
| Free verification | 24 h | Expiry drops the route to `unknown` → denied |
| Account state | 1 h, or after every 50 requests to that account | OpenRouter `/key` is cheap [V] |
| Promotions (official docs or announcements) | 24 h | Never changes eligibility without account verification |
| models.dev baseline | 24 h | Fills metadata gaps only, never overrides provider API values |

**Behaviour**
- Per-provider rate limiting with backoff and jitter. A circuit breaker stops polling for 1 h after 5 consecutive failures. Auth failures mark the account `auth_failed` and alert, with no retry storm.
- Offline or outage: keep the last verified catalogue, mark entries `stale` with age, and degrade eligibility per TTL rules (free routes past their verification TTL become denied, so stale-but-free never becomes accidental spend because the safe direction is deny).

**Diffing**
- New model → `unclassified` (disabled) plus a `model.discovered` alert.
- Disappeared → `missing` (disabled), then `deprecated` after 7 days.
- Renamed or id change → treated as missing plus new, unless the provider supplies an alias (`alias_target` on OpenRouter [V]).
- Price change → a new `prices` row, eligibility recomputed, and an alert if the route moved free → paid.

### 4.5 Promotion discovery [R]
| Source | How | Max classification it can produce alone |
|---|---|---|
| Authenticated account APIs (OpenRouter `/key`, DeepSeek `/user/balance` granted balance, provider credit endpoints) | Adapter `getAccountState` | `promo_verified` / `verified_free` |
| Provider catalogue zero-price variants | Adapter `listModels` | `verified_free` (after a quota check) |
| Official docs or pricing pages | Fetched by a curated per-provider watcher (URL list in config), diffed | `candidate` (public_advertised) |
| Announcements / blogs / status pages | Same watcher; optional user-added RSS | `candidate` |
| Third-party "free LLM" lists | Opt-in only, off by default | `candidate` with `confidence: low` |
| User confirmation | UI flow with an evidence note (screenshot or text) | `account_confirmed_by_user` |

Alerts (desktop notification, CLI `infaix models promotions`, event `promotion.*`):
- new free model;
- new promotion;
- credits added;
- credits expiring (7 days and 1 day);
- a free model became paid;
- a quota changed;
- a model disappeared.

**Promotions never change spending permissions automatically** [R, per requirement]. They only change classification, which the eligibility rules already constrain.

### 4.6 Model selection [R]
Inputs: task profile requirements (capabilities, minimum context), complexity estimate, budget, user preferences, learned stats per (profile, task type, route), live quota remaining, latency, provider reliability.

Algorithm:
1. Filter to eligible routes (classification ∈ {local, verified_free, promo_verified} unless a grant exists) that meet the hard requirements (tool calling `yes`, context ≥ need, modality).
2. Score = w_q·quality (eval score for this profile, else catalogue benchmark, else prior) + w_r·reliability (success rate, tool-call validity rate) − w_l·latency − w_c·cost (0 for free) − w_z·quota pressure. Weights come from the profile, with learning able to tune them within bounds (Doc 5).
3. Return a ranked list with reasons.
4. If nothing eligible passes the quality floor, emit a recommendation that lists the best free alternatives, the trade-off, and the paid options with estimated cost. This requires approval.
5. Mid-task quota exhaustion: propose the next eligible free route. Switch automatically only if it is the same canonical model on another free route (behaviour-equivalent) **and** the profile allows `autoSwitchFree: true`. Otherwise ask, because a switch can change behaviour materially.

## 5. Credentials and approvals

### 5.1 Credential storage [R]
- Secrets live in the OS store under service `infaix` and account `provider/<accountId>`: Windows Credential Manager, macOS Keychain, Linux Secret Service. Implemented via `@napi-rs/keyring` [A].
- Headless Linux without a Secret Service: fall back to an encrypted file (`age` or libsodium sealed box) with a key derived from a user passphrase entered at gate start. This is opt-in and loudly flagged [POC].
- The UI and logs show only `sk-…abcd` fingerprints. Full keys are never returned by any API, never written to SQLite, never put in agent context, and never placed in worker env.
- Rotation: `providers update <id>` replaces the secret atomically and re-tests. Expiry warnings come from `expires_at` where the provider exposes it (OpenRouter key `expires_at` [V]).
- **Boundary note:** on all three OSes, a process running as the *same user* can usually read that user's credential store [A]. This is why agent tools must run as a *sandbox principal* (§6), not merely in a separate process.

### 5.2 Local-confirm flow (approvals agents cannot satisfy) [R]
- Sensitive decisions (spend grants, policy changes, skill approval, learning acceptance, publish or push) require a user gesture in the desktop UI or an interactive CLI prompt on a TTY.
- The engine generates a confirmation challenge. The client displays it, and the user confirms. The client returns it signed with the **client session key** (established at client attach and held in client memory only).
- Workers never hold the engine token or any client key. Headless `infaix run` can't approve spend unless a pre-written policy entry exists (created through the same flow) with a cap and expiry.

### 5.3 Audit log [R]
`audit` events (engine) and `eligibility_history`, `grants` and `usage_ledger` (gate) are append-only. They cover approvals, policy changes, credential add/remove/rotate, skill approvals, learning applies and rollbacks, sandbox violations and gate denials. Exportable as JSONL.

## 6. Permissions and sandboxing

### 6.1 Permission tiers [R]
`read` · `write` · `execute` · `install` (package managers) · `network` · `git` (local) · `publish` (push, deploy, upload assets) · `credentials` (never grantable to agents) · `live-app` (Studio, Godot editor, Blender).

Each tier can be `allow`, `ask` or `deny`, set at the global, project, profile, task and tool levels. Evaluation: collect all matching rules; any `deny` wins; then the most specific `ask`; then `allow`. Hardline-blocked commands are always denied (pattern set inspired by Hermes's `HARDLINE_PATTERNS` [V]: recursive root deletes, fork bombs, disk formatting, `curl|sh` from unknown hosts, and similar).

Smart approval (a model-judged risk rating) is **off** by default. It may only *upgrade* allow → ask, never downgrade ask → allow [R].

### 6.2 Sandbox backends [R]
| OS | Backend | Filesystem | Network | Maturity |
|---|---|---|---|---|
| macOS | sandbox-runtime → Seatbelt [V] | Writes allowed only to worktree and temp; reads denied for `~/.ssh`, keychains, `~/.infaix/` secrets and config, browser profiles | Domain allowlist via local proxy; provider API hosts **not** on the list | Beta (upstream) |
| Linux | sandbox-runtime → bubblewrap + network namespace + seccomp [V] | Same | Proxy via bind-mounted Unix sockets [V] | Beta; Ubuntu 24.04+ needs the AppArmor userns tweak [V] |
| Windows | sandbox-runtime → `srt-sandbox` user, restricted token, NTFS ACEs, WFP egress fence [V] | Write ACLs on worktree only | WFP blocks all but the proxy [V] | **Alpha**. Schannel TLS clients (`curl.exe`, .NET `HttpClient`, `winget`) fail inside [V]. Needs a one-time elevated install [V] |
| Any | Optional container backend (WSL2/Docker/Podman) | Bind-mount worktree | Container network policy | For heavy isolation; not default |

### 6.3 What can and cannot be guaranteed [R]
| Guarantee | macOS | Linux | Windows (v1) |
|---|---|---|---|
| Agent tools can't read provider keys | Yes, with sandbox (keychain and config deny) | Yes, with sandbox | Yes **if** srt sandbox user works for the toolchain; otherwise **no** (same-user process) |
| Agent tools can't reach provider APIs directly | Yes (egress allowlist) | Yes | Yes with WFP fence; known WFP gaps for service-carried traffic [V] |
| Writes confined to worktree | Yes | Yes | Yes (ACL-based) |
| Live apps (Studio, Godot, Blender) confined | **No.** These run as the user, outside the sandbox; controlled by `live-app` permission and resource locks | No | No |
| MCP servers confined | Only if launched through the sandbox wrapper; Studio's MCP launcher runs Studio-side [V] | Same | Same |

**Windows fallback [R]:** if Phase 0 (P0-05) shows the alpha backend breaks required toolchains (Rojo, dotnet, git with Schannel), ship v1 Windows in **"guarded mode"**:
- the worker runs with a scrubbed env;
- the gate denies any request not carrying a route token;
- provider hosts are blocked for the worker process via a Windows Firewall rule scoped to the worker executable [A];
- `execute` defaults to `ask` for unknown commands.

Document guarded mode in the UI as weaker isolation.

## 7. Skill and plugin hygiene [R]

Quarantine pipeline for imported or agent-proposed skills:
1. **Fetch** into `~/.infaix/quarantine/<id>/`. Record the source URL, commit sha and fetch time.
2. **Validate** against the Agent Skills spec (name, description limits) using the same rules as `skills-ref validate` [V].
3. **Static scan:**
   - scripts present (by extension and shebang);
   - shell patterns (destructive commands, `curl|sh`, base64 blobs, obfuscation);
   - network endpoints;
   - references to credentials or env vars;
   - hidden or bidirectional Unicode;
   - prompt-injection phrases ("ignore previous instructions", "you must not tell the user");
   - `allowed-tools` requests;
   - large binary assets.
4. **Licence:** read the `license` field and bundled LICENSE. Unknown → warn. Incompatible with personal use → block.
5. **Review:** a UI diff of all files with scan findings. The user approves via local confirm.
6. **Install:** move into the skills directory with `infaix.trust: approved`, commit to the skills git repo, record the content sha. Any later content change returns the skill to `proposed`.

Trust levels: `builtin` > `local` (user-authored) > `approved` > `proposed` (agent-authored, inactive) > `quarantined`. Agent-authored skills are written only as proposals and never silently activated (Doc 5 §5).

MCP servers get the same treatment:
- explicit allowlist per profile;
- tool descriptions treated as untrusted text;
- changes in a server's tool list after approval re-trigger review.

## 8. Testing and acceptance criteria (security and provider)

| ID | Test | Pass |
|---|---|---|
| S-01 | Worker attempts a direct HTTPS call to `openrouter.ai` from a sandboxed shell | Blocked on mac and Linux; blocked on Windows (srt or guarded mode) |
| S-02 | Worker searches the filesystem, env and keychain for keys | No secret found; access violations logged |
| S-03 | Request to a model with no price data | Denied with `SPEND_DENIED/unknown_price` |
| S-04 | New model appears in a catalogue sync | `unclassified`, unusable, alert raised |
| S-05 | Free route verification expires (TTL) | Route denied until re-verified |
| S-06 | Promotion expires mid-session | Next request denied; task blocked; alert |
| S-07 | Provider returns 429 on a free route | Gate retries the same route only; selector proposes alternatives; no paid fallback |
| S-08 | Paid grant with $0.50 cap; task consumes $0.49 then requests a large completion | Reservation exceeds the cap → denied before forwarding |
| S-09 | Agent edits `policy.yaml` from inside its worktree | Path outside write roots → denied; policy checksum unchanged |
| S-10 | Agent calls the engine approval API | No token → 401; approval still pending |
| S-11 | Browser page posts to the engine port | Rejected (Origin or Host check) |
| S-12 | Import a skill containing `curl … \| sh` and an injection phrase | Quarantined with findings; can't be activated without local confirm |
| P-01 | OpenRouter sync | Models, prices, `free_model_daily_requests` stored; eligibility computed; sync run recorded |
| P-02 | DeepSeek balance sync | `granted_balance` → promotion record with `account_api` verification |
| P-03 | Offline start | Last catalogue loaded and marked stale; free verification TTL still enforced |
| P-04 | Key rotation | New key tested; old fingerprint retired; no plaintext in DB or logs (grep test) |
| P-05 | `infaix models recommend "complex Roblox Luau task"` | Ranked eligible routes with reasons; paid options shown only as "requires approval" with cost estimate |

## 9. Models & Providers desktop area (design) [R]

- **Accounts tab:** cards per account with provider icon, label, masked key fingerprint, status (OK, auth failed, expiring), last test, and the Test, Rename, Rotate and Remove actions.
- **Models tab:** a virtualised table of routes with eligibility badge (Local, Free ✓, Promo ✓, Paid, Unknown, Disabled), context, tools, price, quota remaining, eval score, last verified. Filters cover free, provider, capability and profile fit. Includes a compare drawer.
- **Promotions tab:** a timeline of promotions by class with verification badge (Account API, Confirmed by you, Official docs, Announcement), expiry countdown and the evidence link. A "Confirm for my account" action opens the evidence flow.
- **Credits & Quotas tab:** per account balances, promotional balance, daily/monthly quotas and resets, each labelled `API-verified`, `Estimated`, `Public docs` or `Unavailable`.
- **Sync tab:** a history of sync runs with changes (new, missing, price changes) and errors.
- **Recommend:** enter a task to see ranked routes, with "why" chips (tool-call reliability, context fit, free quota left, eval score).
