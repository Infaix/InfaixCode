---
id: mem_01JF8Z00000000000000000001
type: lesson
scope: project
project: planet-0
profile: roblox-studio
title: Rojo sync must run before Studio playtests
tags: [roblox, rojo, testing]
status: active
source: user
verified_at: 2026-11-20
review_after: 2027-02-18
confidence: high
---
When editing scripts in Planet 0, start `rojo serve` before starting a Studio playtest; otherwise Studio runs stale code. Verified by the failing playtest in a session.