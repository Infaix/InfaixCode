//! Pure text logic for the terminal UI: wrapping, cursor placement, markdown rows,
//! slash command matching, clipping and scroll limits. Nothing here touches the terminal.

/// Terminal columns used by one character: 0 for controls and combining marks, 2 for
/// wide CJK and emoji, 1 for everything else.
pub fn char_width(ch: char) -> usize {
    let code = ch as u32;
    if code < 0x20 || (0x7f..0xa0).contains(&code) {
        return 0;
    }
    if matches!(code, 0x0300..=0x036F | 0x200B..=0x200F | 0xFE00..=0xFE0F | 0x20D0..=0x20FF) {
        return 0;
    }
    if matches!(
        code,
        0x1100..=0x115F
            | 0x2E80..=0x303E
            | 0x3041..=0x33FF
            | 0x3400..=0x4DBF
            | 0x4E00..=0x9FFF
            | 0xA000..=0xA4CF
            | 0xAC00..=0xD7A3
            | 0xF900..=0xFAFF
            | 0xFE30..=0xFE4F
            | 0xFF00..=0xFF60
            | 0xFFE0..=0xFFE6
            | 0x1F300..=0x1F64F
            | 0x1F900..=0x1F9FF
            | 0x20000..=0x3FFFD
    ) {
        2
    } else {
        1
    }
}

/// Columns a string occupies on screen.
pub fn display_width(text: &str) -> usize {
    text.chars().map(char_width).sum()
}

/// The longest prefix of `text` that fits in `max` columns.
pub fn take_width(text: &str, max: usize) -> String {
    let mut used = 0;
    let mut out = String::new();
    for ch in text.chars() {
        let w = char_width(ch);
        if used + w > max {
            break;
        }
        used += w;
        out.push(ch);
    }
    out
}

/// Keeps the tail of `text` that fits in `max` columns; a cut is marked with a leading ellipsis.
pub fn truncate_left(text: &str, max: usize) -> String {
    if display_width(text) <= max {
        return text.to_string();
    }
    if max == 0 {
        return String::new();
    }
    let budget = max - 1;
    let mut used = 0;
    let mut kept: Vec<char> = Vec::new();
    for ch in text.chars().rev() {
        let w = char_width(ch);
        if used + w > budget {
            break;
        }
        used += w;
        kept.push(ch);
    }
    kept.reverse();
    format!("…{}", kept.into_iter().collect::<String>())
}

/// Styling class of a run of text. The UI maps each one to a theme colour.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Tone {
    Plain,
    Bold,
    Code,
    Heading,
}

/// A run of text with one tone.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Seg {
    pub text: String,
    pub tone: Tone,
}

fn seg(text: &str, tone: Tone) -> Seg {
    Seg { text: text.to_string(), tone }
}

fn push_glyph(row: &mut Vec<Seg>, tone: Tone, glyph: &str) {
    match row.last_mut() {
        Some(last) if last.tone == tone => last.text.push_str(glyph),
        _ => row.push(Seg { text: glyph.to_string(), tone }),
    }
}

/// Wraps styled text to `width` columns, one character at a time, so a wide character is
/// never split. Callers split on newlines first; a line break inside `row` is dropped.
pub fn wrap_segments(row: &[Seg], width: usize) -> Vec<Vec<Seg>> {
    let width = width.max(1);
    let mut out: Vec<Vec<Seg>> = vec![Vec::new()];
    let mut col = 0;
    for piece in row {
        for ch in piece.text.chars() {
            if ch == '\r' || ch == '\n' || (ch.is_control() && ch != '\t') {
                continue;
            }
            let w = if ch == '\t' { 4 } else { char_width(ch) };
            if w > 0 && col > 0 && col + w > width {
                out.push(Vec::new());
                col = 0;
            }
            let glyph = if ch == '\t' { "    ".to_string() } else { ch.to_string() };
            if let Some(current) = out.last_mut() {
                push_glyph(current, piece.tone, &glyph);
            }
            col += w;
        }
    }
    out
}

/// For plain output: a model or an error must not steer the terminal. Files and pipes get the text as it is.
/// Pictures of a message by name. Stored messages hold a mark with a long fingerprint instead.
pub fn picture_names(text: &str) -> String {
    let (mut out, mut rest) = (String::new(), text);
    while let Some(at) = rest.find("](infaix-picture:") {
        let Some(end) = rest[at..].find(')') else { break };
        out.push_str(&rest[..=at]);
        rest = &rest[at + end + 1..];
    }
    out + rest
}

