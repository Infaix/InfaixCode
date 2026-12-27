// Builds the Windows installer and everything a release needs, into dist/:
//   InfaixCode-Setup-x.y.z.exe   update.json   update.json.sig   SHA256SUMS.txt
//
//   npm run package:windows                      needs apps/updater/update-key.pub and the private key
//   npm run package:windows -- --test            without a key: installs, but never updates itself
//
//   --out <folder>      instead of dist
//   --build-only        only build the programs; the rest follows with --skip-build
//   --skip-build        use the programs that are built already
//   --collect           stop after dist/app, without needing a key
//   --from-app          go on from a dist/app of another job: checks it against this checkout, then makes and signs
//   --unsigned          stop after the installer, without needing a key
//   --sign              only sign the installer that --unsigned made. Starts no other program
//   --app-id <name>     install under another name, for trying it out beside a real copy
//   --public-key <file> --notes <file>           instead of the ones in the repository, for tests
//
// Secrets come only from the environment and are never printed:
//   INFAIX_UPDATE_KEY        the private update key itself (PEM), or INFAIX_UPDATE_KEY_FILE: where it is
//   INFAIX_SIGN_COMMAND      optional: a signtool command, for example
//                            signtool sign /sha1 <thumbprint> /fd sha256 /tr http://timestamp.digicert.com /td sha256
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, createPrivateKey, createPublicKey, sign, verify } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { ROOT, agreed } from "./version.mjs";

/** Windows 10 1903. Older ones lack what the app draws with. */
export const MIN_WINDOWS_BUILD = 18362;
/** Inside the program folder. Windows allows 260 for the whole path, and user names can be long. */
const LONGEST_PATH = 160;

/** What an installed copy needs. Everything else, such as tests and documents, stays out. */
const WANTED = [
  /^package\.json$/,
  /^apps\/engine\/(src|public|skills|ecc)\//,
  /^apps\/(gate|worker|updater)\/src\//,
  /^packages\/[^/]+\/src\//,
  /^packages\/store\/migrations\//,
  /^packaging\/windows\/path\.ps1$/,
];

/** Not in the checkout: that can be on a USB stick, where Windows may refuse cargo's folder and a build takes far longer. */
export const buildFolder = () => path.resolve(process.env.CARGO_TARGET_DIR || path.join(os.tmpdir(), "infaixcode-build"));

export const wanted = (file) => WANTED.some((rule) => rule.test(file));

const sha256 = (file) => createHash("sha256").update(fs.readFileSync(file)).digest("hex");
const say = (text) => console.log(text);

/** Files that Git knows or would add, so nothing it ignores can slip in. */
export function sources(root = ROOT) {
  const list = execFileSync("git", ["ls-files", "-co", "--exclude-standard", "-z"], { cwd: root, encoding: "utf8", maxBuffer: 64_000_000, stdio: ["ignore", "pipe", "ignore"] });
  const files = list.split("\0").filter((file) => wanted(file) && fs.existsSync(path.join(root, file)));
  const long = files.find((file) => file.length > LONGEST_PATH);
  if (long) throw new Error(`this path is too long for Windows once it is installed: ${long}`);
  return files;
}

// --- licences ---

const ALLOWED = new Set(["MIT", "MIT-0", "Apache-2.0", "Apache-2.0 WITH LLVM-exception", "BSD-2-Clause", "BSD-3-Clause", "ISC", "Zlib", "BSL-1.0", "CC0-1.0", "Unlicense", "0BSD", "Unicode-3.0", "Unicode-DFS-2016", "OFL-1.1", "CDLA-Permissive-2.0", "NCSA", "MPL-2.0", "bzip2-1.0.6", "WTFPL"]);

