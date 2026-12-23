# InfaixCode native desktop

Rust GPUI app with three tabs: **Chat**, **Dev**, and **Cowork**. Chat is sessions, conversation, and activity. Dev is files, an editor, the agent and a terminal. Cowork is a team that works through a flow you draw, or one agent that loops until a goal is met. It starts or attaches to the local engine and leaves that engine running when the window closes.

The terminal client stays separate: `apps/cli-rs` (`infaix`). Inside Dev, the bottom pane is a user terminal. Agent commands show under Activity, next to it, and never type into it.

The engine, spend gate, and worker stay in Node. Provider keys stay in the gate.

## Keys and motion

| Key | Action |
|---|---|
| Enter | Send (Run in the terminal box) |
| Shift+Enter | New line in the message box |
| Ctrl+. | Stop the running turn |
| Ctrl+Shift+M | Choose a model: search every synced model, or show free ones only |
| Ctrl+Y / Ctrl+N | Allow / deny the tool call that is waiting |
| Up / Down | Move in the model and file lists |
| Ctrl+1 / Ctrl+2 / Ctrl+3 | Chat / Dev / Cowork |
| Ctrl+T | Switch dark and light (wipe) |
| Ctrl+K | Command menu: search actions, sessions and `/ecc:` commands |
| Ctrl+Shift+N | New session |
| Tab, then Enter or Delete on a session | Open it, or hide it (with Undo) |
| Alt+Left, mouse back button | Back to where you were. Hold the mouse button to peek, Esc cancels |
| Ctrl+[ / Ctrl+] | Previous / next model in the Chat carousel |
| Ctrl+M | Reduce motion on or off |
| Esc | Close the open sheet, the review, an open swipe |
| Tab / Shift+Tab | Move between controls; Enter or Space presses the focused one |
| Ctrl+Space | Voice input on or off (offline, Windows speech recognition) |
| Ctrl+/ | Skills sheet: pin up to four Infaix skills to your messages |
| Ctrl+P | Open a file by name (searches the whole project) |
| Ctrl+L | Jump to the agent box |
| Ctrl+Shift+L | Add the selected code to your message |
| Ctrl+S / Ctrl+W | Save / close the file |
| Ctrl+F, F3 | Find in the file, next match |
| Ctrl+B / Ctrl+Alt+B / Ctrl+J | Show or hide files / agent / terminal |
| Ctrl+Shift+A | Activity: what the agent did, for how long, at what cost |
| Ctrl+, | Profile and settings |

Chat session rows: drag left to reveal Open and Hide. Hide only removes the row from this window; the engine has no delete endpoint. Cowork cards: drag between Queued, Working, and Done. Cowork runs a mission loop: type a goal, optionally a check command (needs Trust folder on), set the most rounds, press Start loop. The engine keeps running turns until the check passes, the agent says the goal is met, the same result repeats three times, or the rounds run out; loops survive an app or engine restart. In the CLI the same loop is `/loop <goal>` or `/loop --check npm test ; <goal>`, with `/missions` and `/stop <id>`.

Settings (avatar, top right) are saved to `~/.infaix/desktop.json`: name, theme, reduced motion, text size, voice language, default rounds, default skills, default model.

Set `INFAIX_REDUCED_MOTION=1` to start with motion off. The motion rules are in `DESIGN.md`.

On a Mac, read Cmd for Ctrl (except Ctrl+Space and Ctrl+Tab).

## Updating

The Update button appears in the title bar when GitHub has something new. Settings, Updates and about, checks by hand; `infaix update` does the same in a terminal. It needs git and Rust, because it builds the new version on your computer.

- It only moves forward to what GitHub has. It stops and says why when you edited a file the update changes, or have commits GitHub does not.
- A version that does not build is undone, and the old program is put back. An update that was cut off (a crash, a power cut) is cleaned up the next time the app looks for updates.
- One update runs at a time, and the engine is not stopped while an agent works.
- Before the new version opens your data, sessions, settings and the spend record are copied to `~/.infaix/backups` (the last five are kept). Keys are never copied.

## Team flows

Add teammates with a job, then steps: an agent step, a check (a command; needs Trust folder), or your OK. Drag from a dot under a step to join it to another. A step can repeat six times, so a loop back always ends. Results move along the lines. At most three steps work in one folder at once, and six over all flows; the rest wait. Flows can also run on a schedule while the app or engine is running. Everything is in `~/.infaix/team.json`.

## Tool servers

Settings, Tools turns on a browser for agents ([Playwright MCP](https://github.com/microsoft/playwright-mcp), a fixed version, downloaded with npm the first time). It is separate from your own browser and asks before every use. Add others with `infaix mcp add <name> <command> [args]`. A tool server is a program that runs as you: only add ones you trust.

## Models

The gate refreshes every provider's model list by itself: at start and then every half hour for lists older than six hours. `infaix models sync` still forces it.

## ECC

[ECC](https://github.com/affaan-m/ECC) (MIT) is built in as text: 278 skills, 22 rule sets, 70 subagents and 66 commands, listed in `apps/engine/ecc/SOURCE.md`. Its scripts and hooks are not included and nothing from it runs by itself.

- **Skills and rules:** Ctrl+/, source ECC.
- **Commands:** type `/ecc:plan add a login page`, or find them with Ctrl+K. Also in the CLI, where Tab completes them.
- **Subagents:** the agent is offered seven general ones plus the specialists for your project's language, and can call the rest by name. Each uses your model, at most $0.50, and counts towards the session cap.
- **Off switch:** Settings, Skills, "ECC subagents and commands".

Update it with `node scripts/vendor-ecc.mjs <unpacked ECC folder> <commit>`.

## Launch

```powershell
$env:Path = "$env:USERPROFILE\.cargo\bin;" + $env:Path
cargo run --manifest-path apps/desktop-gpui/Cargo.toml
```

On a Mac (Xcode command line tools, Rust and Node 24 installed):

```sh
cargo run --release --manifest-path apps/desktop-gpui/Cargo.toml
```

The Mac version has not been tried on a real Mac yet. The Build workflow on GitHub (Actions, Build, Run workflow) builds and tests both systems.

Isolated run:

```powershell
$env:INFAIX_HOME = "$env:TEMP\infaix-gpui-home"
$env:INFAIX_GATE_PORT = "44872"
cargo run --manifest-path apps/desktop-gpui/Cargo.toml
```

Editor bridge for Zed and other ACP clients:

```powershell
cargo run --manifest-path apps/cli-rs/Cargo.toml -- acp
```
