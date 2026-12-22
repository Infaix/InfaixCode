#!/usr/bin/env node
import process from "node:process";
import readline from "node:readline";
import { ensureEngine, EngineClient } from "./client.ts";
import { runRepl } from "./ui.ts";
import { runHeadless } from "./headless.ts";
import { parseSessionArgs, parseHeadlessArgs } from "./args.ts";

function parseFlags(args: string[]): { flags: Record<string, string | boolean>; positional: string[] } {
  const flags: Record<string, string | boolean> = {};
  const positional: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith("--")) {
      const [k, inline] = a.slice(2).split("=");
      if (inline !== undefined) flags[k] = inline;
      else if (args[i + 1] && !args[i + 1].startsWith("--")) {
        flags[k] = args[++i];
      } else flags[k] = true;
    } else positional.push(a);
  }
  return { flags, positional };
}

async function promptHidden(question: string): Promise<string> {
  const { Writable } = await import("node:stream");
  const { createInterface } = await import("node:readline");
  process.stdout.write(question);
  const muted = new Writable({ write(_chunk, _enc, cb) { cb(); } });
  const rl = createInterface({ input: process.stdin, output: muted, terminal: true });
  const answer = await new Promise<string>((resolve) => rl.question("", resolve));
  rl.close();
  process.stdout.write("\n");
  return answer.trim();
}

