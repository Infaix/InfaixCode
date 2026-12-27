// Brings the built-in skills up to date with a clone of https://github.com/Infaix/Skills.
//   git clone --depth 1 https://github.com/Infaix/Skills <folder>
//   node scripts/import-skills.mjs <folder>
// Takes only text: SKILL.md, the guides it points to (.md), LICENSE and NOTICE. No scripts, and nothing from quarantine.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { hidesText } from "../apps/engine/src/skill-sync.ts";

const from = path.resolve(process.argv[2] ?? "");
const to = fileURLToPath(new URL("../apps/engine/skills", import.meta.url));
if (!process.argv[2] || !fs.existsSync(path.join(from, "registry/index.json"))) throw new Error("give the folder of a clone of Infaix/Skills");
const git = (...args) => execFileSync("git", ["-c", "safe.directory=*", ...args], { cwd: from, encoding: "utf8", maxBuffer: 64_000_000 });

const files = git("ls-files", "-s", "-z", "skills/official", "skills/third-party").split("\0").filter(Boolean)
  .map((line) => ({ mode: line.slice(0, 6), name: line.slice(line.indexOf("\t") + 1) }))
  // A link could lead anywhere.
  .filter(({ mode, name }) => mode !== "120000" && !name.includes("/scripts/") && /(\.md|\/(LICENSE|NOTICE)[^/]*)$/.test(name) && name.split("/").length > 3);
// Before anything is changed here: what you read must be what the model reads.
const hidden = files.filter(({ name }) => hidesText(fs.readFileSync(path.join(from, name), "utf8"))).map(({ name }) => name);
if (hidden.length) throw new Error(`hidden characters in ${hidden.join(", ")}`);
const ids = new Set(files.map(({ name }) => name.split("/").slice(1, 3).join("/")));
for (const id of ids) fs.rmSync(path.join(to, id), { recursive: true, force: true });
for (const { name } of files) {
  const text = fs.readFileSync(path.join(from, name), "utf8").replace(/\r\n/g, "\n");
  const file = path.join(to, name.slice("skills/".length));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

// What else people call the work a skill is for: find_skills looks in these as well.
const { skills } = JSON.parse(fs.readFileSync(path.join(from, "registry/index.json"), "utf8"));
const synonyms = JSON.parse(fs.readFileSync(path.join(from, "registry/synonyms.json"), "utf8"));
const words = {};
for (const { id, tags = [], aliases = [], capabilities = [] } of skills) {
  const own = [...tags, ...aliases, ...capabilities].map((word) => String(word).toLowerCase());
  const all = new Set(own.flatMap((word) => [word, ...(synonyms[word] ?? [])]));
  words[id] = [...all].filter((word) => word !== id).sort();
}
fs.writeFileSync(path.join(to, "words.json"), `${JSON.stringify(words, null, 1)}\n`);

const about = path.join(to, "SOURCE.md");
fs.writeFileSync(about, fs.readFileSync(about, "utf8").replace(/at commit [0-9a-f]{40}/, `at commit ${git("rev-parse", "HEAD").trim()}`));
console.log(`${ids.size} skills, ${files.length} files`);
