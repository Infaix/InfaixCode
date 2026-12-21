# InfaixCode desktop

Tauri 2 shell that opens the existing engine web UI in a native window titled **InfaixCode**.

The shell:

1. Attaches to a healthy local engine, or starts `node apps/engine/src/main.ts` if none is running
2. Reads discovery from `INFAIX_HOME/run/engine.json` or `~/.infaix/run/engine.json`
3. Navigates the webview to the local app
4. Hides to the tray on close; tray Open / Restart engine / Quit
5. Allows only one desktop instance
6. Leaves the engine running when the window hides or the app quits

Provider keys stay in the gate. The desktop process does not embed or print the engine token.

Paste keys in the Providers pane, or edit `%USERPROFILE%\InfaixCode\api-keys.env` and click Reload keys. Open a project folder from the top bar.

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

Closing the window hides it and leaves that engine running. Stop the engine with the pid in `$env:INFAIX_HOME\run\engine.json`.
