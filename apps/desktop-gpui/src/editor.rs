//! The code editor pane for one open file: draws a `Buffer`, handles keyboard, mouse and IME, and has find and replace.
//! Only the lines on screen are shaped, so a long file costs the same as a short one.
use crate::buffer::{Buffer, Case, Move};
use crate::input::{self, InputColors, TextInput};
use crate::syntax::{self, Job, Kind, Lang, Spans};
use crate::theme::{Theme, alpha};
use crate::widgets::{MONO, bind, control, ghost};
use gpui::{
    App, Bounds, ClipboardItem, ContentMask, Context, CursorStyle, Element, ElementId, ElementInputHandler, Entity, EntityInputHandler,
    EventEmitter, FocusHandle, Focusable, GlobalElementId, HitboxBehavior, KeyBinding, LayoutId, MouseButton, MouseDownEvent,
    MouseMoveEvent, MouseUpEvent, Pixels, Point, Render, ScrollEvent, ShapedLine, SharedString, Style, TextRun, UTF16Selection,
    Window, actions, div, fill, point, prelude::*, px, relative, size,
};
use std::ops::Range;
use std::sync::mpsc::Sender;

actions!(
    editor,
    [
        Enter, Indent, Outdent, Undo, Redo, WordLeft, WordRight, SelectWordLeft, SelectWordRight, DeleteWordBack, DeleteWordForward,
        PageUp, PageDown, FileStart, FileEnd, SelectFileStart, SelectFileEnd, SelectHome, SelectEnd, Comment, LinesUp, LinesDown, Find,
        FindNext, FindPrevious, CloseFind, Cancel, AddNextMatch, SelectMatches, CaretAbove, CaretBelow, DuplicateLines, DeleteLines,
        JoinLines, SortLines, UpperCase, LowerCase, SelectLine, GoToBracket, Suggest, GoToDefinition, FindReferences, RenameSymbol, ShowHover, FormatFile, EditWithAgent, Fold, Unfold, FoldAll, UnfoldAll,
        AcceptWord
    ]
);

/// How every editor looks and behaves. Settings change it, and all open files follow.
#[derive(Clone, PartialEq)]
pub struct Config {
    pub size: f32,
    pub numbers: bool,
    pub guides: bool,
    pub pairs: bool,
    pub minimap: bool,
    pub current_line: bool,
    pub words: bool,
    pub blanks: bool,
}

impl gpui::Global for Config {}

impl Default for Config {
    fn default() -> Self {
        Self { size: 13., numbers: true, guides: true, pairs: true, minimap: true, current_line: true, words: true, blanks: false }
    }
}

fn config(cx: &App) -> Config {
    cx.try_global::<Config>().cloned().unwrap_or_default()
}

/// Height of one line for a text size.
fn row_of(size: f32) -> Pixels {
    px((size * 1.54).round())
}

const MINIMAP: f32 = 74.;
const TAB: usize = 4;
/// The suggestion list shows this many rows at once.
const POPUP_ROWS: usize = 8;
/// Longer lines are cut on screen (never in the file), because shaping a megabyte per frame would freeze the window.
const MAX_SHOWN: usize = 4000;
const MAX_FOUND: usize = 5000;

pub fn bindings() -> Vec<KeyBinding> {
    let here = Some("Editor");
    let mut keys = vec![
        KeyBinding::new("enter", Enter, here),
        KeyBinding::new("tab", Indent, here),
        KeyBinding::new("shift-tab", Outdent, here),
        bind("mod-z", Undo, here),
        bind("mod-shift-z", Redo, here),
        // Outside the editor Ctrl+Y answers an approval. In here it must never do that by surprise.
        bind("mod-y", Redo, here),
        KeyBinding::new("pageup", PageUp, here),
        KeyBinding::new("pagedown", PageDown, here),
        KeyBinding::new("shift-home", SelectHome, here),
        KeyBinding::new("shift-end", SelectEnd, here),
        bind("mod-/", Comment, here),
        KeyBinding::new("alt-up", LinesUp, here),
        KeyBinding::new("alt-down", LinesDown, here),
        bind("mod-f", Find, here),
        bind("mod-f", Find, Some("FindBar")),
        KeyBinding::new("f3", FindNext, here),
        KeyBinding::new("shift-f3", FindPrevious, here),
        KeyBinding::new("f3", FindNext, Some("FindBar")),
        KeyBinding::new("shift-f3", FindPrevious, Some("FindBar")),
        KeyBinding::new("escape", CloseFind, Some("FindBar")),
        KeyBinding::new("escape", Cancel, here),
        bind("mod-d", AddNextMatch, here),
        bind("mod-shift-l", SelectMatches, here),
        KeyBinding::new("shift-alt-down", DuplicateLines, here),
        bind("mod-shift-k", DeleteLines, here),
        bind("mod-shift-\\", GoToBracket, here),
        KeyBinding::new("ctrl-space", Suggest, here),
        KeyBinding::new("f12", GoToDefinition, here),
        KeyBinding::new("shift-f12", FindReferences, here),
        KeyBinding::new("f2", RenameSymbol, here),
        bind("mod-shift-[", Fold, here),
        bind("mod-shift-]", Unfold, here),
        bind("mod-shift-space", ShowHover, here),
        KeyBinding::new("shift-alt-f", FormatFile, here),
        bind("mod-i", EditWithAgent, here),
    ];
    if cfg!(target_os = "macos") {
        keys.extend([
            KeyBinding::new("alt-left", WordLeft, here),
            KeyBinding::new("alt-right", WordRight, here),
            KeyBinding::new("alt-shift-left", SelectWordLeft, here),
            KeyBinding::new("alt-shift-right", SelectWordRight, here),
            KeyBinding::new("alt-backspace", DeleteWordBack, here),
            KeyBinding::new("alt-delete", DeleteWordForward, here),
            KeyBinding::new("cmd-left", input::Home, here),
            KeyBinding::new("cmd-right", input::End, here),
            KeyBinding::new("cmd-shift-left", SelectHome, here),
            KeyBinding::new("cmd-shift-right", SelectEnd, here),
            KeyBinding::new("cmd-up", FileStart, here),
            KeyBinding::new("cmd-down", FileEnd, here),
            KeyBinding::new("cmd-shift-up", SelectFileStart, here),
            KeyBinding::new("cmd-shift-down", SelectFileEnd, here),
            KeyBinding::new("cmd-alt-up", CaretAbove, here),
            KeyBinding::new("cmd-alt-down", CaretBelow, here),
            KeyBinding::new("ctrl-j", JoinLines, here),
        ]);
    } else {
        keys.extend([
            KeyBinding::new("ctrl-left", WordLeft, here),
            KeyBinding::new("ctrl-right", WordRight, here),
            KeyBinding::new("ctrl-shift-left", SelectWordLeft, here),
            KeyBinding::new("ctrl-shift-right", SelectWordRight, here),
            KeyBinding::new("ctrl-backspace", DeleteWordBack, here),
            KeyBinding::new("ctrl-delete", DeleteWordForward, here),
            KeyBinding::new("ctrl-home", FileStart, here),
            KeyBinding::new("ctrl-end", FileEnd, here),
            KeyBinding::new("ctrl-shift-home", SelectFileStart, here),
            KeyBinding::new("ctrl-shift-end", SelectFileEnd, here),
            KeyBinding::new("ctrl-alt-up", CaretAbove, here),
            KeyBinding::new("ctrl-alt-down", CaretBelow, here),
        ]);
    }
    keys
}

/// The file and what the last contact with the disk said about it.
pub struct Editor {
    pub id: u64,
    pub path: String,
    pub lang: Lang,
    /// Version on disk this text started from. Empty for a file that does not exist yet.
    pub version: String,
    pub read_only: Option<String>,
    /// Someone else changed the file while it has unsaved edits here: the text and version on disk.
    pub newer: Option<(String, String)>,
    pub saving: Option<u64>,
    /// Close the tab as soon as the running save is confirmed.
    pub close_after: bool,
    pub buffer: Buffer,
    colours: Vec<Spans>,
    jobs: Sender<Job>,
    t: Theme,
    focus: FocusHandle,
    marked: Option<Range<usize>>,
    scroll: Point<Pixels>,
    /// Bring the cursor into view on the next frame.
    follow: bool,
    size: gpui::Size<Pixels>,
    laid: Option<Laid>,
    dragging: Option<Range<usize>>,
    find_open: bool,
    find: Entity<TextInput>,
    replace: Entity<TextInput>,
    found: Vec<Range<usize>>,
    /// The search and text version `found` belongs to.
    found_for: (String, u64),
    /// Lines that differ from the last commit.
    pub marks: Vec<Mark>,
    /// What the language server found.
    pub problems: Vec<Problem>,
    /// Grey text ahead of the cursor: where it belongs, for which text, and the text.
    ghost: Option<(usize, u64, String)>,
    popup: Option<Popup>,
    /// Snippets for this language.
    pub snippets: Vec<Snippet>,
    /// A note beside the text: the line it is about and what it says.
    note: Option<(usize, String)>,
    /// Where the pointer rests, to ask about that word after a moment.
    rest: Option<(usize, std::time::Instant)>,
    area: Bounds<Pixels>,
    /// Text the agent changed on request, until you keep or undo it.
    pub proposal: Option<Range<usize>>,
    /// Lines the agent added, and lines it removed something above. Counted from 0.
    pub agent_lines: Vec<Range<usize>>,
    pub agent_gone: Vec<usize>,
    /// Folded blocks: the line that stays and the last line hidden. Sorted, never one inside another.
    folds: Vec<(usize, usize)>,
    edits: u64,
}

#[derive(Clone, Copy, PartialEq, Debug)]
pub enum MarkKind {
    Added,
    Changed,
    Removed,
}

/// Lines counted from 1, both ends included.
#[derive(Clone, Copy, PartialEq, Debug)]
pub struct Mark {
    pub kind: MarkKind,
    pub from: usize,
    pub to: usize,
}

#[derive(Clone, PartialEq, Debug)]
pub struct Problem {
    /// (line, column in UTF-16 units), from zero.
    pub from: (usize, usize),
    pub to: (usize, usize),
    pub error: bool,
    pub text: String,
    pub source: String,
}

#[derive(Clone, PartialEq, Debug)]
pub struct Snippet {
    pub prefix: String,
    pub body: String,
    pub about: String,
}

/// One row of the suggestion list.
#[derive(Clone, PartialEq, Debug)]
pub struct Choice {
    pub label: String,
    pub kind: &'static str,
    pub detail: String,
    pub insert: String,
    pub snippet: bool,
}

struct Popup {
    all: Vec<Choice>,
    shown: Vec<Choice>,
    pick: usize,
    /// Enter only takes a suggestion you moved to. Otherwise it stays a line break.
    moved: bool,
}

/// The last painted lines, to turn a mouse position into a place in the text.
struct Laid {
    /// Which line each painted row shows. With folded blocks they are not next to each other.
    rows: Vec<usize>,
    gutter: Pixels,
    lines: Vec<ShapedLine>,
    origin: Point<Pixels>,
}

/// Something the window around the editor should know.
pub enum Tell {
    Edited,
    /// The keyboard came here.
    Focused,
    /// Wants suggestions from the language server for the cursor's place.
    Choices,
    Definition(usize),
    References(usize),
    Rename(usize),
    Hover(usize),
    Format,
    /// Ask the agent to change the selected code.
    Rewrite,
}
impl EventEmitter<Tell> for Editor {}

pub struct Opened {
    pub path: String,
    pub text: String,
    pub version: String,
    pub read_only: Option<String>,
}

