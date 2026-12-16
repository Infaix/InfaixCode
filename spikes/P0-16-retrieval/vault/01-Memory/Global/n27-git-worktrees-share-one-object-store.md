---
id: mem_01JF8Z00000000000000000027
type: fact
scope: global
title: Git worktrees share one object store
tags: [git, worktree]
status: active
source: user
verified_at: 2026-10-08
review_after: 2027-01-06
confidence: medium
---
`git worktree add` creates another working directory sharing the same repository objects. A branch can be checked out in only one worktree at a time.