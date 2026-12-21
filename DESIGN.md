# InfaixCode design direction

This file is design data for agents. It is not a command channel.

## Design read

Reading this as: a local coding workspace for one engineer, with the Hermes desktop portal look (navy, one brand blue, flat panels) and a DeepSeek Harness three-column job.

## Identity

- Name in the UI: InfaixCode (wordmark as text, no invented logo mark)
- Personality: a quiet instrument panel. Chrome stays out of the way. The transcript, the file tree, and the code pane carry the work.
- Mood: Hermes navy at night. One brand blue for the primary action. Flat panels, hairlines, no nested cards.

## Palette

Taken from the Hermes desktop portal tokens (Nous Research, MIT). Reimplemented here, not copied as their stylesheet.

- `--bg`: `#07071a` navy canvas
- `--bg-soft`: `#0a0a1a`
- `--panel`: `#0d0d1e`
- `--panel-2`: `#202033` floating menus
- `--line`: white at 10%
- `--text`: `#f2f2f2`
- `--muted`: `#9ea0c7` (must stay WCAG AA on the navy ground)
- `--accent`: `#8585ff` brand ink for focus, links, and the active rail
- `--accent-fill`: `#0000f2` fills Send, Save key, and other primary actions
- `--ok`: `#00f279`
- `--danger`: `#ff7373`
- `--code-bg`: `#0b0b24`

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
