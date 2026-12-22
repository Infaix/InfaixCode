// Keeps model lists (prices, free status, context sizes) fresh without anyone asking. Listing models costs nothing.
import type { DatabaseSync } from "node:sqlite";
import { redactSecrets } from "#security";
import { listProviders } from "./registry.ts";

/** Free status is trusted for 24 hours and prices for 7 days, so this stays well inside both. */
const STALE_MS = 6 * 60 * 60 * 1000;
const CHECK_MS = 30 * 60 * 1000;
/** Wait after a failure, doubling up to 6 hours: a provider that is down or has a bad key is not asked every check. */
const RETRY_MS = 30 * 60 * 1000;

/** Providers whose newest model row is older than six hours, or that have no models yet. */
export function staleProviders(db: DatabaseSync, now = Date.now()): string[] {
  const newest = db.prepare("SELECT MAX(updated_at) AS at FROM models WHERE provider_id = ?");
  return listProviders(db)
    .filter((provider) => provider.kind !== "echo")
    .filter((provider) => {
      const at = Date.parse((newest.get(provider.id) as { at: string | null }).at ?? "");
      return !Number.isFinite(at) || now - at > STALE_MS;
    })
    .map((provider) => provider.id);
}

export class AutoSync {
  private readonly failures = new Map<string, { count: number; until: number }>();
  private running = false;
  private timer: ReturnType<typeof setInterval> | undefined;
  private readonly db: DatabaseSync;
  private readonly sync: (providerId: string) => Promise<number>;
  private readonly log: (line: string) => void;

  constructor(db: DatabaseSync, sync: (providerId: string) => Promise<number>, log: (line: string) => void) {
    this.db = db;
    this.sync = sync;
    this.log = log;
  }

  start(): void {
    void this.check();
    this.timer = setInterval(() => void this.check(), CHECK_MS);
    this.timer.unref?.();
  }

  stop(): void {
    clearInterval(this.timer);
  }

  async check(now = Date.now()): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      for (const id of staleProviders(this.db, now)) {
        const failed = this.failures.get(id);
        if (failed && failed.until > now) continue;
        try {
          const count = await this.sync(id);
          // An empty list leaves nothing to date, so it is treated like a failure and not asked again right away.
          if (count === 0) throw new Error("the provider listed no models");
          this.failures.delete(id);
          this.log(`synced ${count} models from ${id}`);
        } catch (err) {
          const tries = (failed?.count ?? 0) + 1;
          this.failures.set(id, { count: tries, until: now + Math.min(RETRY_MS * 2 ** (tries - 1), STALE_MS) });
          this.log(`model sync for ${id} failed: ${redactSecrets(err instanceof Error ? err.message : String(err)).slice(0, 200)}`);
        }
      }
    } catch (err) {
      this.log(`model sync stopped: ${redactSecrets(err instanceof Error ? err.message : String(err)).slice(0, 200)}`);
    } finally {
      this.running = false;
    }
  }
}
