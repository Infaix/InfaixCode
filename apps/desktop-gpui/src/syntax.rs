//! Syntax colours from tree-sitter. Parsing runs on its own thread; until it answers, the old colours move with their lines.
use crate::buffer::LineChange;
use std::sync::mpsc::{Receiver, Sender, channel};
use std::thread;
use tree_sitter_highlight::{Highlight, HighlightConfiguration, HighlightEvent, Highlighter};

/// Larger files open without colours, so typing stays quick.
const MAX_BYTES: usize = 1_500_000;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Kind {
    Comment,
    Text,
    Number,
    Keyword,
    Function,
    Type,
    Property,
}

/// Capture names the grammars use, with the colour group each belongs to. The longest match wins.
const NAMES: &[(&str, Option<Kind>)] = &[
    ("comment", Some(Kind::Comment)),
    ("string", Some(Kind::Text)),
    ("string.special", Some(Kind::Text)),
    ("escape", Some(Kind::Number)),
    ("number", Some(Kind::Number)),
    ("boolean", Some(Kind::Number)),
    ("constant", Some(Kind::Number)),
    ("constant.builtin", Some(Kind::Number)),
    ("keyword", Some(Kind::Keyword)),
    ("tag", Some(Kind::Keyword)),
    ("text.title", Some(Kind::Keyword)),
    ("function", Some(Kind::Function)),
    ("function.macro", Some(Kind::Function)),
    ("function.method", Some(Kind::Function)),
    ("constructor", Some(Kind::Type)),
    ("type", Some(Kind::Type)),
    ("type.builtin", Some(Kind::Type)),
    ("module", Some(Kind::Type)),
    ("property", Some(Kind::Property)),
    ("attribute", Some(Kind::Property)),
    ("label", Some(Kind::Property)),
    ("text.literal", Some(Kind::Text)),
    ("text.uri", Some(Kind::Property)),
    ("text.reference", Some(Kind::Property)),
    ("variable", None),
    ("variable.builtin", Some(Kind::Keyword)),
    ("operator", None),
    ("punctuation", None),
];

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct Lang {
    pub name: &'static str,
    /// Starts a line comment. Empty when the language has none.
    pub comment: &'static str,
}

const fn lang(name: &'static str, comment: &'static str) -> Lang {
    Lang { name, comment }
}

pub fn lang_of(path: &str) -> Lang {
    let file = path.rsplit('/').next().unwrap_or("").to_ascii_lowercase();
    let end = file.rsplit('.').next().unwrap_or("");
    match (file.as_str(), end) {
        ("cargo.lock", _) | (_, "toml") => lang("TOML", "#"),
        (_, "rs") => lang("Rust", "//"),
        (_, "ts" | "mts" | "cts") => lang("TypeScript", "//"),
        (_, "tsx") => lang("TSX", "//"),
        (_, "js" | "mjs" | "cjs" | "jsx") => lang("JavaScript", "//"),
        (_, "py" | "pyi") => lang("Python", "#"),
        (_, "json" | "jsonc") => lang("JSON", ""),
        (_, "html" | "htm") => lang("HTML", ""),
        (_, "css") => lang("CSS", ""),
        (_, "sh" | "bash" | "zsh") => lang("Shell", "#"),
        (_, "go") => lang("Go", "//"),
        (_, "yml" | "yaml") => lang("YAML", "#"),
        (_, "md" | "markdown") => lang("Markdown", ""),
        (_, "c" | "h") => lang("C", "//"),
        _ => crate::languages::of(&file, end).unwrap_or(lang("Plain text", "")),
    }
}

/// Languages with a full grammar, and how their files end.
pub const FULL: [(&str, &str); 14] = [("Rust", "rs"), ("TypeScript", "ts"), ("TSX", "tsx"), ("JavaScript", "js"), ("Python", "py"), ("JSON", "json"), ("HTML", "html"), ("CSS", "css"), ("Shell", "sh"), ("Go", "go"), ("TOML", "toml"), ("YAML", "yaml"), ("Markdown", "md"), ("C", "c")];

