---
id: mem_01JF8Z00000000000000000017
type: bug
scope: project
project: shatter-wild
title: CharacterBody2D tunnelling at high speed
tags: [godot, physics, collision]
status: active
source: user
verified_at: 2026-11-28
review_after: 2027-02-26
confidence: high
---
Fast projectiles and dashing players tunnel through thin walls. Cap velocity, thicken colliders, or use a ray cast along the motion path before move_and_slide.