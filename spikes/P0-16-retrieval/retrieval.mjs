// P0-16: vault -> FTS5 (node:sqlite) -> Doc 05 §4.4 re-rank. No deps, no embeddings.
import { DatabaseSync } from 'node:sqlite';
import { readdirSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const NOW = Date.parse('2026-12-16'); // pinned so results are reproducible (B-01)
const SCOPE_W = { project: 1.3, profile: 1.15, global: 1.0 };           // project > profile > global
const TYPE_W = { convention: 1.25, decision: 1.25, lesson: 1.1, bug: 1.1, preference: 1.1, fact: 1.0, research: 0.9, episode: 0.8 };
const HALF = 180;                                                        // recency decay time constant, days
const STOP = new Set('a an and are as at be but by can do does for from how i if in into is it its me my of on or so that the then there this to we what when where which who why with without you your'.split(' '));

function walk(d) {
  return readdirSync(d, { withFileTypes: true }).flatMap(e => e.isDirectory() ? walk(join(d, e.name)) : e.name.endsWith('.md') ? [join(d, e.name)] : []);
}

export function parseNote(text) {
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/);
  if (!m) throw new Error('no front matter');
  const fm = {};
  for (const line of m[1].split(/\r?\n/)) {
    const k = line.match(/^([a-z_]+):\s*(.*)$/);   // refs: block lines are indented, skipped
    if (!k) continue;
    let v = k[2].replace(/\s+#.*$/, '').trim();
    fm[k[1]] = v.startsWith('[') ? v.slice(1, -1).split(',').map(s => s.trim()).filter(Boolean) : v;
  }
  return { ...fm, body: m[2].trim() };
}

export function buildIndex(vaultDir, dbPath) {
  if (existsSync(dbPath)) rmSync(dbPath);
  const db = new DatabaseSync(dbPath);
  db.exec(`CREATE TABLE notes(id TEXT PRIMARY KEY, type TEXT, scope TEXT, project TEXT, profile TEXT, status TEXT, verified_at TEXT, useful_count INTEGER DEFAULT 0);
    CREATE VIRTUAL TABLE memory_fts USING fts5(note_id UNINDEXED, title, body, tags, tokenize='porter unicode61');`);
  const insN = db.prepare('INSERT INTO notes(id,type,scope,project,profile,status,verified_at) VALUES(?,?,?,?,?,?,?)');
  const insF = db.prepare('INSERT INTO memory_fts(note_id,title,body,tags) VALUES(?,?,?,?)');
  const files = walk(vaultDir).sort();   // sorted: rowid order must not depend on directory enumeration
  db.exec('BEGIN');
  for (const f of files) {
    const n = parseNote(readFileSync(f, 'utf8'));
    insN.run(n.id, n.type, n.scope, n.project ?? null, n.profile ?? null, n.status, n.verified_at);
    insF.run(n.id, n.title, n.body, n.tags.join(' '));
  }
  db.exec('COMMIT');
  return db;
}

export function ftsQuery(text) {
  const terms = [...new Set(text.toLowerCase().split(/[^a-z0-9]+/).filter(t => t.length > 1 && !STOP.has(t)))];
  return terms.map(t => `"${t}"`).join(' OR ');
}

export function search(db, text, { project = null, profile = null, k = 5 } = {}) {
  const q = ftsQuery(text);
  if (!q) return [];
  const rows = db.prepare(`SELECT n.id, n.type, n.scope, n.verified_at, n.useful_count, bm25(memory_fts, 0, 3, 1, 2) AS b
    FROM memory_fts JOIN notes n ON n.id = memory_fts.note_id
    WHERE memory_fts MATCH ? AND n.status = 'active'
      AND (n.scope = 'global' OR (n.scope = 'project' AND n.project = ?) OR (n.scope = 'profile' AND n.profile = ?))
    ORDER BY b LIMIT 30`).all(q, project, profile);
  return rows.map(r => {
    const age = Math.max(0, (NOW - Date.parse(r.verified_at)) / 864e5);
    const score = -r.b * SCOPE_W[r.scope] * Math.exp(-age / HALF) * (TYPE_W[r.type] ?? 1) * (1 + Math.log(1 + r.useful_count));
    return { id: r.id, score: Number(score.toFixed(6)) };
  }).sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : 1)).slice(0, k);
}
