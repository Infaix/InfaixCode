---
name: root-cause-debugging
description: Use when investigating a bug, crash, failing test, exception or flaky behaviour to find and verify the root cause before fixing it.
---

# Root-Cause Debugging

## When to use

- Something fails and the cause is not obvious from the error message.

## Procedure

1. Reproduce reliably. Capture the exact command, input, environment and full error output. If it is flaky, find the conditions that raise the failure rate (loop it, add load, change ordering).
2. Read the actual error and stack trace top to bottom. Locate the first frame in project code.
3. Form explicit hypotheses and rank them by likelihood and cost to test. Write them down.
4. Test one hypothesis at a time with the cheapest decisive experiment: a log line, a debugger breakpoint, a minimal input, or reverting one change. Change one variable per experiment.
5. Narrow the search space: `git bisect` for regressions, binary-search the input or the code path, compare a working and a failing environment.
6. Stop when you can explain the full causal chain from trigger to symptom, and predict the outcome of a new experiment correctly.
7. Fix the cause, not the symptom. If a symptom-level guard is still needed, add it as well and say why.
8. Add a regression test that fails without the fix.

## Validation

- The original reproduction passes after the fix, and the regression test fails if the fix is reverted.
- Explanation of the root cause is written in the PR or commit message.