pub fn tame(text: &str, terminal: bool) -> String {
    if terminal { text.chars().filter(|ch| !ch.is_control() || matches!(ch, '\n' | '\t')).collect() } else { text.to_string() }
}

/// Wraps styled text between words. A word longer than a row is cut, as in `wrap_segments`. The space at a break is left
/// out, so text that has to be shown exactly, such as a command to approve, uses the other one.
pub fn wrap_words(row: &[Seg], width: usize) -> Vec<Vec<Seg>> {
    let glyphs: Vec<(char, Tone)> = row.iter().flat_map(|piece| piece.text.chars().map(|ch| (ch, piece.tone))).collect();
    let width = width.max(1);
    let mut out = Vec::new();
    let mut rest = &glyphs[..];
    loop {
        let (mut col, mut end, mut gap) = (0, 0, None);
        for (at, (ch, _)) in rest.iter().enumerate() {
            let w = if *ch == '\t' { 4 } else { char_width(*ch) };
            if col > 0 && w > 0 && col + w > width {
                // A space right at the edge ends the row by itself.
                if *ch == ' ' {
                    gap = Some(at);
                }
                break;
            }
            // Spaces before the first word are an indent.
            if *ch == ' ' && rest[..at].iter().any(|(ch, _)| *ch != ' ') {
                gap = Some(at);
            }
            col += w;
            end = at + 1;
        }
        let (stop, next) = match gap {
            _ if end == rest.len() => (end, end),
            Some(gap) => (gap, gap + 1),
            None => (end, end),
        };
        let line: Vec<Seg> = rest[..stop].iter().fold(Vec::new(), |mut line, (ch, tone)| {
            push_glyph(&mut line, *tone, ch.encode_utf8(&mut [0; 4]));
            line
        });
        // Leaves out control characters and widens tabs. It never needs a second row here.
        out.extend(wrap_segments(&line, width));
        rest = &rest[next..];
        if rest.is_empty() {
            return out;
        }
    }
}

/// Wraps plain text between words. Each newline starts a new row.
pub fn wrap_text(text: &str, width: usize) -> Vec<String> {
    text.split('\n').flat_map(|line| wrap_words(&[seg(line, Tone::Plain)], width)).map(|row| row.into_iter().map(|piece| piece.text).collect()).collect()
}

/// Wraps plain text. Each newline starts a new row; an empty line is one empty row.
pub fn wrap_plain(text: &str, width: usize) -> Vec<String> {
    let mut rows = Vec::new();
    for line in text.split('\n') {
        for row in wrap_segments(&[seg(line, Tone::Plain)], width) {
            rows.push(row.into_iter().map(|piece| piece.text).collect());
        }
    }
    rows
}

/// The composer text laid out in rows, with the cursor's row and column on screen.
#[derive(Debug, PartialEq, Eq)]
pub struct InputLayout {
    pub rows: Vec<String>,
    pub row: usize,
    pub col: usize,
}

/// Wraps composer text to `width` columns and places the cursor. `cursor` is a byte index;
/// it is moved back to a character boundary if it lands inside a multi-byte character.
pub fn input_layout(text: &str, cursor: usize, width: usize) -> InputLayout {
    let width = width.max(1);
    let mut cursor = cursor.min(text.len());
    while !text.is_char_boundary(cursor) {
        cursor -= 1;
    }
    let mut rows = vec![String::new()];
    let mut col = 0;
    let mut at: Option<(usize, usize)> = None;
    for (index, ch) in text.char_indices() {
        if ch == '\n' {
            if index == cursor {
                at = Some((rows.len() - 1, col));
            }
            rows.push(String::new());
            col = 0;
            continue;
        }
        let w = char_width(ch);
        if w > 0 && col > 0 && col + w > width {
            rows.push(String::new());
            col = 0;
        }
        if index == cursor {
            at = Some((rows.len() - 1, col));
        }
        if let Some(row) = rows.last_mut() {
            row.push(ch);
        }
        col += w;
    }
    let (row, col) = match at {
        Some(position) => position,
        None if col >= width => {
            rows.push(String::new());
            (rows.len() - 1, 0)
        }
        None => (rows.len() - 1, col),
    };
    InputLayout { rows, row, col }
}

/// First visible row so that `row` stays in a window of `visible` rows.
pub fn view_top(row: usize, visible: usize) -> usize {
    if visible == 0 || row < visible {
        0
    } else {
        row + 1 - visible
    }
}

