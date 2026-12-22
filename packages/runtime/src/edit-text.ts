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
  if (count === 0) return { error: "oldString not found. Read the file again and copy the text exactly, including spaces" };
  if (count > 1 && !replaceAll) return { error: `oldString occurs ${count} times; pass ${allFlag} or include more surrounding text` };
  return { text: parts.join(to), count };
}

function toCrlf(text: string): string {
  return text.replace(/\r?\n/g, "\r\n");
}

/** True when every line break is CRLF. Mixed files are left as they are. */
function usesCrlf(text: string): boolean {
  return text.includes("\r\n") && !/(^|[^\r])\n/.test(text);
}
