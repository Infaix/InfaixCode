// The user's order of models: which of them can be asked now, and what each one said when it could not answer.
// The engine decides, the gate never does (ADR-013). The gate still checks every request by itself.
import { timeText, whyText } from "#contracts";
import type { Settings, Why } from "#contracts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** How long a model rests when the provider gave no time. The other reasons rest until a list, key or plan changes. */
const REST_MS: Record<"busy" | "used_up" | "down", number> = { busy: MINUTE, used_up: HOUR, down: 5 * MINUTE };
/** Reasons only a model sync, key change or plan change can fix; they have no time to come back. */
const UNTIL_WAKE: ReadonlySet<Why> = new Set<Why>(["key_refused", "gone", "not_allowed"]);

export const MAX_ORDER = 12;

export interface RestingModel {
  model: string;
  why?: Why;
  /** When it can be asked again. Absent when it waits for a sync, key or plan change. */
  until?: string;
  /** The same as a time of day on this computer. */
  time?: string;
}

export class Selector {
  private resting = new Map<string, { why: Why; until?: number }>();
  private busyInARow = new Map<string, number>();

  /** The models that can be asked now, in the user's order. */
  ready(order: string[], now = Date.now()): string[] {
    return this.state(order, now).filter((row) => !row.why).map((row) => row.model);
  }

  state(order: string[], now = Date.now()): RestingModel[] {
    return [...new Set(order)].map((model) => {
      const rest = this.resting.get(model);
      if (!rest) return { model };
      if (rest.until === undefined) return { model, why: rest.why };
      if (rest.until <= now) return { model };
      const until = new Date(rest.until).toISOString();
      return { model, why: rest.why, until, time: timeText(until) };
    });
  }

  /** When one of these can be asked: now, at a time, or not before something else changes. */
  nextAt(order: string[], now = Date.now()): "now" | string | undefined {
    const rows = this.state(order, now);
    if (rows.some((row) => !row.why)) return "now";
    return rows.flatMap((row) => row.until ?? []).sort()[0];
  }

  rest(model: string, why: Why, retryAt?: string, now = Date.now()): void {
    // A cap of yours says nothing about the model.
    if (why === "your_limit") return;
    const inARow = why === "busy" ? (this.busyInARow.get(model) ?? 0) + 1 : 0;
    this.busyInARow.set(model, inARow);
    const said = retryAt ? Date.parse(retryAt) : NaN;
    const until = UNTIL_WAKE.has(why) ? undefined : said > now ? Math.min(said, now + 24 * HOUR) : now + (inARow >= 3 ? HOUR : REST_MS[why as keyof typeof REST_MS]);
    // Two runs can report on the same model at once: the longer rest wins, and a rest with no time is the longest.
    const old = this.resting.get(model);
    const current = old && (old.until === undefined || old.until > now) ? old : undefined;
    if (current && (current.until === undefined || (until !== undefined && until <= current.until))) return;
    this.resting.set(model, { why, until });
  }

  /** It answered, so whatever it said before is over. */
  worked(model: string): void {
    this.resting.delete(model);
    this.busyInARow.delete(model);
  }

  /** A list, key or plan changed: the models that waited for that can be asked again. Timed rests stay. */
  wake(): void {
    for (const [model, rest] of this.resting) if (UNTIL_WAKE.has(rest.why)) this.resting.delete(model);
  }

  /** "Try again now": ask every model again, also those that said to wait. */
  wakeAll(): void {
    this.resting.clear();
    this.busyInARow.clear();
  }

  /** For when nothing can be asked: one line per model. */
  explain(order: string[], now = Date.now()): string {
    return this.state(order, now).map((row) => `- ${whyText(row.model, row.why ?? "busy", row.until)}`).join("\n");
  }
}

/** What the user sent as an order, cleaned. Undefined when it is no list of model names. */
export interface MyModels {
  /** Null when nobody chose any yet. */
  favourites: string[] | null;
  recent: string[];
}

export const myModels = (now: Settings): MyModels => ({ favourites: now.favourites ?? null, recent: now.recentModels ?? [] });

const KEEP_RECENT = 6;
const MOST_FAVOURITES = 200;

const route = (value: unknown): string | undefined => (typeof value === "string" && /^[^\s/]+\/\S+$/.test(value) && value.length <= 200 ? value : undefined);

/** One change at a time, so the app and the command line cannot overwrite each other's list. */
export function changeMyModels(now: Settings, body: Record<string, unknown> | null): Pick<Settings, "favourites" | "recentModels"> | undefined {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return undefined;
  const { favourites = [], recentModels = [] } = now;
  const list = (value: unknown, most: number) => (Array.isArray(value) ? [...new Set(value.map(route).filter((one) => one !== undefined))].slice(0, most) : []);
  // What one app remembers from before they were shared goes behind what is shared already. Each app does this once.
  const both = (shared: string[], own: unknown) => [...shared, ...(Array.isArray(own) ? own : [])];
  if ("adopt" in body) return { favourites: list(both(favourites, body.adopt), MOST_FAVOURITES), recentModels: list(both(recentModels, body.recent), KEEP_RECENT) };
  const [add, remove, first, used] = [body.add, body.remove, body.first, body.used].map(route);
  if (add) return { favourites: favourites.includes(add) ? favourites : [...favourites, add].slice(0, MOST_FAVOURITES), recentModels };
  if (remove) return { favourites: favourites.filter((one) => one !== remove), recentModels };
  if (first) return { favourites: [first, ...favourites.filter((one) => one !== first)].slice(0, MOST_FAVOURITES), recentModels };
  if (used) return { favourites: now.favourites, recentModels: [used, ...recentModels.filter((one) => one !== used)].slice(0, KEEP_RECENT) };
  return undefined;
}

export function readOrder(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || !value.every((model) => typeof model === "string" && model.includes("/") && !model.startsWith("agent/") && model.length <= 200)) return undefined;
  return [...new Set(value as string[])].slice(0, MAX_ORDER);
}
