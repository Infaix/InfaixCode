// P0-14 spike: worktrees + sequential integrator + locks + dep-folder strategy. Throwaway. No deps.
import { execFileSync, spawnSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const ROOT = process.env.P14_ROOT || 'C:\\ix\\p14';
const FILES = Number(process.env.P14_FILES || 4000), FSIZE = 8192;
const R = {}; // results
const t = () => Number(process.hrtime.bigint() / 1000n) / 1000; // ms
const time = (f) => { const s = t(); const v = f(); return [Math.round((t() - s) * 10) / 10, v]; };
const ID = ['-c', 'user.name=spike', '-c', 'user.email=spike@example.invalid', '-c', 'core.autocrlf=false'];
const gitArgs = (lp, a) => ['-c', `core.longpaths=${lp}`, ...ID, ...a];
const git = (cwd, ...a) => execFileSync('git', gitArgs('true', a), { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const gitTry = (cwd, ...a) => { try { return { ok: true, out: git(cwd, ...a) }; } catch (e) { return { ok: false, out: String(e.stderr || e.message).trim() }; } };
const du = (d) => { let n = 0, b = 0; const w = (p) => { for (const e of fs.readdirSync(p, { withFileTypes: true })) { const f = path.join(p, e.name); if (e.isSymbolicLink()) continue; if (e.isDirectory()) w(f); else { n++; b += fs.statSync(f).size; } } }; w(d); return { files: n, MB: +(b / 1048576).toFixed(1) }; };

if (process.argv[2] === 'lockchild') { // contender process
  const db = new DatabaseSync(process.argv[3]); db.exec('PRAGMA busy_timeout=5000');
  try { db.prepare('INSERT INTO locks(resource,owner,expires) VALUES(?,?,?)').run('roblox-studio', process.argv[4], Date.now() + 60000); console.log('WON'); } catch { console.log('LOST'); }
  process.exit(0);
}

fs.rmSync(ROOT, { recursive: true, force: true }); fs.mkdirSync(ROOT, { recursive: true });
const repo = path.join(ROOT, 'repo'), wt = path.join(ROOT, 'wt');
fs.mkdirSync(repo); fs.mkdirSync(wt);
git(repo, 'init', '-b', 'main');
// big ignored node_modules-like folder
const nm = path.join(repo, 'node_modules');
const [tGen] = time(() => { for (let i = 0; i < FILES; i++) { const d = path.join(nm, 'pkg' + (i % 200), 'lib'); fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, `f${i}.js`), 'x'.repeat(FSIZE)); } });
R.nodeModules = { ...du(nm), genMs: tGen };
fs.writeFileSync(path.join(repo, '.gitignore'), 'node_modules\n');
fs.writeFileSync(path.join(repo, 'a.txt'), 'line1\nline2\nline3\n');
fs.writeFileSync(path.join(repo, 'b.txt'), 'b1\nb2\n');
fs.writeFileSync(path.join(repo, 'c.txt'), 'c1\nc2\n');
// validation command: no file may contain "BROKEN"; nonzero exit on failure
fs.writeFileSync(path.join(repo, 'validate.mjs'), "import fs from 'node:fs';const bad=['a.txt','b.txt','c.txt'].some(f=>fs.readFileSync(f,'utf8').includes('BROKEN'));process.exit(bad?1:0)\n");
git(repo, 'add', '-A'); git(repo, 'commit', '-m', 'base');
R.tracked = git(repo, 'ls-files').split('\n').length;

// worktrees: git worktree add <root>/<task> -b ix/<session>/<task> <base>
const base = 'main';
const mk = (k) => time(() => git(repo, 'worktree', 'add', path.join(wt, k), '-b', `ix/s1/${k}`, base))[0];
R.worktreeAddMs = { t1: mk('t1'), t2: mk('t2'), t3: mk('t3'), t4: mk('t4') };
const ed = (k, f, s) => fs.appendFileSync(path.join(wt, k, f), s);
ed('t2', 'b.txt', 'T2 edit\n');
fs.writeFileSync(path.join(wt, 't1', 'a.txt'), 'line1-T1\nline2\nline3\n'); // t1 and t3 conflict on line1
fs.writeFileSync(path.join(wt, 't3', 'a.txt'), 'line1-T3\nline2\nline3\n');
ed('t4', 'c.txt', 'BROKEN\n'); // non-conflicting but fails validation
for (const k of ['t1', 't2', 't3', 't4']) { git(path.join(wt, k), 'add', '-A'); git(path.join(wt, k), 'commit', '-m', k); }
R.isolation = {
  t2_sees_t1_edit: fs.readFileSync(path.join(wt, 't2', 'a.txt'), 'utf8').includes('T1'),
  mainCheckout_a_unchanged: fs.readFileSync(path.join(repo, 'a.txt'), 'utf8') === 'line1\nline2\nline3\n',
  statusMainClean: git(repo, 'status', '--porcelain') === '',
};

// integrator: sequential queue in a dedicated integration worktree. merge --no-commit, validate, commit.
// conflict => report + abort, never resolve.
git(repo, 'worktree', 'add', path.join(wt, 'integ'), '-b', 'ix/integration', base);
const integ = path.join(wt, 'integ');
const queue = ['t1', 't2', 't3', 't4']; // order from scheduler; t3 conflicts, t4 fails validation
R.queue = [];
for (const k of queue) {
  const br = `ix/s1/${k}`; const head = git(integ, 'rev-parse', 'HEAD');
  const m = gitTry(integ, 'merge', '--no-ff', '--no-commit', br);
  if (!m.ok) {
    const conflicts = git(integ, 'diff', '--name-only', '--diff-filter=U').split('\n').filter(Boolean);
    const marker = fs.readFileSync(path.join(integ, conflicts[0]), 'utf8').includes('<<<<<<<');
    git(integ, 'merge', '--abort');
    R.queue.push({ k, result: 'CONFLICT', conflicts, markersBeforeAbort: marker, headUnchanged: git(integ, 'rev-parse', 'HEAD') === head, treeClean: git(integ, 'status', '--porcelain') === '' });
    continue;
  }
  const v = spawnSync('node', ['validate.mjs'], { cwd: integ });
  if (v.status !== 0) { git(integ, 'merge', '--abort'); R.queue.push({ k, result: 'VALIDATION_FAILED', exit: v.status, headUnchanged: git(integ, 'rev-parse', 'HEAD') === head }); continue; }
  git(integ, 'commit', '-m', `merge ${k}`); R.queue.push({ k, result: 'MERGED' });
}
R.integrationLog = git(integ, 'log', '--oneline', '--graph').split('\n');
R.integrationFinal = { a: fs.readFileSync(path.join(integ, 'a.txt'), 'utf8'), b: fs.readFileSync(path.join(integ, 'b.txt'), 'utf8') };
R.ffMain = gitTry(repo, 'merge', '--ff-only', 'ix/integration').ok;

// long paths
{
  const seg = 'd'.repeat(50); const deep = Array(7).fill(seg).join('/');
  const rel = deep + '/file.txt';
  const w = path.join(wt, 't2'); const full = path.join(w, rel);
  R.longPath = { relLen: rel.length, fullLen: full.length };
  try { fs.mkdirSync(path.dirname(full), { recursive: true }); fs.writeFileSync(full, 'deep'); R.longPath.nodeFsWrite = 'ok'; } catch (e) { R.longPath.nodeFsWrite = e.code; }
  const run = (lp) => { const out = {}; for (const [n, args] of [['add', ['add', '-A']], ['commit', ['commit', '-m', 'deep']]]) { try { execFileSync('git', gitArgs(lp, args), { cwd: w, stdio: 'pipe' }); out[n] = 'ok'; } catch (e) { out[n] = 'FAIL: ' + String(e.stderr).split('\n')[0]; break; } } return out; };
  R.longPath.longpathsFalse = run('false');
  R.longPath.longpathsTrue = run('true');
  git(repo, 'branch', 'deepcheck', 'ix/s1/t2');
  for (const lp of ['false', 'true']) {
    const d = path.join(wt, 'deep_' + lp);
    try { execFileSync('git', gitArgs(lp, ['worktree', 'add', d, 'deepcheck', '--detach']), { cwd: repo, stdio: 'pipe' }); R.longPath['worktreeAdd_' + lp] = fs.existsSync(path.join(d, rel)) ? 'ok, file present' : 'ok but file MISSING'; }
    catch (e) { R.longPath['worktreeAdd_' + lp] = 'FAIL: ' + String(e.stderr).split('\n')[0]; }
  }
}

// lock contention via node:sqlite, 4 concurrent processes
{
  const dbp = path.join(ROOT, 'locks.db'); const db = new DatabaseSync(dbp);
  db.exec('PRAGMA journal_mode=WAL; CREATE TABLE locks(resource TEXT PRIMARY KEY, owner TEXT NOT NULL, expires INTEGER NOT NULL)'); db.close();
  const self = fileURLToPath(import.meta.url);
  const outs = await Promise.all([1, 2, 3, 4].map((i) => new Promise((res) => { let o = ''; const p = spawn('node', [self, 'lockchild', dbp, 'w' + i]); p.stdout.on('data', (d) => (o += d)); p.on('close', () => res(o.trim())); })));
  const d2 = new DatabaseSync(dbp);
  const row = d2.prepare('SELECT owner FROM locks').get();
  const winners = outs.filter((x) => x === 'WON').length;
  d2.prepare('DELETE FROM locks WHERE resource=? AND owner=?').run('roblox-studio', row.owner);
  d2.prepare('INSERT INTO locks VALUES(?,?,?)').run('roblox-studio', 'late', Date.now() - 1);
  const up = 'INSERT INTO locks VALUES(?,?,?) ON CONFLICT(resource) DO UPDATE SET owner=excluded.owner, expires=excluded.expires WHERE locks.expires < ?';
  const take = d2.prepare(up).run('roblox-studio', 'taker', Date.now() + 60000, Date.now());
  const steal = d2.prepare(up).run('roblox-studio', 'intruder', Date.now() + 60000, Date.now());
  R.lock = { outcomes: outs, winners, expiredTakeoverChanges: Number(take.changes), liveLockStealChanges: Number(steal.changes), finalOwner: d2.prepare('SELECT owner FROM locks').get().owner };
  d2.close();
}

// dependency-folder strategies, each on a fresh worktree
{
  const dep = {}; let n = 0;
  const fresh = () => { const d = path.join(wt, 'dep' + ++n); git(repo, 'worktree', 'add', '--detach', d, 'main'); return d; };
  const clean = (d) => git(d, 'status', '--porcelain') === '';
  let d = fresh(), ms;
  [ms] = time(() => fs.symlinkSync(nm, path.join(d, 'node_modules'), 'junction'));
  dep.junction = { ms, extraDiskMB: 0, gitStatusClean: clean(d), readThrough: fs.existsSync(path.join(d, 'node_modules', 'pkg0', 'lib', 'f0.js')) };
  const jd = d;
  d = fresh();
  try { [ms] = time(() => fs.symlinkSync(nm, path.join(d, 'node_modules'), 'dir')); dep.symlinkDir = { ms, gitStatusClean: clean(d) }; } catch (e) { dep.symlinkDir = { error: e.code }; }
  d = fresh();
  [ms] = time(() => fs.cpSync(nm, path.join(d, 'node_modules'), { recursive: true }));
  dep.copy = { ms, extraDisk: du(path.join(d, 'node_modules')), gitStatusClean: clean(d) };
  d = fresh();
  [ms] = time(() => { const walk = (s, t2) => { fs.mkdirSync(t2, { recursive: true }); for (const e of fs.readdirSync(s, { withFileTypes: true })) e.isDirectory() ? walk(path.join(s, e.name), path.join(t2, e.name)) : fs.linkSync(path.join(s, e.name), path.join(t2, e.name)); }; walk(nm, path.join(d, 'node_modules')); });
  dep.hardlinkTree = { ms, gitStatusClean: clean(d) };
  // safety: does removing a worktree holding a junction delete the shared target?
  const before = du(nm).files;
  const rm = gitTry(repo, 'worktree', 'remove', '--force', jd);
  dep.removeWorktreeWithJunction = { ok: rm.ok, err: rm.ok ? undefined : rm.out.split('\n')[0], targetFilesBefore: before, targetFilesAfter: du(nm).files, worktreeDirExists: fs.existsSync(jd) };
  d = fresh(); fs.symlinkSync(nm, path.join(d, 'node_modules'), 'junction');
  const cl = gitTry(d, 'clean', '-fdx');
  dep.cleanFdxWithJunction = { ok: cl.ok, out: cl.out.slice(0, 200), targetFilesAfter: du(nm).files, linkStillExists: fs.existsSync(path.join(d, 'node_modules')) };
  const d3 = fresh(); fs.symlinkSync(nm, path.join(d3, 'node_modules'), 'junction');
  const b3 = du(nm).files; try { fs.rmSync(d3, { recursive: true, force: true }); } catch (e) { dep.rmSyncErr = e.code; }
  dep.rmSyncRecursiveWithJunction = { targetFilesBefore: b3, targetFilesAfter: du(nm).files };
  dep.reinstall = 'not run (pnpm not installed; network installs out of scope)';
  R.depStrategy = dep;
}

// worktree cleanup + prune
{
  const [ms] = time(() => { for (const k of fs.readdirSync(wt)) gitTry(repo, 'worktree', 'remove', '--force', path.join(wt, k)); git(repo, 'worktree', 'prune'); });
  R.cleanup = { removeAllMs: ms, worktreeListLines: git(repo, 'worktree', 'list').split('\n').length, nodeModulesFiles: du(nm).files, leftoverDirs: fs.readdirSync(wt) };
}
R.env = { node: process.version, git: execFileSync('git', ['--version'], { encoding: 'utf8' }).trim(), root: ROOT, os: process.platform + ' ' + os.release() };
console.log(JSON.stringify(R, null, 1));
fs.writeFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'results.json'), JSON.stringify(R, null, 1));
if (!process.env.P14_KEEP) fs.rmSync(ROOT, { recursive: true, force: true });
