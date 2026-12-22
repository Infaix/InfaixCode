---
name: swarm-orchestration
description: Use when work should be split across multiple agents or subagents, covering role assignment, per-role skill selection, file ownership, parallel versus sequential stages and loop limits.
---

# Swarm Orchestration

## When to use

- Large tasks with independent parts (several modules, research plus implementation, implementation plus independent review).

Do not use a swarm when one agent can finish the task in a reasonable time; coordination has real cost.

## Procedure

1. Decide whether to split at all: are there at least two parts that can proceed independently with clear interfaces? If not, stay single-agent.
2. Pick a workflow template (`infaix-skills workflow list`) or define roles: each role has one responsibility, a capability list, and either a set of owned paths or read-only access.
3. Plan per-role skills with `infaix-skills workflow plan <workflow> "<task>"`. Give each subagent only its own role's skills. Never pass the whole catalogue.
4. Assign file ownership before parallel work starts. Two agents never own overlapping paths; shared files (lockfiles, central config) belong to the coordinator.
5. For parallel writers, create isolated git worktrees with `infaix-skills workflow worktrees <id> "<task>"`. Refuse a dirty tree unless the user consents.
6. Brief each subagent with: goal, owned paths, interfaces it must respect, skills to load, definition of done, and the iteration limit.
7. Run independent stages in parallel and dependent stages in sequence. An independent reviewer that did not write the code must pass before merge. Run tests at the merge gate.
8. Enforce limits: per-loop iteration caps, a global cap, and stop on repeated identical failures. Escalate to the user instead of looping. A simple task stays single-agent.

## Validation

- No file was modified by two agents.
- Integrated result passes the full test suite; reviewer reports no blocking findings.
