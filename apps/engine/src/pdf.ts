// Reads the readable text out of a PDF with node:zlib only. Objects are found by scanning for "N G obj", because the
// cross-reference table is often wrong in files people send. The page tree is followed, the drawing commands that show
// text are run in file order, and each text code is mapped to letters through its font. Every size, count and loop is
// capped, and a file that cannot be read says why in plain words.
import { constants, inflateRawSync, inflateSync } from "node:zlib";

export interface PdfTextResult {
  text: string;
  pages: number;
  note?: string;
}

const MAX_STREAM_OUT = 20 * 1024 * 1024;
const MAX_TOTAL_OUT = 200 * 1024 * 1024;
const MAX_CHARS = 400_000;
const MAX_PAGES = 2000;
const MAX_DEPTH = 50;
const MAX_FORM_DEPTH = 10;
const TIME_BUDGET_MS = 10_000;
const MAX_CMAP_ENTRIES = 200_000;
const MAX_OBJSTM_COUNT = 100_000;
const DEFAULT_WIDTH = 500;
// Keeps a code and its byte length in one number: code + length * 2^32.
const KEY_STEP = 4294967296;
const NEWLINE = Buffer.from("\n", "latin1");

const NOT_PDF = "This file is not a PDF. Attach the PDF itself, or a picture of the page.";
const PROTECTED = "This PDF is protected. Open it, print it to a new PDF, and attach that one.";
const NO_TEXT = "This PDF has no text in it. It may be a scan: attach a picture of the page instead.";

// ---- Values ---------------------------------------------------------------------------------------------------------

interface PName { k: "name"; v: string }
interface PStr { k: "str"; v: string }
interface PRef { k: "ref"; n: number; g: number }
type Dict = Map<string, Val>;
type Val = number | boolean | null | PName | PStr | PRef | Val[] | Dict;

interface Cur { b: Buffer; i: number }

function isWs(c: number): boolean {
  return c === 0 || c === 9 || c === 10 || c === 12 || c === 13 || c === 32;
}

function isDelim(c: number): boolean {
  return c === 37 || c === 40 || c === 41 || c === 47 || c === 60 || c === 62 || c === 91 || c === 93 || c === 123 || c === 125;
}

function isRegular(c: number): boolean {
  return !isWs(c) && !isDelim(c);
}

function isDigit(c: number): boolean {
  return c >= 48 && c <= 57;
}

function isValueStart(c: number): boolean {
  return c === 47 || c === 40 || c === 60 || c === 91 || c === 43 || c === 45 || c === 46 || isDigit(c);
}

function hexVal(c: number): number {
  if (c >= 48 && c <= 57) return c - 48;
  if (c >= 65 && c <= 70) return c - 55;
  if (c >= 97 && c <= 102) return c - 87;
  return -1;
}

// The kind tag of a parsed value, or "" for plain numbers, booleans, null, arrays and dictionaries.
function tagOf(v: Val | undefined): string {
  return typeof v === "object" && v !== null && !Array.isArray(v) && !(v instanceof Map) ? (v as PName).k : "";
}

function isRef(v: Val | undefined): v is PRef {
  return tagOf(v) === "ref";
}

function nameOf(v: Val | undefined): string {
  return tagOf(v) === "name" ? (v as PName).v : "";
}

function dictOf(v: Val | undefined): Dict | undefined {
  return v instanceof Map ? v : undefined;
}

function numOf(v: Val | undefined, fallback: number): number {
  return typeof v === "number" && Number.isFinite(v) ? v : fallback;
}

function startsAt(b: Buffer, i: number, word: string): boolean {
  return i >= 0 && i + word.length <= b.length && b.toString("latin1", i, i + word.length) === word;
}

// ---- Parser ---------------------------------------------------------------------------------------------------------

function skipWs(cur: Cur): void {
  const b = cur.b;
  while (cur.i < b.length) {
    const c = b[cur.i];
    if (isWs(c)) {
      cur.i++;
    } else if (c === 37) {
      // A comment runs to the end of the line.
      while (cur.i < b.length && b[cur.i] !== 10 && b[cur.i] !== 13) cur.i++;
    } else {
      break;
    }
  }
}

function readNumber(cur: Cur, refs: boolean): Val {
  const b = cur.b;
  const start = cur.i;
  let i = start;
  if (b[i] === 43 || b[i] === 45) i++;
  while (i < b.length && (isDigit(b[i]) || b[i] === 46)) i++;
  cur.i = i;
  const text = b.toString("latin1", start, i);
  const n = Number(text);
  const value = Number.isFinite(n) ? n : 0;
  // "N G R" is a reference. Look ahead only when the number is a plain whole number.
  if (refs && /^\d{1,9}$/.test(text)) {
    const save = cur.i;
    skipWs(cur);
    const gs = cur.i;
    while (cur.i < b.length && isDigit(b[cur.i]) && cur.i - gs < 5) cur.i++;
    if (cur.i > gs) {
      const gen = Number(b.toString("latin1", gs, cur.i));
      skipWs(cur);
      if (b[cur.i] === 82 && (cur.i + 1 >= b.length || !isRegular(b[cur.i + 1]))) {
        cur.i++;
        return { k: "ref", n: value, g: gen };
      }
    }
    cur.i = save;
  }
  return value;
}

function readName(cur: Cur): PName {
  const b = cur.b;
  let i = cur.i + 1;
  let out = "";
  while (i < b.length && isRegular(b[i])) {
    if (b[i] === 35 && i + 2 < b.length && hexVal(b[i + 1]) >= 0 && hexVal(b[i + 2]) >= 0) {
      out += String.fromCharCode(hexVal(b[i + 1]) * 16 + hexVal(b[i + 2]));
      i += 3;
    } else {
      out += String.fromCharCode(b[i]);
      i++;
    }
  }
  cur.i = i;
  return { k: "name", v: out };
}

function readLiteral(cur: Cur): PStr {
  const b = cur.b;
  let i = cur.i + 1;
  let depth = 1;
  let s = "";
  while (i < b.length) {
    const c = b[i++];
    if (c === 92) {
      if (i >= b.length) break;
      const e = b[i++];
      if (e >= 48 && e <= 55) {
        // Up to three octal digits.
        let v = e - 48;
        for (let k = 0; k < 2 && i < b.length && b[i] >= 48 && b[i] <= 55; k++) v = v * 8 + (b[i++] - 48);
        s += String.fromCharCode(v & 255);
      } else if (e === 13) {
        if (b[i] === 10) i++;
      } else if (e === 10) {
        // A backslash at the end of a line continues the string.
      } else {
        const named: Record<number, number> = { 110: 10, 114: 13, 116: 9, 98: 8, 102: 12 };
        s += String.fromCharCode(named[e] ?? e);
      }
    } else if (c === 40) {
      depth++;
      s += "(";
    } else if (c === 41) {
      depth--;
      if (depth === 0) break;
      s += ")";
    } else {
      s += String.fromCharCode(c);
    }
  }
  cur.i = i;
  return { k: "str", v: s };
}