fn config(name: &str) -> Option<HighlightConfiguration> {
    let ts = format!("{}\n{}", tree_sitter_javascript::HIGHLIGHT_QUERY, tree_sitter_typescript::HIGHLIGHTS_QUERY);
    let (language, query): (tree_sitter::Language, String) = match name {
        "Rust" => (tree_sitter_rust::LANGUAGE.into(), tree_sitter_rust::HIGHLIGHTS_QUERY.into()),
        "TypeScript" => (tree_sitter_typescript::LANGUAGE_TYPESCRIPT.into(), ts),
        "TSX" => (tree_sitter_typescript::LANGUAGE_TSX.into(), format!("{ts}\n{}", tree_sitter_javascript::JSX_HIGHLIGHT_QUERY)),
        "JavaScript" => (
            tree_sitter_javascript::LANGUAGE.into(),
            format!("{}\n{}", tree_sitter_javascript::HIGHLIGHT_QUERY, tree_sitter_javascript::JSX_HIGHLIGHT_QUERY),
        ),
        "Python" => (tree_sitter_python::LANGUAGE.into(), tree_sitter_python::HIGHLIGHTS_QUERY.into()),
        "JSON" => (tree_sitter_json::LANGUAGE.into(), tree_sitter_json::HIGHLIGHTS_QUERY.into()),
        "HTML" => (tree_sitter_html::LANGUAGE.into(), tree_sitter_html::HIGHLIGHTS_QUERY.into()),
        "CSS" => (tree_sitter_css::LANGUAGE.into(), tree_sitter_css::HIGHLIGHTS_QUERY.into()),
        "Shell" => (tree_sitter_bash::LANGUAGE.into(), tree_sitter_bash::HIGHLIGHT_QUERY.into()),
        "Go" => (tree_sitter_go::LANGUAGE.into(), tree_sitter_go::HIGHLIGHTS_QUERY.into()),
        "TOML" => (tree_sitter_toml_ng::LANGUAGE.into(), tree_sitter_toml_ng::HIGHLIGHTS_QUERY.into()),
        "YAML" => (tree_sitter_yaml::LANGUAGE.into(), tree_sitter_yaml::HIGHLIGHTS_QUERY.into()),
        "Markdown" => (tree_sitter_md::LANGUAGE.into(), tree_sitter_md::HIGHLIGHT_QUERY_BLOCK.into()),
        "C" => (tree_sitter_c::LANGUAGE.into(), tree_sitter_c::HIGHLIGHT_QUERY.into()),
        _ => return None,
    };
    let mut config = HighlightConfiguration::new(language, name, &query, "", "").ok()?;
    config.configure(&NAMES.iter().map(|(name, _)| *name).collect::<Vec<_>>());
    Some(config)
}

/// Colours of one line: (bytes, colour group), in order, only the coloured parts.
pub type Spans = Vec<(usize, usize, Kind)>;

fn colour(highlighter: &mut Highlighter, config: &HighlightConfiguration, text: &str) -> Option<Vec<Spans>> {
    let mut lines: Vec<Spans> = vec![Vec::new()];
    let mut start = 0;
    let mut stack: Vec<Option<Kind>> = Vec::new();
    for event in highlighter.highlight(config, text.as_bytes(), None, None, |_| None).ok()? {
        match event.ok()? {
            HighlightEvent::HighlightStart(Highlight(index)) => stack.push(NAMES[index].1),
            HighlightEvent::HighlightEnd => {
                stack.pop();
            }
            HighlightEvent::Source { start: from, end } => {
                let kind = stack.last().copied().flatten();
                let mut at = from;
                for piece in text.get(from..end)?.split_inclusive('\n') {
                    let len = piece.trim_end_matches(['\n', '\r']).len();
                    if let Some(kind) = kind.filter(|_| len > 0) {
                        lines.last_mut()?.push((at - start, at - start + len, kind));
                    }
                    at += piece.len();
                    if piece.ends_with('\n') {
                        lines.push(Vec::new());
                        start = at;
                    }
                }
            }
        }
    }
    Some(lines)
}

/// Moves known colours along with an edit. The changed lines keep what they had until the next parse.
pub fn follow(lines: &mut Vec<Spans>, change: LineChange) {
    let first = (change.first + 1).min(lines.len());
    let end = (first + change.removed).min(lines.len());
    lines.splice(first..end, std::iter::repeat_n(Vec::new(), change.added));
}

