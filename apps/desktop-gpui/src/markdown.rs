//! Markdown for agent replies: a small parser with no dependencies and no HTML.
//! Unfinished markup (a reply still streaming in) stays readable: an open fence is already a code block,
//! a lone `**` stays as typed.
use std::ops::Range;

#[derive(Clone, Copy, Default, PartialEq, Eq, Debug)]
pub struct Marks {
    pub bold: bool,
    pub italic: bool,
    pub code: bool,
    pub link: bool,
}

/// Text with the markers removed, and which byte ranges are styled. Ranges are sorted and never overlap.
#[derive(Clone, Default, PartialEq, Debug)]
pub struct Inline {
    pub text: String,
    pub spans: Vec<(Range<usize>, Marks)>,
}

#[derive(Clone, PartialEq, Debug)]
pub enum Block {
    Heading(u8, Inline),
    Para(Inline),
    Item { marker: String, depth: usize, body: Inline },
    Quote(Inline),
    Code { lang: String, text: String },
    Table(Vec<Vec<Inline>>),
    Rule,
}

pub fn parse(source: &str) -> Vec<Block> {
    let lines: Vec<&str> = source.lines().collect();
    let mut blocks = Vec::new();
    let mut para: Vec<&str> = Vec::new();
    let mut i = 0;
    while i < lines.len() {
        let line = lines[i];
        let trimmed = line.trim();
        if let Some((fence, len, lang)) = fence_open(trimmed) {
            flush(&mut para, &mut blocks);
            let indent = line.len() - line.trim_start().len();
            let mut code = Vec::new();
            i += 1;
            while i < lines.len() && !fence_close(lines[i].trim(), fence, len) {
                code.push(strip_indent(lines[i], indent));
                i += 1;
            }
            i += 1; // the closing fence, or the end while streaming
            blocks.push(Block::Code { lang: lang.to_string(), text: code.join("\n") });
            continue;
        }
        if trimmed.is_empty() {
            flush(&mut para, &mut blocks);
        } else if let Some((level, text)) = heading(trimmed) {
            flush(&mut para, &mut blocks);
            blocks.push(Block::Heading(level, inline(text)));
        } else if is_rule(trimmed) {
            flush(&mut para, &mut blocks);
            blocks.push(Block::Rule);
        } else if trimmed.contains('|') && lines.get(i + 1).is_some_and(|next| is_table_rule(next)) {
            flush(&mut para, &mut blocks);
            let mut rows = vec![cells(trimmed)];
            i += 2;
            while i < lines.len() && lines[i].contains('|') && !lines[i].trim().is_empty() {
                rows.push(cells(lines[i].trim()));
                i += 1;
            }
            blocks.push(Block::Table(rows));
            continue;
        } else if let Some((marker, text)) = item(trimmed) {
            flush(&mut para, &mut blocks);
            let depth = line.chars().take_while(|c| c.is_whitespace()).map(|c| if c == '\t' { 4 } else { 1 }).sum::<usize>() / 2;
            blocks.push(Block::Item { marker, depth: depth.min(4), body: inline(text) });
        } else if let Some(text) = trimmed.strip_prefix('>') {
            flush(&mut para, &mut blocks);
            blocks.push(Block::Quote(inline(text.trim_start())));
        } else {
            para.push(trimmed);
        }
        i += 1;
    }
    flush(&mut para, &mut blocks);
    blocks
}

/// Models use single line breaks on purpose, so they are kept instead of being joined with spaces.
fn flush(para: &mut Vec<&str>, blocks: &mut Vec<Block>) {
    if !para.is_empty() {
        blocks.push(Block::Para(inline(&para.join("\n"))));
        para.clear();
    }
}

fn fence_open(line: &str) -> Option<(char, usize, &str)> {
    let fence = line.chars().next().filter(|c| *c == '`' || *c == '~')?;
    let len = line.chars().take_while(|c| *c == fence).count();
    let lang = line[len..].trim();
    (len >= 3 && !lang.contains('`')).then(|| (fence, len, lang.split_whitespace().next().unwrap_or("")))
}

fn fence_close(line: &str, fence: char, len: usize) -> bool {
    line.len() >= len && line.chars().all(|c| c == fence)
}

