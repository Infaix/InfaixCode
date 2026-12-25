import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** The folder everything runs from: a git checkout, or the app folder of an installed copy. */
export const APP_ROOT = path.resolve(fileURLToPath(new URL("../../..", import.meta.url)));

/** package.json is the one place that says which version this is. scripts/release/version.mjs keeps the rest the same. */
export const VERSION = (JSON.parse(fs.readFileSync(path.join(APP_ROOT, "package.json"), "utf8")) as { version: string }).version;

/** Only there in a copy that the Windows installer made. A checkout updates through git, an installed copy through releases. */
export const RELEASE_FILE = path.join(APP_ROOT, "release.json");
