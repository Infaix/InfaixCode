import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** OD-03: all OS paths live here; INFAIX_HOME overrides the data root. */
export function infaixHome(): string {
  return process.env.INFAIX_HOME ? path.resolve(process.env.INFAIX_HOME) : path.join(os.homedir(), ".infaix");
}

export function ensureDir(dir: string): string {
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function dataPath(...parts: string[]): string {
  return path.join(infaixHome(), ...parts);
}

export function engineDbPath(): string {
  return dataPath("infaix.db");
}

export function gateDbPath(): string {
  return dataPath("gate.db");
}

export function discoveryPath(): string {
  return dataPath("run", "engine.json");
}

export function lockPath(): string {
  return dataPath("run", "engine.lock");
}

export function gateAdminTokenPath(): string {
  return dataPath("run", "gate-admin.token");
}

export function settingsPath(): string {
  return dataPath("settings.json");
}

export function policyPath(): string {
  return dataPath("policy.json");
}

export function logPath(name: string): string {
  return dataPath("logs", `${name}.log`);
}

export function toPosix(value: string): string {
  return value.split(path.sep).join("/");
}
