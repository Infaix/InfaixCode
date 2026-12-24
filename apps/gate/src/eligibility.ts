export interface RouteInfo {
  providerId: string;
  providerKind: string;
  model: string;
  priceIn: number | null;
  priceOut: number | null;
  free: boolean;
  classification: string;
  verifiedAt?: string | null;
  local: boolean;
  /** The user confirmed that a plan or free access covers this provider (OD-34). */
  plan?: boolean;
}

export interface SpendGrant {
  routes: Array<{ provider?: string; model: string }>;
  maxUsd: number;
  usedUsd: number;
  expiresAt: string;
}

export interface EligibilityContext {
  now: number;
  freeVerifyTtlMs: number;
  priceTtlMs: number;
  estimatedCostUsd: number;
  grants: SpendGrant[];
}

export type Eligibility =
  | { allowed: true; classification: string; grantId?: string }
  | { allowed: false; reason: string; suggestions?: string[] };

function fresh(timestamp: string | null | undefined, now: number, ttlMs: number): boolean {
  if (!timestamp) return false;
  const value = Date.parse(timestamp);
  return Number.isFinite(value) && now - value <= ttlMs;
}

function grantMatches(grant: SpendGrant, route: RouteInfo, now: number, estimated: number): boolean {
  if (Date.parse(grant.expiresAt) <= now) return false;
  if (grant.maxUsd - grant.usedUsd < estimated) return false;
  return grant.routes.some(
    (item) => item.model === route.model && (!item.provider || item.provider === route.providerId || item.provider === route.providerKind),
  );
}

function findMatchingGrant(grants: SpendGrant[], route: RouteInfo, now: number, estimated: number): SpendGrant | undefined {
  return grants.find((grant) => grantMatches(grant, route, now, estimated));
}

/** Doc 04 §3.3, fail closed. */
export function evaluateEligibility(route: RouteInfo, ctx: EligibilityContext): Eligibility {
  const priceKnown = route.priceIn !== null && route.priceOut !== null;
  const zeroPrice = priceKnown && route.priceIn === 0 && route.priceOut === 0;

  if (route.local && route.classification === "local") {
    return { allowed: true, classification: "local" };
  }
  if (route.plan) return { allowed: true, classification: "plan" };
  if (route.classification === "verified_free" || route.free) {
    if (!zeroPrice) return { allowed: false, reason: "free route has a non-zero price" };
    if (!fresh(route.verifiedAt, ctx.now, ctx.freeVerifyTtlMs)) {
      return { allowed: false, reason: "free verification is stale", suggestions: ["run: infaix models sync"] };
    }
    return { allowed: true, classification: "verified_free" };
  }
  if (!priceKnown) {
    return { allowed: false, reason: "unknown price", suggestions: ["sync models or pick a free/local route"] };
  }
  if (!fresh(route.verifiedAt, ctx.now, ctx.priceTtlMs)) {
    return { allowed: false, reason: "price is stale", suggestions: ["run: infaix models sync"] };
  }
  if (route.classification === "unclassified") {
    return { allowed: false, reason: "newly discovered model is unclassified", suggestions: ["run: infaix models sync"] };
  }
  const matchingGrant = findMatchingGrant(ctx.grants, route, ctx.now, ctx.estimatedCostUsd);
  if (matchingGrant) {
    return { allowed: true, classification: "paid_approved", grantId: matchingGrant.id };
  }
  return { allowed: false, reason: "paid use needs a local approval grant", suggestions: ["ask the user to approve spend in the app"] };
}

export function estimateCost(route: Pick<RouteInfo, "priceIn" | "priceOut">, promptChars: number, maxTokens: number): number {
  if (route.priceIn === null || route.priceOut === null) return 0;
  const inputTokens = Math.ceil(promptChars / 4);
  return inputTokens * route.priceIn + maxTokens * route.priceOut;
}
