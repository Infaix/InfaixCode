// Installs, updates, blocks, cuts off and removes a real copy, under another name and with a home folder of its own.
//   npm run test:installer          after npm run package:windows -- --build-only
// It uses HKCU, the Start menu and the desktop for a moment, all under the name InfaixCodeTest.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { generateKeyPairSync, sign } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { manifest, pack, programs, runtime, stage } from "./package.mjs";
import { ROOT, agreed } from "./version.mjs";

const APP_ID = "InfaixCodeTest";
const first = agreed();
const next = first.replace(/\d+$/, (last) => String(Number(last) + 1));
const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "ix-try-")));
const home = path.join(dir, "home");
// A name with a space and a letter outside of ASCII, as many people have.
const place = path.join(dir, "José Test", "Infaix Code");
const app = path.join(place, "app");
const env = { ...process.env, INFAIX_HOME: home, INFAIX_GATE_PORT: "0" };
delete env.INFAIX_UPDATE_KEY;
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(what, check, ms = 60_000) {
  for (const end = Date.now() + ms; Date.now() < end; await wait(200)) if (await check()) return;
  throw new Error(`it took too long: ${what}`);
}
const step = (text) => console.log(`- ${text}`);
/** NSIS takes the folder as the last thing on the line, without quotes. */
const run = (file, line = "/S") => spawnSync(file, [line], { env, windowsVerbatimArguments: true, timeout: 120_000 }).status;
const reg = (key, name) => /REG_\w+\s+(.*)/.exec(spawnSync("reg", ["query", `HKCU\\${key}`, "/v", name], { encoding: "utf8" }).stdout ?? "")?.[1]?.trim();
const UNINSTALL = `Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${APP_ID}`;
const installed = () => JSON.parse(fs.readFileSync(path.join(app, "release.json"), "utf8")).version;
const folder = (name) => execFileSync("powershell.exe", ["-NoProfile", "-Command", `[Environment]::GetFolderPath('${name}')`], { encoding: "utf8" }).trim();
const shortcuts = [path.join(folder("Programs"), `${APP_ID}.lnk`), path.join(folder("DesktopDirectory"), `${APP_ID}.lnk`)];
const updater = (...args) => {
  const done = spawnSync(path.join(app, "runtime/node.exe"), [path.join(app, "apps/updater/src/main.ts"), ...args], { cwd: app, env, encoding: "utf8", timeout: 120_000 });
  return JSON.parse(done.stdout.trim().split("\n").at(-1));
};

/** Starts the engine that was installed, the way the app does. */
async function engine() {
  const child = spawn(path.join(app, "runtime/node.exe"), ["apps/engine/src/main.ts"], { cwd: app, env: { ...env, INFAIX_GATE_PORT: String(46000 + Math.floor(Math.random() * 2000)) }, stdio: "ignore", detached: true });
  child.unref();
  const file = path.join(home, "run/engine.json");
  await until("the engine starts", () => fs.existsSync(file));
  const { port, token, version, root } = JSON.parse(fs.readFileSync(file, "utf8"));
  const api = async (method, route, body) => (await fetch(`http://127.0.0.1:${port}${route}`, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: body && JSON.stringify(body) })).json();
  return { api, version, root, child };
}
const engineGone = () => until("the engine stops", () => !fs.existsSync(path.join(home, "run/engine.json")), 20_000);

