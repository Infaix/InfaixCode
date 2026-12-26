//! Colours for languages without a tree-sitter grammar: a small reader that knows comments, strings, numbers and
//! keywords. One line in the table adds a language, and so does a file in the languages folder of your InfaixCode data.
use crate::syntax::{Kind, Lang, Spans};
use std::sync::OnceLock;

pub struct Language {
    pub name: &'static str,
    /// Endings without the dot, and whole file names in small letters.
    pub files: &'static [&'static str],
    /// Starts a comment up to the end of the line. The first one is what Ctrl+/ writes.
    line: &'static [&'static str],
    block: &'static [(&'static str, &'static str)],
    /// Signs around text. Three of them in a row go over many lines.
    quotes: &'static str,
    words: &'static str,
    /// SQL and others: SELECT is select.
    any_case: bool,
    /// Yours, from a file.
    pub own: bool,
}

const fn language(name: &'static str, files: &'static [&'static str], line: &'static [&'static str], block: &'static [(&'static str, &'static str)], quotes: &'static str, words: &'static str) -> Language {
    Language { name, files, line, block, quotes, words, any_case: false, own: false }
}

const fn loud(mut language: Language) -> Language {
    language.any_case = true;
    language
}

const C: &[(&str, &str)] = &[("/*", "*/")];
const XML: &[(&str, &str)] = &[("<!--", "-->")];
const SLASH: &[&str] = &["//"];
const HASH: &[&str] = &["#"];
const DASH: &[&str] = &["--"];

const KNOWN: &[Language] = &[
    language("Java", &["java"], SLASH, C, "\"'", "abstract assert boolean break byte case catch char class const continue default do double else enum extends final finally float for if implements import instanceof int interface long native new null package permits private protected public record return sealed short static super switch synchronized this throw throws transient true false try var void volatile while yield"),
    language("Kotlin", &["kt", "kts"], SLASH, C, "\"'", "abstract as break by catch class companion const constructor continue crossinline data do else enum false final finally for fun get if import in infix init inline interface internal is lateinit null object open operator out override package private protected public reified return sealed set super suspend this throw true try typealias val var vararg when where while"),
    language("Swift", &["swift"], SLASH, C, "\"", "actor any as associatedtype async await break case catch class continue default defer deinit do else enum extension fallthrough false fileprivate for func guard if import in init inout internal is let mutating nil open operator private protocol public repeat rethrows return self Self some static struct subscript super switch throw throws true try typealias var weak where while"),
    language("C#", &["cs", "csx"], SLASH, C, "\"'", "abstract as async await base bool break byte case catch char checked class const continue decimal default delegate do double else enum event explicit extern false finally fixed float for foreach get if implicit in init int interface internal is lock long namespace new null object operator out override params private protected public readonly record ref required return sbyte sealed set short sizeof stackalloc static string struct switch this throw true try typeof uint ulong unchecked unsafe ushort using var virtual void volatile when where while with yield"),
    language("C++", &["cpp", "hpp", "cc", "cxx", "hh", "hxx", "ino"], SLASH, C, "\"'", "alignas alignof auto bool break case catch char class co_await co_return co_yield concept const consteval constexpr constinit continue decltype default delete do double dynamic_cast else enum explicit export extern false final float for friend goto if inline int long mutable namespace new noexcept nullptr operator override private protected public reinterpret_cast requires return short signed sizeof static static_assert static_cast struct switch template this thread_local throw true try typedef typename union unsigned using virtual void volatile while #include #define #if #ifdef #ifndef #endif #else #pragma"),
    language("Objective-C", &["m", "mm"], SLASH, C, "\"'", "@interface @implementation @end @property @protocol @selector @synthesize @class @autoreleasepool BOOL NO YES auto break case char const continue default do double else enum extern float for id if int long nil return self short signed sizeof static struct super switch typedef union unsigned void while #import #include #define"),
    language("PHP", &["php", "phtml"], &["//", "#"], C, "\"'", "abstract and array as break callable case catch class clone const continue declare default do echo else elseif empty enum extends false final finally fn for foreach function global goto if implements include include_once instanceof insteadof interface isset list match namespace new null or print private protected public readonly require require_once return static switch throw trait true try unset use var while xor yield"),
    language("Ruby", &["rb", "rake", "gemspec", "rakefile", "gemfile"], HASH, &[("=begin", "=end")], "\"'`", "alias and begin break case class def defined? do else elsif end ensure false for if in module next nil not or redo rescue retry return self super then true undef unless until when while yield require require_relative attr_accessor attr_reader puts"),
    language("Scala", &["scala", "sc", "sbt"], SLASH, C, "\"'", "abstract case catch class def derives do else enum export extends extension false final finally for forSome given if implicit import inline lazy match new null object opaque open override package private protected return sealed super then this throw trait transparent true try type using val var while with yield"),
    language("Dart", &["dart"], SLASH, C, "\"'", "abstract as assert async await base break case catch class const continue covariant default deferred do dynamic else enum export extends extension external factory false final finally for Function get hide if implements import in interface is late library mixin new null on operator part required rethrow return sealed set show static super switch sync this throw true try typedef var void when while with yield"),
    language("Lua", &["lua", "luau", "rockspec"], DASH, &[("--[[", "]]")], "\"'`", "and break continue do else elseif end export false for function goto if in local nil not or repeat return then true type until while self"),
    language("Perl", &["pl", "pm", "t"], HASH, &[("=pod", "=cut")], "\"'`", "and cmp continue do else elsif eq for foreach ge gt if last le local lt my ne next no not or our package print redo require return sub undef unless until use while x xor"),
    language("R", &["r", "rmd"], HASH, &[], "\"'`", "break else FALSE for function if in Inf NA NaN next NULL repeat return TRUE while library require"),
    language("Julia", &["jl"], HASH, &[("#=", "=#")], "\"", "abstract baremodule begin break catch const continue do else elseif end export false finally for function global if import in isa let local macro module mutable nothing primitive quote return struct true try type using where while"),
    language("Haskell", &["hs", "lhs"], DASH, &[("{-", "-}")], "\"", "as case class data default deriving do else family forall foreign hiding if import in infix infixl infixr instance let mdo module newtype of proc qualified rec then type where"),
    language("Elixir", &["ex", "exs", "heex"], HASH, &[], "\"'", "after alias and case catch cond def defdelegate defexception defguard defimpl defmacro defmodule defp defprotocol defstruct do else end false fn for if import in nil not or quote raise receive require rescue true try unless unquote use when with"),
    language("Erlang", &["erl", "hrl"], &["%"], &[], "\"'", "after and andalso band begin bnot bor bsl bsr bxor case catch cond div end fun if let maybe not of or orelse receive rem try when xor"),
    language("Clojure", &["clj", "cljs", "cljc", "edn"], &[";"], &[], "\"", "def defmacro defmethod defmulti defn defn- defonce defprotocol defrecord deftype do doseq dotimes false fn for if if-let if-not import let letfn loop nil ns quote recur reify require true try catch finally when when-let when-not"),
    language("Lisp", &["lisp", "lsp", "el", "scm", "ss", "rkt"], &[";"], &[("#|", "|#")], "\"", "and begin case cond define defmacro defparameter defun defvar do else if lambda let let* letrec loop nil not or progn quote set! setf setq t unless when"),
    language("F#", &["fs", "fsx", "fsi"], SLASH, &[("(*", "*)")], "\"", "abstract and as async begin class default do done downcast downto elif else end exception extern false finally for fun function if in inherit inline interface internal lazy let match member module mutable namespace new null of open or override private public rec return static struct then to true try type use val void when while with yield"),
    language("OCaml", &["ml", "mli"], &[], &[("(*", "*)")], "\"", "and as assert begin class constraint do done downto else end exception external false for fun function functor if in include inherit initializer lazy let match method module mutable new nonrec object of open or private rec sig struct then to true try type val virtual when while with"),
    language("Zig", &["zig", "zon"], SLASH, &[], "\"'", "align allowzero and anyframe anytype asm break catch comptime const continue defer else enum errdefer error export extern false fn for if inline noalias null opaque or orelse packed pub resume return struct suspend switch test threadlocal true try undefined union unreachable usingnamespace var volatile while"),
    language("Nim", &["nim", "nims"], HASH, &[("#[", "]#")], "\"", "addr and as asm bind block break case cast concept const continue converter defer discard distinct div do elif else end enum except export false finally for from func if import in include interface is isnot iterator let macro method mixin mod nil not notin object of or out proc ptr raise ref return shl shr static template true try tuple type using var when while xor yield"),
    language("Crystal", &["cr"], HASH, &[], "\"'`", "abstract alias as begin break case class def do else elsif end ensure enum extend false for fun if in include instance_sizeof lib macro module next nil of out pointerof private protected require rescue return select self sizeof struct super then true type typeof union unless until when while with yield"),
    language("V", &["v", "vsh"], SLASH, C, "\"'`", "as asm assert atomic break const continue defer else enum false fn for go if import in interface is lock match module mut none or pub return rlock select shared sizeof spawn static struct true type union unsafe"),
    language("D", &["d", "di"], SLASH, &[("/*", "*/"), ("/+", "+/")], "\"'`", "abstract alias align asm assert auto bool break case cast catch char class const continue debug default delegate delete deprecated do double else enum export extern false final finally float for foreach function goto if immutable import in inout int interface invariant is lazy long mixin module new nothrow null out override package private protected public pure ref return scope shared short static struct super switch template this throw true try typeof union unittest version void while with"),
    language("Groovy", &["groovy", "gradle", "jenkinsfile"], SLASH, C, "\"'", "abstract as assert boolean break case catch class const continue def default do double else enum extends false final finally float for if implements import in instanceof int interface long new null package private protected public return static super switch this throw throws trait true try var void while"),
    language("Solidity", &["sol"], SLASH, C, "\"'", "abstract address anonymous as assembly bool break bytes calldata case catch constant constructor continue contract default delete do else emit enum error event external fallback false fixed for from function if immutable import indexed int interface internal is library mapping memory modifier new override payable pragma private public pure receive return returns revert storage string struct switch true try type uint uint256 unchecked using view virtual while"),
    language("GDScript", &["gd"], HASH, &[], "\"'", "and as assert await break class class_name const continue elif else enum export extends false for func if in is match not null onready or pass preload return self setget signal static super true var void while yield"),
    language("Vue", &["vue"], &[], &[("<!--", "-->"), ("/*", "*/")], "\"'`", "async await class const default else export false for from function if import in let new null of return script setup style template this true undefined var while"),
    language("Svelte", &["svelte", "astro"], &[], &[("<!--", "-->"), ("/*", "*/")], "\"'`", "async await class const default each else export false for from function if import in let new null of return script style then this true undefined var while"),
    language("SCSS", &["scss", "sass", "less", "styl"], SLASH, C, "\"'", "@charset @each @else @extend @font-face @for @forward @function @if @import @include @keyframes @media @mixin @return @supports @use @while !important !default"),
    language("XML", &["xml", "svg", "xaml", "csproj", "fsproj", "vbproj", "props", "targets", "plist", "xsd", "xsl", "rss", "resx", "storyboard", "xib"], &[], XML, "\"'", ""),
    language("PowerShell", &["ps1", "psm1", "psd1"], HASH, &[("<#", "#>")], "\"'", "begin break catch class continue data do dynamicparam else elseif end enum exit filter finally for foreach from function if in param process return switch throw trap try until using while"),
    loud(language("Batch", &["bat", "cmd"], &["REM ", "::"], &[], "\"", "call cd cls copy defined del echo else endlocal errorlevel exist exit for goto if in mkdir move not off on pause popd pushd rem ren rmdir set setlocal shift start title type")),
    language("Fish", &["fish", "nu"], HASH, &[], "\"'", "and begin break case continue else end for function if in not or return set switch while"),
    loud(language("SQL", &["sql", "psql", "ddl"], DASH, C, "'\"`", "add all alter and any as asc auto_increment begin between bigint boolean by cascade case cast char check column commit constraint create cross cube current_date current_timestamp database date decimal declare default delete desc distinct drop else end except exists explain false fetch float for foreign from full function grant group having if ilike in index inner insert int integer intersect into is join json key left like limit materialized not null numeric offset on or order outer over partition primary procedure recursive references replace returning returns revoke right rollback rollup row rows select sequence serial set smallint table text then time timestamp to trigger true truncate union unique update uuid using values varchar view when where window with")),
    loud(language("Dockerfile", &["dockerfile", "containerfile"], HASH, &[], "\"'", "add arg as cmd copy entrypoint env expose from healthcheck label maintainer onbuild run shell stopsignal user volume workdir")),
    language("Makefile", &["makefile", "gnumakefile", "mk", "just", "justfile"], HASH, &[], "\"'", "define else endef endif export ifdef ifeq ifndef ifneq include override unexport vpath"),
    loud(language("CMake", &["cmake", "cmakelists.txt"], HASH, &[("#[[", "]]")], "\"", "add_custom_command add_custom_target add_executable add_library add_subdirectory add_test cmake_minimum_required else elseif endforeach endfunction endif endmacro endwhile file find_library find_package foreach function if include include_directories install link_directories list macro message option project return set string target_compile_definitions target_compile_options target_include_directories target_link_libraries unset while")),
    language("Terraform", &["tf", "tfvars", "hcl"], &["#", "//"], C, "\"", "data dynamic false for for_each if in locals module null output provider resource terraform true variable"),
    language("Nix", &["nix"], HASH, C, "\"", "assert else false if in inherit let null or rec then true with"),
    language("GraphQL", &["graphql", "gql"], HASH, &[], "\"", "directive enum extend false fragment implements input interface mutation null on query repeatable scalar schema subscription true type union"),
    language("Protobuf", &["proto"], SLASH, C, "\"'", "bool bytes double enum extend extensions false fixed32 fixed64 float import int32 int64 map message oneof option optional package public repeated required reserved returns rpc service sint32 sint64 stream string syntax to true uint32 uint64 weak"),
    language("Prisma", &["prisma"], SLASH, &[], "\"", "datasource enum false generator model true type view"),
    language("Shader", &["glsl", "vert", "frag", "comp", "hlsl", "wgsl", "metal", "shader", "gdshader"], SLASH, C, "\"", "attribute bool break case cbuffer const continue default discard do else enum false float float2 float3 float4 fn for half if in inout int let mat2 mat3 mat4 out precision return sampler2D shader_type struct switch true uint uniform var varying vec2 vec3 vec4 void while #version #define #include #if #ifdef #endif"),
    language("Assembly", &["asm", "s", "nasm"], &[";", "#"], C, "\"'", "adc add and bl bx call cmp db dd dec div dq dw equ extern global imul inc int jae jbe je jg jge jl jle jmp jne jnz jz ldr lea loop mov movzx mul neg nop not or pop push ret sar section shl shr str sub syscall test xor"),
    loud(language("Fortran", &["f", "f90", "f95", "f03", "f08", "for"], &["!"], &[], "\"'", "allocatable allocate call case character complex contains cycle deallocate dimension do else elseif end enddo endif exit function if implicit in inout integer intent interface logical module none only out parameter pointer print program pure read real recursive result return save select stop subroutine then type use while write")),
    loud(language("Pascal", &["pas", "pp", "dpr", "lpr"], SLASH, &[("{", "}"), ("(*", "*)")], "'", "and array as begin case class const constructor destructor div do downto else end except exports file finally for function goto if implementation in inherited initialization interface is label library mod nil not object of on or packed procedure program property raise record repeat set shl shr string then to try type unit until uses var while with xor")),
    loud(language("Visual Basic", &["vb", "vbs", "bas"], &["'"], &[], "\"", "and as boolean byref byval call case class const date dim do double each else elseif end enum event exit false finally for friend function get handles if imports in inherits integer interface is long loop me mod module mybase namespace new next not nothing object of on option or overrides private property protected public readonly redim return select set shared single static step string structure sub then throw to true try until using when while with")),
    loud(language("Ada", &["adb", "ads"], DASH, &[], "\"", "abort abs accept access all and array at begin body case constant declare delay delta digits do else elsif end entry exception exit for function generic goto if in interface is limited loop mod new not null of or others out overriding package pragma private procedure protected raise range record rem renames requeue return reverse select separate some subtype synchronized tagged task terminate then type until use when while with xor")),
    loud(language("COBOL", &["cob", "cbl", "cpy"], &["*>"], &[], "\"'", "accept add call close compute data display divide division else end-if end-perform environment evaluate exit file from giving go identification if input into is linkage move multiply not occurs open output perform pic picture procedure program-id read run section stop subtract to until using value varying when working-storage write")),
    language("Verilog", &["sv", "svh", "vh"], SLASH, C, "\"", "always always_comb always_ff assign automatic begin bit case class default else end endcase endclass endfunction endmodule endtask enum for forever function generate if import initial inout input int integer interface localparam logic modport module negedge output package parameter posedge reg repeat return signed struct task typedef unsigned while wire"),
    loud(language("VHDL", &["vhd", "vhdl"], DASH, C, "\"", "abs after alias all and architecture array assert attribute begin block body buffer bus case component configuration constant downto else elsif end entity exit file for function generate generic if in inout is library loop map mod nand next nor not null of on or others out package port procedure process range record report return select signal subtype then to type until use variable wait when while with xor")),
    language("MATLAB", &["matlab", "mlx"], &["%"], &[("%{", "%}")], "\"", "break case catch classdef continue else elseif end for function global if methods otherwise parfor persistent properties return switch try while"),
    language("Tcl", &["tcl", "tk"], HASH, &[], "\"", "break catch continue else elseif expr for foreach global if incr lappend namespace proc puts return set switch upvar variable while"),
    language("AWK", &["awk"], HASH, &[], "\"", "BEGIN END break continue delete do else exit for function getline gsub if in length match next print printf return split sprintf sub substr while"),
    language("LaTeX", &["tex", "sty", "cls", "bib", "typ"], &["%"], &[], "", "\\begin \\end \\section \\subsection \\chapter \\documentclass \\usepackage \\newcommand \\item \\label \\ref \\cite \\textbf \\textit \\input \\include"),
    language("INI", &["ini", "cfg", "conf", "properties", "env", "editorconfig", "gitconfig", "npmrc", "service", "desktop"], &["#", ";"], &[], "\"'", "false no off on true yes"),
    language("Ignore list", &["gitignore", "dockerignore", "npmignore", "eslintignore"], HASH, &[], "", ""),
    language("CSV", &["csv", "tsv"], &[], &[], "\"", ""),
];

/// One you wrote yourself: {"name", "files", "line", "block", "quotes", "words", "anyCase"}.
fn from_file(text: &str) -> Option<Language> {
    let read: serde_json::Value = serde_json::from_str(text).ok()?;
    // They live as long as the program, like the built-in ones.
    let keep = |text: &str| -> &'static str { Box::leak(text.to_string().into_boxed_str()) };
    let list = |key: &str| -> &'static [&'static str] { Box::leak(read[key].as_array().into_iter().flatten().filter_map(|one| one.as_str()).filter(|one| !one.is_empty()).map(keep).collect::<Vec<_>>().into_boxed_slice()) };
    let words = read["words"].as_array().map(|all| all.iter().filter_map(|one| one.as_str()).collect::<Vec<_>>().join(" ")).or_else(|| read["words"].as_str().map(str::to_string)).unwrap_or_default();
    let block: Vec<(&str, &str)> = read["block"].as_array().into_iter().flatten().filter_map(|pair| Some((keep(pair[0].as_str().filter(|text| !text.is_empty())?), keep(pair[1].as_str().filter(|text| !text.is_empty())?)))).collect();
    let files = list("files");
    let name = read["name"].as_str().filter(|name| !name.is_empty() && !files.is_empty())?;
    Some(Language { name: keep(name), files, line: list("line"), block: Box::leak(block.into_boxed_slice()), quotes: keep(read["quotes"].as_str().unwrap_or("\"'")), words: keep(&words), any_case: read["anyCase"].as_bool() == Some(true), own: true })
}

pub fn folder() -> Option<std::path::PathBuf> {
    Some(crate::prefs::file()?.parent()?.join("languages"))
}

/// Yours first, so they can replace a built-in one.
pub fn all() -> impl Iterator<Item = &'static Language> {
    static OWN: OnceLock<Vec<Language>> = OnceLock::new();
    let own = OWN.get_or_init(|| {
        let files = folder().and_then(|dir| std::fs::read_dir(dir).ok()).into_iter().flatten().flatten().map(|entry| entry.path()).filter(|path| path.extension().is_some_and(|end| end == "json"));
        files.take(100).filter(|path| path.metadata().is_ok_and(|about| about.len() < 200_000)).filter_map(|path| from_file(&std::fs::read_to_string(path).ok()?)).collect()
    });
    own.iter().chain(KNOWN)
}

