// Reads the files of a code map on its own thread: a big project on a slow disk must not hold up the engine.
import fs from "node:fs";
import path from "node:path";
import { parentPort, workerData } from "node:worker_threads";
import type { FileRefs, MapJob } from "./codemap.ts";
import { linker, refsOf } from "./coderefs.ts";
import { assertNotKeysFolder } from "./files.ts";
import { projectFiles } from "./search.ts";

/** Files the map can show. More than this is unreadable on a screen anyway. */
const MAX_NODES = 6000;
const KNOWN = /\.(?:[cm]?[jt]sx?|vue|svelte|rs|py|go|java|kts?|cs|c|cc|cpp|cxx|h|hh|hpp|css|s[ac]ss|less|html?|php|rb|md|mdx)$/i;
const { root, known } = workerData as MapJob;

const open = new Map<string, boolean>();
function mayRead(dir: string): boolean {
  let may = open.get(dir);
  if (may === undefined) {
    try {
      assertNotKeysFolder(path.join(root, dir));
      may = true;
    } catch {
      may = false;
    }
    open.set(dir, may);
  }
  return may;
}

// Every project file, so a reference to one that is not on the map is not taken for a package.
const all = projectFiles(root).filter((file) => mayRead(path.posix.dirname(file)));
const code = all.filter((file) => KNOWN.test(file));
// Code before documents, so a folder full of texts does not push the code out.
const files = [...code.filter((file) => !/\.mdx?$/i.test(file)), ...code.filter((file) => /\.mdx?$/i.test(file))].slice(0, MAX_NODES);
const MAX_FILE = 1_000_000;
const now: Record<string, FileRefs> = {};
let fresh: Record<string, FileRefs> = {};

for (const file of files) {
  try {
    const full = path.join(root, file);
    const stat = fs.lstatSync(full);
    const stamp = `${stat.mtimeMs} ${stat.size}`;
    if (known[file]?.stamp === stamp) {
      now[file] = known[file];
      continue;
    }
    if (!stat.isFile()) continue;
    if (stat.nlink > 1) assertNotKeysFolder(full);
    const text = stat.size > MAX_FILE ? "" : fs.readFileSync(full, "utf8");
    now[file] = { stamp, lines: text ? text.split("\n").length : 0, refs: refsOf(file, text) };
    fresh[file] = now[file];
    if (Object.keys(fresh).length >= 200) {
      parentPort!.postMessage({ known: fresh });
      fresh = {};
    }
  } catch {
    // Gone or locked: it is left out.
  }
}

const read = (file: string) => {
  try {
    const stat = fs.lstatSync(path.join(root, file));
    if (stat.nlink > 1) assertNotKeysFolder(path.join(root, file));
    return stat.isFile() && stat.size <= MAX_FILE ? fs.readFileSync(path.join(root, file), "utf8") : "";
  } catch {
    return "";
  }
};
const shown = Object.keys(now);
const place = new Map(shown.map((file, at) => [file, at]));
const link = linker(all, read);
const links: Array<[number, number]> = [];
const packages = new Map<string, number[]>();
shown.forEach((file, from) => {
  const to = new Set<number>();
  const outside = new Set<string>();
  for (const ref of now[file].refs) {
    const found = link(file, ref);
    for (const target of found.files) {
      const at = place.get(target);
      if (at !== undefined && at !== from) to.add(at);
    }
    if (found.outside) outside.add(found.outside);
  }
  for (const at of to) links.push([from, at]);
  for (const name of outside) packages.set(name, [...(packages.get(name) ?? []), from]);
});
parentPort!.postMessage({
  answer: {
    known: now,
    map: {
      total: code.length,
      ...(code.length > files.length ? { note: `This folder has ${code.length} files. The map shows the first ${files.length}.` } : {}),
      files: shown.map((file) => ({ path: file, lines: now[file].lines })), links,
      packages: [...packages].map(([name, users]) => ({ name, users })),
    },
  },
});
