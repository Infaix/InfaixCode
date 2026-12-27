import { Zip } from "#platform";

// Turns Office and OpenDocument files into plain text for the AI model. The files are
// zip packages of XML, read in memory. Every limit below stops a hostile file from
// using unlimited time or memory.

/** The most text kept from one file, in characters. */
const LIMIT = 400_000;
/** The largest single XML part read out of a file. */
const MAX_PART = 20 * 1024 * 1024;
/** The most XML read from one file in all, so many large parts cannot take unlimited time. */
const MAX_READ = 100 * 1024 * 1024;
/** The most sheets or slides kept from one file. */
const MAX_SHEETS = 300;
/** The most columns kept from one row. */
const MAX_COLUMNS = 200;
/** The most Excel itself puts in a cell. */
const MAX_CELL = 32_767;
/** How deep open tags may nest before deeper ones are ignored, so broken XML cannot use up memory. */
const MAX_NEST = 200;
/** The first bytes of an old binary Office file. A password protected Office file starts the same way. */
const OLE_HEADER = Buffer.from([0xd0, 0xcf, 0x11, 0xe0]);

type Kind = "docx" | "xlsx" | "pptx" | "odt" | "ods" | "odp";
const KINDS: Kind[] = ["docx", "xlsx", "pptx", "odt", "ods", "odp"];

type Token = { kind: "start"; name: string; attrs: string } | { kind: "end"; name: string } | { kind: "text"; text: string };

const ENTITIES = new Map([
  ["lt", "<"],
  ["gt", ">"],
  ["amp", "&"],
  ["quot", '"'],
  ["apos", "'"],
]);

/** The text an Office file is turned into, with the notes that go with it. */
export function officeText(name: string, data: Buffer): { text: string; note?: string } {
  const kind = kindOf(name);
  if (!kind) throw new Error(unsupportedMessage(name));
  if (data.length >= 4 && data.subarray(0, 4).equals(OLE_HEADER)) {
    throw new Error("This file is password protected or is an older Office format. Remove the password, or save it as .docx, .xlsx or .pptx first.");
  }
  const pkg = new Package(data);
  const out = new Output();
  const notes = readFile(kind, pkg, out);
  if (out.content === 0) throw new Error("There is no text in this file.");
  if (out.truncated) notes.push("Only the first part of this file is included, because the text is very long.");
  const text = out.text();
  return notes.length > 0 ? { text, note: notes.join(" ") } : { text };
}

function kindOf(name: string): Kind | undefined {
  const lower = name.toLowerCase();
  return KINDS.find((kind) => lower.endsWith("." + kind));
}

function unsupportedMessage(name: string): string {
  const lower = name.toLowerCase();
  if (lower.endsWith(".doc")) return "This is an older Word file. Save it as .docx first.";
  if (lower.endsWith(".xls")) return "This is an older Excel file. Save it as .xlsx first.";
  if (lower.endsWith(".ppt")) return "This is an older PowerPoint file. Save it as .pptx first.";
  return "This file type cannot be read yet. Save it as .docx, .xlsx or .pptx first.";
}

function readFile(kind: Kind, pkg: Package, out: Output): string[] {
  switch (kind) {
    case "docx":
      return docxFile(pkg, out);
    case "xlsx":
      return xlsxFile(pkg, out);
    case "pptx":
      return pptxFile(pkg, out);
    default:
      return odfFile(pkg, out, kind);
  }
}

// ---------------------------------------------------------------- XML reading

/**
 * Walks the tags and text of one XML string, in order. Names lose their prefix, so
 * "w:p" and "a:p" both come out as "p". Each step moves forward with indexOf, so the
 * walk takes time in proportion to the file, even when the XML is broken.
 */