/// Clamps a scroll offset (rows from the bottom) to the rows that exist above the window.
pub fn scroll_clamp(scroll: usize, total_rows: usize, visible: usize) -> usize {
    scroll.min(total_rows.saturating_sub(visible))
}

/// Keeps the first `limit` characters of `text`. Returns the kept text and how many were cut.
pub fn clip_chars(text: &str, limit: usize) -> (&str, usize) {
    match text.char_indices().nth(limit) {
        Some((byte, _)) => (&text[..byte], text[byte..].chars().count()),
        None => (text, 0),
    }
}

/// Turns one assistant message into rows of styled segments. Fenced code keeps its lines
/// as code, headings lose their hashes, list items get a bullet, and inline `code` and
/// **bold** are styled. Fence markers are not shown.
pub fn markdown_rows(body: &str) -> Vec<Vec<Seg>> {
    let mut rows = Vec::new();
    let mut in_fence = false;
    for line in body.split('\n') {
        if line.trim_start().starts_with("```") {
            in_fence = !in_fence;
            continue;
        }
        if in_fence {
            rows.push(vec![seg(line, Tone::Code)]);
        } else {
            rows.push(prose_row(line));
        }
    }
    rows
}

fn prose_row(line: &str) -> Vec<Seg> {
    let trimmed = line.trim_start();
    let indent = &line[..line.len() - trimmed.len()];
    let hashes = trimmed.chars().take_while(|c| *c == '#').count();
    if (1..=6).contains(&hashes) && trimmed[hashes..].starts_with(' ') {
        return vec![seg(trimmed[hashes..].trim(), Tone::Heading)];
    }
    for marker in ["- ", "* ", "+ "] {
        if let Some(rest) = trimmed.strip_prefix(marker) {
            let mut row = vec![seg(&format!("{indent}  • "), Tone::Plain)];
            row.extend(inline(rest));
            return row;
        }
    }
    let digits = trimmed.chars().take_while(char::is_ascii_digit).count();
    if digits > 0 && trimmed[digits..].starts_with(". ") {
        let mut row = vec![seg(&format!("{indent}  {}. ", &trimmed[..digits]), Tone::Plain)];
        row.extend(inline(&trimmed[digits + 2..]));
        return row;
    }
    let mut row = Vec::new();
    if !indent.is_empty() {
        row.push(seg(indent, Tone::Plain));
    }
    row.extend(inline(trimmed));
    row
}

fn flush(out: &mut Vec<Seg>, plain: &mut String) {
    if !plain.is_empty() {
        out.push(seg(plain, Tone::Plain));
        plain.clear();
    }
}

/// Splits one line into plain, `code` and **bold** runs. An unclosed marker stays plain text.
fn inline(text: &str) -> Vec<Seg> {
    let chars: Vec<char> = text.chars().collect();
    let mut out = Vec::new();
    let mut plain = String::new();
    let mut i = 0;
    while i < chars.len() {
        if chars[i] == '`' {
            if let Some(end) = (i + 1..chars.len()).find(|&j| chars[j] == '`') {
                if end > i + 1 {
                    flush(&mut out, &mut plain);
                    out.push(seg(&chars[i + 1..end].iter().collect::<String>(), Tone::Code));
                    i = end + 1;
                    continue;
                }
            }
        }
        if chars[i] == '*' && chars.get(i + 1) == Some(&'*') {
            let found = (i + 2..chars.len().saturating_sub(1)).find(|&j| chars[j] == '*' && chars[j + 1] == '*');
            if let Some(end) = found {
                if end > i + 2 {
                    flush(&mut out, &mut plain);
                    out.push(seg(&chars[i + 2..end].iter().collect::<String>(), Tone::Bold));
                    i = end + 2;
                    continue;
                }
            }
        }
        plain.push(chars[i]);
        i += 1;
    }
    flush(&mut out, &mut plain);
    out
}

/// A slash command is a first word of "/" followed by letters or dashes, with an optional prefix as in "/ecc:plan".
/// Anything else, such as "/usr/bin is missing" or a plain sentence, is not a command.
pub fn command_word(text: &str) -> Option<&str> {
    let word = text.split_whitespace().next()?;
    let tail = word.strip_prefix('/')?;
    if !tail.is_empty() && tail.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | ':' | '_' | '.')) {
        Some(word)
    } else {
        None
    }
}

