---
name: technology-comparison
description: Use when choosing between frameworks, libraries, databases, services or approaches and a structured, evidence-based comparison of trade-offs is needed.
---

# Technology Comparison

## When to use

- "Should we use X or Y?", "Which library for Z?", or evaluating a migration.

## Procedure

1. Pin down the decision context: project constraints, team skills, scale, budget, timeline, existing stack. List hard requirements (eliminate options that fail them) separately from preferences.
2. Choose 4-7 weighted criteria relevant to this decision (for example fit for requirements, performance, maturity and maintenance, ecosystem, operational cost, learning curve, licence, lock-in).
3. Limit the field to 2-4 serious options. Eliminate others with a one-line reason.
4. Gather evidence per criterion from primary sources: official docs, benchmarks with stated methodology, release history, issue tracker health. Note the date of each source.
5. If the decision is expensive to reverse, build a small spike of the riskiest part with the top two options.
6. Present a table of options against criteria with short justifications, then a recommendation, the main risk of the recommendation, and what would change the decision.

## Validation

- Each score in the table has a cited source or spike result.
- Recommendation respects every hard requirement.
