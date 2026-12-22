---
name: ci-cd-pipelines
description: Use when creating or fixing CI/CD pipelines such as GitHub Actions or GitLab CI, covering build, test, caching, secrets, release automation and deployments.
---

# CI/CD Pipelines

## When to use

- Setting up or changing CI workflows, fixing failing pipelines, automating releases or deployments.

## Procedure

1. Read existing workflows and scripts; CI should call the same commands developers run locally (package scripts, Makefile targets).
2. Structure jobs: lint and type check, test (matrix only where versions genuinely matter), build, then deploy gated on the previous jobs and branch or tag rules.
3. Speed: cache dependency stores keyed by lockfile hash, run independent jobs in parallel, use path filters for monorepos, cancel superseded runs (`concurrency` with `cancel-in-progress`).
4. Security: least-privilege `permissions:` per workflow; pin third-party actions to a commit SHA; use OIDC for cloud deploys instead of long-lived keys; never echo secrets; do not run untrusted PR code with secrets (`pull_request_target` caution).
5. Deploys: environments with required reviewers for production, immutable artefacts built once and promoted, health check after deploy, documented rollback.
6. Releases: derive versions from tags or conventional commits; generate changelogs; publish with provenance where supported.
7. Lint workflow files (`actionlint` for GitHub Actions).

## Validation

- Workflow passes on a branch push and a pull request.
- A deliberately failing test makes the pipeline fail and blocks deploy.