fn strip_indent(line: &str, indent: usize) -> &str {
    let spaces = line.bytes().take(indent).take_while(|b| *b == b' ' || *b == b'\t').count();
    &line[spaces..]
}

fn heading(line: &str) -> Option<(u8, &str)> {
    let level = line.bytes().take_while(|b| *b == b'#').count();
    let rest = &line[level..];
    ((1..=6).contains(&level) && rest.starts_with(' ')).then(|| (level as u8, rest.trim().trim_end_matches('#').trim_end()))
}

fn is_rule(line: &str) -> bool {
    let mut chars = line.chars().filter(|c| !c.is_whitespace());
    let Some(first) = chars.next() else { return false };
    matches!(first, '-' | '*' | '_') && chars.clone().count() >= 2 && chars.all(|c| c == first)
}

fn is_table_rule(line: &str) -> bool {
    let line = line.trim();
    line.contains('-') && line.contains('|') && line.chars().all(|c| matches!(c, '|' | '-' | ':' | ' '))
}

fn cells(line: &str) -> Vec<Inline> {
    let line = line.strip_prefix('|').unwrap_or(line);
    let line = line.strip_suffix('|').unwrap_or(line);
    line.split('|').map(|cell| inline(cell.trim())).collect()
}

fn item(line: &str) -> Option<(String, &str)> {
    for bullet in ["- ", "* ", "+ "] {
        if let Some(rest) = line.strip_prefix(bullet) {
            if let Some(task) = rest.strip_prefix("[ ] ") {
                return Some(("☐".into(), task));
            }
            if let Some(task) = rest.strip_prefix("[x] ").or_else(|| rest.strip_prefix("[X] ")) {
                return Some(("☑".into(), task));
            }
            return Some(("•".into(), rest));
        }
    }
    let digits = line.bytes().take_while(u8::is_ascii_digit).count();
    let rest = &line[digits..];
    if (1..=4).contains(&digits) && (rest.starts_with(". ") || rest.starts_with(") ")) {
        return Some((format!("{}.", &line[..digits]), &rest[2..]));
    }
    None
}

pub fn inline(source: &str) -> Inline {
    let mut out = Inline::default();
    inline_into(source, Marks::default(), &mut out);
    out
}

fn push(out: &mut Inline, text: &str, marks: Marks) {
    if text.is_empty() {
        return;
    }
    let start = out.text.len();
    out.text.push_str(text);
    if marks != Marks::default() {
        out.spans.push((start..out.text.len(), marks));
    }
}

fn inline_into(source: &str, marks: Marks, out: &mut Inline) {
    let mut plain = 0;
    let mut i = 0;
    while i < source.len() {
        let rest = &source[i..];
        if rest.starts_with('\\') && rest[1..].starts_with(|c: char| c.is_ascii_punctuation() && "\\`*_[]#|~".contains(c)) {
            push(out, &source[plain..i], marks);
            plain = i + 1;
            i += 2;
            continue;
        }
        if rest.starts_with('`') {
            let ticks = rest.bytes().take_while(|b| *b == b'`').count();
            if let Some(end) = rest[ticks..].find(&"`".repeat(ticks)) {
                push(out, &source[plain..i], marks);
                let code = &rest[ticks..ticks + end];
                push(out, if ticks > 1 { code.trim() } else { code }, Marks { code: true, ..marks });
                i += ticks * 2 + end;
                plain = i;
            } else {
                i += ticks;
            }
            continue;
        }
        if !marks.bold && rest.starts_with("**") {
            if let Some(end) = closing(&rest[2..], "**") {
                push(out, &source[plain..i], marks);
                inline_into(&rest[2..2 + end], Marks { bold: true, ..marks }, out);
                i += end + 4;
                plain = i;
                continue;
            }
            i += 2;
            continue;
        }
        // Only `*` for italics: `_` would break snake_case names, which agents write all the time.
        if !marks.italic && rest.starts_with('*') {
            if let Some(end) = closing(&rest[1..], "*") {
                push(out, &source[plain..i], marks);
                inline_into(&rest[1..1 + end], Marks { italic: true, ..marks }, out);
                i += end + 2;
                plain = i;
                continue;
            }
        }
        if !marks.link && rest.starts_with('[') {
            if let Some((label, url, len)) = link(rest) {
                push(out, &source[plain..i], marks);
                inline_into(label, Marks { link: true, ..marks }, out);
                // The address is shown, so nobody has to trust a label.
                if label != url {
                    push(out, &format!(" ({url})"), marks);
                }
                i += len;
                plain = i;
                continue;
            }
        }
        i += rest.chars().next().map_or(1, char::len_utf8);
    }
    push(out, &source[plain..], marks);
}

