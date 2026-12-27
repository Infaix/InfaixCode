// Extensions from open catalogues.
// Editor extensions come from Open VSX. Only their data is used: colour themes and snippets. An extension's own program
// is never run, because it expects to live inside VS Code and would have the user's full rights here.
// Agent tools come from the MCP registry and become tool servers: added turned off, asking before every call.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { ApiError, ErrorCodes } from "#contracts";
import { Zip, dataPath, ensureDir, keepWhole, readJsonOrSetAside, writeFileAtomic, writeJson } from "#platform";

const VSX = "https://open-vsx.org";
const REGISTRY = "https://registry.modelcontextprotocol.io";
const MAX_PACKAGE = 60_000_000;
const MAX_JSON = 4_000_000;
const PART = /^[A-Za-z0-9][\w.-]{0,99}$/;

export interface Found {
  id: string;
  name: string;
  publisher: string;
  title: string;
  about: string;
  version: string;
  downloads: number;
  verified: boolean;
  installed: boolean;
}

export interface Installed {
  id: string;
  title: string;
  about: string;
  version: string;
  license: string;
  enabled: boolean;
  themes: Array<{ id: string; label: string; dark: boolean; file: string }>;
  snippets: Array<{ language: string; file: string }>;
  /** What the package has that this app does not use. */
  unused: string[];
}

function bad(message: string, status = 400): ApiError {
  return new ApiError(status === 502 ? ErrorCodes.PROVIDER_ERROR : ErrorCodes.BAD_REQUEST, message, status);
}

const str = (value: unknown, max = 300) => (typeof value === "string" ? value.slice(0, max) : "");
const list = (value: unknown): Array<Record<string, unknown>> => (Array.isArray(value) ? value.filter((row) => row && typeof row === "object") : []);

/** JSON with comments and trailing commas, which is what theme and snippet files use. */
export function parseLoose(text: string): unknown {
  const out: string[] = [];
  let at = 0;
  // Where the last comma went, while only blanks and comments have followed it.
  let comma = -1;
  while (at < text.length) {
    const two = text.slice(at, at + 2);
    if (text[at] === '"') {
      comma = -1;
      const from = at++;
      while (at < text.length && text[at] !== '"') at += text[at] === "\\" ? 2 : 1;
      out.push(text.slice(from, ++at));
    } else if (two === "//") while (at < text.length && text[at] !== "\n") at++;
    else if (two === "/*") {
      const end = text.indexOf("*/", at + 2);
      at = end < 0 ? text.length : end + 2;
    } else if (text[at] === ",") {
      // Dropped when only blanks and comments stand between it and a closing bracket.
      comma = out.length;
      out.push(text[at++]);
    } else {
      if ((text[at] === "}" || text[at] === "]") && comma >= 0) out[comma] = "";
      if (!/\s/.test(text[at])) comma = -1;
      out.push(text[at++]);
    }
  }
  return JSON.parse(out.join("").replace(/^\uFEFF/, ""));
}

export async function download(url: string, max: number, allowed: string[]): Promise<Buffer> {
  let next = url;
  for (let hop = 0; hop < 5; hop++) {
    const target = new URL(next);
    // The catalogue may hand a file to its storage, but only over https and to hosts we expect.
    if (target.protocol !== "https:" || !allowed.some((host) => target.hostname === host || target.hostname.endsWith(`.${host}`))) throw bad(`the catalogue pointed to an unexpected address: ${target.hostname}`, 502);
    let response: Response;
    try {
      response = await fetch(target, { redirect: "manual", headers: { "user-agent": "ide-extension-client" }, signal: AbortSignal.timeout(60_000) });
    } catch {
      throw bad(`${target.hostname} did not answer. Check your internet connection.`, 502);
    }
    if (response.status >= 300 && response.status < 400) {
      next = new URL(response.headers.get("location") ?? "", target).toString();
      continue;
    }
    if (response.status === 429) throw bad("The catalogue is busy. Try again in a minute.", 502);
    if (response.status === 404) throw bad("That is not in the catalogue any more.", 404);
    if (!response.ok || !response.body) throw bad(`${target.hostname} answered ${response.status}`, 502);
    const parts: Buffer[] = [];
    let size = 0;
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      size += chunk.length;
      if (size > max) throw bad("the download is larger than this app accepts", 502);
      parts.push(Buffer.from(chunk));
    }
    return Buffer.concat(parts);
  }
  throw bad("too many redirects", 502);
}