function* tokens(xml: string): Generator<Token> {
  const end = xml.length;
  let at = 0;
  while (at < end) {
    const open = xml.indexOf("<", at);
    if (open < 0) {
      yield { kind: "text", text: decode(xml.slice(at)) };
      return;
    }
    if (open > at) yield { kind: "text", text: decode(xml.slice(at, open)) };
    if (xml.startsWith("<!--", open)) {
      at = after(xml, "-->", open + 4);
    } else if (xml.startsWith("<![CDATA[", open)) {
      // CDATA is plain text already, so it is not decoded again.
      const close = xml.indexOf("]]>", open + 9);
      yield { kind: "text", text: xml.slice(open + 9, close < 0 ? end : close) };
      at = close < 0 ? end : close + 3;
    } else if (xml.startsWith("<!", open) || xml.startsWith("<?", open)) {
      at = skipDeclaration(xml, open);
    } else {
      const stop = tagEnd(xml, open);
      if (stop < 0) return; // an unclosed tag at the very end of the file
      at = stop + 1;
      yield* tagTokens(xml.slice(open + 1, stop));
    }
  }
}

function* tagTokens(body: string): Generator<Token> {
  if (body.charAt(0) === "/") {
    yield { kind: "end", name: localName(body.slice(1).trim()) };
    return;
  }
  const selfClosing = body.endsWith("/");
  const content = selfClosing ? body.slice(0, -1) : body;
  const space = content.search(/\s/);
  const name = localName(space < 0 ? content : content.slice(0, space));
  yield { kind: "start", name, attrs: space < 0 ? "" : content.slice(space) };
  if (selfClosing) yield { kind: "end", name };
}

function localName(name: string): string {
  const colon = name.indexOf(":");
  return colon < 0 ? name : name.slice(colon + 1);
}

/** Where a tag ends. A ">" inside a quoted attribute value does not end it, as in ODF formulas. */
function tagEnd(xml: string, open: number): number {
  let quote = 0;
  for (let i = open + 1; i < xml.length; i++) {
    const code = xml.charCodeAt(i);
    if (quote) {
      if (code === quote) quote = 0;
    } else if (code === 34 || code === 39) {
      quote = code;
    } else if (code === 62) {
      return i;
    }
  }
  return -1;
}

/** Skips a DOCTYPE, processing instruction or other declaration. */
function skipDeclaration(xml: string, open: number): number {
  const gt = xml.indexOf(">", open);
  if (gt < 0) return xml.length;
  // Only look for "[" before the ">", so this stays quick on files with many declarations.
  const bracket = xml.slice(open, gt).indexOf("[");
  if (bracket < 0) return gt + 1;
  // A DOCTYPE can hold its own declarations in [ ... ], and those may contain ">" characters.
  const close = xml.indexOf("]", open + bracket);
  return close < 0 ? xml.length : after(xml, ">", close);
}

function after(xml: string, marker: string, from: number): number {
  const at = xml.indexOf(marker, from);
  return at < 0 ? xml.length : at + marker.length;
}

/** Turns the entities and character references of XML text into their characters. */
function decode(text: string): string {
  if (text.indexOf("&") < 0) return text;
  return text.replace(/&(#x[0-9a-fA-F]{1,6}|#[0-9]{1,7}|[a-zA-Z]{2,6});/g, (whole: string, body: string) => {
    if (body[0] === "#") {
      const code = body[1] === "x" ? Number.parseInt(body.slice(2), 16) : Number.parseInt(body.slice(1), 10);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    return ENTITIES.get(body) ?? whole;
  });
}

/** The value of one attribute, or undefined. `attrs` is the text after the tag name, starting with a space. */
function attr(attrs: string, name: string): string | undefined {
  const key = name + "=";
  let at = attrs.indexOf(key);
  while (at > 0 && !/\s/.test(attrs.charAt(at - 1))) at = attrs.indexOf(key, at + 1);
  if (at < 0) return undefined;
  const quote = attrs.charAt(at + key.length);
  if (quote !== '"' && quote !== "'") return undefined;
  const close = attrs.indexOf(quote, at + key.length + 1);
  if (close < 0) return undefined;
  return decode(attrs.slice(at + key.length + 1, close));
}

/** Relationships of one .rels part, by their Id. */
type Rel = { target: string; type: string; external: boolean };

function relationships(xml: string | undefined): Map<string, Rel> {
  const map = new Map<string, Rel>();
  if (xml === undefined) return map;
  for (const token of tokens(xml)) {
    if (token.kind !== "start" || token.name !== "Relationship") continue;
    const id = attr(token.attrs, "Id");
    const target = attr(token.attrs, "Target");
    if (id === undefined || target === undefined) continue;
    map.set(id, { target, type: attr(token.attrs, "Type") ?? "", external: attr(token.attrs, "TargetMode") === "External" });
  }
  return map;
}

/**
 * The part a relationship points to, as a name inside the zip. A target that climbs out
 * of the package with ".." gives nothing, so it can never be read.
 */
function partPath(base: string, target: string): string | undefined {
  const parts = target.startsWith("/") ? [] : base.split("/").filter(Boolean);
  for (const segment of target.replace(/\\/g, "/").split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (parts.length === 0) return undefined;
      parts.pop();
    } else {
      parts.push(segment);
    }
  }
  return parts.length > 0 ? parts.join("/") : undefined;
}

