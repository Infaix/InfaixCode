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
| Ctrl+R | Sessions |
| Shift+Tab | Mode: ask first, auto edit, plan |
| Esc | Stop the turn |
| y / n | Answer a request |
| Ctrl+O | Full tool output |
| Ctrl+T | Dark and light |

`/trace` shows what ran, how long it took, who allowed it and what it cost. Closing the window leaves the engine running. `NO_COLOR=1` turns colours off, `INFAIX_REDUCED_MOTION=1` turns movement off.

Also: `infaix update`, `infaix flows`, `infaix mcp`, `infaix trace <session>`. See `infaix --help`.

Paste a provider key without printing it:

```powershell
cargo run --manifest-path apps/cli-rs/Cargo.toml -- providers set-key nvidia
```

The Node CLI (`npm run infaix`) stays available for the existing headless test suite.

Editor bridge (Agent Client Protocol on stdio). Turns use `echo/echo` so a client cannot spend money through this adapter yet:

```powershell
cargo run --manifest-path apps/cli-rs/Cargo.toml -- acp
```
