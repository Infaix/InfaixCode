---
name: licence-audit
description: Use when checking software licences of dependencies, copied code or third-party skills for compatibility, copyleft obligations and attribution requirements.
---

# Licence Audit

## When to use

- Adding dependencies, vendoring or copying code, importing third-party skills, or preparing a release.

This skill produces an engineering assessment, not legal advice; escalate unclear cases.

## Procedure

1. Determine the project's own licence and distribution model (internal, SaaS, distributed binary, open source).
2. Inventory licences: use tooling for the ecosystem (`license-checker` or `npx license-report` for npm, `pip-licenses`, `cargo deny`, `go-licenses`), plus manual checks for vendored or copied code and skills.
3. Normalise each to an SPDX identifier. Flag "unknown", "custom" and "no licence" (no licence means all rights reserved).
4. Classify: permissive (MIT, BSD, Apache-2.0, ISC), weak copyleft (LGPL, MPL-2.0, EPL), strong copyleft (GPL, AGPL), source-available or non-commercial (BSL, SSPL, CC-BY-NC, Elastic).
5. Check compatibility with the distribution model; AGPL matters even for SaaS; Apache-2.0 has a patent clause and NOTICE requirement.
6. List obligations: attribution, NOTICE files, licence text inclusion, source offer, change notices.
7. For skills and copied code, preserve upstream licence text and record source repository, commit and path.

## Validation

- Every dependency has an SPDX identifier or an explicit "needs review" entry.
- A third-party notices file exists if any dependency requires attribution.
