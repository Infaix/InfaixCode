// Searches files on its own thread, so a slow pattern can be stopped without holding up the engine.
import fs from "node:fs";
import path from "node:path";
import { parentPort, workerData } from "node:worker_threads";
import type { SearchHit, SearchJob } from "./search.ts";

const { root, files, pattern, flags, limit } = workerData as SearchJob;
const MAX_FILE = 1_500_000;
const wanted = new RegExp(pattern, flags);
const hits: SearchHit[] = [];
let count = 0;

for (const file of files) {
  if (count >= limit) break;
  let data: Buffer;
  try {
    const full = path.join(root, file);
    const stat = fs.lstatSync(full);
    if (!stat.isFile() || stat.size > MAX_FILE) continue;
    data = fs.readFileSync(full);
  } catch {
    continue;
  }
  if (data.subarray(0, 8000).includes(0)) continue;
  const lines: SearchHit["lines"] = [];
  const text = data.toString("utf8").split("\n");
  for (let at = 0; at < text.length && count < limit; at++) {
    const line = text[at].replace(/\r$/, "");
    if (line.length > 5000) continue;
    wanted.lastIndex = 0;
    const found: Array<[number, number]> = [];
    for (let match = wanted.exec(line); match && found.length < 50; match = wanted.exec(line)) {
      if (match[0] === "") {
        wanted.lastIndex++;
        continue;
      }
      found.push([match.index, match.index + match[0].length]);
    }
    if (!found.length) continue;
    count += found.length;
    // Long lines are shown from a little before the first match.
    const from = Math.max(0, found[0][0] - 60);
    lines.push({ line: at + 1, text: line.slice(from, from + 300), marks: found.filter(([, end]) => end <= from + 300).map(([a, b]) => [a - from, b - from]) });
  }
  if (lines.length) {
    hits.push({ path: file, lines });
    parentPort!.postMessage({ hit: hits[hits.length - 1] });
  }
}
parentPort!.postMessage({ done: true, count, cut: count >= limit });
