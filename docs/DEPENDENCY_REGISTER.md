# InfaixCode — Dependency Register

Date: 2026-12-07 · Versions and licences read from the npm registry on this date (`npm view`). "Status" says what Phase 0 must still prove.

Pin policy (OD-13): runtime-critical packages are pinned **exactly**; dev tooling may use caret ranges; any upgrade of a runtime-critical package must pass the runtime contract suite and the security suite before merge (Doc 6 cross-cutting rule 4).

## 1. Toolchain (machine prerequisites)

| ID | Tool | Required for | This machine | Action |
|---|---|---|---|---|
| T-01 | Node.js 24 LTS ("Krypton") | everything | **24.19.0** installed | Pin `.nvmrc` = 24, `engines.node` = `>=24.11 <25` (proposal) |
| T-02 | pnpm (via Corepack) | monorepo | **missing** | `corepack enable` then pin `packageManager` in root `package.json` |
| T-03 | git | worktrees, integrator | **2.54.0** installed | set `core.longpaths=true` on Windows |
| T-04 | Rust stable + Cargo | Tauri 2 shell, Rust CLI, optional Job Object helper | **1.100.1** installed | already present on this machine |
| T-05 | MSVC Build Tools (Windows) / Xcode CLT (macOS) / build-essential + WebKitGTK (Linux) | Tauri, any native module without a prebuild | not checked | install before P0-04 |
| T-06 | Ollama + one small tool-calling model | free local model for spikes and CI fixtures | not checked | install before P0-01 |
| T-07 | bubblewrap, socat (Linux); AppArmor userns tweak on Ubuntu 24.04+ | sandbox-runtime on Linux | n/a (Windows host) | CI image + P0-03 |
| T-08 | Roblox Studio + Rojo, Godot 4 .NET, Blender | domain POCs P0-10/P0-11 | not checked | only when those spikes run |

## 2. Runtime dependencies