/// By the whole file name, or else by its ending.
pub fn of(file: &str, end: &str) -> Option<Lang> {
    let file = file.trim_start_matches('.');
    all().find(|language| language.files.contains(&file)).or_else(|| all().find(|language| language.files.contains(&end))).map(|language| Lang { name: language.name, comment: language.line.first().copied().unwrap_or("") })
}

pub fn named(name: &str) -> Option<&'static Language> {
    all().find(|language| language.name == name)
}

/// What the text is in the middle of when a line ends.
enum Inside {
    Block(&'static str),
    Text(String),
}

pub fn colour(language: &Language, text: &str) -> Vec<Spans> {
    let words: std::collections::HashSet<String> = language.words.split(' ').filter(|word| !word.is_empty()).map(|word| if language.any_case { word.to_lowercase() } else { word.to_string() }).collect();
    let mut inside: Option<Inside> = None;
    text.split('\n').map(|line| one_line(language, &words, line.trim_end_matches('\r'), &mut inside)).collect()
}

fn one_line(language: &Language, words: &std::collections::HashSet<String>, line: &str, inside: &mut Option<Inside>) -> Spans {
    let mut spans = Spans::new();
    let mut at = 0;
    let markup = language.block.first().is_some_and(|(from, _)| *from == "<!--");
    while at < line.len() {
        let rest = &line[at..];
        if let Some(open) = inside {
            let (end, kind) = match open {
                Inside::Block(end) => (*end, Kind::Comment),
                Inside::Text(end) => (end.as_str(), Kind::Text),
            };
            let to = rest.find(end).map(|found| at + found + end.len());
            spans.push((at, to.unwrap_or(line.len()), kind));
            let Some(to) = to else { return spans };
            at = to;
            *inside = None;
            continue;
        }
        if let Some((from, end)) = language.block.iter().find(|(from, _)| rest.starts_with(from)) {
            // The end is looked for behind the start: "/*/" does not close itself.
            let to = rest[from.len()..].find(end).map(|found| at + from.len() + found + end.len());
            spans.push((at, to.unwrap_or(line.len()), Kind::Comment));
            match to {
                Some(to) => at = to,
                None => {
                    *inside = Some(Inside::Block(end));
                    return spans;
                }
            }
            continue;
        }
        let begins = |mark: &str| if language.any_case { rest.get(..mark.len()).is_some_and(|start| start.eq_ignore_ascii_case(mark)) } else { rest.starts_with(mark) };
        // "#" inside a word is no comment: $#, a#b.
        let free = at == 0 || !line[..at].ends_with(|c: char| c.is_alphanumeric() || c == '$' || c == '\\');
        if language.line.iter().any(|mark| begins(mark) && (free || mark.len() > 1)) && !(rest.starts_with('#') && words.contains(first_word(rest))) {
            spans.push((at, line.len(), Kind::Comment));
            return spans;
        }
        let c = rest.chars().next().unwrap();
        if language.quotes.contains(c) {
            let three: String = [c; 3].iter().collect();
            if c != '\'' && c != '`' && rest.starts_with(&three) || rest.starts_with("'''") && language.quotes.contains('\'') {
                let to = rest[3..].find(&three).map(|found| at + 6 + found);
                spans.push((at, to.unwrap_or(line.len()), Kind::Text));
                match to {
                    Some(to) => at = to,
                    None => {
                        *inside = Some(Inside::Text(three));
                        return spans;
                    }
                }
                continue;
            }
            let mut skip = false;
            let to = rest.char_indices().skip(1).find(|(_, next)| {
                if std::mem::take(&mut skip) {
                    return false;
                }
                skip = *next == '\\';
                *next == c
            });
            // An apostrophe without a partner is one: a lifetime, a quote in Lisp, a word like don't.
            match to {
                Some((found, _)) if c != '\'' || free => {
                    spans.push((at, at + found + 1, Kind::Text));
                    at += found + 1;
                }
                _ if c == '\'' => at += 1,
                Some((found, _)) => at += found + 1,
                None => {
                    spans.push((at, line.len(), Kind::Text));
                    return spans;
                }
            }
            continue;
        }
        if markup && c == '<' {
            let name = rest[1..].trim_start_matches('/').len();
            let start = at + rest.len() - name;
            let end = start + line[start..].find(|c: char| !c.is_alphanumeric() && !"-_:.".contains(c)).unwrap_or(line.len() - start);
            if end > start {
                spans.push((start, end, Kind::Keyword));
            }
            at = end.max(at + 1);
            continue;
        }
        if c.is_ascii_digit() {
            let end = rest.find(|c: char| !c.is_ascii_alphanumeric() && c != '.' && c != '_').unwrap_or(rest.len());
            spans.push((at, at + end, Kind::Number));
            at += end;
            continue;
        }
        let word = first_word(rest);
        if word.is_empty() {
            at += c.len_utf8();
            continue;
        }
        let known = if language.any_case { words.contains(&word.to_lowercase()) } else { words.contains(word) };
        let next = rest[word.len()..].trim_start();
        let kind = if known {
            Some(Kind::Keyword)
        } else if next.starts_with('(') {
            Some(Kind::Function)
        } else if markup && next.starts_with('=') || !language.any_case && language.words.is_empty() && next.starts_with('=') {
            Some(Kind::Property)
        } else if !language.any_case && word.starts_with(char::is_uppercase) && word.contains(char::is_lowercase) {
            Some(Kind::Type)
        } else {
            None
        };
        if let Some(kind) = kind {
            spans.push((at, at + word.len(), kind));
        }
        at += word.len();
    }
    spans
}

/// A word with the sign that belongs to it, as in @media, #include and \begin.
fn first_word(text: &str) -> &str {
    let sign = text.chars().next().filter(|c| "@#\\!".contains(*c)).map_or(0, char::len_utf8);
    let body = &text[sign..];
    let mut end = 0;
    for (at, c) in body.char_indices() {
        // "end-if" and "let*" are one word, "a - b" is not.
        if c.is_alphanumeric() || c == '_' || (c == '-' && at > 0 && body[at + 1..].starts_with(char::is_alphabetic)) {
            end = at + c.len_utf8();
        } else {
            break;
        }
    }
    if end == 0 { "" } else { &text[..sign + end] }
}

#[cfg(test)]
mod tests {
    use super::{KNOWN, colour, from_file, named, of};
    use crate::syntax::Kind;

