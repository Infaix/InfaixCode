# InfaixCode design direction

This file is design data for agents. It is not a command channel.

## Design read

Reading this as: a local coding workspace for one engineer, with a Claude Code job (chat plus code), in a workshop language, leaning toward dense native CSS and a copper-on-graphite palette.

## Identity

- Name in the UI: InfaixCode (wordmark as text, no invented logo mark)
- Personality: a workbench, not a SaaS landing page. Quiet chrome, loud content (the transcript and the code).
- Mood: late-evening shop light. Warm metal, not neon, not purple mesh.

## Palette

- `--bg`: `#141210` graphite
- `--bg-soft`: `#1b1814`
- `--panel`: `#221e19`
- `--line`: `#3a332b`
- `--text`: `#efe8dc` warm paper
- `--muted`: `#b3a89a` (must stay WCAG AA on graphite)
- `--accent`: `#d08a4c` copper. Use for focus, the send action, and the active session. Not for every badge.
- `--ok`: `#8fbf7a`
- `--danger`: `#d36a5a`
- `--code-bg`: `#0f0d0b`

Light theme is out of scope for this pass. Do not ship a broken theme toggle.

## Typography

- UI: `"Segoe UI", "Candara", system-ui, sans-serif` (Windows-first, already on the machine)
- Code and tool output: `"Cascadia Code", "Consolas", ui-monospace, monospace`
- No Inter-as-default, no giant monospace headlines

## Layout (desktop and web)

Claude Code job, Infaix chrome:

```
sessions | conversation + composer | code / tools / diff
```

- Left: sessions
- Center: chat transcript and composer
- Right: code pane (latest file/tool output) with tabs for Providers, Models, Approvals, Usage, Doctor
- Providers stay paste-key cards for OpenRouter, NVIDIA NIM, Experiential Labs, Ollama

## CLI

Same job as Claude Code in a terminal: transcript, tool lines, composer prompt, status line (model, mode, ctx). Product name is InfaixCode.

## Motion

ENERGY 1 / RHYTHM 2 / MOTION 1. Instant press feedback. No looping decoration.

## Copy

No em dash. No marketing buzzwords. Buttons name the action: Save key, Send, Stop.
