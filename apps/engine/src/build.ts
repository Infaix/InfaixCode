// Build, run and test like an editor does: find the tools this project uses, start them, and turn what they print into
// a list of problems. Nothing is compiled in here. Only commands from this list can start, and only in a trusted folder.
import fs from "node:fs";
import path from "node:path";
import { dataPath, isWindows } from "#platform";
import { ApiError, ErrorCodes } from "#contracts";
import { requireProjectDir } from "./files.ts";
import { isTrusted } from "./harness.ts";

export type TaskKind = "build" | "run" | "test" | "other";
export interface Task {
  name: string;
  /** For cmd on Windows and sh elsewhere, where builds run. */
  command: string;
  /** For the terminal you type in, when that needs other words (PowerShell on Windows). */
  terminal?: string;
  kind: TaskKind;
  from: string;
  /** The program it needs, and how to get it when it is not installed. */
  needs?: string;
  missing?: string;
}

const GET: Record<string, string> = {
  node: "Install Node.js from nodejs.org.",
  npm: "Install Node.js from nodejs.org.",
  pnpm: "Install it with: npm install -g pnpm",
  yarn: "Install it with: npm install -g yarn",
  bun: "Install Bun from bun.sh.",
  deno: "Install Deno from deno.com.",
  cargo: "Install Rust from rustup.rs.",
  rustc: "Install Rust from rustup.rs.",
  go: "Install Go from go.dev.",
  python: "Install Python from python.org.",
  python3: "Install Python from python.org.",
  dotnet: "Install the .NET SDK from dotnet.microsoft.com.",
  java: "Install a JDK, for example from adoptium.net.",
  javac: "Install a JDK, for example from adoptium.net.",
  mvn: "Install Maven from maven.apache.org.",
  gradle: "Install Gradle from gradle.org.",
  cmake: "Install CMake from cmake.org.",
  make: isWindows() ? "Windows has no make. MSYS2 (msys2.org) has one." : "Install it with: xcode-select --install (Mac), or your package manager.",
  clang: isWindows() ? "Install LLVM from llvm.org, or Visual Studio with C++." : "Install it with: xcode-select --install (Mac), or your package manager.",
};

Object.assign(GET, {
  ruby: "Install Ruby from ruby-lang.org.",
  php: "Install PHP from php.net.",
  lua: "Install Lua from lua.org.",
  luau: "Install Luau from luau.org.",
  perl: isWindows() ? "Install Strawberry Perl from strawberryperl.com." : "Install Perl from perl.org.",
  Rscript: "Install R from r-project.org.",
  julia: "Install Julia from julialang.org.",
  kotlinc: "Install the Kotlin compiler from kotlinlang.org.",
  swift: "Install Swift from swift.org.",
  dart: "Install Dart from dart.dev.",
  elixir: "Install Elixir from elixir-lang.org.",
  runghc: "Install Haskell with GHCup from haskell.org/ghcup.",
  zig: "Install Zig from ziglang.org.",
  nim: "Install Nim from nim-lang.org.",
  scala: "Install Scala from scala-lang.org.",
  groovy: "Install Groovy from groovy-lang.org.",
  ocaml: "Install OCaml from ocaml.org.",
  crystal: "Install Crystal from crystal-lang.org.",
  v: "Install V from vlang.io.",
  rdmd: "Install D from dlang.org.",
  tclsh: "Install Tcl from tcl-lang.org.",
  gfortran: "Install GCC with Fortran from gcc.gnu.org.",
  fpc: "Install Free Pascal from freepascal.org.",
  erlc: "Install Erlang from erlang.org.",
  clojure: "Install Clojure from clojure.org.",
  godot: "Install Godot from godotengine.org.",
  pdflatex: isWindows() ? "Install MiKTeX from miktex.org." : "Install TeX Live from tug.org/texlive.",
  typst: "Install Typst from typst.app.",
  sh: "Windows has no sh. Git for Windows (git-scm.com) brings one.",
  powershell: "Only Windows has Windows PowerShell.",
});

