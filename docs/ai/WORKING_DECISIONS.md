# WORKING DECISIONS (assumptions, not approvals)

These are the audit's recommended options from `docs/OPEN_DECISIONS.md`. Agents **may build on them** so work is not blocked, but must label dependent code/notes with the ID (`// assumes OD-03`) so it is cheap to change. Cedric can overturn any row; when he does, update this file and `OPEN_DECISIONS.md` (single writer).

| ID | Assumption agents may use | Status in OPEN_DECISIONS |
|---|---|---|
| D7-NODE | Node 24.x, `.nvmrc` = 24 | recommended |
| ADR-007 | `node:sqlite` (FTS5 verified on Windows only) | recommended |
| OD-01 | Architecture treated as Accepted (v2) | recommended |
| OD-02 | Docs will move to `docs/architecture/`; reference docs by file name + section, not by path, so the move is harmless | recommended |
| OD-03 | `packages/platform` exposes config/data/run/cache roots per OS, `INFAIX_HOME` override; docs use logical names (`<data>/infaix.db`); vault at `~/InfaixBrain` | recommended |
| OD-04 | v1 profiles = `general`, `coder`, `roblox-studio` | recommended |
| OD-05 | Profile YAML values are presets compiled to allow/ask/deny + scope; tier key `live-app` (alias `liveApps`) | recommended |
| OD-06 | Phase 1 gate: `local` + `verified_free` end to end; `paid_approved` exists but only test fixtures can create grants until P2-06 | recommended |
| OD-07 | Gate inbound = OpenAI Chat Completions only in v1 | recommended |
| OD-08 | MCP servers run in the engine; workers see MCP tools via `ToolHost`; no `mcpServers` in `CreateSessionOptions` | recommended |
| OD-09 | Worker excludes all Pi built-in tools; all tools go through `ToolHost`; file tools enforce worktree root + `pathScope` with realpath/symlink checks | recommended |
| OD-10 | One retry layer (gate); Pi retries off; adapter injects `Idempotency-Key`; compaction is a metered request | recommended |
| OD-13 | Exact pins (no `^`) for Pi, sandbox-runtime, keyring, node-pty; caret ok for dev tooling | recommended |
| OD-14 | Phase 0 includes P0-13…P0-16 | recommended |
| OD-26 | GPUI desktop client on the Node engine | decided (Cedric 2026-12-21; OD-28) |
| OD-28 | Rust desktop, separate terminal client, Node core until a later rewrite | decided |

## Still open — do NOT assume, do NOT build on

OD-11 (Windows process-tree cleanup mechanism) · OD-12 (baseline commit/remote) · ADR-002, 005, 006, 008, 010, 011, 019 (POC-gated; `PHASE_0_VALIDATION.md`) · D7-GODOT · D7-LEARN · ADR-014-L.

Until a spike settles a POC-gated ADR, spike code may use the ADR's default, but nothing outside `spikes/` may depend on it.

## Final decisions (never reopen without a new ADR)

ADR-001 own engine · 003 DSH reference only · 004 Hermes/Qwen references · 009 worker per agent · 012 deterministic scheduler, no peer messaging, worktree per writer, sequential integrator · 013 free-first deny-by-default · 014 models.dev baseline (licence open) · 015 Agent Skills spec · 016 bounded learning auto-apply · 017 no vector store in v1 · 018 Experiential Labs excluded.
