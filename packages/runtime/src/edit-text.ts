import fs from "node:fs";

export type EditResult = { text: string; count: number; error?: undefined } | { error: string };

/**
 * Replace an exact string. `read` shows CRLF files with plain newlines, so in a CRLF file the model's
 * newlines are matched and written as CRLF; otherwise multi-line edits never match on Windows.
 */
export function replaceExact(text: string, oldString: string, newString: string, replaceAll: boolean, allFlag = "replaceAll"): EditResult {
  if (!oldString) return { error: "oldString is required" };
  if (oldString === newString) return { error: "oldString and newString are the same; nothing to change" };
  let from = oldString;
  let to = newString;
  if (usesCrlf(text)) {
    if (!text.includes(from)) from = toCrlf(from);
    to = toCrlf(to);
  }
  const parts = text.split(from);
  const count = parts.length - 1;
  if (count === 0) {
    const near = replaceNear(text, oldString, newString);
    if (near) return near;
  }
  if (count === 0) return { error: "oldString not found. Read the file again and copy the text exactly, including spaces" };
  if (count > 1 && !replaceAll) return { error: `oldString occurs ${count} times; pass ${allFlag} or include more surrounding text` };
  return { text: parts.join(to), count };
}

/** Signs that look alike and that models mix up. */
const plain = (line: string) => line.replace(/[\u2018\u2019]/g, "'").replace(/[\u201c\u201d]/g, '"').replace(/[\u2013\u2014]/g, "-").replace(/\u00a0/g, " ").trimEnd();
const indentOf = (line: string) => /^[ \t]*/.exec(line)![0];

/**
 * Whole lines that are the same apart from spaces at the end, look-alike signs, or one shared difference in indentation.
 * Only when exactly one place fits, so an edit never lands somewhere the model did not mean.
 */
function replaceNear(text: string, oldString: string, newString: string): EditResult | undefined {
  const lineBreak = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(/\r?\n/);
  const wanted = oldString.replace(/\r?\n$/, "").split(/\r?\n/);
  const fresh = newString.replace(/\r?\n$/, "").split(/\r?\n/);
  const first = wanted.findIndex((line) => line.trim());
  // One short line fits in too many places by chance.
  if (first < 0 || wanted.join("").trim().length < 8) return undefined;
  const places: Array<{ at: number; from: string; to: string }> = [];
  // After the last line break comes no line.
  const count = lines.length - (lines.length > 1 && lines.at(-1) === "" ? 1 : 0);
  for (let at = 0; at + wanted.length <= count; at += 1) {
    const from = indentOf(wanted[first]);
    const to = indentOf(lines[at + first]);
    const fits = wanted.every((line, n) => {
      const here = plain(lines[at + n]);
      if (!line.trim()) return !here;
      return line.startsWith(from) && here === to + plain(line).slice(from.length);
    });
    if (fits) places.push({ at, from, to });
  }
  if (places.length !== 1) return undefined;
  const { at, from, to } = places[0];
  const moved = fresh.map((line) => (line.trim() && line.startsWith(from) ? to + line.slice(from.length) : line));
  const kept = newString ? moved : [];
  // Lines outside the change keep their own line breaks.
  const pieces = text.split(/(?<=\n)/);
  const endOf = (n: number) => /\r?\n$/.exec(pieces[at + n] ?? "")?.[0];
  const ends = endOf(wanted.length - 1) ?? "";
  // A line that stays keeps its own line break, also in a file that mixes both kinds.
  const middle = kept.map((line, n) => line + (n === kept.length - 1 ? ends : ((n < wanted.length ? endOf(n) : undefined) ?? lineBreak))).join("");
  const result = pieces.slice(0, at).join("") + middle + pieces.slice(at + wanted.length).join("");
  return result === text ? undefined : { text: result, count: 1 };
}

function toCrlf(text: string): string {
  return text.replace(/\r?\n/g, "\r\n");
}

/** True when every line break is CRLF. Mixed files are left as they are. */
function usesCrlf(text: string): boolean {
  return text.includes("\r\n") && !/(^|[^\r])\n/.test(text);
}

/** A file as text, for changing it. Refuses one that is not UTF-8: writing it back would destroy every special character in it. */
export function readForEdit(file: string): string {
  const raw = fs.readFileSync(file);
  const text = raw.toString("utf8");
  if (!Buffer.from(text, "utf8").equals(raw)) throw new Error("this file is not saved as UTF-8, and changing it here would damage its special characters. Convert it to UTF-8 first, or change it with a command that knows its encoding");
  return text;
}

/** New content for a file that is there already: it keeps its line endings and its byte order mark. */
export function likeBefore(before: string, content: string): string {
  const text = usesCrlf(before) ? toCrlf(content) : content;
  return before.startsWith("\ufeff") && !text.startsWith("\ufeff") ? `\ufeff${text}` : text;
}