/** One file with an interpreter: how it ends, and the words before its name. */
const SCRIPTS: Record<string, string> = {
  ".rb": "ruby", ".php": "php", ".lua": "lua", ".luau": "luau", ".pl": "perl", ".r": "Rscript", ".jl": "julia", ".swift": "swift", ".dart": "dart run", ".exs": "elixir", ".ex": "elixir", ".hs": "runghc", ".zig": "zig run", ".nim": "nim r",
  ".scala": "scala run", ".sc": "scala run", ".groovy": "groovy", ".ml": "ocaml", ".cr": "crystal run", ".v": "v run", ".d": "rdmd", ".tcl": "tclsh", ".fsx": "dotnet fsi", ".clj": "clojure -M", ".kts": "kotlinc -script",
};

let known: { at: number; found: Map<string, boolean> } = { at: 0, found: new Map() };

/** Is this program on the PATH? Remembered for a minute. */
export function installed(name: string): boolean {
  if (Date.now() - known.at > 60_000) known = { at: Date.now(), found: new Map() };
  const before = known.found.get(name);
  if (before !== undefined) return before;
  const endings = isWindows() ? (process.env.PATHEXT ?? ".EXE;.CMD;.BAT").split(";") : [""];
  const dirs = (process.env.PATH ?? process.env.Path ?? "").split(path.delimiter).filter(Boolean);
  const found = dirs.some((dir) => endings.some((ending) => {
    const file = path.join(dir, name + ending);
    // Windows puts links to its Store under this name. They are not Python.
    return fs.existsSync(file) && !/WindowsApps/i.test(dir);
  }));
  known.found.set(name, found);
  return found;
}

