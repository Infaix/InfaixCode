import { createServer } from "node:net";
import type { AddressInfo } from "node:net";
import type { ChildProcess } from "node:child_process";
import { killTree } from "../packages/platform/src/process.ts";

/** A port that Windows lets us use now. A made-up number can be taken, or reserved by the system. */
export async function freePort(): Promise<string> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return String(port);
}

/** Ends a program and waits until it is gone. One that already ended sends no second "exit" event, so waiting for it would never end. */
export async function stopChild(child: ChildProcess | undefined): Promise<void> {
  if (!child || child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  const gone = new Promise((resolve) => child.once("exit", resolve));
  killTree(child);
  await gone;
}

// Engines that tests start must not ask GitHub for newer skills.
process.env.INFAIX_SKILL_SYNC = "0";
