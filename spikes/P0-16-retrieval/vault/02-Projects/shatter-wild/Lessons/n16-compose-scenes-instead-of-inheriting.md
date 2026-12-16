---
id: mem_01JF8Z00000000000000000016
type: decision
scope: project
project: shatter-wild
title: Compose scenes instead of inheriting
tags: [godot, architecture, decision]
status: active
source: user
verified_at: 2026-07-04
review_after: 2026-10-02
confidence: high
---
Enemies and pickups are small scenes composed from reusable component scenes with exported NodePath properties. Deep inheritance trees were abandoned.