/** Double quotes keep a name whole in cmd, PowerShell and sh, as long as these signs are not in it. */
/** PowerShell also reads curly quotes as quotes. */
const plainName = (name: string) => !/["\u2018-\u201f\uff02`$%!^&|<>;\u0000-\u001f]/.test(name) && !name.startsWith("-");

function task(kind: TaskKind, from: string, command: string, extra: Partial<Task> = {}): Task {
  const needs = extra.needs ?? command.split(" ")[0];
  return { name: command, command, kind, from, ...(GET[needs] && !installed(needs) ? { missing: GET[needs] } : {}), ...extra, needs };
}

const python = () => (isWindows() || !installed("python3") ? "python" : "python3");

function kindOf(name: string): TaskKind {
  if (/^(build|compile|typecheck|tsc)(:|$)/.test(name)) return "build";
  if (/^test(:|$)/.test(name)) return "test";
  return /^(dev|start|serve|preview)(:|$)/.test(name) ? "run" : "other";
}

/** One file by itself: what runs or compiles it. Programs go to our own folder, so the project stays clean and nobody else can put one there. */
export function fileTasks(root: string, file: string): Task[] {
  const name = path.basename(file);
  const shown = file.replaceAll("\\", "/");
  if (!plainName(shown)) return [];
  const own = `"./${shown}"`;
  const out = path.join(dataPath("build"), `${path.parse(name).name.replace(/[^\w-]/g, "_")}${isWindows() ? ".exe" : ""}`);
  const run = (command: string, needs?: string) => [task("run", name, command, { name: `Run ${name}`, needs })];
  const compiled = (compile: string, needs: string, start?: string): Task[] => {
    if (!plainName(out)) return [];
    // PowerShell 5 has no "&&".
    const both = isWindows() ? `${compile}; if ($?) { ${start ?? `& "${out}"`} }` : `${compile} && ${start ?? `"${out}"`}`;
    return [task("run", name, `${compile} && ${start ?? `"${out}"`}`, { name: `Run ${name}`, terminal: both, needs }), task("build", name, compile, { name: `Build ${name}`, needs })];
  };
  switch (path.extname(name).toLowerCase()) {
    case ".js": case ".mjs": case ".cjs": case ".ts": case ".mts": return run(`node ${own}`);
    case ".py": return run(`${python()} ${own}`);
    case ".go": return run(`go run ${own}`);
    case ".java": return run(`java ${own}`);
    case ".cs": return run(`dotnet run ${own}`);
    case ".rs": return compiled(`rustc --edition 2024 ${own} -o "${out}"`, "rustc");
    case ".c": case ".cpp": case ".cc": case ".cxx": {
      const cpp = !name.toLowerCase().endsWith(".c");
      const tool = [cpp ? "clang++" : "clang", cpp ? "g++" : "gcc"].find(installed) ?? (cpp ? "clang++" : "clang");
      return compiled(`${tool} -g ${cpp ? "-std=c++20 " : ""}${own} -o "${out}"`, installed(tool) ? tool : "clang");
    }
    case ".sh": return run(`sh ${own}`);
    case ".ps1": return run(`powershell -ExecutionPolicy Bypass -File ${own}`);
    case ".bat": case ".cmd": return isWindows() ? [task("run", name, `"${shown.replaceAll("/", "\\")}"`, { name: `Run ${name}`, terminal: `& ${own}`, needs: "cmd" })] : [];
    case ".kt": return compiled(`kotlinc ${own} -include-runtime -d "${out}.jar"`, "kotlinc", `java -jar "${out}.jar"`);
    case ".f90": case ".f95": case ".f03": case ".f08": return compiled(`gfortran ${own} -o "${out}"`, "gfortran");
    case ".pas": return compiled(`fpc ${own} -o"${out}"`, "fpc");
    case ".tex": return [task("build", name, `pdflatex -interaction=nonstopmode ${own}`, { name: `Make a PDF of ${name}` })];
    case ".typ": return [task("build", name, `typst compile ${own}`, { name: `Make a PDF of ${name}` })];
    default: {
      const script = SCRIPTS[path.extname(name).toLowerCase()];
      return script ? run(`${script} ${own}`) : [];
    }
  }
}

/** Every kind of file this can run or build by itself, and whether this computer has what it takes. */
export function languageTools(): Array<{ file: string; needs: string; installed: boolean; get: string }> {
  const ends = [".js", ".ts", ".py", ".go", ".java", ".cs", ".rs", ".c", ".cpp", ".sh", ".ps1", ".kt", ".f90", ".pas", ".tex", ".typ", ...(isWindows() ? [".bat"] : []), ...Object.keys(SCRIPTS)];
  return ends.map((end) => {
    const needs = fileTasks("", `file${end}`)[0]?.needs ?? "";
    return { file: end.slice(1), needs, installed: installed(needs), get: GET[needs] ?? "" };
  });
}

/** What can be run here: scripts, and the commands this kind of project usually has. */
export function projectTasks(root: unknown, file?: unknown): Task[] {
  const real = requireProjectDir(typeof root === "string" ? root : "");
  // These run the project's own code, so a folder you do not trust offers none.
  if (!isTrusted(real)) return [];
  let names: string[] = [];
  try {
    names = fs.readdirSync(real);
  } catch {
    // an unreadable folder has nothing to offer
  }
  const has = (name: string) => names.includes(name);
  const ending = (end: string) => names.find((name) => name.toLowerCase().endsWith(end) && plainName(name));
  const read = (name: string) => {
    try {
      return fs.readFileSync(path.join(real, name), "utf8");
    } catch {
      return "";
    }
  };
  const tasks: Task[] = [];
  if (typeof file === "string" && file && !path.isAbsolute(file) && !file.split(/[\\/]/).includes("..") && fs.existsSync(path.join(real, file))) tasks.push(...fileTasks(real, file));
  const add = (kind: TaskKind, from: string, command: string) => tasks.push(task(kind, from, command));

  const pkg = json(read("package.json"));
  const tool = has("pnpm-lock.yaml") ? "pnpm" : has("yarn.lock") ? "yarn" : has("bun.lock") || has("bun.lockb") ? "bun" : "npm";
  // Names go onto a command line, so odd ones are left out.
  for (const name of Object.keys(pkg.scripts ?? {}).filter((name) => /^[\w:.-]+$/.test(name) && !name.startsWith("-")).slice(0, 60)) {
    tasks.push(task(kindOf(name), "package.json", `${tool} run ${name}`, { name }));
  }
  if (has("tsconfig.json") && !pkg.scripts?.build && names.includes("node_modules")) add("build", "tsconfig.json", "npx tsc --noEmit");
  if (has("Cargo.toml")) for (const [kind, what] of [["run", "run"], ["build", "build"], ["test", "test"], ["other", "clippy"]] as const) add(kind, "Cargo.toml", `cargo ${what}`);
  if (has("go.mod")) for (const [kind, what] of [["run", "run ."], ["build", "build ./..."], ["test", "test ./..."]] as const) add(kind, "go.mod", `go ${what}`);
  for (const name of Object.keys(json(read("deno.json")).tasks ?? {}).filter((name) => /^[\w:.-]+$/.test(name) && !name.startsWith("-")).slice(0, 40)) add(kindOf(name), "deno.json", `deno task ${name}`);
  if (has("pyproject.toml") || has("requirements.txt")) {
    const main = ["main.py", "app.py", "manage.py"].find(has);
    if (main) add("run", "Python", `${python()} ${main}`);
    add("test", "Python", `${python()} -m pytest`);
  }
  const net = ending(".sln") ?? ending(".csproj") ?? ending(".fsproj");
  if (net) for (const [kind, what] of [["build", "build"], ["run", "run"], ["test", "test"]] as const) add(kind, net, `dotnet ${what}`);
  if (has("CMakeLists.txt")) {
    tasks.push(task("build", "CMakeLists.txt", "cmake -S . -B build && cmake --build build", { name: "cmake build", terminal: isWindows() ? "cmake -S . -B build; if ($?) { cmake --build build }" : undefined }));
    add("test", "CMakeLists.txt", "ctest --test-dir build");
  }
  if (has("pom.xml")) for (const [kind, what] of [["build", "package"], ["test", "test"]] as const) add(kind, "pom.xml", `mvn ${what}`);
  if (has("build.gradle") || has("build.gradle.kts")) {
    const own = isWindows() ? has("gradlew.bat") && ".\\gradlew.bat" : has("gradlew") && "./gradlew";
    for (const [kind, what] of [["build", "build"], ["run", "run"], ["test", "test"]] as const) add(kind, "Gradle", `${own || "gradle"} ${what}`);
  }
  for (const [, name] of read("Makefile").matchAll(/^([A-Za-z][\w-]*):(?!=)/gm)) add(name === "all" ? "build" : kindOf(name), "Makefile", `make ${name}`);
  return tasks.slice(0, 120);
}

function json(text: string): { scripts?: Record<string, unknown>; tasks?: Record<string, unknown> } {
  try {
    const value = JSON.parse(text);
    return value && typeof value === "object" ? value : {};
  } catch {
    return {};
  }
}

/** The task to start. A command that is not on the list is never run from here. */
export function pickTask(root: unknown, command: unknown, file: unknown): Task {
  const found = projectTasks(root, file).find((one) => one.command === command);
  if (!found) throw new ApiError(ErrorCodes.BAD_REQUEST, "this folder is not trusted, or it has no such command");
  if (found.missing) throw new ApiError(ErrorCodes.BAD_REQUEST, `${found.needs} is not installed. ${found.missing}`);
  return found;
}

export interface Problem {
  file: string;
  line: number;
  column: number;
  severity: "error" | "warning";
  text: string;
  code?: string;
}

// file(line,col): error CODE: text            tsc, MSBuild, MSVC
const PAREN = /^\s*(.+?)\((\d+)(?:,(\d+))?(?:,\d+,\d+)?\)\s*:\s*(?:fatal )?(error|warning)\s+([A-Z]+\d+)\s*:\s*(.*)$/;
// file:line:col: error: text                  gcc, clang
const COLON = /^\s*(.+?):(\d+):(\d+):\s*(?:fatal )?(error|warning):\s*(.*)$/;
// file:line:col - error TS1: text             tsc with colours
const PRETTY = /^\s*(.+?):(\d+):(\d+)\s+-\s+(error|warning)\s+(\w+):\s*(.*)$/;
// file.java:line: error: text                 javac
const JAVA = /^\s*(.+?\.java):(\d+):\s*(error|warning):\s*(.*)$/;
// file.go:line:col: text                      go build, go vet
const GO = /^\s*(?:vet: )?(.+?\.go):(\d+):(\d+):\s*(.*)$/;
// error[E1]: text, then "--> file:line:col"   rustc
const RUST = /^(error|warning)(?:\[(\w+)\])?: (.*)$/;
const RUST_AT = /^\s*--> (.+?):(\d+):(\d+)$/;
// "  File "x.py", line 3", last line names it  Python
const PYTHON = /^\s*File "(.+?)", line (\d+)/;
const PYTHON_END = /^([A-Z][\w.]*(?:Error|Exception|Interrupt|Exit))(?:: (.*))?$/;
// "  12:5  error  text  rule" under a file name   eslint
const LINT = /^\s+(\d+):(\d+)\s+(error|warning)\s+(.+?)(?:\s{2,}(\S+))?$/;
// "    at f (file.js:3:9)"                    Node
const NODE = /^\s+at (?:.*?\()?(?:file:\/{2,3})?((?:[A-Za-z]:)?[^():]+?\.[cm]?[jt]sx?):(\d+):(\d+)\)?$/;

/** The problems in what a compiler, linter or program printed. Only files inside the project count. */
export function findProblems(root: string, output: string): Problem[] {
  const found: Problem[] = [];
  const seen = new Set<string>();
  const here = path.resolve(root);
  const add = (file: string, line: string, column: string | undefined, severity: string, text: string, code?: string) => {
    const relative = path.relative(here, path.resolve(here, file.trim()));
    if (!relative || relative.startsWith("..") || path.isAbsolute(relative) || /(^|[\\/])node_modules[\\/]/.test(relative)) return;
    const one: Problem = { file: relative.replaceAll("\\", "/"), line: Number(line) || 1, column: Number(column) || 1, severity: severity === "warning" ? "warning" : "error", text: text.trim().slice(0, 600), code };
    const key = JSON.stringify([one.file, one.line, one.column, one.text]);
    if (!seen.has(key) && found.length < 500) found.push(one);
    seen.add(key);
  };
  let rust: RegExpExecArray | null = null;
  let python: RegExpExecArray | null = null;
  let thrown = "";
  let lintFile = "";
  // Colours are taken out first. Very long lines are data, not messages, and would be slow to match.
  for (const raw of output.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "").split(/\r?\n/)) {
    if (raw.length > 2_000) continue;
    const text = raw.trimEnd();
    let m: RegExpExecArray | null;
    if ((m = RUST_AT.exec(text)) && rust) {
      add(m[1], m[2], m[3], rust[1], rust[3], rust[2]);
      rust = null;
    } else if ((m = PAREN.exec(text))) add(m[1], m[2], m[3], m[4], m[6].replace(/ \[[^\]]+proj\]$/, ""), m[5]);
    else if ((m = PRETTY.exec(text))) add(m[1], m[2], m[3], m[4], m[6], m[5]);
    else if ((m = COLON.exec(text))) add(m[1], m[2], m[3], m[4], m[5]);
    else if ((m = JAVA.exec(text))) add(m[1], m[2], undefined, m[3], m[4]);
    else if ((m = GO.exec(text))) add(m[1], m[2], m[3], "error", m[4]);
    else if ((m = PYTHON.exec(text))) {
      // The last one in your own files is where it went wrong.
      const inside = path.relative(here, path.resolve(here, m[1]));
      if (!inside.startsWith("..") && !path.isAbsolute(inside)) python = m;
    } else if ((m = LINT.exec(text)) && lintFile) add(lintFile, m[1], m[2], m[3], m[4], m[5]);
    else if ((m = NODE.exec(text)) && thrown) {
      const before = found.length;
      add(m[1], m[2], m[3], "error", thrown);
      if (found.length > before) thrown = "";
    } else if ((m = PYTHON_END.exec(text))) {
      if (python) add(python[1], python[2], undefined, "error", m[2] ? `${m[1]}: ${m[2]}` : m[1]);
      python = null;
      thrown = text;
    } else if ((m = RUST.exec(text))) rust = m;
    else if (/^(?:Uncaught )?(?:\w*Error|AssertionError)(?: \[\w+\])?: /.test(text)) thrown = text;
    // eslint prints the file's name on a line of its own.
    if (/^\S.*\.\w{1,5}$/.test(text) && !text.includes(": ")) lintFile = text;
    else if (!text) lintFile = "";
  }
  return found.sort((a, b) => Number(a.severity === "warning") - Number(b.severity === "warning"));
}
