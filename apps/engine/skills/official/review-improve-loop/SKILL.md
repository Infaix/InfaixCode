---
name: review-improve-loop
description: Use when finished work needs review and fixes before handoff, or the user asks to review and improve, polish, self-review, or iterate on review feedback.
---

# Review and Improve Loop

Independent review, then targeted fixes, with a hard round limit. The reviewer reports. The implementer edits.

## When to use

- Before handing off significant work.
- The user asks to review and improve, polish, self-review, or iterate on review feedback.

## When not to use

- Do not use this skill when tests or the build are failing. Use `test-repair-loop` first.
- Do not use this skill for a review-only request. Use `code-review`.
- Not for trivial one-line edits.

## Loop contract

- Maximum rounds: 3.
- Stop when a review round reports no blocking and no should-fix findings.
- Stop on no progress: a round fixes nothing new, or a previous finding returns.
- Address blocking findings first, then should-fix. List nits; do not chase them.
- Stay inside the original change set. Do not start unrelated refactors.

## Procedure

1. Pin the change set. Use the user-named base if given. Otherwise review uncommitted work, or the branch diff against the default branch. Record the files and the intent of the change.
2. Load `code-review` if it is not already loaded. If the change touches auth, payments, secrets, file handling, or untrusted input, also load `secure-code-review`.
3. If an independent reviewer already returned findings for this round, skip to triage. Do not start another review.
4. Start an independent reviewer. Load `references/hosts.md` from this skill directory and follow the current host. Fill `references/reviewer-brief.md`, including the loaded `code-review` procedure and the `secure-code-review` procedure when that skill was loaded. Do not pass this session's history, intended fixes, or write access. Wait for the reviewer to finish before editing.
5. If the host cannot start a child agent, write the findings list first, then switch to fixing. Do not edit while reviewing.
6. Triage findings as blocking, should-fix, or nit. Discard any finding without evidence (failing input, trace, or file and line).
7. Fix blocking items, then should-fix items, each as a small focused change. Run the project's existing tests after the fixes in that round. If no tests exist, say so.
8. Next round: review the new diff plus anything those fixes touch. Use a new reviewer brief. Apply the stop rules.
9. Report: rounds run, findings fixed, findings deferred with reasons, test command and result, and why the loop stopped.

## Validation

- Tests pass after the final round, or the missing test command is stated.
- Every deferred finding is listed with a reason.
- The reviewer never edited the files under review.
