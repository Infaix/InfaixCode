//! The text behind an editor tab: cursor, selection, undo and the edits themselves. No drawing here, so it is all tested.
//! Positions are char indexes into the rope.
use ropey::Rope;
use std::ops::Range;
use std::time::{Duration, Instant};
use unicode_segmentation::UnicodeSegmentation;

/// Typing within this time is undone as one step.
const MERGE: Duration = Duration::from_millis(900);
const MAX_UNDO: usize = 2000;

#[derive(Clone)]
struct Edit {
    id: u64,
    at: usize,
    removed: String,
    inserted: String,
    before: (usize, usize),
    after: (usize, usize),
    when: Instant,
    typing: bool,
    /// Edits made by one command are undone together.
    group: u64,
}

/// Lines a change replaced, so highlighting can follow until the next parse.
#[derive(Clone, Copy, PartialEq, Debug)]
pub struct LineChange {
    pub first: usize,
    pub removed: usize,
    pub added: usize,
}

pub struct Buffer {
    pub rope: Rope,
    cursor: usize,
    anchor: usize,
    goal: Option<usize>,
    undo: Vec<Edit>,
    redo: Vec<Edit>,
    next: u64,
    group: u64,
    saved: u64,
    /// The file used Windows line endings throughout. They are put back when saving.
    crlf: bool,
    /// One indent level. Read once, when the file opens: an edit must not change what the next one does.
    unit: String,
    pub changes: Vec<LineChange>,
}

#[derive(Clone, Copy, PartialEq)]
pub enum Move {
    Left,
    Right,
    Up(usize),
    Down(usize),
    WordLeft,
    WordRight,
    LineStart,
    LineEnd,
    Start,
    End,
}

fn is_word(c: char) -> bool {
    c.is_alphanumeric() || c == '_'
}

/// A tab, or as many spaces as the first indented line has. Four when the file does not say.
fn unit_of(rope: &Rope) -> String {
    for line in rope.lines().take(400) {
        if line.chars().next() == Some('\t') {
            return "\t".into();
        }
        let spaces = line.chars().take_while(|c| *c == ' ').count();
        let blank = line.chars().nth(spaces).is_none_or(|c| c.is_whitespace() || c == '*');
        if (2..=8).contains(&spaces) && !blank {
            return " ".repeat(spaces);
        }
    }
    " ".repeat(4)
}

impl Buffer {
    pub fn new(text: &str) -> Self {
        let breaks = text.matches('\n').count();
        // Mixed endings stay exactly as they are: normalising them would change lines nobody touched.
        let crlf = breaks > 0 && text.matches("\r\n").count() == breaks;
        let rope = if crlf { Rope::from_str(&text.replace("\r\n", "\n")) } else { Rope::from_str(text) };
        let unit = unit_of(&rope);
        Self { rope, unit, cursor: 0, anchor: 0, goal: None, undo: Vec::new(), redo: Vec::new(), next: 1, group: 0, saved: 0, crlf, changes: Vec::new() }
    }

    /// The text as it goes to disk.
    pub fn to_disk(&self) -> String {
        let text = self.rope.to_string();
        if self.crlf { text.replace('\n', "\r\n") } else { text }
    }

    fn state(&self) -> u64 {
        self.undo.last().map(|edit| edit.id).unwrap_or(0)
    }

    pub fn dirty(&self) -> bool {
        self.state() != self.saved
    }

    /// Identifies the text, so a save that finishes late only marks what it wrote.
    pub fn version(&self) -> u64 {
        self.state()
    }

    pub fn mark_saved(&mut self, version: u64) {
        self.saved = version;
        // The next key starts a new undo step: otherwise it would merge into the saved one.
        if let Some(edit) = self.undo.last_mut() {
            edit.typing = false;
        }
    }

    pub fn cursor(&self) -> usize {
        self.cursor
    }

    pub fn selection(&self) -> Range<usize> {
        self.cursor.min(self.anchor)..self.cursor.max(self.anchor)
    }

    pub fn selected_text(&self) -> String {
        self.rope.slice(self.selection()).to_string()
    }

