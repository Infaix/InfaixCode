---
id: mem_01JF8Z00000000000000000037
type: decision
scope: global
title: Deny network egress by default for shell tools
tags: [security, network, decision]
status: active
source: user
verified_at: 2026-08-08
review_after: 2026-11-06
confidence: high
---
Shell tools run with no network unless the profile allowlists specific domains. Package installs use an approved mirror.