---
id: mem_01JF8Z00000000000000000011
type: episode
scope: project
project: planet-0
profile: roblox-studio
title: Session: fixed the inventory duplication exploit
tags: [roblox, exploit, inventory]
status: active
source: user
verified_at: 2026-11-12
review_after: 2027-02-10
confidence: high
---
Players could duplicate items by spamming the trade confirmation. Moved the item grant into a single server transaction guarded by a per-player debounce. Added a regression test.