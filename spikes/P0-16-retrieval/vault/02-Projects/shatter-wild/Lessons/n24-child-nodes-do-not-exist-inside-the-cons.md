---
id: mem_01JF8Z00000000000000000024
type: lesson
scope: project
project: shatter-wild
title: Child nodes do not exist inside the constructor
tags: [godot, nodes, lifecycle]
status: active
source: user
verified_at: 2026-10-30
review_after: 2027-01-28
confidence: medium
---
The constructor and _init run before the node enters the tree, so get_node and children are not available. Wait for _ready or the tree_entered signal.