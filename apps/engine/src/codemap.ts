// The code map: which files refer to which, read from their import lines. Nothing is run and no model is asked.
import path from "node:path";
import { Worker } from "node:worker_threads";
import { ApiError, ErrorCodes } from "#contracts";
import { requireProjectDir } from "./files.ts";

const TIME_MS = 60_000;
const KEEP_ROOTS = 4;

export interface CodeMap {
  root: string;
  files: Array<{ path: string; lines: number }>;
  /** From, to: places in `files`. */
  links: Array<[number, number]>;
  /** Packages from outside the project, with the files that use them. */
  packages: Array<{ name: string; users: number[] }>;
  total: number;
  note?: string;
}

/** What one file says it needs, kept between maps while the file stays the same. */
export interface FileRefs {
  stamp: string;
  lines: number;
  refs: string[];
}

export interface MapJob {
  root: string;
  known: Record<string, FileRefs>;
}

export interface MapAnswer {
  map: Omit<CodeMap, "root">;
  known: Record<string, FileRefs>;
}

const seen = new Map<string, Record<string, FileRefs>>();
const working = new Map<string, Promise<CodeMap>>();

export function codeMap(root: unknown): Promise<CodeMap> {
  const real = requireProjectDir(typeof root === "string" ? root : "");
  // Opened twice at once: one reading serves both.
  const busy = working.get(real);
  if (busy) return busy;
  const job = read(real).finally(() => working.delete(real));
  working.set(real, job);
  return job;
}

async function read(real: string): Promise<CodeMap> {
  const answer = await new Promise<MapAnswer>((resolve, reject) => {
    const worker = new Worker(new URL("./codemap-worker.ts", import.meta.url), { workerData: { root: real, known: seen.get(real) ?? {} } satisfies MapJob });
    const timer = setTimeout(() => {
      void worker.terminate();
      reject(new ApiError(ErrorCodes.BAD_REQUEST, "Reading the project took more than a minute. Open a smaller folder, or try again: a second try is faster", 503));
    }, TIME_MS);
    // Kept as it comes, so a try that ran out of time was not for nothing.
    worker.on("message", (message: { known?: Record<string, FileRefs>; answer?: MapAnswer }) => {
      if (message.known) remember(real, { ...seen.get(real), ...message.known });
      if (message.answer) {
        clearTimeout(timer);
        remember(real, message.answer.known);
        resolve(message.answer);
      }
    });
    worker.on("error", (err) => {
      clearTimeout(timer);
      reject(new ApiError(ErrorCodes.BAD_REQUEST, `The code map failed: ${err.message}`, 500));
    });
    worker.on("exit", () => {
      clearTimeout(timer);
      // Does nothing once it has answered.
      reject(new ApiError(ErrorCodes.BAD_REQUEST, "Reading the project stopped early. Try again", 500));
    });
  });
  return { root: real, ...answer.map };
}

function remember(root: string, known: Record<string, FileRefs>): void {
  seen.delete(root);
  seen.set(root, known);
  for (const old of seen.keys()) {
    if (seen.size <= KEEP_ROOTS) break;
    seen.delete(old);
  }
}
