import { tidyDaily } from "./tidy.ts";
import fs from "node:fs";
import path from "node:path";
import { createServer } from "node:http";
import type { ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { appendEvent, expireApprovals, getSettings, openDb } from "#store";
import type { InfaixEvent } from "#contracts";
import { redactSecrets } from "#security";
import {
  dataPath,
  ensureDir,
  ensureKeysFolder,
  gateAdminTokenPath,
  infaixHome,
  killTree,
  logPath,
  randomToken,
  readJson,
  spawnNode,
  waitFor,
  writeJson,
  VERSION,
  APP_ROOT,
} from "#platform";
import { acquireLock, releaseLock, removeDiscovery, writeDiscovery } from "./discovery.ts";
import { sweepOutputs } from "./outputs.ts";
import { createHandler, checkerFor, jobsFor, mcpFor, missionsFor, teamFor, type EngineState } from "./server.ts";
import { stopChecks } from "./missions.ts";
import { anyRun, shutdownRuns } from "./supervisor.ts";

async function gateAlive(url: string): Promise<boolean> {
  try {
    const response = await fetch(`${url}/health`, { signal: AbortSignal.timeout(1000) });
    return response.ok;
  } catch {
    return false;
  }
}

async function ensureGate(gatePort: number, adminToken: string): Promise<{ url: string; child?: ChildProcess }> {
  const url = `http://127.0.0.1:${gatePort}`;
  if (await gateAlive(url)) return { url };

  const gatePath = fileURLToPath(new URL("../../gate/src/main.ts", import.meta.url));
  const child = spawnNode(gatePath, {
    env: { ...process.env, INFAIX_HOME: infaixHome(), INFAIX_GATE_PORT: String(gatePort), INFAIX_GATE_ADMIN_TOKEN: adminToken },
    stdio: ["ignore", "pipe", "pipe"],
  });
  ensureDir(path.dirname(logPath("gate")));
  child.stdout?.on("data", (chunk: Buffer) => fs.appendFileSync(logPath("gate"), chunk));
  child.stderr?.on("data", (chunk: Buffer) => fs.appendFileSync(logPath("gate"), chunk));

  // A slow disk or a virus scan can hold up the first start. One that has ended is not waited for.
  const ended = () => child.exitCode !== null || child.signalCode !== null;
  const ready = (await waitFor(async () => ended() || (await gateAlive(url)), 60_000)) && (!ended() || (await gateAlive(url)));
  if (!ready) {
    killTree(child);
    throw new Error(`gate failed to start on ${url}`);
  }
  return { url, child };
}

async function main(): Promise<void> {
  ensureDir(infaixHome());
  ensureKeysFolder();
  const lock = acquireLock();
  if (!lock.acquired) {
    console.error(lock.alreadyRunning ? "[engine] already running" : "[engine] could not acquire lock");
    process.exit(lock.alreadyRunning ? 0 : 1);
  }

  const db = openDb();
  expireApprovals(db); // their runs ended with the last engine
  getSettings(db);
  const adminToken = readJson<{ token?: string }>(gateAdminTokenPath())?.token ?? randomToken(32);
  writeJson(gateAdminTokenPath(), { token: adminToken }, { mode: 0o600 });
  const gatePort = Number(process.env.INFAIX_GATE_PORT ?? 4319);
  const gate = await ensureGate(gatePort, adminToken);

  const listeners = new Set<(event: InfaixEvent) => void>();
  const state: EngineState = {
    db,
    token: randomToken(32),
    port: 0,
    version: VERSION,
    startedAt: Date.now(),
    gateUrl: gate.url,
    gateAdminToken: adminToken,
    listeners,
    broadcast: (event: InfaixEvent) => {
      if (event.durable) {
        const redactedEvent = {
          ...event,
          payload: typeof event.payload === "string" 
            ? redactSecrets(event.payload) 
            : event.payload && typeof event.payload === "object"
              ? JSON.parse(redactSecrets(JSON.stringify(event.payload)))
              : event.payload,
        };
        appendEvent(db, redactedEvent);
      }
      for (const listener of listeners) listener(event);
    },
  };

  const deps = {
    db,
    broadcast: state.broadcast,
    gateUrl: state.gateUrl,
    revokeRoute: async (token: string) => {
      try {
        await fetch(`${gate.url}/admin/routes/${encodeURIComponent(token)}`, {
          method: "DELETE",
          headers: { authorization: `Bearer ${adminToken}` },
        });
      } catch {
        // gate gone
      }
    },
  };

  const server = createServer(createHandler(state));
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(Number(process.env.INFAIX_ENGINE_PORT ?? 0), "127.0.0.1", () => resolve());
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  state.port = port;
  writeDiscovery({ pid: process.pid, port, token: state.token, version: VERSION, root: APP_ROOT, startedAt: new Date().toISOString() });
  console.log(`[engine] listening on http://127.0.0.1:${port}`);
  // Missions are persistent: the ones that were running when the engine stopped carry on.
  sweepOutputs();
  tidyDaily(db, anyRun);
  missionsFor(state).resumeAll();
  teamFor(state).start();

  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    teamFor(state).close();
    mcpFor(state).close();
    shutdownRuns(deps);
    stopChecks();
    jobsFor(state).close();
    checkerFor(state).close();
    server.close();
    removeDiscovery();
    releaseLock();
    if (gate.child) killTree(gate.child);
    try {
      db.close();
    } catch {
      // already closed
    }
    process.exit(0);
  };
  state.shutdown = shutdown;
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((err) => {
  console.error(`[engine] fatal: ${err instanceof Error ? err.message : String(err)}`);
  removeDiscovery();
  releaseLock();
  process.exit(1);
});
