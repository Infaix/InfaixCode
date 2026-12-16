---
id: mem_01JF8Z00000000000000000044
type: bug
scope: global
title: && is not valid in Windows PowerShell 5.1
tags: [tooling, powershell, windows]
status: active
source: user
verified_at: 2026-11-18
review_after: 2027-02-16
confidence: high
---
Windows PowerShell 5.1 gives a parser error on &&. Chain with a semicolon and test $?, or run the command from Git Bash.