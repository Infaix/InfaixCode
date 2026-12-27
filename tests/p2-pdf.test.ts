// The PDF text reader. Every PDF here is written by hand in memory, so each test shows the file it reads.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { deflateSync } from "node:zlib";
import { pdfText } from "../apps/engine/src/pdf.ts";

type Body = string | Buffer;

const FONT = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>";
const NO_TEXT = "This PDF has no text in it. It may be a scan: attach a picture of the page instead.";
const PROTECTED = "This PDF is protected. Open it, print it to a new PDF, and attach that one.";

// Writes "N 0 obj ... endobj" for each object, then a trailer that names the root and any extra keys.
function build(objs: Array<[number, Body]>, trailer = "/Root 1 0 R"): Buffer {
  const parts: Buffer[] = [Buffer.from("%PDF-1.4\n%\xe2\xe3\xcf\xd3\n", "latin1")];
  for (const [num, body] of objs) {
    parts.push(
      Buffer.from(`${num} 0 obj\n`, "latin1"),
      typeof body === "string" ? Buffer.from(body, "latin1") : body,
      Buffer.from("\nendobj\n", "latin1"),
    );
  }
  parts.push(Buffer.from(`trailer\n<< ${trailer} >>\nstartxref\n0\n%%EOF\n`, "latin1"));
  return Buffer.concat(parts);
}

// A stream object with a correct /Length.
function rawStream(dict: string, data: Buffer): Buffer {
  return Buffer.concat([
    Buffer.from(`<< ${dict} /Length ${data.length} >>\nstream\n`, "latin1"),
    data,
    Buffer.from("\nendstream", "latin1"),
  ]);
}

function plain(content: string): Buffer {
  return rawStream("", Buffer.from(content, "latin1"));
}

function flate(dict: string, content: string | Buffer): Buffer {
  const raw = typeof content === "string" ? Buffer.from(content, "latin1") : content;
  return rawStream(`/Filter /FlateDecode ${dict}`, deflateSync(raw));
}