    pub fn lines(&self) -> usize {
        self.rope.len_lines()
    }

    /// (line, column in chars), both from zero.
    pub fn place(&self, at: usize) -> (usize, usize) {
        let line = self.rope.char_to_line(at.min(self.rope.len_chars()));
        (line, at.min(self.rope.len_chars()) - self.rope.line_to_char(line))
    }

    /// One line without its line break.
    pub fn line(&self, line: usize) -> String {
        if line >= self.lines() {
            return String::new();
        }
        let mut text = self.rope.line(line).to_string();
        while text.ends_with(['\n', '\r']) {
            text.pop();
        }
        text
    }

    fn line_len(&self, line: usize) -> usize {
        self.line(line).chars().count()
    }

    pub fn at(&self, line: usize, col: usize) -> usize {
        let line = line.min(self.lines().saturating_sub(1));
        self.rope.line_to_char(line) + col.min(self.line_len(line))
    }

    pub fn select(&mut self, anchor: usize, cursor: usize) {
        let end = self.rope.len_chars();
        (self.anchor, self.cursor, self.goal) = (anchor.min(end), cursor.min(end), None);
    }

    pub fn select_all(&mut self) {
        self.select(0, usize::MAX);
    }

    pub fn word_at(&self, at: usize) -> Range<usize> {
        let (line, col) = self.place(at);
        let chars: Vec<char> = self.line(line).chars().collect();
        let start = self.rope.line_to_char(line);
        let word = |c: &char| is_word(*c);
        let (mut from, mut to) = (col.min(chars.len()), col.min(chars.len()));
        while from > 0 && word(&chars[from - 1]) {
            from -= 1;
        }
        while to < chars.len() && word(&chars[to]) {
            to += 1;
        }
        if from == to && to < chars.len() {
            to += 1;
        }
        start + from..start + to
    }

    /// The previous or next place a cursor may stand, never inside an emoji or an accented letter.
    fn step(&self, forward: bool) -> usize {
        let (line, col) = self.place(self.cursor);
        let start = self.rope.line_to_char(line);
        let text = self.line(line);
        let mut stops = vec![0];
        for grapheme in text.graphemes(true) {
            stops.push(stops[stops.len() - 1] + grapheme.chars().count());
        }
        if forward {
            match stops.iter().find(|stop| **stop > col) {
                Some(stop) => start + stop,
                None if line + 1 < self.lines() => self.rope.line_to_char(line + 1),
                None => self.cursor,
            }
        } else {
            match stops.iter().rev().find(|stop| **stop < col) {
                Some(stop) => start + stop,
                None if line > 0 => self.at(line - 1, usize::MAX),
                None => 0,
            }
        }
    }

    pub fn go(&mut self, how: Move, select: bool) {
        let selection = self.selection();
        let (line, col) = self.place(self.cursor);
        let goal = self.goal.unwrap_or(col);
        let mut keep_goal = None;
        let to = match how {
            Move::Left if !select && !selection.is_empty() => selection.start,
            Move::Right if !select && !selection.is_empty() => selection.end,
            Move::Left => self.step(false),
            Move::Right => self.step(true),
            Move::Up(by) => {
                keep_goal = Some(goal);
                if line == 0 { 0 } else { self.at(line.saturating_sub(by), goal) }
            }
            Move::Down(by) => {
                keep_goal = Some(goal);
                if line + 1 >= self.lines() { self.rope.len_chars() } else { self.at(line + by, goal) }
            }
            Move::WordLeft => self.word_left(),
            Move::WordRight => self.word_right(),
            Move::LineStart => {
                // First to the text, then to the margin.
                let indent = self.line(line).chars().take_while(|c| c.is_whitespace()).count();
                self.at(line, if col == indent { 0 } else { indent })
            }
            Move::LineEnd => self.at(line, usize::MAX),
            Move::Start => 0,
            Move::End => self.rope.len_chars(),
        };
        self.cursor = to;
        self.goal = keep_goal;
        if !select {
            self.anchor = to;
        }
    }

