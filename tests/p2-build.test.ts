// Build, run and test: which commands a project offers, and which problems are found in what they print.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileTasks, findProblems, pickTask, projectTasks } from "../apps/engine/src/build.ts";
import { setTrusted } from "../apps/engine/src/harness.ts";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "ix-build-"));
process.env.INFAIX_HOME = path.join(home, "home");
after(() => fs.rmSync(home, { recursive: true, force: true }));

function project(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(home, "p-"));
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(root, name), text);
  setTrusted(root, true);
  return root;
}

describe("what can be run", () => {
  it("knows the usual kinds of project", () => {
    const of = (files: Record<string, string>, kind: string) => projectTasks(project(files)).filter((task) => task.kind === kind).map((task) => task.command);
    const scripts = JSON.stringify({ scripts: { build: "x", dev: "x", test: "x", "bad; rm": "x", "-g": "x" } });
    assert.deepEqual(of({ "package.json": scripts, "pnpm-lock.yaml": "" }, "build"), ["pnpm run build"]);
    assert.deepEqual(of({ "package.json": scripts }, "run"), ["npm run dev"]);
    assert.ok(projectTasks(project({ "package.json": scripts })).every((task) => !/;| -g/.test(task.command)));
    assert.deepEqual(of({ "Cargo.toml": "" }, "build"), ["cargo build"]);
    assert.deepEqual(of({ "App.csproj": "" }, "run"), ["dotnet run"]);
    assert.deepEqual(of({ "pom.xml": "" }, "test"), ["mvn test"]);
    assert.deepEqual(of({ Makefile: "all: a\n\ttrue\nX := 1\n" }, "build"), ["make all"]);
    assert.deepEqual(projectTasks(project({ "package.json": "[1", "deno.json": "null" })), []);
  });

  it("offers nothing in a folder that is not trusted, and starts nothing that is not on the list", () => {
    const root = project({ "Cargo.toml": "", "a.js": "" });
    assert.throws(() => pickTask(root, "rm -rf /", undefined), /no such command/);
    assert.throws(() => pickTask(root, 'node "./a.js"', "../a.js"), /no such command/);
    assert.equal(pickTask(root, 'node "./a.js"', "a.js").name, "Run a.js");
    setTrusted(root, false);
    assert.deepEqual(projectTasks(root, "a.js"), []);
  });

  it("a file's name cannot add a command", () => {
    for (const name of ['a"; calc; ".js', "a$(calc).py", "a`b.js", "a&b.js", "%PATH%.js", "-e.js"]) assert.deepEqual(fileTasks("/p", name), [], name);
    assert.equal(fileTasks("/p", "my file.py").length, 1);
    assert.deepEqual(fileTasks("/p", "a.c").map((task) => task.kind), ["run", "build"]);
    assert.deepEqual(fileTasks("/p", "notes.md"), []);
  });
});

describe("problems in the output", () => {
  const root = path.resolve("/work/app");
  const one = (text: string) => findProblems(root, text).map((p) => `${p.severity} ${p.file}:${p.line}:${p.column} ${p.code ?? ""} ${p.text}`.replace(/ +/g, " "));

  it("reads the common compilers", () => {
    assert.deepEqual(one("src/a.ts(3,5): error TS2322: Type 'x' is not y."), ["error src/a.ts:3:5 TS2322 Type 'x' is not y."]);
    assert.deepEqual(one("\u001b[96msrc/a.ts\u001b[0m:\u001b[93m3\u001b[0m:\u001b[93m5\u001b[0m - \u001b[91merror\u001b[0m\u001b[90m TS2322: \u001b[0mBad."), ["error src/a.ts:3:5 TS2322 Bad."]);
    assert.deepEqual(one("error[E0308]: mismatched types\n --> src\\main.rs:4:9\n  |\nwarning: unused variable: `x`\n   --> src/lib.rs:2:7"), ["error src/main.rs:4:9 E0308 mismatched types", "warning src/lib.rs:2:7 unused variable: `x`"]);
    assert.deepEqual(one("main.c:7:3: fatal error: 'x.h' file not found"), ["error main.c:7:3 'x.h' file not found"]);
    assert.deepEqual(one("./cmd/main.go:12:2: undefined: foo"), ["error cmd/main.go:12:2 undefined: foo"]);
    assert.deepEqual(one("Main.java:5: error: ';' expected"), ["error Main.java:5:1 ';' expected"]);
    assert.deepEqual(one(`${path.join(root, "Program.cs")}(9,13): error CS0103: The name 'x' does not exist [${path.join(root, "app.csproj")}]`), ["error Program.cs:9:13 CS0103 The name 'x' does not exist"]);
  });

  it("reads linters and errors at run time", () => {
    assert.deepEqual(one("src/a.js\n  12:5  error  'x' is not defined  no-undef\n\n✖ 1 problem"), ["error src/a.js:12:5 no-undef 'x' is not defined"]);
    assert.deepEqual(one(`Traceback (most recent call last):\n  File "app.py", line 3, in <module>\n    go()\n  File "lib/x.py", line 8, in go\n  File "C:\\Python\\lib\\json.py", line 1, in loads\nValueError: bad value`), ["error lib/x.py:8:1 ValueError: bad value"]);
    assert.deepEqual(one(`TypeError: x is not a function\n    at Object.<anonymous> (${path.join(root, "a.js")}:3:9)\n    at Module._compile (node:internal/modules:1:1)`), ["error a.js:3:9 TypeError: x is not a function"]);
  });

  it("leaves out other people's files, doubles and noise", () => {
    assert.deepEqual(one("node_modules/x/a.ts(1,1): error TS1: a\n../b.c:1:1: error: b\nhttp://localhost:3000:1:1\nall good"), []);
    assert.equal(one("a.c:1:1: error: x\na.c:1:1: error: x").length, 1);
    const start = Date.now();
    findProblems(root, `${"a:".repeat(900)}\n`.repeat(2_000));
    assert.ok(Date.now() - start < 3_000, `${Date.now() - start} ms`);
  });
});