/// How a typed command word relates to the known commands.
#[derive(Debug, PartialEq, Eq)]
pub enum Resolved<'a> {
    /// The word is a full command name.
    Exact(&'a str),
    /// The word is a prefix of exactly one command.
    Unique(&'a str),
    /// The word is a prefix of several commands.
    Ambiguous(Vec<&'a str>),
    /// No command starts with the word; `closest` is the nearest name.
    Unknown { closest: &'a str },
}

pub fn resolve_command<'a>(word: &str, names: &[&'a str]) -> Resolved<'a> {
    if let Some(name) = names.iter().find(|name| **name == word) {
        return Resolved::Exact(name);
    }
    let prefixed: Vec<&'a str> = names.iter().copied().filter(|name| name.starts_with(word)).collect();
    match prefixed.len() {
        0 => Resolved::Unknown { closest: closest_command(word, names) },
        1 => Resolved::Unique(prefixed[0]),
        _ => Resolved::Ambiguous(prefixed),
    }
}

fn closest_command<'a>(word: &str, names: &[&'a str]) -> &'a str {
    names
        .iter()
        .copied()
        .min_by_key(|name| levenshtein(word, name))
        .unwrap_or("/help")
}

fn levenshtein(a: &str, b: &str) -> usize {
    let b: Vec<char> = b.chars().collect();
    let mut prev: Vec<usize> = (0..=b.len()).collect();
    for (i, ca) in a.chars().enumerate() {
        let mut row = vec![i + 1; b.len() + 1];
        for (j, cb) in b.iter().enumerate() {
            let cost = usize::from(ca != *cb);
            row[j + 1] = (prev[j + 1] + 1).min(row[j] + 1).min(prev[j] + cost);
        }
        prev = row;
    }
    prev[b.len()]
}

/// How well a name fits what was typed, lowest first. None when it does not.
pub fn fit(name: &str, about: &str, typed: &str) -> Option<u8> {
    let (name, typed) = (name.trim_start_matches('/').to_lowercase(), typed.trim().to_lowercase());
    if typed.is_empty() || name == typed {
        return Some(0);
    }
    if name.starts_with(&typed) {
        return Some(1);
    }
    if name.split([':', '-', '_', '/', ' ', '.']).any(|part| part.starts_with(&typed)) {
        return Some(2);
    }
    if name.contains(&typed) {
        return Some(3);
    }
    // Letters in order, as in "cmit" for "commit". The first letter has to be right, or everything matches.
    let mut letters = name.chars();
    if typed.len() > 1 && name.chars().next() == typed.chars().next() && typed.chars().all(|c| letters.any(|n| n == c)) {
        return Some(4);
    }
    let about = about.to_lowercase();
    (typed.len() > 2 && typed.split_whitespace().all(|word| about.contains(word) || name.contains(word))).then_some(5)
}

/// The rows that fit, best first. Rows that fit equally well keep their order.
pub fn best_fits<'a>(typed: &str, rows: &[(&'a str, &'a str)]) -> Vec<(&'a str, &'a str)> {
    let mut found: Vec<(u8, (&str, &str))> = rows.iter().filter_map(|row| Some((fit(row.0, row.1, typed)?, *row))).collect();
    found.sort_by_key(|(fits, _)| *fits);
    found.into_iter().map(|(_, row)| row).collect()
}

/// Rows of an approval request, each value wrapped under a label. Nothing is cut: the view scrolls instead.
/// The reason comes early so a long command cannot push it out of sight.
pub fn approval_rows(tool: &str, command: &str, path: &str, url: &str, change: &str, reason: &str, width: usize) -> Vec<String> {
    const LABEL: usize = 9;
    let value_width = width.saturating_sub(LABEL).max(1);
    let items = [("tool", tool), ("reason", reason), ("command", command), ("path", path), ("address", url), ("change", change)];
    let mut rows = Vec::new();
    for (label, value) in items {
        let value = value.trim();
        if value.is_empty() {
            continue;
        }
        for (index, part) in wrap_plain(value, value_width).into_iter().enumerate() {
            if index == 0 {
                rows.push(format!("{:<w$}{}", label, part, w = LABEL));
            } else {
                rows.push(format!("{:w$}{}", "", part, w = LABEL));
            }
        }
    }
    if [command, path, url].iter().all(|value| value.trim().is_empty()) {
        rows.push(take_width("This tool named no command, path or address.", width));
    }
    rows
}

#[cfg(test)]
mod tests {
    use super::*;

    fn texts(rows: &[Vec<Seg>]) -> Vec<String> {
        rows.iter().map(|row| row.iter().map(|s| s.text.as_str()).collect()).collect()
    }

