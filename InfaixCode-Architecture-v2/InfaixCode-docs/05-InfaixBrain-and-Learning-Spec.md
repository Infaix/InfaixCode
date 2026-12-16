# InfaixCode — InfaixBrain, Curator, Skills Lifecycle & Learning Specification

Date: 2026-12-07 · Tags: [V] verified · [R] decision · [A] assumption · [POC] prove first

## 1. Principles

1. **Markdown is canonical.** SQLite is a rebuildable index. Deleting `infaix.db` loses no knowledge.
2. **Small, bounded, sourced.** Every memory has provenance and scope. Retrieval is capped per task.
3. **Propose, then promote.** Agents propose; deterministic checks and (where needed) the user promote.
4. **Never delete automatically.** Archive with snapshots and an audit ledger. This adopts Hermes's curator safety model [V].
5. **Learning is measured.** Changes ship only with evidence. Only narrow, low-risk parameters auto-apply.

## 2. Vault layout

Default location `~/InfaixBrain/` (configurable). It is separate from the personal Obsidian vault, and opens cleanly in Obsidian.

```text
InfaixBrain/
├── 00-System/        Brain-Policy.md, Retrieval-Rules.md (human-readable copies of config)
├── 01-Memory/
│   ├── Inbox/        proposals awaiting promotion (machine-written)
│   ├── Global/       user preferences, conventions, cross-project lessons
│   ├── Episodes/     session summaries (one per notable session)
│   └── Decisions/    ADR-style decisions not tied to one repo
├── 02-Projects/<project>/   Architecture.md, Conventions.md, Decisions/, Bugs/, Lessons/
├── 03-Profiles/<profile>/   profile-specific lessons and gotchas
├── 05-Research/
├── 06-Workflows/
└── 07-Archive/       archived notes (never auto-deleted)
```

Skills are **not** stored in the vault. They live in `~/.infaix/skills/` (a git repo) and the project's `.infaix/skills/`, because they are executable-adjacent instructions with their own lifecycle (§5). The vault links to them with `[[skill:<name>]]` references.

## 3. Note format

```markdown
---
id: mem_01JF8Z…                 # ULID, stable
type: fact | decision | lesson | bug | convention | episode | preference | research
scope: global | project | profile
project: planet-0               # when scope=project
profile: roblox-studio          # optional
title: Rojo sync must run before Studio playtests
tags: [roblox, rojo, testing]
status: active | proposed | flagged | archived
source: session:ses_01JF… | user | import:<url> | agent:<agentId>
refs:                            # evidence; enables staleness checks
  - file: default.project.json
    commit: 3f2a91c
verified_at: 2026-12-07
review_after: 2027-03-07        # default by type (facts 90d, conventions 180d, episodes never)
confidence: high | medium | low
supersedes: [mem_01J…]          # set when a contradiction is resolved
---
When editing scripts in Planet 0, start `rojo serve` before starting a Studio playtest;
otherwise Studio runs stale code. Verified by the failing playtest in session ses_01JF….
```

Rules:
- One idea per note.
- Bodies are short (target ≤ 1,500 characters, hard cap 4,000 characters). Longer material goes in `05-Research/` and is linked.
- Writes are atomic (write to a temp file, then rename), with an OS file lock.

## 4. Memory pipeline

### 4.1 Capture (proposals)
Agents propose memories through a `memory_propose` tool, and the reflection job proposes them too. Proposals land in `01-Memory/Inbox/` with `status: proposed`.

Every write, including proposals, is scanned for:
- secrets (key patterns, tokens);
- injection or exfiltration phrasing.

A blocked write is rejected and audited. This mirrors Hermes's write-time scanning [V].

### 4.2 Reflection [R]
Triggers:
- Session end, when the session had ≥ 3 user turns or ≥ 5 tool calls.
- Every 10 user turns in long sessions. This is Hermes's default nudge interval [V], used as the starting value.
- A manual `/reflect` command.

Process (runs on a verified-free model chosen by the selector, budget $0):
1. Input: the session's user messages, final assistant messages, tool results summary, test outcomes, user corrections, and the memories retrieved during the session.
2. Output (schema-validated JSON): candidate notes with `type`, `scope`, `title`, `body`, `refs` and `confidence`; plus `contradicts: [noteId]` and `duplicates: [noteId]` hints.
3. Candidates go to the Inbox.

