// Reads one PDF or Office file for attach.ts, as a program of its own: whatever a crafted file does to it, the engine
// goes on. It gets the name as the first line and then the file, and answers with JSON.
import type { AttachAnswer } from "./attach.ts";
import { officeText } from "./office.ts";
import { pdfText } from "./pdf.ts";

const chunks: Buffer[] = [];
for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
const all = Buffer.concat(chunks);
const end = all.indexOf(10);
const [name, file] = [all.toString("utf8", 0, end), all.subarray(end + 1)];
let answer: AttachAnswer;
try {
  const isPdf = /\.pdf$/i.test(name) || file.subarray(0, 1024).includes("%PDF-");
  const { text, note } = isPdf ? pdfText(file) : officeText(name, file);
  answer = { text, note };
} catch (err) {
  answer = { error: err instanceof Error ? err.message : String(err) };
}
process.stdout.write(JSON.stringify(answer));
