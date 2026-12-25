// The box: agent commands that run without asking may write only to the project and a private temp folder, and cannot
// read the folders that hold keys. Windows: a low integrity token (apps/cli-rs/src/boxed.rs). macOS: sandbox-exec.
// Linux: bubblewrap. The design follows DeepSeek Harness. On macOS and Linux the box also has no network; Windows
// offers no way to cut that off without an administrator.
import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { APP_ROOT } from "./version.ts";
import { keysFolder, releaseKeyFolder } from "./keysfile.ts";
import { infaixHome } from "./paths.ts";
import { findProgram, shellCommand } from "./process.ts";

export interface Box {
  kind: "windows" | "macos" | "linux";
  /** The program that builds the box. */
  helper: string;
  temp: string;
  /** Folders and files the command cannot read. */
  hide: string[];
}

export type BoxAnswer = { box: Box; missing?: undefined } | { box?: undefined; missing: string };

const REPO = APP_ROOT;

const inside = (folder: string, file: string) => {
  const way = path.relative(path.resolve(folder), path.resolve(file));
  return way.split(path.sep)[0] !== ".." && !path.isAbsolute(way);
};

/** Folders and files with keys. Those that do not exist are left out. */
export function keyFolders(home = os.homedir()): string[] {
  const files = [".git-credentials", ".netrc", "_netrc", ".npmrc", ".pypirc", ".cargo/credentials.toml", ".claude/.credentials.json", ".codex/auth.json", ".claude.json", ".gemini/oauth_creds.json", ".config/git/credentials", ".pgpass", ".m2/settings.xml", ".config/github-copilot", ".config/rclone", ".terraform.d", ".local/share/opencode/auth.json"].map((name) => path.join(home, name));
  const usual = [".ssh", ".aws", ".azure", ".gnupg", ".kube", ".docker", ".config/gcloud", ".config/gh", "AppData/Roaming/gcloud", "AppData/Roaming/GitHub CLI"].map((name) => path.join(home, name));
  // Copies of projects that agents work in lie in our own folder, and they must stay open.
  const own = fs.existsSync(infaixHome()) ? fs.readdirSync(infaixHome()).filter((name) => name !== "copies").map((name) => path.join(infaixHome(), name)) : [];
  return [...own, keysFolder(), releaseKeyFolder(), ...usual, ...files].filter((folder) => fs.existsSync(folder));
}

function helperOnWindows(): string | undefined {
  // An installed copy has it beside the app, a checkout where cargo puts it.
  return [path.join(REPO, "infaix.exe"), ...["release", "debug"].map((kind) => path.join(REPO, "apps/cli-rs/target", kind, "infaix.exe"))].find((file) => {
    try {
      // An older build does not know the question and answers something else.
      return /^(true|false)$/.test(execFileSync(file, ["box-check", REPO], { encoding: "utf8", windowsHide: true, timeout: 5_000, stdio: ["ignore", "pipe", "ignore"] }).trim());
    } catch {
      return false;
    }
  });
}

/** Takes the mark off projects again, once the box is turned off. */
export function unmark(roots: string[]): void {
  const helper = process.platform === "win32" ? helperOnWindows() : undefined;
  if (helper) for (const root of roots) if (fs.existsSync(root)) execFile(helper, ["box-clear", root], { windowsHide: true }, () => {});
}

/** Disks a boxed command can still write to on Windows, because they keep no permissions. */
export function openDisks(): string[] {
  const helper = helperOnWindows();
  if (!helper) return [];
  return [..."ABCDEFGHIJKLMNOPQRSTUVWXYZ"].map((letter) => `${letter}:\\`).filter((disk) => {
    try {
      return fs.existsSync(disk) && execFileSync(helper, ["box-check", disk], { encoding: "utf8", windowsHide: true, timeout: 5_000 }).trim() === "false";
    } catch {
      return false;
    }
  });
}

