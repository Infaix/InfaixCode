---
name: gameplay-systems
description: Use when designing engine-agnostic gameplay systems such as player controllers, combat, inventory, abilities, AI state machines, save systems and game loops.
---

# Gameplay Systems

## When to use

- Designing or implementing game mechanics where the structure matters more than a specific engine API. Pair with the engine skill for engine specifics.

## Procedure

1. Write the mechanic as rules first: inputs, state, transitions, outputs, and tuning parameters. Identify what must feel responsive (input to feedback latency).
2. Separate data from behaviour: stats, items and abilities as data assets; systems operate on that data.
3. Model behaviour with explicit state machines (or behaviour trees for complex AI). Every state defines enter, update and exit; transitions are explicit and testable.
4. Decouple systems with events (damage dealt, item picked up) rather than direct references between unrelated systems.
5. Inventory and economy: single source of truth for item ownership; operations are transactional (add, remove, move either fully succeed or do nothing).
6. Save systems: version the save format, serialise data not object graphs, migrate old versions.
7. Expose tuning values to designers; avoid magic numbers in code.
8. Multiplayer: decide authority per system up front (server-authoritative for anything competitive or economic).

## Validation

- Unit tests for rules that do not need the engine (damage formulas, inventory transactions, state transitions).
- A play-test checklist for feel: input latency, feedback clarity, edge cases (death during action, full inventory, save mid-transition).
