// Bounded tool output. Keeps the start and the end: build and test commands put the error last.

/** Shorten text to about `max` characters, keeping 40% from the start and 60% from the end. */
export function headTail(text: string, max: number): string {
  if (text.length <= max) return text;
  const head = Math.floor(max * 0.4);
  const tail = max - head;
  return `${text.slice(0, head)}\n...[${text.length - max} characters left out here]...\n${text.slice(-tail)}`;
}

/** Collects a stream without holding all of it: a fixed head plus a rolling tail. */
export class HeadTailBuffer {
  private head = "";
  private tail = "";
  private seen = 0;
  private readonly headMax: number;
  private readonly tailMax: number;

  constructor(headMax: number, tailMax: number) {
    this.headMax = headMax;
    this.tailMax = tailMax;
  }

  push(chunk: string): void {
    this.seen += chunk.length;
    const room = this.headMax - this.head.length;
    if (room > 0) {
      this.head += chunk.slice(0, room);
      chunk = chunk.slice(room);
    }
    if (!chunk) return;
    this.tail += chunk;
    // Trim in batches so a chatty command does not copy the tail on every line.
    if (this.tail.length > this.tailMax * 2) this.tail = this.tail.slice(-this.tailMax);
  }

  /** Something had to be left out. */
  get cut(): boolean {
    return this.seen > this.headMax + this.tailMax;
  }

  text(): string {
    const tail = this.tail.slice(-this.tailMax);
    const omitted = this.seen - this.head.length - tail.length;
    return omitted > 0 ? `${this.head}\n...[${omitted} characters left out here]...\n${tail}` : this.head + tail;
  }
}
