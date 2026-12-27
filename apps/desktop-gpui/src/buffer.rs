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
    /// More cursors than the main one: (anchor, cursor) each.
    extra: Vec<(usize, usize)>,
    /// Places a snippet still wants filled in, in order.
    stops: Vec<Range<usize>>,
}

/// What closes an opening character when it is typed.
fn closer(open: char) -> Option<char> {
    Some(match open {
        '(' => ')',
        '[' => ']',
        '{' => '}',
        '"' | '\'' | '`' => open,
        _ => return None,
    })
}

#[derive(Clone, Copy, PartialEq)]
pub enum Case {
    Upper,
    Lower,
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
        Self { rope, unit, cursor: 0, anchor: 0, goal: None, undo: Vec::new(), redo: Vec::new(), next: 1, group: 0, saved: 0, crlf, changes: Vec::new(), extra: Vec::new(), stops: Vec::new() }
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
        self.extra.clear();
    }

    // ---------- several cursors ----------

    /// Every cursor's selection, the main one last.
    pub fn carets(&self) -> Vec<(usize, usize)> {
        self.extra.iter().copied().chain([(self.anchor, self.cursor)]).collect()
    }

    /// Back to one cursor. True when there were more.
    pub fn one_caret(&mut self) -> bool {
        !std::mem::take(&mut self.extra).is_empty()
    }

    /// Runs an edit or a move at every cursor, as one undo step.
    pub fn everywhere(&mut self, op: impl Fn(&mut Self)) {
        if self.extra.is_empty() {
            return op(self);
        }
        let main = self.carets().len() - 1;
        let mut todo: Vec<(usize, (usize, usize))> = self.carets().into_iter().enumerate().collect();
        // From the end of the file to its start, so an edit never moves a place that is still to come.
        todo.sort_by_key(|(_, (a, c))| std::cmp::Reverse((*a).min(*c)));
        let outer = self.group;
        if outer == 0 {
            self.group = self.next;
        }
        let mut done: Vec<(usize, (usize, usize))> = Vec::new();
        for (index, (anchor, cursor)) in todo {
            let before = self.rope.len_chars();
            (self.anchor, self.cursor, self.goal) = (anchor, cursor, None);
            op(self);
            let after = self.rope.len_chars();
            for (_, (a, c)) in &mut done {
                (*a, *c) = (*a + after - before.min(*a + after), *c + after - before.min(*c + after));
            }
            done.push((index, (self.anchor, self.cursor)));
        }
        self.group = outer;
        let (_, (anchor, cursor)) = done.iter().copied().find(|(index, _)| *index == main).unwrap_or(done[0]);
        (self.anchor, self.cursor) = (anchor, cursor);
        self.extra = done.into_iter().filter(|(index, _)| *index != main).map(|(_, caret)| caret).collect();
        self.merge_carets();
    }

    /// Two cursors that met become one.
    fn merge_carets(&mut self) {
        self.extra.sort_unstable();
        self.extra.dedup();
        let main = self.selection();
        self.extra.retain(|(a, c)| {
            let (from, to) = (*a.min(c), *a.max(c));
            to < main.start || from > main.end || (from != to && !main.is_empty() && (to == main.start || from == main.end))
        });
    }

    pub fn add_caret(&mut self, at: usize) {
        let at = at.min(self.rope.len_chars());
        // A second click on a cursor takes it away again.
        if let Some(known) = self.extra.iter().position(|(a, c)| *a == at && *c == at) {
            self.extra.remove(known);
            return;
        }
        self.extra.push((self.anchor, self.cursor));
        (self.anchor, self.cursor, self.goal) = (at, at, None);
        self.merge_carets();
    }

    /// Selects the word at the cursor, or adds the next place that has the selected text.
    pub fn add_next(&mut self) {
        if self.selection().is_empty() {
            let word = self.word_at(self.cursor);
            (self.anchor, self.cursor) = (word.start, word.end);
            return;
        }
        let needle: Vec<char> = self.selected_text().chars().collect();
        let text: Vec<char> = self.rope.chars().collect();
        let taken: Vec<usize> = self.carets().iter().map(|(a, c)| *a.min(c)).collect();
        let from = self.selection().end;
        let hit = |at: &usize| text.get(*at..at + needle.len()) == Some(&needle[..]) && !taken.contains(at);
        if let Some(at) = (from..text.len()).chain(0..from).find(hit) {
            self.extra.push((self.anchor, self.cursor));
            (self.anchor, self.cursor) = (at, at + needle.len());
        }
    }

    pub fn select_all_matches(&mut self) {
        if self.selection().is_empty() {
            let word = self.word_at(self.cursor);
            (self.anchor, self.cursor) = (word.start, word.end);
        }
        let needle = self.selected_text();
        if needle.is_empty() {
            return;
        }
        let (main, len) = (self.selection().start, needle.chars().count());
        let text = self.rope.to_string();
        let places = text.match_indices(needle.as_str()).map(|(byte, _)| self.rope.byte_to_char(byte));
        self.extra = places.filter(|at| *at + len <= main || *at >= main + len).take(1000).map(|at| (at, at + len)).collect();
    }

    /// One more cursor on the line above or below the outermost one.
    pub fn add_line_caret(&mut self, down: bool) {
        let places = self.carets().into_iter().map(|(_, cursor)| self.place(cursor));
        let edge = if down { places.max() } else { places.min() };
        let Some((line, _)) = edge else { return };
        let goal = self.place(self.cursor).1;
        if (down && line + 1 < self.lines()) || (!down && line > 0) {
            self.extra.push((self.anchor, self.cursor));
            let at = self.at(if down { line + 1 } else { line - 1 }, goal);
            (self.anchor, self.cursor) = (at, at);
        }
    }

    // ---------- typing helpers ----------

    fn char_at(&self, at: usize) -> Option<char> {
        (at < self.rope.len_chars()).then(|| self.rope.char(at))
    }

    /// Typed text. With `pairs`, brackets and quotes close themselves, wrap a selection, and are typed over at the end.
    pub fn type_text(&mut self, text: &str, pairs: bool) {
        let mut chars = text.chars();
        let (Some(c), None, true) = (chars.next(), chars.next(), pairs) else { return self.replace(None, text) };
        let range = self.selection();
        let (before, next) = (range.start.checked_sub(1).and_then(|at| self.char_at(at)), self.char_at(range.end));
        let close = closer(c);
        if !range.is_empty() {
            let Some(close) = close else { return self.replace(None, text) };
            let inner = self.selected_text();
            let (from, to) = (range.start + 1, range.end + 1);
            let after = if self.anchor <= self.cursor { (from, to) } else { (to, from) };
            return self.edit(range, &format!("{c}{inner}{close}"), after, false);
        }
        let quote = close == Some(c);
        if next == Some(c) && (quote || matches!(c, ')' | ']' | '}')) {
            self.cursor += 1;
            self.anchor = self.cursor;
            return;
        }
        let room = next.is_none_or(|n| n.is_whitespace() || ")]},;:".contains(n));
        match close {
            Some(close) if room && (!quote || before.is_none_or(|b| !is_word(b) && b != c)) => {
                let at = range.start + 1;
                self.edit(range, &format!("{c}{close}"), (at, at), false);
            }
            _ => self.replace(None, text),
        }
    }

    /// The bracket at the cursor and the one that belongs to it.
    pub fn bracket_pair(&self) -> Option<(usize, usize)> {
        const FAR: usize = 50_000;
        let at = [Some(self.cursor), self.cursor.checked_sub(1)].into_iter().flatten().find(|at| self.char_at(*at).is_some_and(|c| "()[]{}".contains(c)))?;
        let mine = self.rope.char(at);
        let forward = "([{".contains(mine);
        let other = match mine {
            '(' => ')',
            '[' => ']',
            '{' => '}',
            ')' => '(',
            ']' => '[',
            _ => '{',
        };
        let mut depth = 0;
        let mut visit = |c: char| {
            depth += if c == mine { 1 } else if c == other { -1 } else { 0 };
            depth == 0
        };
        if forward {
            self.rope.chars_at(at).take(FAR).position(&mut visit).map(|by| (at, at + by))
        } else {
            let mut back = self.rope.chars_at(at + 1);
            (0..FAR).map_while(|by| back.prev().map(|c| (by, c))).find(|(_, c)| visit(*c)).map(|(by, _)| (at, at - by))
        }
    }

    pub fn set_unit(&mut self, unit: String) {
        self.unit = unit;
    }

    pub fn unit(&self) -> &str {
        &self.unit
    }

    // ---------- whole lines ----------

    fn line_span(&self, lines: Range<usize>) -> Range<usize> {
        let end = if lines.end < self.lines() { self.rope.line_to_char(lines.end) } else { self.rope.len_chars() };
        self.rope.line_to_char(lines.start)..end
    }

    pub fn duplicate_lines(&mut self) {
        let lines = self.touched();
        let count = lines.len();
        let mut text: String = lines.clone().map(|line| self.line(line) + "\n").collect();
        let at = self.line_span(lines.clone()).end;
        // The last line of a file may have no line break to copy.
        if lines.end >= self.lines() && self.rope.len_chars() > 0 && self.char_at(self.rope.len_chars() - 1) != Some('\n') {
            text = format!("\n{}", text.trim_end_matches('\n'));
        }
        let (a, c) = (self.place(self.anchor), self.place(self.cursor));
        self.edit(at..at, &text, (at, at), false);
        (self.anchor, self.cursor) = (self.at(a.0 + count, a.1), self.at(c.0 + count, c.1));
    }

    pub fn delete_lines(&mut self) {
        let lines = self.touched();
        let (line, col) = (lines.start, self.place(self.cursor).1);
        let mut span = self.line_span(lines.clone());
        // Taking the last line also takes the break before it.
        if lines.end >= self.lines() && span.start > 0 {
            span.start -= 1;
        }
        self.edit(span.clone(), "", (span.start, span.start), false);
        let at = self.at(line, col);
        (self.anchor, self.cursor) = (at, at);
    }

    pub fn join_lines(&mut self) {
        let lines = self.touched();
        let last = if lines.len() == 1 { lines.end + 1 } else { lines.end }.min(self.lines());
        if last - lines.start < 2 {
            return;
        }
        let from = self.rope.line_to_char(lines.start);
        let to = self.at(last - 1, usize::MAX);
        let mut parts: Vec<String> = (lines.start..last).map(|line| self.line(line)).collect();
        let first = parts.remove(0).trim_end().to_string();
        let at = from + first.chars().count();
        let rest: Vec<String> = parts.iter().map(|part| part.trim().to_string()).filter(|part| !part.is_empty()).collect();
        self.edit(from..to, &[vec![first], rest].concat().join(" "), (at, at), false);
    }

    pub fn sort_lines(&mut self) {
        let lines = self.touched();
        if lines.len() < 2 {
            return;
        }
        let (from, to) = (self.rope.line_to_char(lines.start), self.at(lines.end - 1, usize::MAX));
        let mut rows: Vec<String> = lines.map(|line| self.line(line)).collect();
        rows.sort();
        self.edit(from..to, &rows.join("\n"), (from, to), false);
    }

    pub fn change_case(&mut self, case: Case) {
        let range = if self.selection().is_empty() { self.word_at(self.cursor) } else { self.selection() };
        let text = self.rope.slice(range.clone()).to_string();
        let text = if case == Case::Upper { text.to_uppercase() } else { text.to_lowercase() };
        let end = range.start + text.chars().count();
        self.edit(range.clone(), &text, (range.start, end), false);
    }

    pub fn select_line(&mut self) {
        let span = self.line_span(self.touched());
        self.select(span.start, span.end);
    }

    /// Spaces at the ends of lines go, and the file ends with one line break. True when something changed.
    pub fn tidy(&mut self, trim: bool, last_break: bool) -> bool {
        let before = self.version();
        let place = (self.place(self.anchor), self.place(self.cursor));
        self.together(|this| {
            if trim {
                for line in (0..this.lines()).rev() {
                    let text = this.line(line);
                    let keep = text.trim_end_matches([' ', '\t']).chars().count();
                    let from = this.rope.line_to_char(line);
                    let cut = from + keep..from + text.chars().count();
                    if !cut.is_empty() {
                        this.edit(cut.clone(), "", (cut.start, cut.start), false);
                    }
                }
            }
            let end = this.rope.len_chars();
            if last_break && end > 0 && this.rope.char(end - 1) != '\n' {
                this.edit(end..end, "\n", (end, end), false);
            }
        });
        (self.anchor, self.cursor) = (self.at(place.0.0, place.0.1), self.at(place.1.0, place.1.1));
        self.version() != before
    }

    // ---------- snippets ----------

    /// Puts a snippet in place of `range` and selects the first thing to fill in.
    pub fn insert_snippet(&mut self, range: Range<usize>, body: &str) {
        let line = self.line(self.place(range.start).0);
        let indent: String = line.chars().take_while(|c| c.is_whitespace()).collect();
        let (text, mut stops) = expand(body, &indent, &self.unit);
        let start = range.start;
        let end = start + text.chars().count();
        self.stops.clear();
        self.edit(range, &text, (end, end), false);
        stops.sort_by_key(|(order, _)| if *order == 0 { usize::MAX } else { *order });
        self.stops = stops.into_iter().map(|(_, stop)| start + stop.start..start + stop.end).collect();
        self.next_stop();
    }

    /// Goes to the next place of a snippet. False when there is none left.
    pub fn next_stop(&mut self) -> bool {
        if self.stops.is_empty() {
            return false;
        }
        let stop = self.stops.remove(0);
        self.extra.clear();
        (self.anchor, self.cursor, self.goal) = (stop.start.min(self.rope.len_chars()), stop.end.min(self.rope.len_chars()), None);
        true
    }

    pub fn drop_stops(&mut self) -> bool {
        !std::mem::take(&mut self.stops).is_empty()
    }

    /// The letters of the word before the cursor.
    pub fn prefix(&self) -> Range<usize> {
        let mut at = self.cursor;
        while at > 0 && is_word(self.rope.char(at - 1)) {
            at -= 1;
        }
        at..self.cursor
    }

    /// Words of this file that start like `prefix`, nearest first.
    pub fn words_like(&self, prefix: &str, limit: usize) -> Vec<String> {
        let (here, want) = (self.place(self.cursor).0, prefix.to_lowercase());
        let mut found: Vec<String> = Vec::new();
        // Far-away parts of a huge file are not worth the wait.
        let near = here.saturating_sub(3000)..(here + 3000).min(self.lines());
        let mut lines: Vec<usize> = near.collect();
        lines.sort_by_key(|line| line.abs_diff(here));
        for line in lines {
            for word in self.line(line).split(|c: char| !is_word(c)) {
                if word.len() > prefix.len() && word.to_lowercase().starts_with(&want) && !word.starts_with(|c: char| c.is_ascii_digit()) && !found.iter().any(|known| known == word) {
                    found.push(word.to_string());
                    if found.len() >= limit {
                        return found;
                    }
                }
            }
        }
        found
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
        if !self.stops.is_empty() {
            let (end, added) = (at + removed, inserted.chars().count());
            self.stops.retain_mut(|stop| {
                if end <= stop.start && !(at == stop.start && removed == 0) {
                    *stop = stop.start - removed + added..stop.end - removed + added;
                } else if at >= stop.start && end <= stop.end {
                    stop.end = stop.end - removed + added;
                } else if at < stop.end {
                    // Its edge is gone, so there is no place left to go to.
                    return false;
                }
                true
            });
        }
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
            && self.group == 0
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
        let outer = self.group;
        if outer == 0 {
            self.group = self.next;
        }
        edits(self);
        self.group = outer;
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
        let empty_pair = range.is_empty() && self.cursor > 0 && closer(self.rope.char(self.cursor - 1)).is_some_and(|close| self.char_at(self.cursor) == Some(close));
        if empty_pair {
            range = self.cursor - 1..self.cursor + 1;
        } else if range.is_empty() {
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
        self.extra.clear();
        self.stops.clear();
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

    /// Several replacements as one step, last one first. The cursor stays at the same text; where that text itself was
    /// replaced, on its line.
    pub fn replace_many(&mut self, edits: &[(Range<usize>, String)]) {
        let place = self.place(self.cursor);
        let mut moved = Some(self.cursor);
        for (range, text) in edits {
            if range.start < self.cursor && self.cursor < range.end {
                moved = None;
            } else if range.end <= self.cursor && !(range.is_empty() && range.start == self.cursor) {
                let added = text.replace("\r\n", "\n").chars().count();
                moved = moved.map(|at| (at + added).saturating_sub(range.len()));
            }
        }
        self.together(|this| {
            for (range, text) in edits {
                let text = text.replace("\r\n", "\n");
                let end = range.start + text.chars().count();
                this.edit(range.clone(), &text, (end, end), false);
            }
        });
        let at = moved.map_or_else(|| self.at(place.0, place.1), |at| at.min(self.rope.len_chars()));
        (self.anchor, self.cursor) = (at, at);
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

/// A snippet body as plain text, with the places to fill in: (order, chars).
fn expand(body: &str, indent: &str, unit: &str) -> (String, Vec<(usize, Range<usize>)>) {
    fn walk(chars: &[char], at: &mut usize, nested: bool, out: &mut Vec<char>, stops: &mut Vec<(usize, Range<usize>)>, indent: &str, unit: &str) {
        while *at < chars.len() {
            let c = chars[*at];
            *at += 1;
            match c {
                '}' if nested => return,
                '\\' if chars.get(*at).is_some_and(|n| "$}\\,|".contains(*n)) => {
                    out.push(chars[*at]);
                    *at += 1;
                }
                '\n' => {
                    out.push(c);
                    out.extend(indent.chars());
                }
                '\t' => out.extend(unit.chars()),
                '\r' => {}
                '$' => {
                    let brace = chars.get(*at) == Some(&'{');
                    let from = *at + usize::from(brace);
                    let mut end = from;
                    while chars.get(end).is_some_and(|n| n.is_ascii_alphanumeric() || *n == '_') {
                        end += 1;
                        // "$1st" is stop 1 and then "st".
                        if chars[from].is_ascii_digit() && !chars.get(end).is_some_and(char::is_ascii_digit) {
                            break;
                        }
                    }
                    if end == from {
                        out.push('$');
                        continue;
                    }
                    let name: String = chars[from..end].iter().collect();
                    *at = end;
                    let start = out.len();
                    if brace {
                        match chars.get(*at) {
                            Some(':') => {
                                *at += 1;
                                walk(chars, at, true, out, stops, indent, unit);
                            }
                            // A list of choices: the first one is put in.
                            Some('|') => {
                                *at += 1;
                                let rest: String = chars[*at..].iter().collect();
                                let all = rest.split("|}").next().unwrap_or("");
                                out.extend(all.split(',').next().unwrap_or("").chars());
                                *at = (*at + all.chars().count() + 2).min(chars.len());
                            }
                            _ => {
                                while *at < chars.len() && chars[*at] != '}' {
                                    *at += 1;
                                }
                                *at += 1;
                            }
                        }
                    }
                    if let Ok(order) = name.parse::<usize>()
                        && !stops.iter().any(|(known, _)| *known == order)
                    {
                        stops.push((order, start..out.len()));
                    }
                }
                _ => out.push(c),
            }
        }
    }
    let (mut out, mut stops, mut at) = (Vec::new(), Vec::new(), 0);
    walk(&body.chars().collect::<Vec<_>>(), &mut at, false, &mut out, &mut stops, indent, unit);
    (out.into_iter().collect(), stops)
}

#[cfg(test)]
mod tests {
    use super::{Buffer, Case, LineChange, Move};

    #[test]
    fn several_cursors_type_delete_and_undo_together() {
        let mut b = at("foo bar\nfoo baz\nfoo", 1, 1);
        b.add_next();
        assert_eq!(b.selected_text(), "foo");
        b.add_next();
        b.add_next();
        b.add_next();
        assert_eq!(b.carets().len(), 3, "the third time round there is nothing left to add");
        b.everywhere(|b| b.type_text("x", true));
        b.everywhere(|b| b.type_text("y", true));
        assert_eq!(b.to_disk(), "xy bar\nxy baz\nxy");
        b.everywhere(Buffer::backspace);
        assert_eq!(b.to_disk(), "x bar\nx baz\nx");
        b.undo();
        b.undo();
        b.undo();
        assert_eq!((b.to_disk().as_str(), b.dirty(), b.carets().len()), ("foo bar\nfoo baz\nfoo", false, 1));
        let mut b = at("ab\nc\nabc", 2, 2);
        b.add_line_caret(true);
        b.add_line_caret(true);
        b.everywhere(|b| b.replace(None, "!"));
        assert_eq!(b.to_disk(), "ab!\nc!\na!bc");
        b.add_caret(0);
        b.add_caret(0);
        assert!(b.one_caret() && !b.one_caret());
        let mut b = at("a a a", 0, 1);
        b.select_all_matches();
        assert_eq!(b.carets().len(), 3);
        b.everywhere(|b| b.go(Move::LineEnd, false));
        assert_eq!(b.carets().len(), 1, "cursors that meet become one");
    }

    #[test]
    fn brackets_and_quotes_close_wrap_and_are_typed_over() {
        let mut b = at("f", 1, 1);
        for c in ["(", "\"", "x", "\"", ")"] {
            b.type_text(c, true);
        }
        assert_eq!((b.to_disk().as_str(), b.cursor()), ("f(\"x\")", 6));
        let mut b = at("don", 3, 3);
        b.type_text("'", true);
        assert_eq!(b.to_disk(), "don'", "an apostrophe is not a quote");
        let mut b = at("ab c", 0, 2);
        b.type_text("[", true);
        assert_eq!((b.to_disk().as_str(), b.selected_text().as_str()), ("[ab] c", "ab"));
        let mut b = at("()x", 1, 1);
        b.backspace();
        assert_eq!(b.to_disk(), "x");
        let b = at("a(b[c]d)", 1, 1);
        assert_eq!(b.bracket_pair(), Some((1, 7)));
        assert_eq!(at("a(b[c]d)", 6, 6).bracket_pair(), Some((5, 3)));
        assert_eq!(at("(a", 0, 0).bracket_pair(), None);
    }

    #[test]
    fn whole_line_commands() {
        let run = |text: &str, from: usize, to: usize, op: fn(&mut Buffer)| {
            let mut b = at(text, from, to);
            op(&mut b);
            let out = b.to_disk();
            assert!(b.undo() && b.to_disk() == text);
            out
        };
        assert_eq!(run("a\nb", 0, 0, Buffer::duplicate_lines), "a\na\nb");
        assert_eq!(run("a\nb", 2, 2, Buffer::duplicate_lines), "a\nb\nb");
        assert_eq!(run("a\nb\nc", 2, 2, Buffer::delete_lines), "a\nc");
        assert_eq!(run("a\nb", 2, 2, Buffer::delete_lines), "a");
        assert_eq!(run("a\n  b\nc", 0, 0, Buffer::join_lines), "a b\nc");
        assert_eq!(run("c\nb\na\n", 0, 5, Buffer::sort_lines), "a\nb\nc\n");
        assert_eq!(run("ab cd", 1, 1, |b| b.change_case(Case::Upper)), "AB cd");
        let mut b = at("a  \n\tb\t", 1, 1);
        assert!(b.tidy(true, true) && !b.tidy(true, true));
        assert_eq!(b.to_disk(), "a\n\tb\n");
    }

    #[test]
    fn snippets_keep_the_indent_and_step_through_their_places() {
        let mut b = at("  fo", 4, 4);
        assert_eq!(b.prefix(), 2..4);
        b.insert_snippet(2..4, "for (${1:i} of ${2:list}) {\n\t$0\n}\\$ ${3|a,b|}");
        assert_eq!(b.to_disk(), "  for (i of list) {\n    \n  }$ a");
        assert_eq!(b.selected_text(), "i");
        b.replace(None, "item");
        assert!(b.next_stop());
        assert_eq!(b.selected_text(), "list");
        assert!(b.next_stop() && b.next_stop() && !b.next_stop());
        assert_eq!(b.place(b.cursor()), (1, 4));
        let mut b = at("alpha alpine beta\nal", 20, 20);
        assert_eq!(b.words_like("al", 9), ["alpha", "alpine"]);
        b.select(0, 0);
        assert!(!b.drop_stops());
    }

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

    #[test]
    fn one_key_puts_a_cursor_at_every_place() {
        let mut b = Buffer::new("foo bar\nfoo é foo\n");
        b.select(1, 1);
        b.select_all_matches();
        let mut starts: Vec<usize> = b.carets().iter().map(|(a, c)| *a.min(c)).collect();
        starts.sort();
        assert_eq!(starts, [0, 8, 14]);
    }

    #[test]
    fn formatting_leaves_the_cursor_at_the_same_text() {
        let mut b = Buffer::new("a\nb\nhere\n");
        b.select(5, 5);
        b.replace_many(&[(0..1, "one\ntwo\nthree".into())]);
        assert_eq!(b.rope.slice(b.cursor()..).to_string(), "ere\n");
        // All of it replaced at once: the line is the best guess.
        let mut b = Buffer::new("a\nb\nhere\n");
        b.select(5, 5);
        b.replace_many(&[(0..9, "a\nb\n  here\n".into())]);
        assert_eq!(b.place(b.cursor()).0, 2);
    }

    #[test]
    fn a_half_deleted_snippet_place_is_forgotten() {
        let mut b = Buffer::new("abcdefgh");
        b.stops = vec![4..6, 7..8];
        b.replace(Some(2..5), "");
        assert_eq!(b.stops, [4..5]);
    }

}
