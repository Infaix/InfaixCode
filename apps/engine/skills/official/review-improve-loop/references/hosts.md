# Host dispatch for the reviewer

Use the current host only. Keep the loop contract in `SKILL.md`. Do not invent tool names.

The parent agent owns the loop and the fixes. The reviewer is a child with a fresh context, the brief, and no write access.

## Claude Code

- Start the reviewer with the `Agent` tool (`Task` is the older alias). Use a read-oriented type such as `Explore`, or a project reviewer agent if one exists.
- Put the full brief in the delegation message. The child does not see this conversation.
- Deny edit and write tools for that child. Allow read, search, and test commands that do not modify files.
- Wait for the reviewer result before editing. Do not start the next fix while the child is still running.
- Leave this skill in the parent session. Do not set `context: fork` on `review-improve-loop`: the parent must apply the fixes.

## OpenCode

- Load skills with the `skill` tool, one id at a time: `code-review`, then this skill, then `secure-code-review` when the change is security-sensitive.
- Read `references/hosts.md` and `references/reviewer-brief.md` from this skill directory when those steps start. Supporting files are not loaded automatically.
- Start the reviewer with the `subagent` tool. Prefer a read-only agent: built-in `explore`, or a project `reviewer` with `edit` denied.
- Subagents run in the background. Wait for the child idle report before triage or edits. Continue the same child only to clarify a finding, not to implement fixes.
- Default nesting depth is one. The reviewer must not launch further subagents.

## InfaixCode

InfaixCode has no published adapter yet. Until host docs name the tools:

- Follow the host-neutral procedure in `SKILL.md`.
- If the host can start a child agent, give it a fresh brief, no parent history, and no write access. Wait for that child to finish.
- If it cannot, use the single-agent fallback: write findings first, then fix.
- Load `code-review` through whatever skill loader the host exposes. Do not assume Claude Code or OpenCode tool names.

## Other hosts

Use the same split: independent read-only review, then parent fixes. If child agents are missing, use the single-agent fallback and say so in the final report.
