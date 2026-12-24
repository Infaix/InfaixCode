import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { listProjectFiles, openProjectFile, saveProjectFile } from "../apps/engine/src/files.ts";

describe("editor files", () => {
  let dir = "";
  const root = () => path.join(dir, "project");
  const file = (name: string) => path.join(root(), name);
  before(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ix-save-")));
    fs.mkdirSync(root());
  });
  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("saves exactly what was typed, line endings and byte order mark included", () => {
    fs.writeFileSync(file("a.txt"), "\uFEFFone\r\ntwo\n");
    const opened = openProjectFile(root(), "a.txt");
    assert.equal(opened.readOnly, undefined);
    const saved = saveProjectFile(root(), "a.txt", `${opened.text}three\r\n`, opened.version);
    assert.equal(fs.readFileSync(file("a.txt"), "utf8"), "\uFEFFone\r\ntwo\nthree\r\n");
    assert.equal(openProjectFile(root(), "a.txt").version, saved.version);
    assert.deepEqual(fs.readdirSync(root()), ["a.txt"]);
  });

  it("refuses to overwrite a newer, deleted or already existing file", () => {
    fs.writeFileSync(file("b.txt"), "one");
    const opened = openProjectFile(root(), "b.txt");
    fs.writeFileSync(file("b.txt"), "the agent's edit");
    assert.throws(() => saveProjectFile(root(), "b.txt", "mine", opened.version), /changed on disk/);
    assert.throws(() => saveProjectFile(root(), "b.txt", "mine", null), /already exists/);
    assert.equal(fs.readFileSync(file("b.txt"), "utf8"), "the agent's edit");
    fs.rmSync(file("b.txt"));
    assert.throws(() => saveProjectFile(root(), "b.txt", "mine", opened.version), /deleted or moved/);
    saveProjectFile(root(), "sub/new.txt", "x", null);
    assert.equal(fs.readFileSync(file("sub/new.txt"), "utf8"), "x");
  });

  it("stays inside the project and away from keys", () => {
    assert.throws(() => saveProjectFile(root(), "../out.txt", "x", null));
    assert.throws(() => saveProjectFile(root(), path.join(dir, "out.txt"), "x", null));
    assert.ok(!fs.existsSync(path.join(dir, "out.txt")));
    const home = process.env.INFAIX_HOME;
    process.env.INFAIX_HOME = root();
    try {
      fs.mkdirSync(file("keys"), { recursive: true });
      assert.throws(() => saveProjectFile(root(), "keys/mine.txt", "x", null), /keys folder/);
      fs.writeFileSync(file("keys/mine.txt"), "made up");
      assert.throws(() => openProjectFile(root(), "keys/mine.txt"), /keys folder/);
      assert.throws(() => listProjectFiles(root(), "keys"), /keys folder/);
      fs.mkdirSync(file("run"));
      fs.writeFileSync(file("run/gate-admin.token"), "made up");
      fs.writeFileSync(file("secrets.json"), "{}");
      assert.throws(() => openProjectFile(root(), "run/gate-admin.token"), /access tokens/);
      assert.throws(() => openProjectFile(root(), "secrets.json"), /access tokens/);
      // A hard link gives the same file an innocent name.
      fs.linkSync(file("run/gate-admin.token"), file("notes.txt"));
      assert.throws(() => openProjectFile(root(), "notes.txt"), /access tokens/);
      fs.writeFileSync(file("plain.txt"), "fine");
      fs.linkSync(file("plain.txt"), file("plain2.txt"));
      assert.equal(openProjectFile(root(), "plain2.txt").text, "fine");
    } finally {
      if (home === undefined) delete process.env.INFAIX_HOME;
      else process.env.INFAIX_HOME = home;
    }
  });

  it("opens text it cannot save safely as read only", () => {
    fs.writeFileSync(file("latin.txt"), Buffer.from([0x63, 0x61, 0x66, 0xe9]));
    assert.match(openProjectFile(root(), "latin.txt").readOnly!, /not UTF-8/);
    fs.writeFileSync(file("big.txt"), "a".repeat(2_000_001));
    assert.match(openProjectFile(root(), "big.txt").readOnly!, /2 MB/);
    fs.writeFileSync(file("bin"), Buffer.from([1, 0, 2]));
    assert.throws(() => openProjectFile(root(), "bin"), /binary/);
  });
});
