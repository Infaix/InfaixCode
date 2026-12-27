# InfaixCode Rust CLI

Native terminal client for the local InfaixCode engine. The engine, spend gate, and worker stay in Node so spend safety and the existing test suite stay intact. This binary attaches over HTTP+SSE, the same way OpenCode and DeepSeek Harness keep one local host and many clients.

## Launch

```powershell
$env:Path = "$env:USERPROFILE\.cargo\bin;" + $env:Path
cargo run --manifest-path apps/cli-rs/Cargo.toml --
```

Headless:

```powershell
cargo run --manifest-path apps/cli-rs/Cargo.toml -- -p "hello" --model echo/echo --output-format json
```

| Key | Action |
|---|---|
| Enter / Shift+Enter | Send / new line |
| Ctrl+P or `/` | Commands. Up and Down choose, Enter picks |
| Ctrl+N | Models. Type to narrow the list, Ctrl+F marks a favourite. The app shows the same favourites |
| Ctrl+E | Effort, if the model has levels |
| Ctrl+R | Sessions |
| Shift+Tab | Mode: ask first, auto edit, plan |
| Esc | Stop the turn |
| y / n | Answer a request |
| Ctrl+O | Full tool output |
| Ctrl+T | Dark and light |

`/trace` shows what ran, how long it took, who allowed it and what it cost. Closing the window leaves the engine running. `NO_COLOR=1` turns colours off, `INFAIX_REDUCED_MOTION=1` turns movement off.

The names under the message box open the same lists with a click. `INFAIX_MOUSE=0` or `/mouse off` gives the mouse back to the terminal, for example to mark text; most terminals also let you mark text with Shift held.

While an agent works, the part above the message box shows the time, the tokens, its subagents and their commands: a fading white dot works, `?` waits for you, `✓` is done, `■` was stopped, `×` failed. Token counts come from the provider; `about` in front means an estimate. Passwords and keys in commands are hidden there. The question that asks for your OK shows the real command.

| Command | What it does |
|---|---|
| `/model`, `/effort`, `/mode`, `/skills` | Lists to pick from |
| `/use <skill> <task>` | The agent has to use this skill |
| `/update` | A new InfaixCode, fresh models, newer extensions |
| `/memory` | What the agent remembers for this folder, and the suggestions that wait for your answer. Choosing a note asks before it is forgotten |
| `/memory add <text>` | Saves a note for this folder |
| `/jobs` | The commands running in the background in this chat. Choosing a running one asks before it is stopped |
| `infaix model`, `infaix effort`, `infaix skills` | The same without the full screen |
| `infaix update [check]`, `infaix update models`, `infaix update skills` | Look, or install after a question. `--yes` answers it in a script |
| `infaix -p "…" --skill NAME --stdin` | One task with a skill, and text from a pipe |

Also: `infaix flows`, `infaix mcp`, `infaix trace <session>`. See `infaix --help`.

Paste a provider key without printing it:

```powershell
cargo run --manifest-path apps/cli-rs/Cargo.toml -- providers set-key nvidia
```

The Node CLI (`npm run infaix`) stays available for the existing headless test suite.

Editor bridge (Agent Client Protocol on stdio). Turns use `echo/echo` so a client cannot spend money through this adapter yet:

```powershell
cargo run --manifest-path apps/cli-rs/Cargo.toml -- acp
```
