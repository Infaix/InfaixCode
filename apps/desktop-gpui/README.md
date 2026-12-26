# InfaixCode native desktop

Rust GPUI app. The **Editor** is the main window: files, code, agents, Git and a terminal. **Chat** and **Cowork** stand beside it on the left edge. Chat is sessions and conversation. Cowork is a team that works through a flow you draw, or one agent that loops until a goal is met. It starts or attaches to the local engine and leaves that engine running when the window closes.

The terminal client stays separate: `apps/cli-rs` (`infaix`). In the editor, the bottom pane is a user terminal. Agent commands show under Activity, next to it, and never type into it.

The engine, spend gate, and worker stay in Node. Provider keys stay in the gate.

## Keys and motion

| Key | Action |
|---|---|
| Ctrl+Enter | Send the message (Cmd+Enter on a Mac) |
| Enter | New line in the message box. In one-line fields and the terminal it confirms |
| Ctrl+. | Stop the running turn |
| Ctrl+Shift+M | Choose a model: search every synced model, or show free ones only |
| Ctrl+Y / Ctrl+N | Allow / deny the tool call that is waiting |
| Up / Down | Move in the model and file lists |
| Ctrl+1 / Ctrl+2 / Ctrl+3 / Ctrl+4 / Ctrl+5 | Editor / Chat / Cowork / Map / Marketplace |
| F10 | Menu bar; arrows and Enter move through it |
| Ctrl+T | Switch dark and light (wipe) |
| / | In the message box: commands, their values and skills. Up and Down choose, Tab fills in, Enter runs |
| Ctrl+K | Command menu: search actions, sessions and `/ecc:` commands |
| Ctrl+Shift+N | New session |
| Tab, then Enter or Delete on a session | Open it, or delete it (with Undo) |
| Alt+Left, mouse back button | Back to where you were. Hold the mouse button to peek, Esc cancels |
| Ctrl+[ / Ctrl+] | Previous / next model in the Chat carousel |
| Ctrl+M | Reduce motion on or off |
| Esc | Close the open sheet, the review, an open swipe |
| Tab / Shift+Tab | Move between controls; Enter or Space presses the focused one |
| Ctrl+Space | Voice input on or off (on this computer, with the speech model you chose) |
| Ctrl+Shift+Space, in any program | Dictation, once it is on in Settings, Voice input. Hold and speak, or press twice (Windows) |
| Ctrl+O | Open a folder |
| Ctrl+6 | Stats: tokens, prices, skills, achievements, pet |
| Ctrl+/ | Skills sheet: pin up to four Infaix skills to your messages |
| Ctrl+P | Open a file by name (searches the whole project) |
| Ctrl+L | Jump to the agent box |
| Ctrl+S / Ctrl+W | Save / close the file |
| Ctrl+F, F3 | Find in the file, next match |
| Ctrl+Shift+E / F / G / X / O | Files / Search / Git / Extensions / Outline |
| Ctrl+D, Ctrl+Shift+L | Add a cursor at the next match, at every match |
| Ctrl+Alt+Up / Down, Alt+click | Add a cursor |
| Ctrl+Shift+[ / ] | Fold / unfold the block; or click the arrow beside the line number |
| F12, Shift+F12, F2 | Definition, all references, rename (needs a language server) |
| Ctrl+I | Ask the agent to change the selected code |
| Alt+J / Alt+K | Next / previous agent change in the file |
| Alt+Enter / Shift+Alt+Enter | Keep / undo that change |
| Ctrl+\ | Split the editor |
| Ctrl+B / Ctrl+Alt+B / Ctrl+J | Show or hide files / agent / terminal |
| Ctrl+Shift+A | Activity: what the agent did, for how long, at what cost |
| Ctrl+, | Profile and settings |

## Editor

