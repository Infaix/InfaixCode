import fs from "node:fs";
import path from "node:path";
import type { PermissionMode, ToolPolicy } from "#security";

export interface InfaixSettings {
  model?: string;
  permissionMode?: PermissionMode;
  permissions?: {
    allow?: string[];
    deny?: string[];
  };
  hooks?: Record<string, Array<{ matcher?: string; command: string; timeoutMs?: number; onFailure?: "allow" }>>;
  env?: Record<string, string>;
  statusLine?: { command: string };
}

/** Parse a minimal YAML subset: nested maps (2-space indent), scalars, lists, comments.
 * ponytail: subset parser (no anchors/aliases), upgrade to full parser if DSL grows. */
export function parseYamlSubset(text: string): unknown {
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/).map(withoutComment);
  const stack: Array<{ depth: number; key?: string; value: any }> = [{ depth: -1, value: {} }];

  for (let i = 0; i < lines.length; i++) {
    const stripped = lines[i];
    if (!stripped) continue;

    const indent = stripped.length - stripped.trimLeft().length;
    const content = stripped.trim();

    // Adjust stack to current indent level.
    while (stack.length > 1 && stack[stack.length - 1].depth >= indent) {
      stack.pop();
    }

    // List item: "- value"
    if (content.startsWith("- ")) {
      const parent = stack[stack.length - 1].value;
      if (!Array.isArray(parent)) {
        // Convert to array if needed.
        const key = stack[stack.length - 1].key;
        if (key) {
          stack[stack.length - 2].value[key] = [];
          stack[stack.length - 1].value = stack[stack.length - 2].value[key];
        }
      }
      const val = content.slice(2).trim();
      // "- key: value" begins a map. Its other keys stand below the first one.
      if (/^[A-Za-z_][\w-]*:(\s|$)/.test(val)) {
        const row = {};
        stack[stack.length - 1].value.push(row);
        stack.push({ depth: indent, value: row });
        lines[i--] = " ".repeat(content.length - content.slice(2).trimStart().length + indent) + val;
        continue;
      }
      stack[stack.length - 1].value.push(parseScalar(val));
      continue;
    }

    // Key-value: "key: value" or nested "key:"
    const colonIdx = content.indexOf(":");
    if (colonIdx < 0) throw new Error(`invalid line: ${content}`);

    const key = content.slice(0, colonIdx).trim();
    const val = content.slice(colonIdx + 1).trim();

    if (!val) {
      // Look ahead to decide if this is a list or map.
      let isArray = false;
      for (let j = i + 1; j < lines.length; j++) {
        const nextLine = lines[j];
        if (!nextLine) continue;
        const nextIndent = nextLine.length - nextLine.trimLeft().length;
        if (nextIndent <= indent) break;
        if (nextLine.trim().startsWith("- ")) {
          isArray = true;
          break;
        }
        if (nextLine.trim().includes(":")) {
          break;
        }
      }

      const nested = isArray ? [] : {};
      stack[stack.length - 1].value[key] = nested;
      stack.push({ depth: indent, key, value: nested });
    } else {
      // Scalar value.
      stack[stack.length - 1].value[key] = parseScalar(val);
    }
  }

  return stack[0].value;
}

