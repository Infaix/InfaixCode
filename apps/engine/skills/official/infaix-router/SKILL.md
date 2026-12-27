---
name: infaix-router
description: Use at the start of any non-trivial task to find out which Infaix skills apply, then load only those. Also use to search GitHub or the catalogue for a missing skill, resolve a gap, install the router on Cursor, OpenCode, Claude Code or InfaixCode, and record feedback. Do not load the rest of the skill catalogue.
---

# Infaix Skill Router

Only a few catalogue skills fit any task. Ask the router; never browse or load speculatively.

## When to use

Start of a task involving a specific technology, discipline or workflow (testing, Godot, RAG, CI, security review, UI/UX), or when the user asks which skill to use, names one, or wants one that may not exist. Tasks needing both UI and UX load both selected skills. Skip trivial edits, questions about the code in front of you, and conversation.

## Procedure

1. Route with the host route tool if there is one, else:
   `{{INFAIX_CLI}} route "<task in one sentence>"`
   `--select a,b` for skills the user named, `--disable a,b` for ones they ruled out.
2. Act on the decision:
   - `NO_ROUTE` or `none`: load nothing and proceed normally, unless the output lists "possibly relevant" skills (`suggestions.consider`) and one clearly fits: then load that one (the list is plain text search; ignore it when nothing fits). If it names a quarantined skill, tell the user it needs `inspect` and `approve` first.
   - `AMBIGUOUS`: ask the user to clarify; load nothing until the task is specific.
   - `ROUTE` or `skills`: follow the plan order. Parallel steps can go to separate subagents.
3. Load each selected skill once: host load tool, or `{{INFAIX_CLI}} load <id>`. Load a reference (`--ref <name>`) only when a step needs it.
4. For an uncovered capability, or a request to find a skill:
   `{{INFAIX_CLI}} resolve "<task>"`
   It searches installed, catalogue, well-known, skills.sh and GitHub sources, checks licence and security, and never installs.
5. "external" suggestions and resolve recommendations are not installed. Never install or run them yourself; point the user to `{{INFAIX_CLI}} inspect <id>`. Installation needs a human `approve`.
6. If resolve finds nothing suitable and the need will recur:
   `{{INFAIX_CLI}} generate "<capability>"`
   Generated skills stay experimental until a human approves them.
7. After the task, if you verified the result, record it once (never guess success; if unverified, skip):
   `{{INFAIX_CLI}} feedback --task "..." --skills a,b --success true|false --useful true|false`

## Host notes and other commands

Read `references/hosts.md` when installing or a host tool is missing. Do not invent tool names.

- `search "<query>"`: metadata search, installed, local and external.
- `show <id>`: short summary and dependencies, no full instructions.
- `workflow plan skill-resolve "<task>"`: search, evaluate and recommend roles for a gap.
- `host install --host cursor|opencode|claude-code|infaixcode`: expose only this router skill.

## Rules

- Never load every skill, the same skill twice, or unrelated categories. Load specialists only for matching tasks (TDD for test-first work, Godot C# for Godot C#, Roblox networking for RemoteEvents, Ponytail for a minimal change); a REST or generic coding task loads no engine skill.
- Discovery is not approval: never execute a found skill before it is installed and approved.
- Approved skills route automatically when metadata matches; quarantined skills stay unloaded until a human approves them.
