---
id: mem_01JF8Z00000000000000000030
type: lesson
scope: global
title: Recover lost commits with reflog
tags: [git, recovery, reflog]
status: active
source: user
verified_at: 2026-06-25
review_after: 2026-09-23
confidence: medium
---
After a bad reset --hard the commits are still reachable. Run git reflog, find the hash, and create a branch at it.