- **Agent changes:** lines the agent added are green in the file itself, with a bar below to keep or undo each change, or the whole file.
- **"@" in a message:** a file, `@problems`, `@changes`, `@selection` or `@terminal`.
- **In a copy:** starts an agent in a Git worktree of its own, with your uncommitted work included. Several can run at once. Nothing reaches your project until you press Bring into the project; Take out again undoes that.
- **Git:** stage, commit, push, pull, sync, branches, stashes, history and publish to GitHub (through `gh`). Only in folders you trust. A push is never forced, and a discard can be undone.
- **Suggestions while typing** are off until you turn them on in Settings, Suggestions. They use Ollama, llama.cpp or any model you have, and stop at $0.25 a day.
- **Languages:** 14 with a full grammar and about 60 with a simple one (`src/languages.rs`). Add your own as a small JSON file: Settings, Languages shows how, and says which compilers and runtimes are missing.
- **Run and Preview** beside the tabs: runs the open file with the tool on your computer, shows Markdown formatted, opens web pages in your browser. Only in folders you trust.
- **Extensions:** colour themes and snippets from [Open VSX](https://open-vsx.org), and agent tools from the [MCP registry](https://registry.modelcontextprotocol.io). Programs inside VS Code extensions do not run here.
- **Language servers** are used when installed (rust-analyzer, typescript-language-server, pyright, gopls, clangd), only in trusted folders.
- **Layout:** drag a panel's name to another edge, drag the lines between panels, View, Reset the layout puts it back.

## Chat and Cowork

- **Delete a chat or agent:** the × on its tab or row, or Delete on a focused row. Undo stays for a few seconds, then it is gone for good. If you close the app before that, it is deleted at the next start. One that is still working cannot be deleted. What it spent stays in the spend record.
- **Past** in the agent panel lists earlier agents, with search and pins.
- **Chat:** rename, copy, open in the editor, ask again, or make it a goal for Cowork.
- **Compare:** the same question to up to three models side by side. They only read files then, and each one counts towards your spending.
- **Room** (Cowork) shows what your teammates did as one conversation, and lets you write to one of them.
- **New flow** offers five ready-made ones: build and review, plan first, fix until the tests pass, bug hunt, research and write. Earlier runs keep their cost.

Cowork cards: drag between Queued, Working, and Done. Cowork runs a mission loop: type a goal, optionally a check command (needs Trust folder on), set the most rounds, press Start loop. The engine keeps running turns until the check passes, the agent says the goal is met, the same result repeats three times, or the rounds run out; loops survive an app or engine restart. In the CLI the same loop is `/loop <goal>` or `/loop --check npm test ; <goal>`, with `/missions` and `/stop <id>`.

Settings (avatar, top right, 21 sections with search) are saved to `~/.infaix/desktop.json`.

Set `INFAIX_REDUCED_MOTION=1` to start with motion off. The motion rules are in `DESIGN.md`.

On a Mac, read Cmd for Ctrl (except Ctrl+Space and Ctrl+Tab).

## Map

Every file is a dot, every import a line, in the style of Obsidian's graph view (its look only, no code). The engine reads the import lines (`apps/engine/src/codemap.ts`, `coderefs.ts`): TypeScript, JavaScript, Rust, Python, Go, Java, Kotlin, C, C++, CSS, HTML, PHP, Ruby and Markdown. It uses patterns, not a compiler, so an unusual import can be missed. Nothing is run and no model is asked.

- Point at a dot to see its links. Click to pick it, double-click to open the file. Drag dots or the empty space, scroll to zoom.
- Keys, once the map has the focus: arrows move, + and - zoom, 0 fits everything, Enter opens the picked file, Escape goes back.
- "Only around this" shows one file and what is up to five links away. The file list's right-click menu has "Show in the map".
- Settings: documents, outside packages and files without links, colour by folder, arrows, names, sizes and forces. At most 6,000 files.

## Updating

The Update button appears in the title bar when GitHub has something new. Settings, Updates and about, checks by hand; `infaix update` does the same in a terminal. It needs git and Rust, because it builds the new version on your computer.

- It only moves forward to what GitHub has. It stops and says why when you edited a file the update changes, or have commits GitHub does not.
- A version that does not build is undone, and the old program is put back. An update that was cut off (a crash, a power cut) is cleaned up the next time the app looks for updates.
- One update runs at a time, and the engine is not stopped while an agent works.
- The engine keeps running when you close the window. When it is older than the code on disk, a **Restart engine** button appears in the title bar.
- Before the new version opens your data, sessions, settings and the spend record are copied to `~/.infaix/backups` (the last five are kept). Keys are never copied.

## Team flows

Add teammates with a job, then steps: an agent step, a check (a command; needs Trust folder), or your OK. Drag from a dot under a step to join it to another. A step can repeat six times, so a loop back always ends. Results move along the lines. At most three steps work in one folder at once, and six over all flows; the rest wait. Flows can also run on a schedule while the app or engine is running. Everything is in `~/.infaix/team.json`.

## Tool servers

Settings, Tools turns on a browser for agents ([Playwright MCP](https://github.com/microsoft/playwright-mcp), a fixed version, downloaded with npm the first time). It is separate from your own browser and asks before every use. Add others with `infaix mcp add <name> <command> [args]`. A tool server is a program that runs as you: only add ones you trust.

## Models

The button in the message box opens a dropdown: favourites, recent ones, then each provider. "Compare prices" (Ctrl+Shift+M) opens the full list. An agent you open again goes on with the model it used last.

**Automatic** is the first line of the dropdown. It uses the order you set in Settings, Models: when one model reaches its limit or cannot answer, the next one goes on with the same chat, and a line says so. Finished steps are not repeated. The next provider gets the whole conversation. Pay-per-use models are never used this way, and your own spending caps still stop everything. A model you picked yourself never changes on its own; the app offers "Go on with" instead.

**Local models** (Settings) connects LM Studio and Ollama, starting them when they are installed but not running. It lists a few models worth trying with their download size, and takes any Hugging Face name with GGUF in it. They are free, so they can stand last in your order for when everything online is used up. The app gives them 32k tokens of room for a conversation; a model you loaded yourself in LM Studio is used as you loaded it.

The small meter beside Send shows how full the conversation is. Older messages are summarised by themselves at 85% (Settings, Models), or when you press the meter.

**Other agents** (Settings) puts Claude Code, Codex, OpenCode, Antigravity, Gemini CLI, Cursor, GitHub Copilot and Hermes in the model menu, when they are installed and you turn them on. They work with their own login and plan, so spending caps here cannot stop them. Their questions appear like those of our own agent. Rules in their own settings still count.

**Sandbox and checks** (Settings) lets agents run commands without asking, in a sandbox that can write only to the project and a temp folder. It needs a disk with file permissions, so not a FAT32 USB stick, and it is off until you turn it on. The page says what it cannot stop on your computer. The second switch sends errors from language servers back to a working agent.

A message you wrote to a working agent waits above the box until it is read. **Take back** puts it into the box again; in the CLI that is `/takeback`.

NVIDIA and OpenCode Go need one switch under Settings, API keys ("I have free access", "I pay for this plan") before their models are used. Leave "Use balance" off at OpenCode: with it on, they charge you after the limit, and the app cannot see that.

The gate refreshes every provider's model list by itself: at start and then every half hour for lists older than six hours. `infaix models sync` still forces it.

The model list (Ctrl+Shift+M) is grouped by provider. A star keeps a model on top, and recent ones follow.

## API keys

Settings, API keys: paste a key and the app asks the provider for its models. A key the provider refuses is not saved, and the one you had stays. NVIDIA and OpenCode show their lists to anyone, so a wrong key there only shows when you send a message.

Keys are kept in `%USERPROFILE%\InfaixCode\api-keys.env` on your computer, never in the project. It is a plain file, so other programs you run can read it (OD-22, OD-25). A key found in an environment variable is offered, and used only after you say so.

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

## Memory, skills and background commands

- **Between messages** the agent keeps what it read and ran, shortened when it is long.
- **Notes:** the agent can propose a fact about the project. It is used only after you press Remember. Settings, Memory lists, changes and forgets them.
- **Skills:** the agent finds and reads skills by itself. After a longer job that went well you can let it write one; you read it before it is saved.
- **Background commands** (a dev server, a watcher) keep running after the reply and show above the message box with a Stop button.