pub struct Job {
    pub editor: u64,
    pub version: u64,
    pub lang: &'static str,
    pub text: String,
}

pub struct Coloured {
    pub editor: u64,
    pub version: u64,
    pub lines: Vec<Spans>,
}

pub fn start() -> (Sender<Job>, Receiver<Coloured>) {
    let (job_tx, job_rx) = channel::<Job>();
    let (done_tx, done_rx) = channel();
    thread::spawn(move || {
        let mut highlighter = Highlighter::new();
        let mut configs: Vec<(&'static str, Option<HighlightConfiguration>)> = Vec::new();
        while let Ok(first) = job_rx.recv() {
            // Typing fast queues many versions of one file. Only the newest of each matters.
            let mut jobs = vec![first];
            for job in job_rx.try_iter() {
                jobs.retain(|old| old.editor != job.editor);
                jobs.push(job);
            }
            for job in jobs.into_iter().filter(|job| job.text.len() <= MAX_BYTES) {
                if !configs.iter().any(|(name, _)| *name == job.lang) {
                    configs.push((job.lang, config(job.lang)));
                }
                let found = configs.iter().find(|(name, _)| *name == job.lang).and_then(|(_, config)| config.as_ref());
                let lines = match found {
                    Some(config) => colour(&mut highlighter, config, &job.text),
                    None => crate::languages::named(job.lang).map(|language| crate::languages::colour(language, &job.text)),
                };
                if let Some(lines) = lines
                    && done_tx.send(Coloured { editor: job.editor, version: job.version, lines }).is_err()
                {
                    return;
                }
            }
        }
    });
    (job_tx, done_rx)
}

#[cfg(test)]
mod tests {
    use super::{Highlighter, Kind, LineChange, colour, config, follow, lang_of};

    #[test]
    fn every_language_loads_and_colours_its_text() {
        let samples = [
            ("a.rs", "fn main() { let x = \"hi\"; } // note"),
            ("a.ts", "const x: number = 1; // note"),
            ("a.tsx", "const a = <b>hi</b>; // note"),
            ("a.js", "const x = 'hi'; // note"),
            ("a.py", "def f(): return 'hi' # note"),
            ("a.json", "{\"a\": 1}"),
            ("a.html", "<p class=\"x\">hi</p><!-- note -->"),
            ("a.css", "p { color: red } /* note */"),
            ("a.sh", "echo \"hi\" # note"),
            ("a.go", "package main // note"),
            ("a.toml", "a = 'x' # note"),
            ("a.yaml", "a: 'x' # note"),
            ("a.md", "# Title\n\ntext"),
            ("a.c", "int main() { return 0; } // note"),
        ];
        for (path, text) in samples {
            let name = lang_of(path).name;
            let config = config(name).unwrap_or_else(|| panic!("{name} did not load"));
            let lines = colour(&mut Highlighter::new(), &config, text).unwrap();
            assert!(!lines[0].is_empty(), "{name} has no colours");
            if text.contains("note") {
                assert!(lines[0].iter().any(|span| span.2 == Kind::Comment), "{name}: {lines:?}");
            }
        }
        assert!(config("Plain text").is_none());
    }

    #[test]
    fn spans_are_per_line_and_follow_edits() {
        let config = config("Rust").unwrap();
        let mut lines = colour(&mut Highlighter::new(), &config, "/* a\nb */\nfn é() {}\n").unwrap();
        assert_eq!(lines.len(), 4);
        assert_eq!((lines[0][0], lines[1][0]), ((0, 4, Kind::Comment), (0, 4, Kind::Comment)));
        assert_eq!(lines[2][0], (0, 2, Kind::Keyword));
        follow(&mut lines, LineChange { first: 0, removed: 0, added: 2 });
        assert_eq!((lines.len(), lines[4][0].2), (6, Kind::Keyword));
        follow(&mut lines, LineChange { first: 0, removed: 3, added: 0 });
        assert_eq!(lines[1][0].2, Kind::Keyword);
    }
}
