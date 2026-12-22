// Request validation for the gate. Kept apart from main.ts so it can be tested without starting the server.
import { ApiError, ErrorCodes } from "#contracts";

/** Lowercase words joined by single dashes, at most 40 characters. No leading, trailing, or doubled dash,
 * so every kind maps to a distinct INFAIX_<KIND>_KEY name. */
export const PROVIDER_KIND = /^(?=.{1,40}$)[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** Spend grant limits (Cedric, 2026-12-21): at most 30 days and $50 per grant. */
export const MAX_GRANT_DAYS = 30;
export const MAX_GRANT_USD = 50;
const DAY_MS = 24 * 60 * 60 * 1000;

/** Validates a spend grant: real routes, a cap of $0 to $50, and an expiry in the next 30 days stored as ISO. */
export function parseGrant(body: Record<string, unknown>, now = Date.now()): { routes: Array<{ provider?: string; model: string }>; maxUsd: number; expiresAt: string } {
  if (!Array.isArray(body.routes) || body.routes.length === 0) {
    throw new ApiError(ErrorCodes.BAD_REQUEST, "'routes' must be a non-empty array");
  }
  const routes = body.routes.map((route) => {
    const row = route as Record<string, unknown> | null;
    if (!row || typeof row !== "object" || typeof row.model !== "string" || !row.model.trim()) {
      throw new ApiError(ErrorCodes.BAD_REQUEST, "each route needs a 'model' string");
    }
    if (row.provider !== undefined && typeof row.provider !== "string") {
      throw new ApiError(ErrorCodes.BAD_REQUEST, "route 'provider' must be a string");
    }
    return { model: row.model.trim(), ...(typeof row.provider === "string" ? { provider: row.provider } : {}) };
  });
  const maxUsd = Number(body.maxUsd ?? 0);
  if (!Number.isFinite(maxUsd) || maxUsd < 0 || maxUsd > MAX_GRANT_USD) {
    throw new ApiError(ErrorCodes.BAD_REQUEST, `'maxUsd' must be a number from 0 to ${MAX_GRANT_USD}`);
  }
  const expiresMs = body.expiresAt === undefined ? now + 7_200_000 : Date.parse(String(body.expiresAt));
  if (!Number.isFinite(expiresMs)) throw new ApiError(ErrorCodes.BAD_REQUEST, "'expiresAt' must be a date");
  if (expiresMs <= now) throw new ApiError(ErrorCodes.BAD_REQUEST, "'expiresAt' is already in the past");
  if (expiresMs > now + MAX_GRANT_DAYS * DAY_MS) {
    throw new ApiError(ErrorCodes.BAD_REQUEST, `'expiresAt' must be within ${MAX_GRANT_DAYS} days`);
  }
  return { routes, maxUsd, expiresAt: new Date(expiresMs).toISOString() };
}

/** The body sent upstream: provider model id, the clamped cap, and no fields that raise output past the estimate. */
export function forwardBody(body: Record<string, unknown>, model: string, maxTokens: number): Record<string, unknown> {
  const { max_completion_tokens: _ignoredCap, n: _ignoredChoices, ...rest } = body;
  // Several providers reject an empty tools array, which is how the agent asks for a plain answer.
  if (Array.isArray(rest.tools) && rest.tools.length === 0) delete rest.tools;
  return { ...rest, model, max_tokens: maxTokens };
}


/** Output cap used for both the cost estimate and the upstream request. Non-numbers fall back to 2048. */
export function clampMaxTokens(value: unknown): number {
  const requested = Number(value ?? 2048);
  return Number.isFinite(requested) ? Math.min(Math.max(Math.floor(requested), 1), 32_768) : 2048;
}
