import { randomBytes } from "node:crypto";

// ULID: 48-bit time + 80-bit randomness, Crockford base32, monotonic within a millisecond.
const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

let lastTime = 0;
let lastRandom: number[] = [];

function encodeTime(time: number): string {
  let out = "";
  for (let i = 0; i < 10; i++) {
    out = ALPHABET[time % 32] + out;
    time = Math.floor(time / 32);
  }
  return out;
}

export function ulid(now: number = Date.now()): string {
  let random: number[];
  // The clock can be set back. Ids still have to sort after the ones before them: clients ask for what came after an id.
  now = Math.max(now, lastTime);
  if (now === lastTime && lastRandom.length > 0) {
    random = lastRandom.slice();
    for (let i = random.length - 1; i >= 0; i--) {
      if (random[i] < 31) {
        random[i] += 1;
        break;
      }
      random[i] = 0;
    }
  } else {
    random = Array.from(randomBytes(16), (byte) => byte % 32);
    lastTime = now;
  }
  lastRandom = random;
  return encodeTime(now) + random.map((n) => ALPHABET[n]).join("");
}
