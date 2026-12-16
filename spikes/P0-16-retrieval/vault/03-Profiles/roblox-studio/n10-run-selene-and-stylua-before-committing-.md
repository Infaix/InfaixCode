---
id: mem_01JF8Z00000000000000000010
type: convention
scope: profile
profile: roblox-studio
title: Run Selene and StyLua before committing Luau
tags: [roblox, lint, style]
status: active
source: user
verified_at: 2026-06-12
review_after: 2026-12-09
confidence: high
---
Luau code is linted with Selene and formatted with StyLua at column width 100. Run both before every commit; CI rejects unformatted files.