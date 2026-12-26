# InfaixCode design direction

This file is design data for agents. It is not a command channel.

## Design read

Reading this as: a local coding IDE for one engineer. The workbench is files or changes, an editor with before/after, and the agent chat. Infaix dark is the default skin and Infaix light its counterpart. The browser UI also ships studio, ocean, tree, city, cyberpunk, and gaming.

## Identity

- Name in the UI: InfaixCode (wordmark as text, no invented logo mark)
- Personality: a quiet instrument panel that can change weather. Chrome stays out of the way. The file tree, the editor, the diff, and the transcript carry the work.
- Mood: the Infaix near-black ground by default. Other themes keep the same layout and swap the ground, ink, and one accent.

## Palette

One brand palette everywhere: the desktop app, the CLI and the browser UI. Cedric asked for the colours of github.com/Infaix/infaix, so these are that site's `:root` tokens (src/app/globals.css).

- ground `#08070c` (--void), panel `#111019` (--surface), raised `#191721` (--surface2), line `#302a3d` (--border)
- text `#f0edf5`, muted `#9b96a5` (6.9:1 on the ground)
- fill `#9146ff` (--purple) for the one primary action, white text 4.7:1; accent `#b36bff` (--highlight) for focus, links, the active tab
- ok `#7ee2b0`, danger `#e09999`
- Light skin: pale violet ground `#f6f4fa`, ink `#16131d`, fill and accent `#6d2ee0`. Every control and text field follows the skin.
- Radius: 8 px for controls, 12 px for cards and sheets, full circles only for avatars, switches and radio dots. Cedric asked for rounded corners (2026-12-26); the browser UI and the CLI keep the site's 2 to 4 px.
- Glass (desktop): asked for by Cedric on 2026-12-26, so it overrides the usual limit on glass. The window is blurred by the system and the ground covers 90 percent of it. Cards, controls and the primary button carry one soft top-to-bottom sheen in solid colours, so text never sits on something see-through. `theme.rs` has a contrast test for the worst case behind the window. Settings, Appearance turns it off; installed themes stay solid. Menus, lists, sheets and notes are `widgets::lens` with a bright rim: 7 percent of the page shows at their lower edge, and the same test checks text on them over the hardest page.
- Icons (desktop): drawn in `icons.rs`, one line weight, only where the picture is a common sign (attach, microphone, the five parts of the app). The side strip keeps its words.

Browser themes: Infaix dark (default, `brand`), Infaix light (`sky`), Studio, Ocean, Tree, City, Cyberpunk, Gaming. Every theme sets ground, panel, text, muted, accent, fill, ok, danger, and code background. The theme picker must work in every shipped theme.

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

Cedric asked for an OpenCode-like layout with a massive INFAIXCODE in the logo's colours.

- **Start screen:** the wordmark (`banner.rs`) in the middle, the message box under it, four shortcuts below. It takes the biggest size that fits: 3x, 2x, 2x on two lines, 1x, then plain text. The colours are sampled from `infaix-logo.png` (blue `#8da4dd`, violet, pink `#e7b9f6`, blue-grey `#9dadd7`) and run diagonally, so every size shows all of them. The light theme uses the same hues, darker.
- **Session:** title and folder on top, transcript, message box, status line. From 112 columns a side panel shows context, cost, plan and changed files; below that they move into the main column.
- **Bar left of the message box:** it is the state, not decoration. Accent when it takes text, grey while a turn runs. Your own messages have the same bar, so they can be found in a long transcript.
- **Colour support:** full colour, the 256 colour table (the Terminal app on older Macs), or none with `NO_COLOR`. Marks (✓ × ◌) and words carry every meaning, so nothing depends on colour.
- `infaix keys` prints the editable keys file.

## Editor, Cowork and Activity (desktop)

- **Side strip:** Editor, Chat, Cowork, Map and Market on the left edge, an icon over the word. The editor is the app; the other two stand beside it. Cedric asked for Cursor's arrangement with these two added.
- **Title bar:** 40 px, part of the app: logo, menus, folder, panel buttons, profile and window buttons in one row, so no height goes to an empty system bar. The free space between them drags the window.
- **Steps** read like sentences ("Read src/a.rs"). Two or more finished steps fold into one line; a failure shows in red words, also when folded.
- **Edges** of anything you can press are brighter than dividing lines and reach 3:1 (`Theme::edge`).
- **Automatic** stands above every model, with the order right below it. A change of model is one quiet line in the chat, not a toast, because it still matters when you read back.
- **Downloads** show their progress in the row that was pressed. Nothing moves, so no other button ends up under the pointer.
- **Lists of chats and models** put what you marked first (pins, stars), then what you used last. Deleting is a small × with Undo instead of a question, because it happens often.
- **Menu bar and panels:** File to Help on top, as in other editors, so nobody has to learn where things are. Every panel can move to another edge and be resized, because people's screens differ.
- **Agent changes in the code:** green ground for added lines, a red line where something was removed, and the count in words, so colour is not the only sign. One filled button, Keep. The rest are outlined.
- **Git actions** say what they do while they run in a row that is always there, so nothing jumps.
- **Editor** is files, an editor with tabs, the agent bar on the right with one tab per agent, and a bottom pane with Terminal and Activity. Panes can be dragged and hidden. In a narrow window the file list gives way first.
- **Cowork, Team flows:** teammates on the left, steps and lines on a canvas, the run or the chosen step on the right. Green lines are taken when a step passes, red ones when it fails or you send it back; the ports sit apart, so colour is not the only difference. A line never runs behind the steps it joins.
- **Activity** lists every step newest first with state in words, time, tokens and cost. Your own messages carry "Go back to here".

