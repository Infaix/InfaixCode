// Pictures in a chat request. Checked before any price is looked at, so nothing is reserved or sent for a bad one.
import { ApiError, ErrorCodes } from "#contracts";

/** Most pictures one request may carry. */
export const MAX_PICTURES = 8;
/** Largest picture once decoded, and the most for all of them together. */
export const MAX_PICTURE_BYTES = 5 * 1024 * 1024;
export const MAX_PICTURES_BYTES = 20 * 1024 * 1024;
/** What one picture adds to the cost estimate, in characters: 8,000 tokens, more than any provider bills for one. */
export const PICTURE_CHARS = 32_000;

export interface PictureCheck {
  /** How many pictures the messages carry. */
  count: number;
  /** Characters the pictures' data URLs take in the JSON, so the caller can leave them out of the prompt size. */
  chars: number;
}

const MIME_TYPES = ["image/png", "image/jpeg", "image/webp", "image/gif"];
const DATA_PREFIX = "data:";
const BASE64_MARK = ";base64,";
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function refuse(message: string): never {
  throw new ApiError(ErrorCodes.BAD_REQUEST, message);
}

function isBase64Code(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || (code >= 48 && code <= 57) || code === 43 || code === 47;
}

/** Checked one character at a time: a regex over megabytes of text can backtrack for a long time. */
function isBase64(text: string): boolean {
  if (text.length === 0 || text.length % 4 !== 0) return false;
  const end = text.endsWith("==") ? text.length - 2 : text.endsWith("=") ? text.length - 1 : text.length;
  for (let at = 0; at < end; at++) if (!isBase64Code(text.charCodeAt(at))) return false;
  return true;
}

/** The first bytes must be the ones the type starts with, so a text file named .png is refused. */
function matchesType(mime: string, head: Buffer): boolean {
  if (mime === "image/png") return head.subarray(0, 8).equals(PNG_SIGNATURE);
  if (mime === "image/jpeg") return head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff;
  if (mime === "image/gif") {
    const text = head.subarray(0, 6).toString("latin1");
    return text === "GIF87a" || text === "GIF89a";
  }
  if (mime === "image/webp") return head.subarray(0, 4).toString("latin1") === "RIFF" && head.subarray(8, 12).toString("latin1") === "WEBP";
  return false;
}

/** Checks one picture and adds its decoded size to the running total. Only data: URLs are allowed, since a web address would be fetched by the provider. */
function checkPicture(url: string, totals: { bytes: number }): void {
  if (!url.startsWith(DATA_PREFIX)) refuse("pictures must be sent inside the request as data, not as a web address");
  const mark = url.indexOf(BASE64_MARK);
  const mime = mark < 0 ? "" : url.slice(DATA_PREFIX.length, mark);
  if (!MIME_TYPES.includes(mime)) refuse("pictures must be PNG, JPEG, WebP or GIF");
  const data = url.slice(mark + BASE64_MARK.length);
  // Judged by length first: the largest allowed picture is this many characters, so a bigger one is not even read.
  if (data.length > Math.ceil(MAX_PICTURE_BYTES / 3) * 4) refuse("a picture is larger than 5 MB");
  if (!isBase64(data)) refuse("a picture is not valid base64 data");
  const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
  const bytes = (data.length / 4) * 3 - padding;
  if (bytes > MAX_PICTURE_BYTES) refuse("a picture is larger than 5 MB");
  if (!matchesType(mime, Buffer.from(data.slice(0, 16), "base64"))) refuse("a picture's bytes do not match its type");
  totals.bytes += bytes;
  if (totals.bytes > MAX_PICTURES_BYTES) refuse("the pictures together are larger than 20 MB");
}

/**
 * Walks the messages of a chat request. Content is a string, nothing, or a list of text and image_url parts.
 * Anything else is refused, so the gate knows what the provider will receive.
 */
export function checkPictures(messages: unknown): PictureCheck {
  const result: PictureCheck = { count: 0, chars: 0 };
  if (!Array.isArray(messages)) return result;
  const totals = { bytes: 0 };
  for (const message of messages) {
    const content = (message as { content?: unknown } | null)?.content;
    if (content === undefined || content === null || typeof content === "string") continue;
    if (!Array.isArray(content)) refuse("message content must be text or a list of text and picture parts");
    for (const part of content as Array<{ type?: unknown; text?: unknown; image_url?: unknown } | null>) {
      if (part?.type === "text" && typeof part.text === "string") continue;
      if (part?.type !== "image_url") refuse("message parts must be text or image_url");
      const image = part.image_url as { url?: unknown } | null;
      if (!image || typeof image !== "object" || typeof image.url !== "string") refuse("an image_url part needs a 'url' string");
      if (result.count >= MAX_PICTURES) refuse(`at most ${MAX_PICTURES} pictures in one request`);
      checkPicture(image.url, totals);
      result.count += 1;
      // The URL is ASCII once it has passed, so its length is its size in bytes.
      result.chars += image.url.length;
    }
  }
  return result;
}
