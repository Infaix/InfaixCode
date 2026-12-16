// Build index, run 15 queries, report recall@5; then delete the DB, rebuild from vault and compare (B-01 shape).
import { readFileSync, writeFileSync, rmSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { buildIndex, search } from './retrieval.mjs';

const Q = JSON.parse(readFileSync('queries.json', 'utf8'));
const mid = n => 'mem_01JF8Z' + '0'.repeat(16) + n.slice(1).padStart(4, '0');
const short = id => 'n' + id.slice(-2);

function evaluate(db) {
  return Q.map(c => {
    const top = search(db, c.text, { project: c.project, profile: c.profile, k: 5 });
    const rank = top.findIndex(r => c.expect.map(mid).includes(r.id)) + 1; // 0 = miss
    return { q: c.q, kind: c.kind, expect: c.expect, rank, top: top.map(r => `${short(r.id)}:${r.score}`), full: top };
  });
}

let db = buildIndex('vault', 'infaix.db');
const run1 = evaluate(db);
const hits = run1.filter(r => r.rank).length;
for (const r of run1) console.log(r.q, r.rank ? `HIT@${r.rank}` : 'MISS ', `[${r.kind}]`, 'expect', r.expect.join('|'), '->', r.top.join(' '));
console.log(`recall@5 = ${hits}/${Q.length} = ${(hits / Q.length).toFixed(3)}`);
console.log('MRR =', (run1.reduce((s, r) => s + (r.rank ? 1 / r.rank : 0), 0) / Q.length).toFixed(3));

// B-02 shape: Roblox note must not surface for a Godot-project query, and archived/proposed/flagged never surface.
const neg = search(db, 'start rojo serve before Studio playtest stale code', { project: 'shatter-wild', profile: 'coder' }).map(r => short(r.id));
console.log('B-02 cross-project leak (expect none of n01,n02,n12):', neg.filter(x => ['n01', 'n02', 'n12'].includes(x)).length === 0 ? 'OK' : 'LEAK', neg);
const inactive = search(db, 'wait task legacy drifts rewriting pushed history flagged redact tokens', { project: 'planet-0', profile: 'roblox-studio', k: 30 }).map(r => short(r.id));
console.log('inactive-status filter (expect none of n08,n32,n40):', ['n08', 'n32', 'n40'].some(x => inactive.includes(x)) ? 'LEAK' : 'OK');

// B-01: delete DB, rebuild from vault, results must be identical.
const h = x => createHash('sha256').update(JSON.stringify(x.map(r => r.full))).digest('hex');
const h1 = h(run1);
db.close(); rmSync('infaix.db');
db = buildIndex('vault', 'infaix.db');
const h2 = h(evaluate(db));
console.log('B-01 rebuild identical:', h1 === h2 ? 'PASS' : 'FAIL', h1.slice(0, 16), h2.slice(0, 16));
writeFileSync('results.json', JSON.stringify(run1.map(({ full, ...r }) => r), null, 1));
