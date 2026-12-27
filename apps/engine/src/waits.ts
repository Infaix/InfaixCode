// Chats that stopped because every AI model the person uses is at its limit. Each one waits here and is asked again
// later, also after the engine restarts or the computer slept. Everything from outside comes in through WaitDeps, so
// the clock, the file and the provider can all be faked in tests.
import { keepWhole, readJsonOrSetAside, writeJson } from "#platform";

export interface Wait {
  sessionId: string;
  text: string;
  model: string;
  mode?: string;
  /** Skills the user picked for the message. */
  skills?: string[];
  /** When the chat started waiting (ISO time). */
  since: string;
  /** When the chat is asked again (ISO time). */
  at: string;
  /** Failed attempts that were counted. */
  tries: number;
  /** "starting" while a turn is being started, so a restart never starts it blindly. */
  state: "waiting" | "starting";
}

export interface WaitInput {
  sessionId: string;
  text: string;
  model: string;
  mode?: string;
  skills?: string[];
  at?: string;
}

export interface WaitDeps {
  /** JSON file for the list. Read on every use, so a changed INFAIX_HOME is followed. */
  file: () => string;
  /** Starts the turn. Resolves when it has started; throws when it cannot. */
  start: (wait: Wait) => Promise<void>;
  /** When the model, or for "auto" the first model of the list, can be asked again. undefined means now. */
  readyAt: (model: string) => string | undefined;
  busy: (sessionId: string) => boolean;
  exists: (sessionId: string) => boolean;
  /** Tells the apps. wait is undefined when the chat is no longer waiting. */
  changed: (sessionId: string, wait: Wait | undefined) => void;
  /** It waited too long or failed too often, and will not try again. */
  gaveUp?: (wait: Wait) => void;
  now?: () => number;
}

const MAX_WAITS = 50;
const MAX_TEXT = 600_000;
const MAX_SKILLS = 10;
const MAX_SESSION = 100;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
// Node timers overflow above about 24.8 days. Looking again every hour also copes with a sleeping computer.
const LONGEST_TIMER = HOUR;
// A chat is never asked sooner than this, so a time that is already here still gets a moment's pause.
const MIN_AHEAD = 5_000;
// Gap between the starts of two different chats, so they do not all hit the provider at once.
const START_GAP = 2_000;
const BUSY_RECHECK = MINUTE;
const CRASH_RECHECK = MINUTE;
// When the model cannot say when it is free, ask again in a minute rather than hammer the provider.
const READY_FALLBACK = MINUTE;
// After failed starts: 5, 15, 30 minutes, then an hour each time.
const BACKOFF = [5 * MINUTE, 15 * MINUTE, 30 * MINUTE, HOUR];
const MAX_TRIES = 12;
const MAX_AGE = 2 * DAY;
const MAX_RETRY_AHEAD = DAY;

function validSession(id: unknown): id is string {
  return typeof id === "string" && id.length >= 1 && id.length <= MAX_SESSION;
}

function validSkills(skills: unknown): skills is string[] {
  return Array.isArray(skills) && skills.length <= MAX_SKILLS && skills.every((id) => typeof id === "string" && id.length < 200);
}

