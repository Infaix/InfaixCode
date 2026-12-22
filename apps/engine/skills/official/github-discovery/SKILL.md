---
name: github-discovery
description: Use when looking for existing libraries, repositories or implementations on GitHub before building something, and judging whether they are maintained, licensed and safe to adopt.
---

# GitHub Discovery

## When to use

- Before implementing something non-trivial that others have likely solved.
- Choosing a dependency, or finding reference implementations.

## Procedure

1. Describe the need precisely: language, runtime, constraints (licence, size, no native deps), must-have features.
2. Search package registries first (npm, PyPI, crates.io, pkg.go.dev), then GitHub search with qualifiers: `language:`, `topic:`, `stars:>50`, `pushed:>YYYY-MM-DD`, `license:mit`.
3. Shortlist from metadata only: description, stars trend, last commit, open issue and PR activity, release cadence, licence. Do not clone repositories at this stage.
4. For 2-3 finalists, inspect: README, API surface, test presence, CI status, dependency count, security advisories (GitHub advisories, `npm audit`, OSV), and the most recent issues for unresolved breaking bugs.
5. Check licence compatibility with the project (load `licence-audit` if the licence is copyleft or unusual).
6. Recommend one option, or recommend building in-house when nothing fits, with reasons.

## Validation

- Recommendation lists licence, last release date, and any known advisories.
- A minimal spike (install plus one call) succeeds before full adoption.
