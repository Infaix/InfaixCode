# InfaixCode native desktop

Rust GPUI app with three tabs: **Chat**, **Dev**, and **Cowork**. Chat is sessions, conversation, and activity. Dev is files, code, agent, and a separate terminal. Cowork is the team list and the board. It starts or attaches to the local engine and leaves that engine running when the window closes.

The terminal client stays separate: `apps/cli-rs` (`infaix`). Inside Dev, the bottom pane is a user terminal. Agent commands stay in the Activity list and never type into that pane.

The engine, spend gate, and worker stay in Node. Provider keys stay in the gate.

## Keys and motion

| Key | Action |
|---|---|
| Enter | Send (Run in the terminal box) |
| Ctrl+1 / Ctrl+2 / Ctrl+3 | Chat / Dev / Cowork |
| Ctrl+T | Switch dark and light (wipe) |
| Ctrl+K | Commands strip |
| Ctrl+[ / Ctrl+] | Previous / next model in the Chat carousel |
| Ctrl+M | Reduce motion on or off |
| Esc | Close the commands strip, the skills sheet, the file finder, an open swipe |
| Tab / Shift+Tab | Move between controls; Enter or Space presses the focused one |
| Ctrl+Space | Voice input on or off (offline, Windows speech recognition) |
| Ctrl+/ | Skills sheet: pin up to four Infaix skills to your messages |
| Ctrl+P | Open a file by name (searches the whole project) |
| Ctrl+L | Jump to the agent box |
| Ctrl+, | Profile and settings |

Chat session rows: drag left to reveal Open and Hide. Hide only removes the row from this window; the engine has no delete endpoint. Cowork cards: drag between Queued, Working, and Done. Cowork runs a mission loop: type a goal, optionally a check command (needs Trust folder on), set the most rounds, press Start loop. The engine keeps running turns until the check passes, the agent says the goal is met, the same result repeats three times, or the rounds run out; loops survive an app or engine restart. In the CLI the same loop is `/loop <goal>` or `/loop --check npm test ; <goal>`, with `/missions` and `/stop <id>`.

Settings (avatar, top right) are saved to `~/.infaix/desktop.json`: name, theme, reduced motion, text size, voice language, default rounds, default skills, default model.

Set `INFAIX_REDUCED_MOTION=1` to start with motion off. The motion rules are in `DESIGN.md`.

## Launch

```powershell
$env:Path = "$env:USERPROFILE\.cargo\bin;" + $env:Path
cargo run --manifest-path apps/desktop-gpui/Cargo.toml
```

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
