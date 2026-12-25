# Windows app, installer and release updater: plan

**Goal:** people install InfaixCode v1.0.0 from one `.exe`, start it from a shortcut, get later versions through the
update button, and can remove it cleanly. Their data is never touched.

This is the one plan for this work. The lead session writes the code; other agents only research and review.

## What is there

- `apps/desktop-gpui` (Rust, GPUI) and `apps/cli-rs` (Rust) start `apps/engine` (TypeScript that Node 24 runs directly,
  no npm packages). The engine starts `apps/gate` and `apps/worker`.
- It runs only from a git checkout today, with Node from the PATH. `apps/updater` pulls from git and builds with cargo.
- User data is in `~/.infaix`, `~/InfaixCode` (keys) and `%LOCALAPPDATA%\InfaixCode` (sandbox). None of it is in the
  program folder.
- The GitHub repository is public, so releases can be read without a login.

## Choices

| What | Choice | Why |
|---|---|---|
| Installer | NSIS 3, per user, no administrator | Works for any files, so Rust, Node and TypeScript fit in one. Tauri's bundler or MSIX would need another app shell or a paid certificate. |
| Node | the official `node.exe`, exact version and SHA-256 pinned | Users need no Node. One pinned runtime for everybody. |
| C runtime | linked into the programs | A clean Windows has no `VCRUNTIME140.dll`. |
| Updates | our own updater reads `update.json` of the latest GitHub release | It already has the button, the progress lines, the stop, and the backup. Checkouts keep updating through git. |
| Trust | `update.json` signed with Ed25519, and the installer's size and SHA-256 inside it | A stolen GitHub token alone cannot ship an update. A Windows certificate is optional on top. |
| Version | `package.json` is the one source; a script writes and checks the rest | App, installer and release cannot drift apart. |

## Layout after installing

```
%LOCALAPPDATA%\Programs\InfaixCode\
  uninstall.exe
  app\                 replaced as a whole by an update
    InfaixCode.exe     the desktop app
    infaix.exe         the command line app
    release.json       marks an installed copy: version, commit
    runtime\node.exe
    apps\ packages\ package.json licenses\
%LOCALAPPDATA%\InfaixCode\updates\   downloads
%LOCALAPPDATA%\InfaixCode\logs\      install.log, update.log
```

## How an update goes

1. `check`: fetch `update.json` and its signature, verify, compare versions. Never goes back to an older version.
2. `apply`: download to a `.part` file (goes on where it stopped), check size and SHA-256, then rename.
3. `finish`: stop the engine (refused while an agent works), back up the databases, check the file again, start the
   installer silently. The app closes.
4. The installer unpacks beside the old version, then swaps two folder names. If anything fails, the old one goes back
   and starts again.

## Blockers for the first public release (only Cedric can settle them)

1. The update signing key: made once, with the private half kept safe.
2. A licence for the repository. There is none, and an installer has to say what people may do with it.
3. A Windows signing certificate is optional. Without it, SmartScreen warns at the first start.

## Steps

- [x] Version script, version 1.0.0 everywhere, version shown by every program
- [x] Programs find the bundled Node and the app folder
- [x] Package script: stage, licences, installer, `update.json`, checksums
- [x] Installer and uninstaller
- [x] Release updater, app and CLI texts
- [x] Release workflow and documentation
- [x] Tests: versions, manifest, signature, download, staging; then install, upgrade, update, failure and uninstall for real