    fn kinds(name: &str, text: &str) -> Vec<Vec<(String, Kind)>> {
        colour(named(name).unwrap(), text).into_iter().zip(text.split('\n')).map(|(spans, line)| spans.into_iter().map(|(from, to, kind)| (line[from..to].to_string(), kind)).collect()).collect()
    }

    #[test]
    fn reads_comments_text_numbers_and_words() {
        let is = |text: &str, kind: Kind| (text.to_string(), kind);
        assert_eq!(kinds("Java", "public Foo go(int x) { return \"a // b\" + 12; } // end")[0], [is("public", Kind::Keyword), is("Foo", Kind::Type), is("go", Kind::Function), is("int", Kind::Keyword), is("return", Kind::Keyword), is("\"a // b\"", Kind::Text), is("12", Kind::Number), is("// end", Kind::Comment)]);
        let long = kinds("C#", "/* one\ntwo */ int é = 'x';");
        assert_eq!((&long[0][0], &long[1][0], &long[1][1]), (&is("/* one", Kind::Comment), &is("two */", Kind::Comment), &is("int", Kind::Keyword)));
        assert_eq!(kinds("SQL", "Select * from t -- all")[0], [is("Select", Kind::Keyword), is("from", Kind::Keyword), is("-- all", Kind::Comment)]);
        assert_eq!(kinds("C++", "#include <x>\nint a;")[0][0], is("#include", Kind::Keyword));
        assert_eq!(kinds("XML", "<a href=\"x\">hi</a><!-- n -->")[0], [is("a", Kind::Keyword), is("href", Kind::Property), is("\"x\"", Kind::Text), is("a", Kind::Keyword), is("<!-- n -->", Kind::Comment)]);
        assert_eq!(kinds("Lua", "local s = 'it' -- don't")[0].last().unwrap(), &is("-- don't", Kind::Comment));
        assert_eq!(kinds("Kotlin", "val a = \"\"\"x\ny\"\"\" + 1")[1], [is("y\"\"\"", Kind::Text), is("1", Kind::Number)]);
    }

