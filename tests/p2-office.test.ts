import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { deflateRawSync } from "node:zlib";
import { takeAttachment } from "../apps/engine/src/attach.ts";
import { excelDate, officeText } from "../apps/engine/src/office.ts";

/** A small zip file, the way GitHub makes them: one folder with everything in it. */
function zip(files: Record<string, string>): Buffer {
  const parts: Buffer[] = [];
  const list: Buffer[] = [];
  let at = 0;
  for (const [name, text] of Object.entries(files)) {
    const raw = Buffer.from(text);
    const packed = deflateRawSync(raw);
    const title = Buffer.from(name);
    const head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50, 0);
    head.writeUInt16LE(8, 8);
    head.writeUInt32LE(packed.length, 18);
    head.writeUInt32LE(raw.length, 22);
    head.writeUInt16LE(title.length, 26);
    const row = Buffer.alloc(46);
    row.writeUInt32LE(0x02014b50, 0);
    row.writeUInt16LE(8, 10);
    row.writeUInt32LE(packed.length, 20);
    row.writeUInt32LE(raw.length, 24);
    row.writeUInt16LE(title.length, 28);
    row.writeUInt32LE(at, 42);
    parts.push(head, title, packed);
    list.push(row, title);
    at += 30 + title.length + packed.length;
  }
  const size = list.reduce((sum, part) => sum + part.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(size, 12);
  end.writeUInt32LE(at, 16);
  return Buffer.concat([...parts, ...list, end]);
}

const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';

function docx(body: string, extra: Record<string, string> = {}): Buffer {
  return zip({ "word/document.xml": `${XML}<w:document ${W}><w:body>${body}</w:body></w:document>`, ...extra });
}

function para(text: string): string {
  return `<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`;
}

const ODF_NS =
  'xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" ' +
  'xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" ' +
  'xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" ' +
  'xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" ' +
  'xmlns:presentation="urn:oasis:names:tc:opendocument:xmlns:presentation:1.0"';

describe("a file made to hurt", () => {
  it("cannot fill the memory with repeated rows inside a cell, and reading is done in a program of its own", async () => {
    const row = '<table:table-row table:number-rows-repeated="1000"><table:table-cell><text:p>aaaaaaaaaa</text:p></table:table-cell></table:table-row>';
    const xml = `<office:document-content><office:body><office:spreadsheet><table:table table:name="A"><table:table-row><table:table-cell><table:table>${row.repeat(50_000)}</table:table></table:table-cell></table:table-row></table:table></office:spreadsheet></office:body></office:document-content>`;
    const from = performance.now();
    const answer = await takeAttachment({ name: "x.ods", data: zip({ "content.xml": xml }).toString("base64") });
    assert.ok(answer.kind === "text" && answer.text.length < 100_000, "a cell holds no more than Excel allows");
    assert.ok(performance.now() - from < 20_000);
    await assert.rejects(takeAttachment({ name: "x.docx", data: Buffer.from("not a zip").toString("base64") }), /x\.docx/);
  });
});

