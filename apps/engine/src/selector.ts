// The user's order of models: which of them can be asked now, and what each one said when it could not answer.
// The engine decides, the gate never does (ADR-013). The gate still checks every request by itself.
import { timeText, whyText } from "#contracts";
import type { Why } from "#contracts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** Without a time from the provider. The last three only change when a list, key or plan does, which wakes them. */
const REST_MS: Record<Exclude<Why, "your_limit">, number> = { busy: MINUTE, used_up: HOUR, down: 5 * MINUTE, key_refused: 6 * HOUR, gone: 6 * HOUR, not_allowed: 6 * HOUR };

export const MAX_ORDER = 12;

export interface RestingModel {
  model: string;
  why?: Why;
  /** When it can be asked again. */
  until?: string;
  /** The same as a time of day on this computer. */
  time?: string;
}

export class Selector {
  private resting = new Map<string, { why: Why; until: number }>();
  private busyInARow = new Map<string, number>();

  /** The models that can be asked now, in the user's order. */
  ready(order: string[], now = Date.now()): string[] {
    return this.state(order, now).filter((row) => !row.why).map((row) => row.model);
  }

  state(order: string[], now = Date.now()): RestingModel[] {
    return [...new Set(order)].map((model) => {
      const rest = this.resting.get(model);
      if (!rest || rest.until <= now) return { model };
      const until = new Date(rest.until).toISOString();
      return { model, why: rest.why, until, time: timeText(until) };
    });
  }

  rest(model: string, why: Why, retryAt?: string, now = Date.now()): void {
    // A cap of yours says nothing about the model.
    if (why === "your_limit") return;
    const inARow = why === "busy" ? (this.busyInARow.get(model) ?? 0) + 1 : 0;
    this.busyInARow.set(model, inARow);
    const said = retryAt ? Date.parse(retryAt) : NaN;
    const until = said > now ? Math.min(said, now + 24 * HOUR) : now + (inARow >= 3 ? HOUR : REST_MS[why]);
    this.resting.set(model, { why, until });
  }

  /** It answered, so whatever it said before is over. */
  worked(model: string): void {
    this.resting.delete(model);
    this.busyInARow.delete(model);
  }

  wake(): void {
    this.resting.clear();
    this.busyInARow.clear();
  }

  /** For when nothing can be asked: one line per model. */
  explain(order: string[], now = Date.now()): string {
    return this.state(order, now).map((row) => `- ${whyText(row.model, row.why ?? "busy", row.until)}`).join("\n");
  }
}

/** What the user sent as an order, cleaned. Undefined when it is no list of model names. */
export function readOrder(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || !value.every((model) => typeof model === "string" && model.includes("/") && model.length <= 200)) return undefined;
  return [...new Set(value as string[])].slice(0, MAX_ORDER);
}
