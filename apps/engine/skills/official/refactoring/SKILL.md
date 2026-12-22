---
name: refactoring
description: Use when restructuring existing code without changing behaviour, such as reducing technical debt, extracting functions or modules, removing duplication or decoupling components.
---

# Refactoring

## When to use

- Code is hard to change, duplicated, or mixes responsibilities, and behaviour must stay the same.

Not for adding features at the same time. Separate refactor commits from behaviour changes.

## Procedure

1. Pin current behaviour: make sure tests cover the code you will touch. If they do not, add characterisation tests first.
2. Name the smell and the target shape (for example "parsing and I/O mixed in `load()`; split into pure `parse()` and thin `load()`").
3. Change in small, mechanical steps: rename, extract, inline, move, introduce parameter object, replace conditional with polymorphism. Run tests after each step.
4. Prefer the IDE's or language server's refactoring operations for renames and moves so all references update.
5. Keep public interfaces stable, or add the new interface, migrate callers, then remove the old one.
6. Delete dead code rather than commenting it out.
7. Stop when the original smell is gone. Do not gold-plate.

## Validation

- Test suite passes with no test changes other than added characterisation tests.
- Diff contains no behaviour changes (review it with that question only).
