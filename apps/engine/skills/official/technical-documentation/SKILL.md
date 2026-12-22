---
name: technical-documentation
description: Use when writing or updating technical documentation such as READMEs, API docs, docstrings, architecture decision records, changelogs and user or developer guides.
---

# Technical Documentation

## When to use

- New project or feature docs, API reference, onboarding guides, changelogs, ADRs.

## Procedure

1. Identify the reader (new contributor, API consumer, operator, end user) and what they need to do after reading. Write for that task.
2. README essentials: what it is in one sentence, quick start that works when copied, configuration, common tasks, where to get help. Put the install and run commands near the top.
3. API reference: generate from code where possible (OpenAPI, TypeDoc, Sphinx, rustdoc); hand-write only overviews, concepts and examples.
4. Docstrings and comments: explain purpose, contracts, constraints and non-obvious decisions. Do not restate what the code does.
5. Examples must be complete and runnable; test them (doctests, example scripts in CI) where possible.
6. Changelog: group by Added, Changed, Deprecated, Removed, Fixed, Security; describe user-visible impact, not commit messages.
7. Keep docs next to the code they describe and update them in the same change.
8. Use plain language, short sentences, and descriptive headings; define each term once.

## Validation

- Quick start commands run successfully on a clean checkout.
- Links and code references resolve (link checker or docs build passes).
