import React, { useState, useEffect } from 'react';
import { PassThrough } from 'node:stream';
import { EventEmitter } from 'node:events';
import { render, Box, Text, useInput } from 'ink';
import stringWidth from 'string-width';
import { makeSink, startSource, report, dumpScreen, cellWidthOf, COLS, ROWS } from './common.mjs';
const DUR = +process.argv[3] || 30, verify = process.argv[2] === 'verify', incremental = process.argv[4] === 'incremental', uncapped = process.argv[5] === 'uncapped';
const sink = makeSink(verify);
const stdout = Object.assign(new EventEmitter(), { columns: COLS, rows: ROWS, isTTY: true, write: (d) => { sink.write(d); return true; } });
const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode() { return this; }, ref() {}, unref() {} });
const bus = new EventEmitter();
let submitted = [];
function App() {
  const [msgs, setMsgs] = useState([]);
  const [n, setN] = useState(0);
  const [val, setVal] = useState('');
  useEffect(() => { const h = (e) => { setN(e.i + 1); setMsgs((m) => e.newMsg ? [...m, 'assistant: ' + e.text] : [...m.slice(0, -1), m[m.length - 1] + e.text]); }; bus.on('ev', h); return () => bus.off('ev', h); }, []);
  useInput((inp, key) => { if (process.env.DBG) console.error(JSON.stringify([inp, key.return])); if (key.return) { submitted.push(val); setMsgs((m) => [...m, 'you: ' + val]); setVal(''); } else if (key.backspace || key.delete) setVal((v) => [...v].slice(0, -1).join('')); else if (inp) setVal((v) => v + inp); });
  return React.createElement(Box, { flexDirection: 'column' },
    // Ink has no scrollback model: show the tail that fits the viewport (rows-3) so output never exceeds the screen
    React.createElement(Box, { flexDirection: 'column' }, ...(uncapped ? msgs : msgs.slice(-6)).map((m, i) => React.createElement(Text, { key: i + m.length * 0 + n * 0 }, m))),
    React.createElement(Text, { color: 'cyan' }, `events=${n}  status=streaming`),
    React.createElement(Text, null, '> ' + val + '_'));
}
const app = render(React.createElement(App), { stdout, stdin, patchConsole: false, exitOnCtrlC: false, ...(incremental ? { incrementalRendering: true } : {}) });
const t0 = Date.now(), cpu0 = process.cpuUsage();
const src = startSource((e) => bus.emit('ev', e));
if (verify) setTimeout(() => { stdin.write('héllo 你好🚀'); setTimeout(() => stdin.write('\r'), 200); }, 1500);
setTimeout(async () => {
  src.stop(); await new Promise((r) => setTimeout(r, 100));
  const extra = { incremental, uncapped, submitted: submitted.length };
  if (verify) {
    await new Promise((r) => sink.term.write('', r));
    const rows = dumpScreen(sink.term); extra.screen = rows;
    extra.widths = { cjk: cellWidthOf(sink.term, 0, '你'), emoji: cellWidthOf(sink.term, 0, '🚀'), stringWidth: { cjk: stringWidth('你好'), emoji: stringWidth('🚀'), zwj: stringWidth('👩‍💻'), kana: stringWidth('日本語') } };
    extra.overWidthRows = rows.filter((r) => stringWidth(r) > COLS).length; extra.submittedValue = submitted[0];
  }
  report('ink', sink, src, t0, cpu0, extra); app.unmount(); process.exit(0);
}, DUR * 1000);
