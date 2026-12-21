# Conventions

Binding for all agents. Where the architecture docs are more specific, they win.

## Code
- TypeScript `strict`, ESM only, Node 24. No `any` without a comment. No default exports in packages. Code runs through Node type stripping (OD-18): no `enum`, `namespace`, parameter properties or decorators; `import type` for types; local imports with the `.ts` extension.
- Schemas in Zod 4 in `packages/contracts` (planned; not installed yet — hand-written validators until OD-20 is decided); ids are ULIDs; timestamps ISO 8601 UTC strings.
- Stored paths are POSIX-normalised; compare case-insensitively on Windows/macOS. All OS branches live in `packages/platform` only.
- Errors use the error codes from `contracts` (e.g. `SPEND_DENIED/unknown_price`). Fail closed in gate/security code.
- Logging goes through a redacting logger (P1-09 `redact`). Never log headers, tokens, keys or full prompts.
- No new dependency if stdlib or an existing dependency does it. Any new runtime dependency is added to `docs/DEPENDENCY_REGISTER.md` with exact version, licence and reason.

## Tests
- Run everything with `npm test` (`node --test "tests/**/*.test.ts"`). Engine-facing features get a case in `tests/e2e-harness.test.ts`, which runs real processes on an isolated `INFAIX_HOME` with the free `echo/echo` model.
- Test at the layer the ticket names. Security tests carry their Doc 04 IDs in the test name (`S-03 …`, `P-01 …`).
- Prefer fakes (`fake-runtime`) and recorded, redacted fixtures over live providers. No live paid calls, ever, in tests.
- A security fix ships with a test that fails before the fix.

## Spikes
- Folder `spikes/P0-NN-<slug>/`, own `package.json`, own `node_modules`, no imports from `apps/` or `packages/`.
- Result note `docs/spikes/P0-NN.md` from `docs/spikes/TEMPLATE.md`. State verdict per OS and exact versions. Record failures; a failed spike is a valid result.

## Git (when Cedric enables commits)
- Branch: `<ticket-id>-<slug>` (e.g. `p1-04-store`). Commit title: `<ticket-id>: <imperative summary>`.
- One ticket per branch. Never force-push, never rewrite shared history, never commit `.env`, `*.db`, keys, or unredacted fixtures.
- The architecture-doc move (OD-02) is its own rename-only commit.

## Docs
- Link documents by file name and section number (`Doc 03 §5.1`), not by path.
- Tags from the architecture set stay: `[V]` verified, `[R]` decision, `[A]` assumption, `[POC]`.
- Put new decisions in `docs/OPEN_DECISIONS.md` as `OD-xx` (next free: **OD-26**) with issue, options, recommendation, what it blocks.

## Windows notes
- Primary shells: PowerShell and Git Bash. Use short worktree roots (e.g. `C:\ix\wt\`) and `core.longpaths` for worktree spikes.
- Do not rely on symlinks without admin/dev mode; test junctions too.