function relPath(base: string, rels: Map<string, Rel>, id: string | undefined): string | undefined {
  const rel = id === undefined ? undefined : rels.get(id);
  return rel && !rel.external ? partPath(base, rel.target) : undefined;
}

// ---------------------------------------------------------------- package and output

/** The XML parts of one file, read with the size limits. */
class Package {
  private zip: Zip;
  private budget = MAX_READ;

  constructor(data: Buffer) {
    this.zip = openZip(data);
  }

  /** The text of one part, or undefined when the file does not have it. */
  xml(name: string): string | undefined {
    let bytes: Buffer | undefined;
    try {
      bytes = this.zip.read(name, MAX_PART);
    } catch {
      throw new Error("This file has a part that is too large or damaged to read, so it cannot be opened.");
    }
    if (!bytes) return undefined;
    this.budget -= bytes.length;
    if (this.budget < 0) throw new Error("This file holds too much text to read safely. Split it into smaller files.");
    return bytes.toString("utf8");
  }
}

function openZip(data: Buffer): Zip {
  try {
    return new Zip(data);
  } catch {
    throw new Error("This Office file is damaged, so it cannot be opened.");
  }
}

/** Collects the text lines, and stops once the limit is reached. */
class Output {
  private parts: string[] = [];
  private size = 0;
  private pending = "";
  private stopped = false;
  /** Whether text was cut off at the limit. */
  truncated = false;
  /** Lines of real content. Headings do not count, so a file with only headings has no text. */
  content = 0;

  /** True once the limit is reached, so the readers stop early. */
  get full(): boolean {
    return this.stopped;
  }

  /** A heading. It is written only when a line follows it, so an empty sheet or slide leaves no trace. */
  label(text: string): void {
    this.pending = text;
  }

  line(text: string): void {
    if (!text) return;
    if (this.stopped) {
      this.truncated = true;
      return;
    }
    const head = this.pending ? this.pending + "\n" : "";
    this.pending = "";
    this.content++;
    this.add(head + text + "\n");
  }

  text(): string {
    return this.parts.join("").trimEnd();
  }

  private add(block: string): void {
    const room = LIMIT - this.size;
    if (block.length < room) {
      this.parts.push(block);
      this.size += block.length;
      return;
    }
    // The text reaches the limit, so it is cut there and reading stops.
    let cut = room;
    if (cut > 0 && isHighSurrogate(block.charCodeAt(cut - 1))) cut--;
    this.parts.push(block.slice(0, cut));
    this.size += cut;
    this.stopped = true;
    this.truncated = true;
  }
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

/** A stack of open elements. It stops growing at MAX_NEST, so broken XML cannot use up memory. */
class Nest<T> {
  private items: T[] = [];
  private dropped = 0;

  open(make: () => T): void {
    if (this.items.length >= MAX_NEST) {
      this.dropped++;
      return;
    }
    this.items.push(make());
  }

  close(): T | undefined {
    if (this.dropped > 0) {
      this.dropped--;
      return undefined;
    }
    return this.items.pop();
  }