/// Tabs become spaces up to the next stop, so columns line up.
fn shown(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut col = 0;
    for c in text.chars().take(MAX_SHOWN) {
        if c == '\t' {
            let pad = TAB - col % TAB;
            out.extend(std::iter::repeat_n(' ', pad));
            col += pad;
        } else {
            out.push(c);
            col += 1;
        }
    }
    out
}

/// Byte offset in the shown text for a char column of the real text.
fn shown_at(text: &str, col: usize) -> usize {
    let end = text.char_indices().nth(col).map(|(at, _)| at).unwrap_or(text.len());
    shown(&text[..end]).len()
}

fn colour(t: &Theme, kind: Kind) -> gpui::Rgba {
    match kind {
        Kind::Comment => t.syn_comment,
        Kind::Keyword => t.syn_keyword,
        Kind::Text => t.syn_string,
        Kind::Number => t.syn_number,
        Kind::Function => t.syn_function,
        Kind::Type => t.syn_type,
        Kind::Property => t.syn_property,
    }
}

impl Editor {
    pub fn new(id: u64, file: Opened, t: Theme, colors: InputColors, jobs: Sender<Job>, cx: &mut Context<Self>) -> Self {
        let field = |label: &'static str, cx: &mut Context<Self>| {
            cx.new(|cx| {
                let mut input = TextInput::new(label, cx);
                input.colors = colors;
                input
            })
        };
        let find = field("Find", cx);
        let replace = field("Replace with", cx);
        cx.observe(&find, |this, _, cx| this.search(cx)).detach();
        let this = Self {
            id,
            lang: syntax::lang_of(&file.path),
            path: file.path,
            version: file.version,
            read_only: file.read_only,
            newer: None,
            saving: None,
            close_after: false,
            buffer: Buffer::new(&file.text),
            colours: Vec::new(),
            jobs,
            t,
            focus: cx.focus_handle(),
            marked: None,
            scroll: Point::default(),
            follow: false,
            size: gpui::Size::default(),
            laid: None,
            dragging: None,
            find_open: false,
            find,
            replace,
            found: Vec::new(),
            found_for: (String::new(), 0),
            marks: Vec::new(),
            problems: Vec::new(),
            ghost: None,
            popup: None,
            snippets: Vec::new(),
            note: None,
            rest: None,
            area: Bounds::default(),
            proposal: None,
            agent_lines: Vec::new(),
            agent_gone: Vec::new(),
            folds: Vec::new(),
            edits: 0,
        };
        this.recolour();
        this
    }

    pub fn restyle(&mut self, t: Theme, colors: InputColors, cx: &mut Context<Self>) {
        self.t = t;
        for field in [&self.find, &self.replace] {
            field.update(cx, |input, cx| {
                input.colors = colors;
                cx.notify();
            });
        }
        cx.notify();
    }

    fn recolour(&self) {
        let _ = self.jobs.send(Job { editor: self.id, version: self.buffer.version(), lang: self.lang.name, text: self.buffer.rope.to_string() });
    }

    pub fn coloured(&mut self, version: u64, lines: Vec<Spans>, cx: &mut Context<Self>) {
        // An answer for older text would paint the wrong letters.
        if version == self.buffer.version() {
            self.colours = lines;
            cx.notify();
        }
    }

    /// Takes the text on disk, keeping the cursor on its line.
    pub fn reload(&mut self, text: &str, version: String, cx: &mut Context<Self>) {
        let (line, col) = self.buffer.place(self.buffer.cursor());
        self.buffer = Buffer::new(text);
        self.folds.clear();
        let at = self.buffer.at(line, col);
        self.buffer.select(at, at);
        self.version = version;
        self.newer = None;
        self.marked = None;
        self.colours.clear();
        self.found_for = (String::new(), 0);
        self.recolour();
        self.search(cx);
        cx.emit(Tell::Edited);
        cx.notify();
    }

    pub fn dirty(&self) -> bool {
        self.buffer.dirty()
    }

    pub fn place(&self) -> (usize, usize) {
        let (line, col) = self.buffer.place(self.buffer.cursor());
        (line + 1, col + 1)
    }

    pub fn go_to_line(&mut self, line: usize, cx: &mut Context<Self>) {
        let at = self.buffer.at(line.saturating_sub(1), 0);
        self.buffer.select(at, at);
        self.moved(cx);
    }

    fn moved(&mut self, cx: &mut Context<Self>) {
        self.follow = true;
        if !self.folds.is_empty() {
            let line = self.buffer.place(self.buffer.cursor()).0;
            self.folds.retain(|(from, to)| !(*from < line && line <= *to));
        }
        cx.notify();
    }

    /// Runs an edit, unless the file can only be read.
    fn change(&mut self, cx: &mut Context<Self>, edit: impl FnOnce(&mut Buffer)) {
        if self.read_only.is_some() {
            return;
        }
        self.marked = None;
        self.buffer.one_caret();
        edit(&mut self.buffer);
        self.after_change(cx);
    }

    /// How to indent when the file itself does not say.
    pub fn usual_unit(&mut self, unit: String) {
        if !(0..self.buffer.lines().min(500)).any(|line| self.buffer.line(line).starts_with([' ', '\t'])) {
            self.buffer.set_unit(unit);
        }
    }

    pub fn tidy(&mut self, trim: bool, last_break: bool, cx: &mut Context<Self>) {
        let mut changed = false;
        if self.read_only.is_none() {
            changed = self.buffer.tidy(trim, last_break);
        }
        if changed {
            self.after_change(cx);
        }
    }

    /// Like `change`, at every cursor.
    fn change_all(&mut self, cx: &mut Context<Self>, edit: impl Fn(&mut Buffer)) {
        if self.read_only.is_none() {
            self.marked = None;
            self.buffer.everywhere(edit);
            self.after_change(cx);
        }
    }

    fn row(&self, cx: &App) -> Pixels {
        row_of(config(cx).size)
    }

    // ---------- suggestions ----------

    /// How many edits this editor has seen. Tells a late answer from a fresh one.
    pub fn edits(&self) -> u64 {
        self.edits
    }

    /// The text around the cursor, when grey text would make sense here.
    pub fn wants_ghost(&self) -> Option<(String, String)> {
        let at = self.buffer.cursor();
        if self.read_only.is_some() || !self.buffer.selection().is_empty() || self.buffer.carets().len() > 1 || self.marked.is_some() || self.popup.as_ref().is_some_and(|popup| popup.moved) {
            return None;
        }
        let rope = &self.buffer.rope;
        // In the middle of a word a suggestion only gets in the way.
        if at < rope.len_chars() && rope.char(at).is_alphanumeric() {
            return None;
        }
        Some((rope.slice(at.saturating_sub(6000)..at).to_string(), rope.slice(at..(at + 2000).min(rope.len_chars())).to_string()))
    }

    pub fn show_ghost(&mut self, edits: u64, text: String, cx: &mut Context<Self>) {
        if edits == self.edits && !text.is_empty() && self.buffer.selection().is_empty() {
            self.ghost = Some((self.buffer.cursor(), edits, text));
            cx.notify();
        }
    }

    pub fn ghost(&self) -> Option<&str> {
        self.ghost.as_ref().filter(|(at, edits, _)| *at == self.buffer.cursor() && *edits == self.edits).map(|(_, _, text)| text.as_str())
    }

    fn take_ghost(&mut self, word: bool, cx: &mut Context<Self>) -> bool {
        let Some(text) = self.ghost().map(str::to_string) else { return false };
        let part = if word {
            let lead = text.chars().take_while(|c| c.is_whitespace()).count();
            let rest: String = text.chars().skip(lead).collect();
            let word = rest.chars().take_while(|c| c.is_alphanumeric() || *c == '_').count().max(1);
            text.chars().take(lead + word).collect::<String>()
        } else {
            text.clone()
        };
        let left = text[part.len()..].to_string();
        self.change(cx, |buffer| buffer.replace(None, &part));
        self.popup = None;
        if !left.is_empty() {
            self.ghost = Some((self.buffer.cursor(), self.edits, left));
        }
        true
    }

    /// Local suggestions: snippets first, then words of this file. The language server's arrive later.
    fn open_choices(&mut self, asked: bool, cx: &mut Context<Self>) {
        let range = self.buffer.prefix();
        let prefix = self.buffer.rope.slice(range).to_string();
        if (prefix.chars().count() < 2 && !asked) || self.buffer.carets().len() > 1 {
            self.popup = None;
            return;
        }
        let mut all: Vec<Choice> = self
            .snippets
            .iter()
            .filter(|snippet| asked || snippet.prefix.to_lowercase().starts_with(&prefix.to_lowercase()))
            .map(|snippet| Choice { label: snippet.prefix.clone(), kind: "snippet", detail: snippet.about.clone(), insert: snippet.body.clone(), snippet: true })
            .collect();
        if config(cx).words && (prefix.chars().count() > 2 || asked) {
            all.extend(self.buffer.words_like(&prefix, 30).into_iter().map(|word| Choice { insert: word.clone(), label: word, kind: "word", detail: String::new(), snippet: false }));
        }
        self.popup = Some(Popup { all, shown: Vec::new(), pick: 0, moved: false });
        self.narrow();
        cx.emit(Tell::Choices);
        cx.notify();
    }

    /// Choices from the language server come before words of the file.
    pub fn add_choices(&mut self, edits: u64, more: Vec<Choice>, cx: &mut Context<Self>) {
        let Some(popup) = self.popup.as_mut().filter(|popup| edits == self.edits && !popup.moved) else { return };
        let known: std::collections::HashSet<&str> = more.iter().map(|choice| choice.label.as_str()).collect();
        let old: Vec<Choice> = popup.all.iter().filter(|choice| choice.kind != "word" || !known.contains(choice.label.as_str())).cloned().collect();
        let (snippets, words): (Vec<_>, Vec<_>) = old.into_iter().partition(|choice| choice.kind == "snippet");
        popup.all = [snippets, more, words].concat();
        self.narrow();
        cx.notify();
    }

    fn narrow(&mut self) {
        let prefix = self.buffer.rope.slice(self.buffer.prefix()).to_string().to_lowercase();
        if let Some(popup) = &mut self.popup {
            popup.shown = popup.all.iter().filter(|choice| choice.label.to_lowercase().starts_with(&prefix) && choice.insert.to_lowercase() != prefix).take(100).cloned().collect();
            popup.pick = popup.pick.min(popup.shown.len().saturating_sub(1));
        }
    }

    fn popup_open(&self) -> bool {
        self.popup.as_ref().is_some_and(|popup| !popup.shown.is_empty())
    }

    fn step_choice(&mut self, down: bool, cx: &mut Context<Self>) -> bool {
        if !self.popup_open() {
            return false;
        }
        if let Some(popup) = &mut self.popup {
            let len = popup.shown.len();
            popup.pick = if down { (popup.pick + 1) % len } else { (popup.pick + len - 1) % len };
            popup.moved = true;
        }
        self.ghost = None;
        cx.notify();
        true
    }

    fn take_choice(&mut self, at: Option<usize>, cx: &mut Context<Self>) -> bool {
        let Some(choice) = self.popup.as_ref().and_then(|popup| popup.shown.get(at.unwrap_or(popup.pick))).cloned() else { return false };
        let range = self.buffer.prefix();
        self.change(cx, |buffer| if choice.snippet { buffer.insert_snippet(range, &choice.insert) } else { buffer.replace(Some(range), &choice.insert) });
        self.popup = None;
        true
    }

    fn tab(&mut self, cx: &mut Context<Self>) {
        // Moved to a suggestion: that one. Otherwise the grey text, then the list, then a snippet's next place.
        let picked = self.popup.as_ref().is_some_and(|popup| popup.moved);
        if (picked && self.take_choice(None, cx)) || self.take_ghost(false, cx) || self.take_choice(None, cx) {
            return;
        }
        if self.buffer.next_stop() {
            self.moved(cx);
            return;
        }
        self.change_all(cx, Buffer::indent);
    }

    /// Esc: closes the topmost thing. False when there was nothing to close.
    fn cancel(&mut self, cx: &mut Context<Self>) -> bool {
        let closed = self.popup.take().is_some_and(|popup| !popup.shown.is_empty()) || self.ghost.take().is_some() || self.note.take().is_some() || self.buffer.one_caret() || self.buffer.drop_stops();
        cx.notify();
        closed
    }

    pub fn show_note(&mut self, line: usize, text: String, cx: &mut Context<Self>) {
        self.note = (!text.trim().is_empty()).then_some((line, text));
        cx.notify();
    }

    /// The UTF-16 place of a char offset, which is how language servers count.
    pub fn server_place(&self, at: usize) -> (usize, usize) {
        let (line, col) = self.buffer.place(at);
        let start = self.buffer.rope.line_to_char(line);
        (line, self.buffer.rope.char_to_utf16_cu(start + col) - self.buffer.rope.char_to_utf16_cu(start))
    }

    pub fn from_server_place(&self, place: (usize, usize)) -> usize {
        let rope = &self.buffer.rope;
        if place.0 >= rope.len_lines() {
            return rope.len_chars();
        }
        let start = rope.line_to_char(place.0);
        let wanted = (rope.char_to_utf16_cu(start) + place.1).min(rope.len_utf16_cu());
        rope.utf16_cu_to_char(wanted).min(self.buffer.at(place.0, usize::MAX))
    }

    /// Applies a server's edits, such as formatting, as one step. Places count from the text it was sent.
    pub fn server_edits(&mut self, mut list: Vec<crate::lsp::ServerEdit>, cx: &mut Context<Self>) {
        list.sort_by_key(|(from, _, _)| std::cmp::Reverse(*from));
        let edits: Vec<(Range<usize>, String)> = list.into_iter().map(|(from, to, text)| (self.from_server_place(from)..self.from_server_place(to), text)).filter(|(range, _)| range.start <= range.end).collect();
        self.change(cx, |buffer| buffer.replace_many(&edits));
    }

    /// Changes the text and offers to keep or undo it.
    pub fn propose(&mut self, range: Range<usize>, text: &str, cx: &mut Context<Self>) {
        let start = range.start;
        self.change(cx, |buffer| buffer.replace(Some(range), text));
        let end = start + text.chars().count();
        self.buffer.select(start, end);
        self.proposal = Some(start..end);
        self.moved(cx);
    }

    pub fn settle_proposal(&mut self, keep: bool, cx: &mut Context<Self>) {
        if self.proposal.take().is_some() && !keep {
            self.change(cx, |buffer| {
                buffer.undo();
            });
        }
        cx.notify();
    }

    fn after_change(&mut self, cx: &mut Context<Self>) {
        self.edits += 1;
        self.note = None;
        self.rest = None;
        // Grey text you type along with stays; anything else no longer fits.
        self.ghost = None;
        self.proposal = None;
        for change in std::mem::take(&mut self.buffer.changes) {
            shift_folds(&mut self.folds, change.first, change.removed, change.added);
            syntax::follow(&mut self.colours, change);
        }
        let total = self.buffer.lines();
        self.folds.retain(|(_, to)| *to < total);
        self.recolour();
        self.search(cx);
        self.moved(cx);
        cx.emit(Tell::Edited);
    }

    fn go(&mut self, how: Move, select: bool, cx: &mut Context<Self>) {
        self.buffer.everywhere(|buffer| buffer.go(how, select));
        // Going up or down passes over folded lines.
        let step = match how {
            Move::Up(_) => Some(Move::Up(1)),
            Move::Down(_) => Some(Move::Down(1)),
            _ => None,
        };
        if let Some(step) = step.filter(|_| self.buffer.carets().len() == 1) {
            while self.hidden(self.buffer.place(self.buffer.cursor()).0) {
                let before = self.buffer.cursor();
                self.buffer.go(step, select);
                if self.buffer.cursor() == before {
                    break;
                }
            }
        }
        self.popup = None;
        self.note = None;
        self.ghost = None;
        self.moved(cx);
    }

    // ---------- folding ----------

    fn hidden(&self, line: usize) -> bool {
        self.folds.iter().any(|(from, to)| *from < line && line <= *to)
    }

    /// How many shown lines stand above this one.
    fn row_of_line(&self, line: usize) -> usize {
        line - self.folds.iter().map(|(from, to)| (line.min(*to)).saturating_sub(*from)).sum::<usize>()
    }

    fn line_at_row(&self, row: usize) -> usize {
        let mut line = row;
        for (from, to) in &self.folds {
            if line > *from {
                line += to - from;
            }
        }
        line
    }

    /// The last line of the block that starts here: everything after it that is indented deeper.
    fn block_end(&self, line: usize) -> Option<usize> {
        let depth = |line: usize| {
            let text = self.buffer.rope.line(line);
            let lead: usize = text.chars().take(400).take_while(|c| *c == ' ' || *c == '\t').map(|c| if c == '\t' { TAB } else { 1 }).sum();
            (!text.chars().all(char::is_whitespace)).then_some(lead)
        };
        let own = depth(line)?;
        let mut end = line;
        for next in line + 1..self.buffer.lines() {
            match depth(next) {
                Some(deep) if deep > own => end = next,
                Some(_) => break,
                None => {}
            }
        }
        (end > line).then_some(end)
    }

    /// Only looks at the next line with text, so it can be asked for every line on screen.
    fn starts_block(&self, line: usize) -> bool {
        let lead = |line: usize| shown(&self.buffer.line(line).chars().take_while(|c| c.is_whitespace()).collect::<String>()).len();
        let blank = |line: usize| self.buffer.line(line).trim().is_empty();
        !blank(line) && (line + 1..self.buffer.lines().min(line + 20)).find(|next| !blank(*next)).is_some_and(|next| lead(next) > lead(line))
    }

    fn fold(&mut self, line: usize) -> bool {
        let Some(end) = self.block_end(line) else { return false };
        self.folds.retain(|(from, _)| *from < line || *from > end);
        self.folds.push((line, end));
        self.folds.sort_unstable();
        let at = self.buffer.place(self.buffer.cursor()).0;
        if line < at && at <= end {
            let here = self.buffer.at(line, usize::MAX);
            self.buffer.select(here, here);
        }
        true
    }

    fn toggle_fold(&mut self, line: usize, cx: &mut Context<Self>) {
        let before = self.folds.len();
        self.folds.retain(|(from, _)| *from != line);
        if self.folds.len() == before {
            self.fold(line);
        }
        cx.notify();
    }

    /// Folds the block around the cursor.
    fn fold_here(&mut self, cx: &mut Context<Self>) {
        let here = self.buffer.place(self.buffer.cursor()).0;
        let around = (0..=here).rev().take(5000).find(|line| !self.hidden(*line) && self.block_end(*line).is_some_and(|end| end >= here) && !self.folds.iter().any(|(from, _)| from == line));
        if let Some(line) = around {
            self.fold(line);
        }
        cx.notify();
    }

    fn fold_all(&mut self, cx: &mut Context<Self>) {
        let mut line = 0;
        while line < self.buffer.lines() {
            line = if self.fold(line) { self.folds.iter().find(|(from, _)| *from == line).map_or(line, |(_, to)| *to) } else { line } + 1;
        }
        self.follow = true;
        cx.notify();
    }

    // ---------- the agent's changes ----------

    /// Puts other lines in place of some, as one step of undo.
    pub fn swap_lines(&mut self, lines: Range<usize>, with: &[String], cx: &mut Context<Self>) {
        let total = self.buffer.lines();
        let end = self.buffer.rope.len_chars();
        let mut text: String = with.iter().map(|line| format!("{line}\n")).collect();
        let mut from = if lines.start < total { self.buffer.at(lines.start, 0) } else { end };
        let to = if lines.end < total { self.buffer.at(lines.end, 0) } else { end };
        if to == end && self.buffer.rope.chars_at(end).prev().is_some_and(|c| c != '\n') {
            // The file has no line break at its end, and keeps it that way.
            text.pop();
            if text.is_empty() && with.is_empty() {
                from = from.saturating_sub(1);
            } else if from == end {
                text.insert(0, '\n');
            }
        }
        self.change(cx, |buffer| buffer.replace(Some(from..to), &text));
        self.go_to_line(lines.start + 1, cx);
    }

    fn page(&self, cx: &App) -> usize {
        ((self.size.height / self.row(cx)) as usize).saturating_sub(2).max(1)
    }

    // ---------- find ----------

    pub fn open_find(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.find_open = true;
        let picked = self.buffer.selected_text();
        if !picked.is_empty() && !picked.contains('\n') {
            self.find.update(cx, |input, cx| input.set_text(&picked, cx));
        }
        window.focus(&self.find.focus_handle(cx), cx);
        self.search(cx);
        cx.notify();
    }

    fn close_find(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.find_open = false;
        self.found.clear();
        self.found_for = (String::new(), 0);
        window.focus(&self.focus, cx);
        cx.notify();
    }

    fn search(&mut self, cx: &mut Context<Self>) {
        let wanted = if self.find_open { self.find.read(cx).text().to_string() } else { String::new() };
        let key = (wanted, self.buffer.version());
        if key != self.found_for {
            self.found = self.buffer.find(&key.0, MAX_FOUND);
            self.found_for = key;
            cx.notify();
        }
    }

    fn jump(&mut self, forward: bool, cx: &mut Context<Self>) {
        let here = self.buffer.selection();
        let next = if forward {
            self.found.iter().find(|range| range.start >= here.end).or(self.found.first())
        } else {
            self.found.iter().rev().find(|range| range.end <= here.start).or(self.found.last())
        };
        if let Some(range) = next.cloned() {
            self.buffer.select(range.start, range.end);
            self.moved(cx);
        }
    }

    fn replace_one(&mut self, cx: &mut Context<Self>) {
        let here = self.buffer.selection();
        if self.found.contains(&here) {
            let with = self.replace.read(cx).text().to_string();
            self.change(cx, |buffer| buffer.replace(Some(here), &with));
        }
        self.jump(true, cx);
    }

    fn replace_all(&mut self, cx: &mut Context<Self>) {
        let (what, with) = (self.find.read(cx).text().to_string(), self.replace.read(cx).text().to_string());
        self.change(cx, |buffer| {
            buffer.replace_all(&what, &with);
        });
    }

    // ---------- mouse ----------

    fn at_point(&self, at: Point<Pixels>, cx: &App) -> usize {
        let Some(laid) = &self.laid else { return 0 };
        let row = ((at.y - laid.origin.y) / self.row(cx)).floor();
        let index = (row.max(0.0) as usize).min(laid.lines.len().saturating_sub(1));
        let Some(line) = laid.rows.get(index).copied() else { return self.buffer.cursor() };
        let Some(shape) = laid.lines.get(index) else { return self.buffer.cursor() };
        let byte = shape.closest_index_for_x(at.x - laid.origin.x);
        let text = self.buffer.line(line);
        // Walk the real text until its shown width reaches the byte that was hit.
        let (mut col, mut width) = (0, 0);
        for c in text.chars().take(MAX_SHOWN) {
            let tab = shown(&text[..text.char_indices().nth(col).map_or(text.len(), |(at, _)| at)]).chars().count();
            let next = width + if c == '\t' { TAB - tab % TAB } else { c.len_utf8() };
            if next > byte {
                break;
            }
            (col, width) = (col + 1, next);
        }
        self.buffer.at(line, col)
    }

    fn press(&mut self, event: &MouseDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        window.focus(&self.focus, cx);
        self.marked = None;
        self.popup = None;
        self.note = None;
        self.ghost = None;
        cx.emit(Tell::Focused);
        if config(cx).minimap && event.position.x > self.area.right() - px(MINIMAP) {
            self.jump_minimap(event.position.y, cx);
            return;
        }
        let at = self.at_point(event.position, cx);
        if self.laid.as_ref().is_some_and(|laid| event.position.x < self.area.left() + laid.gutter - px(4.) && event.position.x > self.area.left() + laid.gutter - px(18.)) {
            self.toggle_fold(self.buffer.place(at).0, cx);
            return;
        }
        if event.modifiers.secondary(cx) {
            self.buffer.select(at, at);
            cx.emit(Tell::Definition(at));
            cx.notify();
            return;
        }
        if event.modifiers.alt && event.click_count == 1 {
            self.buffer.add_caret(at);
            cx.notify();
            return;
        }
        let range = match event.click_count {
            1 => at..at,
            2 => self.buffer.word_at(at),
            _ => {
                let (line, _) = self.buffer.place(at);
                let end = if line + 1 < self.buffer.lines() { self.buffer.at(line + 1, 0) } else { self.buffer.rope.len_chars() };
                self.buffer.at(line, 0)..end
            }
        };
        let anchor = if event.modifiers.shift {
            let picked = self.buffer.selection();
            if self.buffer.cursor() == picked.end { picked.start } else { picked.end }
        } else {
            range.start
        };
        self.buffer.select(anchor, range.end);
        self.dragging = Some(anchor..range.end.max(anchor));
        cx.notify();
    }

    fn jump_minimap(&mut self, y: Pixels, cx: &mut Context<Self>) {
        let total = self.buffer.lines();
        let (scale, from) = minimap(self.area.size.height, total, self.scroll.y / self.row(cx));
        let line = self.row_of_line((from + ((y - self.area.top()) / px(scale)).max(0.)) as usize) as f32;
        self.scroll.y = (self.row(cx) * line - self.size.height / 2.).max(px(0.));
        self.follow = false;
        cx.notify();
    }

    fn drag(&mut self, event: &MouseMoveEvent, _: &mut Window, cx: &mut Context<Self>) {
        if event.pressed_button.is_none() && self.dragging.is_none() {
            self.point_at(event.position, cx);
            return;
        }
        let Some(first) = self.dragging.clone() else { return };
        if event.pressed_button != Some(MouseButton::Left) {
            self.dragging = None;
            return;
        }
        let at = self.at_point(event.position, cx);
        if at < first.start { self.buffer.select(first.end, at) } else { self.buffer.select(first.start, at.max(first.end)) }
        self.moved(cx);
    }

    /// The pointer moved: show the problem under it, or remember the word to ask about.
    fn point_at(&mut self, at: Point<Pixels>, cx: &mut Context<Self>) {
        let inside = self.laid.as_ref().is_some_and(|laid| {
            let index = ((at.y - laid.origin.y) / self.row(cx)).floor();
            index >= 0. && laid.lines.get(index as usize).is_some_and(|line| at.x >= laid.origin.x && at.x <= laid.origin.x + line.width())
        });
        if !inside {
            self.rest = None;
            return;
        }
        let here = self.at_point(at, cx);
        let word = self.buffer.word_at(here).start;
        if self.rest.is_some_and(|(known, _)| known == word) {
            return;
        }
        self.rest = Some((word, std::time::Instant::now()));
        let line = self.buffer.place(here).0;
        let place = self.server_place(here);
        let found: Vec<String> = self.problems.iter().filter(|problem| problem.from <= place && place <= problem.to).map(|problem| if problem.source.is_empty() { problem.text.clone() } else { format!("{} ({})", problem.text, problem.source) }).collect();
        if found.is_empty() {
            if self.note.take().is_some() {
                cx.notify();
            }
        } else {
            self.show_note(line, found.join("\n"), cx);
        }
    }

    /// Called now and then: the pointer has rested on a word long enough to ask what it is.
    pub fn rested(&mut self, cx: &mut Context<Self>) {
        if let Some((at, since)) = self.rest
            && self.note.is_none()
            && since.elapsed() > std::time::Duration::from_millis(500)
            && since.elapsed() < std::time::Duration::from_millis(1500)
        {
            // Asked once: the clock moves out of the window above.
            self.rest = Some((at, since - std::time::Duration::from_secs(2)));
            cx.emit(Tell::Hover(at));
        }
    }

    fn wheel(&mut self, event: &ScrollEvent, _: &mut Window, cx: &mut Context<Self>) {
        let mut delta = event.delta.pixel_delta(self.row(cx));
        if event.modifiers.shift && delta.x == px(0.) {
            delta = point(delta.y, px(0.));
        }
        self.scroll -= delta;
        self.follow = false;
        cx.stop_propagation();
        cx.notify();
    }

    fn copy(&mut self, cut: bool, cx: &mut Context<Self>) {
        // With nothing selected the whole line is taken, as in other editors.
        if self.buffer.selection().is_empty() {
            let (line, _) = self.buffer.place(self.buffer.cursor());
            let end = if line + 1 < self.buffer.lines() { self.buffer.at(line + 1, 0) } else { self.buffer.rope.len_chars() };
            let start = self.buffer.at(line, 0);
            let text = self.buffer.rope.slice(start..end).to_string();
            cx.write_to_clipboard(ClipboardItem::new_string(text));
            if cut {
                self.change(cx, |buffer| buffer.replace(Some(start..end), ""));
            }
            return;
        }
        cx.write_to_clipboard(ClipboardItem::new_string(self.buffer.selected_text()));
        if cut {
            self.change(cx, |buffer| buffer.replace(None, ""));
        }
    }

    fn from_utf16(&self, range: &Range<usize>) -> Range<usize> {
        let end = self.buffer.rope.len_utf16_cu();
        self.buffer.rope.utf16_cu_to_char(range.start.min(end))..self.buffer.rope.utf16_cu_to_char(range.end.min(end))
    }

    fn to_utf16(&self, range: &Range<usize>) -> Range<usize> {
        self.buffer.rope.char_to_utf16_cu(range.start)..self.buffer.rope.char_to_utf16_cu(range.end)
    }

    fn find_bar(&self, t: &Theme, cx: &mut Context<Self>) -> impl IntoElement {
        let wanted = self.find.read(cx).text().to_string();
        let here = self.buffer.selection();
        let count = match (wanted.is_empty(), self.found.len()) {
            (true, _) => String::new(),
            (_, 0) => "No matches".into(),
            (_, n) => match self.found.iter().position(|range| *range == here) {
                Some(at) => format!("{} of {n}", at + 1),
                None if n == MAX_FOUND => format!("first {n}"),
                None => format!("{n} found"),
            },
        };
        let boxed = |field: &Entity<TextInput>| div().w(px(220.)).rounded(px(crate::widgets::R_SMALL)).border_1().border_color(t.line).overflow_hidden().child(field.clone());
        div()
            .key_context("FindBar")
            .flex()
            .flex_wrap()
            .items_center()
            .gap(px(8.))
            .px(px(12.))
            .py(px(6.))
            .bg(t.bg_soft)
            .border_b_1()
            .border_color(t.line)
            .on_action(cx.listener(|this, _: &crate::Submit, window, cx| {
                if this.replace.focus_handle(cx).is_focused(window) { this.replace_one(cx) } else { this.jump(true, cx) }
            }))
            .on_action(cx.listener(|this, _: &FindNext, _, cx| this.jump(true, cx)))
            .on_action(cx.listener(|this, _: &FindPrevious, _, cx| this.jump(false, cx)))
            .on_action(cx.listener(|this, _: &Find, window, cx| this.open_find(window, cx)))
            .on_action(cx.listener(|this, _: &CloseFind, window, cx| this.close_find(window, cx)))
            .child(boxed(&self.find))
            .child(div().id("find-count").min_w(px(76.)).text_size(px(12.)).text_color(t.muted).role(gpui::Role::Status).child(count))
            .child(ghost(t, "find-previous", "Previous").on_click(cx.listener(|this, _, _, cx| this.jump(false, cx))))
            .child(ghost(t, "find-next", "Next").on_click(cx.listener(|this, _, _, cx| this.jump(true, cx))))
            .when(self.read_only.is_none(), |el| {
                el.child(boxed(&self.replace))
                    .child(ghost(t, "replace-one", "Replace").on_click(cx.listener(|this, _, _, cx| this.replace_one(cx))))
                    .child(ghost(t, "replace-all", "Replace all").on_click(cx.listener(|this, _, _, cx| this.replace_all(cx))))
            })
            .child(div().flex_1())
            .child(control(t, "find-close", "Close find").px(px(6.)).child("Close").on_click(cx.listener(|this, _, window, cx| this.close_find(window, cx))))
    }
}

