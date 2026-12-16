---
id: mem_01JF8Z00000000000000000036
type: fact
scope: global
title: Windows paths are case-insensitive
tags: [security, windows, paths]
status: active
source: user
verified_at: 2026-07-12
review_after: 2026-10-10
confidence: medium
---
Compare paths case-insensitively on Windows and macOS, and normalise to POSIX separators before storing or matching policy globs.