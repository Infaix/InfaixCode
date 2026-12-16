---
id: mem_01JF8Z00000000000000000006
type: lesson
scope: project
project: planet-0
profile: roblox-studio
title: Validate every RemoteEvent argument on the server
tags: [roblox, security, remotes]
status: active
source: user
verified_at: 2026-10-18
review_after: 2027-01-16
confidence: medium
---
Never trust arguments from a client RemoteEvent or RemoteFunction. Check types, ranges and ownership on the server before acting, and rate limit per player. Trade and shop remotes were the exploit surface.