/** The temp folder of a project's box. Beside it lie its lock and its journal, where the box cannot write. */
export function boxTemp(root: string): string {
  const name = createHash("sha256").update(path.resolve(root)).digest("hex").slice(0, 16);
  if (process.platform === "win32") return path.join(process.env.LOCALAPPDATA ?? path.join(os.homedir(), "AppData", "Local"), "InfaixCode", "box", name);
  // Not in the shared temp folder: a restart empties that, and with it the note that a command was cut off.
  const caches = process.platform === "darwin" ? path.join(os.homedir(), "Library", "Caches") : (process.env.XDG_CACHE_HOME ?? path.join(os.homedir(), ".cache"));
  return path.join(caches, "InfaixCode", "box", name);
}

/** The box for a project, or why there is none. */
export function boxFor(root: string, given: { helper?: string; hide?: string[]; temp?: string } = {}): BoxAnswer {
  // A link anywhere in the path could hide which folder this really is.
  const real = fs.existsSync(root) ? fs.realpathSync.native(root) : root;
  if (path.relative(path.resolve(root), real) !== "") return { missing: `This path leads through a link. Open the real folder: ${real}` };
  const hide = given.hide ?? keyFolders();
  // Your whole home folder or a disk is no project: everything in it would be open to the box.
  const home = os.homedir();
  const shared = [home, ...["Documents", "Desktop", "Downloads", "AppData/Local", "AppData/Roaming", "Library", ".config"].map((name) => path.join(home, name))];
  if (path.resolve(root) === path.parse(path.resolve(root)).root || shared.some((folder) => inside(root, folder))) return { missing: "This folder is a whole disk, your home folder or one that all programs share. Open the project's own folder." };
  // A command could change the app itself, and that runs outside the box.
  if (inside(root, REPO)) return { missing: "This is the InfaixCode that is running now. Let the agent work in its own copy of the project instead." };
  if (process.platform === "win32") {
    const helper = given.helper ?? helperOnWindows();
    if (!helper) return { missing: "The part that builds the box is not there yet. Update InfaixCode, or build apps/cli-rs." };
    const fenced = execFileSync(helper, ["box-check", root], { encoding: "utf8", windowsHide: true, timeout: 5_000 }).trim() === "true";
    if (!fenced) return { missing: `The disk ${path.parse(path.resolve(root)).root} keeps no file permissions (FAT32 or exFAT, as on most USB sticks), so Windows cannot fence a command in there. Move the project to drive C.` };
    // Beside nothing the box may write to, so it cannot put another folder in its place.
    return { box: { kind: "windows", helper, temp: given.temp ?? boxTemp(root), hide } };
  }
  const temp = given.temp ?? boxTemp(root);
  if (process.platform === "darwin") {
    const helper = given.helper ?? "/usr/bin/sandbox-exec";
    return fs.existsSync(helper) ? { box: { kind: "macos", helper, temp, hide } } : { missing: "This Mac has no sandbox-exec." };
  }
  const helper = given.helper ?? findProgram("bwrap");
  if (!helper) return { missing: "Install bubblewrap (bwrap) with your package manager." };
  return { box: { kind: "linux", helper, temp, hide: hide.filter((folder) => !inside(folder, root)) } };
}

/** What to start instead of the shell, so the command runs in the box. */
export function boxedCommand(box: Box, root: string, command: string, env: Record<string, string | undefined>): { file: string; args: string[]; env: Record<string, string | undefined>; windowsVerbatimArguments: boolean } {
  fs.mkdirSync(box.temp, { recursive: true, mode: 0o700 });
  const temporary = fs.lstatSync(box.temp);
  // Somebody may have put a link there, or their own folder in the shared /tmp.
  if (!temporary.isDirectory() || (process.getuid && temporary.uid !== process.getuid())) throw new Error(`${box.temp} is not a folder of ours`);
  // Tools keep their downloads in the home folder, which is closed.
  const values = { ...env, TEMP: box.temp, TMP: box.temp, TMPDIR: box.temp, npm_config_cache: path.join(box.temp, "npm"), npm_config_userconfig: path.join(box.temp, "npmrc"), PIP_CACHE_DIR: path.join(box.temp, "pip"), GOCACHE: path.join(box.temp, "go"), INFAIX_BOX: "1", ...NO_SOCKETS };
  if (box.kind === "windows") {
    return { file: box.helper, args: ["box-run"], windowsVerbatimArguments: false, env: { ...values, INFAIX_BOX_COMMAND: command, INFAIX_BOX_ROOT: root, INFAIX_BOX_TEMP: box.temp, INFAIX_BOX_HIDE: box.hide.join("\n") } };
  }
  const shell = shellCommand(command);
  const real = fs.realpathSync(root);
  const temp = fs.realpathSync(box.temp);
  if (box.kind === "macos") return { file: box.helper, args: ["-p", macProfile(real, temp, box.hide), shell.file, ...shell.args], windowsVerbatimArguments: false, env: values };
  return { file: box.helper, args: [...linuxArgs(real, temp, box.hide), shell.file, ...shell.args], windowsVerbatimArguments: false, env: values };
}

