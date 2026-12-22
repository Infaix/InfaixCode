---
name: research-refine-loop
description: Use when a question needs thorough research; iterates gather, draft, critique and refine with cited primary sources until acceptance criteria are answered or the round limit is reached.
---

# Research and Refine Loop

## When to use

- Deep research questions where a single search is not enough and claims must be sourced.

## Loop contract

- Maximum rounds: 3 after the first draft.
- Stop when every acceptance question has a sourced answer, or when a round adds no new sourced information.

## Procedure

1. Write down the question and 3-6 acceptance questions that a complete answer must address. Confirm them with the user if the request is ambiguous.
2. Gather: prefer primary sources (official docs, specifications, source code, papers, changelogs) over blogs and forums. Record URL, date and the exact claim supported.
3. Draft findings organised by acceptance question. Every factual claim gets a citation; mark inferences as inferences.
4. Critique the draft (ideally as a separate agent): unsupported claims, outdated sources, contradictions, unanswered acceptance questions.
5. Refine: search specifically for the gaps found, update the draft, and remove claims that could not be supported.
6. Apply the stop rules. Final output: direct answer first, then supporting detail, then open questions and confidence.

## Validation

- Every acceptance question is answered or explicitly marked unresolved.
- No uncited factual claims remain.
