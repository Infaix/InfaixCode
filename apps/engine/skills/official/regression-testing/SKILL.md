---
name: regression-testing
description: Use when a bug has been fixed or behaviour must be locked down, adding regression tests, snapshot or golden tests, and choosing which suites to run to prevent regressions.
---

# Regression Testing

## When to use

- After fixing a bug, before refactoring risky code, or when the same area keeps breaking.

## Procedure

1. For every fixed bug, write a test that reproduces the original failure first, confirm it fails on the old code, then passes with the fix. Name it after the behaviour, reference the issue id in a comment or test name.
2. Place the test at the lowest level that can reproduce the bug (unit before integration before e2e).
3. For complex outputs (rendered HTML, generated code, serialised data), use snapshot or golden-file tests. Review snapshot diffs as carefully as code; never bulk-update without reading.
4. Keep regression tests deterministic: freeze time, seeds and locale.
5. Select tests for fast feedback: run tests related to changed files on every change, the full suite in CI.
6. Track recurring regressions by area; repeated breaks indicate a design problem to raise, not just more tests.

## Validation

- The new regression test fails when the fix is reverted.
- Snapshot updates in the diff are each explained by an intended change.
