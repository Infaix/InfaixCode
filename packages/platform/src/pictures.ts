// Pictures that go along with a message. The message itself holds only a mark with the picture's fingerprint, so chats stay
// small and everything that reads them still sees text. The picture is put in when the message goes to a model.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { dataPath, ensureDir } from "./paths.ts";

export const MAX_PICTURE = 5_000_000;
const MARK = /\n*\[Attached picture: ([^\]\n]{0,200})\]\(infaix-picture:([0-9a-f]{64}\.(?:png|jpg|webp|gif))\)/g;
const TYPES: Record<string, string> = { png: "image/png", jpg: "image/jpeg", webp: "image/webp", gif: "image/gif" };

const folder = () => dataPath("pictures");

/** What kind of picture it is, by its first bytes. A name can say anything. */
export function pictureType(data: Buffer): "png" | "jpg" | "webp" | "gif" | undefined {
  if (data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "png";
  if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return "jpg";
  if (data.toString("latin1", 0, 4) === "RIFF" && data.toString("latin1", 8, 12) === "WEBP") return "webp";
  if (/^GIF8[79]a/.test(data.toString("latin1", 0, 6))) return "gif";
  return undefined;
}

/** Keeps a picture and gives its mark for the message. */
export function keepPicture(name: string, data: Buffer): { id: string; mark: string } {
  const type = pictureType(data);
  if (!type) throw new Error("This is not a PNG, JPEG, WebP or GIF picture");
  if (data.length > MAX_PICTURE) throw new Error(`The picture has ${(data.length / 1e6).toFixed(1)} MB. Up to ${MAX_PICTURE / 1e6} MB can be sent`);
  const id = `${createHash("sha256").update(data).digest("hex")}.${type}`;
  const file = path.join(folder(), id);
  if (!readPicture(id)) {
    ensureDir(folder());
    const fresh = `${file}.${process.pid}.new`;
    fs.writeFileSync(fresh, data, { mode: 0o600 });
    fs.renameSync(fresh, file);
  }
  // Kept from today on, also when it was there from an older message.
  fs.utimesSync(file, new Date(), new Date());
  return { id, mark: `\n\n[Attached picture: ${name.replace(/[\]\r\n]/g, " ").slice(0, 200)}](infaix-picture:${id})` };
}

/** The picture behind a mark, or undefined when it is gone or not what the mark says. */
export function readPicture(id: string): Buffer | undefined {
  if (!/^[0-9a-f]{64}\.(png|jpg|webp|gif)$/.test(id)) return undefined;
  try {
    const data = fs.readFileSync(path.join(folder(), id));
    return createHash("sha256").update(data).digest("hex") === id.slice(0, 64) ? data : undefined;
  } catch {
    return undefined;
  }
}

export const picturePath = (id: string): string => path.join(folder(), id);
export const hasPictures = (text: string): boolean => text.includes("](infaix-picture:");

/** Each mark in a text replaced by something else. */
export function replacePictures(text: string, by: (name: string, id: string) => string): string {
  return hasPictures(text) ? text.replace(MARK, (_, name: string, id: string) => by(name, id)) : text;
}

export type Part = { type: "text"; text: string } | { type: "image_url"; image_url: { url: string } };

/** A model gets the newest ones. Older pictures cost as much again with every step and rarely matter. */
const MOST = 8;
const MOST_BYTES = 18_000_000;

/** Messages the way a model takes them: pictures in place of their marks, or words when it cannot see. */
export function withPictures<M extends { role: string; content: string | null }>(messages: M[], sees: boolean): Array<Omit<M, "content"> & { content: string | null | Part[] }> {
  let [count, bytes] = [0, 0];
  const out: Array<Omit<M, "content"> & { content: string | null | Part[] }> = [];
  for (const message of [...messages].reverse()) {
    // Only what a person attached. A mark in the output of a tool is just text.
    if (message.role !== "user" || !message.content || !hasPictures(message.content)) {
      out.push(message);
      continue;
    }
    const parts: Part[] = [];
    const text = replacePictures(message.content, (name, id) => {
      if (!sees) return `\n\n[Picture "${name}": you cannot see it. Say so if it matters]`;
      if (count >= MOST) return `\n\n[Picture "${name}" was shown earlier]`;
      const data = readPicture(id);
      if (!data) return `\n\n[Picture "${name}" is not on this computer any more]`;
      if (bytes + data.length > MOST_BYTES) return `\n\n[Picture "${name}" was left out: too much at once]`;
      count += 1;
      bytes += data.length;
      parts.push({ type: "image_url", image_url: { url: `data:${TYPES[id.slice(65)]};base64,${data.toString("base64")}` } });
      return `\n\n[Picture ${parts.length}: ${name}]`;
    }).trim();
    out.push({ ...message, content: parts.length ? [{ type: "text", text }, ...parts] : text });
  }
  return out.reverse();
}

/** Removes pictures that were not sent or whose chat is gone. A message can wait two days for a model, so not earlier. `used` says whether a stored message still has it. */
export function tidyPictures(used: (id: string) => boolean, olderThanMs = 3 * 24 * 3_600_000, now = Date.now()): number {
  let gone = 0;
  let names: string[];
  try {
    names = fs.readdirSync(folder());
  } catch {
    return 0;
  }
  for (const name of names) {
    try {
      const file = path.join(folder(), name);
      if (now - fs.statSync(file).mtimeMs < olderThanMs || (/^[0-9a-f]{64}\.\w+$/.test(name) && used(name))) continue;
      fs.rmSync(file);
      gone += 1;
    } catch {
      // in use; next time
    }
  }
  return gone;
}
