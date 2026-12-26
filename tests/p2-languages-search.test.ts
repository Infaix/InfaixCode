// Searching GitHub, running one file in many languages, and folders that cannot be read.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "ix-lang-"));
process.env.INFAIX_HOME = path.join(home, "home");
const { fileTasks, languageTools } = await import("../apps/engine/src/build.ts");
const { searchPacks, searchWords, tidyReadme, lookAtPack } = await import("../apps/engine/src/packs.ts");
const real = globalThis.fetch;
after(() => {
  globalThis.fetch = real;
  fs.rmSync(home, { recursive: true, force: true });
});

describe("searching GitHub", () => {
  const search = { q: "", kind: "skills", language: "", fresh: false, licensed: false };
  const now = new Date("2026-12-26T00:00:00Z");

  it("turns filters into GitHub's words, and typed words stay words", () => {
    assert.equal(searchWords({ ...search, q: "code review" }, now), "code review topic:agent-skills archived:false");
    assert.equal(searchWords({ ...search, kind: "all", language: "C++", fresh: true, q: "x" }, now), 'x language:"C++" pushed:>=2025-12-26 archived:false');
    assert.equal(searchWords({ ...search, kind: "all" }, now), "archived:false stars:>5000");
    assert.ok(!/user:|"|\(/.test(searchWords({ ...search, q: 'user:evil "a" (b)' }, now)));
    assert.ok(!searchWords({ ...search, language: 'x" user:evil' }, now).includes("evil"));
    assert.equal(searchWords({ ...search, kind: "toString", q: "x" }, now).includes("native code"), false);
  });

  it("returns the facts about each repository, page by page", async () => {
    const asked: string[] = [];
    const row = (name: string, spdx: string | null) => ({ full_name: `o/${name}`, description: "d", stargazers_count: 5, language: "Go", topics: ["a", 3], open_issues_count: 2, license: spdx && { spdx_id: spdx }, pushed_at: "2026-12-01T00:00:00Z" });
    globalThis.fetch = (async (url: string | URL) => {
      asked.push(String(url));
      return new Response(JSON.stringify({ total_count: 61, items: [row("a", "MIT"), row("b", null), row("c", "NOASSERTION")] }));
    }) as typeof fetch;
    const found = await searchPacks({ ...search, q: "x", sort: "updated", page: 2, licensed: true });
    assert.match(asked[0], /sort=updated&per_page=30&page=2$/);
    assert.deepEqual([found.total, found.more, found.packs.map((pack) => pack.id)], [61, true, ["o/a"]]);
    assert.deepEqual(found.packs[0], { id: "o/a", about: "d", stars: 5, language: "Go", topics: ["a"], issues: 2, license: "MIT", updated: "2026-12-01", installed: false });
  });

  it("shows a repository that cannot be installed, and says when GitHub has none", async () => {
    globalThis.fetch = (async (url: string | URL) => {
      const at = String(url);
      if (at.endsWith("/repos/o/big")) return new Response(JSON.stringify({ full_name: "o/big", description: "d", stargazers_count: 1, language: "C", default_branch: "main", archived: true }));
      if (at.endsWith("/readme")) return new Response(JSON.stringify({ content: Buffer.from("# Big\n<img src=x>\nText").toString("base64") }));
      if (at.includes("/repos/o/none")) return new Response("{}", { status: 404 });
      return new Response("no", { status: 500 });
    }) as typeof fetch;
    const info = await lookAtPack("o/big");
    assert.deepEqual([info.works, info.archived, info.language, info.permissions.length], [false, true, "C", 0]);
    assert.ok(info.readme.startsWith("# Big") && !info.readme.includes("<img"));
    await assert.rejects(lookAtPack("o/none"), /no public repository/);
  });

  it("keeps a README short and plain", () => {
    assert.equal(tidyReadme("# A\n\n\n\n[![b](x)](y)\n![p](q)\n<div align=center>hi</div>\n<!-- secret -->"), "# A\n\nhi");
    assert.ok(tidyReadme("x".repeat(9000)).length <= 5000);
    const from = Date.now();
    for (const bad of ["<a", "[![", "<!--", "!["]) tidyReadme(bad.repeat(150_000));
    assert.ok(Date.now() - from < 5_000, "a README made for it stops the engine");
  });
});

describe("running one file", () => {
  it("knows many languages and says what is missing", () => {
    const tools = languageTools();
    assert.ok(tools.length > 35 && tools.every((tool) => tool.needs && (tool.installed || tool.get)), JSON.stringify(tools.filter((tool) => !tool.needs || !(tool.installed || tool.get))));
    assert.equal(fileTasks("/p", "a.lua")[0].needs, "lua");
    assert.match(fileTasks("/p", "a.kt")[0].command, /kotlinc .* && java -jar/);
    for (const name of ['a";x.lua', "a$(x).rb", "a`x.php", "-e.pl", "%X%.bat", "a\u201d -C linker=x \u201c.rs", "a\u201e.bat"]) assert.deepEqual(fileTasks("/p", name), [], name);
  });
});
