// node apps/updater/src/main.ts check | apply | finish | stop [--force]
// Prints one JSON object per line: {"step", "detail"} while working, then {"result"} or {"error"}.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { apply, check, finish, stopEngine } from "./update.ts";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const say = (value: unknown) => process.stdout.write(`${JSON.stringify(value)}\n`);
const report = (step: string, detail?: string) => say({ step, detail });

try {
  const command = process.argv[2];
  if (command === "check") say({ result: await check(repo) });
  else if (command === "apply") say({ result: await apply(repo, report) });
  else if (command === "finish") say({ result: { backup: await finish("update", report) } });
  else if (command === "stop") say({ result: await stopEngine(report, process.argv[3] === "--force") });
  else throw new Error("use check, apply, finish or stop");
} catch (err) {
  say({ error: err instanceof Error ? err.message : String(err) });
  process.exitCode = 1;
}
