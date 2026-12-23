// What a person reads before saying yes. Model text can hold characters that hide or reorder what is on screen, so
// those are spelled out here once, for every client.
const HIDDEN = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff\u{e0000}-\u{e007f}]/gu;

/** Line breaks and tabs stay. Every other control, direction or invisible character becomes <U+XXXX>. */
export function visibleText(text: string): string {
  return text.replace(/\r\n/g, "\n").replace(HIDDEN, (char) => `<U+${char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}>`);
}

const MAX_CHANGE = 20_000;
/** Shown in fields of their own. */
const TARGETS = new Set(["path", "command", "url", "query"]);

/**
 * Everything else the call would do: the text a file tool puts in or takes out, and every other option the tool
 * declares (replaceAll, timeoutMs, ...), so nothing that changes the effect goes unsaid.
 */
export function changePreview(tool: string, args: Record<string, unknown>, properties: Record<string, unknown>): string {
  const text = (value: unknown) => (typeof value === "string" ? value : "");
  const swap = (before: unknown, after: unknown, every: unknown) =>
    [
      ...(every === true ? ["EVERY match in the file is replaced:"] : []),
      ...text(before).split("\n").map((line) => `- ${line}`),
      ...text(after).split("\n").map((line) => `+ ${line}`),
    ].join("\n");
  let body = "";
  let covered: string[] = [];
  if (tool === "write") {
    body = text(args.content) || "(empty file)";
    covered = ["content"];
  } else if (tool === "edit") {
    body = swap(args.oldString, args.newString, args.replaceAll);
    covered = ["oldString", "newString", "replaceAll"];
  } else if (tool === "multi_edit" && Array.isArray(args.edits)) {
    body = args.edits.map((edit: Record<string, unknown> | null) => swap(edit?.old_string, edit?.new_string, edit?.replace_all)).join("\n\n");
    covered = ["edits"];
  }
  // A tool server gets everything the model wrote, declared or not, so everything is shown.
  const outside = tool.startsWith("mcp__");
  const hasField = (key: string) => TARGETS.has(key) && (!outside || (Object.hasOwn(properties, key) && typeof args[key] === "string"));
  const options = Object.keys(outside ? args : properties)
    .filter((key) => !hasField(key) && !covered.includes(key) && args[key] !== undefined)
    .map((key) => `${key}: ${typeof args[key] === "string" ? args[key] : JSON.stringify(args[key])}`);
  const all = [...options, ...(body ? [body] : [])].join("\n");
  if (all.length <= MAX_CHANGE) return all;
  // The warning comes first, where it cannot be scrolled past.
  return `WARNING: only the first ${MAX_CHANGE} of ${all.length} characters are shown. The rest is not visible here.\n${all.slice(0, MAX_CHANGE)}`;
}