    fn word_left(&self) -> usize {
        let mut at = self.cursor;
        while at > 0 && self.rope.char(at - 1).is_whitespace() {
            at -= 1;
        }
        if at > 0 {
            let word = is_word(self.rope.char(at - 1));
            while at > 0 && !self.rope.char(at - 1).is_whitespace() && is_word(self.rope.char(at - 1)) == word {
                at -= 1;
            }
        }
        at
    }

    fn word_right(&self) -> usize {
        let end = self.rope.len_chars();
        let mut at = self.cursor;
        if at < end && !self.rope.char(at).is_whitespace() {
            let word = is_word(self.rope.char(at));
            while at < end && !self.rope.char(at).is_whitespace() && is_word(self.rope.char(at)) == word {
                at += 1;
            }
        }
        while at < end && self.rope.char(at).is_whitespace() {
            at += 1;
        }
        at
    }

    fn put(&mut self, at: usize, removed: usize, inserted: &str) {
        let first = self.rope.char_to_line(at);
        let gone = self.rope.char_to_line(at + removed) - first;
        self.rope.remove(at..at + removed);
        self.rope.insert(at, inserted);
        self.changes.push(LineChange { first, removed: gone, added: inserted.matches('\n').count() });
    }

    fn edit(&mut self, range: Range<usize>, inserted: &str, after: (usize, usize), typing: bool) {
        let removed = self.rope.slice(range.clone()).to_string();
        if removed.is_empty() && inserted.is_empty() {
            return;
        }
        let before = (self.anchor, self.cursor);
        self.put(range.start, range.len(), inserted);
        let id = self.next;
        self.next += 1;
        self.redo.clear();
        (self.anchor, self.cursor) = after;
        self.goal = None;
        if typing
            && removed.is_empty()
            && let Some(last) = self.undo.last_mut()
            && last.typing
            && last.when.elapsed() < MERGE
            && last.at + last.inserted.chars().count() == range.start
            && !inserted.contains('\n')
        {
            last.inserted.push_str(inserted);
            (last.id, last.after, last.when) = (id, after, Instant::now());
            return;
        }
        if self.undo.len() >= MAX_UNDO {
            self.undo.remove(0);
        }
        let group = if self.group > 0 { self.group } else { id };
        self.undo.push(Edit { id, at: range.start, removed, inserted: inserted.to_string(), before, after, when: Instant::now(), typing, group });
    }

    /// Runs several edits as one undo step.
    fn together(&mut self, edits: impl FnOnce(&mut Self)) {
        self.group = self.next;
        edits(self);
        self.group = 0;
    }

    /// Replaces the selection, or the given range, and leaves the cursor after the new text.
    pub fn replace(&mut self, range: Option<Range<usize>>, text: &str) {
        let range = range.unwrap_or_else(|| self.selection());
        let text = if self.crlf { text.replace("\r\n", "\n") } else { text.to_string() };
        let end = range.start + text.chars().count();
        self.edit(range, &text, (end, end), text.chars().count() == 1);
    }

    pub fn backspace(&mut self) {
        let mut range = self.selection();
        if range.is_empty() {
            let (line, col) = self.place(self.cursor);
            let before: String = self.line(line).chars().take(col).collect();
            // Spaces that indent a line go one level at a time.
            let spaces = if col > 0 && before.chars().all(|c| c == ' ') { (col - 1) % self.indent_width() + 1 } else { 0 };
            range.start = if spaces > 1 { self.cursor - spaces } else { self.step(false) };
        }
        let start = range.start;
        self.edit(range, "", (start, start), false);
    }

    pub fn delete(&mut self) {
        let mut range = self.selection();
        if range.is_empty() {
            range.end = self.step(true);
        }
        let start = range.start;
        self.edit(range, "", (start, start), false);
    }

    pub fn delete_word(&mut self, forward: bool) {
        if self.selection().is_empty() {
            self.cursor = if forward { self.word_right() } else { self.word_left() };
        }
        let range = self.selection();
        self.edit(range.clone(), "", (range.start, range.start), false);
    }

    fn indent_width(&self) -> usize {
        if self.unit == "\t" { 4 } else { self.unit.len() }
    }

