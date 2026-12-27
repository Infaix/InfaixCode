import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { dataPath, ensureDir, infaixHome } from "./paths.ts";
import { writeFileAtomic } from "./atomic.ts";
import { isWindows } from "./process.ts";

/** Env names the gate already understands. File keys use the same names. */
export const PROVIDER_ENV: Record<string, string[]> = {
  openrouter: ["OPENROUTER_API_KEY"],
  deepseek: ["DEEPSEEK_API_KEY"],
  nvidia: ["NVIDIA_API_KEY"],
  experiential: ["EXPLABS_API_KEY", "EXPERIENTIAL_API_KEY"],
  openai: ["OPENAI_API_KEY"],
  ollama: ["OLLAMA_API_KEY"],
  "opencode-go": ["OPENCODE_API_KEY"],
};

const TEMPLATE = `# InfaixCode API keys
# You can write a key here, save, and press "Read it again" in the app under Settings, API keys.
# On Windows the app then keeps it encrypted and empties the line here.
# One key per line: NAME=value
# Leave a value empty to skip that provider.
# Do not share this file. The gate reads it; the app never shows the values.

OPENROUTER_API_KEY=
NVIDIA_API_KEY=
EXPLABS_API_KEY=
DEEPSEEK_API_KEY=
OPENAI_API_KEY=
OLLAMA_API_KEY=
OPENCODE_API_KEY=
`;

const README = `InfaixCode keys folder

Edit api-keys.env in Notepad. Save the file, then open InfaixCode and click Reload keys.

You can also paste keys in the app under Providers. Pasted keys are written back to api-keys.env.

Default data for the engine still lives in a hidden folder. This keys folder is the one you can find:
  ${"%USERPROFILE%"}\\InfaixCode\\api-keys.env
`;

function samePath(left: string, right: string): boolean {
  const a = path.resolve(left);
  const b = path.resolve(right);
  return isWindows() ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function defaultDataHome(): string {
  return path.join(os.homedir(), ".infaix");
}

/**
 * Visible keys folder. Isolated tests set INFAIX_HOME to a temp dir, so they stay under that home.
 * The engine always passes INFAIX_HOME to the gate, including the default ~/.infaix home.
 * That default still uses %USERPROFILE%\\InfaixCode so the path stays easy to find.
 */
export function keysFolder(): string {
  const home = infaixHome();
  if (process.env.INFAIX_HOME && !samePath(home, defaultDataHome())) {
    return path.join(home, "keys");
  }
  return path.join(os.homedir(), "InfaixCode");
}

/** Where scripts/release/key.mjs puts the private key that signs updates. Who has it can send programs to every user. */
export const releaseKeyFolder = () => path.join(os.homedir(), "InfaixCode-release");

export function keysFilePath(): string {
  return path.join(keysFolder(), "api-keys.env");
}

export function keysReadmePath(): string {
  return path.join(keysFolder(), "README.txt");
}

export function ensureKeysFolder(): { folder: string; file: string } {
  const folder = ensureDir(keysFolder());
  const file = keysFilePath();
  if (!fs.existsSync(file)) writeFileAtomic(file, TEMPLATE, { mode: 0o600 });
  else ensureTemplateNames(file);
  const readme = keysReadmePath();
  if (!fs.existsSync(readme)) writeFileAtomic(readme, README, { mode: 0o600 });
  return { folder, file };
}

/** Add blank lines for newly supported key names. Never rewrite a value that is already there. */
function ensureTemplateNames(file: string): void {
  let text = "";
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return;
  }
  const present = new Set(
    text
      .replace(/^\uFEFF/, "")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith("#") && line.includes("="))
      .map((line) => line.slice(0, line.indexOf("=")).trim()),
  );
  const missing = Object.values(PROVIDER_ENV)
    .flat()
    .filter((name, index, all) => all.indexOf(name) === index && !present.has(name));
  if (missing.length === 0) return;
  const body = text.replace(/\n*$/, "\n") + missing.map((name) => `${name}=`).join("\n") + "\n";
  writeFileAtomic(file, body, { mode: 0o600 });
}

export function parseKeysFile(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  const body = text.replace(/^\uFEFF/, "");
  for (const raw of body.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const name = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (!/^[A-Z][A-Z0-9_]*$/.test(name)) continue;
    if (value) out[name] = value;
  }
  return out;
}

/**
 * Env-style names that hold a provider kind's key. Own keys only, so "constructor" and other
 * inherited object names fall back to INFAIX_<KIND>_KEY instead of resolving to Object members.
 */
