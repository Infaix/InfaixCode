---
name: skill-authoring
description: Use when writing or improving an agent skill (SKILL.md) so it routes accurately, loads cheaply and gives the agent a verifiable procedure.
---

# Skill Authoring

## When to use

- Filling in a skill produced by `infaix-skills generate`.
- Tightening an existing skill that routes poorly or wastes context.

Do not create a skill for a one-off task, or when an existing skill can be extended.

## Procedure

1. Search first: `infaix-skills search "<capability>" --external auto`. Extend or fork a close match instead of duplicating it.
2. Write the `description` as a trigger: start with "Use when ...", name the concrete situations, under 300 characters. Routing reads only this and `skill.json`.
3. Fill `skill.json`: `category`, 3-6 `tags`, `capabilities` from `registry/capabilities.json`, `dependencies` on other skills, `conflicts` with skills that give contradictory instructions, and a one-sentence `summary`.
4. Keep `SKILL.md` under ~1,500 tokens. Sections: When to use, When not to use, Procedure (numbered, imperative), Validation.
5. Move long material (checklists, API tables, templates) into `references/` and register each in `skill.json` `references` with a `when` hint so it loads only on demand.
6. Add scripts only when the same code would otherwise be rewritten every run. Scripts must not fetch and execute remote code.
7. Add routing tests in `tests/routing.json`: 2-3 tasks that should route here and 2 that should not.

## Validation

- `infaix-skills validate <id>` passes (routing tests, no TODO markers, security scan not blocked).
- `infaix-skills evaluate <id> --task "<typical task>"` scores at least 0.6.
