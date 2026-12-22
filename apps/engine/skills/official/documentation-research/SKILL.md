---
name: documentation-research
description: Use when you need accurate, version-specific information from official documentation or API references of a library, framework or service before writing code against it.
---

# Documentation Research

## When to use

- Using an API you are not certain about, or one that changes often between versions.

## Procedure

1. Determine the exact version in use from the lockfile or manifest (`package-lock.json`, `poetry.lock`, `go.sum`, `Cargo.lock`).
2. Go to the official documentation for that version. Use a docs MCP server (for example Context7) if available; otherwise the official site or the library's source on GitHub at the matching tag.
3. Prefer, in order: API reference, official guides, changelog and migration guides, source code, then issues and community answers.
4. Read the changelog between the version you know and the version in use for breaking changes.
5. Extract only what the task needs: signatures, required configuration, defaults, error behaviour, and an official example.
6. When docs and source disagree, trust the source at the installed version and note the discrepancy.

## Validation

- Every API used in the resulting code exists in the installed version (type check, or a quick call in a REPL or test).