function validTime(value: unknown): value is string {
  return typeof value === "string" && !Number.isNaN(Date.parse(value));
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function snapshot(wait: Wait): Wait {
  return { ...wait };
}

/** A saved row with the known fields only, so nothing unexpected comes back into the list. */
function clean(row: Wait): Wait {
  const wait: Wait = { sessionId: row.sessionId, text: row.text, model: row.model, since: row.since, at: row.at, tries: row.tries, state: row.state };
  if (row.mode !== undefined) wait.mode = row.mode;
  if (row.skills !== undefined) wait.skills = row.skills;
  return wait;
}

/** A saved row is kept only when every field has the right shape. Other rows are dropped one by one. */
function validRow(row: Wait): boolean {
  return validSession(row.sessionId)
    && typeof row.text === "string" && row.text.length > 0 && row.text.length <= MAX_TEXT
    && typeof row.model === "string" && row.model.length > 0
    && (row.mode === undefined || typeof row.mode === "string")
    && (row.skills === undefined || validSkills(row.skills))
    && validTime(row.since) && validTime(row.at)
    && Number.isInteger(row.tries) && row.tries >= 0
    && (row.state === "waiting" || row.state === "starting");
}

export class Waits {
  private readonly deps: WaitDeps;
  private readonly waits = new Map<string, Wait>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  /** The next start may begin no earlier than this time. */
  private gate = 0;
  private closed = false;

  constructor(deps: WaitDeps) {
    this.deps = deps;
  }

  /** Puts a chat to wait. A chat that already waits gets this new wait instead. */
  add(input: WaitInput): Wait {
    if (!input || typeof input !== "object") throw new Error("A wait needs a chat, a message and a model.");
    const { sessionId, text, model, mode, skills, at } = input;
    if (!validSession(sessionId)) throw new Error(`The chat id must be 1 to ${MAX_SESSION} characters.`);
    if (typeof text !== "string" || text.length === 0 || text.length > MAX_TEXT) throw new Error(`The message must be 1 to ${MAX_TEXT} characters.`);
    if (typeof model !== "string" || model.length === 0) throw new Error("A wait needs the model it is waiting for.");
    if (mode !== undefined && typeof mode !== "string") throw new Error("The mode must be text.");
    if (skills !== undefined && !validSkills(skills)) throw new Error("The skills must be a short list of names.");
    if (!this.waits.has(sessionId) && this.waits.size >= MAX_WAITS) throw new Error(`At most ${MAX_WAITS} chats can wait at once. Cancel one first.`);
    const now = this.now();
    const wait: Wait = {
      sessionId,
      text,
      model,
      since: iso(now),
      at: iso(Math.max(this.firstTime(model, at, now), now + MIN_AHEAD)),
      tries: 0,
      state: "waiting",
    };
    if (mode !== undefined) wait.mode = mode;
    if (skills?.length) wait.skills = skills;
    this.waits.set(sessionId, wait);
    this.save();
    this.notify(sessionId, wait);
    this.arm();
    return snapshot(wait);
  }

  /** Stops waiting. A start that is already running is not stopped, but its result no longer changes anything. */
  cancel(sessionId: string): Wait | undefined {
    const wait = this.waits.get(sessionId);
    if (!wait) return undefined;
    this.remove(sessionId, true);
    return snapshot(wait);
  }

  get(sessionId: string): Wait | undefined {
    const wait = this.waits.get(sessionId);
    return wait ? snapshot(wait) : undefined;
  }

  list(): Wait[] {
    return [...this.waits.values()].map(snapshot);
  }

  /** The started turn hit a limit again. Returns false when the chat has been given up. */
  failed(sessionId: string, retryAt?: string): boolean {
    const wait = this.waits.get(sessionId);
    if (!wait) return false;
    const now = this.now();
    const asked = typeof retryAt === "string" ? Date.parse(retryAt) : NaN;
    const floor = Number.isNaN(asked) || asked <= now ? undefined : Math.min(asked, now + MAX_RETRY_AHEAD);
    return this.retry(wait, floor);
  }

  /** Other words for the next try: the first ones are in the chat already. */
  continueWith(sessionId: string, text: string): void {
    const wait = this.waits.get(sessionId);
    if (!wait || wait.text === text) return;
    wait.text = text;
    this.save();
  }

  /** Changes the permission mode for the next try. `next` gets the mode it has now. */
  setMode(sessionId: string, next: (mode: string | undefined) => string): void {
    const wait = this.waits.get(sessionId);
    if (!wait) return;
    wait.mode = next(wait.mode);
    this.save();
  }

  /** The turn went well: nothing is left to wait for. */
  done(sessionId: string): void {
    if (!this.waits.has(sessionId)) return;
    this.remove(sessionId, true);
  }

  /** After an engine start: reads the saved list and sets the timer. */
  resume(): void {
    const now = this.now();
    const file = this.deps.file();
    const saved = readJsonOrSetAside<{ waits?: unknown }>(file);
    const [rows] = keepWhole<Wait>(file, saved, [saved?.waits], validRow);
    this.waits.clear();
    for (const row of rows) {
      if (this.waits.size >= MAX_WAITS) break;
      if (!this.waits.has(row.sessionId)) this.waits.set(row.sessionId, clean(row));
    }
    for (const wait of [...this.waits.values()]) {
      if (wait.state !== "starting") continue;
      // The engine stopped during a start, so the turn may already be running. Do not start it blindly: ask again in a
      // minute, and count the try.
      wait.tries += 1;
      wait.state = "waiting";
      wait.at = iso(now + CRASH_RECHECK);
      if (this.exhausted(wait, now)) {
        this.waits.delete(wait.sessionId);
        this.deps.gaveUp?.(snapshot(wait));
      }
    }
    this.save();
    this.arm();
  }

  close(): void {
    this.closed = true;
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
  }

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  /** The first ask: the given time when it is valid, in the future and within a day; else when the model is ready. */
  private firstTime(model: string, at: unknown, now: number): number {
    if (typeof at === "string") {
      const given = Date.parse(at);
      if (given > now && given - now <= DAY) return given;
    }
    return this.readyMs(model, now);
  }

  private readyMs(model: string, now: number): number {
    let answer: string | undefined;
    try {
      answer = this.deps.readyAt(model);
    } catch {
      return now + READY_FALLBACK;
    }
    if (answer === undefined) return now;
    const ms = Date.parse(answer);
    return Number.isNaN(ms) ? now + READY_FALLBACK : ms;
  }

  private exhausted(wait: Wait, now: number): boolean {
    return wait.tries >= MAX_TRIES || now - Date.parse(wait.since) >= MAX_AGE;
  }

  /** Sets the time of a chat. It is never sooner than a few seconds from now. */
  private moveTo(wait: Wait, ms: number): void {
    wait.at = iso(Math.max(ms, this.now() + MIN_AHEAD));
    this.save();
    this.notify(wait.sessionId, wait);
    this.arm();
  }

  /** Counts a failed attempt and waits again, or gives up. Returns false when it has given up. */
  private retry(wait: Wait, floor: number | undefined): boolean {
    const now = this.now();
    wait.tries += 1;
    if (this.exhausted(wait, now)) {
      this.giveUp(wait);
      return false;
    }
    const delay = BACKOFF[Math.min(wait.tries - 1, BACKOFF.length - 1)];
    wait.state = "waiting";
    this.moveTo(wait, Math.max(now + delay, floor ?? 0));
    return true;
  }

  private giveUp(wait: Wait): void {
    this.remove(wait.sessionId, true);
    this.deps.gaveUp?.(snapshot(wait));
  }

  /** Drops a chat from the list. announce is false when the apps should not hear about it. */
  private remove(sessionId: string, announce: boolean): void {
    this.waits.delete(sessionId);
    this.save();
    if (announce) this.notify(sessionId, undefined);
    this.arm();
  }

  /** One timer for the whole list, set to the nearest time. It is never longer than an hour. */
  private arm(): void {
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    if (this.closed) return;
    const times = [...this.waits.values()].filter((wait) => wait.state === "waiting").map((wait) => Date.parse(wait.at));
    if (times.length === 0) return;
    const when = Math.max(Math.min(...times), this.gate);
    this.armIn(Math.min(Math.max(0, when - this.now()), LONGEST_TIMER));
  }

  private armIn(delay: number): void {
    if (this.closed) return;
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.onTimer(), delay);
    this.timer.unref?.();
  }

  private onTimer(): void {
    this.timer = undefined;
    try {
      this.tick();
    } catch {
      // Saving failed. The list is looked at again in a minute.
      this.armIn(BUSY_RECHECK);
    }
  }

  /** Looks at every chat that is due, oldest first. */
  private tick(): void {
    if (this.closed) return;
    const now = this.now();
    const due = [...this.waits.values()]
      .filter((wait) => wait.state === "waiting" && Date.parse(wait.at) <= now)
      .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
    for (const wait of due) {
      if (this.waits.get(wait.sessionId) !== wait) continue;
      try {
        if (!this.checkDue(wait, now)) continue;
        if (now < this.gate) break;
        this.gate = now + START_GAP;
        this.begin(wait);
      } catch {
        // One broken chat must not stop the others. It is looked at again in a minute.
        this.moveTo(wait, now + BUSY_RECHECK);
      }
    }
    this.arm();
  }

  /** Returns true when the chat should start now. Anything else it does itself: drop, give up or move the time. */
  private checkDue(wait: Wait, now: number): boolean {
    if (!this.deps.exists(wait.sessionId)) {
      this.remove(wait.sessionId, false);
      return false;
    }
    if (this.exhausted(wait, now)) {
      this.giveUp(wait);
      return false;
    }
    if (this.deps.busy(wait.sessionId)) {
      this.moveTo(wait, now + BUSY_RECHECK);
      return false;
    }
    const ready = this.readyMs(wait.model, now);
    if (ready > now) {
      this.moveTo(wait, ready);
      return false;
    }
    return true;
  }

  private begin(wait: Wait): void {
    wait.state = "starting";
    this.save();
    this.notify(wait.sessionId, wait);
    let starting: Promise<void>;
    try {
      starting = Promise.resolve(this.deps.start(snapshot(wait)));
    } catch (err) {
      starting = Promise.reject(err);
    }
    // Success keeps the chat "starting" until the app calls done() or failed().
    starting.then(
      () => undefined,
      () => this.startFailed(wait),
    );
  }

  private startFailed(wait: Wait): void {
    // A chat cancelled or replaced during the start is not brought back by this late failure.
    if (this.closed || this.waits.get(wait.sessionId) !== wait) return;
    try {
      this.retry(wait, undefined);
    } catch {
      this.armIn(BUSY_RECHECK);
    }
  }

  private notify(sessionId: string, wait: Wait | undefined): void {
    try {
      this.deps.changed(sessionId, wait ? snapshot(wait) : undefined);
    } catch {
      // An app that fails to show the change must not stop the wait.
    }
  }

  private save(): void {
    writeJson(this.deps.file(), { waits: [...this.waits.values()] }, { mode: 0o600 });
  }
}
