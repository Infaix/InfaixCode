---
name: roblox-development
description: Use when building Roblox experiences in Luau, including client/server scripts, RemoteEvents, DataStores, Rojo project layout and anti-exploit design.
---

# Roblox Development

## When to use

- Luau code for Roblox, Rojo or Wally projects, or Roblox Studio scripting questions.

## Procedure

1. Detect tooling: `default.project.json` (Rojo), `wally.toml` (packages), `selene.toml`/`stylua.toml` (lint/format), Aftman or Rokit toolchain files. Follow the existing folder mapping.
2. Respect the client/server boundary: `ServerScriptService` and `ServerStorage` for authority, `ReplicatedStorage` for shared modules, `StarterPlayerScripts` for client logic.
3. Never trust the client. Validate every `RemoteEvent`/`RemoteFunction` payload on the server: types, ranges, rate limits, ownership and distance checks.
4. Use `--!strict` Luau with type annotations for new modules. Organise code as ModuleScripts returning tables; keep Scripts thin.
5. DataStores: wrap calls in `pcall` with retries and backoff, use `UpdateAsync` for read-modify-write, session-lock player data, save on `PlayerRemoving` and `game:BindToClose`.
6. Performance: avoid `while true do wait()` loops; use `RunService` events or `task.wait`; disconnect connections; pool frequently created instances.
7. Use `task.spawn`/`task.defer` instead of deprecated `spawn`/`delay`.

## Validation

- `selene` and `stylua --check` pass if configured.
- If TestEZ or Jest-Lua is present, run specs (for example with `run-in-roblox` or Lune).
- Manually play-test multiplayer paths with at least two clients in Studio.
