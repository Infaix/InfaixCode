import { DatabaseSync } from 'node:sqlite';
const [,, path, id, n] = process.argv;
const db = new DatabaseSync(path);
db.exec('PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;');
const ins = db.prepare('INSERT INTO notes(writer,body) VALUES (?,?)');
let busy = 0, other = 0, ok = 0, maxMs = 0;
for (let i = 0; i < +n; i++) {
  const t = performance.now();
  try {
    db.exec('BEGIN IMMEDIATE');
    for (let k = 0; k < 5; k++) ins.run(id, `writer ${id} row ${i}.${k} lorem ipsum sqlite fts5 wal`);
    db.exec('COMMIT'); ok++;
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch {}
    if (/locked|busy/i.test(e.message)) busy++; else { other++; console.error(e.message); }
  }
  maxMs = Math.max(maxMs, performance.now() - t);
}
console.log(JSON.stringify({ id, ok, busy, other, maxMs: +maxMs.toFixed(1) }));
