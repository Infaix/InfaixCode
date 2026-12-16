---
id: mem_01JF8Z00000000000000000022
type: bug
scope: project
project: shatter-wild
title: Autoload order matters during startup
tags: [godot, autoload, startup]
status: active
source: user
verified_at: 2026-08-02
review_after: 2026-10-31
confidence: high
---
An autoload that reads another autoload in _init fails because the other is not registered yet. Read it in _ready and keep the autoload list ordered by dependency.