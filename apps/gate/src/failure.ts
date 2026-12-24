// Why a provider did not answer, in the few kinds the engine needs to decide whether another model may go on.
import type { Failure, Why } from "#contracts";

const DAY_MS = 24 * 60 * 60 * 1000;
const QUOTA = /quota|per[-_ ]?day|daily|weekly|monthly|credit|usage limit|insufficient|balance/i;

/** Providers say when to come back in seconds, as a date, or as a moment in seconds or milliseconds. */
function retryTime(headers: Headers, body: string, now: number): string | undefined {
  const after = headers.get("retry-after");
  const reset = headers.get("x-ratelimit-reset") ?? /"x-ratelimit-reset"\s*:\s*"?(\d+)/i.exec(body)?.[1];
  for (const raw of [after, reset]) {
    if (!raw) continue;
    const number = Number(raw);
    const at = !Number.isFinite(number) ? Date.parse(raw) : number > 1e12 ? number : number > 1e9 ? number * 1000 : now + number * 1000;
    // A provider's mistake must not switch a model off for days.
    if (Number.isFinite(at) && at > now) return new Date(Math.min(at, now + DAY_MS)).toISOString();
  }
  return undefined;
}

/** Words in a provider's error object, lower case, with any separator turned into a space. */
const wordsOf = (value: unknown): string => (typeof value === "string" ? value.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim() : "");

// A provider error body sent with a 200 reply names the reason in `code` or `type`, as a number or as words.
const REQUEST_ERROR = /invalid request|bad request|invalid argument|validation|unprocessable|context length|context window|too many tokens|maximum context|max tokens|content filter|content policy|moderation/;
const BUSY = /rate limit|rate limited|too many requests|throttl|concurrency|resource exhausted/;
const KEY_REFUSED = /invalid api key|api key|invalid key|authentication|unauthorized|forbidden|permission|access denied|credential/;
const GONE = /model not found|not found|notfound|does not exist|unknown model|no such model|deployment not found/;
const DOWN = /server error|internal|overloaded|unavailable|timeout|timed out|bad gateway|api error/;

/** A code or type is an exact name, so a request error is recognised first. */
function whyOfCode(words: string): Why | "request" | undefined {
  if (!words) return undefined;
  if (REQUEST_ERROR.test(words)) return "request";
  if (QUOTA.test(words)) return "used_up";
  if (BUSY.test(words)) return "busy";
  if (KEY_REFUSED.test(words)) return "key_refused";
  if (GONE.test(words)) return "gone";
  if (DOWN.test(words)) return "down";
  return undefined;
}

/** A message is loose words: "rate limit reached: max tokens per minute" names a rate limit before a token limit. */
function whyOfMessage(words: string): Why | "request" | undefined {
  if (!words) return undefined;
  if (QUOTA.test(words)) return "used_up";
  if (BUSY.test(words)) return "busy";
  if (KEY_REFUSED.test(words)) return "key_refused";
  if (GONE.test(words)) return "gone";
  if (DOWN.test(words)) return "down";
  if (REQUEST_ERROR.test(words)) return "request";
  return undefined;
}

/**
 * Why a provider's error object says it did not answer (sent in the body of a 200 reply or as a stream chunk). The
 * reason is usually in `code` or `type`: a number, or words such as `insufficient_quota` or `rate_limit_exceeded`. An
 * error nobody can place is still a reply the model did not finish.
 */
export function failureOfError(error: unknown, body = "", now = Date.now()): Failure {
  const fields = error && typeof error === "object" ? (error as Record<string, unknown>) : { message: error };
  for (const key of ["status", "code"]) {
    const raw = fields[key];
    const status = typeof raw === "number" ? raw : typeof raw === "string" && /^\d{3}$/.test(raw) ? Number(raw) : NaN;
    if (!Number.isInteger(status) || status < 400 || status > 599) continue;
    const failure = failureOf(status, body, new Headers(), now);
    return failure.why ? failure : {};
  }
  for (const key of ["code", "type", "status"]) {
    const why = whyOfCode(wordsOf(fields[key]));
    if (why === "request") return {};
    if (why) return { why };
  }
  const why = whyOfMessage(wordsOf(fields.message));
  if (why === "request") return {};
  if (why) return { why };
  return { why: "down" };
}

export function failureOf(status: number, body: string, headers: Headers = new Headers(), now = Date.now()): Failure {
  const why =
    status === 402 ? "used_up"
    : status === 429 ? (QUOTA.test(body) ? "used_up" : "busy")
    : status === 401 || status === 403 ? "key_refused"
    : status === 404 ? "gone"
    : status >= 500 ? "down"
    : undefined;
  if (!why) return {};
  const retryAt = why === "busy" || why === "used_up" || why === "down" ? retryTime(headers, body, now) : undefined;
  return { why, ...(retryAt ? { retryAt } : {}) };
}
