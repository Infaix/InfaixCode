// Shared: fake 50 ev/s source, counting sink (optionally feeding xterm-headless), result reporting.
import { createRequire } from 'node:module';
export const EV_PER_S = 50;
export const COLS = 80, ROWS = 24;
const WORDS = ['stream', 'token', 'agent', 'diff', 'tool_call', '日本語テキスト', '你好世界', '👩‍💻', '🚀', 'ok', 'läuft', 'パッチ', 'plan', '한국어'];
// event i -> text chunk; every 25th event starts a new assistant message
export function makeEvent(i) {
  return { i, newMsg: i % 25 === 0, text: WORDS[(i * 5) % WORDS.length] + ' ' };
}
export function startSource(onEvent) {
  let i = 0; const t0 = Date.now();
  // fixed-rate scheduler: catch up so the achieved rate stays 50/s even if timers drift
  const id = setInterval(() => { const due = Math.floor(((Date.now() - t0) / 1000) * EV_PER_S); while (i < due) onEvent(makeEvent(i++)); }, 10);
  return { stop: () => clearInterval(id), count: () => i };
}
export function makeSink(verify) {
  const s = { writes: 0, bytes: 0, term: null, clears: 0, eraseDisplay: 0 };
  if (verify) { const { Terminal } = createRequire(import.meta.url)('@xterm/headless'); s.term = new Terminal({ cols: COLS, rows: ROWS, allowProposedApi: true, convertEol: true, scrollback: 5000 }); }
  s.write = (d) => {
    const str = typeof d === 'string' ? d : String(d);
    s.writes++; s.bytes += Buffer.byteLength(str);
    s.eraseDisplay += (str.match(/\x1b\[2J|\x1b\[3J|\x1bc/g) || []).length;
    s.sync = (s.sync || 0) + (str.match(/\x1b\[\?2026h/g) || []).length; s.clears += (str.match(/\x1b\[2K/g) || []).length; // erase-line count (proxy for lines repainted)
    if (s.term) s.term.write(str);
  };
  return s;
}
export function dumpScreen(term) {
  const b = term.buffer.active, rows = [];
  for (let y = 0; y < ROWS; y++) { const l = b.getLine(b.viewportY + y); rows.push(l ? l.translateToString(true) : ''); }
  return rows;
}
// Does a wide glyph occupy 2 cells in xterm (ground truth for a typical terminal) and does the row's right border line up?
export function cellWidthOf(term, _row, ch) {
  const b = term.buffer.active;
  for (let y = 0; y < ROWS; y++) { const l = b.getLine(b.viewportY + y); if (!l) continue; for (let x = 0; x < COLS; x++) { const c = l.getCell(x); if (c && c.getChars() === ch) return c.getWidth(); } }
  return null;
}
export function report(name, sink, src, t0, cpu0, extra = {}) {
  const wall = (Date.now() - t0) / 1000, c = process.cpuUsage(cpu0);
  const cpuS = (c.user + c.system) / 1e6;
  const out = { name, wallS: +wall.toFixed(1), events: src.count(), evPerS: +(src.count() / wall).toFixed(1), cpuPct: +(100 * cpuS / wall).toFixed(2), cpuUserS: +(c.user / 1e6).toFixed(2), cpuSysS: +(c.system / 1e6).toFixed(2), writes: sink.writes, bytes: sink.bytes, bytesPerS: Math.round(sink.bytes / wall), fullClearSeqs: sink.eraseDisplay, syncFrames2026: sink.sync || 0, eraseLineSeqs: sink.clears, rssMB: Math.round(process.memoryUsage().rss / 1048576), ...extra };
  console.log('RESULT ' + JSON.stringify(out));
}
