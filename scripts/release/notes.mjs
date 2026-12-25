// Prints what is new in this version, for the page of the release.
import fs from "node:fs";
import path from "node:path";
import { notes } from "./package.mjs";
import { ROOT, agreed } from "./version.mjs";

const version = agreed();
console.log(`${notes(fs.readFileSync(path.join(ROOT, "CHANGELOG.md"), "utf8"), version).map((line) => `- ${line}`).join("\n")}

**Install:** download \`InfaixCode-Setup-${version}.exe\` and open it. It needs 64-bit Windows 10 (version 1903) or newer, and no administrator rights. Your chats, settings and keys stay.

The other files are for the update button. \`SHA256SUMS.txt\` lets you check the download yourself.`);