impl EntityInputHandler for Editor {
    fn text_for_range(&mut self, range: Range<usize>, actual: &mut Option<Range<usize>>, _: &mut Window, _: &mut Context<Self>) -> Option<String> {
        let range = self.from_utf16(&range);
        actual.replace(self.to_utf16(&range));
        Some(self.buffer.rope.slice(range).to_string())
    }

    fn selected_text_range(&mut self, _: bool, _: &mut Window, _: &mut Context<Self>) -> Option<UTF16Selection> {
        let range = self.buffer.selection();
        Some(UTF16Selection { range: self.to_utf16(&range), reversed: self.buffer.cursor() == range.start && !range.is_empty() })
    }

    fn set_selected_text_range(&mut self, range: Range<usize>, _: &mut Window, cx: &mut Context<Self>) {
        let range = self.from_utf16(&range);
        self.buffer.select(range.start, range.end);
        self.moved(cx);
    }

    fn text_length_utf16(&mut self, _: &mut Window, _: &mut Context<Self>) -> Option<usize> {
        Some(self.buffer.rope.len_utf16_cu())
    }

    fn marked_text_range(&self, _: &mut Window, _: &mut Context<Self>) -> Option<Range<usize>> {
        self.marked.as_ref().map(|range| self.to_utf16(range))
    }

