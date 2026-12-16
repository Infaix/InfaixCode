import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ApiError, ErrorCodes } from "#contracts";
import type { InfaixEvent } from "#contracts";
import { discoveryPath, ensureDir, logPath, readJson, spawnNode, waitFor } from "#platform";

export interface Discovery {
  pid: number;
  port: number;
  token: string;
  version: string;
  startedAt: string;
}

export function readDiscovery(): Discovery | undefined {
  return readJson<Discovery>(discoveryPath());
}

async function alive(discovery: Discovery): Promise<boolean> {
  try {
    const response = await fetch(`http://127.0.0.1:${discovery.port}/health`, { signal: AbortSignal.timeout(800) });
    return response.ok;
  } catch {
    return false;
  }
}

export async function ensureEngine(): Promise<Discovery> {
  const existing = readDiscovery();
  if (existing && (await alive(existing))) return existing;
  try {
    fs.unlinkSync(discoveryPath());
  } catch {
    // stale or absent
  }

  const enginePath = fileURLToPath(new URL("../../engine/src/main.ts", import.meta.url));
  ensureDir(path.dirname(logPath("engine")));
  const out = fs.openSync(logPath("engine"), "a");
  const child = spawnNode(enginePath, { detached: true, stdio: ["ignore", out, out] });
  child.unref();

  const ready = await waitFor(async () => {
    const discovery = readDiscovery();
    return discovery ? alive(discovery) : false;
  }, 20_000);
  if (!ready) {
    throw new ApiError(ErrorCodes.ENGINE_DOWN, "engine did not start; see ~/.infaix/logs/engine.log", 503);
  }
  return readDiscovery() as Discovery;
}

export class EngineClient {
  discovery: Discovery;

  constructor(discovery: Discovery) {
    this.discovery = discovery;
  }

  get baseUrl(): string {
    return `http://127.0.0.1:${this.discovery.port}`;
  }

  async api<T>(pathname: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
    const response = await fetch(`${this.baseUrl}${pathname}`, {
      method: init.method ?? "GET",
      headers: { "content-type": "application/json", authorization: `Bearer ${this.discovery.token}` },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    });
    const text = await response.text();
    let data: unknown = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = { error: { message: text } };
    }
    if (!response.ok) {
      const error = (data as { error?: { code?: string; message?: string } })?.error;
      throw new ApiError(error?.code ?? ErrorCodes.INTERNAL, error?.message ?? `request failed (${response.status})`, response.status);
    }
    return data as T;
  }

  /** SSE subscription. Resolves when the signal aborts. */
  async streamEvents(
    onEvent: (event: InfaixEvent) => void,
    opts: { since?: string; signal?: AbortSignal } = {},
  ): Promise<void> {
    const query = opts.since ? `?since=${encodeURIComponent(opts.since)}` : "";
    const response = await fetch(`${this.baseUrl}/v1/events${query}`, {
      headers: { authorization: `Bearer ${this.discovery.token}` },
      signal: opts.signal,
    });
    if (!response.ok || !response.body) {
      throw new ApiError(ErrorCodes.ENGINE_DOWN, `event stream failed (${response.status})`, 503);
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let boundary = buffer.indexOf("\n\n");
      while (boundary >= 0) {
        const block = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        const data = block
          .split("\n")
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trim())
          .join("\n");
        if (data) {
          try {
            onEvent(JSON.parse(data) as InfaixEvent);
          } catch {
            // ignore malformed event
          }
        }
        boundary = buffer.indexOf("\n\n");
      }
    }
  }
}
