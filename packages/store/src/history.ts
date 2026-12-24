// What the model gets to see of a session when the next message arrives: the words, and the tool calls with their results.
import type { HistoryMessage, InfaixEvent } from "#contracts";
import type { Db } from "./db.ts";
import { rowToEvent } from "./events.ts";
import type { EventRow } from "./events.ts";

const TYPES = ["message.user", "message.assistant.final", "tool.requested", "tool.finished", "context.compacted"];
const MAX_EVENTS = 4_000;
/** Results of the last turn are what the next message is usually about. Older ones only remind the model what it did. */
const LAST_TURN_RESULT = 4_000;
const OLDER_RESULT = 300;
/** All results together, newest first: about 6,000 tokens, so a model with room for 32,000 can still work. */
const ALL_RESULTS = 24_000;
/** Less than this of a result says nothing. */
const LEAST_RESULT = 200;
const LONG_ARGUMENT = 1_000;
const OLDER_ARGUMENT = 300;

const LOST = "[No result: the run ended before this finished. It may or may not have taken effect.]";

interface Call {
  id: string;
  name: string;
  args: unknown;
  output?: string;
}

type Step = { role: "user"; content: string } | { role: "assistant"; content: string; calls: Call[] };

function shorten(text: string, max: number): string {
  if (text.length <= max) return text;
  const head = Math.floor(max * 0.4);
  return `${text.slice(0, head)}\n...[${text.length - max} characters left out here]...\n${text.slice(head - max)}`;
}

function parsed(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return {};
  }
}

/** A file the model wrote is on disk. Sending all of it again with every message only costs money. */
function shortArguments(value: unknown, max: number): unknown {
  if (typeof value === "string") return value.length > max ? `[${value.length} characters, not repeated here. Read the file to see them.]` : value;
  if (Array.isArray(value)) return value.map((item) => shortArguments(item, max));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, shortArguments(item, max)]));
  return value;
}

export function historyFromEvents(events: InfaixEvent[]): HistoryMessage[] {
  let steps: Step[] = [];
  let open: Extract<Step, { role: "assistant" }> | undefined;
  const say = (role: "user" | "assistant", content: string) => {
    open = undefined;
    if (role === "user") steps.push({ role, content });
    else steps.push((open = { role, content, calls: [] }));
  };
  for (const event of events) {
    const payload = (event.payload ?? {}) as Record<string, unknown>;
    if (event.type === "message.user") {
      if (payload.text) say("user", String(payload.text));
    } else if (event.type === "message.assistant.final") {
      say("assistant", String(payload.content ?? ""));
    } else if (event.type === "tool.requested") {
      if (!open) say("assistant", "");
      open!.calls.push({ id: String(payload.id), name: String(payload.name ?? "tool"), args: payload.arguments ?? {} });
    } else if (event.type === "tool.finished") {
      // A result without its call is left out: providers refuse a conversation that has one.
      const call = open?.calls.find((item) => item.id === String(payload.id) && item.output === undefined);
      if (call) call.output = String(payload.output ?? "");
    } else if (event.type === "context.compacted" && typeof payload.summary === "string" && payload.summary) {
      // A compaction replaces earlier history with its summary plus the turns it kept verbatim.
      steps = [];
      say("user", `[Conversation summary]\n${payload.summary}`);
      for (const m of Array.isArray(payload.kept) ? (payload.kept as Array<Partial<HistoryMessage> | null>) : []) {
        const content = typeof m?.content === "string" ? m.content : "";
        if (m?.role === "tool") {
          const call = open?.calls.find((item) => item.id === m.tool_call_id && item.output === undefined);
          if (call) call.output = content;
        } else if (m?.role === "user" && content) say("user", content);
        else if (m?.role === "assistant") {
          say("assistant", content);
          for (const call of m.tool_calls ?? []) open!.calls.push({ id: call.id, name: call.function.name, args: parsed(call.function.arguments) });
        }
      }
      // A step whose tools still ran when it was summarised goes on; anything else starts anew.
      if (open?.calls.every((call) => call.output !== undefined)) open = undefined;
    }
  }

  const lastTurn = steps.findLastIndex((step) => step.role === "user");
  let room = ALL_RESULTS;
  const turns: HistoryMessage[][] = [];
  for (let at = steps.length - 1; at >= 0; at -= 1) {
    const step = steps[at];
    if (step.role === "user") {
      turns.push([{ role: "user", content: step.content }]);
      continue;
    }
    if (!step.calls.length) {
      if (step.content) turns.push([{ role: "assistant", content: step.content }]);
      continue;
    }
    // Ids repeat between turns with some providers, and a result belongs to exactly one call.
    const ids = step.calls.map((_, n) => `past_${at}_${n}`);
    const results: string[] = [];
    for (let n = step.calls.length - 1; n >= 0; n -= 1) {
      const whole = step.calls[n].output ?? LOST;
      const most = Math.min(at > lastTurn ? LAST_TURN_RESULT : OLDER_RESULT, room);
      if (whole.length > most && most < LEAST_RESULT) {
        results[n] = "[Old output, not repeated here. Read or search again if you need it.]";
        continue;
      }
      results[n] = shorten(whole, most);
      room -= Math.min(whole.length, most);
    }
    turns.push([
      {
        role: "assistant",
        content: step.content || null,
        tool_calls: step.calls.map((call, n) => ({ id: ids[n], type: "function", function: { name: call.name, arguments: JSON.stringify(shortArguments(call.args, at > lastTurn ? LONG_ARGUMENT : OLDER_ARGUMENT)) } })),
      },
      ...results.map((content, n): HistoryMessage => ({ role: "tool", tool_call_id: ids[n], content })),
    ]);
  }
  return turns.reverse().flat();
}

/** The newest part of a session, from its last summary on. */
export function sessionHistory(db: Db, sessionId: string): HistoryMessage[] {
  const marks = TYPES.map(() => "?").join(",");
  const rows = db
    .prepare(
      `SELECT * FROM events WHERE session_id = ? AND type IN (${marks})
       AND id >= COALESCE((SELECT MAX(id) FROM events WHERE session_id = ? AND type = 'context.compacted'), '')
       ORDER BY id DESC LIMIT ?`,
    )
    .all(sessionId, ...TYPES, sessionId, MAX_EVENTS) as unknown as EventRow[];
  const events = rows.reverse().map(rowToEvent);
  // Cut in the middle of a turn: begin with a whole one.
  const start = rows.length === MAX_EVENTS ? Math.max(0, events.findIndex((event) => event.type === "message.user" || event.type === "context.compacted")) : 0;
  return historyFromEvents(events.slice(start));
}