    /// Enter: keeps the indentation, and opens a pair of brackets onto its own lines.
    pub fn newline(&mut self) {
        let range = self.selection();
        let (line, col) = self.place(range.start);
        let before: String = self.line(line).chars().take(col).collect();
        let indent: String = before.chars().take_while(|c| c.is_whitespace()).collect();
        let opens = before.trim_end().chars().last().filter(|c| "([{:".contains(*c));
        let next = (range.end < self.rope.len_chars()).then(|| self.rope.char(range.end));
        let mut text = format!("\n{indent}");
        if opens.is_some() {
            text.push_str(&self.unit);
        }
        let at = range.start + text.chars().count();
        if matches!((opens, next), (Some('('), Some(')')) | (Some('['), Some(']')) | (Some('{'), Some('}'))) {
            text.push_str(&format!("\n{indent}"));
        }
        self.edit(range, &text, (at, at), false);
    }

    /// Lines the selection touches. One that ends at the start of a line does not include that line.
    fn touched(&self) -> Range<usize> {
        let range = self.selection();
        let first = self.rope.char_to_line(range.start);
        let (last, col) = self.place(range.end);
        first..if last > first && col == 0 { last } else { last + 1 }
    }

    /// Changes the start of every touched line, keeping the same text selected.
    fn each_line(&mut self, change: impl Fn(&str) -> Option<(Range<usize>, String)>) {
        let lines = self.touched();
        self.together(|this| {
            for line in lines {
                let Some((cols, text)) = change(&this.line(line)) else { continue };
                let start = this.rope.line_to_char(line);
                let (from, to, added) = (start + cols.start, start + cols.end, text.chars().count());
                let shift = |at: usize| if at < from || (at == from && at == start && cols.is_empty() && this.anchor != this.cursor) { at } else { at.max(to) + added - (to - from) };
                let after = (shift(this.anchor), shift(this.cursor));
                this.edit(from..to, &text, after, false);
            }
        });
    }

    /// Tab: indents the selected lines, or moves to the next stop.
    pub fn indent(&mut self) {
        let unit = self.unit.clone();
        let several = self.touched().len() > 1;
        if several {
            self.each_line(|line| (!line.trim().is_empty()).then(|| (0..0, unit.clone())));
        } else if unit == "\t" {
            self.replace(None, "\t");
        } else {
            let (_, col) = self.place(self.selection().start);
            self.replace(None, &" ".repeat(unit.len() - col % unit.len()));
        }
    }

    pub fn outdent(&mut self) {
        let width = self.indent_width();
        self.each_line(|line| {
            let cut = if line.starts_with('\t') { 1 } else { line.chars().take(width).take_while(|c| *c == ' ').count() };
            (cut > 0).then(|| (0..cut, String::new()))
        });
    }

    pub fn toggle_comment(&mut self, mark: &str) {
        let lines: Vec<String> = self.touched().map(|line| self.line(line)).collect();
        let on = lines.iter().filter(|line| !line.trim().is_empty()).all(|line| line.trim_start().starts_with(mark));
        let width = mark.chars().count();
        let depth = lines.iter().filter(|line| !line.trim().is_empty()).map(|line| line.chars().take_while(|c| c.is_whitespace()).count()).min().unwrap_or(0);
        self.each_line(|line| {
            if line.trim().is_empty() {
                return None;
            }
            if !on {
                return Some((depth..depth, format!("{mark} ")));
            }
            let start = line.chars().take_while(|c| c.is_whitespace()).count();
            let space = usize::from(line.chars().nth(start + width) == Some(' '));
            Some((start..start + width + space, String::new()))
        });
    }

