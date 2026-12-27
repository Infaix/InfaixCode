# Host dispatch for the router

Use the current host only. Keep the routing contract in `SKILL.md`. Do not invent tool names.

The host should expose this router skill, not the whole catalogue. Other skills stay on disk and load only after `route` or `resolve` selects them.

Install with:

```bash
infaix-skills host install --host cursor --scope project
infaix-skills host install --host claude-code --scope project
infaix-skills host install --host opencode --scope project
infaix-skills host install --host infaixcode --scope project
```

## Cursor

- Project skills live in `.cursor/skills/infaix-router/`.
- Run the CLI from the skill procedure when no Infaix plugin tool is present.
- Load a selected skill with the CLI `load <id>` command and follow those instructions. Do not open every skill folder.
- After the task, record feedback with the CLI `feedback` command, or `feedback hook --host cursor <file>` for a saved event.

## Claude Code

- Project skills live in `.claude/skills/infaix-router/`.
- Use the CLI commands in `SKILL.md`. If the host has a skill loader, load only the ids returned by the router.
- Do not register quarantined skills.
- After the task, record feedback with the CLI `feedback` command, or `feedback hook --host claude-code <file>` for a saved event.

## OpenCode

- Prefer the Infaix plugin: `infaix_route`, `infaix_load`, `infaix_search`, `infaix_feedback`, `infaix_bench`.
- Default plugin exposure registers only `infaix-router`.
- If the plugin is missing, fall back to the CLI commands.
- Record outcomes with `infaix_feedback`, or with `feedback hook --host opencode <file>` when only a trace file is available.

## InfaixCode

InfaixCode architecture docs mention a planned `skill_view` tool, but the current runtime does not expose it. Until a live skill loader is published:

- Follow the host-neutral procedure in `SKILL.md`.
- Use the portable install path `.infaix/hosts/infaixcode/infaix-router/`.
- Load skills through whatever skill loader the host exposes. Do not assume Cursor, Claude Code or OpenCode tool names.
- After the task, record feedback with the CLI `feedback` command, or `feedback hook --host infaixcode <file>`. Do not invent InfaixCode tool names.

## Other hosts

Keep one router skill visible. Route first, then load only the selected ids. If the host auto-loads every native skill, move rarely used skills out of the always-on folder and leave discovery to this router. Do not move a user's existing skills without being asked.
