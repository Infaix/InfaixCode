---
name: test-repair-loop
description: Use when tests or the build are failing and need to be driven to green iteratively; runs, diagnoses and fixes one root cause per iteration with hard stopping conditions.
---

# Test and Repair Loop

## When to use

- "Make the tests pass", "fix the build", or after a change broke several tests.

## Loop contract

- Maximum iterations: 6 (or the limit the user gives).
- Stop early on success (test command exits 0).
- Stop on no progress: the same failure signature twice in a row.
- Never "fix" a test by deleting it, skipping it, or weakening its assertion unless the test itself is proven wrong; say so explicitly if you do.

## Procedure

1. Identify the exact test command (package scripts, Makefile, CI config). Run it once and save the output.
2. Group failures by likely shared cause. Pick the earliest or most fundamental failure (compile errors before assertion failures).
3. Diagnose it using the `root-cause-debugging` procedure; record a one-line failure signature (test name plus error type).
4. Make the smallest change that fixes the root cause.
5. Re-run the narrowest relevant tests, then the full command.
6. Compare with the previous iteration: count of failures and signatures. Apply the stop rules above.
7. On stop without success, report: remaining failures, what was tried, and the best next hypothesis.

## Validation

- Final full test run output is shown or summarised with the pass count.
- Diff contains only changes needed for the fixes.