function readHexString(cur: Cur): PStr {
  const b = cur.b;
  let i = cur.i + 1;
  let s = "";
  let hi = -1;
  while (i < b.length && b[i] !== 62) {
    const v = hexVal(b[i++]);
    if (v < 0) continue;
    if (hi < 0) {
      hi = v;
    } else {
      s += String.fromCharCode(hi * 16 + v);
      hi = -1;
    }
  }
  if (hi >= 0) s += String.fromCharCode(hi * 16);
  cur.i = Math.min(i + 1, b.length);
  return { k: "str", v: s };
}

function readArray(cur: Cur, depth: number, refs: boolean): Val[] {
  const b = cur.b;
  cur.i++;
  const arr: Val[] = [];
  for (;;) {
    skipWs(cur);
    if (cur.i >= b.length) break;
    if (b[cur.i] === 93) {
      cur.i++;
      break;
    }
    const v = parseValue(cur, depth + 1, refs);
    if (v === undefined) break;
    arr.push(v);
  }
  return arr;
}

function readDict(cur: Cur, depth: number, refs: boolean): Dict {
  const b = cur.b;
  cur.i += 2;
  const d: Dict = new Map();
  for (;;) {
    skipWs(cur);
    if (cur.i >= b.length) break;
    if (b[cur.i] === 62 && b[cur.i + 1] === 62) {
      cur.i += 2;
      break;
    }
    // A key must be a name. Anything else means the dictionary is broken here.
    if (b[cur.i] !== 47) break;
    const key = readName(cur).v;
    skipWs(cur);
    const v = parseValue(cur, depth + 1, refs);
    if (v === undefined) break;
    d.set(key, v);
  }
  return d;
}

// Reads one PDF value at the cursor. Returns undefined when the bytes there are not a value.
function parseValue(cur: Cur, depth: number, refs: boolean): Val | undefined {
  if (depth > MAX_DEPTH) return undefined;
  skipWs(cur);
  const b = cur.b;
  if (cur.i >= b.length) return undefined;
  const c = b[cur.i];
  if (c === 47) return readName(cur);
  if (c === 40) return readLiteral(cur);
  if (c === 60) return b[cur.i + 1] === 60 ? readDict(cur, depth, refs) : readHexString(cur);
  if (c === 91) return readArray(cur, depth, refs);
  if (c === 43 || c === 45 || c === 46 || isDigit(c)) return readNumber(cur, refs);
  if (!isRegular(c)) return undefined;
  const start = cur.i;
  while (cur.i < b.length && isRegular(b[cur.i])) cur.i++;
  const word = b.toString("latin1", start, cur.i);
  if (word === "true") return true;
  if (word === "false") return false;
  if (word === "null") return null;
  cur.i = start;
  return undefined;
}

// ---- Document and objects -------------------------------------------------------------------------------------------

interface Rec {
  pos: number;
  val: Val | undefined;
  hasStream: boolean;
  sStart: number;
  sEnd: number;
}

// Where an object is defined: either its own "N G obj" (rec), or a member of an object stream (stm, off).
interface Loc {
  pos: number;
  rec?: Rec;
  stm?: number;
  off?: number;
}

interface FontInfo {
  readable: boolean;
  cid: boolean;
  simple: string[];
  map: Map<number, string>;
  lens: number[];
  firstChar: number;
  widths: number[];
}

interface Doc {
  b: Buffer;
  locs: Map<number, Loc>;
  cache: Map<number, Rec | undefined>;
  decoded: Map<Rec, Buffer | null>;
  fonts: Map<Dict, FontInfo>;
  budget: number;
  skipped: number;
  deadline: number;
  timeUp: boolean;
}

function outOfTime(doc: Doc): boolean {
  if (!doc.timeUp && Date.now() > doc.deadline) doc.timeUp = true;
  return doc.timeUp;
}

// Checks that "N G obj" sits just before the "obj" at p, and returns N. Returns undefined for anything else.
function objHeader(b: Buffer, p: number): number | undefined {
  let i = p - 1;
  if (i < 0 || !isWs(b[i])) return undefined;
  while (i >= 0 && isWs(b[i])) i--;
  const gEnd = i;
  while (i >= 0 && isDigit(b[i])) i--;
  if (i === gEnd || i < 0 || !isWs(b[i])) return undefined;
  while (i >= 0 && isWs(b[i])) i--;
  const nEnd = i;
  while (i >= 0 && isDigit(b[i])) i--;
  if (i === nEnd || (i >= 0 && isRegular(b[i])) || nEnd - i > 9) return undefined;
  if (p + 3 < b.length && isRegular(b[p + 3])) return undefined;
  return Number(b.toString("latin1", i + 1, nEnd + 1));
}

// Finds every "N G obj" in file order. A later definition replaces an earlier one. A stream body is skipped as a
// whole, so text inside binary data is never read as an object.
function scanObjects(doc: Doc): void {
  const b = doc.b;
  let p = b.indexOf("obj", 0, "latin1");
  while (p !== -1) {
    if (outOfTime(doc)) return;
    const num = objHeader(b, p);
    if (num === undefined) {
      p = b.indexOf("obj", p + 3, "latin1");
      continue;
    }
    const cur: Cur = { b, i: p + 3 };
    const val = parseValue(cur, 0, true);
    const rec: Rec = { pos: p, val, hasStream: false, sStart: 0, sEnd: 0 };
    let next = cur.i;
    skipWs(cur);
    if (dictOf(val) && startsAt(b, cur.i, "stream")) {
      let s = cur.i + 6;
      if (b[s] === 13 && b[s + 1] === 10) s += 2;
      else if (b[s] === 10 || b[s] === 13) s += 1;
      const e = b.indexOf("endstream", s, "latin1");
      rec.hasStream = true;
      rec.sStart = s;
      rec.sEnd = e < 0 ? b.length : e;
      next = rec.sEnd;
    }
    doc.locs.set(num, { pos: p, rec });
    p = b.indexOf("obj", Math.max(next, p + 3), "latin1");
  }
}

function getObj(doc: Doc, n: number): Rec | undefined {
  const loc = doc.locs.get(n);
  if (!loc) return undefined;
  if (loc.rec) return loc.rec;
  if (doc.cache.has(n)) return doc.cache.get(n);
  const owner = doc.locs.get(loc.stm ?? -1)?.rec;
  const buf = streamBytes(doc, owner);
  let rec: Rec | undefined;
  if (buf && loc.off !== undefined && loc.off < buf.length) {
    rec = { pos: loc.pos, val: parseValue({ b: buf, i: loc.off }, 0, true), hasStream: false, sStart: 0, sEnd: 0 };
  }
  doc.cache.set(n, rec);
  return rec;
}

function resolveVal(doc: Doc, v: Val | undefined): Val | undefined {
  let cur = v;
  for (let k = 0; k < 8 && isRef(cur); k++) cur = getObj(doc, cur.n)?.val;
  return cur;
}

