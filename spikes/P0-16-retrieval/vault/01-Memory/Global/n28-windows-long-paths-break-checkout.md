---
id: mem_01JF8Z00000000000000000028
type: bug
scope: global
title: Windows long paths break checkout
tags: [git, windows, paths]
status: active
source: user
verified_at: 2026-11-14
review_after: 2027-02-12
confidence: high
---
Checkout fails with Filename too long in deep node_modules or worktree folders on Windows. Set git config core.longpaths true and keep worktree roots short, such as C:\ix\wt.