    fn unmark_text(&mut self, _: &mut Window, cx: &mut Context<Self>) {
        self.marked = None;
        cx.notify();
    }

    fn replace_text_in_range(&mut self, range: Option<Range<usize>>, text: &str, _: &mut Window, cx: &mut Context<Self>) {
        let range = range.map(|range| self.from_utf16(&range)).or(self.marked.clone());
        if range.is_some() {
            self.change(cx, |buffer| buffer.replace(range, text));
            return;
        }
        // Typing the next letters of the grey text keeps the rest of it on screen.
        let rest = self.ghost().and_then(|ghost| ghost.strip_prefix(text)).filter(|rest| !rest.is_empty()).map(str::to_string);
        let pairs = config(cx).pairs;
        self.change_all(cx, |buffer| buffer.type_text(text, pairs));
        if let Some(rest) = rest {
            self.ghost = Some((self.buffer.cursor(), self.edits, rest));
        }
        if self.read_only.is_none() && text.chars().count() == 1 {
            let c = text.chars().next().unwrap_or(' ');
            if c.is_alphanumeric() || c == '_' {
                match &self.popup {
                    Some(_) if self.buffer.prefix().len() > 2 => self.narrow(),
                    _ => self.open_choices(false, cx),
                }
            } else {
                self.popup = None;
                if matches!(c, '.' | ':' | '>') {
                    self.popup = Some(Popup { all: Vec::new(), shown: Vec::new(), pick: 0, moved: false });
                    cx.emit(Tell::Choices);
                }
            }
        }
    }

