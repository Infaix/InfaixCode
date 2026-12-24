import { inflateRawSync } from "node:zlib";

/** Reads single files out of a zip archive in memory. Nothing is written to disk, so a hostile name cannot go anywhere. */
export class Zip {
  private data: Buffer;
  private entries = new Map<string, { method: number; packed: number; size: number; at: number }>();

  constructor(data: Buffer, maxEntries = 20_000) {
    this.data = data;
    // The list of files sits at the end, behind a comment of up to 64 KB.
    let end = data.length - 22;
    const last = Math.max(0, end - 65_535);
    while (end >= last && data.readUInt32LE(end) !== 0x06054b50) end--;
    if (end < last || end < 0) throw new Error("this is not a zip file");
    const count = data.readUInt16LE(end + 10);
    let at = data.readUInt32LE(end + 16);
    if (count > maxEntries) throw new Error("the archive has too many files");
    for (let index = 0; index < count; index++) {
      if (at + 46 > data.length || data.readUInt32LE(at) !== 0x02014b50) throw new Error("the archive is damaged");
      const name = data.toString("utf8", at + 46, at + 46 + data.readUInt16LE(at + 28));
      this.entries.set(name, { method: data.readUInt16LE(at + 10), packed: data.readUInt32LE(at + 20), size: data.readUInt32LE(at + 24), at: data.readUInt32LE(at + 42) });
      at += 46 + data.readUInt16LE(at + 28) + data.readUInt16LE(at + 30) + data.readUInt16LE(at + 32);
    }
  }

  names(): string[] {
    return [...this.entries.keys()];
  }

  /** The file's bytes, or undefined when it is not there. Larger than `max` is refused, whatever the archive claims. */
  read(name: string, max: number): Buffer | undefined {
    const entry = this.entries.get(name);
    if (!entry) return undefined;
    if (entry.size > max || (entry.method === 0 && entry.packed > max)) throw new Error(`${name} is too large`);
    if (entry.at + 30 > this.data.length || this.data.readUInt32LE(entry.at) !== 0x04034b50) throw new Error("the archive is damaged");
    const from = entry.at + 30 + this.data.readUInt16LE(entry.at + 26) + this.data.readUInt16LE(entry.at + 28);
    const packed = this.data.subarray(from, from + entry.packed);
    if (entry.method === 0) return Buffer.from(packed);
    if (entry.method !== 8) throw new Error(`${name} is packed in a way this app cannot read`);
    return inflateRawSync(packed, { maxOutputLength: Math.max(max, 1) });
  }
}
