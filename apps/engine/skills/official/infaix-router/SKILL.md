---
name: infaix-router
description: Use at the start of any non-trivial task to find out which Infaix skills apply, then load only those. Also use to search GitHub or the catalogue for a missing skill, resolve a gap, install the router on Cursor, OpenCode, Claude Code or InfaixCode, and record feedback. Do not load the rest of the skill catalogue.
---

# Infaix Skill Router

You have access to a large skill catalogue, but only a few skills fit any one task. Do not browse or load skills speculatively. Ask the router.

## When to use

- At the start of a task that involves a specific technology, discipline or workflow (testing, Godot, RAG, CI, security review, UI and UX, and so on).
- When the user asks which skill to use, names a skill, or asks for a skill that does not exist yet.
- When a task needs both UI and UX work: load both selected skills, not just one.

Skip the router for trivial edits, questions about the code in front of you, or conversation.

## Procedure

1. Route the task. Prefer a host route tool if one exists. Otherwise run:
   `{{INFAIX_CLI}} route "<task in one sentence>"`
   Add `--select a,b` for skills the user named and `--disable a,b` for skills they ruled out.
2. Read the decision.
   - `NO_ROUTE` or `none`: proceed with your normal abilities. Do not load skills. If the output names a quarantined skill, tell the user it needs `inspect` and `approve` first.
   - `AMBIGUOUS`: ask the user to clarify. Do not load a skill until the task is specific.
   - `ROUTE` or `skills`: follow the plan order. Steps marked parallel can be handed to separate subagents.
3. Load each selected skill exactly once: host load tool, or `{{INFAIX_CLI}} load <id>`. Load a reference (`--ref <name>`) only when a step needs it.
4. If a capability is uncovered, or the user asked to find a skill, run:
   `{{INFAIX_CLI}} resolve "<task>"`
   Resolve searches installed skills, the catalogue, well-known indexes, skills.sh and GitHub, then evaluates licence and security. It never installs.
5. Suggestions under "external" or resolve recommendations are not installed. Never install or run them yourself. Mention them to the user with:
   `{{INFAIX_CLI}} inspect <id>`
   Installation still requires a human `approve`.
6. If resolve reports that nothing suitable exists, generate a skill only when the need will recur:
   `{{INFAIX_CLI}} generate "<capability>"`
   Generated skills stay experimental until a human approves them.
7. After the task, record the outcome once:
   `{{INFAIX_CLI}} feedback --task "..." --skills a,b --success true --useful true`

## Host notes

Read `references/hosts.md` when installing or when a host tool is missing. Do not invent tool names.

## Other commands

- `search "<query>"`: metadata search across installed, local and external sources.
- `show <id>`: one-paragraph summary and dependencies, without the full instructions.
- `workflow plan skill-resolve "<task>"`: search, evaluate and recommend roles for a gap.
- `host install --host cursor|opencode|claude-code|infaixcode`: expose only this router skill.

## Rules

- Never load every skill, never load a skill twice, never load unrelated categories.
- A REST or generic coding task does not load Roblox, Godot or another engine skill.
- Discovery is not approval: a skill found by search is never executed until installed and approved.
- Approved skills route automatically when the task matches their metadata. Quarantined skills stay unloaded until a human approves them.
- Load a specialist only for the matching task: TDD for test-first work, Godot C# for Godot C#, Roblox networking for RemoteEvents, Ponytail when the user asks for a minimal change.
