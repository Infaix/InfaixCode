import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { engineDbPath, ensureDir } from "#platform";
import { migrate } from "./migrate.ts";

export type Db = DatabaseSync;

export function openDb(file: string = engineDbPath()): Db {
  if (file !== ":memory:") ensureDir(path.dirname(file));
  const db = new DatabaseSync(file);
  try {
    // First, so that the others wait too when something else has the file.
    db.exec("PRAGMA busy_timeout=5000");
    db.exec("PRAGMA journal_mode=WAL");
    db.exec("PRAGMA foreign_keys=ON");
    migrate(db);
  } catch (err) {
    db.close(); // an open file could not be replaced or backed up
    throw err;
  }
  return db;
}
