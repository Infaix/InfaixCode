---
name: code-review
description: Use when reviewing a diff, pull request or recently written code for correctness, design, test coverage and maintainability, reporting findings ranked by severity.
---

# Code Review

## When to use

- Reviewing a PR, a branch diff, or your own changes before declaring work done.
- Acting as the independent reviewer in a multi-agent workflow (read-only role).

## Procedure

1. Establish intent: read the PR description, linked issue or task. Review against what the change is supposed to do.
2. Read the full diff once for shape, then file by file for detail. Open surrounding code when a change depends on it.
3. Check, in this order:
   1. Correctness: logic errors, edge cases (empty, null, large, concurrent), error handling, off-by-one, resource leaks.
   2. Security: input validation, injection, auth checks, secrets, unsafe deserialisation.
   3. Tests: do they exercise the new behaviour and its failure paths? Would they fail if the change were reverted?
   4. Design: fits existing patterns, no needless abstraction, clear names, no duplication.
   5. Performance only where it plausibly matters (loops over unbounded data, N+1 queries).
4. Verify suspicions before reporting: run the test, trace the call, or write the failing input.
5. Report findings as: severity (blocking, should-fix, nit), location, problem, concrete suggestion. Lead with blocking items. Say explicitly when there are none.

## Validation

- Every blocking finding includes evidence (failing input, trace, or line reference).
- No findings about style that a formatter or linter already enforces.
