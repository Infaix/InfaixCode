---
id: mem_01JF8Z00000000000000000033
type: convention
scope: global
title: Secrets never in code, logs or fixtures
tags: [security, secrets, convention]
status: active
source: user
verified_at: 2026-09-02
review_after: 2027-03-01
confidence: medium
---
Provider keys are read only by the gate from the OS keyring. They never appear in source, test fixtures, logs, commits or test output.