import { spawnSync } from "node:child_process";
import path from "node:path";
import { dataPath, ensureDir } from "./paths.ts";
import { readJsonOrSetAside, writeJson } from "./atomic.ts";
import { isWindows } from "./process.ts";

// Gate-only module (Doc 04). On Windows every value is encrypted for this Windows user (DPAPI, the store that browsers
// use as well), so a copy of the file or another user cannot read it. Elsewhere it is a 0600 file (OD-22).
const SEALED = "dpapi:";

function secretsFile(): string {
  return dataPath("secrets.json");
}

/** A damaged file is set aside and one that cannot be read right now is an error, so saving one key never drops the rest. */
function load(): Record<string, string> {
  const all = readJsonOrSetAside<Record<string, string>>(secretsFile());
  if (!all || typeof all !== "object" || Array.isArray(all)) return {};
  return Object.fromEntries(Object.entries(all).filter(([, value]) => typeof value === "string"));
}

function save(all: Record<string, string>): void {
  ensureDir(dataPath());
  writeJson(secretsFile(), all, { mode: 0o600 });
}

/** What was opened already, by its sealed text. Windows is asked once per value, because each time takes half a second. */
const opened = new Map<string, string>();
/** What Windows would not open, and until when it is not asked again. */
const shut = new Map<string, number>();
const SHUT_MS = 5 * 60_000;
/** After Windows gave no answer at all, for example because the computer is busy. */
const PAUSE_MS = 15_000;
let works: boolean | undefined;
let answered = true;

/** The values go in and come out through the pipes, never as an argument that other programs could read. */
function dpapi(action: "Protect" | "Unprotect", values: string[]): string[] | undefined {
  if (!isWindows() || !values.length) return isWindows() ? [] : undefined;
  const shell = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32/WindowsPowerShell/v1.0/powershell.exe");
  // No command such as Add-Type: PowerShell looks for it in every installed module first, which can take minutes.
  const script = `$ErrorActionPreference='Stop'; [void][Reflection.Assembly]::Load('System.Security, Version=4.0.0.0, Culture=neutral, PublicKeyToken=b03f5f7f11d50a3a'); while ($null -ne ($line = [Console]::In.ReadLine())) { [Console]::Out.WriteLine([Convert]::ToBase64String([Security.Cryptography.ProtectedData]::${action}([Convert]::FromBase64String($line), $null, 'CurrentUser'))) }`;
  const run = spawnSync(shell, ["-NoProfile", "-NonInteractive", "-Command", script], { input: `${values.join("\n")}\n`, encoding: "utf8", windowsHide: true, timeout: 20_000, env: Object.fromEntries(["SystemRoot", "windir", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "TEMP"].map((name) => [name, process.env[name]])) });
  answered = run.status !== null;
  const lines = (run.stdout ?? "").split(/\r?\n/).filter(Boolean);
  return run.status === 0 && lines.length === values.length ? lines : undefined;
}

function seal(value: string): string | undefined {
  const plain = [Buffer.from(value, "utf8").toString("base64")];
  // A busy computer can be too slow once.
  const made = (dpapi("Protect", plain) ?? dpapi("Protect", plain))?.[0];
  works = made !== undefined;
  if (!made) return undefined;
  const text = SEALED + made;
  opened.set(text, value);
  return text;
}

/** Whether saved keys are encrypted on this computer. */
export function secretsProtected(): boolean {
  if (!isWindows()) return false;
  if (works !== undefined) return works;
  const fine = dpapi("Protect", ["dGVzdA=="]) !== undefined;
  // No answer says nothing about the next time.
  if (answered) works = fine;
  return fine;
}

/** Saves a value. False when it could only be kept in a plain file. */
export function setSecret(name: string, value: string): boolean {
  const all = load();
  const sealed = seal(value);
  all[name] = sealed ?? value;
  save(all);
  return sealed !== undefined;
}

export function getSecret(name: string): string | undefined {
  const all = load();
  const saved = Object.hasOwn(all, name) ? all[name] : undefined;
  if (!saved?.startsWith(SEALED)) return saved;
  if (!opened.has(saved) && (shut.get(saved) ?? 0) < Date.now()) {
    // All at once: the next key is usually asked for right after.
    const closed = Object.values(all).filter((value) => value.startsWith(SEALED) && !opened.has(value) && (value === saved || (shut.get(value) ?? 0) < Date.now()));
    const found = dpapi("Unprotect", closed.map((value) => value.slice(SEALED.length)));
    if (!answered) closed.forEach((value) => shut.set(value, Date.now() + PAUSE_MS));
    else if (found) closed.forEach((value, at) => opened.set(value, Buffer.from(found[at], "base64").toString("utf8")));
    else {
      // One that belongs to another Windows user must not take the others with it.
      const own = closed.length > 1 ? dpapi("Unprotect", [saved.slice(SEALED.length)])?.[0] : undefined;
      if (own) opened.set(saved, Buffer.from(own, "base64").toString("utf8"));
      else shut.set(saved, Date.now() + SHUT_MS);
    }
  }
  return opened.get(saved);
}

export function deleteSecret(name: string): void {
  const all = load();
  opened.delete(all[name]);
  delete all[name];
  save(all);
}

/** Encrypts what an earlier version saved in plain text. */
export function sealSecrets(): number {
  const all = load();
  const plain = Object.keys(all).filter((name) => !all[name].startsWith(SEALED));
  const values = plain.map((name) => Buffer.from(all[name], "utf8").toString("base64"));
  let made = dpapi("Protect", values);
  if (!answered) made = dpapi("Protect", values);
  if (!made?.length) return 0;
  plain.forEach((name, at) => {
    opened.set(SEALED + made[at], all[name]);
    all[name] = SEALED + made[at];
  });
  save(all);
  return plain.length;
}

export function listSecretNames(): string[] {
  return Object.keys(load()).sort();
}
