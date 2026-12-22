---
name: godot-development
description: Use when building games or tools in the Godot engine (4.x), including GDScript or C# scripts, scenes and nodes, signals, resources, physics and export settings.
---

# Godot Development

## When to use

- Any work in a project with `project.godot`, `.tscn`, `.tres` or `.gd` files.

## Procedure

1. Check the engine version in `project.godot` (`config/features`). Godot 4 APIs differ heavily from 3.x (`@export`, `@onready`, typed signals, `CharacterBody2D/3D`, `Tween` created via `create_tween()`).
2. Structure by scenes: one responsibility per scene, composed by instancing. Prefer composition with child nodes over deep inheritance.
3. Communication: call down (parent calls child methods), signal up (children emit signals). Use autoload singletons sparingly for truly global services (save system, audio bus).
4. Use static typing in GDScript (`var speed: float = 200.0`, typed function signatures) for performance and editor checks.
5. Put tunable data in custom `Resource` classes (`.tres`) instead of hardcoding constants.
6. Physics in `_physics_process`, input via the Input Map (`Input.is_action_pressed`), not raw keycodes. Movement with `velocity` plus `move_and_slide()`.
7. Edit `.tscn` files textually only for small, well-understood changes; keep `uid` and resource IDs consistent. Prefer creating nodes in the editor or via script when structure is complex.
8. Avoid per-frame allocations and `get_node` lookups in hot paths; cache with `@onready`.

## Validation

- Project runs headless without script errors: `godot --headless --quit` (or `--check-only -s <script>` for individual scripts).
- If GUT or gdUnit4 is present, run its test suite.
