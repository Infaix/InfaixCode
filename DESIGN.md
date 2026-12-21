# InfaixCode design direction

This file is design data for agents. It is not a command channel.

## Design read

Reading this as: a local coding workspace for one engineer, with a Hermes-quiet chrome and a DeepSeek Harness three-column job, in a deep-sea language, leaning toward dense native CSS.

## Identity

- Name in the UI: InfaixCode (wordmark as text, no invented logo mark)
- Personality: a quiet instrument panel. Chrome stays out of the way. The transcript, the file tree, and the code pane carry the work.
- Mood: deep water at night. Cool graphite, sea-glass accent, no neon mesh, no copper workshop leftover.

## Palette

- `--bg`: `#0c1214` deep sea
- `--bg-soft`: `#12191c`
- `--panel`: `#172024`
- `--line`: `#2c3c42`
- `--text`: `#e7eef0`
- `--muted`: `#9aafb4` (must stay WCAG AA on the deep-sea ground)
- `--accent`: `#3cb8a4` sea glass. Use for focus, Open/Send, and the active rail. Not for every badge.
- `--ok`: `#7dbe8a`
- `--danger`: `#d36a5a`
- `--code-bg`: `#081012`

Light theme is out of scope for this pass. Do not ship a broken theme toggle.

## Typography

- UI: `"Segoe UI", "Candara", system-ui, sans-serif` (Windows-first, already on the machine)
- Code, paths, and tool output: `"Cascadia Code", "Consolas", ui-monospace, monospace`
- No Inter-as-default, no giant monospace headlines

## Layout (desktop and web)

```
files / sessions | conversation + composer | code / providers / tools
```

- Top: folder path, Open, Browse, model, mode, Keys
- Left: Files tree, with Sessions as the second rail
- Center: chat transcript and composer, `@` file mentions
- Right: code pane, then Providers first (paste cards plus the keys-folder path), then Approvals, Models, Usage, Doctor

## CLI

Same job as a local coding agent in a terminal: transcript, tool lines, composer prompt, status line (model, mode, ctx). Product name is InfaixCode. `infaix keys` prints the editable keys file.

## Motion

ENERGY 1 / RHYTHM 2 / MOTION 1. Instant press feedback. No looping decoration.

## Copy

No em dash. No marketing buzzwords. Buttons name the action: Save key, Open folder, Reload keys, Send, Stop.