/** Whether a licence expression can be met with licences that let us ship the program. */
export function mayShip(expression) {
  const tokens = (expression ?? "").replaceAll("/", " OR ").replace(/[()]/g, " $& ").replace(/ WITH (\S+)/g, "~$1").trim().split(/\s+/);
  let at = 0;
  const one = () => {
    const token = tokens[at++];
    if (token === "(") {
      const inner = either();
      at += 1;
      return inner;
    }
    return ALLOWED.has((token ?? "").replace("~", " WITH "));
  };
  const both = () => {
    let ok = one();
    while (tokens[at] === "AND") (at += 1), (ok = one() && ok);
    return ok;
  };
  const either = () => {
    let ok = both();
    while (tokens[at] === "OR") (at += 1), (ok = both() || ok);
    return ok;
  };
  return either() && at === tokens.length;
}

/** The licence texts of every Rust package inside the programs, as their authors ask for. */
function rustLicences() {
  const found = new Map();
  for (const manifest of ["apps/desktop-gpui/Cargo.toml", "apps/cli-rs/Cargo.toml"]) {
    const data = JSON.parse(execFileSync("cargo", ["metadata", "--format-version", "1", "--locked", "--filter-platform", "x86_64-pc-windows-msvc", "--manifest-path", path.join(ROOT, manifest)], { encoding: "utf8", maxBuffer: 256_000_000, stdio: ["ignore", "pipe", "inherit"] }));
    const nodes = new Map(data.resolve.nodes.map((node) => [node.id, node]));
    const used = new Set();
    const todo = [data.resolve.root];
    while (todo.length) {
      const id = todo.pop();
      if (used.has(id)) continue;
      used.add(id);
      // Build and test tools do not end up in the program.
      for (const dep of nodes.get(id).deps) if (dep.dep_kinds.some((kind) => kind.kind === null)) todo.push(dep.pkg);
    }
    for (const pack of data.packages) if (used.has(pack.id) && pack.source) found.set(`${pack.name} ${pack.version}`, pack);
  }
  const refused = [...found.values()].filter((pack) => !mayShip(pack.license));
  if (refused.length) throw new Error(`these packages have a licence that has to be looked at first: ${refused.map((pack) => `${pack.name} (${pack.license ?? "none"})`).join(", ")}`);
  const texts = new Map();
  for (const [name, pack] of [...found].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const dir = path.dirname(pack.manifest_path);
    const files = fs.readdirSync(dir).filter((file) => /^(licen[cs]e|copying|notice|unlicense)/i.test(file) && fs.statSync(path.join(dir, file)).isFile());
    const text = files.map((file) => fs.readFileSync(path.join(dir, file), "utf8").trim()).join("\n\n") || `No licence file is in the package. Its licence is ${pack.license}. Authors: ${pack.authors.join(", ") || "see its page"}. ${pack.repository ?? ""}`;
    texts.set(text, [...(texts.get(text) ?? []), `${name} (${pack.license})`]);
  }
  return [...texts].map(([text, names]) => `${names.join("\n")}\n\n${text}`).join(`\n\n${"=".repeat(80)}\n\n`);
}

// --- building ---

function build(target) {
  for (const app of ["cli-rs", "desktop-gpui"]) {
    say(`Building ${app}`);
    // The C runtime goes into the programs: a new Windows does not have it.
    const env = { ...process.env, CARGO_TARGET_DIR: target, RUSTFLAGS: "-C target-feature=+crt-static" };
    const done = spawnSync("cargo", ["build", "--release", "--locked", "--manifest-path", path.join(ROOT, "apps", app, "Cargo.toml")], { env, stdio: "inherit" });
    if (done.status !== 0) throw new Error(`${app} did not build`);
  }
}