    fn replace_and_mark_text_in_range(&mut self, range: Option<Range<usize>>, text: &str, selected: Option<Range<usize>>, _: &mut Window, cx: &mut Context<Self>) {
        if self.read_only.is_some() {
            return;
        }
        let range = range.map(|range| self.from_utf16(&range)).or(self.marked.clone()).unwrap_or(self.buffer.selection());
        let start = range.start;
        self.buffer.replace(Some(range), text);
        self.marked = (!text.is_empty()).then(|| start..start + text.chars().count());
        if let Some(selected) = selected {
            let base = self.buffer.rope.char_to_utf16_cu(start);
            let picked = self.from_utf16(&(base + selected.start..base + selected.end));
            self.buffer.select(picked.start, picked.end);
        }
        self.after_change(cx);
    }

    fn bounds_for_range(&mut self, range: Range<usize>, _: Bounds<Pixels>, _: &mut Window, cx: &mut Context<Self>) -> Option<Bounds<Pixels>> {
        let laid = self.laid.as_ref()?;
        let (line, col) = self.buffer.place(self.from_utf16(&range).start);
        let row = laid.rows.binary_search(&line).ok()?;
        let x = laid.lines.get(row)?.x_for_index(shown_at(&self.buffer.line(line), col));
        let high = self.row(cx);
        Some(Bounds::new(laid.origin + point(x, high * row as f32), size(px(1.), high)))
    }

    fn character_index_for_point(&mut self, at: Point<Pixels>, _: &mut Window, cx: &mut Context<Self>) -> Option<usize> {
        self.laid.as_ref()?;
        let at = self.at_point(at, cx);
        Some(self.buffer.rope.char_to_utf16_cu(at))
    }
}

impl Focusable for Editor {
    fn focus_handle(&self, _: &App) -> FocusHandle {
        self.focus.clone()
    }
}

struct Code {
    editor: Entity<Editor>,
}

struct Painted {
    laid: Laid,
    numbers: Vec<ShapedLine>,
    quads: Vec<gpui::PaintQuad>,
    cursors: Vec<gpui::PaintQuad>,
    /// Drawn over the text: marks beside the numbers, problem lines, the overview.
    over: Vec<gpui::PaintQuad>,
    /// Lines of grey text below the cursor's line, with their place.
    ghosts: Vec<(Point<Pixels>, ShapedLine)>,
    /// Small signs drawn over the text and the gutter.
    glyphs: Vec<(Point<Pixels>, ShapedLine)>,
    gutter: Pixels,
    text_right: Pixels,
    hitbox: gpui::Hitbox,
}

impl Element for Code {
    type RequestLayoutState = ();
    type PrepaintState = Painted;

    fn id(&self) -> Option<ElementId> {
        None
    }

    fn source_location(&self) -> Option<&'static core::panic::Location<'static>> {
        None
    }

    fn request_layout(&mut self, _: Option<&GlobalElementId>, _: Option<&gpui::InspectorElementId>, window: &mut Window, cx: &mut App) -> (LayoutId, ()) {
        let mut style = Style::default();
        style.size.width = relative(1.).into();
        style.size.height = relative(1.).into();
        (window.request_layout(style, [], cx), ())
    }

    fn prepaint(&mut self, _: Option<&GlobalElementId>, _: Option<&gpui::InspectorElementId>, bounds: Bounds<Pixels>, _: &mut (), window: &mut Window, cx: &mut App) -> Painted {
        let hitbox = window.insert_hitbox(bounds, HitboxBehavior::Normal);
        let style = window.text_style();
        let font = style.font();
        let font_size = style.font_size.to_pixels(window.rem_size());
        let settings = config(cx);
        let row = row_of(settings.size);
        let editor = self.editor.read(cx);
        let t = editor.t;
        let run = |len: usize, color: gpui::Rgba| TextRun { len, font: font.clone(), color: color.into(), background_color: None, underline: None, strikethrough: None };
        let shape = |text: &str, runs: &[TextRun]| window.text_system().shape_line(SharedString::from(text.to_string()), font_size, runs, None);

        let buffer = &editor.buffer;
        let total = buffer.lines();
        let digits = total.to_string().len().max(3);
        let zero = shape("0", &[run(1, t.muted)]).width();
        let gutter = if settings.numbers { zero * (digits as f32 + 3.0) } else { zero * 2. };
        let map = if settings.minimap && bounds.size.width > px(420.) { px(MINIMAP) } else { px(0.) };
        let width = bounds.size.width - gutter - map;
        let ghost = editor.ghost().map(str::to_string);
        let (at_line, at_col) = buffer.place(buffer.cursor());

        // Keep the last line reachable at the top half of the pane, like other editors.
        let rows = editor.row_of_line(total);
        let deepest = (row * rows as f32 - bounds.size.height + row * 4.0).max(px(0.));
        let mut scroll = editor.scroll;
        if editor.follow {
            let top = row * editor.row_of_line(at_line) as f32;
            scroll.y = scroll.y.min(top).max(top + row * 2.0 - bounds.size.height);
        }
        scroll.y = scroll.y.min(deepest).max(px(0.));
        let first_row = (scroll.y / row).floor() as usize;
        let view: Vec<usize> = (first_row..(first_row + (bounds.size.height / row).ceil() as usize + 1).min(rows)).map(|row| editor.line_at_row(row)).collect();
        let first = view.first().copied().unwrap_or(0);
        let last = view.last().map_or(first, |line| line + 1);
        // Which painted row a line is on, when it is on screen.
        let on = |line: usize| view.binary_search(&line).ok();

        let mut widest = px(0.);
        let mut lines = Vec::with_capacity(view.len());
        let mut numbers = Vec::with_capacity(lines.capacity());
        let texts: Vec<String> = view.iter().map(|line| buffer.line(*line)).collect();
        for (index, text) in texts.iter().enumerate() {
            let line = view[index];
            let display = shown(text);
            let mut runs: Vec<TextRun> = Vec::new();
            let mut done = 0;
            if let Some(spans) = editor.colours.get(line) {
                let expand = |byte: usize| if text.contains('\t') || text.len() > MAX_SHOWN { shown(&text[..byte]).len() } else { byte };
                for (from, to, kind) in spans {
                    // Colours can lag behind the text by a moment. Anything that no longer fits is skipped.
                    if *to > text.len() || !text.is_char_boundary(*from) || !text.is_char_boundary(*to) {
                        break;
                    }
                    let (from, to) = (expand(*from).max(done), expand(*to).min(display.len()));
                    if to <= from {
                        continue;
                    }
                    if from > done {
                        runs.push(run(from - done, t.text));
                    }
                    runs.push(run(to - from, colour(&t, *kind)));
                    done = to;
                }
            }
            if done < display.len() {
                runs.push(run(display.len() - done, t.text));
            }
            let mut display = display;
            // Grey text sits in the line itself, so what follows the cursor moves aside.
            if let Some(first_line) = ghost.as_ref().filter(|_| line == at_line).map(|ghost| shown(ghost.split('\n').next().unwrap_or(""))) {
                let at = shown_at(text, at_col);
                let (mut split, mut passed) = (Vec::new(), 0);
                for mut part in runs {
                    if passed < at && passed + part.len > at {
                        let mut tail = part.clone();
                        tail.len = passed + part.len - at;
                        part.len = at - passed;
                        passed = at;
                        split.push(part);
                        split.push(tail);
                        continue;
                    }
                    passed += part.len;
                    split.push(part);
                }
                let mut before = 0;
                let slot = split.iter().position(|part| {
                    let here = before == at;
                    before += part.len;
                    here
                });
                if !first_line.is_empty() {
                    split.insert(slot.unwrap_or(split.len()), run(first_line.len(), alpha(t.muted, 0.75)));
                }
                display.insert_str(at, &first_line);
                runs = split;
            }
            let shaped = shape(&display, &runs);
            widest = widest.max(shaped.width());
            lines.push(shaped);
            let number = (line + 1).to_string();
            numbers.push(shape(&number, &[run(number.len(), if line == at_line { t.text } else { t.muted })]));
        }

        let x_of = |line: usize, col: usize| -> Pixels {
            let index = on(line).unwrap_or(0);
            lines[index].x_for_index(shown_at(&texts[index], col))
        };
        if editor.follow && on(at_line).is_some() {
            let x = x_of(at_line, at_col);
            scroll.x = scroll.x.min(x).max(x + px(24.) - width);
        }
        scroll.x = scroll.x.min((widest + px(40.) - width).max(px(0.))).max(px(0.));
        let origin = point(bounds.left() + gutter - scroll.x, bounds.top() + row * first_row as f32 - scroll.y);

        let mut quads = Vec::new();
        let y_of = |line: usize| origin.y + row * on(line).unwrap_or(0) as f32;
        if settings.current_line && on(at_line).is_some() && buffer.selection().is_empty() {
            quads.push(fill(Bounds::new(point(bounds.left(), y_of(at_line)), size(bounds.size.width, row)), alpha(t.panel_2, 0.45)));
        }
        let mut mark = |range: &Range<usize>, color: gpui::Rgba, whole: bool| {
            let (from, to) = (buffer.place(range.start), buffer.place(range.end));
            for line in from.0.max(first)..(to.0 + 1).min(last) {
                let Some(here) = on(line) else { continue };
                let left = if line == from.0 { x_of(line, from.1) } else { px(0.) };
                // A selected line break shows as a small block at the end.
                let right = if line == to.0 { x_of(line, to.1) } else { lines[here].width() + if whole { zero } else { px(0.) } };
                quads.push(fill(Bounds::new(point(origin.x + left, y_of(line)), size((right - left).max(px(0.)), row)), color));
            }
        };
        if editor.find_open {
            let from = buffer.rope.line_to_char(first.min(total - 1));
            for range in editor.found.iter().skip_while(|range| range.end < from).take_while(|range| buffer.rope.char_to_line(range.start) < last) {
                mark(range, alpha(t.syn_number, 0.3), false);
            }
        }
        for block in &editor.agent_lines {
            for line in block.start.max(first)..block.end.min(last) {
                if on(line).is_some() {
                    quads.push(fill(Bounds::new(point(bounds.left(), y_of(line)), size(bounds.size.width, row)), alpha(t.ok, 0.12)));
                }
            }
        }
        for line in editor.agent_gone.iter().filter(|line| on(**line).is_some()) {
            quads.push(fill(Bounds::new(point(bounds.left(), y_of(*line)), size(bounds.size.width, px(2.))), t.danger));
        }
        let mut mark = |range: &Range<usize>, color: gpui::Rgba, whole: bool| {
            let (from, to) = (buffer.place(range.start), buffer.place(range.end));
            for line in from.0.max(first)..(to.0 + 1).min(last) {
                let Some(here) = on(line) else { continue };
                let left = if line == from.0 { x_of(line, from.1) } else { px(0.) };
                // A selected line break shows as a small block at the end.
                let right = if line == to.0 { x_of(line, to.1) } else { lines[here].width() + if whole { zero } else { px(0.) } };
                quads.push(fill(Bounds::new(point(origin.x + left, y_of(line)), size((right - left).max(px(0.)), row)), color));
            }
        };
        if let Some(range) = &editor.proposal {
            mark(range, alpha(t.ok, 0.14), true);
        }
        for (anchor, cursor) in buffer.carets() {
            if anchor != cursor {
                mark(&(anchor.min(cursor)..anchor.max(cursor)), alpha(t.accent, 0.3), true);
            }
        }
        if let Some((one, two)) = buffer.bracket_pair() {
            for at in [one, two] {
                mark(&(at..at + 1), alpha(t.accent, 0.28), false);
            }
        }
        if settings.guides {
            let unit = shown(buffer.unit()).len().max(1);
            let mut depth = 0;
            for (index, text) in texts.iter().enumerate() {
                // An empty line continues the guides of the line above it.
                if !text.trim().is_empty() {
                    let lead: String = text.chars().take_while(|c| c.is_whitespace()).collect();
                    depth = shown(&lead).len().saturating_sub(1) / unit;
                }
                for level in 1..=depth {
                    let x = origin.x + zero * (level * unit) as f32;
                    quads.push(fill(Bounds::new(point(x, origin.y + row * index as f32), size(px(1.), row)), alpha(t.line, 0.8)));
                }
            }
        }
        if settings.blanks {
            for (index, text) in texts.iter().enumerate() {
                let mut col = 0;
                for c in text.chars().take(400) {
                    if c == ' ' || c == '\t' {
                        let x = lines[index].x_for_index(shown_at(text, col)) + zero * 0.4;
                        quads.push(fill(Bounds::new(point(origin.x + x, origin.y + row * index as f32 + row * 0.5), size(px(1.5), px(1.5))), alpha(t.muted, 0.6)));
                    }
                    col += 1;
                }
            }
        }
        // Arrows beside blocks that fold, and dots where one is folded.
        let mut glyphs = Vec::new();
        for (index, line) in view.iter().enumerate() {
            let folded = editor.folds.iter().any(|(from, _)| from == line);
            if folded || editor.starts_block(*line) {
                let (arrow, y) = (if folded { "\u{203a}" } else { "\u{2304}" }, origin.y + row * index as f32);
                glyphs.push((point(bounds.left() + gutter - px(14.), y), shape(arrow, &[run(arrow.len(), if folded { t.accent } else { alpha(t.muted, 0.7) })])));
                if folded {
                    let x = origin.x + lines[index].width() + zero;
                    quads.push(fill(Bounds::new(point(x, y + row * 0.2), size(zero * 3. + px(6.), row * 0.6)), t.panel_2));
                    glyphs.push((point(x + px(3.), y), shape("...", &[run(3, t.muted)])));
                }
            }
        }
        let mut cursors = Vec::new();
        for (_, at) in buffer.carets() {
            let (line, col) = buffer.place(at);
            if on(line).is_some() {
                cursors.push(fill(Bounds::new(point(origin.x + x_of(line, col), y_of(line)), size(px(2.), row)), t.accent));
            }
        }
        let mut over = Vec::new();
        let mark_color = |kind: MarkKind| match kind {
            MarkKind::Added => t.ok,
            MarkKind::Changed => t.syn_function,
            MarkKind::Removed => t.danger,
        };
        for known in &editor.marks {
            for line in known.from.saturating_sub(1).max(first)..known.to.min(last).max(known.from.saturating_sub(1).max(first)) {
                if on(line).is_none() {
                    continue;
                }
                let thin = known.kind == MarkKind::Removed;
                let y = y_of(line) + if thin { row - px(2.) } else { px(0.) };
                over.push(fill(Bounds::new(point(bounds.left() + px(1.), y), size(if thin { px(9.) } else { px(3.) }, if thin { px(3.) } else { row })), mark_color(known.kind)));
            }
        }
        for problem in &editor.problems {
            let (from, to) = (buffer.place(editor.from_server_place(problem.from)), buffer.place(editor.from_server_place(problem.to)));
            let color = if problem.error { t.danger } else { t.syn_number };
            for line in from.0.max(first)..(to.0 + 1).min(last) {
                let Some(here) = on(line) else { continue };
                let left = if line == from.0 { x_of(line, from.1) } else { px(0.) };
                let right = if line == to.0 { x_of(line, to.1) } else { lines[here].width() };
                over.push(fill(Bounds::new(point(origin.x + left, y_of(line) + row - px(2.)), size((right - left).max(zero), px(1.5))), color));
            }
        }
        let mut ghosts = Vec::new();
        if let Some(ghost) = &ghost
            && on(at_line).is_some()
        {
            for (index, text) in ghost.split('\n').enumerate().skip(1) {
                let text = shown(text);
                let line = shape(&text, &[run(text.len(), alpha(t.muted, 0.75))].into_iter().filter(|run| run.len > 0).collect::<Vec<_>>());
                ghosts.push((point(origin.x, y_of(at_line) + row * index as f32), line));
            }
        }
        let top = if editor.folds.is_empty() { scroll.y / row } else { first as f32 };
        if map > px(0.) {
            let (scale, from) = minimap(bounds.size.height, total, top);
            let left = bounds.right() - map;
            over.push(fill(Bounds::new(point(left, bounds.top()), size(px(1.), bounds.size.height)), alpha(t.line, 0.7)));
            let seen = bounds.size.height / row;
            over.push(fill(Bounds::new(point(left + px(1.), bounds.top() + px((top - from) * scale)), size(map, px(seen * scale))), alpha(t.muted, 0.16)));
            let rows = (f32::from(bounds.size.height) / scale) as usize;
            // Below one pixel a line would not show, so several lines share one.
            let step = (1. / scale).ceil().max(1.) as usize;
            for line in (from as usize..total.min(from as usize + rows)).step_by(step) {
                let text = buffer.rope.line(line);
                let lead = text.chars().take(200).take_while(|c| c.is_whitespace()).count();
                let len = text.len_chars().min(120).saturating_sub(lead + 1);
                if len > 0 {
                    let y = bounds.top() + px((line as f32 - from) * scale);
                    over.push(fill(Bounds::new(point(left + px(6. + lead as f32 * 0.6), y), size(px((len as f32 * 0.6).min(MINIMAP - 12.)), px((scale * 0.7).max(1.)))), alpha(t.muted, 0.45)));
                }
            }
            let y_map = |line: usize| bounds.top() + px((line as f32 - from) * scale);
            for known in &editor.marks {
                over.push(fill(Bounds::new(point(left + px(1.), y_map(known.from.saturating_sub(1))), size(px(3.), px(((known.to + 1 - known.from.min(known.to)) as f32 * scale).max(2.)))), mark_color(known.kind)));
            }
            for problem in &editor.problems {
                over.push(fill(Bounds::new(point(bounds.right() - px(6.), y_map(problem.from.0)), size(px(5.), px(scale.max(2.)))), if problem.error { t.danger } else { t.syn_number }));
            }
        }
        if let Some(marked) = &editor.marked {
            let (line, col) = buffer.place(marked.start);
            if on(line).is_some() {
                let (left, right) = (x_of(line, col), x_of(line, col + marked.len()));
                quads.push(fill(Bounds::new(point(origin.x + left, y_of(line) + row - px(2.)), size(right - left, px(1.))), t.text));
            }
        }
        self.editor.update(cx, |editor, _| {
            editor.scroll = scroll;
            editor.size = bounds.size;
            editor.area = bounds;
        });
        if !settings.numbers {
            numbers.clear();
        }
        Painted { laid: Laid { rows: view, lines, origin, gutter }, numbers, quads, cursors, over, ghosts, glyphs, gutter, text_right: bounds.right() - map, hitbox }
    }

