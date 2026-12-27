const PATTERNS: RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{16,}\b/g,
  /\bnvapi-[A-Za-z0-9_-]{16,}\b/g,
  /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/gi,
  // As in a settings file: OPENAI_API_KEY=... Something with a digit, so that code such as API_TOKEN = readToken is left alone.
  /\b[A-Z][A-Z0-9_]*(?:API_?KEY|SECRET|TOKEN|PASSWORD)(?:_[A-Z0-9]+)?\s*[:=]\s*["']?(?=[^\s"',;]*\d)[^\s"',;(){}<>$]{8,}/g,
  /\b(?:api[_-]?key|secret|token|password)\s*[:=]\s*["']?[^\s"',;]{8,}/gi,
];

/** Remove secret-shaped strings before anything is logged, persisted in an event, or shown. */
export function redactSecrets(text: string): string {
  let out = text;
  for (const pattern of PATTERNS) out = out.replace(pattern, "[REDACTED]");
  return out;
}

/** The same for every text inside a value. Never on JSON as a whole: a secret at the end of a text would take the closing quote with it. */
export function redactDeep<T>(value: T): T {
  if (typeof value === "string") return redactSecrets(value) as T;
  if (Array.isArray(value)) return value.map(redactDeep) as T;
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, redactDeep(inner)])) as T;
  return value;
}
