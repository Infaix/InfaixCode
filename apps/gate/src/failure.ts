// Why a provider did not answer, in the few kinds the engine needs to decide whether another model may go on.
import type { Failure } from "#contracts";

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
