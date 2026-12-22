// Copies the parts of ECC (https://github.com/affaan-m/ECC, MIT) that InfaixCode can use, as plain text.
// Usage: node scripts/vendor-ecc.mjs <unpacked ECC folder> <commit>
// Nothing is executed. Scripts and hooks are never copied; entries that only work with them are left out.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const [source, commit] = process.argv.slice(2);
if (!source || !/^[0-9a-f]{40}$/.test(commit ?? "")) throw new Error("usage: vendor-ecc.mjs <unpacked ECC folder> <40 character commit>");
const target = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "apps", "engine", "ecc");

/** Needs ECC's own scripts, or another product's plugin folder. */
const NEEDS_SCRIPTS = /CLAUDE_PLUGIN_ROOT|node -e|(^|[\s`"'(/])scripts\/[\w-]+\.(js|mjs|sh|py)/m;
/** About installing or auditing ECC itself, or about an agent paying by itself (against the spend rules). */
const NOT_FOR_US = /^(ecc-|configure-ecc|hookify|skill-host-compat|agent-payment-x402|roundhouse-x402|hermes-imports|instinct-|auto-update)/;
/** Invisible characters can hide instructions from the person reading. */
const HIDDEN = /[\u200b\u200e\u200f\u202a-\u202e\u2060-\u2064]|[\u{e0000}-\u{e007f}]/u;
/** Everything kept is MIT. Entries under another license would need their own notice. */
const OTHER_LICENSE = /^license:\s*["']?(?!MIT\b)\S/im;

const skipped = [];
function usable(name, text) {
  const why = NOT_FOR_US.test(name) ? "not for InfaixCode" : NEEDS_SCRIPTS.test(text) ? "needs scripts" : HIDDEN.test(text) ? "hidden characters" : OTHER_LICENSE.test(text.slice(0, 1500)) ? "other license" : "";
  if (why) skipped.push(`${name} (${why})`);
  return !why;
}
const read = (...parts) => fs.readFileSync(path.join(source, ...parts), "utf8").replace(/\r\n/g, "\n");
function write(text, ...parts) {
  const file = path.join(target, ...parts);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

for (const kind of ["skills", "agents", "commands"]) fs.rmSync(path.join(target, kind), { recursive: true, force: true });
const counts = { skills: 0, agents: 0, commands: 0, rules: 0 };

for (const name of fs.readdirSync(path.join(source, "skills")).sort()) {
  if (!fs.existsSync(path.join(source, "skills", name, "SKILL.md"))) continue;
  const text = read("skills", name, "SKILL.md");
  if (!usable(name, text)) continue;
  write(text, "skills", name, "SKILL.md");
  counts.skills++;
}
for (const kind of ["agents", "commands"]) {
  for (const file of fs.readdirSync(path.join(source, kind)).filter((f) => f.endsWith(".md")).sort()) {
    const text = read(kind, file);
    if (!usable(file.slice(0, -3), text)) continue;
    write(text, kind, file);
    counts[kind]++;
  }
}
// Rule sets become skills, one per language, so they are pinned like any other skill.
for (const lang of fs.readdirSync(path.join(source, "rules"), { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort()) {
  // hooks.md and agents.md describe another product's setup.
  const files = fs.readdirSync(path.join(source, "rules", lang)).filter((f) => f.endsWith(".md") && !["hooks.md", "agents.md"].includes(f)).sort();
  const bodies = files.map((f) => read("rules", lang, f).replace(/^---\n[\s\S]*?\n---\n/, "").trim());
  const text = `---\nname: rules-${lang}\ndescription: ECC coding rules for ${lang === "common" ? "every language" : lang}. Covers ${files.map((f) => f.slice(0, -3).replaceAll("-", " ")).join(", ")}.\n---\n\n${bodies.join("\n\n")}\n`;
  if (!usable(`rules-${lang}`, text)) continue;
  write(text, "skills", `rules-${lang}`, "SKILL.md");
  counts.rules++;
}
write(read("LICENSE"), "LICENSE");
write(`Vendored from https://github.com/affaan-m/ECC at commit ${commit} (MIT, see LICENSE) by scripts/vendor-ecc.mjs.

Included as text: ${counts.skills} skills, ${counts.agents} agents, ${counts.commands} commands, and ${counts.rules} rule sets (as skills named rules-*).
Left out: scripts, hooks and references, which InfaixCode never runs, plus these entries:

${skipped.map((line) => `- ${line}`).join("\n")}
`, "SOURCE.md");
console.log(counts, `${skipped.length} left out`);