    #[test]
    fn never_breaks_on_odd_text_and_every_ending_is_there_once() {
        for language in KNOWN {
            for text in ["", "'", "\"", "é'é\\", "/*/", "\"\\\\\"\"\"", "日本 #x '日' <!-- <", "\\", "@", "<", "</", "'''"] {
                for (spans, line) in colour(language, text).iter().zip(text.split('\n')) {
                    for (from, to, _) in spans {
                        assert!(from < to && line.get(*from..*to).is_some(), "{}: {text:?} {spans:?}", language.name);
                    }
                }
            }
        }
        let mut all: Vec<&str> = KNOWN.iter().flat_map(|language| language.files).copied().collect();
        let count = all.len();
        all.sort_unstable();
        all.dedup();
        assert_eq!(all.len(), count, "an ending belongs to two languages");
    }

    #[test]
    fn finds_a_language_by_name_or_ending_and_takes_yours() {
        let name = |file: &str| of(file, file.rsplit('.').next().unwrap()).map(|lang| lang.name);
        assert_eq!((name("dockerfile"), name("main.kt"), name(".gitignore"), name("cmakelists.txt"), name("a.nothing")), (Some("Dockerfile"), Some("Kotlin"), Some("Ignore list"), Some("CMake"), None));
        let mine = from_file(r##"{"name":"Wren","files":["wren"],"line":["//"],"block":[["/*","*/"]],"words":["class","var"]}"##).unwrap();
        assert_eq!(colour(&mine, "var a // x")[0].iter().map(|span| span.2).collect::<Vec<_>>(), [Kind::Keyword, Kind::Comment]);
        assert!(from_file("{}").is_none() && from_file("no").is_none());
    }
}