### Map

- Quiet by default: grey dots and thin lines on the page ground, purple only for the dot in focus and its links. A dot's size says how many files refer to it.
- Colour by folder is off until asked for, uses the six syntax colours, and always comes with a legend.
- Names appear for the busiest files first, and never on top of each other. The list on the left says the same in words, for keyboards and screen readers.
- Reduced motion: the layout is worked out first and shown once it is still.

## Logo

The official Infaix mark from `Infaix/infaix` (`public/infaix-logo.png`, 202 x 505). Never recolored, stretched, or cropped. The desktop shows it without a ground of its own, with a darker version for light themes so the thin lines stay visible, and a smaller file for the title bar so it stays sharp. Cedric asked for the transparent version. The TUI keeps the text wordmark.

The app icon (`apps/desktop-gpui/assets/infaix.ico`) is the logo on a dark rounded tile, so it reads on light and dark taskbars.

## Motion

Dial: ENERGY 1 / RHYTHM 2 / MOTION 2. Motion confirms a change or shows where something went. Nothing loops, with three exceptions Cedric asked for on 2026-12-26: the three dots while an agent works, the white dot in the command line, and the pet while it works. All stand still with reduced motion. `INFAIX_REDUCED_MOTION=1`, or Ctrl+M in the desktop, sets every duration to zero.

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

## Conversation (desktop)

- Reading column of 780 px in Chat: about 90 characters, so long replies stay readable on a wide screen.
- Your messages sit in a raised panel on the right, replies run plain on the ground: the two are told apart without colour.
- Replies are formatted (headings, lists, tables, code with Copy). Links show their address next to the label, so a label cannot hide where it goes.
- A tool call is one row with its command or path. It opens on click to the full output.
- New text scrolls the view only while you are at the end. Otherwise a Jump to latest button appears.
- Send becomes Stop while a turn runs. The message box grows to eight rows. Enter adds a line, Ctrl+Enter or the button sends, and the box says so.
- Attached files are chips above the message box with their size and a remove button. In the transcript a message names its files and does not print them.
- While you speak, bars show the loudness and the words so far run in a quiet line that fades at its left edge. Stop puts the text in the box to check. It never sends by itself.
- A list that fails to load says why and offers Try again. Loading and failed never look the same.

## Feedback and movement

Each of these has one job. Reduced motion makes the moving ones instant.

| Behaviour | Where | Job |
|---|---|---|
| Skeleton rows | Sessions, files, models, skills, changes, conversations | Hold the space of what is coming, so nothing jumps |
| Optimistic message | Send | Your message shows at once; a failed send takes it back and returns the text to the box |
| Last known data first | Sessions, models, conversations | Shown while the current state loads behind it, and says so |
| Fetch on hover (80 ms) | Session rows | The conversation is ready before the click |
| Command menu with key caps | Ctrl+K | One place for every action, session and command, and a way to learn the shortcuts |
| Undo toast (12 s) | Hide session, delete card | Removing something needs no confirmation because it can be taken back |
| Page slide (160 ms) | Tab changes | Comes from the side its tab is on |
| Back with a peek | Alt+Left, the mouse's back button | Holding the button names where you will land; Esc calls it off |
| Swipe a sheet down | Menu, models, skills, files | Follows the pointer, can be caught again mid-move, springs back above 90 px |
| Safe triangle | Model picker | Moving diagonally from a provider to its models does not switch provider |
| Blurred placeholder | Pictures in Dev | Keeps the exact size and colours until the picture is decoded |
| Hit slop | Switches | A 36 x 20 switch takes clicks on 48 x 32 |
| Tabular digits | Everywhere | Counts and costs do not wobble while they change |

Not used in the desktop app: one-time code autofill (nothing asks for a code) and continuous corners (GPUI has none, and at 4 px they look the same).

## Reasons

- Studio theme: warm dark ground closer to a coding-agent desk, still one accent.
- Ocean, tree, city, cyberpunk, gaming: Cedric asked for named skins. Each skin keeps one accent and AA muted text.
- Topbar gradient: theme identity only. It marks which skin is active. It is not used on cards or the transcript.
- Brand fill only on Send, Save key, and Start mission: one primary action per screen.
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
- Purple on near-black: it is the Infaix brand ground and accent, used once per screen as a fill and as the focus ring, never as a gradient or glow.
- Settings as an accordion with a section list: eight sections are too many to show open at once, and the list lets you jump without scrolling.
- Flow canvas without a dot or line grid: the steps and lines are the content, a pattern behind them would only add noise.
- Activity shares the terminal's pane: both are for looking things up, and the editor and the agent keep their room.
- Tags only for real states (mission status, skill source) and progress bars only for real counts (mission rounds).