    fn paint(&mut self, _: Option<&GlobalElementId>, _: Option<&gpui::InspectorElementId>, bounds: Bounds<Pixels>, _: &mut (), state: &mut Painted, window: &mut Window, cx: &mut App) {
        let focus = self.editor.read(cx).focus.clone();
        window.set_cursor_style(CursorStyle::IBeam, &state.hitbox);
        window.handle_input(&focus, ElementInputHandler::new(bounds, self.editor.clone()), cx);
        let row = row_of(config(cx).size);
        let (code, veil) = (self.editor.read(cx).t.code, self.editor.read(cx).t.panel);
        let text = Bounds::from_corners(point(bounds.left() + state.gutter - px(4.), bounds.top()), point(state.text_right, bounds.bottom()));
        window.with_content_mask(Some(ContentMask { bounds, ..Default::default() }), |window| {
            for (index, number) in state.numbers.iter().enumerate() {
                let y = state.laid.origin.y + row * index as f32;
                let x = bounds.left() + state.gutter - number.width() - px(14.);
                let _ = number.paint(point(x, y), row, gpui::TextAlign::Left, None, window, cx);
            }
        });
        window.with_content_mask(Some(ContentMask { bounds: text, ..Default::default() }), |window| {
            for quad in state.quads.drain(..) {
                window.paint_quad(quad);
            }
            for (index, line) in state.laid.lines.iter().enumerate() {
                let _ = line.paint(point(state.laid.origin.x, state.laid.origin.y + row * index as f32), row, gpui::TextAlign::Left, None, window, cx);
            }
            for (at, line) in &state.ghosts {
                // These lines cover what is below until you take them, so they get a ground of their own.
                window.paint_quad(fill(Bounds::new(point(text.left(), at.y), size(text.size.width, row)), veil));
                let _ = line.paint(*at, row, gpui::TextAlign::Left, None, window, cx);
            }
            if focus.is_focused(window) {
                for cursor in state.cursors.drain(..) {
                    window.paint_quad(cursor);
                }
            }
        });
        window.with_content_mask(Some(ContentMask { bounds, ..Default::default() }), |window| {
            if state.text_right < bounds.right() {
                window.paint_quad(fill(Bounds::from_corners(point(state.text_right, bounds.top()), bounds.bottom_right()), code));
            }
            for quad in state.over.drain(..) {
                window.paint_quad(quad);
            }
            for (at, sign) in &state.glyphs {
                if at.x < state.text_right {
                    let _ = sign.paint(*at, row, gpui::TextAlign::Left, None, window, cx);
                }
            }
        });
        let laid = Laid { rows: std::mem::take(&mut state.laid.rows), lines: std::mem::take(&mut state.laid.lines), origin: state.laid.origin, gutter: state.gutter };
        self.editor.update(cx, |editor, _| editor.laid = Some(laid));
    }
}

/// Keeps folded blocks on their lines while text changes. A block that is edited inside opens.
fn shift_folds(folds: &mut Vec<(usize, usize)>, first: usize, removed: usize, added: usize) {
    // The edit touched the lines from `first` to `first + removed`.
    folds.retain(|(from, to)| *to < first || *from > first || (*from == first && removed == 0 && added == 0));
    folds.retain(|(from, _)| *from <= first || *from >= first + removed);
    for (from, to) in folds.iter_mut().filter(|(from, _)| *from > first) {
        (*from, *to) = (*from + added - removed, *to + added - removed);
    }
}

/// Pixels per line in the overview, and the first line it shows. A long file scrolls along with the text.
fn minimap(height: Pixels, total: usize, top: f32) -> (f32, f32) {
    let height = f32::from(height).max(1.);
    let scale = (height / total.max(1) as f32).clamp(1.5, 3.);
    let hidden = (total as f32 - height / scale).max(0.);
    let far = (top / (total as f32 - 1.).max(1.)).clamp(0., 1.);
    (scale, (hidden * far).floor())
}

impl Editor {
    /// Top left corner for something shown at the cursor, inside the code area: below the line, or above when there is no room.
    fn beside(&self, line: usize, col: usize, high: f32, wide: f32, cx: &App) -> Option<Point<Pixels>> {
        let laid = self.laid.as_ref()?;
        let index = laid.rows.binary_search(&line).ok()?;
        let x = laid.origin.x + laid.lines.get(index)?.x_for_index(shown_at(&self.buffer.line(line), col)) - self.area.left();
        let row = self.row(cx);
        let y = laid.origin.y + row * index as f32 - self.area.top();
        let below = y + row + px(2.);
        let top = if below + px(high) > self.area.size.height && y > px(high) { y - px(high) - px(2.) } else { below };
        Some(point(x.min(self.area.size.width - px(wide + 8.)).max(px(4.)), top))
    }