/** The names of the libraries that Windows has to have for this program. Read from the file, so no extra tool is needed. */
export function neededLibraries(file) {
  const data = fs.readFileSync(file);
  const pe = data.readUInt32LE(0x3c);
  if (data.toString("latin1", pe, pe + 4) !== "PE\0\0" || data.readUInt16LE(pe + 24) !== 0x20b) throw new Error(`${file} is not a 64-bit Windows program`);
  const sections = Array.from({ length: data.readUInt16LE(pe + 6) }, (_, i) => pe + 24 + data.readUInt16LE(pe + 20) + i * 40).map((at) => ({ start: data.readUInt32LE(at + 12), size: Math.max(data.readUInt32LE(at + 8), data.readUInt32LE(at + 16)), raw: data.readUInt32LE(at + 20) }));
  const place = (address) => {
    const section = sections.find(({ start, size }) => address >= start && address < start + size);
    return address - section.start + section.raw;
  };
  const text = (at) => data.toString("latin1", at, data.indexOf(0, at));
  const names = [];
  for (const [directory, size, name] of [[1, 20, 12], [13, 32, 4]]) {
    const table = data.readUInt32LE(pe + 24 + 112 + directory * 8);
    if (table) for (let at = place(table); data.readUInt32LE(at + name); at += size) names.push(text(place(data.readUInt32LE(at + name))));
  }
  return names;
}

export function programs(target) {
  const found = { "InfaixCode.exe": path.join(target, "release/infaix-desktop.exe"), "infaix.exe": path.join(target, "release/infaix.exe") };
  for (const [name, file] of Object.entries(found)) {
    if (!fs.existsSync(file)) throw new Error(`${file} is missing. Build without --skip-build.`);
    const missing = neededLibraries(file).find((library) => /^(vcruntime|msvcp|api-ms-win-crt)/i.test(library));
    if (missing) throw new Error(`${name} needs ${missing}, which a new Windows may not have. Build it with this script.`);
  }
  return found;
}

const PROGRAMS = ["InfaixCode.exe", "infaix.exe"];

/** The Node that runs this script goes into the installer, and only when it is exactly the pinned official one. */
export function runtime() {
  const pinned = JSON.parse(fs.readFileSync(path.join(ROOT, "packaging/node.json"), "utf8"));
  if (process.versions.node !== pinned.version || sha256(process.execPath) !== pinned.sha256) throw new Error(`Run this with the official Node ${pinned.version} for 64-bit Windows from nodejs.org. That one goes into the installer (packaging/node.json).`);
  return process.execPath;
}

