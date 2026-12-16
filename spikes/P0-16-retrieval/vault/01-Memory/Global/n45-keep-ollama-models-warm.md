---
id: mem_01JF8Z00000000000000000045
type: lesson
scope: global
title: Keep Ollama models warm
tags: [tooling, ollama, latency]
status: active
source: user
verified_at: 2026-10-14
review_after: 2027-01-12
confidence: medium
---
The first token from a cold local Ollama model is slow. Set keep_alive so the model stays loaded between requests.