    #[test]
    fn pictures_show_by_name() {
        let mark = format!("look\n\n[Attached picture: a.png](infaix-picture:{}.png)\nand", "ab".repeat(32));
        assert_eq!(picture_names(&mark), "look\n\n[Attached picture: a.png]\nand");
        assert_eq!(picture_names("x](infaix-picture:never ends"), "x](infaix-picture:never ends");
    }

    #[test]
    fn widths_count_wide_characters_as_two() {
        assert_eq!(char_width('a'), 1);
        assert_eq!(char_width('漢'), 2);
        assert_eq!(char_width('\u{301}'), 0);
        assert_eq!(display_width("漢a"), 3);
    }

    #[test]
    fn wraps_plain_text_and_keeps_newlines() {
        assert_eq!(wrap_plain("abcdef", 4), vec!["abcd", "ef"]);
        assert_eq!(wrap_plain("a\nb", 5), vec!["a", "b"]);
        assert_eq!(wrap_plain("", 5), vec![""]);
        assert_eq!(wrap_text("one two three", 8), vec!["one two", "three"]);
        assert_eq!(wrap_text("one two", 3), vec!["one", "two"]);
        assert_eq!(wrap_text("a unbreakable b", 5), vec!["a", "unbre", "akabl", "e b"]);
        assert_eq!(wrap_text("  indented words\n\nend", 10), vec!["  indented", "words", "", "end"]);
        assert_eq!(wrap_text("漢字 漢字", 5), vec!["漢字", "漢字"]);
        assert_eq!(wrap_text("trailing ", 8), vec!["trailing"]);
        for text in ["", " ", "   ", "a\tb c", "x\u{301}y z", "🙂🙂 🙂"] {
            for width in 0..9 {
                assert!(wrap_text(text, width).iter().all(|row| display_width(row) <= width.max(4)), "{text:?} {width}");
            }
        }
    }

    #[test]
    fn wide_characters_wrap_whole() {
        assert_eq!(wrap_plain("漢字漢", 3), vec!["漢", "字", "漢"]);
    }

    #[test]
    fn cursor_on_a_plain_line() {
        assert_eq!(input_layout("abc", 3, 10), InputLayout { rows: vec!["abc".into()], row: 0, col: 3 });
    }

    #[test]
    fn cursor_follows_wrapped_rows() {
        let layout = input_layout("abcdef", 6, 4);
        assert_eq!(layout.rows, vec!["abcd", "ef"]);
        assert_eq!((layout.row, layout.col), (1, 2));
    }

    #[test]
    fn full_row_moves_cursor_to_next_row() {
        let layout = input_layout("abcd", 4, 4);
        assert_eq!(layout.rows, vec!["abcd", ""]);
        assert_eq!((layout.row, layout.col), (1, 0));
    }

    #[test]
    fn cursor_on_a_newline_stays_at_line_end() {
        let layout = input_layout("a\nb", 1, 10);
        assert_eq!(layout.rows, vec!["a", "b"]);
        assert_eq!((layout.row, layout.col), (0, 1));
    }

    #[test]
    fn cursor_before_wide_character_wraps_with_it() {
        let layout = input_layout("漢字", 3, 3);
        assert_eq!(layout.rows, vec!["漢", "字"]);
        assert_eq!((layout.row, layout.col), (1, 0));
    }

    #[test]
    fn cursor_inside_multibyte_char_snaps_back() {
        let layout = input_layout("é", 1, 5);
        assert_eq!((layout.row, layout.col), (0, 0));
        let layout = input_layout("é漢", 2, 10);
        assert_eq!((layout.row, layout.col), (0, 1));
    }

    #[test]
    fn view_top_keeps_cursor_row_visible() {
        assert_eq!(view_top(5, 3), 3);
        assert_eq!(view_top(1, 3), 0);
        assert_eq!(view_top(0, 0), 0);
    }

    #[test]
    fn scroll_is_clamped() {
        assert_eq!(scroll_clamp(10, 5, 3), 2);
        assert_eq!(scroll_clamp(1, 5, 3), 1);
        assert_eq!(scroll_clamp(4, 2, 10), 0);
    }

    #[test]
    fn clips_by_characters_not_bytes() {
        assert_eq!(clip_chars("abcdef", 4), ("abcd", 2));
        assert_eq!(clip_chars("ab", 4), ("ab", 0));
        assert_eq!(clip_chars("漢字漢", 1), ("漢", 2));
    }