function commit() {
  const git = (...args) => execFileSync("git", args, { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  try {
    return git("rev-parse", "HEAD") + (git("status", "--porcelain") ? "-changed" : "");
  } catch {
    return "unknown";
  }
}

export function stage(folder, version, options) {
  fs.rmSync(folder, { recursive: true, force: true });
  const put = (from, to) => {
    const target = path.join(folder, to);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(from, target);
  };
  for (const file of sources()) put(path.join(ROOT, file), file);
  if (options.key) put(options.key, "apps/updater/update-key.pub");
  put(options.node, "runtime/node.exe");
  for (const [name, file] of Object.entries(options.programs)) put(file, name);
  put(path.join(ROOT, "packaging/licenses/node.txt"), "licenses/node.txt");
  for (const font of ["Inter", "SpaceGrotesk"]) put(path.join(ROOT, `apps/desktop-gpui/assets/fonts/${font}-OFL.txt`), `licenses/${font}.txt`);
  fs.writeFileSync(path.join(folder, "licenses/rust.txt"), options.rust);
  if (fs.existsSync(path.join(ROOT, "LICENSE"))) put(path.join(ROOT, "LICENSE"), "LICENSE.txt");
  fs.writeFileSync(path.join(folder, "release.json"), `${JSON.stringify({ version, commit: options.commit })}\n`);
}

/**
 * The key is used in a job that runs no code of other people, on files that came from one that did. Only our two programs
 * and their licence list have to be taken from there; everything else must be what is in this checkout.
 */
export function sameAsSource(app, publicFile) {
  const expected = new Map(sources().map((file) => [file, path.join(ROOT, file)]));
  expected.set("apps/updater/update-key.pub", publicFile);
  expected.set("licenses/node.txt", path.join(ROOT, "packaging/licenses/node.txt"));
  for (const font of ["Inter", "SpaceGrotesk"]) expected.set(`licenses/${font}.txt`, path.join(ROOT, `apps/desktop-gpui/assets/fonts/${font}-OFL.txt`));
  if (fs.existsSync(path.join(ROOT, "LICENSE"))) expected.set("LICENSE.txt", path.join(ROOT, "LICENSE"));
  expected.set("runtime/node.exe", runtime());
  const taken = new Set([...PROGRAMS, "licenses/rust.txt"]);
  const found = fs.readdirSync(app, { recursive: true, withFileTypes: true }).filter((entry) => !entry.isDirectory()).map((entry) => path.relative(app, path.join(entry.parentPath, entry.name)).replaceAll("\\", "/"));
  for (const file of found) {
    if (taken.has(file)) continue;
    if (file === "release.json") {
      const said = JSON.parse(fs.readFileSync(path.join(app, file), "utf8"));
      if (said.version !== agreed() || said.commit !== commit()) throw new Error(`the collected files are ${said.version} from ${said.commit}, not this checkout`);
      continue;
    }
    if (!expected.has(file) || sha256(path.join(app, file)) !== sha256(expected.get(file))) throw new Error(`${file} is not what is in this checkout`);
  }
  const missing = [...expected.keys(), ...taken, "release.json"].find((file) => !found.includes(file));
  if (missing) throw new Error(`${missing} is missing from the collected files`);
}

/** The lines of one version in CHANGELOG.md. The update button shows them. */
export function notes(text, version) {
  const part = text.split(/^## /m).find((block) => block.startsWith(`${version}\n`) || block.startsWith(`${version} `) || block.startsWith(`${version}\r`));
  const lines = (part ?? "").split(/\r?\n/).filter((line) => /^- /.test(line)).map((line) => line.slice(2).trim());
  if (!lines.length) throw new Error(`CHANGELOG.md has no lines for ${version}. Add a part "## ${version}" with what is new.`);
  return lines;
}

export function manifest(version, setup, lines) {
  return { format: 1, version, file: path.basename(setup), size: fs.statSync(setup).size, sha256: sha256(setup), minWindowsBuild: MIN_WINDOWS_BUILD, notes: lines };
}

function makensis() {
  const places = [process.env.MAKENSIS, ...(process.env.PATH ?? process.env.Path ?? "").split(path.delimiter).map((dir) => path.join(dir, "makensis.exe")), "C:\\Program Files (x86)\\NSIS\\makensis.exe", "C:\\Program Files\\NSIS\\makensis.exe"];
  const found = places.find((file) => file && fs.existsSync(file));
  if (!found) throw new Error("NSIS 3 is missing. Install it from nsis.sourceforge.io, or set MAKENSIS to makensis.exe.");
  return found;
}

function signFile(file) {
  const command = process.env.INFAIX_SIGN_COMMAND;
  if (!command) return;
  const done = spawnSync(`${command} "${file}"`, { shell: true, stdio: ["ignore", "ignore", "inherit"] });
  if (done.status !== 0) throw new Error(`${path.basename(file)} could not be signed with INFAIX_SIGN_COMMAND`);
}

/** Out of the environment at once, so that no program we start (cargo, NSIS, signtool) gets the key. */
export function takeKey(env = process.env) {
  const { INFAIX_UPDATE_KEY: text, INFAIX_UPDATE_KEY_FILE: file } = env;
  delete env.INFAIX_UPDATE_KEY;
  delete env.INFAIX_UPDATE_KEY_FILE;
  return { text, file };
}

/**
 * The private key out of what was pasted. A web form can lose the line breaks or the first and last line, and none of that
 * changes the key. What cannot be used is described by its shape only, never by its content.
 */
export function readPrivateKey(text) {
  const plain = String(text).replace(/^\uFEFF/, "").replace(/\\r|\\n/g, "\n").trim().replace(/^["'`]+|["'`]+$/g, "").trim();
  const body = plain.replace(/-+\s*(BEGIN|END)[A-Z ]*-+/g, "").replace(/\s+/g, "");
  const wrong = (what) => new Error(`INFAIX_UPDATE_KEY is not the private update key: ${what}. Copy the whole file update-key.pem again.`);
  if (!body) throw wrong(plain ? "it has only the BEGIN and END lines" : "it is empty");
  if (/PUBLIC KEY/.test(plain)) throw wrong("it is the public half, from update-key.pub");
  if (/^[A-Za-z]:[\\/]|\.pem$/i.test(plain)) throw wrong("it is the name of the file, not what is in it");
  if (!/^[A-Za-z0-9+/]+=*$/.test(body)) throw wrong(`it has characters that no key has (${body.length} characters in all)`);
  try {
    return createPrivateKey({ key: Buffer.from(body, "base64"), format: "der", type: "pkcs8" });
  } catch {
    throw wrong(`a part is missing or was changed (${body.length} characters without the first and last line; a whole one has 64)`);
  }
}

function updateKeys(given, test, publicFile, publicOnly) {
  if (test) return {};
  if (!fs.existsSync(publicFile)) throw new Error("There is no update key yet. Make one with: npm run release:key. To only try the installer, add --test.");
  if (publicOnly) return {};
  let text = given.text;
  if (!text && given.file) {
    try {
      text = fs.readFileSync(given.file, "utf8");
    } catch {
      // Its own message would name the path, and somebody may have put the key itself there.
      throw new Error("The file named in INFAIX_UPDATE_KEY_FILE cannot be read. It takes a path; the text of the key belongs in INFAIX_UPDATE_KEY.");
    }
  }
  if (!text) throw new Error("The private update key is missing. Set INFAIX_UPDATE_KEY_FILE to where it is. To only try the installer, add --test.");
  const secret = readPrivateKey(text);
  const open = createPublicKey(fs.readFileSync(publicFile, "utf8"));
  if (!createPublicKey(secret).equals(open)) throw new Error("The private update key does not belong to update-key.pub. Installed copies would refuse this release.");
  return { secret, open };
}

/** The installer from a collected folder, and the files that go with it. */
export function pack({ out, app, version, appId, lines, keys, quick = false }) {
  const setup = path.join(out, `InfaixCode-Setup-${version}.exe`);
  for (const old of [setup, ...["update.json", "update.json.sig", "SHA256SUMS.txt"].map((name) => path.join(out, name))]) fs.rmSync(old, { force: true });
  const defines = { VERSION: version, STAGE: app, OUT: setup, APP_ID: appId, MIN_BUILD: String(MIN_WINDOWS_BUILD), ICON: path.join(ROOT, "apps/desktop-gpui/assets/infaix.ico") };
  if (quick) defines.QUICK = "1";
  if (process.env.INFAIX_SIGN_COMMAND) defines.SIGN = process.env.INFAIX_SIGN_COMMAND;
  if (fs.existsSync(path.join(ROOT, "LICENSE"))) defines.LICENSE_FILE = path.join(ROOT, "LICENSE");
  const made = spawnSync(makensis(), ["/V2", "/WX", "/INPUTCHARSET", "UTF8", ...Object.entries(defines).map(([name, value]) => `/D${name}=${value}`), path.join(ROOT, "packaging/windows/installer.nsi")], { stdio: ["ignore", "inherit", "inherit"] });
  if (made.status !== 0) {
    // Half an installer must never be there for --sign to find.
    fs.rmSync(setup, { force: true });
    throw new Error("NSIS did not make the installer");
  }
  signFile(setup);
  return describe({ out, version, lines, keys });
}

/** update.json, its signature and the checksums for an installer that is there. */
export function describe({ out, version, lines, keys }) {
  const setup = path.join(out, `InfaixCode-Setup-${version}.exe`);
  const text = Buffer.from(`${JSON.stringify(manifest(version, setup, lines), null, 2)}\n`);
  fs.writeFileSync(path.join(out, "update.json"), text);
  const files = [path.basename(setup), "update.json"];
  if (keys.secret) {
    const signature = sign(null, text, keys.secret);
    if (!verify(null, text, keys.open, signature)) throw new Error("the signature does not check out");
    fs.writeFileSync(path.join(out, "update.json.sig"), `${signature.toString("base64")}\n`);
    files.push("update.json.sig");
  }
  fs.writeFileSync(path.join(out, "SHA256SUMS.txt"), files.map((name) => `${sha256(path.join(out, name))}  ${name}\n`).join(""));
  return setup;
}

function main() {
  const given = takeKey();
  const { values } = parseArgs({ options: { out: { type: "string" }, "build-only": { type: "boolean" }, "skip-build": { type: "boolean" }, collect: { type: "boolean" }, "from-app": { type: "boolean" }, unsigned: { type: "boolean" }, sign: { type: "boolean" }, test: { type: "boolean" }, "app-id": { type: "string" }, "public-key": { type: "string" }, notes: { type: "string" } } });
  if (process.platform !== "win32" || process.arch !== "x64") throw new Error("The Windows installer is built on 64-bit Windows.");
  const appId = values["app-id"] ?? "InfaixCode";
  if (!/^[A-Za-z][A-Za-z0-9]{2,30}$/.test(appId)) throw new Error("--app-id takes only letters and digits");
  const version = agreed();
  const target = buildFolder();
  if (values["build-only"]) return build(target);
  const publicFile = path.resolve(values["public-key"] ?? path.join(ROOT, "apps/updater/update-key.pub"));
  // All that can be missing is looked for first: the build takes minutes.
  const keys = updateKeys(given, values.test, publicFile, values.collect || values.unsigned);
  const lines = notes(fs.readFileSync(values.notes ?? path.join(ROOT, "CHANGELOG.md"), "utf8"), version);
  const out = path.resolve(values.out ?? path.join(ROOT, "dist"));
  if (values.sign) return finished(describe({ out, version, lines, keys }), keys);
  const node = runtime();
  makensis();
  if (!fs.existsSync(path.join(ROOT, "LICENSE"))) say("Note: the repository has no LICENSE file, so the installer shows none.");

  const app = path.join(out, "app");
  if (values["from-app"]) {
    sameAsSource(app, publicFile);
    for (const name of PROGRAMS) signFile(path.join(app, name));
    return finished(pack({ out, app, version, appId, lines, keys }), keys, values.unsigned);
  }
  if (!values["skip-build"]) build(target);
  const built = programs(target);
  say("Collecting files and licences");
  stage(app, version, { node, programs: built, key: values.test ? undefined : publicFile, rust: rustLicences(), commit: commit() });
  if (values.collect) return;
  for (const name of PROGRAMS) signFile(path.join(app, name));
  say("Making the installer");
  finished(pack({ out, app, version, appId, lines, keys }), keys, values.unsigned);
}

function finished(setup, keys, unsigned) {
  say(`Done: ${setup} (${Math.round(fs.statSync(setup).size / 1e6)} MB)${keys.secret ? "" : unsigned ? ". Not signed yet: go on with --sign." : ". A test build: it never updates itself, so do not publish it."}`);
  if (!process.env.INFAIX_SIGN_COMMAND) say("It has no Windows certificate, so SmartScreen will warn people at the first start.");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (err) {
    console.error(`\nNot packaged: ${err.message}`);
    // On GitHub also on the page of the run, where it can be read without opening the log.
    if (process.env.GITHUB_ACTIONS) console.log(`::error title=Not packaged::${err.message.replace(/%/g, "%25").replace(/\r?\n/g, "%0A")}`);
    process.exitCode = 1;
  }
}