// One page with Helvetica as F1 (object 4), the page content as object 5, and any extra objects.
function onePage(stream5: Buffer, extra: Array<[number, Body]> = [], pageRes = "/Font << /F1 4 0 R >>"): Buffer {
  return build([
    [1, "<< /Type /Catalog /Pages 2 0 R >>"],
    [2, `<< /Type /Pages /Kids [3 0 R] /Count 1 /Resources << ${pageRes} >> >>`],
    [3, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 5 0 R >>"],
    [4, FONT],
    [5, stream5],
    ...extra,
  ]);
}

describe("reading the text of a PDF", () => {
  it("reads plain Helvetica text in one line", () => {
    const r = pdfText(onePage(plain("BT /F1 12 Tf 72 712 Td (Hello world) Tj ET")));
    assert.equal(r.text, "[Page 1]\nHello world");
    assert.equal(r.pages, 1);
    assert.equal(r.note, undefined);
  });

  it("puts a space where a TJ number moves the text by more than 200 thousandths", () => {
    const r = pdfText(onePage(plain("BT /F1 12 Tf 72 700 Td [(Hel) -20 (lo) -300 (there)] TJ ET")));
    assert.equal(r.text, "[Page 1]\nHello there");
  });

  it("joins text on the same line and starts a new line when the height changes", () => {
    const r = pdfText(onePage(plain("BT /F1 12 Tf 72 700 Td (A) Tj (B) Tj 0 -14 Td (Second) Tj ET")));
    assert.equal(r.text, "[Page 1]\nAB\nSecond");
  });

  it("reads text from objects inside a compressed object stream", () => {
    const b2 = "<< /Type /Pages /Kids [3 0 R] /Count 1 >>";
    const b3 = "<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>";
    const b4 = FONT;
    const o3 = b2.length + 1;
    const o4 = o3 + b3.length + 1;
    const head = `2 0 3 ${o3} 4 ${o4} `;
    const stm = flate(`/Type /ObjStm /N 3 /First ${head.length}`, `${head}${b2}\n${b3}\n${b4}`);
    const r = pdfText(
      build([
        [1, "<< /Type /Catalog /Pages 2 0 R >>"],
        [5, flate("", "BT /F1 12 Tf 72 700 Td (Compressed words) Tj ET")],
        [6, stm],
      ]),
    );
    assert.equal(r.text, "[Page 1]\nCompressed words");
  });

  it("maps two byte codes through a ToUnicode CMap with both range forms", () => {
    const cmap = [
      "/CIDInit /ProcSet findresource begin",
      "begincmap",
      "1 begincodespacerange <0000> <FFFF> endcodespacerange",
      "2 beginbfchar",
      "<0001> <0048>",
      "<0002> <0069>",
      "endbfchar",
      "2 beginbfrange",
      "<0003> <0005> <0041>",
      "<0006> <0007> [<0058> <0059>]",
      "endbfrange",
      "endcmap",
    ].join("\n");
    const content =
      "BT /F1 12 Tf 72 700 Td <00010002> Tj ET " +
      "BT /F1 12 Tf 72 680 Td <000300040005> Tj <00060007> Tj ET";
    const r = pdfText(
      build([
        [1, "<< /Type /Catalog /Pages 2 0 R >>"],
        [2, "<< /Type /Pages /Kids [3 0 R] /Count 1 /Resources << /Font << /F1 4 0 R >> >> >>"],
        [3, "<< /Type /Page /Parent 2 0 R /Contents 5 0 R >>"],
        [4, "<< /Type /Font /Subtype /Type0 /BaseFont /Demo /Encoding /Identity-H /ToUnicode 6 0 R >>"],
        [5, plain(content)],
        [6, flate("", cmap)],
      ]),
    );
    assert.equal(r.text, "[Page 1]\nHi\nABCXY");
  });

  it("uses /Differences with common glyph names and ligatures", () => {
    const font =
      "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding " +
      "<< /Type /Encoding /Differences [65 /fi /fl /ffi /ffl /uni00E9] >> >>";
    const r = pdfText(onePage(plain("BT /F1 12 Tf 72 700 Td (ABCDE) Tj ET"), [[4, font]]));
    assert.equal(r.text, "[Page 1]\nfiflffifflé");
  });

  it("reads text drawn by a form XObject, in drawing order", () => {
    const form = rawStream(
      "/Type /XObject /Subtype /Form /BBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >>",
      Buffer.from("BT /F1 12 Tf 72 600 Td (Form words) Tj ET", "latin1"),
    );
    const content = "q 1 0 0 1 0 0 cm /X1 Do Q BT /F1 12 Tf 72 700 Td (Main words) Tj ET";
    const r = pdfText(onePage(plain(content), [[6, form]], "/Font << /F1 4 0 R >> /XObject << /X1 6 0 R >>"));
    assert.equal(r.text, "[Page 1]\nForm words\nMain words");
  });

  it("keeps page order through nested Kids and inherits resources from the top node", () => {
    const page = (n: number, text: string): Array<[number, Body]> => [
      [n, `<< /Type /Page /Parent 7 0 R /Contents ${n + 3} 0 R >>`],
      [n + 3, plain(`BT /F1 12 Tf 72 700 Td (${text}) Tj ET`)],
    ];
    const r = pdfText(
      build([
        [1, "<< /Type /Catalog /Pages 2 0 R >>"],
        [2, "<< /Type /Pages /Kids [7 0 R 8 0 R] /Count 3 /Resources << /Font << /F1 4 0 R >> >> >>"],
        [4, FONT],
        [7, "<< /Type /Pages /Parent 2 0 R /Kids [9 0 R 10 0 R] /Count 2 >>"],
        [8, "<< /Type /Pages /Parent 2 0 R /Kids [11 0 R] /Count 1 >>"],
        ...page(9, "Alpha"),
        ...page(10, "Bravo"),
        ...page(11, "Charlie"),
      ]),
    );
    assert.equal(r.pages, 3);
    assert.equal(r.text, "[Page 1]\nAlpha\n\n[Page 2]\nBravo\n\n[Page 3]\nCharlie");
  });

  it("does not loop on a Kids array that points back up the tree", () => {
    const self = build([
      [1, "<< /Type /Catalog /Pages 2 0 R >>"],
      [2, "<< /Type /Pages /Kids [3 0 R 2 0 R] /Count 1 /Resources << /Font << /F1 4 0 R >> >> >>"],
      [3, "<< /Type /Page /Parent 2 0 R /Contents 5 0 R >>"],
      [4, FONT],
      [5, plain("BT /F1 12 Tf 72 700 Td (Only once) Tj ET")],
    ]);
    const r = pdfText(self);
    assert.equal(r.pages, 1);
    assert.equal(r.text, "[Page 1]\nOnly once");

    const twoNodes = build([
      [1, "<< /Type /Catalog /Pages 2 0 R >>"],
      [2, "<< /Type /Pages /Kids [4 0 R 3 0 R] /Count 1 /Resources << /Font << /F1 6 0 R >> >> >>"],
      [3, "<< /Type /Page /Parent 2 0 R /Contents 5 0 R >>"],
      [4, "<< /Type /Pages /Kids [2 0 R 3 0 R] /Count 1 >>"],
      [5, plain("BT /F1 12 Tf 72 700 Td (Loop safe) Tj ET")],
      [6, FONT],
    ]);
    const r2 = pdfText(twoNodes);
    assert.equal(r2.pages, 1);
    assert.equal(r2.text, "[Page 1]\nLoop safe");
  });

  it("reads a stream whose /Length is wrong by searching for endstream", () => {
    const data = Buffer.from("BT /F1 12 Tf 72 700 Td (Short text) Tj ET", "latin1");
    const stream = Buffer.concat([Buffer.from("<< /Length 9999 >>\nstream\n", "latin1"), data, Buffer.from("\nendstream", "latin1")]);
    const r = pdfText(onePage(stream));
    assert.equal(r.text, "[Page 1]\nShort text");
  });

  it("reads a hex encoded content stream through ASCIIHexDecode", () => {
    const hex = Buffer.from("BT /F1 12 Tf 72 700 Td (Hex text) Tj ET", "latin1").toString("hex") + ">";
    const r = pdfText(onePage(rawStream("/Filter /ASCIIHexDecode", Buffer.from(hex, "latin1"))));
    assert.equal(r.text, "[Page 1]\nHex text");
  });

  it("lets a later definition of the same object number win", () => {
    const r = pdfText(
      build([
        [1, "<< /Type /Catalog /Pages 2 0 R >>"],
        [2, "<< /Type /Pages /Kids [3 0 R] /Count 1 /Resources << /Font << /F1 4 0 R >> >> >>"],
        [3, "<< /Type /Page /Parent 2 0 R /Contents 5 0 R >>"],
        [4, FONT],
        [5, plain("BT /F1 12 Tf 72 700 Td (Old text) Tj ET")],
        [5, plain("BT /F1 12 Tf 72 700 Td (New text) Tj ET")],
      ]),
    );
    assert.equal(r.text, "[Page 1]\nNew text");
  });

  it("refuses an encrypted file with the protected message", () => {
    const file = build(
      [
        [1, "<< /Type /Catalog /Pages 2 0 R >>"],
        [2, "<< /Type /Pages /Kids [] /Count 0 >>"],
        [6, "<< /Filter /Standard /V 1 >>"],
      ],
      "/Root 1 0 R /Encrypt 6 0 R",
    );
    assert.throws(() => pdfText(file), { message: PROTECTED });
  });

  it("says a scan has no text when the page is only a picture", () => {
    const image = rawStream(
      "/Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceGray /BitsPerComponent 8",
      Buffer.from([0]),
    );
    const file = onePage(plain("q 612 0 0 792 0 0 cm /Im1 Do Q"), [[6, image]], "/XObject << /Im1 6 0 R >>");
    assert.throws(() => pdfText(file), { message: NO_TEXT });
  });

  it("refuses a file that is not a PDF in plain words", () => {
    assert.throws(() => pdfText(Buffer.from("hello, this is a text file")), /not a PDF/);
  });

  it("returns an error and does not hang on garbage after a valid header", () => {
    let seed = 7;
    const junk = Buffer.alloc(20000);
    for (let i = 0; i < junk.length; i++) {
      seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
      junk[i] = seed & 255;
    }
    const file = Buffer.concat([
      Buffer.from("%PDF-1.4\n", "latin1"),
      junk,
      Buffer.from("\n5 0 obj << /Length 50 >> stream\nabc 1 0 obj << /Type /Page", "latin1"),
    ]);
    const start = Date.now();
    assert.throws(() => pdfText(file), (e: Error) => /no text|not a PDF|protected/.test(e.message));
    assert.ok(Date.now() - start < 10000);
  });

  it("skips a deflate bomb and still reads the rest of the file", () => {
    const bomb = deflateSync(Buffer.alloc(30 * 1024 * 1024));
    const file = build([
      [1, "<< /Type /Catalog /Pages 2 0 R >>"],
      [2, "<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 /Resources << /Font << /F1 7 0 R >> >> >>"],
      [3, "<< /Type /Page /Parent 2 0 R /Contents 5 0 R >>"],
      [4, "<< /Type /Page /Parent 2 0 R /Contents 6 0 R >>"],
      [5, plain("BT /F1 12 Tf 72 700 Td (Visible text) Tj ET")],
      [6, rawStream("/Filter /FlateDecode", bomb)],
      [7, FONT],
    ]);
    const start = Date.now();
    const r = pdfText(file);
    assert.ok(Date.now() - start < 10000);
    assert.equal(r.pages, 2);
    assert.match(r.text, /\[Page 1\]\nVisible text/);
    assert.match(r.note ?? "", /skipped/);
  });

  it("reads a 5 MB content stream in under 3 seconds and says when it is cut short", () => {
    const line = "BT /F1 12 Tf 72 700 Td (Line) Tj ET\n";
    const content = Buffer.from(line.repeat(Math.ceil((5 * 1024 * 1024) / line.length)), "latin1");
    const file = onePage(plain(content.toString("latin1")));
    const start = Date.now();
    const r = pdfText(file);
    const ms = Date.now() - start;
    assert.ok(ms < 3000, `took ${ms} ms`);
    assert.match(r.text, /^\[Page 1\]\nLine/);
    assert.match(r.note ?? "", /400,000/);
  });
});
