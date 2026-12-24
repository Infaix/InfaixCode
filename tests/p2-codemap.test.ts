// The code map: which file refers to which, in several languages, on real files in a temporary folder.
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { codeMap } from "../apps/engine/src/codemap.ts";

let dir = "";
const put = (name: string, text: string) => (fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true }), fs.writeFileSync(path.join(dir, name), text));
const read = async () => {
  const map = await codeMap(dir);
  return { map, links: map.links.map(([from, to]) => `${map.files[from].path} > ${map.files[to].path}`).sort(), packages: map.packages.map((row) => row.name).sort() };
};
const only = (links: string[], start: string) => links.filter((link) => link.startsWith(start));

describe("code map", () => {
  before(() => {
    dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "ix-map-")));
    put("package.json", '{"name":"top","imports":{"#lib":"./lib/index.ts"}}');
    put("tsconfig.json", '{\n  // short names\n  "compilerOptions": { "paths": { /* two */ "@/*": ["./web/*"], "x//y": ["./lib/z.ts"], }, },\n}');
    put("lib/index.ts", 'export * from "./deep.js";\nexport { a } from "./a";\n');
    put("lib/deep.ts", "export const deep = 1;\n");
    put("lib/a.tsx", 'import React from "react";\nimport type {\n  B,\n} from "@/b";\nconst c = await import("../web/c.ts");\nconst w = new URL("./worker.ts", import.meta.url);\n');
    put("lib/worker.ts", 'import fs from "node:fs";\nimport "#lib";\nimport { x } from "@scope/pack/sub";\nimport p from "part";\n');
    put("web/b.ts", '// import "./c";\nconst text = "from nowhere";\n');
    put("web/c.ts", 'const lost = require("./not-there");\n');
    put("packages/part/package.json", '{"name":"part","main":"dist/index.js"}');
    put("packages/part/src/index.ts", "export default 1;\n");
    put("rust/src/main.rs", 'mod chats;\nmod view;\nuse serde_json::Value;\nuse chats::x;\n// mod gone;\nconst A: &[u8] = include_bytes!("../note.md");\n');
    put("rust/src/chats.rs", "use crate::view::inner::Thing;\nuse std::fs;\n");
    put("rust/src/view/mod.rs", "mod inner;\n");
    put("rust/src/view/inner.rs", "use super::*;\nuse crate::{chats, view};\n");
    put("rust/note.md", "See [chats](src/chats.rs#top), [web](https://example.com/a.md) and [[guide]].\n");
    put("docs/guide.md", "# Guide\n");
    put("py/app/main.py", "from .util import tidy\nfrom . import store\nfrom app import (\n  names,\n)\nimport numpy as np, app.names\n");
    for (const name of ["__init__", "util", "store", "names"]) put(`py/app/${name}.py`, "");
    put("go/go.mod", "module example.com/thing\n");
    put("go/main.go", 'package main\n\nimport (\n\t"fmt"\n\t"example.com/thing/box"\n\t"github.com/a/b/c"\n)\n');
    put("go/box/box.go", "package box\n");
    put("go/box/box_test.go", "package box\n");
    put("node_modules/react/index.js", "");
  });
  after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

  it("follows imports to the files they mean", async () => {
    const { map, links, packages } = await read();
    assert.deepEqual(only(links, "lib/"), [
      "lib/a.tsx > lib/worker.ts",
      "lib/a.tsx > web/b.ts",
      "lib/a.tsx > web/c.ts",
      "lib/index.ts > lib/a.tsx",
      "lib/index.ts > lib/deep.ts",
      "lib/worker.ts > lib/index.ts",
      "lib/worker.ts > packages/part/src/index.ts",
    ]);
    assert.deepEqual(only(links, "web/"), [], "comments, plain text and missing files are no links");
    assert.deepEqual(only(links, "rust/"), [
      "rust/note.md > docs/guide.md",
      "rust/note.md > rust/src/chats.rs",
      "rust/src/chats.rs > rust/src/view/inner.rs",
      "rust/src/main.rs > rust/note.md",
      "rust/src/main.rs > rust/src/chats.rs",
      "rust/src/main.rs > rust/src/view/mod.rs",
      "rust/src/view/inner.rs > rust/src/chats.rs",
      "rust/src/view/inner.rs > rust/src/view/mod.rs",
      "rust/src/view/mod.rs > rust/src/view/inner.rs",
    ]);
    assert.deepEqual(only(links, "py/"), ["__init__", "names", "store", "util"].map((name) => `py/app/main.py > py/app/${name}.py`));
    assert.deepEqual(only(links, "go/"), ["go/main.go > go/box/box.go"]);
    assert.deepEqual(packages, ["@scope/pack", "github.com/a/b", "numpy", "react", "serde-json"]);
    assert.ok(!map.files.some((file) => file.path.includes("node_modules")));
    assert.equal(map.files.find((file) => file.path === "lib/index.ts")!.lines, 3);
  });

  it("sees a change the next time, and answers two at once with one reading", async () => {
    put("web/b.ts", 'import "./c";\n\n');
    const [one, two] = await Promise.all([codeMap(dir), codeMap(dir)]);
    assert.equal(one, two);
    assert.deepEqual(only((await read()).links, "web/"), ["web/b.ts > web/c.ts"]);
  });

  it("does not read a key file under another name", async () => {
    const home = process.env.INFAIX_HOME;
    process.env.INFAIX_HOME = path.join(dir, "home");
    try {
      put("home/secrets.json", 'import "planted-package";\n');
      fs.linkSync(path.join(dir, "home/secrets.json"), path.join(dir, "web/innocent.ts"));
      const { map, packages } = await read();
      assert.ok(!packages.includes("planted-package") && !map.files.some((file) => file.path === "web/innocent.ts"));
    } finally {
      if (home === undefined) delete process.env.INFAIX_HOME;
      else process.env.INFAIX_HOME = home;
      fs.rmSync(path.join(dir, "web/innocent.ts"), { force: true });
      fs.rmSync(path.join(dir, "home"), { recursive: true, force: true });
    }
  });

  it("stays quick on text made to be slow", async () => {
    put("slow.ts", `import ${"{ a, ".repeat(120_000)}`);
    put("slow.py", `from x import (${"a,".repeat(300_000)}`);
    put("dots.py", `from ${".".repeat(300_000)}`);
    put("odd/tsconfig.json", `{ x ${"/*".repeat(200_000)}`);
    put("odd/package.json", "[null]");
    put("slow.html", "<script ".repeat(60_000));
    const start = Date.now();
    await codeMap(dir);
    assert.ok(Date.now() - start < 8000, `${Date.now() - start} ms`);
  });
});
