// Idempotency-Key: a client that lost the answer to a request (timeout, dropped connection) can send it again and
// get the first answer, instead of starting a second, possibly paid, turn. Kept in memory for an hour.
import { createHash } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { ApiError, ErrorCodes } from "#contracts";

const KEEP_MS = 60 * 60 * 1000;
const MAX_KEYS = 500;

interface Entry {
  at: number;
  /** Hash of the request body, known once it has been read. */
  body?: string;
  answer: Promise<{ status: number; text: string }>;
}

export class IdempotencyKeys {
  private readonly entries = new Map<string, Entry>();

  /**
   * Returns true when the request was answered from an earlier one. Otherwise the coming answer is recorded.
   * `readRaw` reads this request's body, to refuse a key that is reused for something else.
   */
  async replay(req: IncomingMessage, res: ServerResponse, pathname: string, readRaw: () => Promise<string>): Promise<boolean> {
    const key = req.headers["idempotency-key"];
    if (req.method !== "POST" || typeof key !== "string" || !key) return false;
    if (key.length > 200) throw new ApiError(ErrorCodes.BAD_REQUEST, "Idempotency-Key is too long");
    const now = Date.now();
    for (const [id, entry] of this.entries) if (now - entry.at > KEEP_MS || this.entries.size > MAX_KEYS) this.entries.delete(id);

    const id = `${pathname} ${key}`;
    const known = this.entries.get(id);
    const entry: Entry = known ?? { at: now, answer: this.record(res, id) };
    if (!known) this.entries.set(id, entry);
    const body = createHash("sha256").update(await readRaw()).digest("hex");
    if (!known) {
      entry.body = body;
      return false;
    }
    if (known.body && known.body !== body) throw new ApiError(ErrorCodes.BAD_REQUEST, "this Idempotency-Key was used for a different request", 422);
    const { status, text } = await known.answer;
    res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text), "idempotency-replayed": "true" });
    res.end(text);
    return true;
  }

  /** Watches the response go out. Failures are forgotten, so trying again really tries again. */
  private record(res: ServerResponse, id: string): Promise<{ status: number; text: string }> {
    return new Promise((resolve) => {
      const end = res.end.bind(res) as (...args: unknown[]) => ServerResponse;
      res.end = ((...args: unknown[]) => {
        if (res.statusCode >= 300) this.entries.delete(id);
        resolve({ status: res.statusCode, text: typeof args[0] === "string" ? args[0] : "" });
        return end(...args);
      }) as typeof res.end;
    });
  }
}
