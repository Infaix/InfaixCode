import { after, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { apply, check, compareVersions, finish, readManifest, release } from "../apps/updater/src/release.ts";
import type { Source } from "../apps/updater/src/release.ts";
import { VERSION } from "../packages/platform/src/index.ts";
// @ts-expect-error plain JavaScript, so it runs before anything is set up
import { PLACES, agreed, setVersion } from "../scripts/release/version.mjs";
// @ts-expect-error plain JavaScript
import { MIN_WINDOWS_BUILD, manifest, mayShip, neededLibraries, notes, readPrivateKey, sources, takeKey, wanted } from "../scripts/release/package.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const windows = process.platform === "win32";
let home = "";
const oldHome = process.env.INFAIX_HOME;
before(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "ix-release-"));
});
after(() => {
  if (oldHome === undefined) delete process.env.INFAIX_HOME;
  else process.env.INFAIX_HOME = oldHome;
  fs.rmSync(home, { recursive: true, force: true });
});

describe("the version", () => {
  it("is the same in every place, and the programs say it", () => {
    assert.equal(agreed(), VERSION);
    for (const file of ["apps/cli-rs/src/main.rs", "apps/engine/src/main.ts", "apps/engine/src/server.ts", "apps/gate/src/main.ts", "apps/cli/src/main.ts"]) {
      assert.doesNotMatch(fs.readFileSync(path.join(ROOT, file), "utf8"), /"\d+\.\d+\.\d+"/, `${file} has a version of its own`);
    }
  });
  it("is changed everywhere at once, and a difference is found", () => {
    const copy = path.join(home, "versions");
    for (const [file] of PLACES) {
      fs.mkdirSync(path.dirname(path.join(copy, file)), { recursive: true });
      fs.copyFileSync(path.join(ROOT, file), path.join(copy, file));
    }
    setVersion("2.10.3", copy);
    assert.equal(agreed(copy), "2.10.3");
    assert.match(fs.readFileSync(path.join(copy, "apps/cli-rs/Cargo.toml"), "utf8"), /^crossterm = \{ version = "=0/m, "other versions stay");
    const toml = path.join(copy, "apps/desktop-gpui/Cargo.toml");
    fs.writeFileSync(toml, fs.readFileSync(toml, "utf8").replace('version = "2.10.3"', 'version = "2.10.2"'));
    assert.throws(() => agreed(copy), /desktop-gpui\/Cargo.toml says 2\.10\.2/);
    for (const odd of ["1.0", "v1.0.0", "1.0.0-beta", "01.0.0", ""]) assert.throws(() => setVersion(odd, copy), /plain numbers/);
  });
  it("compares by number", () => {
    assert.ok(compareVersions("1.10.0", "1.9.9") > 0 && compareVersions("1.0.0", "1.0.0") === 0 && compareVersions("0.9.9", "1.0.0") < 0);
  });
});

describe("the package", () => {
  it("has all that runs and nothing else", { skip: !fs.existsSync(path.join(ROOT, ".git")) }, () => {
    const files: string[] = sources();
    for (const need of ["package.json", "apps/engine/src/main.ts", "apps/engine/public/index.html", "apps/gate/src/main.ts", "apps/worker/src/main.ts", "apps/updater/src/release.ts", "packages/platform/src/version.ts", "packaging/windows/path.ps1"]) assert.ok(files.includes(need), need);
    assert.ok(files.some((file) => /^packages\/store\/migrations\/.*\.sql$/.test(file)));
    assert.ok(!files.some((file) => /(^|\/)(tests?|target|docs|spikes|node_modules)\//.test(file) && !/^apps\/engine\/(skills|ecc)\//.test(file)));
  });
  it("leaves out keys and private files", () => {
    for (const file of [".env", "InfaixCode/api-keys.env", "tests/a.test.ts", "scripts/release/key.mjs", "apps/desktop-gpui/target/x", "update-key.pem", "CLAUDE.md"]) assert.ok(!wanted(file), file);
  });
  it("every import inside it leads to a file inside it", () => {
    const list = fs.readdirSync(ROOT, { recursive: true, encoding: "utf8" as const }).length ? ["apps/engine/src", "apps/gate/src", "apps/worker/src", "apps/updater/src", ...fs.readdirSync(path.join(ROOT, "packages")).map((name) => `packages/${name}/src`)] : [];
    for (const dir of list) for (const name of fs.readdirSync(path.join(ROOT, dir), { recursive: true, encoding: "utf8" })) {
      if (!name.endsWith(".ts")) continue;
      const file = path.join(ROOT, dir, name);
      for (const [, from] of fs.readFileSync(file, "utf8").matchAll(/^(?:import|export)[^;]*? from "(\.[^"]+)"/gm)) {
        const way = path.relative(ROOT, path.resolve(path.dirname(file), from)).replaceAll("\\", "/");
        assert.ok(wanted(way) && fs.existsSync(path.join(ROOT, way)), `${dir}/${name} needs ${way}`);
      }
    }
  });
  it("only takes licences that allow it", () => {
    for (const good of ["MIT", "MIT OR Apache-2.0", "MIT/Apache-2.0", "(MIT OR Apache-2.0) AND Unicode-3.0", "Apache-2.0 WITH LLVM-exception", "GPL-3.0-or-later OR MIT"]) assert.ok(mayShip(good), good);
    for (const bad of ["GPL-3.0-or-later", "AGPL-3.0", "MIT AND GPL-2.0", "", undefined, "SSPL-1.0"]) assert.ok(!mayShip(bad), String(bad));
  });
  it("shows what is new, and stops without it", () => {
    assert.deepEqual(notes("# New\n\n## 1.1.0\n\n- One\n- Two\n\n## 1.0.0\n\n- Old\n", "1.1.0"), ["One", "Two"]);
    assert.throws(() => notes("## 1.1.0\n- x\n", "1.1.1"), /no lines for 1\.1\.1/);
    assert.ok(notes(fs.readFileSync(path.join(ROOT, "CHANGELOG.md"), "utf8"), VERSION).length);
  });
  it("reads which libraries a program needs", { skip: !windows }, () => {
    assert.ok(neededLibraries(process.execPath).some((name: string) => /^kernel32\.dll$/i.test(name)));
    assert.throws(() => neededLibraries(path.join(ROOT, "package.json").replace("package.json", "apps/desktop-gpui/assets/infaix.ico")));
  });
  it("keeps the update key away from every program it starts", () => {
    const env: Record<string, string> = { INFAIX_UPDATE_KEY: "made up", INFAIX_UPDATE_KEY_FILE: "somewhere", OTHER: "stays" };
    assert.deepEqual(takeKey(env), { text: "made up", file: "somewhere" });
    assert.deepEqual(env, { OTHER: "stays" });
    // On GitHub only the step that signs has it, and that one starts nothing.
    const steps = fs.readFileSync(path.join(ROOT, ".github/workflows/release.yml"), "utf8").split(/^ {6}- /m).filter((step) => step.includes("secrets.INFAIX_UPDATE_KEY"));
    assert.equal(steps.length, 1);
    assert.match(steps[0], /run: node scripts\/release\/package\.mjs --sign\r?\n/);
  });
  it("pins one official Node", () => {
    const pinned = JSON.parse(fs.readFileSync(path.join(ROOT, "packaging/node.json"), "utf8"));
    assert.match(pinned.version, /^24\.\d+\.\d+$/);
    assert.match(pinned.sha256, /^[0-9a-f]{64}$/);
    const workflow = fs.readFileSync(path.join(ROOT, ".github/workflows/release.yml"), "utf8");
    assert.ok(workflow.includes(`node-version: ${pinned.version}`), "the release workflow uses another Node");
  });
});

describe("the infaix command in your PATH", { skip: !windows }, () => {
  const KEY = `Software\\InfaixCodeTest-${process.pid}`;
  const script = path.join(ROOT, "packaging/windows/path.ps1");
  const run = (action: string, folder: string) => execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script, action, folder, KEY], { stdio: "pipe" });
  const ps = (command: string) => execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command], { encoding: "utf8" }).trim();
  const value = () => ps(`[Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('${KEY}').GetValue('Path', '', 'DoNotExpandEnvironmentNames')`);
  after(() => ps(`Remove-Item -Path 'HKCU:\\${KEY}' -Recurse -ErrorAction SilentlyContinue`));
  it("is added once and taken out again, and a long PATH survives", { timeout: 60_000 }, () => {
    const long = `%USERPROFILE%\\bin;${Array.from({ length: 60 }, (_, i) => `C:\\some folder\\number ${i} with a long name`).join(";")}`;
    assert.ok(long.length > 2000);
    ps(`$k=[Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('${KEY}'); $k.SetValue('Path', '${long}', 'ExpandString')`);
    run("add", "C:\\My Apps\\InfaixCode\\app");
    run("add", "C:\\My Apps\\InfaixCode\\app\\");
    assert.equal(value(), `${long};C:\\My Apps\\InfaixCode\\app\\`);
    run("remove", "C:\\My Apps\\InfaixCode\\app");
    assert.equal(value(), long);
  });
});

