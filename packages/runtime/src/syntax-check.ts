import path from "node:path";
import { stripTypeScriptTypes } from "node:module";

const SCRIPT = new Set([".js", ".mjs", ".cjs", ".ts", ".mts", ".cts"]);

function problem(file: string, text: string): string | undefined {
  const ending = path.extname(file).toLowerCase();
  try {
    if (ending === ".json") JSON.parse(text);
    else if (SCRIPT.has(ending)) stripTypeScriptTypes(text, { mode: "transform" });
    return undefined;
  } catch (err) {
    return (err instanceof Error ? err.message : String(err)).replace(/\u001b\[[0-9;]*m/g, "").trim().slice(0, 600);
  }
}

/**
 * Tells the agent at once when its change broke a file, instead of at the next test run. Costs nothing: the file is
 * only read, never run. A file that could not be read before either (comments in JSON, JSX) is left alone.
 */
export function brokenBy(file: string, before: string | undefined, after: string): string | undefined {
  if (after.length > 1_000_000) return undefined;
  const now = problem(file, after);
  if (!now) return undefined;
  if (before === undefined ? path.extname(file).toLowerCase() === ".json" && /^\s*(\/\/|\/\*)/m.test(after) : problem(file, before)) return undefined;
  return `The file now has a syntax error. Fix it before you go on:\n${now}`;
}
