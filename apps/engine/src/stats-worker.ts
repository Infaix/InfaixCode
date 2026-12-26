// Reads other tools' logs on its own thread: the first time that can be a gigabyte.
import { parentPort, workerData } from "node:worker_threads";
import { openStats, readSource } from "./stats-read.ts";

const { file, sources } = workerData as { file: string; sources: string[] };
const db = openStats(file);
for (const id of sources) {
  const failed = readSource(db, id, (done, total) => parentPort?.postMessage({ id, done, total }));
  parentPort?.postMessage({ id, finished: true, failed });
}
db.close();