describe("an update from a release", { timeout: 60_000 }, () => {
  const pair = generateKeyPairSync("ed25519");
  const other = generateKeyPairSync("ed25519");
  const key = pair.publicKey.export({ type: "spki", format: "pem" }) as string;
  const SETUP = Buffer.alloc(300_000, "installer ");
  let files: Record<string, Buffer | undefined> = {};
  /** Breaks the connection after this many bytes of the installer, this many times. */
  let cut = { after: 0, times: 0 };
  const ranges: Array<string | undefined> = [];
  let base = "";
  const server = http.createServer((req, res) => {
    const name = (req.url ?? "").slice(1);
    const body = files[name];
    if (!body) return void res.writeHead(404).end();
    if (!name.endsWith(".exe")) return void res.end(body);
    ranges.push(req.headers.range);
    const from = Number(/bytes=(\d+)-/.exec(req.headers.range ?? "")?.[1] ?? 0);
    const rest = body.subarray(from);
    res.writeHead(from ? 206 : 200, { "content-length": rest.length, ...(from ? { "content-range": `bytes ${from}-${body.length - 1}/${body.length}` } : {}) });
    if (cut.times > 0) {
      cut.times -= 1;
      res.write(rest.subarray(0, cut.after), () => setTimeout(() => res.destroy(), 30));
    } else res.end(rest);
  });
  before(async () => {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(() => server.close());

  const started: Array<[string, string[]]> = [];
  const steps: string[] = [];
  const report = (step: string, detail?: string) => void steps.push(`${step} ${detail ?? ""}`.trim());
  const source = (more: Partial<Source> = {}): Source => ({ latest: base, files: () => base, key, current: "1.0.0", windowsBuild: 26100, stallMs: 400, start: async (file, args) => void started.push([file, args]), open: async () => ({ apps: 1, terminals: 0 }), ...more });
  function publish(version: string, more: Record<string, unknown> = {}, signer = pair.privateKey): void {
    const file = path.join(home, `InfaixCode-Setup-${version}.exe`);
    fs.writeFileSync(file, SETUP);
    const text = Buffer.from(JSON.stringify({ ...manifest(version, file, ["Better editor", "Faster start"]), ...more }));
    files = { [`InfaixCode-Setup-${version}.exe`]: SETUP, "update.json": text, "update.json.sig": Buffer.from(sign(null, text, signer).toString("base64")) };
  }
  let folder = "";
  beforeEach((context) => {
    process.env.INFAIX_HOME = path.join(home, (context as { name: string }).name.replace(/\W+/g, "-").slice(0, 30));
    folder = path.join(process.env.INFAIX_HOME, "updates");
    cut = { after: 0, times: 0 };
    ranges.length = started.length = steps.length = 0;
    publish("1.1.0");
  });

  it("is found, downloaded, checked and handed to the installer", async () => {
    const found = await check(source());
    assert.deepEqual([found.state, found.latest, found.commits.map((row) => row.title)], ["available", "1.1.0", ["Better editor", "Faster start"]]);
    const got = await apply(report, source());
    // The app reads this as "ready": nothing new any more, but something was fetched.
    assert.deepEqual([got.state, got.commits.length], ["current", 2]);
    assert.ok(steps.includes("download version 1.1.0, 100%"), steps.join());
    const setup = path.join(folder, "InfaixCode-Setup-1.1.0.exe");
    assert.deepEqual(fs.readFileSync(setup), SETUP);
    const done = await finish(report, true, source());
    assert.equal(done.installer, true);
    assert.ok(fs.existsSync(done.backup));
    assert.deepEqual(started, [[setup, ["/S", "/UPDATE", "/OPEN"]]]);
    assert.match(fs.readFileSync(path.join(process.env.INFAIX_HOME!, "logs/update.log"), "utf8"), /installing 1\.1\.0 over 1\.0\.0/);
    assert.ok(!fs.existsSync(path.join(folder, "lock")));
    // Once the new version runs, the installer is not needed any more.
    assert.equal((await check(source({ current: "1.1.0" }))).state, "current");
    assert.ok(!fs.existsSync(setup));
  });

  it("goes on after a broken connection", async () => {
    cut = { after: 100_000, times: 2 };
    assert.equal((await apply(report, source())).commits.length, 2);
    assert.deepEqual(ranges, [undefined, "bytes=100000-", "bytes=200000-"]);
  });

  it("keeps what is there when the connection stays broken", async () => {
    cut = { after: 40_000, times: 99 };
    await assert.rejects(apply(report, source()), /did not finish.*kept.*keeps working/);
    const part = path.join(folder, "InfaixCode-Setup-1.1.0.exe.part");
    assert.equal(fs.statSync(part).size, 160_000);
    cut.times = 0;
    await apply(report, source());
    assert.equal(ranges.at(-1), "bytes=160000-");
    assert.ok(!fs.existsSync(part));
  });

  it("throws away a file that is not the one that was released", async () => {
    files["InfaixCode-Setup-1.1.0.exe"] = Buffer.alloc(SETUP.length, "evil");
    await assert.rejects(apply(report, source()), /not the file that was released/);
    assert.deepEqual(fs.readdirSync(folder).filter((name) => /exe|ready/.test(name)), []);
    files["InfaixCode-Setup-1.1.0.exe"] = Buffer.concat([SETUP, SETUP]);
    await assert.rejects(apply(report, source()));
    await assert.rejects(finish(report, true, source()), /No downloaded update/);
    assert.deepEqual(started, []);
  });

  it("refuses what is not signed with our key", async () => {
    publish("1.1.0", {}, other.privateKey);
    assert.match((await check(source())).reason!, /does not carry the InfaixCode signature/);
    publish("1.1.0");
    files["update.json"] = Buffer.from(files["update.json"]!.toString().replace("1.1.0", "9.9.9"));
    assert.equal((await check(source())).state, "blocked");
    files["update.json.sig"] = undefined;
    assert.equal((await check(source())).state, "blocked");
    assert.match((await check(source({ key: undefined }))).reason!, /without an update key/);
    assert.deepEqual(ranges, [], "nothing was downloaded");
  });

  it("refuses a signed file that says something odd", () => {
    const read = (more: object) => {
      publish("1.1.0", more as Record<string, unknown>);
      return () => readManifest(files["update.json"]!, files["update.json.sig"]!.toString(), key);
    };
    assert.equal(read({})().version, "1.1.0");
    for (const odd of [{ file: "..\\..\\evil.exe" }, { file: "InfaixCode-Setup-1.1.1.exe" }, { version: "1.1.0-x" }, { size: -1 }, { size: 9e12 }, { sha256: "x" }, { format: 2 }]) assert.throws(read(odd), /newer updater/, JSON.stringify(odd));
  });

  it("is looked at again before it starts", async () => {
    await apply(report, source());
    await assert.rejects(finish(report, true, source({ open: async () => ({ apps: 1, terminals: 1 }) })), /Close the other InfaixCode windows/);
    assert.ok(!steps.some((step) => step.startsWith("stop")), "the engine was not stopped for nothing");
    fs.appendFileSync(path.join(folder, "InfaixCode-Setup-1.1.0.exe"), "x");
    await assert.rejects(finish(report, true, source()), /changed or removed/);
    assert.deepEqual(started, []);
    await assert.rejects(finish(report, true, source()), /No downloaded update/);
  });

  it("never goes back, and says when Windows is too old", async () => {
    assert.equal((await check(source({ current: "1.1.0" }))).state, "current");
    assert.equal((await check(source({ current: "1.2.0" }))).state, "current");
    assert.match((await check(source({ windowsBuild: MIN_WINDOWS_BUILD - 1 }))).reason!, /needs a newer Windows/);
  });

  it("says so when there is no network, no release, or an update failed", async () => {
    assert.match((await check(source({ latest: "http://127.0.0.1:9" }))).reason!, /could not be reached/);
    files = {};
    const none = await check(source());
    assert.match(none.reason!, /no release/);
    assert.equal(none.state, "current", "nothing is wrong with this copy");
    publish("1.1.0");
    fs.writeFileSync(path.join(folder, "failed.txt"), "InfaixCode was still open.");
    const failed = await check(source());
    assert.ok(failed.failed);
    assert.match(failed.reason!, /did not finish: InfaixCode was still open/);
    assert.equal((await check(source())).state, "available", "told once");
  });

  it("runs once at a time, and a lock left behind does not stay in the way", async () => {
    await check(source());
    fs.writeFileSync(path.join(folder, "lock"), String(process.pid));
    await assert.rejects(apply(report, source()), /already being installed/);
    fs.writeFileSync(path.join(folder, "lock"), "999999999");
    assert.equal((await apply(report, source())).commits.length, 2);
  });

  it("leaves the engine of another copy alone", async () => {
    const run = path.join(process.env.INFAIX_HOME!, "run");
    fs.mkdirSync(run, { recursive: true });
    const app = path.join(process.env.INFAIX_HOME!, "app");
    let asked = 0;
    const engine = http.createServer((req, res) => {
      asked += 1;
      if (req.url === "/health") return void res.end(JSON.stringify({ service: "infaix-engine" }));
      res.writeHead(409).end();
    });
    await new Promise<void>((resolve) => engine.listen(0, "127.0.0.1", resolve));
    const say = (root?: string) => fs.writeFileSync(path.join(run, "engine.json"), JSON.stringify({ pid: process.pid, port: (engine.address() as AddressInfo).port, token: "t", root }));
    say(path.join(home, "checkout"));
    assert.equal(await release(app, report, false), "stopped");
    say(undefined);
    assert.equal(await release(app, report, false), "stopped");
    assert.equal(asked, 0);
    say(app);
    assert.equal(await release(app, report, false), "working");
    engine.close();
  });
});

describe("the key for updates", () => {
  it("is read however it was pasted, and a wrong one says what is wrong without showing it", () => {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const pem = privateKey.export({ type: "pkcs8", format: "pem" }) as string;
    const [first, body, last] = pem.trim().split("\n");
    for (const text of [pem, pem.trim(), pem.replaceAll("\n", "\r\n"), `${first} ${body} ${last}`, first + body + last, body, `"${pem}"`, pem.replaceAll("\n", "\\n"), `\ufeff  ${pem}\n\n`, `${first}\n${body.slice(0, 30)}\n${body.slice(30)}\n${last}`]) assert.ok(readPrivateKey(text).equals(privateKey));
    const says = (text: string, wanted: RegExp) => assert.throws(() => readPrivateKey(text), (err: Error) => wanted.test(err.message) && !err.message.includes(body.slice(8, 20)));
    says("", /empty/);
    says(`${first}\n${last}`, /only the BEGIN/);
    says(publicKey.export({ type: "spki", format: "pem" }) as string, /public half/);
    says("C:\\Users\\me\\update-key.pem", /name of the file/);
    says(pem.replace(body, body.slice(0, 40)), /40 characters/);
    says(pem.replace(body, `${body.slice(0, 20)}...`), /characters that no key has/);
  });
  it("is never made inside the repository, and never twice", () => {
    const run = (file: string) => spawnSync(process.execPath, [path.join(ROOT, "scripts/release/key.mjs"), file], { encoding: "utf8" });
    const inside = run(path.join(ROOT, "key.pem"));
    assert.equal(inside.status, 1);
    assert.match(inside.stderr, /must not be inside the repository/);
    const there = path.join(home, "there.pem");
    fs.writeFileSync(there, "x");
    assert.match(run(there).stderr, /There is a key already/);
    assert.equal(createHash("md5").update(fs.readFileSync(there)).digest("hex"), createHash("md5").update("x").digest("hex"));
  });
});
