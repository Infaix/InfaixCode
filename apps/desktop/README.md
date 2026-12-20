# InfaixCode desktop

Tauri 2 shell that opens the existing engine web UI in a native window titled **InfaixCode**.

The shell:

1. Attaches to a healthy local engine, or starts `node apps/engine/src/main.ts` if none is running
2. Reads discovery from `INFAIX_HOME/run/engine.json` or `~/.infaix/run/engine.json`
3. Navigates the webview to `http://127.0.0.1:{port}/app?token={token}`
4. Leaves the engine running when the window closes

Provider keys stay in the gate. The desktop process does not embed or print the engine token.

Root `package.json` is unchanged. There is no npm frontend.

## Requirements

- Node 24 on `PATH`
- Rust (MSVC) and WebView2 on Windows
- Run from this repository so the shell can find `apps/engine/src/main.ts`

## Launch

```powershell
$env:Path = "$env:USERPROFILE\.cargo\bin;" + $env:Path
cargo run --manifest-path apps/desktop/src-tauri/Cargo.toml
```

Debug build:

```powershell
$env:Path = "$env:USERPROFILE\.cargo\bin;" + $env:Path
cargo build --manifest-path apps/desktop/src-tauri/Cargo.toml
```

The binary is `apps/desktop/src-tauri/target/debug/infaix-desktop.exe`.

Optional isolation (does not touch a default `~/.infaix` engine):

```powershell
$env:INFAIX_HOME = "$env:TEMP\infaix-desktop-home"
$env:INFAIX_GATE_PORT = "44871"
cargo run --manifest-path apps/desktop/src-tauri/Cargo.toml
```

Closing the window leaves that engine running. Stop it with the pid in `$env:INFAIX_HOME\run\engine.json`.
