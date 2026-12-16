---
id: mem_01JF8Z00000000000000000038
type: bug
scope: global
title: Redaction missed Authorization headers in error objects
tags: [security, logging, redaction]
status: active
source: user
verified_at: 2026-12-02
review_after: 2027-03-02
confidence: high
---
Error objects serialised by the logger still carried the Authorization header. Redact before serialisation and test with a canary token.