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
  }, 75_000);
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

  async lastSessionForProject(projectRoot: string): Promise<{ id: string } | null> {
    const projectId = await this.projectId(projectRoot);
    return this.api<{ id: string } | null>(`/v1/projects/${projectId}/sessions?last=1`);
  }

  async listSessionsForProject(projectRoot: string, limit = 20): Promise<Array<{ id: string; status: string; title: string }>> {
    const projectId = await this.projectId(projectRoot);
    return this.api<Array<{ id: string; status: string; title: string }>>(`/v1/projects/${projectId}/sessions?limit=${limit}`);
  }

  async forkSession(sessionId: string, fromEventId?: string): Promise<{ id: string }> {
    return this.api<{ id: string }>(`/v1/sessions/${sessionId}/fork`, { method: "POST", body: { fromEventId } });
  }

  async listCheckpoints(sessionId: string): Promise<Array<{ id: string; eventId: string; createdAt: string; label?: string; bashSideEffects?: boolean; files?: string[] }>> {
    return this.api<Array<{ id: string; eventId: string; createdAt: string; label?: string; bashSideEffects?: boolean; files?: string[] }>>(`/v1/sessions/${sessionId}/checkpoints`);
  }

  async rewind(sessionId: string, checkpointId: string, scope: "code" | "conversation" | "both"): Promise<{ restored: string[]; deleted: string[]; eventsRemoved: number; bashSideEffects?: boolean; note?: string }> {
    return this.api<{ restored: string[]; deleted: string[]; eventsRemoved: number; bashSideEffects?: boolean; note?: string }>(`/v1/sessions/${sessionId}/rewind`, { method: "POST", body: { checkpointId, scope } });
  }

  async compact(sessionId: string, focus?: string): Promise<{ sessionId: string; accepted: boolean }> {
    return this.api<{ sessionId: string; accepted: boolean }>(`/v1/sessions/${sessionId}/compact`, { method: "POST", body: { focus } });
  }

  async listTodos(sessionId: string): Promise<Array<{ content: string; status: string }>> {
    return this.api<Array<{ content: string; status: string }>>(`/v1/sessions/${sessionId}/todos`);
  }

  async getTrust(projectRoot: string): Promise<{ trusted: boolean }> {
    const projectId = await this.projectId(projectRoot);
    return this.api<{ trusted: boolean }>(`/v1/projects/${projectId}/trust`);
  }

  async setTrust(projectRoot: string, trusted: boolean): Promise<{ trusted: boolean }> {
    const projectId = await this.projectId(projectRoot);
    return this.api<{ trusted: boolean }>(`/v1/projects/${projectId}/trust`, { method: "PUT", body: { trusted } });
  }

  async getCommands(projectRoot: string): Promise<Array<{ name: string; description?: string; argumentHint?: string; source: "builtin" | "project" | "user" }>> {
    return this.api<Array<{ name: string; description?: string; argumentHint?: string; source: "builtin" | "project" | "user" }>>(`/v1/commands?projectRoot=${encodeURIComponent(projectRoot)}`);
  }

  async sendCommand(sessionId: string, name: string, args: string): Promise<{ sessionId: string; accepted: boolean; text: string }> {
    return this.api<{ sessionId: string; accepted: boolean; text: string }>(`/v1/sessions/${sessionId}/command`, { method: "POST", body: { name, args } });
  }

  async init(projectRoot: string): Promise<{ path: string; content: string; written: boolean }> {
    return this.api<{ path: string; content: string; written: boolean }>(`/v1/init`, { method: "POST", body: { projectRoot } });
  }

  async appendMemory(sessionId: string, line: string): Promise<{ path: string }> {
    return this.api<{ path: string }>(`/v1/sessions/${sessionId}/memory`, { method: "POST", body: { line } });
  }

  async getHooks(projectRoot: string): Promise<{ trusted: boolean; hooks: Record<string, Array<{ matcher?: string; command: string; timeoutMs?: number }>> }> {
    return this.api<{ trusted: boolean; hooks: Record<string, Array<{ matcher?: string; command: string; timeoutMs?: number }>> }>(`/v1/hooks?projectRoot=${encodeURIComponent(projectRoot)}`);
  }

  async getAgents(projectRoot: string): Promise<Array<{ name: string; description?: string; model?: string; tools?: string[]; scope: "project" | "user"; source: string }>> {
    return (await this.api<{ agents: Array<{ name: string; description?: string; model?: string; tools?: string[]; scope: "project" | "user"; source: string }> }>(`/v1/agents?projectRoot=${encodeURIComponent(projectRoot)}`)).agents;
  }

  async createAgent(projectRoot: string, scope: "project" | "user", name: string, description: string, tools?: string[], model?: string, prompt?: string): Promise<{ path: string }> {
    return this.api<{ path: string }>(`/v1/agents`, { method: "POST", body: { projectRoot, scope, name, description, tools, model, prompt } });
  }

  async setMode(sessionId: string, mode: "default" | "accept-edits" | "plan" | "bypass"): Promise<{ mode: string }> {
    return this.api<{ mode: string }>(`/v1/sessions/${sessionId}/mode`, { method: "PUT", body: { mode } });
  }

  async abort(sessionId: string): Promise<void> {
    await this.api<void>(`/v1/sessions/${sessionId}/abort`, { method: "POST" });
  }

  async getSettings(): Promise<{ model: string; mode: "default" | "accept-edits" | "plan" | "bypass" }> {
    return this.api<{ model: string; mode: "default" | "accept-edits" | "plan" | "bypass" }>("/v1/settings");
  }

  async putSettings(updates: { model?: string; mode?: "default" | "accept-edits" | "plan" | "bypass" }): Promise<{ model: string; mode: "default" | "accept-edits" | "plan" | "bypass" }> {
    return this.api<{ model: string; mode: "default" | "accept-edits" | "plan" | "bypass" }>("/v1/settings", { method: "PUT", body: updates });
  }

  async getDoctor(): Promise<Record<string, unknown>> {
    return this.api<Record<string, unknown>>("/v1/doctor");
  }

  /** The engine knows a folder by an id. One it has not seen yet is added. */
  private async projectId(rootPath: string): Promise<string> {
    return encodeURIComponent((await this.api<{ id: string }>("/v1/projects", { method: "POST", body: { rootPath } })).id);
  }
}
