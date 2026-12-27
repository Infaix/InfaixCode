// Keeps the engine's own files from growing for ever. Chats stay; only what was kept to undo old changes, and the long
// output of old steps, goes. Runs at start and once a day, and only while no agent works.
import fs from "node:fs";
import type { Db } from "#store";
import { pruneCheckpoints } from "#store";
import { dataPath, tidyPictures } from "#platform";
import { checkpointBlobDir } from "./harness.ts";

/** Undo points older than this are removed. */
export const KEEP_UNDO_DAYS = 30;
/** After this many days a step keeps the beginning of what it printed. */
export const KEEP_OUTPUT_DAYS = 90;
const KEPT_CHARS = 400;

const before = (days: number, now: number) => new Date(now - days * 86_400_000).toISOString();

export function tidy(db: Db, now = Date.now()): { undo: number; files: number; outputs: number } {
  const gone = pruneCheckpoints(db, checkpointBlobDir(), { olderThanDays: KEEP_UNDO_DAYS });
  // JSON is changed in the database itself, so a year of steps never has to fit in memory. The mark keeps it from
  // being done again every day.
  const cut = db
    .prepare(
      `UPDATE events SET payload_json = json_set(payload_json, '$.output', substr(json_extract(payload_json, '$.output'), 1, ?) || char(10) || '[The rest was removed after ${KEEP_OUTPUT_DAYS} days.]', '$.trimmed', json('true'))
       WHERE type = 'tool.finished' AND ts < ? AND length(payload_json) > ? AND json_valid(payload_json)
         AND json_type(payload_json, '$.output') = 'text' AND json_extract(payload_json, '$.trimmed') IS NULL`,
    )
    .run(KEPT_CHARS, before(KEEP_OUTPUT_DAYS, now), KEPT_CHARS + 600);
  const outputs = Number(cut.changes);
  const kept = db.prepare("SELECT 1 FROM events WHERE type = 'message.user' AND instr(payload_json, ?) > 0 LIMIT 1");
  let waiting = "";
  try {
    waiting = fs.readFileSync(dataPath("waits.json"), "utf8");
  } catch {
    // nothing waits
  }
  tidyPictures((id) => waiting.includes(id) || kept.get(id) !== undefined);
  if (gone.checkpoints + outputs > 0) db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  db.exec("PRAGMA optimize");
  return { undo: gone.checkpoints, files: gone.blobs, outputs };
}

/** Tidies now, or as soon as nothing runs, and again every day. */
export function tidyDaily(db: Db, busy: () => boolean, log: (text: string) => void = console.log): () => void {
  let last = 0;
  const look = () => {
    if (busy() || Date.now() - last < 86_400_000) return;
    last = Date.now();
    try {
      const { undo, files, outputs } = tidy(db);
      if (undo + files + outputs) log(`[engine] tidied: ${undo} undo points, ${files} saved files, ${outputs} long outputs`);
    } catch (err) {
      // Tidying is never worth a broken engine. It tries again tomorrow.
      log(`[engine] tidying failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  };
  const first = setTimeout(look, 60_000);
  const timer = setInterval(look, 10 * 60_000);
  first.unref();
  timer.unref();
  return () => (clearTimeout(first), clearInterval(timer));
}
