---
id: mem_01JF8Z00000000000000000050
type: episode
scope: global
title: Session: flaky test caused by a real timer
tags: [tooling, testing, flaky]
status: active
source: user
verified_at: 2026-12-09
review_after: 2027-03-09
confidence: high
---
A test failed one run in ten because it waited on a real setTimeout. Replaced it with fake timers and the flake disappeared.