/** Ways to programs outside: with them a command could let others do what it may not. */
const NO_SOCKETS = { DBUS_SESSION_BUS_ADDRESS: undefined, XDG_RUNTIME_DIR: undefined, SSH_AUTH_SOCK: undefined, DOCKER_HOST: undefined };
/** What in a project decides what runs outside the box: settings of InfaixCode, other agents and tools, besides Git's. */
export const DECIDING_DIRS = [".infaix", ".claude", ".codex", ".cursor", ".gemini", ".opencode", ".vscode", ".husky", ".githooks"];
/** Every name that Lefthook, which runs commands at a commit, reads its settings from. */
const LEFTHOOK = ["", ".", ".config/"].flatMap((where) => ["lefthook", "lefthook-local"].flatMap((name) => ["yml", "yaml", "toml", "json", "jsonc"].map((ext) => `${where}${name}.${ext}`)));
export const DECIDING_FILES = [".cargo/config.toml", ".cargo/config", "rust-toolchain", "rust-toolchain.toml", "rust-analyzer.toml", ".rust-analyzer.toml", ".npmrc", ".yarnrc", ".yarnrc.yml", ".pnpmfile.cjs", "bunfig.toml", ".bunfig.toml", ".envrc", ...LEFTHOOK, ".pre-commit-config.yaml", ".mcp.json", "opencode.json", "opencode.jsonc"];
/** On macOS a command may outlive its shell, so it never gets to them. */
const CLOSED = [...DECIDING_DIRS, ...DECIDING_FILES, ".git/hooks", ".git/config", ".git/config.worktree", ".git/modules", ".git/worktrees", ".git/info"];

const quoted = (text: string) => `"${text.replace(/[\\"]/g, "\\$&")}"`;

export function macProfile(root: string, temp: string, hide: string[]): string {
  const under = (folders: string[]) => folders.map((folder) => `(subpath ${quoted(folder)})`).join(" ");
  // The last rule that fits wins, so the project stays open even when it lies in a hidden folder.
  return [
    "(version 1)",
    "(allow default)",
    "(deny network*)",
    "(deny file-write*)",
    // Others that would start a program for it, outside: Finder, scripts and launchd.
    "(deny lsopen)",
    "(deny appleevent-send)",
    "(deny job-creation)",
    `(deny mach-lookup ${["coreservices.launchservicesd", "coreservices.appleevents", "lsd.open", "xpc.launchd.domain.system"].map((name) => `(global-name "com.apple.${name}")`).join(" ")})`,
    `(deny process-exec ${["/usr/bin/open", "/usr/bin/osascript", "/bin/launchctl"].map((file) => `(literal "${file}")`).join(" ")})`,
    ...(hide.length ? [`(deny file-read* ${under(hide)})`] : []),
    `(allow file-read* ${under([root, temp])})`,
    `(allow file-write* (literal "/dev/null") (literal "/dev/tty") ${under([root, temp])})`,
    `(deny file-write* (literal ${quoted(root)}) (literal ${quoted(temp)}) (literal ${quoted(path.posix.join(root, ".git"))}) ${under(CLOSED.map((name) => path.posix.join(root, name)))})`,
  ].join("\n");
}

export function linuxArgs(root: string, temp: string, hide: string[]): string[] {
  return ["--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--unshare-pid", "--unshare-net", "--die-with-parent", "--new-session", "--tmpfs", "/tmp", "--tmpfs", "/run", ...hide.flatMap((place) => (fs.statSync(place, { throwIfNoEntry: false })?.isFile() ? ["--ro-bind", "/dev/null", place] : ["--tmpfs", place])), "--bind", temp, temp, "--bind", root, root, "--chdir", root];
}