    fn popup_view(&self, t: &Theme, cx: &mut Context<Self>) -> Option<gpui::AnyElement> {
        let popup = self.popup.as_ref().filter(|popup| !popup.shown.is_empty())?;
        let range = self.buffer.prefix();
        let (line, col) = self.buffer.place(range.start);
        let rows = popup.shown.len().min(POPUP_ROWS);
        let at = self.beside(line, col, rows as f32 * 24. + 10., 420., cx)?;
        let from = popup.pick.saturating_sub(POPUP_ROWS - 1);
        let hover = t.panel;
        Some(
            div()
                .absolute()
                .left(at.x)
                .top(at.y)
                .w(px(420.))
                .py(px(4.))
                .rounded(px(crate::widgets::R_CARD))
                .bg(crate::widgets::lens(&t))
                .border_1()
                .border_color(crate::widgets::rim(&t))
                .shadow_lg()
                .occlude()
                .id("choices")
                .role(gpui::Role::ListBox)
                .aria_label("Suggestions")
                .children(popup.shown.iter().enumerate().skip(from).take(POPUP_ROWS).map(|(index, choice)| {
                    div()
                        .id(("choice", index))
                        .role(gpui::Role::ListBoxOption)
                        .aria_selected(index == popup.pick)
                        .h(px(24.))
                        .px(px(10.))
                        .flex()
                        .items_center()
                        .gap(px(10.))
                        .text_size(px(12.))
                        .text_color(t.text)
                        .cursor_pointer()
                        .when(index == popup.pick, |el| el.bg(alpha(t.accent, 0.22)))
                        .hover(move |style| style.bg(hover))
                        .child(div().flex_none().max_w(px(230.)).truncate().child(choice.label.clone()))
                        .child(div().flex_1().min_w_0().truncate().text_color(t.muted).child(choice.detail.clone()))
                        .child(div().flex_none().text_color(t.muted).child(choice.kind))
                        .on_mouse_down(MouseButton::Left, cx.listener(move |this, _, window, cx| {
                            window.focus(&this.focus, cx);
                            this.take_choice(Some(index), cx);
                            cx.stop_propagation();
                        }))
                }))
                .into_any_element(),
        )
    }

    fn note_view(&self, t: &Theme, cx: &App) -> Option<gpui::AnyElement> {
        let (line, text) = self.note.as_ref()?;
        let col = self.rest.map(|(at, _)| self.buffer.place(at)).filter(|(at, _)| at == line).map(|(_, col)| col).unwrap_or(0);
        let shown: Vec<String> = text.lines().take(14).map(str::to_string).collect();
        let at = self.beside(*line, col, shown.len() as f32 * 18. + 16., 520., cx)?;
        Some(
            div()
                .id("note")
                .role(gpui::Role::Status)
                .absolute()
                .left(at.x)
                .top(at.y)
                .max_w(px(520.))
                .px(px(10.))
                .py(px(7.))
                .rounded(px(crate::widgets::R_CARD))
                .bg(crate::widgets::lens(&t))
                .border_1()
                .border_color(crate::widgets::rim(&t))
                .shadow_lg()
                .text_size(px(12.))
                .line_height(px(18.))
                .text_color(t.text)
                .children(shown.into_iter().map(|line| div().child(line)))
                .into_any_element(),
        )
    }
}

impl Render for Editor {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let t = self.t;
        let (popup, note) = (self.popup_view(&t, cx), self.note_view(&t, cx));
        let (line, col) = self.place();
        let label = format!("{}, line {line}, column {col}{}", self.path, if self.dirty() { ", not saved" } else { "" });
        let current = self.buffer.line(line - 1);
        div()
            .size_full()
            .flex()
            .flex_col()
            .when(self.find_open, |el| el.child(self.find_bar(&t, cx)))
            .child(
                div()
                    .id("code")
                    .relative()
                    .overflow_hidden()
                    .flex_1()
                    .min_h_0()
                    .key_context("Editor")
                    .track_focus(&self.focus)
                    .role(gpui::Role::TextInput)
                    .aria_label(label)
                    .aria_value(current)
                    .font_family(MONO)
                    .text_size(px(config(cx).size))
                    .on_action(cx.listener(|this, _: &input::Left, _, cx| this.go(Move::Left, false, cx)))
                    .on_action(cx.listener(|this, _: &input::Right, _, cx| this.go(Move::Right, false, cx)))
                    .on_action(cx.listener(|this, _: &input::Up, _, cx| {
                        if !this.step_choice(false, cx) {
                            this.go(Move::Up(1), false, cx);
                        }
                    }))
                    .on_action(cx.listener(|this, _: &input::Down, _, cx| {
                        if !this.step_choice(true, cx) {
                            this.go(Move::Down(1), false, cx);
                        }
                    }))
                    .on_action(cx.listener(|this, _: &input::SelectLeft, _, cx| this.go(Move::Left, true, cx)))
                    .on_action(cx.listener(|this, _: &input::SelectRight, _, cx| this.go(Move::Right, true, cx)))
                    .on_action(cx.listener(|this, _: &input::SelectUp, _, cx| this.go(Move::Up(1), true, cx)))
                    .on_action(cx.listener(|this, _: &input::SelectDown, _, cx| this.go(Move::Down(1), true, cx)))
                    .on_action(cx.listener(|this, _: &input::Home, _, cx| this.go(Move::LineStart, false, cx)))
                    .on_action(cx.listener(|this, _: &input::End, _, cx| this.go(Move::LineEnd, false, cx)))
                    .on_action(cx.listener(|this, _: &SelectHome, _, cx| this.go(Move::LineStart, true, cx)))
                    .on_action(cx.listener(|this, _: &SelectEnd, _, cx| this.go(Move::LineEnd, true, cx)))
                    .on_action(cx.listener(|this, _: &WordLeft, _, cx| this.go(Move::WordLeft, false, cx)))
                    .on_action(cx.listener(|this, _: &WordRight, _, cx| {
                        // With grey text on screen this takes its next word.
                        if !this.take_ghost(true, cx) {
                            this.go(Move::WordRight, false, cx);
                        }
                    }))
                    .on_action(cx.listener(|this, _: &SelectWordLeft, _, cx| this.go(Move::WordLeft, true, cx)))
                    .on_action(cx.listener(|this, _: &SelectWordRight, _, cx| this.go(Move::WordRight, true, cx)))
                    .on_action(cx.listener(|this, _: &FileStart, _, cx| this.go(Move::Start, false, cx)))
                    .on_action(cx.listener(|this, _: &FileEnd, _, cx| this.go(Move::End, false, cx)))
                    .on_action(cx.listener(|this, _: &SelectFileStart, _, cx| this.go(Move::Start, true, cx)))
                    .on_action(cx.listener(|this, _: &SelectFileEnd, _, cx| this.go(Move::End, true, cx)))
                    .on_action(cx.listener(|this, _: &PageUp, _, cx| {
                        let page = this.page(cx);
                        this.go(Move::Up(page), false, cx);
                    }))
                    .on_action(cx.listener(|this, _: &PageDown, _, cx| {
                        let page = this.page(cx);
                        this.go(Move::Down(page), false, cx);
                    }))
                    .on_action(cx.listener(|this, _: &input::SelectAll, _, cx| {
                        this.buffer.select_all();
                        cx.notify();
                    }))
                    .on_action(cx.listener(|this, _: &Enter, _, cx| {
                        if !(this.popup.as_ref().is_some_and(|popup| popup.moved) && this.take_choice(None, cx)) {
                            this.popup = None;
                            this.change_all(cx, Buffer::newline);
                        }
                    }))
                    .on_action(cx.listener(|this, _: &Indent, _, cx| this.tab(cx)))
                    .on_action(cx.listener(|this, _: &AcceptWord, _, cx| {
                        this.take_ghost(true, cx);
                    }))
                    .on_action(cx.listener(|this, _: &Cancel, _, cx| {
                        if !this.cancel(cx) {
                            cx.propagate();
                        }
                    }))
                    .on_action(cx.listener(|this, _: &AddNextMatch, _, cx| {
                        this.buffer.add_next();
                        this.moved(cx);
                    }))
                    .on_action(cx.listener(|this, _: &SelectMatches, _, cx| {
                        this.buffer.select_all_matches();
                        this.moved(cx);
                    }))
                    .on_action(cx.listener(|this, _: &CaretAbove, _, cx| {
                        this.buffer.add_line_caret(false);
                        this.moved(cx);
                    }))
                    .on_action(cx.listener(|this, _: &CaretBelow, _, cx| {
                        this.buffer.add_line_caret(true);
                        this.moved(cx);
                    }))
                    .on_action(cx.listener(|this, _: &SelectLine, _, cx| {
                        this.buffer.select_line();
                        this.moved(cx);
                    }))
                    .on_action(cx.listener(|this, _: &GoToBracket, _, cx| {
                        if let Some((_, other)) = this.buffer.bracket_pair() {
                            this.buffer.select(other, other);
                            this.moved(cx);
                        }
                    }))
                    .on_action(cx.listener(|this, _: &DuplicateLines, _, cx| this.change(cx, Buffer::duplicate_lines)))
                    .on_action(cx.listener(|this, _: &DeleteLines, _, cx| this.change(cx, Buffer::delete_lines)))
                    .on_action(cx.listener(|this, _: &JoinLines, _, cx| this.change(cx, Buffer::join_lines)))
                    .on_action(cx.listener(|this, _: &SortLines, _, cx| this.change(cx, Buffer::sort_lines)))
                    .on_action(cx.listener(|this, _: &UpperCase, _, cx| this.change_all(cx, |buffer| buffer.change_case(Case::Upper))))
                    .on_action(cx.listener(|this, _: &LowerCase, _, cx| this.change_all(cx, |buffer| buffer.change_case(Case::Lower))))
                    .on_action(cx.listener(|this, _: &Suggest, _, cx| this.open_choices(true, cx)))
                    .on_action(cx.listener(|this, _: &GoToDefinition, _, cx| cx.emit(Tell::Definition(this.buffer.cursor()))))
                    .on_action(cx.listener(|this, _: &ShowHover, _, cx| {
                        this.rest = Some((this.buffer.cursor(), std::time::Instant::now()));
                        cx.emit(Tell::Hover(this.buffer.cursor()));
                    }))
                    .on_action(cx.listener(|this, _: &FindReferences, _, cx| cx.emit(Tell::References(this.buffer.cursor()))))
                    .on_action(cx.listener(|this, _: &RenameSymbol, _, cx| cx.emit(Tell::Rename(this.buffer.cursor()))))
                    .on_action(cx.listener(|this, _: &Fold, _, cx| this.fold_here(cx)))
                    .on_action(cx.listener(|this, _: &Unfold, _, cx| {
                        let line = this.buffer.place(this.buffer.cursor()).0;
                        this.folds.retain(|(from, _)| *from != line);
                        cx.notify();
                    }))
                    .on_action(cx.listener(|this, _: &FoldAll, _, cx| this.fold_all(cx)))
                    .on_action(cx.listener(|this, _: &UnfoldAll, _, cx| {
                        this.folds.clear();
                        this.moved(cx);
                    }))
                    .on_action(cx.listener(|_, _: &FormatFile, _, cx| cx.emit(Tell::Format)))
                    .on_action(cx.listener(|_, _: &EditWithAgent, _, cx| cx.emit(Tell::Rewrite)))
                    .on_action(cx.listener(|this, _: &Outdent, _, cx| this.change(cx, Buffer::outdent)))
                    .on_action(cx.listener(|this, _: &input::Backspace, _, cx| {
                        this.change_all(cx, Buffer::backspace);
                        if this.buffer.prefix().is_empty() { this.popup = None } else { this.narrow() }
                    }))
                    .on_action(cx.listener(|this, _: &input::Delete, _, cx| this.change_all(cx, Buffer::delete)))
                    .on_action(cx.listener(|this, _: &DeleteWordBack, _, cx| this.change_all(cx, |buffer| buffer.delete_word(false))))
                    .on_action(cx.listener(|this, _: &DeleteWordForward, _, cx| this.change_all(cx, |buffer| buffer.delete_word(true))))
                    .on_action(cx.listener(|this, _: &LinesUp, _, cx| this.change(cx, |buffer| buffer.move_lines(false))))
                    .on_action(cx.listener(|this, _: &LinesDown, _, cx| this.change(cx, |buffer| buffer.move_lines(true))))
                    .on_action(cx.listener(|this, _: &Comment, _, cx| {
                        let mark = this.lang.comment;
                        if !mark.is_empty() {
                            this.change(cx, |buffer| buffer.toggle_comment(mark));
                        }
                    }))
                    .on_action(cx.listener(|this, _: &Undo, _, cx| {
                        this.change(cx, |buffer| {
                            buffer.undo();
                        })
                    }))
                    .on_action(cx.listener(|this, _: &Redo, _, cx| {
                        this.change(cx, |buffer| {
                            buffer.redo();
                        })
                    }))
                    .on_action(cx.listener(|this, _: &input::Copy, _, cx| this.copy(false, cx)))
                    .on_action(cx.listener(|this, _: &input::Cut, _, cx| {
                        let read_only = this.read_only.is_some();
                        this.copy(!read_only, cx)
                    }))
                    .on_action(cx.listener(|this, _: &input::Paste, _, cx| {
                        if let Some(text) = cx.read_from_clipboard().and_then(|item| item.text()) {
                            this.change_all(cx, |buffer| buffer.replace(None, &text));
                        }
                    }))
                    .on_action(cx.listener(|this, _: &Find, window, cx| this.open_find(window, cx)))
                    .on_action(cx.listener(|this, _: &FindNext, _, cx| this.jump(true, cx)))
                    .on_action(cx.listener(|this, _: &FindPrevious, _, cx| this.jump(false, cx)))
                    .on_mouse_down(MouseButton::Left, cx.listener(Self::press))
                    .on_mouse_move(cx.listener(Self::drag))
                    .on_mouse_up(MouseButton::Left, cx.listener(|this, _: &MouseUpEvent, _, _| this.dragging = None))
                    .on_mouse_up_out(MouseButton::Left, cx.listener(|this, _: &MouseUpEvent, _, _| this.dragging = None))
                    .on_scroll(cx.listener(Self::wheel))
                    .child(Code { editor: cx.entity() })
                    .children(note)
                    .children(popup),
            )
    }
}

