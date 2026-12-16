---
id: mem_01JF8Z00000000000000000005
type: decision
scope: project
project: planet-0
profile: roblox-studio
title: Use session locking for player data
tags: [roblox, datastore, decision]
status: active
source: user
verified_at: 2026-08-21
review_after: 2026-11-19
confidence: high
---
Player profiles are loaded with a session lock so two servers never write the same profile. Release the lock on PlayerRemoving and on BindToClose. Chosen over plain UpdateAsync merges.