function resolveDict(doc: Doc, v: Val | undefined): Dict | undefined {
  return dictOf(resolveVal(doc, v));
}

function asRec(doc: Doc, v: Val | undefined): Rec | undefined {
  return isRef(v) ? getObj(doc, v.n) : undefined;
}

// Finds the object streams and records the objects inside them. A direct definition that comes later in the file wins.
function indexObjectStreams(doc: Doc): void {
  const streams: Array<[number, Rec]> = [];
  for (const [n, loc] of doc.locs) {
    if (loc.rec && loc.rec.hasStream && nameOf(dictOf(loc.rec.val)?.get("Type")) === "ObjStm") streams.push([n, loc.rec]);
  }
  streams.sort((x, y) => x[1].pos - y[1].pos);
  for (const [n, rec] of streams) {
    if (outOfTime(doc)) return;
    const dict = dictOf(rec.val);
    const buf = streamBytes(doc, rec);
    if (!dict || !buf) continue;
    const count = Math.min(numOf(resolveVal(doc, dict.get("N")), 0), MAX_OBJSTM_COUNT);
    const first = numOf(resolveVal(doc, dict.get("First")), 0);
    const cur: Cur = { b: buf, i: 0 };
    for (let k = 0; k < count; k++) {
      const on = parseValue(cur, 0, false);
      const off = parseValue(cur, 0, false);
      if (typeof on !== "number" || typeof off !== "number") break;
      const existing = doc.locs.get(on);
      if (!existing || existing.pos < rec.pos) doc.locs.set(on, { pos: rec.pos, stm: n, off: first + off });
    }
  }
}

// The trailer names the root and the encryption. Use the last one that has them, or an XRef stream dictionary.
function findTrailer(doc: Doc): Dict | undefined {
  const b = doc.b;
  let best: Dict | undefined;
  let bestPos = -1;
  let p = b.indexOf("trailer", 0, "latin1");
  while (p !== -1 && !outOfTime(doc)) {
    const v = dictOf(parseValue({ b, i: p + 7 }, 0, true));
    if (v && (v.has("Root") || v.has("Encrypt"))) {
      best = v;
      bestPos = p;
    }
    p = b.indexOf("trailer", p + 7, "latin1");
  }
  for (const loc of doc.locs.values()) {
    const d = loc.rec ? dictOf(loc.rec.val) : undefined;
    if (d && nameOf(d.get("Type")) === "XRef" && loc.pos > bestPos && (d.has("Root") || d.has("Encrypt"))) {
      best = d;
      bestPos = loc.pos;
    }
  }
  return best;
}

function findCatalog(doc: Doc): Dict | undefined {
  let best: Dict | undefined;
  let bestPos = -1;
  for (const loc of doc.locs.values()) {
    const d = loc.rec ? dictOf(loc.rec.val) : undefined;
    if (d && nameOf(d.get("Type")) === "Catalog" && loc.pos > bestPos) {
      best = d;
      bestPos = loc.pos;
    }
  }
  return best;
}

// ---- Streams and filters --------------------------------------------------------------------------------------------

function endstreamAt(b: Buffer, p: number): boolean {
  let i = p;
  while (i < b.length && isWs(b[i])) i++;
  return startsAt(b, i, "endstream");
}

// The bytes of a stream. The /Length is used when it is right; otherwise the stream ends at "endstream".
function streamRange(doc: Doc, rec: Rec): [number, number] {
  const b = doc.b;
  const len = numOf(resolveVal(doc, dictOf(rec.val)?.get("Length")), -1);
  if (len >= 0 && rec.sStart + len <= b.length && endstreamAt(b, rec.sStart + len)) {
    return [rec.sStart, rec.sStart + len];
  }
  let end = rec.sEnd;
  if (end > rec.sStart && b[end - 1] === 10) end--;
  if (end > rec.sStart && b[end - 1] === 13) end--;
  return [rec.sStart, end];
}

function streamBytes(doc: Doc, rec: Rec | undefined): Buffer | null {
  if (!rec || !rec.hasStream || !dictOf(rec.val)) return null;
  if (doc.decoded.has(rec)) return doc.decoded.get(rec) ?? null;
  // Mark the stream as in progress first, so a stream whose /Length points back at itself cannot recurse forever.
  doc.decoded.set(rec, null);
  const out = decodeStream(doc, rec, dictOf(rec.val) as Dict);
  doc.decoded.set(rec, out);
  return out;
}

function filterList(doc: Doc, dict: Dict): Array<{ name: string; parms: Dict | undefined }> {
  const f = resolveVal(doc, dict.get("Filter"));
  const names: string[] = [];
  if (Array.isArray(f)) {
    for (const x of f) names.push(nameOf(resolveVal(doc, x)) || "?");
  } else if (f !== undefined && f !== null) {
    names.push(nameOf(f) || "?");
  }
  const p = resolveVal(doc, dict.get("DecodeParms") ?? dict.get("DP"));
  const parms: Array<Dict | undefined> = Array.isArray(p)
    ? p.map((x) => resolveDict(doc, x))
    : [dictOf(p)];
  return names.map((name, i) => ({ name, parms: parms[i] }));
}

function decodeStream(doc: Doc, rec: Rec, dict: Dict): Buffer | null {
  const [start, end] = streamRange(doc, rec);
  const filters = filterList(doc, dict);
  let data: Buffer = doc.b.subarray(start, end);
  for (const f of filters) {
    const next = applyFilter(f.name, data, f.parms);
    if (!next) {
      doc.skipped++;
      return null;
    }
    data = next;
  }
  if (filters.length) {
    if (doc.budget + data.length > MAX_TOTAL_OUT) {
      doc.skipped++;
      return null;
    }
    doc.budget += data.length;
  }
  return data;
}

// Returns the decoded bytes, or null for a filter this reader does not know (LZW, DCT and the like) or bad data.
function applyFilter(name: string, data: Buffer, parms: Dict | undefined): Buffer | null {
  if (name === "FlateDecode" || name === "Fl") {
    const raw = inflate(data);
    return raw ? applyPredictor(raw, parms) : null;
  }
  if (name === "ASCIIHexDecode" || name === "AHx") return unHex(data);
  if (name === "ASCII85Decode" || name === "A85") return unAscii85(data);
  return null;
}

// A damaged stream may end early, so a truncated end is accepted. Output past 20 MB throws and the stream is skipped.
function inflate(data: Buffer): Buffer | null {
  const opts = { maxOutputLength: MAX_STREAM_OUT, finishFlush: constants.Z_SYNC_FLUSH };
  try {
    return inflateSync(data, opts);
  } catch {
    // Not zlib data, or too big. Try the raw form once before giving up.
  }
  try {
    return inflateRawSync(data, opts);
  } catch {
    return null;
  }
}

