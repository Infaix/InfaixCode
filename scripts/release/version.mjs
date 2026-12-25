// The version of InfaixCode is in package.json. This keeps every other place that needs it the same.
//   node scripts/release/version.mjs check          fails when one differs
//   node scripts/release/version.mjs set 1.2.0      changes all of them
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
/** Plain x.y.z: Windows and the installer know no other form, and an update must be comparable. */
export const PLAIN = /^(0|[1-9]\d{0,3})\.(0|[1-9]\d{0,3})\.(0|[1-9]\d{0,3})$/;

const packageVersion = /^(\[package\][^[]*?^version = ")([^"]+)(")/m;
const locked = (name) => new RegExp(`(name = "${name}"\\r?\\nversion = ")([^"]+)(")`);
const json = /("version":\s*")([^"]+)(")/;

/** Each file, and where in it the version is. Group 2 is the version. */
export const PLACES = [
  ["package.json", json],
  ["apps/desktop-gpui/Cargo.toml", packageVersion],
  ["apps/desktop-gpui/Cargo.lock", locked("infaix-desktop-gpui")],
  ["apps/cli-rs/Cargo.toml", packageVersion],
  ["apps/cli-rs/Cargo.lock", locked("infaix-cli")],
];

export function versions(root = ROOT) {
  return PLACES.map(([file, where]) => {
    const found = where.exec(fs.readFileSync(path.join(root, file), "utf8"));
    if (!found) throw new Error(`no version found in ${file}`);
    return { file, version: found[2] };
  });
}

/** The version, once all places agree on one that can be released. */
export function agreed(root = ROOT) {
  const all = versions(root);
  const version = all[0].version;
  if (!PLAIN.test(version)) throw new Error(`package.json says "${version}". A release needs plain numbers, like 1.2.0`);
  const wrong = all.filter((place) => place.version !== version);
  if (wrong.length) throw new Error(`package.json says ${version}, but ${wrong.map((place) => `${place.file} says ${place.version}`).join(", ")}. Run: npm run version:set -- ${version}`);
  return version;
}

export function setVersion(version, root = ROOT) {
  if (!PLAIN.test(version)) throw new Error(`"${version}" is not a version. Use plain numbers, like 1.2.0`);
  versions(root); // all places are there before one is changed
  for (const [file, where] of PLACES) {
    const full = path.join(root, file);
    fs.writeFileSync(full, fs.readFileSync(full, "utf8").replace(where, (_, before, _old, after) => before + version + after));
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [command, version] = process.argv.slice(2);
    if (command === "set") setVersion(version ?? "");
    else if (command !== "check") throw new Error("use: check, or set <version>");
    console.log(agreed());
  } catch (err) {
    console.error(err.message);
    process.exitCode = 1;
  }
}