const VSX_HOSTS = ["open-vsx.org", "openvsx.eclipsecontent.org", "openvsxorg.blob.core.windows.net"];

async function getJson(url: string, hosts: string[]): Promise<Record<string, unknown>> {
  try {
    return JSON.parse((await download(url, MAX_JSON, hosts)).toString("utf8"));
  } catch (err) {
    if (err instanceof ApiError) throw err;
    throw bad("the catalogue sent something unreadable", 502);
  }
}

/** What a package offers that works here, from its manifest. */
export function usable(manifest: Record<string, unknown>): { themes: Array<{ label: string; dark: boolean; path: string }>; snippets: Array<{ language: string; path: string }>; unused: string[] } {
  const gives = (manifest.contributes ?? {}) as Record<string, unknown>;
  const themes = list(gives.themes)
    .filter((row) => /\.jsonc?$/i.test(str(row.path)))
    .slice(0, 60)
    .map((row, at) => ({ label: str(row.label, 80) || str(row.id, 80) || `Theme ${at + 1}`, dark: !/^(vs|hc-light)$/.test(str(row.uiTheme)), path: str(row.path) }));
  const snippets = list(gives.snippets)
    .filter((row) => str(row.language) && str(row.path))
    .slice(0, 200)
    .map((row) => ({ language: str(row.language, 60).toLowerCase(), path: str(row.path) }));
  const names: Record<string, string> = { iconThemes: "file icons", grammars: "syntax grammars", commands: "commands", debuggers: "debuggers", views: "side panels", keybindings: "key shortcuts", configuration: "its own settings" };
  const unused = Object.entries(names).filter(([key]) => gives[key] !== undefined).map(([, name]) => name);
  if (manifest.main || manifest.browser) unused.push("its own program");
  return { themes, snippets, unused };
}

