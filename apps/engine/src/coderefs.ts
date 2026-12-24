// Finds the import lines of a file and the project files they mean. Patterns, not a compiler: good enough to draw a map.
import path from "node:path";

const MAX_REFS = 500;

export interface Found {
  files: string[];
  outside?: string;
}

function all(text: string, pattern: RegExp): string[] {
  return [...text.matchAll(pattern)].map((match) => match[1]).filter(Boolean);
}

const ending = (file: string) => path.posix.extname(file).slice(1).toLowerCase();

/** What a file names in its import lines, as written, with a word in front where the language needs one. */
export function refsOf(file: string, text: string): string[] {
  const kind = ending(file);
  const refs: string[] = [];
  if (/^([cm]?[jt]sx?|vue|svelte)$/.test(kind)) {
    refs.push(
      ...all(text, /(?:^|[\n;])[ \t]*(?:import|export)\b[^'"`;]{0,4000}?\bfrom[ \t]*['"]([^'"\n]+)['"]/g),
      ...all(text, /(?:^|[\n;])[ \t]*import[ \t]*['"]([^'"\n]+)['"]/g),
      ...all(text, /\b(?:import|require)\([ \t]*['"]([^'"\n]+)['"][ \t]*\)/g),
      ...all(text, /\bnew URL\([ \t]*['"](\.[^'"\n]+)['"][ \t]*,[ \t]*import\.meta\.url/g),
    );
  } else if (kind === "rs") {
    const code = text.replace(/^[ \t]*\/\/.*$/gm, "");
    refs.push(
      ...all(code, /^[ \t]*(?:pub(?:\([^)\n]*\))?[ \t]+)?mod[ \t]+(\w+)[ \t]*;/gm).map((name) => `mod ${name}`),
      ...all(code, /\b((?:crate|super)(?:::[a-z_]\w*)+)/g),
      ...all(code, /\b(super::\*)/g).map(() => "super"),
      ...[...code.matchAll(/\b(crate|super)::\{([^}]{0,2000})\}/g)].flatMap(([, base, list]) => all(list, /(?:^|,)\s*([a-z_]\w*)/g).map((name) => `${base}::${name}`)),
      ...all(code, /\binclude(?:_str|_bytes)?!\([ \t]*"([^"\n]+)"/g).map((name) => `file ${name}`),
      ...all(code, /^[ \t]*(?:pub[ \t]+)?use[ \t]+(?!crate\b|super\b|self\b|std\b|core\b|alloc\b)([a-z_]\w*)/gm).map((name) => `use ${name}`),
    );
  } else if (kind === "py") {
    for (const [, module, names] of text.matchAll(/^[ \t]*from[ \t]+(\.*(?:\w[\w.]*)?)[ \t]+import[ \t]+(\([^)]{0,4000}\)|[^\n#]+)/gm)) {
      refs.push(module, ...all(names, /(?:^|[(,])\s*(\w+)/g).map((name) => `part ${module}${module.endsWith(".") ? "" : "."}${name}`));
    }
    for (const [, list] of text.matchAll(/^[ \t]*import[ \t]+([\w., \t]+)/gm)) refs.push(...all(list, /(?:^|,)[ \t]*([\w.]+)/g));
  } else if (kind === "go") {
    for (const [, block] of text.matchAll(/^import[ \t]*\(([^)]{0,20000})\)/gm)) refs.push(...all(block, /"([^"\n]+)"/g));
    refs.push(...all(text, /^import[ \t]+(?:[\w.]+[ \t]+)?"([^"\n]+)"/gm));
  } else if (/^(java|kts?)$/.test(kind)) {
    refs.push(...all(text, /^[ \t]*import[ \t]+(?:static[ \t]+)?([\w.]+)/gm));
  } else if (/^(c|cc|cpp|cxx|h|hh|hpp)$/.test(kind)) {
    refs.push(...all(text, /^[ \t]*#[ \t]*include[ \t]*"([^"\n]+)"/gm));
  } else if (/^(css|s[ac]ss|less)$/.test(kind)) {
    refs.push(...all(text, /@(?:import|use|forward)[ \t]+(?:url\()?[ \t]*['"]?([^'")\s;]+)/g));
  } else if (/^html?$/.test(kind)) {
    refs.push(...all(text, /<(?:script|link|a|iframe)\b[^>]{0,2000}?\b(?:src|href)[ \t]*=[ \t]*["']([^"'\n]+)["']/gi));
  } else if (kind === "php") {
    refs.push(...all(text, /\b(?:require|include)(?:_once)?[ \t(]*(?:__DIR__[ \t]*\.[ \t]*)?['"]([^'"\n]+)['"]/g));
  } else if (kind === "rb") {
    refs.push(...all(text, /^[ \t]*require_relative[ \t(]*['"]([^'"\n]+)['"]/gm).map((name) => `./${name}`));
  } else if (/^mdx?$/.test(kind)) {
    refs.push(...all(text, /\]\(<?([^)>\s]+)/g), ...all(text, /\[\[([^\]|#\n]+)/g).map((name) => `note ${name.trim()}`));
  }
  return [...new Set(refs)].slice(0, MAX_REFS);
}

/** Takes comments and commas at the end of a list out, as tsconfig files may have them. Goes over the text once. */
function plainJson(text: string): string {
  let out = "";
  let comma = -1;
  for (let at = 0; at < text.length; at++) {
    const char = text[at];
    if (char === "/" && (text[at + 1] === "/" || text[at + 1] === "*")) {
      const end = text[at + 1] === "/" ? text.indexOf("\n", at) : text.indexOf("*/", at + 2) + 1;
      if (end <= 0) break;
      at = end;
      continue;
    }
    if (/\s/.test(char)) continue;
    if ((char === "}" || char === "]") && comma === out.length - 1 && comma >= 0) out = out.slice(0, comma);
    if (char === ",") comma = out.length;
    if (char !== '"') {
      out += char;
      continue;
    }
    const start = at;
    for (at++; at < text.length && text[at] !== '"'; at++) if (text[at] === "\\") at++;
    out += text.slice(start, at + 1);
  }
  return out;
}

function json(text: string): any {
  try {
    return JSON.parse(text);
  } catch {
    try {
      return JSON.parse(plainJson(text));
    } catch {
      return {};
    }
  }
}

const SCRIPT = ["ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs", "vue", "svelte", "json", "d.ts"];

/** Builds the lookup for one project: a file and what it names in, project files or a package out. */
export function linker(files: string[], read: (file: string) => string): (from: string, ref: string) => Found {
  const have = new Set(files);
  const byName = new Map<string, string[]>();
  const byDir = new Map<string, string[]>();
  for (const file of files) {
    const name = path.posix.basename(file).toLowerCase();
    byName.set(name, [...(byName.get(name) ?? []), file]);
    if (file.endsWith(".go") && !file.endsWith("_test.go")) {
      const dir = path.posix.dirname(file);
      byDir.set(dir, [...(byDir.get(dir) ?? []), file]);
    }
  }
  const norm = (file: string) => path.posix.normalize(file).replace(/^\.\//, "").replace(/\/$/, "");
  const first = (...names: string[]) => names.map(norm).find((name) => have.has(name));
  const script = (target: string): string | undefined => {
    const bare = target.replace(/\.[cm]?jsx?$/, "");
    return first(target, ...SCRIPT.map((end) => `${target}.${end}`), ...(bare === target ? [] : ["ts", "tsx", "mts", "cts"].map((end) => `${bare}.${end}`)), ...SCRIPT.map((end) => `${target}/index.${end}`));
  };
  /** The one file whose path ends like this. Several that do: no guess. */
  const tails = new Map<string, string | undefined>();
  const endsWith = (tail: string): string | undefined => {
    if (!tails.has(tail)) tails.set(tail, findTail(tail));
    return tails.get(tail);
  };
  const findTail = (tail: string): string | undefined => {
    const rows = (byName.get(path.posix.basename(tail).toLowerCase()) ?? []).filter((file) => file === tail || file.endsWith(`/${tail}`));
    return rows.length === 1 ? rows[0] : undefined;
  };

  // Names a project gives its own parts: packages in the same repository, "#name" imports and tsconfig paths.
  const own = new Map<string, string>();
  const short: Array<{ dir: string; key: string; to: string }> = [];
  const target = (value: any): string => (typeof value === "string" ? value : value && typeof value === "object" ? target(value.import ?? value.default ?? value.require ?? Object.values(value)[0]) : "");
  for (const file of files) {
    const name = path.posix.basename(file);
    const dir = path.posix.dirname(file);
    if (name === "package.json") {
      const pack = json(read(file)) ?? {};
      if (typeof pack.name === "string") {
        const main = target(pack.exports?.["."] ?? pack.exports) || pack.source || pack.module || pack.main || "";
        const entry = (typeof main === "string" && main && script(`${dir}/${main}`)) || script(`${dir}/src/index`) || script(`${dir}/index`);
        if (entry) own.set(pack.name, entry);
      }
      for (const [key, value] of Object.entries(pack.imports ?? {})) short.push({ dir, key, to: `${dir}/${target(value)}` });
    } else if (/^[jt]sconfig(\.[\w-]+)?\.json$/.test(name)) {
      const options = json(read(file))?.compilerOptions ?? {};
      const base = `${dir}/${typeof options.baseUrl === "string" ? options.baseUrl : "."}`;
      for (const [key, value] of Object.entries(options.paths ?? {})) for (const to of Array.isArray(value) ? value : []) if (typeof to === "string") short.push({ dir, key, to: `${base}/${to}` });
    }
  }
  // Every import looks through these. More than a real project has would only slow it down.
  short.splice(1000);
  short.sort((a, b) => b.dir.length - a.dir.length || b.key.length - a.key.length);
  const goModules = files.filter((file) => path.posix.basename(file) === "go.mod").map((file) => ({ dir: path.posix.dirname(file), name: /^module[ \t]+(\S+)/m.exec(read(file))?.[1] ?? "" })).filter((row) => row.name);
  const inside = (dir: string, file: string) => dir === "." || file.startsWith(`${dir}/`);
  const files1 = (file: string | undefined): Found => ({ files: file ? [file] : [] });

  function fromScript(from: string, dir: string, ref: string): Found {
    const clean = ref.replace(/[?].*$/, "");
    if (/^\.\.?(\/|$)/.test(clean)) return files1(script(`${dir}/${clean}`));
    if (clean.startsWith("/")) return files1(script(clean.slice(1)) ?? script(`public${clean}`));
    for (const row of short) {
      if (!inside(row.dir, from)) continue;
      const star = row.key.indexOf("*");
      if (star < 0 ? clean !== row.key : !(clean.startsWith(row.key.slice(0, star)) && clean.endsWith(row.key.slice(star + 1)) && clean.length >= row.key.length - 1)) continue;
      const middle = star < 0 ? "" : clean.slice(star, clean.length - (row.key.length - star - 1));
      const found = script(row.to.replace("*", () => middle));
      if (found) return files1(found);
    }
    const name = clean.split("/").slice(0, clean.startsWith("@") ? 2 : 1).join("/");
    if (own.has(name)) {
      const entry = own.get(name)!;
      const rest = clean.slice(name.length + 1);
      const home = files.length && rest ? path.posix.dirname(entry).replace(/(^|\/)src$/, "") || "." : "";
      return files1((rest && (script(`${home}/${rest}`) ?? script(`${home}/src/${rest}`))) || entry);
    }
    if (clean.startsWith("node:") || clean.startsWith("#") || !/^@?[\w.-]/.test(clean)) return { files: [] };
    return { files: [], outside: name };
  }

  function fromRust(from: string, dir: string, ref: string): Found {
    const stem = path.posix.basename(from, ".rs");
    const roots = new Set(["main", "lib", "mod"]);
    const home = roots.has(stem) ? dir : `${dir}/${stem}`;
    const module = (base: string, names: string[]): string | undefined => {
      for (let end = names.length; end > 0; end--) {
        const target = `${base}/${names.slice(0, end).join("/")}`;
        const found = first(`${target}.rs`, `${target}/mod.rs`);
        if (found) return found;
      }
      return undefined;
    };
    if (ref.startsWith("mod ")) return files1(module(home, [ref.slice(4)]));
    if (ref.startsWith("file ")) return files1(first(`${dir}/${ref.slice(5)}`));
    if (ref.startsWith("use ")) {
      const name = ref.slice(4);
      const local = module(home, [name]) ?? module(dir, [name]);
      return local ? files1(local) : { files: [], outside: name.replaceAll("_", "-") };
    }
    const names = ref.split("::").slice(1);
    if (ref.startsWith("crate")) {
      const at = `/${from}`.lastIndexOf("/src/");
      const base = at < 0 ? dir : from.slice(0, at + 3);
      return files1(module(base, names) ?? first(`${base}/main.rs`, `${base}/lib.rs`));
    }
    const up = roots.has(stem) ? path.posix.dirname(dir) : dir;
    return files1(module(up, names) ?? first(`${up}/mod.rs`, `${up}.rs`, `${up}/main.rs`, `${up}/lib.rs`));
  }

  function fromPython(dir: string, ref: string): Found {
    const part = ref.startsWith("part ");
    const text = part ? ref.slice(5) : ref;
    const dots = /^\.*/.exec(text)![0].length;
    const names = text.slice(dots).split(".").filter(Boolean).join("/");
    const module = (base: string) => first(...(names ? [`${base}/${names}.py`, `${base}/${names}/__init__.py`] : [`${base}/__init__.py`]));
    if (dots) {
      let base = dir;
      for (let i = 1; i < dots; i++) base = path.posix.dirname(base);
      return files1(module(base));
    }
    for (let base = dir; ; base = path.posix.dirname(base)) {
      const found = module(base) ?? module(`${base}/src`);
      if (found) return files1(found);
      if (base === ".") break;
    }
    return { files: [], ...(part || !names ? {} : { outside: names.split("/")[0] }) };
  }

  return (from, ref) => {
    const kind = ending(from);
    const dir = path.posix.dirname(from);
    if (/^([cm]?[jt]sx?|vue|svelte)$/.test(kind)) return fromScript(from, dir, ref);
    if (kind === "rs") return fromRust(from, dir, ref);
    if (kind === "py") return fromPython(dir, ref);
    if (kind === "go") {
      const home = goModules.find((row) => inside(row.dir, from) && (ref === row.name || ref.startsWith(`${row.name}/`)));
      if (home) return { files: (byDir.get(norm(`${home.dir}/${ref.slice(home.name.length + 1)}`) || ".") ?? []).slice(0, 8) };
      return ref.split("/")[0].includes(".") ? { files: [], outside: ref.split("/").slice(0, 3).join("/") } : { files: [] };
    }
    if (/^(java|kts?)$/.test(kind)) {
      const tail = ref.replaceAll(".", "/");
      return files1(endsWith(`${tail}.java`) ?? endsWith(`${tail}.kt`) ?? endsWith(`${path.posix.dirname(tail)}.java`));
    }
    // An address on the web, or a place in the same page.
    if (/^([a-z][\w+.-]*:|\/\/|#)/i.test(ref)) return { files: [] };
    if (ref.startsWith("note ")) {
      const name = ref.slice(5);
      return files1(first(`${name}.md`, name) ?? endsWith(/\.mdx?$/i.test(name) ? name : `${name}.md`));
    }
    let clean = ref.replace(/[?#].*$/, "");
    try {
      clean = decodeURIComponent(clean);
    } catch {
      // A plain percent sign.
    }
    if (!clean) return { files: [] };
    if (clean.startsWith("/")) return files1(first(clean.slice(1)));
    const near = `${dir}/${clean}`;
    if (/^(css|s[ac]ss|less)$/.test(kind)) {
      const base = path.posix.basename(near);
      const home = path.posix.dirname(near);
      return files1(first(near, ...["scss", "sass", "less", "css"].flatMap((end) => [`${near}.${end}`, `${home}/_${base}.${end}`])));
    }
    if (kind === "rb") return files1(first(near, `${near}.rb`));
    const found = first(near);
    return files1(found ?? (/^(c|cc|cpp|cxx|h|hh|hpp)$/.test(kind) ? endsWith(norm(clean)) : undefined));
  };
}