function unHex(data: Buffer): Buffer {
  const out = Buffer.alloc(Math.ceil(data.length / 2) + 1);
  let n = 0;
  let hi = -1;
  for (let i = 0; i < data.length; i++) {
    const c = data[i];
    if (c === 62) break;
    const v = hexVal(c);
    if (v < 0) continue;
    if (hi < 0) {
      hi = v;
    } else {
      out[n++] = hi * 16 + v;
      hi = -1;
    }
  }
  if (hi >= 0) out[n++] = hi * 16;
  return out.subarray(0, n);
}

function unAscii85(data: Buffer): Buffer {
  const cap = Math.min(data.length * 4 + 8, MAX_STREAM_OUT);
  const out = Buffer.alloc(cap);
  let n = 0;
  let acc = 0;
  let cnt = 0;
  const emit = (value: number, keep: number): void => {
    for (let k = 0; k < keep && n < cap; k++) out[n++] = Math.floor(value / 2 ** (24 - 8 * k)) & 255;
  };
  for (let i = 0; i < data.length && n < cap; i++) {
    const c = data[i];
    if (c === 126) break; // "~>" ends the data
    if (c === 122 && cnt === 0) {
      emit(0, 4);
      continue;
    }
    if (c < 33 || c > 117) continue;
    acc = acc * 85 + (c - 33);
    cnt++;
    if (cnt === 5) {
      emit(acc, 4);
      acc = 0;
      cnt = 0;
    }
  }
  if (cnt > 1) {
    for (let k = cnt; k < 5; k++) acc = acc * 85 + 84;
    emit(acc, cnt - 1);
  }
  return out.subarray(0, n);
}