#[cfg(test)]
mod tests {
    use super::{Editor, Opened, bindings, shown, shown_at};
    use crate::input::{self, InputColors};
    use crate::theme::{Skin, theme};
    use crate::widgets::{bind, modded};
    use gpui::{ClipboardItem, Entity, EntityInputHandler, Focusable, KeyBinding, TestAppContext, VisualTestContext};

    #[gpui::test]
    fn folds_blocks_and_keeps_them_in_place(cx: &mut TestAppContext) {
        let text = "fn a() {\n    one\n\n    if x {\n        two\n    }\n}\nfn b() {\n    three\n}\n";
        let (editor, cx) = open(text, "a.rs", None, cx);
        editor.update(cx, |editor, cx| {
            assert_eq!((editor.block_end(0), editor.block_end(3), editor.block_end(1), editor.block_end(2)), (Some(5), Some(4), None, None));
            assert!(editor.starts_block(0) && !editor.starts_block(1) && !editor.starts_block(2));
            editor.toggle_fold(3, cx);
            editor.toggle_fold(0, cx);
            assert_eq!(editor.folds, [(0, 5)], "the outer block takes the inner one with it");
            assert_eq!((editor.row_of_line(6), editor.line_at_row(1), editor.line_at_row(0), editor.row_of_line(7)), (1, 6, 0, 2));
        });
        cx.simulate_keystrokes("down");
        editor.update(cx, |editor, _| assert_eq!((editor.place().0, editor.folds.len()), (7, 1), "down passes over the folded lines"));
        // A new line above moves the fold along, an edit of its first line opens it.
        editor.update(cx, |editor, cx| {
            editor.fold(7);
            assert_eq!(editor.folds, [(0, 5), (7, 8)]);
            editor.go_to_line(7, cx);
            editor.change(cx, |buffer| buffer.newline());
            assert_eq!(editor.folds, [(0, 5), (8, 9)]);
            editor.go_to_line(3, cx);
            assert_eq!(editor.folds, [(8, 9)], "going to a hidden line shows it");
            editor.fold_all(cx);
            assert_eq!(editor.folds.len(), 2);
            editor.folds.clear();
            editor.swap_lines(1..3, &["x".into()], cx);
            assert!(editor.buffer.rope.to_string().starts_with("fn a() {\nx\n    if x {"));
        });
        for (before, lines, with, after) in [("a\nb", 1..2, vec![], "a"), ("a\nb", 1..2, vec!["c", "d"], "a\nc\nd"), ("a\n", 1..1, vec!["b"], "a\nb\n"), ("a", 1..1, vec!["b"], "a\nb"), ("a\nb\n", 0..1, vec![], "b\n")] {
            editor.update(cx, |editor, cx| {
                editor.reload(before, "v".into(), cx);
                editor.swap_lines(lines, &with.iter().map(|line| line.to_string()).collect::<Vec<_>>(), cx);
                assert_eq!(editor.buffer.rope.to_string(), after, "{before:?}");
            });
        }
    }

    /// A real window with the app's own key bindings.
    fn open<'a>(text: &str, path: &str, read_only: Option<String>, cx: &'a mut TestAppContext) -> (Entity<Editor>, &'a mut VisualTestContext) {
        cx.update(|cx| {
            cx.bind_keys([
                KeyBinding::new("backspace", input::Backspace, None),
                KeyBinding::new("left", input::Left, None),
                KeyBinding::new("right", input::Right, None),
                KeyBinding::new("down", input::Down, None),
                KeyBinding::new("end", input::End, None),
                KeyBinding::new("shift-right", input::SelectRight, None),
                bind("mod-a", input::SelectAll, None),
                bind("mod-c", input::Copy, None),
                bind("mod-v", input::Paste, None),
                bind("mod-y", crate::Allow, None),
                KeyBinding::new("enter", crate::Submit, Some("TextInput")),
            ]);
            cx.bind_keys(bindings());
        });
        let t = theme(Skin::Hermes);
        let colors = InputColors { bg: t.panel, text: t.text, placeholder: t.muted, caret: t.accent, selection: t.accent };
        let file = Opened { path: path.into(), text: text.into(), version: "v".into(), read_only };
        let (editor, cx) = cx.add_window_view(|window, cx| {
            let editor = Editor::new(1, file, t, colors, std::sync::mpsc::channel().0, cx);
            window.focus(&editor.focus_handle(cx), cx);
            editor
        });
        cx.run_until_parked();
        (editor, cx)
    }

    fn text(editor: &Entity<Editor>, cx: &mut VisualTestContext) -> String {
        editor.read_with(cx, |editor, _| editor.buffer.to_disk())
    }

    #[gpui::test]
    fn typing_editing_and_undo_work_from_the_keyboard(cx: &mut TestAppContext) {
        let (editor, cx) = open("fn a() {}\n", "a.rs", None, cx);
        cx.simulate_keystrokes("end left enter");
        cx.simulate_input("let é = 1;");
        assert_eq!(text(&editor, cx), "fn a() {\n    let é = 1;\n}\n");
        cx.simulate_keystrokes(&modded("backspace mod-/"));
        assert_eq!(text(&editor, cx), "fn a() {\n    // let é = 1\n}\n");
        assert!(editor.read_with(cx, |editor, _| editor.dirty()));
        cx.simulate_keystrokes(&modded("mod-z mod-z mod-z mod-z"));
        assert_eq!(text(&editor, cx), "fn a() {}\n");
        assert!(!editor.read_with(cx, |editor, _| editor.dirty()));
        // Ctrl+Y redoes here. It must never reach the approval prompt.
        cx.simulate_keystrokes(&modded("mod-y"));
        assert_eq!(text(&editor, cx), "fn a() {\n    \n}\n");
    }

    #[gpui::test]
    fn an_input_method_can_compose_before_it_commits(cx: &mut TestAppContext) {
        let (editor, cx) = open("日本: ", "a.txt", None, cx);
        cx.simulate_keystrokes("end");
        editor.update_in(cx, |editor, window, cx| {
            editor.replace_and_mark_text_in_range(None, "に", Some(1..1), window, cx);
            editor.replace_and_mark_text_in_range(None, "にほ", Some(2..2), window, cx);
            assert_eq!(editor.marked_text_range(window, cx), Some(4..6));
            editor.replace_text_in_range(None, "日本😀", window, cx);
            assert_eq!(editor.marked_text_range(window, cx), None);
            assert_eq!(editor.selected_text_range(false, window, cx).unwrap().range, 8..8);
        });
        assert_eq!(text(&editor, cx), "日本: 日本😀");
        cx.simulate_keystrokes("backspace");
        assert_eq!(text(&editor, cx), "日本: 日本");
    }

    #[gpui::test]
    fn find_and_replace_work_from_the_keyboard(cx: &mut TestAppContext) {
        let (editor, cx) = open("one two one\n", "a.txt", None, cx);
        cx.simulate_keystrokes(&modded("mod-f"));
        cx.simulate_input("one");
        assert_eq!(editor.read_with(cx, |editor, _| editor.found.len()), 2);
        cx.simulate_keystrokes("enter enter");
        assert_eq!(editor.read_with(cx, |editor, _| editor.buffer.selection()), 8..11);
        editor.update_in(cx, |editor, _, cx| {
            editor.replace.update(cx, |input, cx| input.set_text("1", cx));
            editor.replace_all(cx);
        });
        assert_eq!(text(&editor, cx), "1 two 1\n");
        cx.simulate_keystrokes("escape");
        cx.simulate_input("x");
        assert!(text(&editor, cx).contains('x'), "Esc gives the keyboard back to the text");
    }

    #[gpui::test]
    fn a_read_only_file_takes_no_edits_and_pastes_keep_their_text(cx: &mut TestAppContext) {
        let (editor, cx) = open("abc", "a.txt", Some("why".into()), cx);
        cx.simulate_keystrokes("enter backspace tab");
        cx.simulate_input("x");
        assert_eq!(text(&editor, cx), "abc");
        editor.update(cx, |editor, _| editor.read_only = None);
        cx.write_to_clipboard(ClipboardItem::new_string("1\n\t2".into()));
        cx.simulate_keystrokes(&modded("mod-a mod-v"));
        assert_eq!(text(&editor, cx), "1\n\t2");
    }

    #[gpui::test]
    fn the_newer_file_on_disk_replaces_the_text_but_keeps_the_line(cx: &mut TestAppContext) {
        let (editor, cx) = open("a\nb\nc", "a.txt", None, cx);
        cx.simulate_keystrokes("down down");
        editor.update(cx, |editor, cx| editor.reload("a\nb\nc\nd", "w".into(), cx));
        assert_eq!(editor.read_with(cx, |editor, _| (editor.place(), editor.dirty())), ((3, 1), false));
    }

    #[test]
    fn tabs_line_up_and_columns_map_to_them() {
        assert_eq!(shown("\ta\tb"), "    a   b");
        assert_eq!((shown_at("\ta\tb", 1), shown_at("\ta\tb", 3), shown_at("é\tb", 1)), (4, 8, 2));
        assert_eq!(shown(&"x".repeat(9000)).len(), 4000);
    }
}