### 4.3 Promotion rules (deterministic first) [R]
For each proposal:
1. **Duplicate check:** FTS5 query on title, body and tags within the same scope. If a top hit has high lexical overlap (BM25 above threshold plus a trigram Jaccard ≥ 0.6), merge into the existing note: update `verified_at`, append the source. Do not create a new note.
2. **Contradiction check:** retrieve the top 5 related notes in scope, then ask a free model to judge `consistent | contradicts | unrelated` with a short reason. On `contradicts`, set both notes to `flagged` and queue a user decision showing the two notes side by side, with keep A / keep B / merge.
3. **Auto-promote** to Global, Projects or Profiles only if all of these hold:
   - not flagged;
   - `confidence ≥ medium`;
   - type ∈ {fact, bug, lesson, episode};
   - for `fact`, `bug` and `lesson`: at least one `ref` that resolves (file exists at the commit, or a test or session id exists).
4. Everything else (preferences, conventions, decisions, refless facts) waits for user review in the Brain view. One click accepts or rejects.

### 4.4 Retrieval [R]
1. **Build the query** from the task brief, project, profile, touched file paths and recent user message.
2. **Candidates:** FTS5 over `memory_fts`, filtered by `status = active` and scope (global, the current project, the current profile).
3. **Re-rank:**
   `score = bm25 · scopeWeight · recencyDecay(verified_at) · typeWeight · (1 + log(1 + useful_count))`
   where:
   - `scopeWeight`: project > profile > global;
   - `typeWeight`: conventions and decisions > lessons > facts > episodes;
   - `useful_count` comes from feedback (§6).
4. **Pack:** the top notes, up to the profile's `memory.maxTokens` (default 2,500 tokens), as a "Project knowledge" section with note ids.
5. **Log:** write to the `retrievals` table, and increment `retrieve_count` and `last_retrieved_at` for each note used.

Injection timing follows Hermes's **frozen snapshot** idea [V]. The memory package is built at session or task start and kept stable, which preserves provider prompt caches. Mid-session memory changes apply to the next session or task, unless the user explicitly refreshes.

**Vector search:** not in v1 [R]. The eval set (§7.2) includes 30 retrieval queries per project, with expected note ids. Add an embedding index (local model, `sqlite-vec` or similar) only if FTS5 recall@5 is below 0.8 on that set.

### 4.5 Session search
- `transcript_fts` indexes completed messages.
- A `session_search` tool lets agents query past sessions. Behaviour copies Hermes [V]: group by session, take the top 3, truncate around matches, and summarise with a free model before returning. This keeps context small.
- Scope is the current project by default. Cross-project search needs `global` permission.

## 5. Skills lifecycle

```text
 agent-authored ─┐                    ┌─► active (trust: local/approved)
 imported ───────┼─► proposed/quarantined ─► scan + licence + eval ─► user approve ─┤
 user-authored ──┴──────────────────────────────────────────────────► active      └─► archived (curator) ─► restore
```

- **Agent-authored skills:** after a task with ≥ 5 tool calls that succeeded and was accepted (the Hermes heuristic [V], made stricter by requiring acceptance), the agent may draft a `SKILL.md` proposal. It is stored under `~/.infaix/skills/.proposed/<name>/`. It is never active until approved [R, per requirement].
- **Evaluation before approval (when possible):** if the target profile has an eval suite, run it with and without the skill on free models. Attach the delta to the approval card.
- **Approval:** local confirm. Then commit to the skills git repo: `skill(<name>): add v1 (approved)`.
- **Versioning:** git history is the version store. `metadata.infaix.version` is incremented on each approved change. Rollback is `infaix skills rollback <name> [--to <sha>]`.
- **Usage tracking (`skill_usage`):** `use_count` (loaded into context), `view_count`, `patch_count`, timestamps, `pinned`. These are Hermes's fields [V].

## 6. Curator

Runs on idle. Hermes defaults are adopted as starting values [V]: every 168 h when idle for at least 2 h, plus `infaix curator run` on demand.

**Skills (agent-created and approved-from-agent only; builtin and user-authored are exempt unless opted in)**
- Unused for 14 days → `stale` (badge in the UI).
- Unused for 30 days → archive recommendation. **Archive happens only after user confirmation in v1** [R, stricter than Hermes].
- Pinned skills are never touched. Locked skills block all agent writes.
- An optional consolidation pass (off by default; Hermes notes 50–100 calls per sweep [V]) proposes merges as diffs needing approval.

**Memories**
- Past `review_after` → `flagged: review due`.
- **Ref staleness:** for notes with `refs`, check whether the referenced file changed since `commit` (`git log <commit>..HEAD -- <file>`). If it changed, flag `possibly outdated` and queue a re-verification task (cheap free-model check against the current file). Re-verified notes update `verified_at`.
- Notes not retrieved in 180 days and with type `episode` → archive recommendation.
- Contradictions stay flagged until resolved.