export function providerEnvNames(kind: string): string[] {
  if (Object.hasOwn(PROVIDER_ENV, kind)) return PROVIDER_ENV[kind];
  return [`INFAIX_${kind.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_KEY`];
}

export function loadKeysFile(): Record<string, string> {
  ensureKeysFolder();
  try {
    return parseKeysFile(fs.readFileSync(keysFilePath(), "utf8"));
  } catch {
    return {};
  }
}

export function readProviderKeyFromFile(kind: string): string | undefined {
  const names = providerEnvNames(kind);
  const parsed = loadKeysFile();
  for (const name of names) {
    const value = parsed[name];
    if (value) return value;
  }
  return undefined;
}

export function writeProviderKeyToFile(kind: string, value: string): void {
  const envName = providerEnvNames(kind)[0];
  writeKeysFileValue(envName, value);
}

export function writeKeysFileValue(envName: string, value: string): void {
  ensureKeysFolder();
  const file = keysFilePath();
  let text = "";
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (err) {
    // A file that is there but cannot be read now holds other keys.
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    text = TEMPLATE;
  }
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  let found = false;
  const next = lines.map((line) => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) return line;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) return line;
    if (trimmed.slice(0, eq).trim() !== envName) return line;
    found = true;
    return `${envName}=${value}`;
  });
  if (!found) {
    if (next.length > 0 && next[next.length - 1] !== "") next.push(`${envName}=${value}`);
    else next.splice(Math.max(next.length - 1, 0), 0, `${envName}=${value}`);
  }
  const body = next.join("\n").replace(/\n*$/, "\n");
  writeFileAtomic(file, body, { mode: 0o600 });
}

/**
 * Empties every keys-file line that holds a key for this provider kind.
 * The lines stay, empty, so the file keeps its template layout. Lines for other kinds are untouched.
 */
export function clearProviderKeyInFile(kind: string): void {
  const names = providerEnvNames(kind);
  const parsed = loadKeysFile();
  for (const name of names) {
    if (parsed[name]) writeKeysFileValue(name, "");
  }
}

export function keysFileHasKind(kind: string): boolean {
  return Boolean(readProviderKeyFromFile(kind));
}

/** The native call also expands short Windows names such as CEWET~1. For a new file, its folder is what counts. */
function realPath(target: string): string {
  const parent = path.dirname(target);
  return fs.existsSync(target) || parent === target ? fs.realpathSync.native(target) : path.join(realPath(parent), path.basename(target));
}

const SAVED_KEYS = /^\.?secrets\.json[^\\/]*$/i;

/** Windows opens "secrets.json::$DATA" as secrets.json, and some programs "secrets.json." as well. */
const plainPath = (target: string) => (isWindows() ? target.split(path.sep).map((part, index) => (index ? part.split(":")[0].replace(/[. ]+$/, "") : part)).join(path.sep) : target);

/**
 * Whether this is the keys folder, a saved key or an access token, under any name. Neither the editor nor an agent may
 * open those, also when the project is your whole home folder.
 */
export function isSecretPath(target: string): boolean {
  // Only looking at \\host\share makes Windows sign in there. Our folders have no such name, and nobody waves it through.
  if (isWindows() && path.resolve(target).startsWith("\\\\")) return false;
  const real = plainPath(realPath(path.resolve(target)));
  for (const secret of [keysFolder(), releaseKeyFolder(), dataPath("run"), dataPath("secrets.json")]) {
    const way = path.relative(realPath(secret), real);
    if (way.split(path.sep)[0] !== ".." && !path.isAbsolute(way)) return true;
  }
  // Also a damaged one that was set aside, and what a cut-off save leaves behind.
  if (SAVED_KEYS.test(path.relative(realPath(dataPath()), real))) return true;
  // A hard link is a second name for the same file, so no path gives it away.
  const stat = fs.statSync(real, { bigint: true, throwIfNoEntry: false });
  if (!stat?.isFile() || stat.nlink < 2n) return false;
  const inFolder = (folder: string) => (fs.existsSync(folder) ? fs.readdirSync(folder).map((name) => path.join(folder, name)) : []);
  return [...inFolder(keysFolder()), ...inFolder(releaseKeyFolder()), ...inFolder(dataPath("run")), ...inFolder(dataPath()).filter((file) => SAVED_KEYS.test(path.basename(file)))].some((secret) => {
    const other = fs.statSync(secret, { bigint: true, throwIfNoEntry: false });
    return other !== undefined && other.ino === stat.ino && other.dev === stat.dev;
  });
}
