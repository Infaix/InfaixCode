// The model's tool arguments are untrusted JSON. Parse and check them here so a tool never runs on a guess.

export type ParsedArgs = { args: Record<string, unknown>; error?: undefined } | { args?: undefined; error: string };

/** Parse a tool call's argument string. `cutOff` means the reply hit its output limit, so a missing or broken tail is expected. */
export function parseToolArguments(raw: string, cutOff = false): ParsedArgs {
  if (!raw.trim()) {
    return cutOff ? { error: cutOffMessage } : { args: {} };
  }
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch (err) {
    return { error: cutOff ? cutOffMessage : `arguments are not valid JSON (${err instanceof Error ? err.message : String(err)}). Nothing ran. Send the call again.` };
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return { error: "arguments must be a JSON object. Nothing ran." };
  return { args: value as Record<string, unknown> };
}

const cutOffMessage =
  "your reply reached its length limit before this call was complete, so nothing ran. Send it again, or split the work into smaller calls.";

interface Schema {
  type?: string;
  enum?: unknown[];
  required?: string[];
  properties?: Record<string, Schema>;
  items?: Schema;
}

/**
 * Check arguments against the tool's own schema. Harmless near misses are fixed ("5" for a number, null for an
 * optional field); anything else is reported so the model can correct the call.
 */
export function checkToolArguments(schema: Record<string, unknown>, args: Record<string, unknown>): ParsedArgs {
  const errors: string[] = [];
  const value = check(schema as Schema, args, "", errors) as Record<string, unknown>;
  return errors.length ? { error: `invalid arguments: ${errors.slice(0, 5).join("; ")}. Nothing ran.` } : { args: value };
}

function check(schema: Schema, value: unknown, at: string, errors: string[]): unknown {
  const label = at || "arguments";
  if (schema.type === "number" || schema.type === "integer") {
    const n = typeof value === "string" && value.trim() ? Number(value) : value;
    if (typeof n !== "number" || !Number.isFinite(n)) return errors.push(`${label} must be a number`), value;
    value = n;
  } else if (schema.type === "boolean") {
    if (value === "true" || value === "false") value = value === "true";
    if (typeof value !== "boolean") return errors.push(`${label} must be true or false`), value;
  } else if (schema.type === "string") {
    if (typeof value !== "string") return errors.push(`${label} must be a string`), value;
  } else if (schema.type === "array") {
    if (!Array.isArray(value)) return errors.push(`${label} must be an array`), value;
    if (schema.items) value = value.map((item, i) => check(schema.items!, item, `${at}[${i}]`, errors));
  } else if (schema.type === "object") {
    if (!value || typeof value !== "object" || Array.isArray(value)) return errors.push(`${label} must be an object`), value;
    const out: Record<string, unknown> = { ...(value as Record<string, unknown>) };
    const required = schema.required ?? [];
    for (const key of required) if (out[key] === undefined || out[key] === null) errors.push(`${at ? `${at}.` : ""}${key} is required`);
    for (const [key, child] of Object.entries(schema.properties ?? {})) {
      if (!Object.hasOwn(out, key) || out[key] === undefined) continue;
      if (out[key] === null) delete out[key];
      else out[key] = check(child, out[key], at ? `${at}.${key}` : key, errors);
    }
    value = out;
  }
  if (schema.enum && !schema.enum.includes(value)) errors.push(`${label} must be one of ${schema.enum.join(", ")}`);
  return value;
}