/** A # begins a comment only at the start or after a space, and never inside quotes. */
function withoutComment(line: string): string {
  let quote = "";
  for (let i = 0; i < line.length; i++) {
    const char = line[i];
    if (quote) {
      if (char === quote) quote = "";
    } else if ((char === '"' || char === "'") && /^$|[\s[,{:-]/.test(line[i - 1] ?? "")) quote = char;
    else if (char === "#" && (i === 0 || /\s/.test(line[i - 1]))) return line.slice(0, i).trimEnd();
  }
  return line.trimEnd();
}

function parseScalar(val: string): unknown {
  if (val === "true") return true;
  if (val === "false") return false;
  if (val === "null") return null;
  if (val === "[]") return [];
  if (val === "{}") return {};
  if (/^-?\d+(\.\d+)?$/.test(val)) return parseFloat(val);
  if (val.startsWith('"') && val.endsWith('"')) return val.slice(1, -1);
  if (val.startsWith("'") && val.endsWith("'")) return val.slice(1, -1);
  return val;
}

/** Validate and normalize a raw settings object. Throws on type error, drops unknown keys. */
export function validateSettings(raw: unknown, source: string): InfaixSettings {
  if (!raw) return {};
  if (typeof raw !== "object") throw new Error(`${source}: expected object, got ${typeof raw}`);

  const obj = raw as Record<string, unknown>;
  const result: InfaixSettings = {};

  if (obj.model !== undefined) {
    if (typeof obj.model !== "string") throw new Error(`${source}: model must be string`);
    result.model = obj.model;
  }

  if (obj.permissionMode !== undefined) {
    if (!["default", "accept-edits", "plan", "bypass"].includes(obj.permissionMode as string)) {
      throw new Error(`${source}: permissionMode must be one of default|accept-edits|plan|bypass`);
    }
    result.permissionMode = obj.permissionMode as PermissionMode;
  }

  if (obj.permissions !== undefined) {
    if (typeof obj.permissions !== "object") throw new Error(`${source}: permissions must be object`);
    const perms = obj.permissions as Record<string, unknown>;
    result.permissions = {};
    if (perms.allow !== undefined) {
      if (!Array.isArray(perms.allow) || !perms.allow.every((x) => typeof x === "string")) {
        throw new Error(`${source}: permissions.allow must be string[]`);
      }
      result.permissions.allow = perms.allow;
    }
    if (perms.deny !== undefined) {
      if (!Array.isArray(perms.deny) || !perms.deny.every((x) => typeof x === "string")) {
        throw new Error(`${source}: permissions.deny must be string[]`);
      }
      result.permissions.deny = perms.deny;
    }
  }

  if (obj.hooks !== undefined) {
    if (typeof obj.hooks !== "object") throw new Error(`${source}: hooks must be object`);
    result.hooks = {};
    for (const [event, handlers] of Object.entries(obj.hooks)) {
      if (!Array.isArray(handlers)) throw new Error(`${source}: hooks[${event}] must be array`);
      result.hooks[event] = handlers.map((h: unknown, idx: number) => {
        if (typeof h !== "object") throw new Error(`${source}: hooks[${event}][${idx}] must be object`);
        const hook = h as Record<string, unknown>;
        if (typeof hook.command !== "string") throw new Error(`${source}: hooks[${event}][${idx}].command must be string`);
        return {
          matcher: typeof hook.matcher === "string" ? hook.matcher : undefined,
          command: hook.command,
          timeoutMs: typeof hook.timeoutMs === "number" ? hook.timeoutMs : undefined,
          onFailure: hook.onFailure === "allow" ? ("allow" as const) : undefined,
        };
      });
    }
  }

  if (obj.env !== undefined) {
    if (typeof obj.env !== "object") throw new Error(`${source}: env must be object`);
    result.env = {};
    for (const [k, v] of Object.entries(obj.env)) {
      if (typeof v !== "string") throw new Error(`${source}: env.${k} must be string`);
      result.env[k] = v;
    }
  }

  if (obj.statusLine !== undefined) {
    if (typeof obj.statusLine !== "object") throw new Error(`${source}: statusLine must be object`);
    const sl = obj.statusLine as Record<string, unknown>;
    if (typeof sl.command !== "string") throw new Error(`${source}: statusLine.command must be string`);
    result.statusLine = { command: sl.command };
  }

  return result;
}

/** Parse a settings file (.json or .yaml/.yml). Returns undefined if missing. */
export function parseSettingsFile(file: string): InfaixSettings | undefined {
  if (!fs.existsSync(file)) return undefined;
  const text = fs.readFileSync(file, "utf8");
  const ext = path.extname(file).toLowerCase();

  let raw: unknown;
  if (ext === ".json") {
    raw = JSON.parse(text.replace(/^\uFEFF/, "")); // Notepad can put a mark in front
  } else if (ext === ".yaml" || ext === ".yml") {
    raw = parseYamlSubset(text);
  } else {
    throw new Error(`unsupported format: ${ext}`);
  }

  return validateSettings(raw, file);
}

/** Get the list of settings files in precedence order: user, repo, local. */
export function settingsFiles(userConfigDir: string, repoRoot: string): string[] {
  const files: string[] = [];

  // User config: settings.yaml or settings.json
  const userYaml = path.join(userConfigDir, "settings.yaml");
  const userJson = path.join(userConfigDir, "settings.json");
  if (fs.existsSync(userYaml)) files.push(userYaml);
  else if (fs.existsSync(userJson)) files.push(userJson);

  // Repo config: .infaix/settings.yaml or .infaix/settings.json
  const repoYaml = path.join(repoRoot, ".infaix", "settings.yaml");
  const repoJson = path.join(repoRoot, ".infaix", "settings.json");
  if (fs.existsSync(repoYaml)) files.push(repoYaml);
  else if (fs.existsSync(repoJson)) files.push(repoJson);

  // Local override: .infaix/settings.local.yaml or .infaix/settings.local.json
  const localYaml = path.join(repoRoot, ".infaix", "settings.local.yaml");
  const localJson = path.join(repoRoot, ".infaix", "settings.local.json");
  if (fs.existsSync(localYaml)) files.push(localYaml);
  else if (fs.existsSync(localJson)) files.push(localJson);

  return files;
}

/** Merge settings layers (later wins for scalars, arrays concatenate). */
export function mergeSettings(layers: InfaixSettings[]): InfaixSettings {
  const result: InfaixSettings = {};
  const allowList: Set<string> = new Set();
  const denyList: Set<string> = new Set();
  const hooksMap: Record<string, Array<{ matcher?: string; command: string; timeoutMs?: number; onFailure?: "allow" }>> = {};
  const envMap: Record<string, string> = {};

  for (const layer of layers) {
    // Scalars: later wins.
    if (layer.model !== undefined) result.model = layer.model;
    if (layer.permissionMode !== undefined) result.permissionMode = layer.permissionMode;
    if (layer.statusLine !== undefined) result.statusLine = layer.statusLine;

    // Permissions: accumulate.
    if (layer.permissions?.allow) layer.permissions.allow.forEach((x) => allowList.add(x));
    if (layer.permissions?.deny) layer.permissions.deny.forEach((x) => denyList.add(x));

    // Hooks: concatenate.
    if (layer.hooks) {
      for (const [event, handlers] of Object.entries(layer.hooks)) {
        if (!hooksMap[event]) hooksMap[event] = [];
        hooksMap[event].push(...handlers);
      }
    }

    // Env: later wins (like scalars).
    if (layer.env) Object.assign(envMap, layer.env);
  }

  if (allowList.size > 0 || denyList.size > 0) {
    result.permissions = {};
    if (allowList.size > 0) result.permissions.allow = Array.from(allowList);
    if (denyList.size > 0) result.permissions.deny = Array.from(denyList);
  }

  if (Object.keys(hooksMap).length > 0) result.hooks = hooksMap;
  if (Object.keys(envMap).length > 0) result.env = envMap;

  return result;
}

/** Apply policy ceiling: settings can only tighten, not loosen. */
export function applyPolicyCeiling(
  s: InfaixSettings,
  policy: ToolPolicy,
): { settings: InfaixSettings; policy: ToolPolicy } {
  const policyDeny = new Set(policy.deny ?? []);
  const settingsDeny = new Set(s.permissions?.deny ?? []);

  // Settings deny adds to policy deny.
  const finalPolicyDeny = Array.from(new Set([...policyDeny, ...settingsDeny]));

  // Settings allow can never override policy deny.
  const settingsAllow = s.permissions?.allow ?? [];
  const finalSettingsAllow = settingsAllow.filter((x) => !policyDeny.has(x));

  // Drop bypass unless policy explicitly allows it.
  let finalMode = s.permissionMode;
  if (finalMode === "bypass" && !(policy.allow ?? []).includes("mode:bypass")) {
    finalMode = undefined;
  }

  const resultSettings: InfaixSettings = {};
  
  if (s.model !== undefined) resultSettings.model = s.model;
  if (s.statusLine !== undefined) resultSettings.statusLine = s.statusLine;
  if (s.env !== undefined) resultSettings.env = s.env;
  if (s.hooks !== undefined) resultSettings.hooks = s.hooks;
  if (finalMode !== undefined) resultSettings.permissionMode = finalMode;
  
  if (finalSettingsAllow.length > 0 || settingsDeny.size > 0) {
    resultSettings.permissions = {};
    if (finalSettingsAllow.length > 0) resultSettings.permissions.allow = finalSettingsAllow;
    if (settingsDeny.size > 0) resultSettings.permissions.deny = Array.from(settingsDeny);
  }

  const resultPolicy: ToolPolicy = {
    deny: finalPolicyDeny.length > 0 ? finalPolicyDeny : undefined,
    allow: policy.allow,
  };

  return { settings: resultSettings, policy: resultPolicy };
}

/** Load settings from files and CLI, applying precedence and policy ceiling. */
// Env names a repo layer may never set: they change how processes load code (HF §5.1, Doc 04).
const DANGEROUS_ENV = /^(PATH|PATHEXT|NODE_OPTIONS|NODE_PATH|BASH_ENV|ENV|SHELLOPTS|PROMPT_COMMAND|COMSPEC|PS[0-9]|LD_.*|DYLD_.*|PYTHON.*|PERL.*|RUBY.*|GIT_.*|NPM_CONFIG_.*|.*_PROXY)$/i;

/**
 * A repo layer (.infaix/settings*.yaml) is untrusted until the user trusts the workspace:
 * untrusted repo layers keep only `model`, `permissionMode` and `permissions.deny` (tightening only).
 * Trusted repo layers may also set hooks, statusLine, allow rules and safe env vars.
 */
export function sanitizeRepoLayer(layer: InfaixSettings, trusted: boolean): InfaixSettings {
  const out: InfaixSettings = {};
  if (layer.model !== undefined) out.model = layer.model;
  // An untrusted repo may only pick modes that never auto-allow anything.
  if (layer.permissionMode !== undefined && (trusted || layer.permissionMode === "plan" || layer.permissionMode === "default")) {
    out.permissionMode = layer.permissionMode;
  }
  if (layer.permissions?.deny) out.permissions = { deny: layer.permissions.deny };
  if (!trusted) return out;
  if (layer.permissions?.allow) out.permissions = { ...out.permissions, allow: layer.permissions.allow };
  if (layer.hooks) out.hooks = layer.hooks;
  if (layer.statusLine) out.statusLine = layer.statusLine;
  if (layer.env) out.env = Object.fromEntries(Object.entries(layer.env).filter(([k]) => !DANGEROUS_ENV.test(k)));
  return out;
}

export function loadSettings(opts: {
  userConfigDir: string;
  repoRoot: string;
  cli?: InfaixSettings;
  policy?: ToolPolicy;
  /** Has the user trusted this repo's hooks/commands (HF §5.1)? Default false. */
  repoTrusted?: boolean;
}): { settings: InfaixSettings; policy: ToolPolicy; sources: string[] } {
  const files = settingsFiles(opts.userConfigDir, opts.repoRoot);
  const userDir = path.resolve(opts.userConfigDir);
  const layers: InfaixSettings[] = [];
  for (const file of files) {
    const parsed = parseSettingsFile(file);
    if (!parsed) continue;
    const isUser = path.resolve(file).startsWith(userDir + path.sep);
    layers.push(isUser ? parsed : sanitizeRepoLayer(parsed, opts.repoTrusted === true));
  }
  if (opts.cli) layers.push(opts.cli);

  const merged = mergeSettings(layers);
  const policy = opts.policy ?? {};
  const { settings, policy: finalPolicy } = applyPolicyCeiling(merged, policy);

  return { settings, policy: finalPolicy, sources: files };
}
