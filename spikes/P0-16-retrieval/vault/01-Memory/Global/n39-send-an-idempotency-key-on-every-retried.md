---
id: mem_01JF8Z00000000000000000039
type: lesson
scope: global
title: Send an idempotency key on every retried request
tags: [security, spend, retries]
status: active
source: user
verified_at: 2026-11-03
review_after: 2027-02-01
confidence: medium
---
Retries without an Idempotency-Key can double spend when the first request actually succeeded. The adapter injects one key per logical request and the gate is the only retry layer.