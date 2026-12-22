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

Interactive keys: Enter send, Shift+Enter newline, Esc interrupt, Shift+Tab mode, `y`/`n` on a pending approval, `/help`, `/quit`. The TUI is navy, with the transcript as the main pane and the folder in the header. Closing the TUI leaves the engine running.

Paste a provider key without printing it:

```powershell
cargo run --manifest-path apps/cli-rs/Cargo.toml -- providers set-key nvidia
```

The Node CLI (`npm run infaix`) stays available for the existing headless test suite.

Editor bridge (Agent Client Protocol on stdio). Turns use `echo/echo` so a client cannot spend money through this adapter yet:

```powershell
cargo run --manifest-path apps/cli-rs/Cargo.toml -- acp
```
