---
id: mem_01JF8Z00000000000000000034
type: lesson
scope: global
title: Resolve real paths before scope checks
tags: [security, paths, symlink]
status: active
source: user
verified_at: 2026-10-22
review_after: 2027-01-20
confidence: high
---
File tools must realpath the target and then check it is inside the worktree root. A symlink or junction inside the worktree can otherwise escape it.