// Tool output too long for the conversation. The worker writes it here with keys taken out; the agent reads parts of it back.
import fs from "node:fs";
import path from "node:path";
import { dataPath } from "#platform";

const DAYS = 14;
const MAX_READ = 12_000;

/** Session ids come from the database, but this becomes a folder that is deleted, so it is checked here too. */
export function outputDir(sessionId: string): string {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(sessionId)) throw new Error("not a session id");
  return dataPath("outputs", sessionId);
}

export function readOutput(sessionId: string, args: Record<string, unknown>): { ok: boolean; output: string } {
  const id = String(args.id ?? "");
  if (!/^out_[a-z0-9]{1,40}$/.test(id)) return { ok: false, output: "give the id from the note under a shortened result, such as out_01abc" };
  let lines: string[];
  try {
    lines = fs.readFileSync(path.join(outputDir(sessionId), `${id}.txt`), "utf8").split("\n");
  } catch {
    return { ok: false, output: "that output is not kept any more. Run the command again." };
  }
  const search = typeof args.search === "string" ? args.search.toLowerCase() : "";
  let from = Math.min(Math.max(Math.floor(Number(args.from) || 1), 1), lines.length);
  const out: string[] = [];
  let size = 0;
  for (; from <= lines.length; from += 1) {
    const line = lines[from - 1];
    if (search && !line.toLowerCase().includes(search)) continue;
    const row = `${from}: ${line.slice(0, 2_000)}`;
    if (size + row.length > MAX_READ) break;
    size += row.length + 1;
    out.push(row);
  }
  const more = from <= lines.length ? `\n[there is more: go on with from ${from}]` : "";
  return { ok: true, output: `${id}, ${lines.length} lines${search ? `, those with "${search}"` : ""}\n${out.join("\n") || "(no such lines)"}${more}` };
}

export function forgetOutputs(sessionId: string): void {
  fs.rmSync(outputDir(sessionId), { recursive: true, force: true });
}

/** Old results are of no use to anyone. Called when the engine starts. */
export function sweepOutputs(now = Date.now()): void {
  let chats: fs.Dirent[];
  try {
    chats = fs.readdirSync(dataPath("outputs"), { withFileTypes: true });
  } catch {
    return;
  }
  for (const chat of chats) {
    const dir = path.join(dataPath("outputs"), chat.name);
    try {
      if (chat.isDirectory() && now - fs.statSync(dir).mtimeMs > DAYS * 24 * 3600_000) fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // in use, or gone already
    }
  }
}
