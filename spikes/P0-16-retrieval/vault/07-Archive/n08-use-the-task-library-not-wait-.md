---
id: mem_01JF8Z00000000000000000008
type: bug
scope: project
project: planet-0
profile: roblox-studio
title: Use the task library, not wait()
tags: [roblox, luau, timing]
status: archived
source: user
verified_at: 2026-02-10
review_after: 2026-05-11
confidence: high
---
Legacy wait() throttles and drifts. Use task.wait, task.spawn and RunService.Heartbeat for loops.