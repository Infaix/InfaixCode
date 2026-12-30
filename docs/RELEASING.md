# Releasing InfaixCode for Windows

People install InfaixCode from one file, `InfaixCode-Setup-x.y.z.exe`. Installed copies look for new versions on the
GitHub releases page of this repository and install them after a click. A git checkout is not touched by any of this:
it still updates through git.

## Before the first release

These three are yours to do. Nothing here does them for you.

1. **Make the update key.** Only releases signed with it are installed by the update button.

   ```powershell
   npm run release:key
   ```

   It writes the private key to `%USERPROFILE%\InfaixCode-release\update-key.pem` and the public one to
   `apps/updater/update-key.pub`. Commit the public one. Keep a copy of the private one somewhere safe: without it,
   installed copies can never be updated again, and whoever has it can send programs to everybody who uses InfaixCode.

   Done on 2026-12-30. A copy installed before that has no key and says so; install a newer one over it once by hand.

2. **Give it to GitHub**, if GitHub makes the releases. In the repository: Settings, Environments, New environment,
   name it `release`. Under "Required reviewers" add yourself, so that a pushed tag alone cannot use the key. Then add
   the secret `INFAIX_UPDATE_KEY` there, with the whole text of `update-key.pem`. Lost line breaks do not matter. If a part is missing, the
   build page says how many characters arrived; a whole key has 64 between its first and last line.

3. **Choose a licence** and put it in a file named `LICENSE`. The installer shows it when it is there.

   Done on 2026-12-30: MIT. The installer of 1.0.1 was made before that, so the first one that shows it is the next version.
   The website shows the same text at `code.infaix.com/eula`; change both together.

Optional: a Windows code signing certificate. Without one, SmartScreen says "Windows protected your PC" at the first
start, and people have to press "More info" and "Run anyway". With one, set `INFAIX_SIGN_COMMAND` (below).

| Name | Secret | What it is |
|---|---|---|
| `INFAIX_UPDATE_KEY` | yes | the text of `update-key.pem` |
| `INFAIX_UPDATE_KEY_FILE` | no, a path | instead of the text, on your own computer |
| `INFAIX_SIGN_COMMAND` | maybe | a `signtool sign ...` command that is run for each program and the installer |
| `GH_TOKEN` | yes | only in the workflow; GitHub makes it by itself |

## Making a release

1. Set the version. It changes `package.json`, both `Cargo.toml` and both `Cargo.lock` files.

   ```powershell
   npm run version:set -- 1.0.1
   ```

2. Add a part `## 1.0.1` with a few lines to `CHANGELOG.md`. The update button shows them.
3. Commit, then push the tag:

   ```powershell
   git tag v1.0.1
   ```

   ```powershell
   git push origin main v1.0.1
   ```

4. The workflow **Release** builds, tests, installs, updates and removes it. A second job on a fresh computer checks the
   files, signs them and makes a **draft** release. Only its signing step sees the key, and that step starts no other
   program.
5. Look at the draft on GitHub, try the installer, and press **Publish release**. From then on installed copies see it.

To make the same files on your own computer instead (NSIS 3, Rust, the Visual Studio C++ Build Tools and the Node version in `packaging/node.json` are needed):

```powershell
$env:INFAIX_UPDATE_KEY_FILE = "$env:USERPROFILE\InfaixCode-release\update-key.pem"; npm run package:windows
```

They are then in `dist`. Upload `InfaixCode-Setup-x.y.z.exe`, `update.json`, `update.json.sig` and `SHA256SUMS.txt` to a
release with the tag `vx.y.z`.

The programs are built in `%TEMP%\infaixcode-build`, or where `CARGO_TARGET_DIR` says.

## Trying it without a release

An installer without a key, which never updates itself:

```powershell
npm run package:windows -- --test
```

Installing, updating, blocking, cutting off and removing a real copy, under another name:

```powershell
npm run package:windows -- --build-only
```

```powershell
npm run test:installer
```

To let an installed copy look at another place for updates, set `INFAIX_UPDATE_FEED` to an `https` address (or
`http://127.0.0.1:port`) with the four files. They need the same signature.

## What is where

| | |
|---|---|
| Programs | `%LOCALAPPDATA%\Programs\InfaixCode\app` |
| Chats, settings, backups | `%USERPROFILE%\.infaix` (never touched by the installer or the uninstaller) |
| API keys | `%USERPROFILE%\InfaixCode` (never touched either) |
| What the installer did | `%LOCALAPPDATA%\InfaixCode\logs\install.log` |
| What the updater did | `%USERPROFILE%\.infaix\logs\update.log` |

Silent install: `InfaixCode-Setup-1.0.0.exe /S`, with `/D=C:\another folder` as the last thing if you want. Exit code 0
means installed, 2 means it was not and the old version is still there.

People uninstall in the app under Settings, Updates and about, or in Windows under Settings, Apps. Silent uninstall:
`"%LOCALAPPDATA%\Programs\InfaixCode\uninstall.exe" /S`; exit code 3 means it is still in use.

## What it needs and what it does not do

- 64-bit Windows 10, version 1903, or newer. Windows on ARM runs it through emulation; that was never tried.
- It brings its own Node. Git features need Git, and tool servers that npm downloads (such as Playwright) need Node.js.
- A Mac has no installer yet.
- Going back to an older version is refused, because older versions cannot read newer data. Remove the app first, and
  put a folder from `%USERPROFILE%\.infaix\backups` back if you really need to.
- If the update key is ever lost or stolen, installed copies have to be replaced by hand with an installer that has a
  new public key.
