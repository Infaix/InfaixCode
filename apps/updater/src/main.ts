// node apps/updater/src/main.ts check | apply | finish [--quiet] | stop [--force] | release <app folder> [--backup]
// Prints one JSON object per line: {"step", "detail"} while working, then {"result"} or {"error"}.
// A copy that the Windows installer made updates from signed releases, a git checkout from its own remote.
import fs from "node:fs";
import { APP_ROOT, RELEASE_FILE } from "#platform";
import * as installed from "./release.ts";
import { apply, check, finish, stopEngine } from "./update.ts";

const say = (value: unknown) => process.stdout.write(`${JSON.stringify(value)}\n`);
const report = (step: string, detail?: string) => say({ step, detail });
const setup = fs.existsSync(RELEASE_FILE);

try {
  const [command, ...rest] = process.argv.slice(2);
  if (command === "check") say({ result: setup ? await installed.check() : await check(APP_ROOT) });
  else if (command === "apply") say({ result: setup ? await installed.apply(report) : await apply(APP_ROOT, report) });
  else if (command === "finish") say({ result: setup ? await installed.finish(report, !rest.includes("--quiet")) : { backup: await finish("update", report) } });
  else if (command === "stop") say({ result: await stopEngine(report, rest.includes("--force")) });
  else if (command === "release" && rest[0]) {
    const answer = await installed.release(rest[0], report, rest.includes("--backup"));
    say({ result: answer });
    // The installer reads only this number.
    process.exitCode = answer === "stopped" ? 0 : answer === "working" ? 3 : 4;
  } else throw new Error("use check, apply, finish, stop or release <folder>");
} catch (err) {
  if (setup) installed.log(`failed: ${err instanceof Error ? err.message : String(err)}`);
  say({ error: err instanceof Error ? err.message : String(err) });
  process.exitCode = 1;
}
