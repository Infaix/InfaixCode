---
id: mem_01JF8Z00000000000000000048
type: fact
scope: global
title: node-pty needs MSVC build tools on Windows
tags: [tooling, windows, native]
status: active
source: user
verified_at: 2026-11-25
review_after: 2027-02-23
confidence: medium
---
node-pty compiles a native addon on Windows and needs Visual Studio Build Tools unless a prebuilt binary matches the Node version.