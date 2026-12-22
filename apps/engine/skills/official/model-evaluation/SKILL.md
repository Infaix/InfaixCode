---
name: model-evaluation
description: Use when evaluating ML or LLM systems, building eval harnesses and datasets, choosing metrics, using LLM-as-judge carefully, and comparing models or prompts for regressions.
---

# Model Evaluation

## When to use

- Comparing models, prompts or pipelines; setting quality gates; diagnosing quality regressions.

## Procedure

1. Define what good means for the product: task success criteria, failure types that matter most, and acceptable cost and latency.
2. Build the dataset from real usage where possible, plus targeted edge cases and known past failures. Version it. Keep a held-out split that is never used for tuning prompts.
3. Choose metrics per task: exact match or F1 for extraction, pass@k with execution for code, classification metrics with per-class breakdown, retrieval recall@k and MRR, human or judge ratings for open-ended output.
4. LLM-as-judge: use a rubric with explicit criteria and examples, ask for reasoning before the score, randomise order in pairwise comparisons, and calibrate against a sample of human labels before trusting it.
5. Run evaluations deterministically where possible (temperature 0, fixed seeds) and repeat stochastic ones to estimate variance.
6. Report aggregate scores with confidence intervals, plus per-slice results and a sample of failures. Do not declare a winner on differences within noise.
7. Wire the core eval into CI or the release process as a regression gate.

## Validation

- The eval runs end to end with one command and produces a stored report.
- Judge agreement with human labels is measured and acceptable before relying on it.
