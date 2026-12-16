// Serialises notes-data.mjs into vault/ using the Doc 05 §2 layout and §3 front matter.
import { mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { NOTES } from './notes-data.mjs';
rmSync('vault', { recursive: true, force: true });
const dir = { fact: '01-Memory/Global', convention: '01-Memory/Global', decision: '01-Memory/Decisions', episode: '01-Memory/Episodes' };
const pad = n => 'mem_01JF8Z' + '0'.repeat(16) + String(n).padStart(4, '0');
const addDays = (d, n) => new Date(Date.parse(d) + n * 864e5).toISOString().slice(0, 10);
for (const [n, type, scope, project, profile, title, tags, status, ver, body] of NOTES) {
  let d = scope === 'project' ? `02-Projects/${project}/Lessons` : scope === 'profile' ? `03-Profiles/${profile}` : (dir[type] ?? '01-Memory/Global');
  if (status === 'archived') d = '07-Archive';
  if (status === 'proposed') d = '01-Memory/Inbox';
  mkdirSync(`vault/${d}`, { recursive: true });
  const fm = ['---', `id: ${pad(n)}`, `type: ${type}`, `scope: ${scope}`, project && `project: ${project}`, profile && `profile: ${profile}`,
    `title: ${title}`, `tags: [${tags.join(', ')}]`, `status: ${status}`, 'source: user', `verified_at: ${ver}`,
    `review_after: ${addDays(ver, type === 'convention' ? 180 : 90)}`, `confidence: ${n % 3 ? 'high' : 'medium'}`, '---', body, '']
    .filter(x => x).join('\n');
  writeFileSync(`vault/${d}/n${String(n).padStart(2, '0')}-${title.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 40)}.md`, fm);
}
console.log('wrote', NOTES.length);
