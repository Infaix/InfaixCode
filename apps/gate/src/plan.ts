// Plans the user confirmed (OD-34): requests a monthly plan or free access covers, so they cost nothing extra.
import type { DatabaseSync } from "node:sqlite";
import { ApiError, ErrorCodes } from "#contracts";
import { DEFAULT_BASE_URLS, isLoopback } from "./providers.ts";
import { getProvider } from "./registry.ts";

const PLANS = new Set(["opencode-go", "nvidia"]);

/**
 * Only at the plan's exact address, or a program on this computer. The same host is not enough: OpenCode also has a
 * pay-per-use service there.
 */
export function planAllowed(kind: string, baseUrl: string): boolean {
  return PLANS.has(kind) && (baseUrl.replace(/\/+$/, "") === DEFAULT_BASE_URLS[kind] || isLoopback(baseUrl));
}

export function setProviderPlan(db: DatabaseSync, id: string, on: boolean): void {
  const provider = getProvider(db, id);
  if (!provider) throw new ApiError(ErrorCodes.NOT_FOUND, "provider not found", 404);
  if (on && !planAllowed(provider.kind, provider.base_url)) {
    throw new ApiError(ErrorCodes.BAD_REQUEST, "only OpenCode Go and NVIDIA, at their own address, can be marked as covered by a plan");
  }
  db.prepare("UPDATE providers SET plan = ? WHERE id = ?").run(on ? 1 : 0, id);
}

/** Spreads requests so that no minute holds more than `perMinute`. */
export class Pace {
  private perMinute: number;
  private clock: () => number;
  private starts: number[] = [];

  constructor(perMinute: number, clock: () => number = Date.now) {
    this.perMinute = perMinute;
    this.clock = clock;
  }

  /** Books a place and says how long to wait for it. Undefined: longer than `maxWaitMs`, and nothing was booked. */
  take(maxWaitMs: number): number | undefined {
    const now = this.clock();
    this.starts = this.starts.filter((start) => start > now - 60_000);
    const before = this.starts[this.starts.length - this.perMinute];
    const start = before === undefined ? now : Math.max(now, before + 60_000);
    if (start - now > maxWaitMs) return undefined;
    this.starts.push(start);
    return start - now;
  }
}