  top(): T | undefined {
    return this.items[this.items.length - 1];
  }

  /** Everything still open, outermost first. Used at the end of broken XML so its text is not lost. */
  drain(): T[] {
    const all = this.items;
    this.items = [];
    this.dropped = 0;
    return all;
  }
}

/** One line of text: tabs and line breaks become spaces, so a cell cannot split a row. */
function clean(text: string): string {
  return text.replace(/[\t\r\n]+/g, " ").trim();
}

/** Drops empty cells at the end of a row. Returns the line, or undefined when the row is empty. */
function rowLine(cells: string[], separator: string): string | undefined {
  while (cells.length > 0 && !cells[cells.length - 1]) cells.pop();
  return cells.some(Boolean) ? cells.join(separator) : undefined;
}

/** A section with its heading, its lines and its speaker notes. */
function writeSection(out: Output, head: string, lines: string[], speaker: string[]): void {
  if (lines.length === 0 && speaker.length === 0) return;
  out.label(head);
  for (const line of lines) out.line(line);
  if (speaker.length === 0) return;
  out.label(lines.length === 0 ? `${head}\nNotes:` : "Notes:");
  for (const line of speaker) out.line(line);
}

// ---------------------------------------------------------------- Word

function docxFile(pkg: Package, out: Output): string[] {
  const body = pkg.xml("word/document.xml");
  if (body === undefined) throw new Error("This Word file has no document inside. It may be damaged.");
  docxWalk(body, out);
  const footnotes = pkg.xml("word/footnotes.xml");
  if (footnotes !== undefined) {
    out.label("Footnotes:");
    docxWalk(footnotes, out);
  }
  return [];
}

type WordPara = { text: string; heading: string; list: boolean };

function docxWalk(xml: string, out: Output): void {
  const paras = new Nest<WordPara>();
  const rows = new Nest<{ cells: string[] }>();
  const cells = new Nest<{ parts: string[] }>();
  let inText = false;
  let deleted = 0;
  let fallback = 0;
  let props = 0;
  // A line goes into the table cell being read, or straight into the output.
  const emit = (text: string): void => {
    const cell = cells.top();
    if (cell) cell.parts.push(text);
    else out.line(text);
  };
  for (const token of tokens(xml)) {
    if (out.full) return;
    if (token.kind === "text") {
      const para = paras.top();
      if (para && inText && deleted === 0 && fallback === 0) para.text += token.text;
    } else if (token.kind === "start") {
      const para = paras.top();
      switch (token.name) {
        case "p":
          paras.open(() => ({ text: "", heading: "", list: false }));
          break;
        case "t":
          inText = true;
          break;
        case "pPr":
          props++;
          break;
        // Tab stops and other settings inside pPr are not text.
        case "tab":
          if (para && props === 0) para.text += "\t";
          break;
        case "br":
          if (para && props === 0) para.text += "\n";
          break;
        case "pStyle":
          if (para) para.heading = headingOf(attr(token.attrs, "w:val"));
          break;
        case "numPr":
          if (para) para.list = true;
          break;
        case "tr":
          rows.open(() => ({ cells: [] }));
          break;
        case "tc":
          cells.open(() => ({ parts: [] }));
          break;
        case "del":
          deleted++;
          break;
        case "Fallback":
          fallback++;
          break;
      }
    } else {
      switch (token.name) {
        case "p": {
          const para = paras.close();
          if (para) {
            const body = para.text.trim();
            const prefix = cells.top() ? "" : para.heading || (para.list ? "- " : "");
            if (body) emit(prefix + body);
          }
          break;
        }
        case "pPr":
          if (props > 0) props--;
          break;
        case "t":
          inText = false;
          break;
        case "tc": {
          const cell = cells.close();
          const row = rows.top();
          if (cell && row && row.cells.length < MAX_COLUMNS) row.cells.push(clean(cell.parts.join(" ")));
          break;
        }
        case "tr": {
          const row = rows.close();
          const line = row ? rowLine(row.cells, " | ") : undefined;
          if (line) emit(line);
          break;
        }
        case "del":
          if (deleted > 0) deleted--;
          break;
        case "Fallback":
          if (fallback > 0) fallback--;
          break;
      }
    }
  }
  // Paragraphs left open by broken XML still hold their text.
  for (const para of paras.drain()) {
    const body = para.text.trim();
    if (body) out.line((para.heading || (para.list ? "- " : "")) + body);
  }
}

function headingOf(style: string | undefined): string {
  if (style === "Title") return "# ";
  const level = style ? /^Heading([1-6])$/.exec(style) : null;
  return level ? "#".repeat(Number(level[1])) + " " : "";
}

// ---------------------------------------------------------------- Excel

type SheetCell = { ref: string | undefined; type: string; style: string; value: string; reading: boolean };

function xlsxFile(pkg: Package, out: Output): string[] {
  const notes: string[] = [];
  const book = pkg.xml("xl/workbook.xml");
  if (book === undefined) throw new Error("This Excel file has no workbook inside. It may be damaged.");
  const rels = relationships(pkg.xml("xl/_rels/workbook.xml.rels"));
  const strings = sharedStrings(pkg.xml("xl/sharedStrings.xml"));
  const dates = dateStyles(pkg.xml("xl/styles.xml"));
  let shown = 0;
  // Files from old Macs count their days from 1904.
  const from1904 = /<(?:\w+:)?workbookPr\b[^>]{0,500}\bdate1904="(?:1|true)"/.test(book.slice(0, 20_000));
  for (const sheet of sheetRefs(book)) {
    if (shown >= MAX_SHEETS) {
      notes.push(`Only the first ${MAX_SHEETS} sheets are included.`);
      break;
    }
    const path = relPath("xl", rels, sheet.rid);
    const xml = path === undefined ? undefined : pkg.xml(path);
    if (xml === undefined) continue;
    shown++;
    out.label(`## ${sheet.name}`);
    sheetRows(xml, strings, dates, from1904, out);
    if (out.full) break;
  }
  return notes;
}

function sheetRefs(book: string): { name: string; rid: string | undefined }[] {
  const sheets: { name: string; rid: string | undefined }[] = [];
  for (const token of tokens(book)) {
    if (token.kind === "start" && token.name === "sheet") {
      sheets.push({ name: attr(token.attrs, "name") ?? "Sheet", rid: attr(token.attrs, "r:id") });
    }
  }
  return sheets;
}

/** A date is stored as the number of days since the end of 1899, and the time as a part of a day. */
export function excelDate(value: string, from1904 = false): string {
  const days = Number(value) + (from1904 ? 1462 : 0);
  // Before March 1900 Excel counts a day that never was. Nobody's plans are that old.
  if (!Number.isFinite(days) || days < 0 || days > 2_958_466) return value;
  const text = new Date(Math.round((days - 25_569) * 1440) * 60_000).toISOString();
  if (days < 1) return text.slice(11, 16);
  return Number.isInteger(days) ? text.slice(0, 10) : `${text.slice(0, 10)} ${text.slice(11, 16)}`;
}

/** The sheet's rows as tab separated lines. */
function sheetRows(xml: string, strings: string[], dates: Set<string>, from1904: boolean, out: Output): void {
  let row: string[] | undefined;
  let cell: SheetCell | undefined;
  for (const token of tokens(xml)) {
    if (out.full) break;
    if (token.kind === "text") {
      if (cell && cell.reading) cell.value += token.text;
    } else if (token.kind === "start") {
      if (token.name === "row") {
        row = [];
      } else if (token.name === "c") {
        cell = {
          ref: attr(token.attrs, "r"),
          type: attr(token.attrs, "t") ?? "n",
          style: attr(token.attrs, "s") ?? "0",
          value: "",
          reading: false,
        };
      } else if ((token.name === "v" || token.name === "t") && cell) {
        cell.reading = true;
      }
    } else if (token.name === "v" || token.name === "t") {
      if (cell) cell.reading = false;
    } else if (token.name === "c") {
      if (cell && row) {
        const column = columnIndex(cell.ref, row.length);
        const date = cell.type === "n" && cell.value.trim() !== "" && dates.has(cell.style);
        if (column < MAX_COLUMNS) row[column] = date ? excelDate(cell.value.trim(), from1904) : cellText(cell, strings);
      }
      cell = undefined;
    } else if (token.name === "row") {
      if (row) {
        const line = rowLine(row.map(clean), "\t");
        if (line) out.line(line);
      }
      row = undefined;
    }
  }
}

/** The column number of a cell reference such as "C5", counted from 0. */
function columnIndex(ref: string | undefined, fallback: number): number {
  if (!ref) return fallback;
  let column = 0;
  let letters = 0;
  for (let i = 0; i < ref.length; i++) {
    const code = ref.charCodeAt(i) | 32; // lower case, so both cases give the same letter
    if (code < 97 || code > 122) break;
    column = Math.min(column * 26 + (code - 96), 1e9);
    letters++;
  }
  return letters === 0 ? fallback : column - 1;
}

function cellText(cell: SheetCell, strings: string[]): string {
  const value = cell.value.trim();
  if (cell.type === "s") {
    const index = Number(value);
    return Number.isInteger(index) && index >= 0 && index < strings.length ? strings[index] : "";
  }
  if (cell.type === "b") return value === "1" ? "TRUE" : value === "0" ? "FALSE" : "";
  return value;
}

/** The shared strings table. Phonetic runs (rPh) are left out. */
function sharedStrings(xml: string | undefined): string[] {
  const list: string[] = [];
  if (xml === undefined) return list;
  let current: string[] | undefined;
  let phonetic = 0;
  let reading = false;
  for (const token of tokens(xml)) {
    if (token.kind === "text") {
      if (current && reading && phonetic === 0) current.push(token.text);
    } else if (token.kind === "start") {
      if (token.name === "si") current = [];
      else if (token.name === "rPh") phonetic++;
      else if (token.name === "t") reading = true;
    } else if (token.name === "t") {
      reading = false;
    } else if (token.name === "rPh") {
      if (phonetic > 0) phonetic--;
    } else if (token.name === "si") {
      if (current) list.push(current.join(""));
      current = undefined;
    }
  }
  return list;
}

/** The style numbers (cellXfs index) whose number format is a date or time. */
function dateStyles(xml: string | undefined): Set<string> {
  const dates = new Set<string>();
  const formats = new Map<string, string>();
  if (xml === undefined) return dates;
  let inStyles = false;
  let index = 0;
  for (const token of tokens(xml)) {
    if (token.kind === "start") {
      if (token.name === "numFmt") {
        formats.set(attr(token.attrs, "numFmtId") ?? "", attr(token.attrs, "formatCode") ?? "");
      } else if (token.name === "cellXfs") {
        inStyles = true;
      } else if (token.name === "xf" && inStyles) {
        if (isDateFormat(attr(token.attrs, "numFmtId") ?? "0", formats)) dates.add(String(index));
        index++;
      }
    } else if (token.name === "cellXfs") {
      inStyles = false;
    }
  }
  return dates;
}

function isDateFormat(id: string, formats: Map<string, string>): boolean {
  const number = Number(id);
  if (number >= 14 && number <= 22) return true;
  const code = formats.get(id);
  if (!code) return false;
  // Quoted text, escaped characters and [colour] or [time] blocks do not count as date letters.
  return /[ymd]/i.test(code.replace(/\[[^\]]*\]|"[^"]*"|\\./g, ""));
}

// ---------------------------------------------------------------- PowerPoint

function pptxFile(pkg: Package, out: Output): string[] {
  const notes: string[] = [];
  const deck = pkg.xml("ppt/presentation.xml");
  if (deck === undefined) throw new Error("This PowerPoint file has no presentation inside. It may be damaged.");
  const rels = relationships(pkg.xml("ppt/_rels/presentation.xml.rels"));
  let shown = 0;
  for (const id of slideIds(deck)) {
    if (shown >= MAX_SHEETS) {
      notes.push(`Only the first ${MAX_SHEETS} slides are included.`);
      break;
    }
    const path = relPath("ppt", rels, id);
    const xml = path === undefined ? undefined : pkg.xml(path);
    if (path === undefined || xml === undefined) continue;
    shown++;
    writeSection(out, `## Slide ${shown}`, drawingParagraphs(xml, false), speakerNotes(pkg, path));
    if (out.full) break;
  }
  return notes;
}

function slideIds(deck: string): string[] {
  const ids: string[] = [];
  for (const token of tokens(deck)) {
    if (token.kind !== "start" || token.name !== "sldId") continue;
    const id = attr(token.attrs, "r:id");
    if (id !== undefined) ids.push(id);
  }
  return ids;
}

/** The speaker notes of a slide, found through its notesSlide relationship. */
function speakerNotes(pkg: Package, slidePath: string): string[] {
  const cut = slidePath.lastIndexOf("/");
  const dir = slidePath.slice(0, cut);
  const rels = relationships(pkg.xml(`${dir}/_rels/${slidePath.slice(cut + 1)}.rels`));
  for (const rel of rels.values()) {
    if (!rel.type.endsWith("/notesSlide") || rel.external) continue;
    const path = partPath(dir, rel.target);
    const xml = path === undefined ? undefined : pkg.xml(path);
    if (xml !== undefined) return drawingParagraphs(xml, true);
  }
  return [];
}

/** The paragraphs of a slide or notes page, one line each. Field codes such as slide numbers are left out when asked. */
function drawingParagraphs(xml: string, skipFields: boolean): string[] {
  const lines: string[] = [];
  let para = "";
  let open = false;
  let inText = false;
  let fields = 0;
  for (const token of tokens(xml)) {
    if (token.kind === "text") {
      if (open && inText && !(skipFields && fields > 0)) para += token.text;
    } else if (token.kind === "start") {
      if (token.name === "p") {
        open = true;
        para = "";
      } else if (token.name === "t") {
        inText = true;
      } else if (token.name === "fld") {
        fields++;
      } else if (token.name === "br" && open && !(skipFields && fields > 0)) {
        para += "\n";
      }
    } else if (token.name === "t") {
      inText = false;
    } else if (token.name === "fld") {
      if (fields > 0) fields--;
    } else if (token.name === "p" && open) {
      open = false;
      const text = para.trim();
      if (text) lines.push(text);
    }
  }
  return lines;
}

// ---------------------------------------------------------------- OpenDocument

function odfFile(pkg: Package, out: Output, kind: "odt" | "ods" | "odp"): string[] {
  const xml = pkg.xml("content.xml");
  if (xml === undefined) throw new Error("This file has no content inside. It may be damaged.");
  const notes: string[] = [];
  odfWalk(xml, out, kind, notes);
  return notes;
}

type OdfPara = { text: string; level: number };
type OdfRow = { cells: string[]; repeat: number };
type OdfCell = { size: number; parts: string[]; repeat: number };
type OdfPage = { lines: string[]; notes: string[] };

/**
 * Reads content.xml. Text documents give headings and paragraphs, spreadsheets give one
 * "## sheet" block of tab separated rows per table, and presentations give one
 * "## Slide" block per page. Deleted and commented text is left out.
 */
function odfWalk(xml: string, out: Output, kind: "odt" | "ods" | "odp", notes: string[]): void {
  const paras = new Nest<OdfPara>();
  const rows = new Nest<OdfRow>();
  const cells = new Nest<OdfCell>();
  const separator = kind === "ods" ? "\t" : " | ";
  let page: OdfPage | undefined;
  let pages = 0;
  let sheets = 0;
  let tables = 0;
  let notesDepth = 0;
  let hidden = 0;
  let live = true;
  const add = (text: string): void => {
    const para = paras.top();
    if (para && hidden === 0) para.text += text;
  };
  const emit = (text: string): void => {
    if (!text) return;
    const cell = cells.top();
    if (cell) {
      // Repeated rows of a table inside a cell would grow without an end.
      if (cell.size < MAX_CELL) cell.parts.push(text.slice(0, MAX_CELL - cell.size));
      cell.size += text.length;
    } else if (!live) return;
    else if (page) (notesDepth > 0 ? page.notes : page.lines).push(text);
    else out.line(text);
  };
  const finish = (para: OdfPara): void => {
    const body = para.text.trim();
    if (body) emit(para.level > 0 ? "#".repeat(para.level) + " " + body : body);
  };
  for (const token of tokens(xml)) {
    if (out.full) return;
    if (token.kind === "text") {
      add(token.text);
    } else if (token.kind === "start") {
      switch (token.name) {
        case "p":
          paras.open(() => ({ text: "", level: 0 }));
          break;
        case "h":
          paras.open(() => ({ text: "", level: headingLevel(attr(token.attrs, "text:outline-level")) }));
          break;
        case "s":
          add(" ".repeat(spaceCount(attr(token.attrs, "text:c"))));
          break;
        case "tab":
          add("\t");
          break;
        case "line-break":
          add("\n");
          break;
        case "table":
          if (tables === 0 && kind === "ods") {
            sheets++;
            live = sheets <= MAX_SHEETS;
            if (live) out.label(`## ${attr(token.attrs, "table:name") ?? "Sheet"}`);
            else if (sheets === MAX_SHEETS + 1) notes.push(`Only the first ${MAX_SHEETS} sheets are included.`);
          }
          tables++;
          break;
        case "table-row":
          rows.open(() => ({ cells: [], repeat: repeatOf(attr(token.attrs, "table:number-rows-repeated")) }));
          break;
        case "table-cell":
        case "covered-table-cell":
          cells.open(() => ({ parts: [], size: 0, repeat: repeatOf(attr(token.attrs, "table:number-columns-repeated")) }));
          break;
        case "page":
          if (kind === "odp") {
            pages++;
            live = pages <= MAX_SHEETS;
            if (pages === MAX_SHEETS + 1) notes.push(`Only the first ${MAX_SHEETS} slides are included.`);
            page = { lines: [], notes: [] };
          }
          break;
        case "notes":
          notesDepth++;
          break;
        case "deletion":
        case "annotation":
          hidden++;
          break;
      }
    } else {
      switch (token.name) {
        case "p":
        case "h": {
          const para = paras.close();
          if (para) finish(para);
          break;
        }
        case "table-cell":
        case "covered-table-cell": {
          const cell = cells.close();
          const row = rows.top();
          if (cell && row) addCell(row, cell);
          break;
        }
        case "table-row": {
          const row = rows.close();
          const line = row ? rowLine(row.cells, separator) : undefined;
          if (line) for (let i = 0; i < Math.min(row?.repeat ?? 1, 1000); i++) emit(line);
          break;
        }
        case "table":
          if (tables > 0) tables--;
          break;
        case "page":
          if (page && live) writeSection(out, `## Slide ${pages}`, page.lines, page.notes);
          page = undefined;
          break;
        case "notes":
          if (notesDepth > 0) notesDepth--;
          break;
        case "deletion":
        case "annotation":
          if (hidden > 0) hidden--;
          break;
      }
    }
  }
  for (const para of paras.drain()) finish(para);
}

/** A cell's text, repeated for the columns it covers. Repeats past the column limit are dropped. */
function addCell(row: OdfRow, cell: OdfCell): void {
  const text = clean(cell.parts.join(" "));
  for (let i = 0; i < cell.repeat && row.cells.length < MAX_COLUMNS; i++) row.cells.push(text);
}

function headingLevel(value: string | undefined): number {
  const level = Number.parseInt(value ?? "", 10);
  return level > 0 ? Math.min(level, 6) : 1;
}

function spaceCount(value: string | undefined): number {
  const count = Number.parseInt(value ?? "1", 10);
  return count > 0 ? Math.min(count, 1000) : 1;
}

function repeatOf(value: string | undefined): number {
  const count = Number.parseInt(value ?? "1", 10);
  return count > 1 ? count : 1;
}