function applyPredictor(data: Buffer, parms: Dict | undefined): Buffer {
  const pred = numOf(parms?.get("Predictor"), 1);
  if (pred < 2) return data;
  const colors = Math.max(1, numOf(parms?.get("Colors"), 1));
  const bpc = numOf(parms?.get("BitsPerComponent"), 8);
  const cols = Math.max(1, numOf(parms?.get("Columns"), 1));
  if (bpc !== 8 || colors > 32 || cols * colors > 1 << 20) return data;
  const rowLen = cols * colors;
  return pred === 2 ? unTiff(data, rowLen, colors) : unPng(data, rowLen, colors);
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

// PNG predictors: each row starts with its filter type byte.
function unPng(data: Buffer, rowLen: number, bpp: number): Buffer {
  const stride = rowLen + 1;
  const rows = Math.ceil(data.length / stride);
  const out = Buffer.alloc(rows * rowLen);
  for (let r = 0; r < rows; r++) {
    const type = data[r * stride];
    const src = r * stride + 1;
    const dst = r * rowLen;
    for (let x = 0; x < rowLen && src + x < data.length; x++) {
      const raw = data[src + x];
      const left = x >= bpp ? out[dst + x - bpp] : 0;
      const up = r > 0 ? out[dst - rowLen + x] : 0;
      const upLeft = r > 0 && x >= bpp ? out[dst - rowLen + x - bpp] : 0;
      let v = raw;
      if (type === 1) v = raw + left;
      else if (type === 2) v = raw + up;
      else if (type === 3) v = raw + ((left + up) >> 1);
      else if (type === 4) v = raw + paeth(left, up, upLeft);
      out[dst + x] = v & 255;
    }
  }
  return out;
}

// TIFF predictor 2: each sample is added to the sample one pixel to its left.
function unTiff(data: Buffer, rowLen: number, colors: number): Buffer {
  const out = Buffer.from(data);
  const rows = Math.floor(out.length / rowLen);
  for (let r = 0; r < rows; r++) {
    const base = r * rowLen;
    for (let x = colors; x < rowLen; x++) out[base + x] = (out[base + x] + out[base + x - colors]) & 255;
  }
  return out;
}

// ---- Fonts ----------------------------------------------------------------------------------------------------------

const WIN_80 = new Map<number, number>([
  [0x80, 0x20ac], [0x82, 0x201a], [0x83, 0x0192], [0x84, 0x201e], [0x85, 0x2026], [0x86, 0x2020], [0x87, 0x2021],
  [0x88, 0x02c6], [0x89, 0x2030], [0x8a, 0x0160], [0x8b, 0x2039], [0x8c, 0x0152], [0x8e, 0x017d],
  [0x91, 0x2018], [0x92, 0x2019], [0x93, 0x201c], [0x94, 0x201d], [0x95, 0x2022], [0x96, 0x2013], [0x97, 0x2014],
  [0x98, 0x02dc], [0x99, 0x2122], [0x9a, 0x0161], [0x9b, 0x203a], [0x9c, 0x0153], [0x9e, 0x017e], [0x9f, 0x0178],
]);

// MacRoman codes 128 to 255, as Unicode code points.
const MAC_HIGH = [
  0x00c4, 0x00c5, 0x00c7, 0x00c9, 0x00d1, 0x00d6, 0x00dc, 0x00e1, 0x00e0, 0x00e2, 0x00e4, 0x00e3, 0x00e5, 0x00e7, 0x00e9, 0x00e8,
  0x00ea, 0x00eb, 0x00ed, 0x00ec, 0x00ee, 0x00ef, 0x00f1, 0x00f3, 0x00f2, 0x00f4, 0x00f6, 0x00f5, 0x00fa, 0x00f9, 0x00fb, 0x00fc,
  0x2020, 0x00b0, 0x00a2, 0x00a3, 0x00a7, 0x2022, 0x00b6, 0x00df, 0x00ae, 0x00a9, 0x2122, 0x00b4, 0x00a8, 0x2260, 0x00c6, 0x00d8,
  0x221e, 0x00b1, 0x2264, 0x2265, 0x00a5, 0x00b5, 0x2202, 0x2211, 0x220f, 0x03c0, 0x222b, 0x00aa, 0x00ba, 0x03a9, 0x00e6, 0x00f8,
  0x00bf, 0x00a1, 0x00ac, 0x221a, 0x0192, 0x2248, 0x2206, 0x00ab, 0x00bb, 0x2026, 0x00a0, 0x00c0, 0x00c3, 0x00d5, 0x0152, 0x0153,
  0x2013, 0x2014, 0x201c, 0x201d, 0x2018, 0x2019, 0x00f7, 0x25ca, 0x00ff, 0x0178, 0x2044, 0x20ac, 0x2039, 0x203a, 0xfb01, 0xfb02,
  0x2021, 0x00b7, 0x201a, 0x201e, 0x2030, 0x00c2, 0x00ca, 0x00c1, 0x00cb, 0x00c8, 0x00cd, 0x00ce, 0x00cf, 0x00cc, 0x00d3, 0x00d4,
  0xf8ff, 0x00d2, 0x00da, 0x00db, 0x00d9, 0x0131, 0x02c6, 0x02dc, 0x00af, 0x02d8, 0x02d9, 0x02da, 0x00b8, 0x02dd, 0x02db, 0x02c7,
];

const GLYPH_LIST: Record<string, string> = {
  space: " ", nbspace: " ", nonbreakingspace: " ", period: ".", comma: ",", colon: ":", semicolon: ";",
  hyphen: "-", minus: "\u2212", endash: "\u2013", emdash: "\u2014", underscore: "_",
  parenleft: "(", parenright: ")", bracketleft: "[", bracketright: "]", braceleft: "{", braceright: "}",
  slash: "/", backslash: "\\", quotedbl: "\"", quotesingle: "'", quoteleft: "\u2018", quoteright: "\u2019",
  quotedblleft: "\u201c", quotedblright: "\u201d", quotesinglbase: "\u201a", quotedblbase: "\u201e",
  asterisk: "*", plus: "+", equal: "=", less: "<", greater: ">", question: "?", exclam: "!",
  numbersign: "#", dollar: "$", percent: "%", ampersand: "&", at: "@", asciicircum: "^", asciitilde: "~",
  grave: "`", bar: "|", ellipsis: "\u2026", bullet: "\u2022", dagger: "\u2020", daggerdbl: "\u2021",
  sterling: "\u00a3", cent: "\u00a2", yen: "\u00a5", Euro: "\u20ac", euro: "\u20ac", currency: "\u00a4",
  copyright: "\u00a9", registered: "\u00ae", trademark: "\u2122", degree: "\u00b0", plusminus: "\u00b1",
  multiply: "\u00d7", divide: "\u00f7", section: "\u00a7", paragraph: "\u00b6", germandbls: "\u00df",
  fi: "fi", fl: "fl", ff: "ff", ffi: "ffi", ffl: "ffl",
  zero: "0", one: "1", two: "2", three: "3", four: "4", five: "5", six: "6", seven: "7", eight: "8", nine: "9",
};
const GLYPHS = new Map<string, string>(Object.entries(GLYPH_LIST));

// The text a glyph name stands for: a letter, a common name, uniXXXX or uXXXX. Unknown names give undefined.
function glyphText(name: string): string | undefined {
  if (name.length === 1) return name;
  const known = GLYPHS.get(name);
  if (known !== undefined) return known;
  if (/^uni[0-9A-Fa-f]+$/.test(name) && (name.length - 3) % 4 === 0) {
    const units: number[] = [];
    for (let i = 3; i < name.length; i += 4) units.push(parseInt(name.slice(i, i + 4), 16));
    return fromUnits(units);
  }
  const m = /^u([0-9A-Fa-f]{4,6})$/.exec(name);
  if (m) {
    const cp = parseInt(m[1], 16);
    return cp <= 0x10ffff ? String.fromCodePoint(cp) : undefined;
  }
  return undefined;
}

function charOf(unit: number): string {
  if (unit <= 0) return "";
  return unit === 0xa0 ? " " : String.fromCharCode(unit);
}

function buildWin(): string[] {
  const t: string[] = [];
  for (let c = 0; c < 256; c++) {
    if (c < 32 || c === 127) t.push("");
    else if (c < 128) t.push(String.fromCharCode(c));
    else if (c < 160) t.push(charOf(WIN_80.get(c) ?? 0));
    else t.push(charOf(c));
  }
  return t;
}

function buildMac(): string[] {
  const t: string[] = [];
  for (let c = 0; c < 256; c++) {
    if (c < 32 || c === 127) t.push("");
    else if (c < 128) t.push(String.fromCharCode(c));
    else t.push(charOf(MAC_HIGH[c - 128]));
  }
  return t;
}

function buildStd(): string[] {
  const t: string[] = [];
  for (let c = 0; c < 256; c++) {
    if (c < 32 || c > 126) t.push("");
    else if (c === 39) t.push("\u2019");
    else if (c === 96) t.push("\u2018");
    else t.push(String.fromCharCode(c));
  }
  return t;
}

const WIN_TABLE = buildWin();
const MAC_TABLE = buildMac();
const STD_TABLE = buildStd();

function baseTable(name: string): string[] {
  if (name === "MacRomanEncoding") return MAC_TABLE;
  if (name === "StandardEncoding") return STD_TABLE;
  return WIN_TABLE;
}

function fromUnits(units: number[]): string {
  let s = "";
  for (const u of units) s += String.fromCharCode(u);
  return s;
}

function codeKey(code: number, len: number): number {
  return code + len * KEY_STEP;
}

const CMAP_TOKEN = /<[0-9A-Fa-f\s]*>|\[|\]|\/[^\s<>\[\]\/]*|[^\s<>\[\]\/]+/g;

function isHexToken(t: string | undefined): boolean {
  return t !== undefined && t.length >= 2 && t[0] === "<" && t[t.length - 1] === ">";
}

function hexBody(t: string): string {
  return t.slice(1, -1).replace(/\s+/g, "");
}

function hexBytes(t: string): number {
  return Math.ceil(hexBody(t).length / 2);
}

function hexNum(t: string): number {
  const n = parseInt(hexBody(t), 16);
  return Number.isFinite(n) ? n : 0;
}

// The 16-bit code units of a hex string, as UTF-16 text in a ToUnicode map.
function unitsOf(t: string): number[] {
  const h = hexBody(t);
  if (h.length <= 2) return h ? [parseInt(h, 16)] : [];
  const out: number[] = [];
  for (let i = 0; i < h.length; i += 4) out.push(parseInt(h.slice(i, i + 4).padEnd(4, "0"), 16));
  return out;
}

function textOf(t: string | undefined): string | undefined {
  if (t === undefined) return undefined;
  if (isHexToken(t)) return fromUnits(unitsOf(t));
  if (t.startsWith("/")) return glyphText(t.slice(1));
  return undefined;
}

// Reads a ToUnicode CMap: the code space (which sets the code lengths), bfchar and both forms of bfrange.
function parseCMap(text: string): { map: Map<number, string>; lens: number[] } {
  const toks = text.match(CMAP_TOKEN) ?? [];
  const map = new Map<number, string>();
  const lens = new Set<number>();
  const put = (key: number, value: string | undefined): void => {
    if (value !== undefined && map.size < MAX_CMAP_ENTRIES) map.set(key, value);
  };
  let i = 0;
  while (i < toks.length) {
    const t = toks[i++];
    if (t === "begincodespacerange") {
      while (i < toks.length && toks[i] !== "endcodespacerange") {
        if (isHexToken(toks[i]) && hexBytes(toks[i]) > 0) lens.add(hexBytes(toks[i]));
        i++;
      }
    } else if (t === "beginbfchar") {
      while (i + 1 < toks.length && toks[i] !== "endbfchar") {
        const src = toks[i];
        const dst = toks[i + 1];
        i += 2;
        if (isHexToken(src)) put(codeKey(hexNum(src), hexBytes(src)), textOf(dst));
      }
    } else if (t === "beginbfrange") {
      while (i + 2 < toks.length && toks[i] !== "endbfrange") {
        const lo = toks[i];
        const hi = toks[i + 1];
        i += 2;
        if (!isHexToken(lo) || !isHexToken(hi)) continue;
        const len = hexBytes(lo);
        const a = hexNum(lo);
        const z = hexNum(hi);
        if (toks[i] === "[") {
          i++;
          let code = a;
          while (i < toks.length && toks[i] !== "]") {
            if (isHexToken(toks[i])) put(codeKey(code, len), textOf(toks[i]));
            code++;
            i++;
          }
          i++;
        } else {
          const dst = toks[i];
          i++;
          if (isHexToken(dst)) {
            const units = unitsOf(dst);
            for (let c = a; c <= z && c - a < 65536; c++) {
              const u = units.slice();
              if (u.length) u[u.length - 1] = (u[u.length - 1] + c - a) & 0xffff;
              put(codeKey(c, len), fromUnits(u));
            }
          }
        }
      }
    }
  }
  return { map, lens: [...lens].sort((x, y) => x - y) };
}

function toUnicode(doc: Doc, dict: Dict): { map: Map<number, string>; lens: number[] } | undefined {
  const bytes = streamBytes(doc, asRec(doc, dict.get("ToUnicode")));
  return bytes ? parseCMap(bytes.toString("latin1")) : undefined;
}

// Builds the code-to-text table for a simple font: the base encoding, then /Differences, then ToUnicode.
function simpleTable(doc: Doc, dict: Dict, map: Map<number, string> | undefined): string[] {
  const enc = resolveVal(doc, dict.get("Encoding"));
  let base = "WinAnsiEncoding";
  let diffs: Val[] | undefined;
  if (tagOf(enc) === "name") base = nameOf(enc);
  const encDict = dictOf(enc);
  if (encDict) {
    const bn = nameOf(resolveVal(doc, encDict.get("BaseEncoding")));
    if (bn) base = bn;
    const d = resolveVal(doc, encDict.get("Differences"));
    if (Array.isArray(d)) diffs = d;
  }
  const table = baseTable(base).slice();
  if (diffs) {
    let code = 0;
    for (const item of diffs) {
      if (typeof item === "number") {
        code = item;
      } else if (tagOf(item) === "name") {
        table[code & 255] = glyphText(nameOf(item)) ?? "";
        code++;
      }
    }
  }
  if (map) {
    for (const [key, text] of map) {
      if (key >= KEY_STEP && key < 2 * KEY_STEP) table[key - KEY_STEP] = text;
    }
  }
  return table;
}

function numbersOf(doc: Doc, v: Val | undefined): number[] {
  const a = resolveVal(doc, v);
  return Array.isArray(a) ? a.map((x) => numOf(resolveVal(doc, x), 0)) : [];
}

function loadFont(doc: Doc, dict: Dict): FontInfo {
  const sub = nameOf(resolveVal(doc, dict.get("Subtype")));
  const cmap = toUnicode(doc, dict);
  if (sub === "Type0") {
    return {
      readable: !!cmap && cmap.map.size > 0,
      cid: true,
      simple: [],
      map: cmap ? cmap.map : new Map(),
      lens: cmap && cmap.lens.length ? cmap.lens : [2],
      firstChar: 0,
      widths: [],
    };
  }
  return {
    readable: true,
    cid: false,
    simple: simpleTable(doc, dict, cmap?.map),
    map: new Map(),
    lens: [1],
    firstChar: numOf(resolveVal(doc, dict.get("FirstChar")), 0),
    widths: numbersOf(doc, dict.get("Widths")),
  };
}

function fontFor(doc: Doc, res: Dict | undefined, name: string): FontInfo | undefined {
  const fonts = resolveDict(doc, res?.get("Font"));
  const d = resolveDict(doc, fonts?.get(name));
  if (!d) return undefined;
  let f = doc.fonts.get(d);
  if (!f) {
    f = loadFont(doc, d);
    doc.fonts.set(d, f);
  }
  return f;
}

// ---- Pages ----------------------------------------------------------------------------------------------------------

interface Leaf {
  dict: Dict;
  res: Dict | undefined;
}

function inheritedResources(doc: Doc, d: Dict): Dict | undefined {
  let node: Dict | undefined = d;
  for (let k = 0; node && k < MAX_DEPTH; k++) {
    const r = resolveDict(doc, node.get("Resources"));
    if (r) return r;
    node = resolveDict(doc, node.get("Parent"));
  }
  return undefined;
}

// Walks /Pages and /Kids in order. A node is visited once, so a Kids loop cannot repeat pages.
function collectPages(doc: Doc, root: Dict): { leaves: Leaf[]; capped: boolean } {
  const leaves: Leaf[] = [];
  const seen = new Set<number>();
  const state = { capped: false };
  const topRef = root.get("Pages");
  if (isRef(topRef)) seen.add(topRef.n);
  const top = resolveDict(doc, topRef);
  const walk = (node: Dict, inherited: Dict | undefined, depth: number): void => {
    if (depth > MAX_DEPTH || outOfTime(doc)) return;
    const res = resolveDict(doc, node.get("Resources")) ?? inherited;
    const type = nameOf(resolveVal(doc, node.get("Type")));
    const kids = resolveVal(doc, node.get("Kids"));
    if (Array.isArray(kids) && type !== "Page") {
      for (const kid of kids) {
        if (leaves.length >= MAX_PAGES) {
          state.capped = true;
          return;
        }
        if (isRef(kid)) {
          if (seen.has(kid.n)) continue;
          seen.add(kid.n);
        }
        const child = resolveDict(doc, kid);
        if (child) walk(child, res, depth + 1);
      }
    } else if (type === "Page" || node.has("Contents")) {
      leaves.push({ dict: node, res });
    }
  };
  if (top) walk(top, undefined, 0);
  return { leaves, capped: state.capped };
}

// Used when the page tree is missing or empty: every /Type /Page object, in object number order.
function fallbackPages(doc: Doc): Leaf[] {
  const out: Leaf[] = [];
  const nums = [...doc.locs.keys()].sort((x, y) => x - y);
  for (const n of nums) {
    if (out.length >= MAX_PAGES || outOfTime(doc)) break;
    const d = dictOf(getObj(doc, n)?.val);
    if (!d || nameOf(resolveVal(doc, d.get("Type"))) !== "Page") continue;
    out.push({ dict: d, res: inheritedResources(doc, d) });
  }
  return out;
}

// The content streams of a page, joined in order.
function pageContent(doc: Doc, page: Dict): Buffer | null {
  const v = page.get("Contents");
  const ref = asRec(doc, v);
  let items: Val[] = [];
  if (ref && Array.isArray(ref.val)) items = ref.val;
  else if (Array.isArray(v)) items = v;
  else if (v !== undefined) items = [v];
  const parts: Buffer[] = [];
  for (const it of items) {
    const bytes = streamBytes(doc, asRec(doc, it));
    if (bytes) parts.push(bytes, NEWLINE);
  }
  return parts.length ? Buffer.concat(parts) : null;
}

// ---- Text state and drawing commands --------------------------------------------------------------------------------

type M = [number, number, number, number, number, number];
const ID: M = [1, 0, 0, 1, 0, 0];

// Matrix product in PDF order: apply m first, then n.
function mul(m: M, n: M): M {
  return [
    m[0] * n[0] + m[1] * n[2],
    m[0] * n[1] + m[1] * n[3],
    m[2] * n[0] + m[3] * n[2],
    m[2] * n[1] + m[3] * n[3],
    m[4] * n[0] + m[5] * n[2] + n[4],
    m[4] * n[1] + m[5] * n[3] + n[5],
  ];
}

interface Gs {
  ctm: M;
  font: FontInfo | undefined;
  size: number;
  tc: number;
  tw: number;
  tl: number;
  tm: M;
  tlm: M;
}

interface Ctx {
  doc: Doc;
  gs: Gs;
  stack: Gs[];
  parts: string[];
  lastCh: string;
  last: { x: number; y: number } | null;
  used: number;
  halt: boolean;
  cut: boolean;
  unreadable: number;
}

function freshGs(): Gs {
  return { ctm: ID, font: undefined, size: 0, tc: 0, tw: 0, tl: 0, tm: ID, tlm: ID };
}

function emit(ctx: Ctx, s: string): void {
  if (!s || ctx.halt) return;
  const room = MAX_CHARS - ctx.used;
  let piece = s;
  if (s.length > room) {
    piece = s.slice(0, Math.max(0, room));
    ctx.cut = true;
    ctx.halt = true;
  }
  if (!piece) return;
  ctx.parts.push(piece);
  ctx.used += piece.length;
  ctx.lastCh = piece[piece.length - 1];
}

function newLine(ctx: Ctx): void {
  if (ctx.parts.length && ctx.lastCh !== "\n") emit(ctx, "\n");
}

function space(ctx: Ctx): void {
  if (ctx.parts.length && ctx.lastCh !== " " && ctx.lastCh !== "\n") emit(ctx, " ");
}

function widthOf(f: FontInfo, code: number): number {
  const k = code - f.firstChar;
  return k >= 0 && k < f.widths.length ? f.widths[k] : DEFAULT_WIDTH;
}

function codeAt(b: Buffer, i: number, len: number): number {
  let v = 0;
  for (let k = 0; k < len; k++) v = v * 256 + b[i + k];
  return v;
}

// Shows one string: adds its text, then moves the text position past it.
function showText(ctx: Ctx, s: string): void {
  const gs = ctx.gs;
  const f = gs.font;
  if (!f || !f.readable) {
    ctx.unreadable++;
    return;
  }
  const bytes = Buffer.from(s, "latin1");
  const m = mul(gs.tm, gs.ctm);
  const fs = Math.abs(gs.size * Math.hypot(m[0], m[1])) || 10;
  if (ctx.last) {
    if (Math.abs(m[5] - ctx.last.y) > fs * 0.5) newLine(ctx);
    else if (m[4] - ctx.last.x > fs * 0.25) space(ctx);
  }
  let text = "";
  let adv = 0;
  if (f.cid) {
    let i = 0;
    while (i < bytes.length) {
      let len = 0;
      for (const l of f.lens) {
        if (i + l > bytes.length) continue;
        const t = f.map.get(codeKey(codeAt(bytes, i, l), l));
        if (t !== undefined) {
          text += t;
          len = l;
          break;
        }
      }
      if (len === 0) len = f.lens[0];
      i += len;
      adv += (DEFAULT_WIDTH / 1000) * gs.size + gs.tc;
    }
  } else {
    for (const code of bytes) {
      const t = f.simple[code];
      if (t) text += t;
      adv += (widthOf(f, code) / 1000) * gs.size + gs.tc + (code === 32 ? gs.tw : 0);
    }
  }
  emit(ctx, text);
  gs.tm = mul([1, 0, 0, 1, adv, 0], gs.tm);
  const e = mul(gs.tm, gs.ctm);
  ctx.last = { x: e[4], y: e[5] };
}

// A number inside a TJ array moves the text position. A large negative number is a word gap.
function adjustText(ctx: Ctx, n: number): void {
  if (n < -200) space(ctx);
  const shift: M = [1, 0, 0, 1, (-n / 1000) * ctx.gs.size, 0];
  ctx.gs.tm = mul(shift, ctx.gs.tm);
  const e = mul(ctx.gs.tm, ctx.gs.ctm);
  ctx.last = { x: e[4], y: e[5] };
}

function moveText(ctx: Ctx, tx: number, ty: number): void {
  const shift: M = [1, 0, 0, 1, tx, ty];
  ctx.gs.tlm = mul(shift, ctx.gs.tlm);
  ctx.gs.tm = ctx.gs.tlm;
}

function numAt(ops: Val[], i: number): number {
  const v = ops[i];
  return typeof v === "number" ? v : 0;
}

function nameAt(ops: Val[], i: number): string {
  return nameOf(ops[i]);
}

function strAt(ops: Val[], i: number): string {
  const v = ops[i];
  return tagOf(v) === "str" ? (v as PStr).v : "";
}

function sixNums(ops: Val[]): M {
  return [numAt(ops, 0), numAt(ops, 1), numAt(ops, 2), numAt(ops, 3), numAt(ops, 4), numAt(ops, 5)];
}

function showArray(ctx: Ctx, v: Val | undefined): void {
  if (!Array.isArray(v)) return;
  for (const item of v) {
    if (typeof item === "number") adjustText(ctx, item);
    else if (tagOf(item) === "str") showText(ctx, (item as PStr).v);
    if (ctx.halt) return;
  }
}

function matrixOf(doc: Doc, v: Val | undefined): M | undefined {
  const a = resolveVal(doc, v);
  if (!Array.isArray(a) || a.length < 6) return undefined;
  return sixNums(a.map((x) => resolveVal(doc, x) ?? null));
}

// Runs a form XObject with its own matrix and resources. The form may be nested at most ten deep.
function doXObject(ctx: Ctx, name: string, res: Dict | undefined, depth: number): void {
  if (depth >= MAX_FORM_DEPTH) return;
  // Short forms inside each other never get to the check in runContent.
  if (outOfTime(ctx.doc)) return void (ctx.halt = true);
  const xobjects = resolveDict(ctx.doc, res?.get("XObject"));
  const rec = asRec(ctx.doc, xobjects?.get(name));
  const dict = rec ? dictOf(rec.val) : undefined;
  if (!rec || !dict || nameOf(resolveVal(ctx.doc, dict.get("Subtype"))) !== "Form") return;
  const bytes = streamBytes(ctx.doc, rec);
  if (!bytes) return;
  const formMatrix = matrixOf(ctx.doc, dict.get("Matrix")) ?? ID;
  const formRes = resolveDict(ctx.doc, dict.get("Resources")) ?? res;
  const saved = ctx.gs;
  const savedStack = ctx.stack.length;
  ctx.gs = { ...saved, ctm: mul(formMatrix, saved.ctm) };
  runContent(ctx, bytes, formRes, depth + 1);
  ctx.gs = saved;
  ctx.stack.length = savedStack;
}

// Inline images hold binary data. Skip to the "EI" that ends the image.
function skipInlineImage(b: Buffer, cur: Cur): void {
  let p = cur.i;
  for (;;) {
    p = b.indexOf("EI", p, "latin1");
    if (p < 0) {
      cur.i = b.length;
      return;
    }
    const before = p === 0 || isWs(b[p - 1]);
    const after = p + 2 >= b.length || !isRegular(b[p + 2]);
    if (before && after) {
      cur.i = p + 2;
      return;
    }
    p += 2;
  }
}

function runOp(ctx: Ctx, op: string, ops: Val[], res: Dict | undefined, depth: number): void {
  switch (op) {
    case "q":
      if (ctx.stack.length < 1000) ctx.stack.push({ ...ctx.gs });
      break;
    case "Q": {
      const prev = ctx.stack.pop();
      if (prev) ctx.gs = prev;
      break;
    }
    case "cm":
      if (ops.length >= 6) ctx.gs.ctm = mul(sixNums(ops), ctx.gs.ctm);
      break;
    case "BT":
      ctx.gs.tm = ID;
      ctx.gs.tlm = ID;
      break;
    case "Tf":
      ctx.gs.font = fontFor(ctx.doc, res, nameAt(ops, 0));
      ctx.gs.size = numAt(ops, 1);
      break;
    case "Tc":
      ctx.gs.tc = numAt(ops, 0);
      break;
    case "Tw":
      ctx.gs.tw = numAt(ops, 0);
      break;
    case "TL":
      ctx.gs.tl = numAt(ops, 0);
      break;
    case "Td":
      moveText(ctx, numAt(ops, 0), numAt(ops, 1));
      break;
    case "TD":
      ctx.gs.tl = -numAt(ops, 1);
      moveText(ctx, numAt(ops, 0), numAt(ops, 1));
      break;
    case "Tm":
      if (ops.length >= 6) {
        const m = sixNums(ops);
        ctx.gs.tm = m;
        ctx.gs.tlm = m;
      }
      break;
    case "T*":
      moveText(ctx, 0, -ctx.gs.tl);
      break;
    case "Tj":
      showText(ctx, strAt(ops, 0));
      break;
    case "'":
      moveText(ctx, 0, -ctx.gs.tl);
      showText(ctx, strAt(ops, 0));
      break;
    case '"':
      ctx.gs.tw = numAt(ops, 0);
      ctx.gs.tc = numAt(ops, 1);
      moveText(ctx, 0, -ctx.gs.tl);
      showText(ctx, strAt(ops, 2));
      break;
    case "TJ":
      showArray(ctx, ops[0]);
      break;
    case "Do":
      doXObject(ctx, nameAt(ops, 0), res, depth);
      break;
    default:
      break;
  }
}

// Reads the drawing commands of one content stream in file order.
function runContent(ctx: Ctx, bytes: Buffer, res: Dict | undefined, depth: number): void {
  const cur: Cur = { b: bytes, i: 0 };
  const ops: Val[] = [];
  let steps = 0;
  while (!ctx.halt) {
    skipWs(cur);
    if (cur.i >= bytes.length) break;
    steps++;
    if ((steps & 1023) === 0 && outOfTime(ctx.doc)) {
      ctx.halt = true;
      break;
    }
    const c = bytes[cur.i];
    if (isValueStart(c)) {
      const v = parseValue(cur, 0, false);
      if (v === undefined) cur.i++;
      else if (ops.length < 64) ops.push(v);
      continue;
    }
    if (!isRegular(c)) {
      cur.i++;
      ops.length = 0;
      continue;
    }
    const start = cur.i;
    while (cur.i < bytes.length && isRegular(bytes[cur.i])) cur.i++;
    const op = bytes.toString("latin1", start, cur.i);
    if (op === "true" || op === "false") {
      ops.push(op === "true");
      continue;
    }
    if (op === "null") {
      ops.push(null);
      continue;
    }
    if (op === "ID") {
      skipInlineImage(bytes, cur);
      ops.length = 0;
      continue;
    }
    runOp(ctx, op, ops, res, depth);
    ops.length = 0;
  }
}

// ---- Entry point ----------------------------------------------------------------------------------------------------

export function pdfText(data: Buffer): PdfTextResult {
  const b = Buffer.isBuffer(data) ? data : Buffer.from(data);
  if (b.subarray(0, 1024).indexOf("%PDF-") < 0) throw new Error(NOT_PDF);

  const doc: Doc = {
    b,
    locs: new Map(),
    cache: new Map(),
    decoded: new Map(),
    fonts: new Map(),
    budget: 0,
    skipped: 0,
    deadline: Date.now() + TIME_BUDGET_MS,
    timeUp: false,
  };
  scanObjects(doc);
  indexObjectStreams(doc);
  const trailer = findTrailer(doc);
  if (trailer?.has("Encrypt")) throw new Error(PROTECTED);

  const root = resolveDict(doc, trailer?.get("Root")) ?? findCatalog(doc);
  const found = root ? collectPages(doc, root) : { leaves: [] as Leaf[], capped: false };
  const leaves = found.leaves.length ? found.leaves : fallbackPages(doc);

  const ctx: Ctx = {
    doc,
    gs: freshGs(),
    stack: [],
    parts: [],
    lastCh: "",
    last: null,
    used: 0,
    halt: false,
    cut: false,
    unreadable: 0,
  };
  const texts: string[] = [];
  for (const leaf of leaves) {
    if (ctx.halt || outOfTime(doc)) break;
    ctx.parts = [];
    ctx.lastCh = "";
    ctx.last = null;
    ctx.gs = freshGs();
    ctx.stack = [];
    const bytes = pageContent(doc, leaf.dict);
    if (bytes) runContent(ctx, bytes, leaf.res, 0);
    texts.push(ctx.parts.join(""));
  }

  if (!texts.some((t) => t.trim() !== "")) throw new Error(NO_TEXT);
  const body = texts.map((t, i) => `[Page ${i + 1}]\n${t.trim()}`).join("\n\n");

  const notes: string[] = [];
  if (ctx.cut) notes.push("Only the first part is included: the text is longer than 400,000 characters.");
  if (doc.timeUp) notes.push("Reading took more than 10 seconds, so only the pages read so far are included.");
  if (found.capped) notes.push("Only the first 2,000 pages are included.");
  if (ctx.unreadable) {
    notes.push("Some text could not be read, because its font does not say which letters its codes mean. That text is left out.");
  }
  if (doc.skipped) {
    notes.push("Some parts of the file were too large or in a format this reader does not know, so they were skipped.");
  }
  const empty = texts.filter((t) => t.trim() === "").length;
  if (empty) notes.push(empty === 1 ? "One page had no text." : `${empty} pages had no text.`);

  const result: PdfTextResult = { text: body, pages: leaves.length };
  if (notes.length) result.note = notes.join(" ");
  return result;
}
