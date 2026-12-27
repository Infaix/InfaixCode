// Files that go along with a message. Pictures are kept as they are; PDFs and Office files become text. Reading those is
// done in a program of its own with a time and memory limit, because a file can be made to be slow or huge.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ApiError, ErrorCodes } from "#contracts";
import { keepPicture, pictureType, spawnNode } from "#platform";

export const MAX_ATTACHED = 20_000_000;
const TIME_MS = 30_000;
const MOST_OUT = 8_000_000;
/** About 60,000 tokens, the same as for all text files of one message. */
const MAX_TEXT = 240_000;

export type AttachAnswer = { text?: string; note?: string; error?: string };
export type Attachment = { kind: "picture"; name: string; id: string; mark: string } | { kind: "text"; name: string; text: string; note?: string };

const bad = (message: string) => new ApiError(ErrorCodes.BAD_REQUEST, message);
let reading = 0;

export async function takeAttachment(input: Record<string, unknown>): Promise<Attachment> {
  const name = typeof input.name === "string" ? path.basename(input.name.replaceAll("\\", "/")).slice(0, 200) : "";
  if (!name || typeof input.data !== "string" || !input.data) throw bad("'name' and 'data' are required");
  if (input.data.length > MAX_ATTACHED * 1.4) throw bad(`${name} is too large. Up to ${MAX_ATTACHED / 1e6} MB can be read`);
  const data = Buffer.from(input.data, "base64");
  if (pictureType(data)) {
    try {
      return { kind: "picture", name, ...keepPicture(name, data) };
    } catch (err) {
      throw bad(`${name}: ${(err as Error).message}`);
    }
  }
  if (reading >= 4) throw new ApiError(ErrorCodes.CONFLICT, "Other files are still being read. Try again in a moment", 409);
  const answer = await readApart(name, data);
  if (answer.error || !answer.text) throw bad(`${name}: ${answer.error ?? "There is no text in this file."}`);
  const cut = answer.text.length > MAX_TEXT;
  const note = [answer.note, cut ? "Only the first part fits in a message." : ""].filter(Boolean).join(" ");
  return { kind: "text", name, text: cut ? answer.text.slice(0, MAX_TEXT) : answer.text, ...(note ? { note } : {}) };
}

/** Its own memory limit, and none of the engine's environment: the file decides what happens in there. */
function readApart(name: string, data: Buffer): Promise<AttachAnswer> {
  reading += 1;
  return new Promise<AttachAnswer>((resolve) => {
    const child = spawnNode(fileURLToPath(new URL("./attach-worker.ts", import.meta.url)), {
      env: { SystemRoot: process.env.SystemRoot, NODE_OPTIONS: "--max-old-space-size=512" },
      stdio: ["pipe", "pipe", "ignore"],
    });
    const timer = setTimeout(() => (child.kill("SIGKILL"), resolve({ error: "Reading it took too long, so it was stopped." })), TIME_MS);
    const out: Buffer[] = [];
    let size = 0;
    child.stdout!.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MOST_OUT) child.kill("SIGKILL");
      else out.push(chunk);
    });
    const failed: AttachAnswer = { error: "It could not be read. It may be damaged or very large." };
    child.on("error", () => (clearTimeout(timer), resolve(failed)));
    child.on("close", (code) => {
      clearTimeout(timer);
      try {
        resolve(code === 0 ? (JSON.parse(Buffer.concat(out).toString("utf8")) as AttachAnswer) : failed);
      } catch {
        resolve(failed);
      }
    });
    // It may end before it has read everything.
    child.stdin!.on("error", () => undefined);
    child.stdin!.write(`${name.replace(/[\r\n]/g, " ")}\n`);
    child.stdin!.end(data);
  }).finally(() => (reading -= 1));
}
