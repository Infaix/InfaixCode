---
id: mem_01JF8Z00000000000000000029
type: lesson
scope: global
title: Normalise CRLF with .gitattributes
tags: [git, windows, crlf]
status: active
source: user
verified_at: 2026-08-29
review_after: 2026-11-27
confidence: high
---
Mixed CRLF and LF produce noisy diffs. Add `* text=auto eol=lf` to .gitattributes and renormalise once.