async function main(argv: string[]): Promise<number> {
  // Handle --help first, before starting engine
  if (argv.length > 0 && (argv[0] === "help" || argv[0] === "--help" || argv[0] === "-h")) {
    console.log(`InfaixCode CLI

Usage:
  infaix                       Start interactive REPL
  infaix -c, --continue        Continue last session for this project
  infaix -r [id], --resume [id] Resume a session (with id) or pick from list
  infaix run "<task>"          Headless run with text output
  infaix -p "<task>"           Headless run with text output (alternative)

Headless options:
  --output-format text|json|stream-json  Output format (default: text)
  --input-format text|stream-json        Input format (default: text)
  --json                                 Alias for --output-format json
  --max-turns N                          Maximum turns
  --allowed-tools a,b,c                  Restrict tools
  --permission-mode MODE                 Permission mode (default|accept-edits|plan|bypass)
  --model ROUTE                          Model route
  --project <dir>                        Project directory

  infaix sessions              Session management
  infaix models                Model registry
  infaix providers             Provider accounts (ls|add <kind>|set-key <kind>|test <id>|rm <id>)
  infaix keys                  Print the editable API keys folder
  infaix approvals             Tool/spend approvals
  infaix usage                 Usage report
  infaix doctor                Diagnostics
  infaix engine                Engine control
  infaix app                   Print web app URL
  infaix help                  This help
  infaix version               Version`);
    return 0;
  }

  // Check for headless mode (-p flag)
  if (argv.length > 0 && (argv[0] === "-p" || argv[0] === "--print")) {
    const discovery = await ensureEngine();
    const client = new EngineClient(discovery);
    const result = parseHeadlessArgs(argv);
    if ("error" in result) {
      console.error(`infaix: ${result.error}`);
      return 2;
    }
    return runHeadless(client, result);
  }

  if (argv.length === 0 || argv[0] === "chat") {
    const sessionArgs = parseSessionArgs(argv);
    const discovery = await ensureEngine();
    const client = new EngineClient(discovery);
    let sessionId: string | undefined;
    if (sessionArgs.mode === "continue") {
      const last = await client.lastSessionForProject(process.cwd());
      sessionId = last?.id;
    } else if (sessionArgs.mode === "resume") {
      if (sessionArgs.sessionId) {
        sessionId = sessionArgs.sessionId;
      } else {
        const sessions = await client.listSessionsForProject(process.cwd(), 20);
        if (sessions.length === 0) {
          console.log("no sessions found");
          return 1;
        }
        for (let i = 0; i < sessions.length; i++) {
          console.log(`${i + 1}: ${sessions[i].id}  ${sessions[i].status.padEnd(6)}  ${sessions[i].title}`);
        }
        const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
        const choice = await new Promise<string>((resolve) => rl.question("choose session (number): ", resolve));
        rl.close();
        const idx = parseInt(choice, 10) - 1;
        if (idx < 0 || idx >= sessions.length) {
          console.error("invalid choice");
          return 1;
        }
        sessionId = sessions[idx].id;
      }
    }
    await runRepl(client, { sessionId });
    return 0;
  }

  const command = argv[0];
  const rest = argv.slice(1);

  if (command === "keys") {
    const { ensureKeysFolder } = await import("#platform");
    const location = ensureKeysFolder();
    if (rest[0] === "reload") {
      const discovery = await ensureEngine();
      const client = new EngineClient(discovery);
      const result = await client.api<{ results?: Array<{ kind: string; synced?: number; syncError?: string }> }>("/v1/keys/reload", {
        method: "POST",
        body: {},
      });
      console.log(location.file);
      for (const row of result.results ?? []) {
        console.log(`${row.kind}: ${row.syncError ? row.syncError : `${row.synced ?? 0} models`}`);
      }
      return 0;
    }
    console.log(location.folder);
    console.log(location.file);
    console.log("Edit api-keys.env in Notepad, save, then: infaix keys reload");
    return 0;
  }

  const discovery = await ensureEngine();
  const client = new EngineClient(discovery);

  switch (command) {
    case "run": {
      const result = parseHeadlessArgs(rest);
      if ("error" in result) {
        console.error(`infaix run: ${result.error}`);
        return 2;
      }
      return runHeadless(client, result);
    }
    case "sessions": {
      const sub = rest[0] ?? "ls";
      if (sub === "ls") {
        const sessions = await client.api<Array<{ id: string; status: string; title: string }>>("/v1/sessions");
        for (const s of sessions) console.log(`${s.id}  ${s.status.padEnd(6)}  ${s.title}`);
        return 0;
      }
      if (sub === "open" && rest[1]) {
        const data = await client.api<{ session: { id: string; status: string; title: string }; events: Array<{ type: string; payload: Record<string, unknown> }> }>(`/v1/sessions/${rest[1]}/transcript`);
        console.log(`${data.session.id}  ${data.session.status}  ${data.session.title}`);
        for (const e of data.events) {
          const p = e.payload;
          if (e.type === "message.user") console.log(`  you: ${String(p.text ?? "").slice(0, 200)}`);
          else if (e.type === "message.assistant.final") console.log(`  infaix: ${String(p.content ?? "").slice(0, 200)}`);
          else if (e.type === "tool.finished") console.log(`  [tool ${p.ok ? "ok" : "fail"}] ${p.name} ${String(p.output ?? "").slice(0, 80)}`);
          else if (e.type === "agent.settled" && p.error) console.log(`  failed: ${p.error}`);
        }
        return 0;
      }
      if (sub === "close" && rest[1]) {
        console.error("session close not implemented");
        return 1;
      }
      console.error("usage: infaix sessions [ls|open <id>|close <id>]");
      return 1;
    }
    case "models": {
      if (rest[0] === "sync") {
        const result = await client.api<Record<string, unknown>>("/v1/models/sync", { method: "POST", body: {} });
        console.log(result.results ? `${result.results.length} provider(s) synced` : "sync complete");
        return 0;
      }
      const models = await client.api<Array<{ route: string; classification: string; free: boolean }>>("/v1/models");
      console.log(`${models.length} routes:`);
      for (const m of models) {
        const tags = [];
        if (m.free) tags.push("free");
        if (m.classification === "local") tags.push("local");
        if (m.classification === "unclassified") tags.push("unclassified");
        console.log(`  ${m.route}  ${tags.length ? `[${tags.join(", ")}]` : ""}`);
      }
      return 0;
    }
    case "providers": {
      const sub = rest[0] ?? "ls";
      if (sub === "ls") {
        const providers = await client.api<Array<{ id: string; kind: string; name: string; baseUrl: string; hasKey: boolean }>>("/v1/providers");
        for (const p of providers) console.log(`${p.id}  ${p.kind}  ${p.name}  ${p.baseUrl}  ${p.hasKey ? "key" : "no key"}`);
        return 0;
      }
      if (sub === "add" && rest[1]) {
        const kind = rest[1];
        const { flags } = parseFlags(rest.slice(2));
        let apiKey = process.env.INFAIX_PROVIDER_KEY;
        if (!apiKey && kind !== "echo" && kind !== "ollama") apiKey = await promptHidden(`API key for ${kind} (Enter to skip): `);
        const result = await client.api<Record<string, unknown>>("/v1/providers", {
          method: "POST",
          body: {
            kind,
            name: flags.name,
            baseUrl: flags.base || flags.baseUrl,
            apiKey: apiKey || undefined,
          },
        });
        console.log(result.syncError ? `added ${kind}; sync failed: ${result.syncError}` : `added ${kind} (${result.synced ?? 0} models)`);
        return 0;
      }
      if (sub === "set-key" && rest[1]) {
        const kind = rest[1];
        let apiKey = process.env.INFAIX_PROVIDER_KEY;
        if (!apiKey) apiKey = await promptHidden(`API key for ${kind}: `);
        if (!apiKey?.trim()) {
          console.error("API key is required");
          return 1;
        }
        const result = await client.api<{
          test?: { ok?: boolean; detail?: string };
          synced?: number;
        }>(`/v1/providers/${encodeURIComponent(kind)}/key`, {
          method: "PUT",
          body: { apiKey },
        });
        const test = result.test ?? {};
        console.log(`${kind}: ${test.ok ? "ok" : "fail"} · ${result.synced ?? 0} models`);
        if (test.detail) console.log(test.detail);
        return 0;
      }
      if (sub === "test" && rest[1]) {
        const result = await client.api<Record<string, unknown>>(`/v1/models/sync`, {
          method: "POST",
          body: { providerId: rest[1] },
        });
        console.log("synced", result.synced ?? 0, "models");
        return 0;
      }
      if (sub === "rm" && rest[1]) {
        await client.api(`/v1/providers/${rest[1]}`, { method: "DELETE" });
        console.log("removed");
        return 0;
      }
      console.error("usage: infaix providers [ls|add <kind>|set-key <kind>|test <id>|rm <id>]");
      return 1;
    }
    case "approvals": {
      const sub = rest[0] ?? "ls";
      if (sub === "ls") {
        const approvals = await client.api<Array<Record<string, unknown>>>("/v1/approvals?status=pending");
        for (const a of approvals) {
          const req = (a.request ?? {}) as Record<string, unknown>;
          console.log(`${a.id}  ${req.tool ?? "tool"} ${req.command || req.path || req.url || req.query || ""}`);
        }
        return 0;
      }
      if ((sub === "approve" || sub === "deny") && rest[1]) {
        await client.api(`/v1/approvals/${rest[1]}/decide`, { method: "POST", body: { approved: sub === "approve" } });
        console.log(`${sub}d ${rest[1]}`);
        return 0;
      }
      console.error("usage: infaix approvals [ls|approve <id>|deny <id>]");
      return 1;
    }
    case "usage": {
      const rows = await client.api<Array<Record<string, unknown>>>(`/v1/usage?sessionId=`);
      const cost = rows.reduce((s, r) => s + Number(r.cost_usd ?? 0), 0);
      const tokens = rows.reduce((s, r) => s + Number(r.input_tokens ?? 0) + Number(r.output_tokens ?? 0), 0);
      console.log(`${rows.length} request(s) · ${tokens} tokens · $${cost.toFixed(6)}`);
      for (const r of rows.slice(0, 20)) {
        console.log(`${new Date(r.ts).toLocaleTimeString()}  ${r.provider}/${r.model}  in:${r.input_tokens} out:${r.output_tokens}  $${Number(r.cost_usd ?? 0).toFixed(5)}`);
      }
      return 0;
    }
    case "doctor": {
      const result = await client.api<{ ok: boolean; checks: Array<{ name: string; ok: boolean; detail: unknown }> }>("/v1/doctor");
      for (const check of result.checks) {
        console.log(`${check.ok ? "ok" : "fail"}  ${check.name}  ${String(check.detail ?? "")}`);
      }
      return result.ok ? 0 : 1;
    }
    case "engine": {
      const sub = rest[0] ?? "status";
      if (sub === "status") {
        const status = await client.api<Record<string, unknown>>("/v1/status");
        console.log(JSON.stringify(status, null, 2));
        return 0;
      }
      if (sub === "stop") {
        try {
          const d = await client.api<Record<string, unknown>>("/v1/health");
          console.log("engine stop not directly implemented; use OS to kill the engine process");
        } catch {
          console.log("engine not running");
        }
        return 0;
      }
      if (sub === "logs") {
        const { logPath } = await import("#platform");
        const fs = await import("node:fs");
        try {
          const content = fs.readFileSync(logPath("engine"), "utf8");
          console.log(content.split(/\r?\n/).slice(-80).join("\n"));
        } catch {
          console.log("no engine log found");
        }
        return 0;
      }
      console.error("usage: infaix engine [status|stop|logs]");
      return 1;
    }
    case "app": {
      console.log(`${client.baseUrl}/app?token=${encodeURIComponent(discovery.token)}`);
      return 0;
    }

    case "version": {
      console.log("0.1.0");
      return 0;
    }
    default: {
      console.error(`unknown command: ${command}`);
      return 1;
    }
  }
}

main(process.argv.slice(2)).then((code) => process.exit(code ?? 0)).catch((err) => {
  console.error(`infaix: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
