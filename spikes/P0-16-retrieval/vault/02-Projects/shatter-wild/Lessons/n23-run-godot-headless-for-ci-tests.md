---
id: mem_01JF8Z00000000000000000023
type: fact
scope: project
project: shatter-wild
title: Run Godot headless for CI tests
tags: [godot, ci, testing]
status: active
source: user
verified_at: 2026-12-05
review_after: 2027-03-05
confidence: high
---
CI runs `godot --headless --path . --script res://tests/run.gd` with GUT. No display is needed. Exit code is non-zero when a test fails.