    /// Moves the touched lines one up or down.
    pub fn move_lines(&mut self, down: bool) {
        let lines = self.touched();
        if (down && lines.end >= self.lines()) || (!down && lines.start == 0) {
            return;
        }
        let (top, bottom) = if down { (lines.start, lines.end) } else { (lines.start - 1, lines.end - 1) };
        let end = |line: usize| if line + 1 < self.lines() { self.rope.line_to_char(line + 1) } else { self.rope.len_chars() };
        let whole = self.rope.line_to_char(top)..end(bottom);
        let mut rows: Vec<String> = (top..=bottom).map(|line| self.line(line)).collect();
        let moved = if down { rows[rows.len() - 1].chars().count() + 1 } else { rows[0].chars().count() + 1 };
        if down { rows.rotate_right(1) } else { rows.rotate_left(1) }
        let mut text = rows.join("\n");
        if self.rope.slice(whole.clone()).chars().last() == Some('\n') {
            text.push('\n');
        }
        let shift = |at: usize| if down { at + moved } else { at - moved };
        let after = (shift(self.anchor), shift(self.cursor));
        self.edit(whole, &text, after, false);
    }

    pub fn undo(&mut self) -> bool {
        self.step_history(true)
    }

    pub fn redo(&mut self) -> bool {
        self.step_history(false)
    }

    fn step_history(&mut self, back: bool) -> bool {
        let Some(group) = (if back { self.undo.last() } else { self.redo.last() }).map(|edit| edit.group) else { return false };
        while let Some(mut edit) = if back { self.undo.pop_if(|edit| edit.group == group) } else { self.redo.pop_if(|edit| edit.group == group) } {
            edit.typing = false;
            if back {
                self.put(edit.at, edit.inserted.chars().count(), &edit.removed.clone());
                (self.anchor, self.cursor) = edit.before;
                self.redo.push(edit);
            } else {
                self.put(edit.at, edit.removed.chars().count(), &edit.inserted.clone());
                (self.anchor, self.cursor) = edit.after;
                self.undo.push(edit);
            }
        }
        self.goal = None;
        true
    }

    /// Every place `needle` occurs. Upper and lower case count as the same unless the needle has a capital.
    pub fn find(&self, needle: &str, limit: usize) -> Vec<Range<usize>> {
        if needle.is_empty() {
            return Vec::new();
        }
        let exact = needle.chars().any(char::is_uppercase);
        // One char stays one char, so positions still match the text.
        let fold = |c: char| if exact { c } else { c.to_lowercase().next().unwrap_or(c) };
        let needle: Vec<char> = needle.chars().map(fold).collect();
        let text: Vec<char> = self.rope.chars().map(fold).collect();
        let mut found = Vec::new();
        let mut at = 0;
        while at + needle.len() <= text.len() && found.len() < limit {
            if text[at..at + needle.len()] == needle[..] {
                found.push(at..at + needle.len());
                at += needle.len();
            } else {
                at += 1;
            }
        }
        found
    }

    pub fn replace_all(&mut self, needle: &str, with: &str) -> usize {
        let found = self.find(needle, usize::MAX);
        self.together(|this| {
            for range in found.iter().rev() {
                let end = range.start + with.chars().count();
                this.edit(range.clone(), with, (end, end), false);
            }
        });
        found.len()
    }
}

#[cfg(test)]
mod tests {
    use super::{Buffer, LineChange, Move};

    fn at(text: &str, anchor: usize, cursor: usize) -> Buffer {
        let mut buffer = Buffer::new(text);
        buffer.select(anchor, cursor);
        buffer
    }

    #[test]
    fn typing_is_one_undo_step_and_saving_starts_a_new_one() {
        let mut b = at("ab", 1, 1);
        for c in ["x", "y", "z"] {
            b.replace(None, c);
        }
        assert_eq!((b.to_disk().as_str(), b.dirty()), ("axyzb", true));
        b.mark_saved(b.version());
        assert!(!b.dirty());
        b.replace(None, "!");
        assert!(b.dirty());
        b.undo();
        assert_eq!((b.to_disk().as_str(), b.dirty()), ("axyzb", false));
        b.undo();
        assert_eq!((b.to_disk().as_str(), b.dirty(), b.cursor()), ("ab", true, 1));
        b.redo();
        assert!(!b.dirty() && !b.undo.is_empty());
        assert!(b.undo() && !b.undo());
    }

