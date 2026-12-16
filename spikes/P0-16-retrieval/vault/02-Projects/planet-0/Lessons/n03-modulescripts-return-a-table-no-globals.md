---
id: mem_01JF8Z00000000000000000003
type: convention
scope: project
project: planet-0
profile: roblox-studio
title: ModuleScripts return a table, no globals
tags: [roblox, luau, modules]
status: active
source: user
verified_at: 2026-09-14
review_after: 2027-03-13
confidence: medium
---
Every ModuleScript returns a single table of functions. No _G or shared globals. Require shared code through ReplicatedStorage.Shared and keep server-only code under ServerScriptService.