# InfaixCode native desktop

Rust GPUI app with three tabs: **Chat**, **Dev**, and **Cowork**. It starts or attaches to the local engine and leaves that engine running when the window closes.

The terminal client stays separate: `apps/cli-rs` (`infaix`). Inside Dev, the bottom pane is a user terminal. Agent commands stay in the Activity list and never type into that pane.

The engine, spend gate, and worker stay in Node. Provider keys stay in the gate.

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