    #[test]
    fn fenced_code_is_code_and_fences_are_hidden() {
        let rows = markdown_rows("```\nlet x = 1;\n```");
        assert_eq!(rows, vec![vec![Seg { text: "let x = 1;".into(), tone: Tone::Code }]]);
    }

    #[test]
    fn headings_lose_hashes() {
        assert_eq!(markdown_rows("## Title"), vec![vec![Seg { text: "Title".into(), tone: Tone::Heading }]]);
        assert_eq!(texts(&markdown_rows("#tag")), vec!["#tag"]);
    }

    #[test]
    fn list_items_are_indented_and_inline_marks_styled() {
        let rows = markdown_rows("- item `x` **b**");
        let expected = vec![
            Seg { text: "  • ".into(), tone: Tone::Plain },
            Seg { text: "item ".into(), tone: Tone::Plain },
            Seg { text: "x".into(), tone: Tone::Code },
            Seg { text: " ".into(), tone: Tone::Plain },
            Seg { text: "b".into(), tone: Tone::Bold },
        ];
        assert_eq!(rows, vec![expected]);
    }

    #[test]
    fn unclosed_markers_stay_plain() {
        assert_eq!(markdown_rows("a `b"), vec![vec![Seg { text: "a `b".into(), tone: Tone::Plain }]]);
    }

    #[test]
    fn styled_rows_wrap_without_losing_tone() {
        let rows = markdown_rows("`abcdef`");
        let wrapped = wrap_segments(&rows[0], 4);
        assert_eq!(texts(&wrapped), vec!["abcd", "ef"]);
        assert!(wrapped.iter().all(|row| row.iter().all(|s| s.tone == Tone::Code)));
    }

    #[test]
    fn truncates_path_from_the_left() {
        assert_eq!(truncate_left("/very/long/path", 8), "…ng/path");
        assert_eq!(truncate_left("/short", 20), "/short");
        assert_eq!(truncate_left("/short", 0), "");
    }

    #[test]
    fn only_slash_words_are_commands() {
        assert_eq!(command_word("/loop make it pass"), Some("/loop"));
        assert_eq!(command_word("/co-x"), Some("/co-x"));
        assert_eq!(command_word("/ecc:plan the login page"), Some("/ecc:plan"));
        assert_eq!(command_word("/usr/bin is missing"), None);
        assert_eq!(command_word("/"), None);
        assert_eq!(command_word("/a1"), Some("/a1"));
        assert_eq!(command_word("hello /x"), None);
    }

    #[test]
    fn resolves_exact_unique_ambiguous_and_unknown() {
        let names = ["/model", "/mode", "/missions", "/quit"];
        assert_eq!(resolve_command("/model", &names), Resolved::Exact("/model"));
        assert_eq!(resolve_command("/mis", &names), Resolved::Unique("/missions"));
        assert_eq!(resolve_command("/mo", &names), Resolved::Ambiguous(vec!["/model", "/mode"]));
        assert_eq!(resolve_command("/quti", &names), Resolved::Unknown { closest: "/quit" });
    }

    #[test]
    fn the_closest_command_comes_first() {
        let commands = [("/model", "m"), ("/mode", "x"), ("/ecc:code-review", "q"), ("/preview", "p"), ("/cost", "tokens used")];
        let names = |typed: &str| best_fits(typed, &commands).into_iter().map(|(name, _)| name).collect::<Vec<_>>();
        assert_eq!(names("mo"), ["/model", "/mode"]);
        assert_eq!(names("mode")[0], "/mode");
        assert_eq!(names("review"), ["/ecc:code-review", "/preview"]);
        assert_eq!(names("tokens"), ["/cost"]);
        assert!(names("zzz").is_empty());
    }

    #[test]
    fn approval_rows_label_each_field() {
        let rows = approval_rows("bash", "git status", "", "", "", "needs network", 40);
        assert_eq!(rows.len(), 3);
        assert!(rows[0].starts_with("tool"));
        assert!(rows[0].ends_with("bash"));
        assert!(rows[1].starts_with("reason"));
        assert!(rows[2].starts_with("command"));
    }

    #[test]
    fn approval_rows_never_cut_the_command() {
        let long = format!("{}the-end", "word ".repeat(40));
        let rows = approval_rows("bash", &long, "", "", "", "why", 20);
        assert!(rows.len() > 6);
        assert!(rows.concat().contains("the-end") || rows.last().unwrap().ends_with("end"));
        assert!(approval_rows("odd", "", "", "", "", "why", 60).last().unwrap().contains("named no command"));
        assert!(rows.iter().all(|row| display_width(row) <= 20));
    }
}