describe("officeText", () => {
  it("reads Word headings, lists, tables, tabs and line breaks", () => {
    const body = [
      '<w:p><w:pPr><w:pStyle w:val="Title"/></w:pPr><w:r><w:t>Report</w:t></w:r></w:p>',
      '<w:p><w:pPr><w:pStyle w:val="Heading2"/></w:pPr><w:r><w:t>Part</w:t></w:r></w:p>',
      '<w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>First item</w:t></w:r></w:p>',
      '<w:p><w:pPr><w:tabs><w:tab w:val="left" w:pos="720"/></w:tabs></w:pPr><w:r><w:t>Tabbed</w:t></w:r></w:p>',
      '<w:p><w:r><w:t>Name</w:t></w:r><w:r><w:tab/></w:r><w:r><w:t>Value</w:t></w:r><w:r><w:br/></w:r><w:r><w:t>Line two</w:t></w:r></w:p>',
      "<w:tbl><w:tr><w:tc>" + para("A1") + "</w:tc><w:tc>" + para("B1") + "</w:tc></w:tr>" +
        "<w:tr><w:tc>" + para("A2") + "</w:tc><w:tc><w:p/></w:tc></w:tr></w:tbl>",
    ].join("");
    const result = officeText("report.docx", docx(body));
    assert.equal(
      result.text,
      ["# Report", "## Part", "- First item", "Tabbed", "Name\tValue\nLine two", "A1 | B1", "A2"].join("\n"),
    );
    assert.equal(result.note, undefined);
  });

  it("leaves out deleted Word text and adds footnotes last", () => {
    const body =
      '<w:p><w:r><w:t xml:space="preserve">Kept </w:t></w:r><w:del w:id="1" w:author="A">' +
      "<w:r><w:delText>gone</w:delText></w:r><w:r><w:t>also gone</w:t></w:r></w:del>" +
      "<w:r><w:t>text</w:t></w:r></w:p>";
    const footnotes =
      `${XML}<w:footnotes ${W}><w:footnote w:type="separator" w:id="-1"><w:p><w:r><w:separator/></w:r></w:p></w:footnote>` +
      '<w:footnote w:id="1"><w:p><w:r><w:t>See appendix</w:t></w:r></w:p></w:footnote></w:footnotes>';
    const result = officeText("letter.docx", docx(body, { "word/footnotes.xml": footnotes }));
    assert.equal(result.text, "Kept text\nFootnotes:\nSee appendix");
  });

  it("reads Excel sheets in workbook order with shared strings and aligned columns", () => {
    const file = zip({
      "xl/workbook.xml": `${XML}<workbook><sheets><sheet name="Zeta" sheetId="1" r:id="rId2"/><sheet name="Alpha &amp; Co" sheetId="2" r:id="rId1"/></sheets></workbook>`,
      "xl/_rels/workbook.xml.rels": `${XML}<Relationships><Relationship Id="rId1" Type="worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="worksheet" Target="/xl/worksheets/sheet2.xml"/></Relationships>`,
      "xl/sharedStrings.xml": `${XML}<sst><si><t>Name</t></si><si><r><t>Ann</t></r><rPh sb="0" eb="1"><t>アン</t></rPh></si><si><t>Qty</t></si></sst>`,
      "xl/worksheets/sheet1.xml": `${XML}<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Inline &lt;b&gt;</t></is></c><c r="B1" t="b"><v>1</v></c><c r="C1" t="e"><v>#DIV/0!</v></c><c r="D1" t="str"><f>A1</f><v>calc</v></c></row></sheetData></worksheet>`,
      "xl/worksheets/sheet2.xml": `${XML}<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="C1" t="s"><v>2</v></c></row><row r="2"><c r="B2"><v>7</v></c><c r="C2" t="s"><v>1</v></c></row><row r="3"/></sheetData></worksheet>`,
    });
    const result = officeText("book.xlsx", file);
    assert.equal(result.text, "## Zeta\nName\t\tQty\n\t7\tAnn\n## Alpha & Co\nInline <b>\tTRUE\t#DIV/0!\tcalc");
    assert.equal(result.note, undefined);
  });

  it("shows Excel dates as dates", () => {
    const file = zip({
      "xl/workbook.xml": `${XML}<workbook><sheets><sheet name="Dates" sheetId="1" r:id="rId1"/></sheets></workbook>`,
      "xl/_rels/workbook.xml.rels": `${XML}<Relationships><Relationship Id="rId1" Type="worksheet" Target="worksheets/sheet1.xml"/></Relationships>`,
      "xl/styles.xml": `${XML}<styleSheet><numFmts count="1"><numFmt numFmtId="164" formatCode="yyyy\\-mm\\-dd"/></numFmts><cellXfs count="2"><xf numFmtId="0"/><xf numFmtId="164" applyNumberFormat="1"/></cellXfs></styleSheet>`,
      "xl/worksheets/sheet1.xml": `${XML}<worksheet><sheetData><row r="1"><c r="A1" s="1"><v>45292</v></c><c r="B1"><v>3.5</v></c></row></sheetData></worksheet>`,
    });
    const result = officeText("dates.xlsx", file);
    assert.equal(result.text, "## Dates\n2024-01-01\t3.5");
    assert.deepEqual(["46027.5", "0.25", "44565", "x", "-1", "1e300"].map((value) => excelDate(value)), ["2026-01-05 12:00", "06:00", "2022-01-04", "x", "-1", "1e300"]);
    assert.equal(excelDate("0", true), "1904-01-01");
  });

  it("reads PowerPoint slides in presentation order with speaker notes", () => {
    const file = zip({
      "ppt/presentation.xml": `${XML}<p:presentation><p:sldIdLst><p:sldId id="256" r:id="rId3"/><p:sldId id="257" r:id="rId2"/></p:sldIdLst></p:presentation>`,
      "ppt/_rels/presentation.xml.rels": `${XML}<Relationships><Relationship Id="rId2" Type="http://x/slide" Target="slides/slide1.xml"/><Relationship Id="rId3" Type="http://x/slide" Target="slides/slide2.xml"/></Relationships>`,
      "ppt/slides/slide1.xml": `${XML}<p:sld><a:p><a:r><a:t>Outro</a:t></a:r></a:p></p:sld>`,
      "ppt/slides/slide2.xml": `${XML}<p:sld><a:p><a:r><a:t>Intro</a:t></a:r></a:p></p:sld>`,
      "ppt/slides/_rels/slide2.xml.rels": `${XML}<Relationships><Relationship Id="rId1" Type="http://x/notesSlide" Target="../notesSlides/notesSlide2.xml"/></Relationships>`,
      "ppt/notesSlides/notesSlide2.xml": `${XML}<p:notes><a:p><a:fld type="slidenum"><a:t>9</a:t></a:fld></a:p><a:p><a:r><a:t>Say hello</a:t></a:r></a:p></p:notes>`,
    });
    const result = officeText("deck.pptx", file);
    assert.equal(result.text, "## Slide 1\nIntro\nNotes:\nSay hello\n## Slide 2\nOutro");
  });

  it("reads OpenDocument text with headings, tabs, spaces and repeated table cells", () => {
    const content =
      `${XML}<office:document-content ${ODF_NS}><office:body><office:text>` +
      '<text:h text:outline-level="2">Chapter &amp; One</text:h>' +
      '<text:p>Hello<text:tab/>World<text:line-break/>Next <text:s text:c="3"/>end</text:p>' +
      '<table:table table:name="T"><table:table-row><table:table-cell><text:p>A</text:p></table:table-cell>' +
      '<table:table-cell table:number-columns-repeated="3"/></table:table-row>' +
      '<table:table-row table:number-rows-repeated="5"><table:table-cell/></table:table-row></table:table>' +
      "</office:text></office:body></office:document-content>";
    const result = officeText("essay.odt", zip({ "content.xml": content }));
    assert.equal(result.text, "## Chapter & One\nHello\tWorld\nNext    end\nA");
  });

  it("reads OpenDocument spreadsheets by sheet name and skips empty rows", () => {
    const content =
      `${XML}<office:document-content ${ODF_NS}><office:body><office:spreadsheet>` +
      '<table:table table:name="Budget">' +
      "<table:table-row><table:table-cell><text:p>Item</text:p></table:table-cell><table:table-cell><text:p>Cost</text:p></table:table-cell></table:table-row>" +
      '<table:table-row table:number-rows-repeated="3"><table:table-cell table:number-columns-repeated="16000"/></table:table-row>' +
      '<table:table-row><table:table-cell><text:p>Rent</text:p></table:table-cell><table:table-cell table:number-columns-repeated="2"><text:p>9</text:p></table:table-cell></table:table-row>' +
      "</table:table>" +
      '<table:table table:name="Empty"/>' +
      '<table:table table:name="Notes"><table:table-row><table:table-cell><text:p>x</text:p></table:table-cell></table:table-row></table:table>' +
      "</office:spreadsheet></office:body></office:document-content>";
    const result = officeText("budget.ods", zip({ "content.xml": content }));
    assert.equal(result.text, "## Budget\nItem\tCost\nRent\t9\t9\n## Notes\nx");
  });

  it("reads OpenDocument presentations with notes", () => {
    const content =
      `${XML}<office:document-content ${ODF_NS}><office:body><office:presentation>` +
      '<draw:page draw:name="page1"><draw:frame><draw:text-box><text:p>Slide title</text:p></draw:text-box></draw:frame>' +
      "<presentation:notes><draw:frame><draw:text-box><text:p>Speak slowly</text:p></draw:text-box></draw:frame></presentation:notes></draw:page>" +
      "<draw:page><draw:frame><draw:text-box><text:p>Second</text:p></draw:text-box></draw:frame></draw:page>" +
      "</office:presentation></office:body></office:document-content>";
    const result = officeText("talk.odp", zip({ "content.xml": content }));
    assert.equal(result.text, "## Slide 1\nSlide title\nNotes:\nSpeak slowly\n## Slide 2\nSecond");
  });

  it("decodes entities and character references, keeps CDATA, and skips comments and DOCTYPE", () => {
    const document =
      `${XML}<!DOCTYPE w:document [ <!ENTITY note "x>y"> ]>` +
      `<w:document ${W}><w:body>` +
      '<w:p><w:r><w:t>Tom &amp; Jerry &lt;3 &#x41;&#66; &amp;lt;</w:t></w:r></w:p>' +
      "<!-- <w:p><w:r><w:t>hidden</w:t></w:r></w:p> -->" +
      "<w:p><w:r><w:t><![CDATA[1 < 2 & 3 &amp; not decoded]]></w:t></w:r></w:p>" +
      "</w:body></w:document>";
    const result = officeText("symbols.docx", zip({ "word/document.xml": document }));
    assert.equal(result.text, "Tom & Jerry <3 AB &lt;\n1 < 2 & 3 &amp; not decoded");
  });

  it("refuses unsupported and older Office files with a friendly message", () => {
    assert.throws(() => officeText("notes.pdf", zip({ a: "b" })), /cannot be read yet\. Save it as \.docx/);
    assert.throws(() => officeText("old.doc", Buffer.alloc(8)), /older Word file\. Save it as \.docx first/);
    assert.throws(() => officeText("old.xls", Buffer.alloc(8)), /older Excel file/);
    assert.throws(() => officeText("old.ppt", Buffer.alloc(8)), /older PowerPoint file/);
  });

  it("refuses a password protected file", () => {
    const encrypted = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0, 0, 0]);
    assert.throws(() => officeText("secret.docx", encrypted), /password protected/);
  });

  it("refuses a part that unpacks past the size limit", () => {
    const bomb = zip({
      "word/document.xml": `<w:document><w:body><w:p><w:r><w:t>${"a".repeat(21 * 1024 * 1024)}</w:t></w:r></w:p></w:body></w:document>`,
    });
    assert.throws(() => officeText("bomb.docx", bomb), /too large or damaged/);
  });

  it("does not hang on broken XML with unclosed tags", () => {
    const broken = "<w:document><w:body><w:p><w:r><w:t>Hello</w:t></w:r>" + "<w:p><w:r><w:t>x</w:t>".repeat(20_000) + "<w:p><w:r><w:t>Half";
    const started = performance.now();
    const result = officeText("broken.docx", zip({ "word/document.xml": broken }));
    const elapsed = performance.now() - started;
    assert.ok(result.text.startsWith("Hello\n"), result.text.slice(0, 40));
    assert.ok(result.text.endsWith("Half"));
    assert.ok(elapsed < 2000, `took ${elapsed} ms`);
  });

  it("does not follow a relationship that leaves the package", () => {
    const file = zip({
      "ppt/presentation.xml": `${XML}<p:presentation><p:sldIdLst><p:sldId id="256" r:id="rId1"/><p:sldId id="257" r:id="rId2"/></p:sldIdLst></p:presentation>`,
      "ppt/_rels/presentation.xml.rels": `${XML}<Relationships><Relationship Id="rId1" Type="http://x/slide" Target="../../outside.xml"/><Relationship Id="rId2" Type="http://x/slide" Target="slides/slide1.xml"/></Relationships>`,
      "outside.xml": `${XML}<p:sld><a:p><a:r><a:t>SECRET</a:t></a:r></a:p></p:sld>`,
      "ppt/slides/slide1.xml": `${XML}<p:sld><a:p><a:r><a:t>Visible</a:t></a:r></a:p></p:sld>`,
    });
    const result = officeText("deck.pptx", file);
    assert.equal(result.text, "## Slide 1\nVisible");
    assert.ok(!result.text.includes("SECRET"));
  });

  it("stops at the output length limit and says so", () => {
    const paragraphs = Array.from({ length: 60 }, () => para("a".repeat(9_000))).join("");
    const result = officeText("long.docx", docx(paragraphs));
    assert.ok(result.text.length <= 400_000, `got ${result.text.length}`);
    assert.ok(result.text.length > 399_000, `got ${result.text.length}`);
    assert.match(result.note ?? "", /only the first part/i);
  });

  it("reads a 5 MB document in under two seconds", () => {
    const rows: string[] = [];
    let size = 0;
    for (let i = 0; size < 5 * 1024 * 1024; i++) {
      const row =
        '<w:p><w:pPr><w:spacing w:before="0" w:after="0"/><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri"/>' +
        '<w:sz w:val="22"/></w:rPr></w:pPr><w:r><w:rPr><w:b/></w:rPr><w:t>Row ' + i + "</w:t></w:r></w:p>";
      rows.push(row);
      size += row.length;
    }
    const file = zip({ "word/document.xml": `${XML}<w:document ${W}><w:body>${rows.join("")}</w:body></w:document>` });
    const started = performance.now();
    const result = officeText("big.docx", file);
    const elapsed = performance.now() - started;
    assert.ok(elapsed < 2000, `took ${elapsed} ms`);
    assert.ok(result.text.startsWith("Row 0\nRow 1\n"));
    assert.ok(result.text.includes("Row 22000"));
  });

  it("says so when the file has no text", () => {
    assert.throws(() => officeText("empty.docx", docx('<w:p/><w:p><w:pPr/></w:p>')), {
      message: "There is no text in this file.",
    });
  });
});