**Safety (from Hermes [V])**
- A snapshot tarball before any multi-file change (keep 3).
- An append-only ledger (`~/.infaix/curator/ledger.jsonl`) with before/after sha256 per mutation.
- Per-entry rollback.
- Purge only on explicit request.
- A run report (`REPORT.md` plus `run.json`) per curator run.

## 7. Learning system

### 7.1 Signals collected [R]
| Signal | Source |
|---|---|
| Task outcome (done, failed, cancelled), attempts | Orchestrator |
| Validation results (tests, builds, lint) | Validator |
| Diff accepted, rejected or reverted; post-merge revert within 7 days | Integrator + git watcher |
| Hand edits after agent edits (same lines changed by the user within 24 h) | Git diff analysis |
| User corrections ("no, do X") | Reflection classifier |
| Retries, tool errors, invalid tool calls | Runtime events |
| Tokens, cost, latency per request | Gate ledger |
| Explicit 👍 / 👎, `/fb "note"` | Clients |
| Memory usefulness (retrieved note referenced in the final answer, or explicitly marked useful) | Retrieval log + feedback |

### 7.2 Evaluation suites [R]
- `evals/<profile>/` holds 10–30 fixed tasks per profile. Each has fixture repos (small snapshots of Planet 0, Shatter Wild and toy projects), deterministic checks (tests pass, file contains, build succeeds) and optional rubric grading by a free model.
- Retrieval evals: queries with expected note ids per project.
- Runs on verified-free routes only, unless the user approves a paid eval budget.
- Each configuration runs 3×, and the variance is reported. A change counts as improved only if the mean improves by more than 2× the pooled standard error **and** no individual task regresses from pass to fail on 2 of 3 runs.

### 7.3 What may change automatically vs needs approval [R]
| Change | Mode | Guard |
|---|---|---|
| Model ranking weights within the eligible free pool, per profile | **Auto** | At least 20 samples per route; bounded step (±20% per week); auto-rollback if the success rate drops more than 10% over the next 20 tasks |
| Retrieval parameters (k, token budget within profile max, type weights) | **Auto** | Retrieval eval must not regress |
| Skill ranking in the index | **Auto** | Usage plus usefulness only |
| Adding a verified troubleshooting step to a profile's lessons in the Brain | Proposal (auto-promotable per §4.3 if ref-backed) | Memory rules |
| Skill content changes, new skills | **Approval** | Eval delta attached |
| Profile instructions, tool lists, validation commands | **Approval** | Eval delta attached |
| Permissions, sandbox, spend, budgets, credentials, data retention, approval rules | **Never automatic; agents cannot even propose loosening.** Proposals that *tighten* are allowed | Policy only via the local-confirm flow |

### 7.4 Proposal object
```json
{
  "id": "lp_01JF…",
  "kind": "profile-instructions",
  "target": "profiles/roblox-studio/instructions.md",
  "diff": "--- a\n+++ b\n@@ …",
  "evidence": { "signals": ["3 reverts after Studio playtest without rojo serve"], "sessions": ["ses_…"] },
  "eval": { "baseline": 0.62, "candidate": 0.74, "runs": 3, "stderr": 0.03, "regressions": [] },
  "risk": "low",
  "status": "pending"
}
```
Accepting it commits to git (`learn(roblox-studio): …`), records `profile_versions`, and makes `infaix learn rollback <id>` available.

### 7.5 Profile adaptation without RL
This is a practical, evidence-based form of the Harness-S idea. When a task fails under its profile, escalate to a sibling profile or a stronger free model. Log which variant rescued it, and turn repeated rescues into proposals. Harness-S itself trains policies with RL using sibling harnesses (seen in an earlier review session); InfaixCode keeps only the routing and rescue idea, with no training.

## 8. Acceptance criteria

| ID | Criterion |
|---|---|
| B-01 | Deleting `infaix.db` and restarting rebuilds the memory index from the vault with identical retrieval results |
| B-02 | A Planet 0 task retrieves the Rojo note above. An unrelated Shatter Wild task does not |
| B-03 | A duplicate proposal merges into the existing note instead of creating a new one |
| B-04 | A contradicting proposal flags both notes and creates a review item |
| B-05 | Changing `default.project.json` flags the referenced note as possibly outdated at the next curator run |
| B-06 | An agent-authored skill can't be loaded until approved; after approval it appears in git history and can be rolled back |
| B-07 | Curator never deletes. Archive and restore round-trip losslessly. The ledger shows sha256 before and after |
| B-08 | An auto-applied routing change that degrades success rate rolls back automatically and records why |
| B-09 | No learning path can modify `policy.yaml`, permissions, budgets or credentials (test asserts write attempts are rejected) |
| B-10 | Vault opens in Obsidian with working links. Front matter is valid YAML |
