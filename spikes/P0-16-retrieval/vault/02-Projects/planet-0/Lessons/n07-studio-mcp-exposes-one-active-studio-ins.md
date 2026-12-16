---
id: mem_01JF8Z00000000000000000007
type: fact
scope: project
project: planet-0
profile: roblox-studio
title: Studio MCP exposes one active Studio instance
tags: [roblox, mcp, studio]
status: active
source: user
verified_at: 2026-12-01
review_after: 2027-03-01
confidence: high
---
The Roblox Studio MCP server talks to a single open Studio instance. Take an exclusive lock before calling its tools so two agents do not interleave edits.