    #[test]
    fn windows_line_endings_survive_and_mixed_ones_are_left_alone() {
        let mut b = at("a\r\nb\r\n", 1, 1);
        b.newline();
        b.replace(None, "x\r\ny");
        assert_eq!(b.to_disk(), "a\r\nx\r\ny\r\nb\r\n");
        assert_eq!(Buffer::new("a\r\nb\n").to_disk(), "a\r\nb\n");
        assert_eq!(Buffer::new("a\r\nb\n").line(0), "a");
    }

    #[test]
    fn moves_by_character_word_and_line() {
        let mut b = at("let e\u{301} = foo_bar(1);\n  go\nlast", 0, 0);
        b.go(Move::WordRight, false);
        assert_eq!(b.cursor(), 4);
        b.go(Move::Right, false);
        assert_eq!(b.cursor(), 6, "an accent belongs to its letter");
        b.go(Move::LineEnd, false);
        let end = b.cursor();
        b.go(Move::Down(1), false);
        assert_eq!(b.place(b.cursor()), (1, 4));
        b.go(Move::Up(1), false);
        assert_eq!(b.cursor(), end, "the column comes back after a short line");
        b.go(Move::WordLeft, true);
        assert_eq!(b.selected_text(), ");");
        b.select(b.at(1, 4), b.at(1, 4));
        b.go(Move::LineStart, false);
        assert_eq!(b.place(b.cursor()), (1, 2));
        b.go(Move::LineStart, false);
        assert_eq!(b.place(b.cursor()), (1, 0));
        let word = b.word_at(12);
        assert_eq!(b.rope.slice(word).to_string(), "foo_bar");
    }

    #[test]
    fn enter_keeps_the_indent_and_opens_brackets() {
        let mut b = at("fn a() {}\n  x", 8, 8);
        b.newline();
        assert_eq!(b.to_disk(), "fn a() {\n  \n}\n  x");
        assert_eq!(b.place(b.cursor()), (1, 2));
        b.undo();
        assert_eq!(b.to_disk(), "fn a() {}\n  x");
    }

    #[test]
    fn indents_comments_and_moves_lines_as_one_step() {
        let text = "a {\n  b\n\n  c\n}";
        let mut b = at(text, 4, 12);
        b.indent();
        assert_eq!(b.to_disk(), "a {\n    b\n\n    c\n}");
        b.outdent();
        assert_eq!(b.to_disk(), text);
        b.toggle_comment("//");
        assert_eq!(b.to_disk(), "a {\n  // b\n\n  // c\n}");
        b.toggle_comment("//");
        assert_eq!(b.to_disk(), text);
        for _ in 0..4 {
            assert!(b.undo());
        }
        assert_eq!((b.to_disk().as_str(), b.dirty()), (text, false));
        let mut b = at("one\ntwo\nthree", 5, 5);
        b.move_lines(true);
        assert_eq!((b.to_disk().as_str(), b.place(b.cursor())), ("one\nthree\ntwo", (2, 1)));
        b.move_lines(true);
        b.move_lines(false);
        b.move_lines(false);
        assert_eq!(b.to_disk(), "two\none\nthree");
    }

    #[test]
    fn backspace_takes_one_indent_level() {
        let mut b = at("  a\n    ", 8, 8);
        b.backspace();
        assert_eq!(b.to_disk(), "  a\n  ");
        b.backspace();
        b.backspace();
        assert_eq!(b.to_disk(), "  a");
    }

    #[test]
    fn finds_and_replaces_everything_at_once() {
        let mut b = at("Foo foo \u{130}foo", 0, 0);
        assert_eq!(b.find("foo", 9).len(), 3);
        assert_eq!(b.find("Foo", 9).len(), 1);
        assert_eq!(b.replace_all("foo", "x"), 3);
        assert_eq!(b.to_disk(), "x x \u{130}x");
        b.undo();
        assert_eq!(b.to_disk(), "Foo foo \u{130}foo");
    }

    #[test]
    fn reports_which_lines_changed() {
        let mut b = at("a\nb\nc", 2, 4);
        b.replace(None, "x\ny\nz\n");
        assert_eq!(b.changes, vec![LineChange { first: 1, removed: 1, added: 3 }]);
    }
}
