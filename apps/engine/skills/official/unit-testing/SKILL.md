---
name: unit-testing
description: Use when writing or improving unit tests with frameworks like Jest, Vitest, pytest, Go test or xUnit, including TDD, mocking boundaries and coverage gaps.
---

# Unit Testing

## When to use

- Adding tests for new or untested code, practising TDD, or fixing weak tests.

## Procedure

1. Find the existing test framework, file layout and helpers. Match naming and structure.
2. Test behaviour, not implementation: assert on outputs and observable effects of the public interface.
3. For each unit cover: the main success case, boundaries (empty, zero, max, one-off), invalid input, and each error path.
4. Arrange-Act-Assert with one behaviour per test; name tests as the expected behaviour ("returns empty list when no matches").
5. Mock only at boundaries you do not own or that are slow or non-deterministic (network, clock, filesystem, randomness). Do not mock the unit under test or simple value objects.
6. Make tests deterministic: fixed clocks and seeds, no ordering dependence, no shared mutable state between tests.
7. TDD when the behaviour is clear: write the failing test, make it pass minimally, refactor.
8. Use coverage to find untested branches, not as a target in itself.

## Validation

- New tests fail when the behaviour they cover is broken (temporarily break the code to confirm).
- The full suite passes and runs fast enough to run on every change.
