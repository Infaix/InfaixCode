# InfaixCode design direction

This file is design data for agents. It is not a command channel.

## Design read

Reading this as: a local coding IDE for one engineer. The workbench is files or changes, an editor with before/after, and the agent chat. Hermes navy is the default skin. Studio, ocean, sky, tree, city, cyberpunk, and gaming are complete alternate skins.

## Identity

- Name in the UI: InfaixCode (wordmark as text, no invented logo mark)
- Personality: a quiet instrument panel that can change weather. Chrome stays out of the way. The file tree, the editor, the diff, and the transcript carry the work.
- Mood: Hermes navy at night by default. Other themes keep the same layout and swap the ground, ink, and one accent.

## Palette

Hermes tokens are reimplemented from the Nous Research desktop portal (MIT), not copied as their stylesheet.

Default Hermes:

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

### Native apps (GPUI desktop and the Rust TUI): Infaix brand palette

Cedric asked for the colours of github.com/Infaix/infaix, so the Rust apps use that site's `:root` tokens (src/app/globals.css). The browser UI keeps Hermes for now.

- ground `#08070c` (--void), panel `#111019` (--surface), raised `#191721` (--surface2), line `#302a3d` (--border)
- text `#f0edf5`, muted `#9b96a5` (6.9:1 on the ground)
- fill `#9146ff` (--purple) for the one primary action, white text 4.7:1; accent `#b36bff` (--highlight) for focus, links, the active tab
- ok `#7ee2b0`, danger `#e09999`
- Light skin: pale violet ground `#f6f4fa`, ink `#16131d`, fill and accent `#6d2ee0`. Every control and text field follows the skin.
- Radius: 2 to 4 px like the site, full circles only for avatars, switches and radio dots.

Shipped themes: Hermes, Studio, Ocean, Sky, Tree, City, Cyberpunk, Gaming. Sky is the light theme. Every theme sets ground, panel, text, muted, accent, fill, ok, danger, and code background. The theme picker must work in every shipped theme.

## Typography

- UI: `"Segoe UI", "Candara", system-ui, sans-serif` (Windows-first, already on the machine)
- Code, paths, and tool output: `"Cascadia Code", "Consolas", ui-monospace, monospace`
- No Inter-as-default, no giant monospace headlines
- Native apps: Space Grotesk for display (titles, section heads, avatar initials) and Inter for text, both bundled under the OFL. These are the typefaces infaix.com loads, so they are the brand's choice, not a default.

## Layout (desktop and web)

```
activity | files / sessions / changes / tools | editor + before/after | agent chat
```

- Top: folder path, Open, Browse, model, mode, theme, Keys
- Token strip: Today, This week, This month, each with recorded tokens and cost
- Left activity: Files, Sessions, Changes, Tools, Hide side, Hide chat
- Center: file tabs, file text, or a before/after split of checkpoint snapshots
- Right: agent transcript and composer
- Tools: Providers first, then Approvals, Models, Usage, Doctor

## CLI

Same job as a local coding agent in a terminal: header with the folder, transcript, message composer, status line (model, mode, ctx). Navy ground, brand-ink focus, one primary action. Product name is InfaixCode. `infaix keys` prints the editable keys file.

## Logo

The official Infaix mark from `Infaix/infaix` (`public/infaix-logo.png`, 202 x 505). Never recolored, stretched, or cropped. The desktop shows it at the navbar size (14 x 34) on a near-black tile, so its own black ground never reads as a box on the Sky skin. The TUI keeps the text wordmark.

## Motion

Dial: ENERGY 1 / RHYTHM 2 / MOTION 2. Motion confirms a change or shows where something went. Nothing loops. `INFAIX_REDUCED_MOTION=1`, or Ctrl+M in the desktop, sets every duration to zero.

| Effect | Where | Job |
|---|---|---|
| Dark mode wipe (520 ms sweep, 220 ms fade) | Theme button, Ctrl+T, `/theme` | Shows the skin changing as one move instead of a flash |
| Number odometer (900 ms) | Title bar tokens today; TUI cost | Spend changes are seen, not missed |
| Text decode (about 16 ms a character) | Status line | Marks that the engine state just changed |
| Drag lift | Cowork board cards | Shadow and accent edge say the card is in your hand |
| Avatar fan out (260 ms) | Cowork role initials | Roles overlap at rest, spread with names on hover |
| Toast stack (200 ms in, 4 s life) | Bottom right; TUI top right | Turn results and errors without blocking the transcript |
| Swipe actions (180 ms snap) | Chat session rows | Drag left reveals Open and Hide |
| Check mark draw (420 ms) | Done cards, finished-turn toast, TUI status | Completion reads as a single stroke |
| Carousel depth (320 ms) | Chat model picker | The selected model sits forward; neighbours recede |
| Delete collapse (240 ms) | Cards, hidden sessions, closing toasts | The gap closes so the eye follows what moved |

Swipe, drag lift, fan out, and carousel need a pointer and pixel layout, so they exist in the desktop only.

## Copy

No em dash. No marketing buzzwords. Buttons name the action: Save key, Open folder, Reload keys, Send, Stop, Hide side, Hide chat, Before / after.

## Reasons

- Navy ground: the Hermes portal canvas Cedric asked for, so Chat, Dev, Cowork, the web app, and the TUI share one night instrument.
- Studio theme: warm dark ground closer to a coding-agent desk, still one accent.
- Ocean, tree, city, cyberpunk, gaming: Cedric asked for named skins. Each skin keeps one accent and AA muted text.
- Sky: the light skin, complete, with dark ink on a pale blue ground.
- Topbar gradient: theme identity only. It marks which skin is active. It is not used on cards or the transcript.
- Brand blue fill only on Send, Save key, and Start mission: one primary action per screen.
- Brand ink for focus and the active rail: a quieter second use of the same hue.
- Segoe UI: already on the Windows machine, readable at 14px.
- Consolas for code and the user terminal: paths and command output stay distinct from UI copy.
- Four-pane workbench: activity, explorer, editor, agent. That is the IDE job.
- Token strip: spend is visible without opening Usage. Numbers come from the gate ledger.
- Before/after: the first checkpoint snapshot against the file on disk now.
- Flat panels and hairlines: chrome stays out of the transcript.
- Dark default: this is a local coding tool used at a desk. Sky is the one light skin.
- Motion dial 2: Cedric asked for ten named interactions; each one has a job in the table above, and reduced motion removes all of them.
- One primary fill per screen: Send in Chat and Dev, Start mission in Cowork, Allow only while an approval waits.
- Purple on near-black in the native apps: it is the Infaix brand ground and accent, used once per screen as a fill and as the focus ring, never as a gradient or glow.
- Settings as an accordion with a section list: eight sections are too many to show open at once, and the list lets you jump without scrolling.
- Tags only for real states (mission status, skill source) and progress bars only for real counts (mission rounds).
