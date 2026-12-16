---
id: mem_01JF8Z00000000000000000015
type: bug
scope: project
project: shatter-wild
title: @onready variable is null in _init
tags: [godot, gdscript, nodes]
status: active
source: user
verified_at: 2026-10-11
review_after: 2027-01-09
confidence: medium
---
Accessing an @onready variable or a child node inside _init returns null because the scene tree is not built yet. Move the code to _ready.