const servers = [];
let holder;
let uninstaller;
try {
  step(`making ${first} and ${next}`);
  const pair = generateKeyPairSync("ed25519");
  const keys = { secret: pair.privateKey, open: pair.publicKey };
  const key = path.join(dir, "key.pub");
  fs.writeFileSync(key, pair.publicKey.export({ type: "spki", format: "pem" }));
  const built = programs(path.resolve(process.env.CARGO_TARGET_DIR || path.join(ROOT, "target/package")));
  const make = (version) => {
    const out = path.join(dir, version);
    const files = path.join(out, "app");
    stage(files, version, { node: runtime(), programs: built, key, rust: "test", commit: "test" });
    const about = path.join(files, "package.json");
    fs.writeFileSync(about, fs.readFileSync(about, "utf8").replace(`"version": "${first}"`, `"version": "${version}"`));
    return pack({ out, app: files, version, appId: APP_ID, lines: [`What is new in ${version}`], keys, quick: true });
  };
  const old = make(first);
  const fresh = make(next);

  step("a folder with other files is refused");
  const taken = path.join(dir, "taken");
  fs.mkdirSync(taken);
  fs.writeFileSync(path.join(taken, "yours.txt"), "yours");
  assert.equal(run(old, `/S /D=${taken}`), 2);
  assert.deepEqual(fs.readdirSync(taken), ["yours.txt"]);

  step("a first install that was cut off does not stay in the way");
  fs.mkdirSync(path.join(place, "app.new"), { recursive: true });
  fs.writeFileSync(path.join(place, "app.new/half"), "x");
  fs.writeFileSync(path.join(place, "infaixcode-setup.txt"), "x");

  step("clean install");
  assert.equal(run(old, `/S /D=${place}`), 0);
  uninstaller = path.join(place, "uninstall.exe");
  assert.equal(installed(), first);
  assert.equal(reg(UNINSTALL, "DisplayVersion"), first);
  // reg.exe answers in an old character set, so letters outside of ASCII are left out of this comparison.
  const plain = (text) => text.replace(/[^ -~]+/g, "?");
  assert.equal(plain(reg(UNINSTALL, "InstallLocation")), plain(place));
  for (const link of shortcuts) assert.ok(fs.existsSync(link), link);
  assert.match(execFileSync(path.join(app, "infaix.exe"), ["--version"], { env, encoding: "utf8" }), new RegExp(first.replaceAll(".", "\\.")));

  step("the installed engine runs with its own Node, and keeps a chat");
  let running = await engine();
  assert.equal(running.version, first);
  assert.equal(path.resolve(running.root).toLowerCase(), app.toLowerCase());
  const project = path.join(dir, "project");
  fs.mkdirSync(project);
  const chat = await running.api("POST", "/v1/sessions", { projectRoot: project, title: "keep me" });
  assert.ok(chat.id, JSON.stringify(chat));

  step("update over the network, while the engine runs");
  const server = http.createServer((req, res) => {
    const file = path.join(dir, next, path.basename(req.url ?? ""));
    if (!fs.existsSync(file)) return void res.writeHead(404).end();
    fs.createReadStream(file).pipe(res);
  });
  servers.push(server);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  env.INFAIX_UPDATE_FEED = `http://127.0.0.1:${server.address().port}`;
  // These calls wait for an answer from this same process, so they must not block it.
  const call = (...args) => new Promise((resolve, reject) => {
    const child = spawn(path.join(app, "runtime/node.exe"), [path.join(app, "apps/updater/src/main.ts"), ...args], { cwd: app, env });
    let said = "";
    child.stdout.on("data", (chunk) => (said += chunk));
    child.on("error", reject);
    child.on("close", () => resolve(JSON.parse(said.trim().split("\n").at(-1))));
  });
  assert.equal((await call("check")).result.latest, next);
  assert.equal((await call("apply")).result.state, "current");
  const done = await call("finish", "--quiet");
  assert.equal(done.result?.installer, true, JSON.stringify(done));
  await until("the new version is in place", () => fs.existsSync(path.join(app, "release.json")) && installed() === next && reg(UNINSTALL, "DisplayVersion") === next && !fs.existsSync(path.join(place, "app.old")));
  assert.ok(fs.existsSync(path.join(done.result.backup, "infaix.db")), "a backup was made");
  running = await engine();
  assert.equal(running.version, next);
  assert.equal((await running.api("GET", `/v1/sessions/${chat.id}`)).title, "keep me");
  assert.equal((await call("check")).result.state, "current");
  // The shortcuts were made with the first version, and the updater does not ask again.
  for (const link of shortcuts) assert.ok(fs.existsSync(link), link);

  step("a newer installer by hand stops the engine itself");
  assert.equal(run(fresh), 0);
  await engineGone();
  assert.equal(installed(), next);

  step("an older installer is refused");
  assert.equal(run(old), 2);
  assert.equal(installed(), next);

  step("the updater asks to close other terminals before it stops anything");
  await engine();
  const two = [1, 2].map(() => spawn(path.join(app, "infaix.exe"), ["acp"], { env, stdio: ["pipe", "ignore", "ignore"] }));
  holder = { kill: () => two.forEach((one) => one.kill()) };
  await wait(1500);
  // An update that is ready as far as anybody can tell. It must not get as far as being started.
  const later = "999.0.0";
  const fake = path.join(home, "updates", `InfaixCode-Setup-${later}.exe`);
  fs.writeFileSync(fake, "not a program");
  const about = Buffer.from(JSON.stringify(manifest(later, fake, ["x"])));
  fs.writeFileSync(path.join(home, "updates/ready.json"), JSON.stringify({ text: about.toString("base64"), signature: sign(null, about, pair.privateKey).toString("base64") }));
  assert.match((await call("finish", "--quiet")).error, /Close the other InfaixCode windows/);
  assert.ok(fs.existsSync(path.join(home, "run/engine.json")), "the engine still runs");
  holder.kill();
  await wait(500);
  assert.equal(updater("stop").result, "stopped");
  await engineGone();

  step("a program that is still open blocks it, and the old version stays whole");
  holder = spawn(path.join(app, "runtime/node.exe"), ["-e", "setTimeout(()=>{},120000)"], { stdio: "ignore" });
  await wait(500);
  assert.equal(run(fresh, "/S /UPDATE"), 2);
  assert.equal(installed(), next);
  assert.deepEqual(fs.readdirSync(place).sort(), ["app", "infaixcode-setup.txt", "uninstall.exe"]);
  assert.match(fs.readFileSync(path.join(path.dirname(fresh), "failed.txt"), "utf8"), /still open/);
  assert.equal(run(uninstaller, `/S _?=${place}`), 3, "nor can it be removed now");
  assert.equal(installed(), next);
  holder.kill();
  await wait(500);

  step("a damaged installer changes nothing");
  const broken = path.join(dir, "broken.exe");
  const bytes = fs.readFileSync(fresh);
  bytes.fill(0, bytes.length - 5_000_000, bytes.length - 4_000_000);
  fs.writeFileSync(broken, bytes);
  assert.notEqual(run(broken), 0);
  fs.writeFileSync(broken, fs.readFileSync(fresh).subarray(0, 20_000_000));
  assert.notEqual(run(broken), 0);
  assert.equal(installed(), next);

  step("an update that was cut off in the middle is repaired");
  fs.renameSync(app, path.join(place, "app.old"));
  fs.mkdirSync(path.join(place, "app.new"));
  fs.writeFileSync(path.join(place, "app.new/half"), "x");
  assert.equal(run(fresh), 0);
  assert.equal(installed(), next);
  assert.deepEqual(fs.readdirSync(place).sort(), ["app", "infaixcode-setup.txt", "uninstall.exe"]);

  step("uninstall: everything of ours goes, everything of yours stays");
  fs.writeFileSync(path.join(place, "yours.txt"), "yours");
  assert.equal(run(uninstaller, `/S _?=${place}`), 0);
  assert.deepEqual(fs.readdirSync(place).filter((name) => name !== "uninstall.exe"), ["yours.txt"]);
  for (const link of shortcuts) assert.ok(!fs.existsSync(link), link);
  assert.equal(reg(UNINSTALL, "DisplayVersion"), undefined);
  assert.equal(reg(`Software\\${APP_ID}`, "Version"), undefined);
  assert.ok(fs.existsSync(path.join(home, "infaix.db")));
  uninstaller = undefined;
  console.log("All good.");
} catch (err) {
  console.error(`\nFailed: ${err.stack ?? err}`);
  const log = path.join(process.env.LOCALAPPDATA ?? "", APP_ID, "logs/install.log");
  if (fs.existsSync(log)) console.error(fs.readFileSync(log, "utf16le").split("\n").slice(-15).join("\n"));
  process.exitCode = 1;
} finally {
  holder?.kill();
  for (const server of servers) server.close();
  if (fs.existsSync(path.join(app, "runtime/node.exe"))) updater("stop", "--force");
  if (uninstaller && fs.existsSync(uninstaller)) run(uninstaller, `/S _?=${place}`);
  fs.rmSync(path.join(process.env.LOCALAPPDATA ?? dir, APP_ID), { recursive: true, force: true });
  await wait(500);
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
  } catch (err) {
    console.error(`${dir} could not be removed: ${err.message}`);
  }
}