/// Byte offset of a closing marker, when the pair hugs its text the way emphasis does (`2 * 3 * 4` does not).
fn closing(rest: &str, marker: &str) -> Option<usize> {
    if rest.starts_with(|c: char| c.is_whitespace() || c == '*') {
        return None;
    }
    let mut from = 0;
    while let Some(found) = rest[from..].find(marker) {
        let at = from + found;
        let hugged = !rest[..at].ends_with(char::is_whitespace);
        let doubled = marker == "*" && (rest[at + 1..].starts_with('*') || rest[..at].ends_with('*'));
        if at > 0 && hugged && !doubled {
            return Some(at);
        }
        from = at + marker.len();
    }
    None
}

fn link(rest: &str) -> Option<(&str, &str, usize)> {
    let close = rest.find("](")?;
    let label = &rest[1..close];
    let end = rest[close + 2..].find(')')?;
    let url = &rest[close + 2..close + 2 + end];
    (!label.is_empty() && !url.is_empty() && !label.contains('\n') && !url.contains(char::is_whitespace)).then_some((label, url, close + 3 + end))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn text(blocks: &[Block], i: usize) -> &str {
        match &blocks[i] {
            Block::Heading(_, b) | Block::Para(b) | Block::Quote(b) | Block::Item { body: b, .. } => &b.text,
            Block::Code { text, .. } => text,
            _ => "",
        }
    }

    #[test]
    fn splits_blocks() {
        let blocks = parse("# Title\nline one\nline two\n\n- a\n  - b\n2. c\n\n```rust\nfn x() {}\n\n  y\n```\n> q\n---\n| a | b |\n|---|---|\n| 1 | 2 |");
        assert_eq!(text(&blocks, 0), "Title");
        assert_eq!(text(&blocks, 1), "line one\nline two");
        assert!(matches!(&blocks[3], Block::Item { depth: 1, .. }));
        assert!(matches!(&blocks[4], Block::Item { marker, .. } if marker == "2."));
        assert_eq!(blocks[5], Block::Code { lang: "rust".into(), text: "fn x() {}\n\n  y".into() });
        assert_eq!(blocks[7], Block::Rule);
        assert!(matches!(&blocks[8], Block::Table(rows) if rows.len() == 2 && rows[1][1].text == "2"));
    }

    #[test]
    fn styles_inline_and_leaves_code_names_alone() {
        let row = inline("**bold** and `a*b` in my_file_name.rs, 2 * 3 * 4, *it*");
        assert_eq!(row.text, "bold and a*b in my_file_name.rs, 2 * 3 * 4, it");
        assert_eq!(row.spans.len(), 3);
        assert!(row.spans[0].1.bold && row.spans[1].1.code && row.spans[2].1.italic);
        assert_eq!(inline("[docs](https://a.example)").text, "docs (https://a.example)");
    }

    #[test]
    fn every_prefix_of_a_streaming_reply_parses_with_valid_ranges() {
        let full = "## Überschrift\n**fett `x`** und *é*\n```js\nlet a = '**';\n```\n1) [a](b) \\* | ~~~ 😀 `";
        for end in full.char_indices().map(|(i, _)| i).chain([full.len()]) {
            for block in parse(&full[..end]) {
                if let Block::Heading(_, b) | Block::Para(b) | Block::Item { body: b, .. } = block {
                    let mut last = 0;
                    for (range, _) in b.spans {
                        assert!(range.start >= last && b.text.is_char_boundary(range.start) && b.text.is_char_boundary(range.end));
                        last = range.end;
                    }
                }
            }
        }
        assert!(matches!(&parse("```sh\nls")[0], Block::Code { text, .. } if text == "ls"));
    }
}
