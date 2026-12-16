---
id: mem_01JF8Z00000000000000000004
type: bug
scope: project
project: planet-0
profile: roblox-studio
title: DataStore throttling when saving in a loop
tags: [roblox, datastore, persistence]
status: active
source: user
verified_at: 2026-11-05
review_after: 2027-02-03
confidence: high
---
Calling SetAsync once per player in a loop exhausts the DataStore request budget and requests are throttled with queue warnings. Use UpdateAsync, queue writes, and auto-save at most every 60 seconds plus on PlayerRemoving.