import { TuiMainScreen, Container, Text, Input, visibleWidth } from '@earendil-works/pi-tui';
import { makeSink, startSource, report, dumpScreen, cellWidthOf, COLS, ROWS } from './common.mjs';
const DUR = +process.argv[3] || 30, verify = process.argv[2] === 'verify';
const sink = makeSink(verify);
let onInput;
const terminal = {
  start(i) { onInput = i; }, stop() {}, drainInput: async () => {}, write: (d) => sink.write(d),
  get columns() { return COLS; }, get rows() { return ROWS; }, get kittyProtocolActive() { return false; },
  moveBy(n) { sink.write(n > 0 ? `\x1b[${n}B` : n < 0 ? `\x1b[${-n}A` : ''); }, hideCursor() { sink.write('\x1b[?25l'); }, showCursor() { sink.write('\x1b[?25h'); },
  clearLine() { sink.write('\x1b[2K'); }, clearFromCursor() { sink.write('\x1b[J'); }, clearScreen() { sink.write('\x1b[2J\x1b[H'); },
  setTitle() {}, setProgress() {}, setProgramStatus() {},
};
const tui = new TuiMainScreen(terminal);
const log = new Container(), status = new Text('', 0, 0), input = new Input({ prompt: '> ' });
tui.addChild(log); tui.addChild(status); tui.addChild(input); tui.setFocus(input);
let cur = null, n = 0, submitted = [];
input.onSubmit = (v) => { submitted.push(v); input.setValue(''); log.addChild(new Text('you: ' + v, 0, 0)); tui.requestRender(); };
tui.start();
const t0 = Date.now(), cpu0 = process.cpuUsage();
const src = startSource((e) => {
  if (e.newMsg) { cur = { c: new Text('', 0, 0), s: '' }; log.addChild(cur.c); }
  cur.s += e.text; cur.c.setText('assistant: ' + cur.s); n = e.i;
  status.setText(`events=${e.i + 1}  elapsed=${((Date.now() - t0) / 1000).toFixed(0)}s  status=streaming`);
  tui.requestRender();
});
if (verify) setTimeout(() => { for (const ch of 'héllo 你好🚀') onInput(ch); onInput('\r'); }, 1500);
setTimeout(async () => {
  src.stop(); tui.renderNow();
  const extra = { fullRedraws: tui.fullRedraws, submitted: submitted.length };
  if (verify) {
    await new Promise((r) => sink.term.write('', r));
    const rows = dumpScreen(sink.term); extra.screen = rows;
    extra.widths = { cjk: cellWidthOf(sink.term, 0, '你'), emoji: cellWidthOf(sink.term, 0, '🚀'), visibleWidth: { cjk: visibleWidth('你好'), emoji: visibleWidth('🚀'), zwj: visibleWidth('👩‍💻'), kana: visibleWidth('日本語') } };
    extra.overWidthRows = rows.filter((r) => visibleWidth(r) > COLS).length; extra.submittedValue = submitted[0];
  }
  report('pi-tui', sink, src, t0, cpu0, extra); process.exit(0);
}, DUR * 1000);