/** A path inside the package. Anything that climbs out is refused. */
function inside(name: string): string {
  const clean = path.posix.normalize(name.replace(/\\/g, "/").replace(/^\.?\//, ""));
  if (clean.startsWith("..") || path.posix.isAbsolute(clean) || clean.includes("\0")) throw bad("the package has a path that leads outside it");
  return clean;
}

const hex = (value: unknown): string | undefined => {
  const found = /^#([0-9a-f]{3,8})$/i.exec(str(value).trim())?.[1];
  if (!found || ![3, 4, 6, 8].includes(found.length)) return undefined;
  const full = found.length < 6 ? [...found].map((c) => c + c).join("") : found;
  return `#${full.toLowerCase()}`;
};

/** Paints a see-through colour onto its ground, because every colour here is solid. */
function solid(color: string | undefined, ground: string): string | undefined {
  if (!color || color.length !== 9) return color;
  const part = (text: string, at: number) => parseInt(text.slice(at, at + 2), 16);
  const alpha = part(color, 7) / 255;
  return `#${[1, 3, 5].map((at) => Math.round(part(color, at) * alpha + part(ground, at) * (1 - alpha)).toString(16).padStart(2, "0")).join("")}`;
}

function light(color: string): number {
  const part = (at: number) => {
    const v = parseInt(color.slice(at, at + 2), 16) / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * part(1) + 0.7152 * part(3) + 0.0722 * part(5);
}

export function contrast(a: string, b: string): number {
  const [x, y] = [light(a), light(b)];
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

/** Moves a colour towards black or white until it can be read on every ground it is used on. */
function readable(color: string, grounds: string[], least: number): string {
  const worst = (c: string) => Math.min(...grounds.map((ground) => contrast(c, ground)));
  const end = light(grounds[0]) < 0.18 ? "ffffff" : "000000";
  for (let step = 0, now = color; ; step++) {
    if (worst(now) >= least || step >= 20) return now;
    now = solid(`${`#${end}`}${Math.round(((step + 1) / 20) * 255).toString(16).padStart(2, "0")}`, color)!;
  }
}

export interface Palette {
  dark: boolean;
  bg: string;
  bgSoft: string;
  panel: string;
  panel2: string;
  line: string;
  text: string;
  muted: string;
  accent: string;
  fill: string;
  onFill: string;
  ok: string;
  danger: string;
  code: string;
  synComment: string;
  synKeyword: string;
  synString: string;
  synNumber: string;
  synFunction: string;
  synType: string;
  synProperty: string;
}

/** Maps a VS Code colour theme onto this app's own colours, and keeps text readable when a theme leaves gaps. */
export function palette(theme: Record<string, unknown>, dark: boolean): Palette {
  const colors = (theme.colors ?? {}) as Record<string, unknown>;
  const pick = (...keys: string[]) => keys.map((key) => hex(colors[key])).find(Boolean);
  const code = solid(pick("editor.background"), dark ? "#1e1e1e" : "#ffffff") ?? (dark ? "#1e1e1e" : "#ffffff");
  const on = (fallback: string, ...keys: string[]) => solid(pick(...keys), code) ?? fallback;
  const bg = on(code, "sideBar.background", "activityBar.background");
  const bgSoft = on(bg, "titleBar.activeBackground", "editorGroupHeader.tabsBackground", "activityBar.background");
  const mix = (share: number) => solid(`${dark ? "#ffffff" : "#000000"}${Math.round(share * 255).toString(16).padStart(2, "0")}`, code)!;
  const panel = on(mix(0.04), "editorWidget.background", "dropdown.background", "input.background");
  const panel2 = on(mix(0.1), "list.activeSelectionBackground", "list.hoverBackground");
  const grounds = [code, bg, bgSoft, panel];
  const text = readable(on(dark ? "#d4d4d4" : "#222222", "editor.foreground", "foreground"), [...grounds, panel2], 4.5);
  const rules = list(theme.tokenColors);
  const scope = (...names: string[]): string | undefined => {
    for (const name of names) {
      let found: string | undefined;
      let depth = -1;
      for (const rule of rules) {
        const scopes = (Array.isArray(rule.scope) ? rule.scope : str(rule.scope, 4000).split(",")).map((s) => String(s).trim());
        for (const one of scopes) {
          // The longest rule that covers the name wins, and among equals the later one.
          if ((name === one || name.startsWith(`${one}.`)) && one.length >= depth) {
            const color = hex((rule.settings as Record<string, unknown> | undefined)?.foreground);
            if (color) [found, depth] = [solid(color, code), one.length];
          }
        }
      }
      if (found) return found;
    }
    return undefined;
  };
  const syntax = (fallback: string, ...names: string[]) => readable(scope(...names) ?? fallback, [code], 4.5);
  // The first of these that is a real colour. Many themes use grey for some of them.
  const vivid = (color: string) => {
    const parts = [1, 3, 5].map((at) => parseInt(color.slice(at, at + 2), 16));
    return Math.max(...parts) - Math.min(...parts) > 60;
  };
  const strong = ["activityBarBadge.background", "textLink.foreground", "tab.activeBorderTop", "activityBar.activeBorder", "focusBorder", "button.background"].map((key) => solid(pick(key), code)).filter((color) => color !== undefined);
  const accent = readable(strong.find(vivid) ?? strong[0] ?? (dark ? "#b36bff" : "#6d2ee0"), grounds, 4.5);
  const fill = on(accent, "button.background");
  const label = on("#ffffff", "button.foreground");
  return {
    dark,
    code,
    bg,
    bgSoft,
    panel,
    panel2,
    line: on(mix(0.16), "panel.border", "editorGroup.border", "sideBar.border", "contrastBorder"),
    text,
    muted: readable(on(text, "descriptionForeground", "editorLineNumber.foreground", "tab.inactiveForeground"), grounds, 4.5),
    accent,
    fill,
    onFill: contrast(label, fill) >= 4.5 ? label : contrast("#ffffff", fill) >= contrast("#000000", fill) ? "#ffffff" : "#000000",
    ok: readable(on(dark ? "#7ee2b0" : "#1b7a45", "gitDecoration.addedResourceForeground", "terminal.ansiGreen"), grounds, 4.5),
    danger: readable(on(dark ? "#e09999" : "#b42318", "editorError.foreground", "errorForeground", "terminal.ansiRed"), grounds, 4.5),
    synComment: syntax(text, "comment.line", "comment"),
    synKeyword: syntax(text, "keyword.control", "keyword", "storage.type", "storage"),
    synString: syntax(text, "string.quoted", "string"),
    synNumber: syntax(text, "constant.numeric", "constant.language", "constant"),
    synFunction: syntax(text, "entity.name.function", "support.function"),
    synType: syntax(text, "entity.name.type", "entity.name.class", "support.type", "support.class", "storage.type"),
    synProperty: syntax(text, "variable.other.property", "support.type.property-name", "entity.other.attribute-name", "variable"),
  };
}

export interface Snippet {
  prefix: string;
  name: string;
  body: string;
  about: string;
}

export function readSnippets(value: unknown): Snippet[] {
  if (!value || typeof value !== "object" || Array.isArray(value)) return [];
  const out: Snippet[] = [];
  for (const [name, raw] of Object.entries(value as Record<string, unknown>)) {
    const row = (raw ?? {}) as Record<string, unknown>;
    const body = Array.isArray(row.body) ? row.body.map(String).join("\n") : str(row.body, 20_000);
    const about = Array.isArray(row.description) ? row.description.map(String).join(" ") : str(row.description);
    for (const prefix of Array.isArray(row.prefix) ? row.prefix : [row.prefix]) {
      if (typeof prefix === "string" && prefix && body && out.length < 2000) out.push({ prefix: prefix.slice(0, 80), name: name.slice(0, 120), body: body.slice(0, 20_000), about });
    }
  }
  return out;
}

export interface ToolServer {
  id: string;
  title: string;
  about: string;
  version: string;
  repository?: string;
  /** Name it gets here. */
  name: string;
  command: string;
  args: string[];
  /** Set when it cannot be added from here, with the reason. */
  blocked?: string;
}

/** How a registry entry is started, or why it cannot be. Only npm and PyPI packages that talk over stdio run here. */
export function toolServer(entry: Record<string, unknown>): ToolServer | undefined {
  const server = (entry.server ?? entry) as Record<string, unknown>;
  const id = str(server.name, 200);
  if (!id) return undefined;
  const base = { id, title: str(server.title, 100) || id.split("/").pop()!, about: str(server.description, 400), version: str(server.version, 60), repository: /^https:\/\//.test(str((server.repository as Record<string, unknown>)?.url)) ? str((server.repository as Record<string, unknown>).url) : undefined };
  const name = id.split("/").pop()!.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^[^a-z]+|-+$/g, "").slice(0, 24).replace(/-+$/, "") || "tool";
  const no = (blocked: string): ToolServer => ({ ...base, name, command: "", args: [], blocked });
  const packages = list(server.packages);
  const found = packages.find((row) => ["npm", "pypi"].includes(str(row.registryType)) && str((row.transport as Record<string, unknown>)?.type) === "stdio");
  if (!found) return no(packages.length ? "Its package type does not run here" : "Runs on someone's server, which this app does not connect to");
  const pkg = str(found.identifier, 214);
  const version = str(found.version, 60) || base.version;
  const npm = found.registryType === "npm";
  if (!(npm ? /^(@[a-z0-9~][\w.~-]*\/)?[a-z0-9~][\w.~-]*$/ : /^[A-Za-z0-9][\w.-]*$/).test(pkg) || !/^\d[\w.+-]*$/.test(version)) return no("It does not name an exact package version");
  const needs = list(found.environmentVariables).filter((row) => row.isRequired === true && row.default === undefined);
  if (needs.length) return no(`Needs ${needs.map((row) => str(row.name, 60)).slice(0, 3).join(", ")}, which has to be set by hand`);
  const extra: string[] = [];
  for (const arg of list(found.packageArguments)) {
    const value = str(arg.value, 500) || str(arg.default, 500);
    if (!value && arg.isRequired === true) return no(`Needs a value for ${str(arg.name, 60) || str(arg.valueHint, 60) || "an option"}`);
    if (/[{}]/.test(value)) return no("Needs values filled in by hand");
    if (arg.type === "named" && str(arg.name)) {
      if (value || arg.isRequired === true) extra.push(str(arg.name, 100), ...(value ? [value] : []));
    } else if (value) extra.push(value);
  }
  // An exact version: a new release must not change what runs here by itself.
  return { ...base, name, command: npm ? "npx" : "uvx", args: npm ? ["-y", `${pkg}@${version}`, ...extra] : [`${pkg}==${version}`, ...extra] };
}

export class Extensions {
  private dir: string;
  private file: string;
  private all: Installed[];

  constructor(dir = dataPath("extensions")) {
    this.dir = dir;
    this.file = path.join(dir, "installed.json");
    const saved = readJsonOrSetAside<{ extensions: Installed[] }>(this.file);
    this.all = keepWhole(this.file, saved, [saved?.extensions], (row: Installed) => typeof row.id === "string" && Array.isArray(row.themes) && Array.isArray(row.snippets) && [...row.themes, ...row.snippets].every((part) => typeof part?.file === "string" && /^[\w.-]+$/.test(part.file)))[0];
  }

  list(): Installed[] {
    return this.all;
  }

  async search(query: string, category: string, offset: number): Promise<{ total: number; extensions: Found[] }> {
    const url = new URL("/api/-/search", VSX);
    if (query.trim()) url.searchParams.set("query", query.trim().slice(0, 200));
    if (["Themes", "Snippets"].includes(category)) url.searchParams.set("category", category);
    url.searchParams.set("size", "30");
    url.searchParams.set("offset", String(Math.max(0, Math.floor(offset) || 0)));
    url.searchParams.set("sortBy", query.trim() ? "relevance" : "downloadCount");
    url.searchParams.set("sortOrder", "desc");
    const answer = await getJson(url.toString(), VSX_HOSTS);
    return {
      total: Number(answer.totalSize) || 0,
      extensions: list(answer.extensions)
        .filter((row) => PART.test(str(row.namespace)) && PART.test(str(row.name)) && row.deprecated !== true)
        .map((row) => {
          const id = `${str(row.namespace)}.${str(row.name)}`;
          return { id, name: str(row.name), publisher: str(row.namespace), title: str(row.displayName, 100) || str(row.name), about: str(row.description, 300), version: str(row.version, 60), downloads: Number(row.downloadCount) || 0, verified: row.verified === true, installed: this.all.some((mine) => mine.id === id) };
        }),
    };
  }

  /** What an extension would add, before anything is installed. */
  async look(publisher: string, name: string): Promise<{ id: string; themes: string[]; languages: string[]; unused: string[]; license: string; page: string }> {
    const { detail, manifest } = await this.detail(publisher, name);
    const has = usable(manifest);
    return { id: `${publisher}.${name}`, themes: has.themes.map((theme) => theme.label), languages: [...new Set(has.snippets.map((row) => row.language))], unused: has.unused, license: str(detail.license, 60) || "not stated", page: `${VSX}/extension/${publisher}/${name}` };
  }

  private async detail(publisher: string, name: string): Promise<{ detail: Record<string, unknown>; manifest: Record<string, unknown>; files: Record<string, unknown> }> {
    if (!PART.test(publisher) || !PART.test(name)) throw bad("unknown extension");
    const detail = await getJson(`${VSX}/api/${publisher}/${name}`, VSX_HOSTS);
    const files = (detail.files ?? {}) as Record<string, unknown>;
    return { detail, files, manifest: await getJson(str(files.manifest, 1000), VSX_HOSTS) };
  }

  async install(publisher: string, name: string): Promise<Installed> {
    const { detail, files } = await this.detail(publisher, name);
    const data = await download(str(files.download, 1000), MAX_PACKAGE, VSX_HOSTS);
    if (!files.sha256) throw bad("the catalogue has no checksum for this extension, so it was not installed", 502);
    const wanted = (await download(str(files.sha256, 1000), 2000, VSX_HOSTS)).toString("utf8").trim().split(/\s+/)[0].toLowerCase();
    if (createHash("sha256").update(data).digest("hex") !== wanted) throw bad("the download does not match its checksum, so it was not installed", 502);
    return this.add(`${publisher}.${name}`, data, str(detail.license, 60));
  }

  /** Takes the themes and snippets out of a package. Nothing else is kept. */
  add(id: string, data: Buffer, license = ""): Installed {
    let zip: Zip;
    let manifest: Record<string, unknown>;
    try {
      zip = new Zip(data);
      manifest = parseLoose(zip.read("extension/package.json", MAX_JSON)!.toString("utf8")) as Record<string, unknown>;
    } catch (err) {
      throw bad(`the package cannot be read: ${(err as Error).message}`);
    }
    const has = usable(manifest);
    const row: Installed = { id, title: "", about: str(manifest.description), version: str(manifest.version, 60), license: license || str(manifest.license, 60), enabled: true, themes: [], snippets: [], unused: has.unused };
    const words = this.words(zip);
    const named = (value: string) => value.replace(/^%([^%]+)%$/, (whole, key) => words[key] ?? whole);
    row.title = named(str(manifest.displayName, 100)) || str(manifest.name, 100) || id;
    row.about = named(row.about);
    const write: Array<[string, string]> = [];
    has.themes.forEach((theme, at) => {
      try {
        const file = `theme-${at}.json`;
        write.push([file, JSON.stringify(palette(this.theme(zip, theme.path), theme.dark))]);
        row.themes.push({ id: `${id}/${at}`, label: named(theme.label), dark: theme.dark, file });
      } catch {
        // One broken theme does not lose the others.
      }
    });
    has.snippets.forEach((group, at) => {
      try {
        const found = readSnippets(parseLoose(zip.read(`extension/${inside(group.path)}`, MAX_JSON)!.toString("utf8")));
        if (!found.length) return;
        const file = `snippets-${at}.json`;
        write.push([file, JSON.stringify(found)]);
        row.snippets.push({ language: group.language, file });
      } catch {
        // as above
      }
    });
    if (!row.themes.length && !row.snippets.length) {
      throw bad(`${row.title} has no colour themes or snippets, so there is nothing it can add here.${has.unused.includes("its own program") ? " Its own program only runs inside VS Code." : ""}`);
    }
    const dir = this.folder(id);
    // The new one is complete before the old one goes.
    const fresh = `${dir}.new`;
    fs.rmSync(fresh, { recursive: true, force: true });
    ensureDir(fresh);
    for (const [file, text] of write) writeFileAtomic(path.join(fresh, file), text);
    fs.rmSync(dir, { recursive: true, force: true });
    fs.renameSync(fresh, dir);
    this.all = [...this.all.filter((other) => other.id !== id), row].sort((a, b) => a.title.localeCompare(b.title));
    this.save();
    return row;
  }

  /** Texts a manifest refers to as %key%. */
  private words(zip: Zip): Record<string, string> {
    try {
      const all = parseLoose(zip.read("extension/package.nls.json", MAX_JSON)!.toString("utf8")) as Record<string, unknown>;
      return Object.fromEntries(Object.entries(all).filter(([, value]) => typeof value === "string")) as Record<string, string>;
    } catch {
      return {};
    }
  }

  private theme(zip: Zip, file: string, depth = 0): Record<string, unknown> {
    const name = inside(file);
    const data = zip.read(`extension/${name}`, MAX_JSON);
    if (!data) throw new Error("missing theme file");
    const theme = parseLoose(data.toString("utf8")) as Record<string, unknown>;
    if (typeof theme.include !== "string" || depth > 5) return theme;
    // A theme can build on another one: its own colours come last and win.
    const under = this.theme(zip, path.posix.join(path.posix.dirname(name), theme.include), depth + 1);
    return { ...under, ...theme, colors: { ...(under.colors as object), ...(theme.colors as object) }, tokenColors: [...list(under.tokenColors), ...list(theme.tokenColors)] };
  }

  private folder(id: string): string {
    const [publisher, ...name] = id.split(".");
    if (!PART.test(publisher) || !PART.test(name.join("."))) throw bad("unknown extension");
    return path.join(this.dir, id.toLowerCase());
  }

  private find(id: string): Installed {
    const row = this.all.find((other) => other.id === id);
    if (!row) throw bad("that extension is not installed", 404);
    return row;
  }

  enable(id: string, enabled: boolean): Installed {
    const row = this.find(id);
    row.enabled = enabled;
    this.save();
    return row;
  }

  remove(id: string): void {
    this.find(id);
    fs.rmSync(this.folder(id), { recursive: true, force: true });
    this.all = this.all.filter((other) => other.id !== id);
    this.save();
  }

  /** The colours of one installed theme. */
  colours(themeId: string): Palette {
    const row = this.all.find((other) => other.themes.some((theme) => theme.id === themeId));
    const theme = row?.themes.find((one) => one.id === themeId);
    if (!row || !theme) throw bad("that theme is not installed", 404);
    return JSON.parse(fs.readFileSync(path.join(this.folder(row.id), theme.file), "utf8"));
  }

  snippets(language: string): Snippet[] {
    const out: Snippet[] = [];
    for (const row of this.all.filter((one) => one.enabled)) {
      for (const group of row.snippets.filter((one) => one.language.split(",").map((name) => name.trim()).includes(language))) {
        try {
          out.push(...(JSON.parse(fs.readFileSync(path.join(this.folder(row.id), group.file), "utf8")) as Snippet[]));
        } catch {
          // A missing file only means fewer snippets.
        }
      }
    }
    return out.slice(0, 4000);
  }

  private save(): void {
    writeJson(this.file, { extensions: this.all });
  }

  async tools(query: string, cursor: string): Promise<{ servers: ToolServer[]; next?: string }> {
    const url = new URL("/v0/servers", REGISTRY);
    if (query.trim()) url.searchParams.set("search", query.trim().slice(0, 200));
    url.searchParams.set("limit", "50");
    url.searchParams.set("version", "latest");
    if (cursor) url.searchParams.set("cursor", cursor.slice(0, 500));
    const answer = await getJson(url.toString(), ["registry.modelcontextprotocol.io"]);
    const servers = list(answer.servers).map(toolServer).filter((row) => row !== undefined);
    // What can be added comes first.
    servers.sort((a, b) => Number(Boolean(a.blocked)) - Number(Boolean(b.blocked)));
    return { servers, next: str((answer.metadata as Record<string, unknown>)?.nextCursor, 500) || undefined };
  }
}