| ID | Package | Version (2026-12-07) | Licence | Node engines | Used by | Native? | Status / Phase 0 check |
|---|---|---|---|---|---|---|---|
| D-01 | `@earendil-works/pi-coding-agent` | **1.8.0** | MIT | ≥22.19 | `packages/runtime`, `apps/worker` | no | **POC P0-01.** Docs cite 1.5.2; four minors in 5 weeks. API names confirmed in 1.8.0 docs (`createAgentSession`, `prompt/steer/followUp/abort`, `subscribe`, `dispose`, `tool_call` block, `before_agent_start`, `before_provider_request`, `registerProvider`) |
| D-02 | `@earendil-works/pi-ai` | 1.8.0 | MIT | ≥22.19 | contingency provider layer | no | Evaluate only if P0-01 fails |
| D-03 | `@earendil-works/pi-agent-core` | 1.8.0 | MIT | ≥22.19 | transitive via D-01 | no | — |
| D-04 | `@earendil-works/pi-tui` | 1.8.0 | MIT | ≥22.19 | `apps/cli` | no | **POC P0-08** |
| D-05 | `ink` (fallback) | 8.0.0 | MIT | ≥22 | `apps/cli` fallback | no | P0-08 comparison |
| D-06 | `@anthropic-ai/sandbox-runtime` | **0.0.83** | Apache-2.0 | ≥22.12 | `packages/security` | uses OS tools | **POC P0-03, P0-05.** Pre-1.0. Repo is now `github.com/anthropics/sandbox-runtime` (docs cite the old org). Windows backend: srt-sandbox user, WFP, ACEs; one-time elevated install |
| D-07 | `node:sqlite` (built-in) | SQLite 3.53.3 in Node 24.19.0 | MIT (Node) | built-in | `packages/store`, gate | no | **FTS5 verified on Windows during the audit.** Confirm macOS/Linux, WAL with 3 writers (P0-06) |
| D-08 | `better-sqlite3` (fallback) | 13.2.0 | MIT | ≥22 | fallback for D-07 | **yes** | Only if D-07 fails P0-06 |
| D-09 | `@napi-rs/keyring` | 2.1.2 | MIT | ≥10 | `packages/platform` (gate only) | yes (prebuilt) | **POC:** headless Linux without Secret Service → encrypted-file fallback (Doc 4 §5.1) |
| D-10 | `node-pty` | 1.1.0 | MIT | — | engine terminals (Phase 2) | yes (ships `prebuilds/`) | Verify prebuild loads inside the bundled Node runtime (P0-04) |
| D-11 | `hono` | 4.13.23 | MIT | ≥16.9 | engine API, gate | no | Verify SSE helper + `Last-Event-ID` handling (P0-09) |
| D-12 | `@hono/node-server` | (pin at P1-01) | MIT | — | engine, gate | no | — |
| D-13 | `zod` | 4.6.7 | MIT | — | `packages/contracts` | no | Choose OpenAPI generator compatible with Zod 4 (see D-14) |
| D-14 | Zod→OpenAPI generator (e.g. `@hono/zod-openapi` or `zod-openapi`) | evaluate | MIT (expected) | — | contracts, client codegen | no | **Evaluate** Zod 4 compatibility at P1-02 |
| D-15 | `@parcel/watcher` | 2.6.0 | MIT | ≥10 | git/file watcher (Phase 6) | yes (prebuilt) | Defer; `[A]` in Doc 1 |
| D-16 | `@tauri-apps/cli` / `@tauri-apps/api` | 2.13.0 | Apache-2.0 OR MIT | ≥10 | `apps/desktop` | Rust | **POC P0-04** (sidecar launch, single instance, NSIS replacement issue #15134) |
| D-17 | React, Tailwind, shadcn/ui, TanStack Query, Zustand, xterm.js | pin at P2-03 | MIT | — | `apps/desktop`, `packages/ui` | no | Phase 2 |
| D-18 | models.dev `api.json` (data) | runtime fetch | **unknown** | — | gate registry baseline | — | Licence check; never redistribute until confirmed (ADR-014) |
| D-19 | Roblox Studio built-in MCP | Studio-bundled | n/a | — | `roblox-studio` profile | — | P0-10 (Windows) |
| D-20 | Godot MCP candidate | evaluate | Apache-2.0 / some PolyForm Shield deps (IvanMurzak) | — | `godot` profile | — | P0-11; self-host only |
| D-21 | **Windows Job Object helper** | **not chosen** | — | — | `packages/platform` | yes | **Gap found by audit.** Options: N-API addon, tiny Rust launcher, or `taskkill /T /F` fallback (OD-11) |
| D-22 | ULID generator (e.g. `ulid`) | pin at P1-02 | MIT (expected) | — | contracts (event ids) | no | — |
| D-23 | YAML parser (e.g. `yaml`) | pin at P3-01 | ISC (expected) | — | profiles, skills, notes | no | — |
| D-24 | OmniRoute (optional upstream behind gate) | — | MIT | — | optional | — | Not in v1 |
| D-25 | `ratatui` | **0.30.2** | MIT | — | `apps/cli-rs` TUI | no | exact pin; OD-24 |
| D-26 | `crossterm` | **0.29.0** | MIT | — | `apps/cli-rs` TUI | no | exact pin |
| D-27 | `ureq` | **3.6.0** | MIT/Apache-2.0 | — | `apps/cli-rs` HTTP | no | exact pin; `json` feature |
| D-28 | `serde` / `serde_json` | **1.0.230** / **1.0.157** | MIT/Apache-2.0 | — | `apps/cli-rs`, `apps/desktop` | no | exact pin |
| D-29 | `tauri` | **2.13.1** | Apache-2.0 OR MIT | — | `apps/desktop` | yes (WebView2) | exact pin; `tray-icon` feature |
| D-30 | `tauri-plugin-single-instance` | **2.3.7** | Apache-2.0 OR MIT | — | `apps/desktop` | no | exact pin |
| D-31 | `gpui` / `gpui_platform` | **0.3.0** | Apache-2.0 | — | `apps/desktop-gpui`, NA-01 spike | yes (D3D11) | exact pin; pre-1.0 |
| D-32 | `unicode-segmentation` | **1.14.0** | MIT OR Apache-2.0 | — | GPUI text input | no | exact pin |
| D-33 | `ropey` | **1.6.1** | MIT | — | Dev editor buffer | no | exact pin; stable line, not the 2.0 beta |
| D-34 | `portable-pty` | **0.9.0** | MIT | — | Dev user terminal | yes (ConPTY) | exact pin |

## 3. Development dependencies

| ID | Package | Version | Licence | Purpose |
|---|---|---|---|---|
| D-35 | `embed-resource` | **3.0.12** | MIT | Build only, Windows only: puts the app icon into the desktop program. GPUI already builds with this version |
| D-36 | `windows-sys` | **0.61.2** | MIT/Apache-2.0 | Windows only: the calls for the command sandbox in the Rust CLI. crossterm already builds with this version |
| D-37 | NSIS | **3.11** | zlib | Build only: makes the Windows installer. Its small stub is inside the installer, which the licence allows |
| D-39 | `cpal` | **0.18.2** | Apache-2.0 | Desktop: reads the microphone for voice input |
| D-40 | `libloading` | **0.8.9** | ISC | Desktop: loads the speech engine, only from its own folder and only in the helper process |
| D-41 | transcribe.cpp | **0.6.0** | MIT | The speech engine (the one Handy uses). Not in the installer: downloaded on request (18 MB on Windows), pinned by SHA-256 in `apps/engine/src/voice.ts` |
| D-42 | Speech models | pinned commits | Parakeet CC-BY-4.0, Whisper MIT / Apache-2.0, Moonshine MIT | Downloaded on request from Hugging Face (`handy-computer`), pinned by commit and SHA-256 |
| D-43 | LiteLLM price list | not pinned, it is data | MIT | Fetched at most daily while Stats is used. Only model names and prices are kept, each checked to be a number |
| D-38 | Node.js `node.exe` | **24.19.0** | MIT and others, see `packaging/licenses/node.txt` | Shipped in the Windows installer, pinned by SHA-256 in `packaging/node.json`. Raise it when Node publishes a security release |
| DV-01 | `typescript` | pin at P1-01 | Apache-2.0 | strict ESM |
| DV-02 | `turbo` | 2.11.14 | MIT | task runner |
| DV-03 | `vitest` | 5.1.2 | MIT | unit / contract / integration (engines `^22.12 \|\| ^24`) |
| DV-04 | `dependency-cruiser` | 18.9.0 | MIT | package-direction rules (Doc 3 §1.1) |
| DV-05 | `@playwright/test` | pin at P2-04 | Apache-2.0 | desktop web-build smoke |
| DV-06 | ESLint or Biome | decide at P1-01 | MIT | lint + format |
| DV-07 | `tsx` or `tsup`/`esbuild` | decide at P1-01 | MIT | run/bundle engine, gate, worker into the Node payload |
| DV-08 | `promptfoo` (optional) | — | MIT | evals |

## 4. Considered and rejected (record, do not re-add without an ADR)

| Package / project | Reason | ADR |
|---|---|---|
| DeepSeek Harness (dsh) | Developer preview, breaking changes announced; kernel coupling | ADR-003 |
| Qwen Code core | Heavy Gemini CLI fork | ADR-002/004 |
| Hermes Agent | Python runtime | ADR-004 |
| LiteLLM / Bifrost as the gate | Enterprise-only budgets / second runtime | ADR-005 |
| `keytar` | Archived; replaced by `@napi-rs/keyring` | Doc 2 §6 |
| Roblox `studio-rust-mcp-server` | No longer developed; superseded by built-in MCP | Doc 2 §6 |
| Vector stores (`sqlite-vec` etc.) | Not until recall@5 < 0.8 | ADR-017 |
| OpenTUI | Zig core, Bun-centred tooling, packaging risk | ADR-011 |
