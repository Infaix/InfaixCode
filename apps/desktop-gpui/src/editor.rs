//! The code editor pane for one open file: draws a `Buffer`, handles keyboard, mouse and IME, and has find and replace.
//! Only the lines on screen are shaped, so a long file costs the same as a short one.
use crate::buffer::{Buffer, Move};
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
        FindNext, FindPrevious, CloseFind
    ]
);

const ROW: f32 = 20.0;
const TAB: usize = 4;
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
}

/// The last painted lines, to turn a mouse position into a place in the text.
struct Laid {
    first: usize,
    lines: Vec<ShapedLine>,
    origin: Point<Pixels>,
}

/// Something the window around the editor should know.
pub struct Edited;
impl EventEmitter<Edited> for Editor {}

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
        Kind::Comment => t.muted,
        Kind::Keyword => t.accent,
        Kind::Text => t.ok,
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
        let at = self.buffer.at(line, col);
        self.buffer.select(at, at);
        self.version = version;
        self.newer = None;
        self.marked = None;
        self.colours.clear();
        self.found_for = (String::new(), 0);
        self.recolour();
        self.search(cx);
        cx.emit(Edited);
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
        cx.notify();
    }

    /// Runs an edit, unless the file can only be read.
    fn change(&mut self, cx: &mut Context<Self>, edit: impl FnOnce(&mut Buffer)) {
        if self.read_only.is_some() {
            return;
        }
        self.marked = None;
        edit(&mut self.buffer);
        self.after_change(cx);
    }

    fn after_change(&mut self, cx: &mut Context<Self>) {
        for change in std::mem::take(&mut self.buffer.changes) {
            syntax::follow(&mut self.colours, change);
        }
        self.recolour();
        self.search(cx);
        self.moved(cx);
        cx.emit(Edited);
    }

    fn go(&mut self, how: Move, select: bool, cx: &mut Context<Self>) {
        self.buffer.go(how, select);
        self.moved(cx);
    }

    fn page(&self) -> usize {
        ((self.size.height / px(ROW)) as usize).saturating_sub(2).max(1)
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

    fn at_point(&self, at: Point<Pixels>) -> usize {
        let Some(laid) = &self.laid else { return 0 };
        let row = ((at.y - laid.origin.y) / px(ROW)).floor();
        let index = (row.max(0.0) as usize).min(laid.lines.len().saturating_sub(1));
        let line = laid.first + index;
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
        let at = self.at_point(event.position);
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

    fn drag(&mut self, event: &MouseMoveEvent, _: &mut Window, cx: &mut Context<Self>) {
        let Some(first) = self.dragging.clone() else { return };
        if event.pressed_button != Some(MouseButton::Left) {
            self.dragging = None;
            return;
        }
        let at = self.at_point(event.position);
        if at < first.start { self.buffer.select(first.end, at) } else { self.buffer.select(first.start, at.max(first.end)) }
        self.moved(cx);
    }

    fn wheel(&mut self, event: &ScrollEvent, _: &mut Window, cx: &mut Context<Self>) {
        let mut delta = event.delta.pixel_delta(px(ROW));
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
        let boxed = |field: &Entity<TextInput>| div().w(px(220.)).rounded(px(3.)).border_1().border_color(t.line).overflow_hidden().child(field.clone());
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
        self.change(cx, |buffer| buffer.replace(range, text));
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

    fn bounds_for_range(&mut self, range: Range<usize>, _: Bounds<Pixels>, _: &mut Window, _: &mut Context<Self>) -> Option<Bounds<Pixels>> {
        let laid = self.laid.as_ref()?;
        let (line, col) = self.buffer.place(self.from_utf16(&range).start);
        let row = line.checked_sub(laid.first)?;
        let x = laid.lines.get(row)?.x_for_index(shown_at(&self.buffer.line(line), col));
        Some(Bounds::new(laid.origin + point(x, px(ROW) * row as f32), size(px(1.), px(ROW))))
    }

    fn character_index_for_point(&mut self, at: Point<Pixels>, _: &mut Window, _: &mut Context<Self>) -> Option<usize> {
        self.laid.as_ref()?;
        let at = self.at_point(at);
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
    cursor: Option<gpui::PaintQuad>,
    gutter: Pixels,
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
        let row = px(ROW);
        let editor = self.editor.read(cx);
        let t = editor.t;
        let run = |len: usize, color: gpui::Rgba| TextRun { len, font: font.clone(), color: color.into(), background_color: None, underline: None, strikethrough: None };
        let shape = |text: &str, runs: &[TextRun]| window.text_system().shape_line(SharedString::from(text.to_string()), font_size, runs, None);

        let buffer = &editor.buffer;
        let total = buffer.lines();
        let digits = total.to_string().len().max(3);
        let zero = shape("0", &[run(1, t.muted)]).width();
        let gutter = zero * (digits as f32 + 3.0);
        let width = bounds.size.width - gutter;
        let (at_line, at_col) = buffer.place(buffer.cursor());

        // Keep the last line reachable at the top half of the pane, like other editors.
        let deepest = (row * total as f32 - bounds.size.height + row * 4.0).max(px(0.));
        let mut scroll = editor.scroll;
        if editor.follow {
            let top = row * at_line as f32;
            scroll.y = scroll.y.min(top).max(top + row * 2.0 - bounds.size.height);
        }
        scroll.y = scroll.y.min(deepest).max(px(0.));
        let first = (scroll.y / row).floor() as usize;
        let last = (first + (bounds.size.height / row).ceil() as usize + 1).min(total);

        let mut widest = px(0.);
        let mut lines = Vec::with_capacity(last.saturating_sub(first));
        let mut numbers = Vec::with_capacity(lines.capacity());
        let texts: Vec<String> = (first..last).map(|line| buffer.line(line)).collect();
        for (index, text) in texts.iter().enumerate() {
            let line = first + index;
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
            let shaped = shape(&display, &runs);
            widest = widest.max(shaped.width());
            lines.push(shaped);
            let number = (line + 1).to_string();
            numbers.push(shape(&number, &[run(number.len(), if line == at_line { t.text } else { t.muted })]));
        }

        let x_of = |line: usize, col: usize| -> Pixels {
            let index = line - first;
            lines[index].x_for_index(shown_at(&texts[index], col))
        };
        if editor.follow && (first..last).contains(&at_line) {
            let x = x_of(at_line, at_col);
            scroll.x = scroll.x.min(x).max(x + px(24.) - width);
        }
        scroll.x = scroll.x.min((widest + px(40.) - width).max(px(0.))).max(px(0.));
        let origin = point(bounds.left() + gutter - scroll.x, bounds.top() + row * first as f32 - scroll.y);

        let mut quads = Vec::new();
        let y_of = |line: usize| origin.y + row * (line - first) as f32;
        if (first..last).contains(&at_line) && buffer.selection().is_empty() {
            quads.push(fill(Bounds::new(point(bounds.left(), y_of(at_line)), size(bounds.size.width, row)), alpha(t.panel_2, 0.45)));
        }
        let mut mark = |range: &Range<usize>, color: gpui::Rgba, whole: bool| {
            let (from, to) = (buffer.place(range.start), buffer.place(range.end));
            for line in from.0.max(first)..(to.0 + 1).min(last) {
                let left = if line == from.0 { x_of(line, from.1) } else { px(0.) };
                // A selected line break shows as a small block at the end.
                let right = if line == to.0 { x_of(line, to.1) } else { lines[line - first].width() + if whole { zero } else { px(0.) } };
                quads.push(fill(Bounds::new(point(origin.x + left, y_of(line)), size((right - left).max(px(0.)), row)), color));
            }
        };
        if editor.find_open {
            let from = buffer.rope.line_to_char(first.min(total - 1));
            for range in editor.found.iter().skip_while(|range| range.end < from).take_while(|range| buffer.rope.char_to_line(range.start) < last) {
                mark(range, alpha(t.syn_number, 0.3), false);
            }
        }
        if !buffer.selection().is_empty() {
            mark(&buffer.selection(), alpha(t.accent, 0.3), true);
        }
        let mut cursor = None;
        if (first..last).contains(&at_line) {
            let place = point(origin.x + x_of(at_line, at_col), y_of(at_line));
            cursor = Some(fill(Bounds::new(place, size(px(2.), row)), t.accent));
        }
        if let Some(marked) = &editor.marked {
            let (line, col) = buffer.place(marked.start);
            if (first..last).contains(&line) {
                let (left, right) = (x_of(line, col), x_of(line, col + marked.len()));
                quads.push(fill(Bounds::new(point(origin.x + left, y_of(line) + row - px(2.)), size(right - left, px(1.))), t.text));
            }
        }
        self.editor.update(cx, |editor, _| {
            editor.scroll = scroll;
            editor.size = bounds.size;
        });
        Painted { laid: Laid { first, lines, origin }, numbers, quads, cursor, gutter, hitbox }
    }

    fn paint(&mut self, _: Option<&GlobalElementId>, _: Option<&gpui::InspectorElementId>, bounds: Bounds<Pixels>, _: &mut (), state: &mut Painted, window: &mut Window, cx: &mut App) {
        let focus = self.editor.read(cx).focus.clone();
        window.set_cursor_style(CursorStyle::IBeam, &state.hitbox);
        window.handle_input(&focus, ElementInputHandler::new(bounds, self.editor.clone()), cx);
        let row = px(ROW);
        let text = Bounds::from_corners(point(bounds.left() + state.gutter - px(4.), bounds.top()), bounds.bottom_right());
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
            if focus.is_focused(window)
                && let Some(cursor) = state.cursor.take()
            {
                window.paint_quad(cursor);
            }
        });
        let laid = Laid { first: state.laid.first, lines: std::mem::take(&mut state.laid.lines), origin: state.laid.origin };
        self.editor.update(cx, |editor, _| editor.laid = Some(laid));
    }
}

impl Render for Editor {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let t = self.t;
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
                    .flex_1()
                    .min_h_0()
                    .key_context("Editor")
                    .track_focus(&self.focus)
                    .role(gpui::Role::TextInput)
                    .aria_label(label)
                    .aria_value(current)
                    .font_family(MONO)
                    .text_size(px(13.))
                    .on_action(cx.listener(|this, _: &input::Left, _, cx| this.go(Move::Left, false, cx)))
                    .on_action(cx.listener(|this, _: &input::Right, _, cx| this.go(Move::Right, false, cx)))
                    .on_action(cx.listener(|this, _: &input::Up, _, cx| this.go(Move::Up(1), false, cx)))
                    .on_action(cx.listener(|this, _: &input::Down, _, cx| this.go(Move::Down(1), false, cx)))
                    .on_action(cx.listener(|this, _: &input::SelectLeft, _, cx| this.go(Move::Left, true, cx)))
                    .on_action(cx.listener(|this, _: &input::SelectRight, _, cx| this.go(Move::Right, true, cx)))
                    .on_action(cx.listener(|this, _: &input::SelectUp, _, cx| this.go(Move::Up(1), true, cx)))
                    .on_action(cx.listener(|this, _: &input::SelectDown, _, cx| this.go(Move::Down(1), true, cx)))
                    .on_action(cx.listener(|this, _: &input::Home, _, cx| this.go(Move::LineStart, false, cx)))
                    .on_action(cx.listener(|this, _: &input::End, _, cx| this.go(Move::LineEnd, false, cx)))
                    .on_action(cx.listener(|this, _: &SelectHome, _, cx| this.go(Move::LineStart, true, cx)))
                    .on_action(cx.listener(|this, _: &SelectEnd, _, cx| this.go(Move::LineEnd, true, cx)))
                    .on_action(cx.listener(|this, _: &WordLeft, _, cx| this.go(Move::WordLeft, false, cx)))
                    .on_action(cx.listener(|this, _: &WordRight, _, cx| this.go(Move::WordRight, false, cx)))
                    .on_action(cx.listener(|this, _: &SelectWordLeft, _, cx| this.go(Move::WordLeft, true, cx)))
                    .on_action(cx.listener(|this, _: &SelectWordRight, _, cx| this.go(Move::WordRight, true, cx)))
                    .on_action(cx.listener(|this, _: &FileStart, _, cx| this.go(Move::Start, false, cx)))
                    .on_action(cx.listener(|this, _: &FileEnd, _, cx| this.go(Move::End, false, cx)))
                    .on_action(cx.listener(|this, _: &SelectFileStart, _, cx| this.go(Move::Start, true, cx)))
                    .on_action(cx.listener(|this, _: &SelectFileEnd, _, cx| this.go(Move::End, true, cx)))
                    .on_action(cx.listener(|this, _: &PageUp, _, cx| this.go(Move::Up(this.page()), false, cx)))
                    .on_action(cx.listener(|this, _: &PageDown, _, cx| this.go(Move::Down(this.page()), false, cx)))
                    .on_action(cx.listener(|this, _: &input::SelectAll, _, cx| {
                        this.buffer.select_all();
                        cx.notify();
                    }))
                    .on_action(cx.listener(|this, _: &Enter, _, cx| this.change(cx, Buffer::newline)))
                    .on_action(cx.listener(|this, _: &Indent, _, cx| this.change(cx, Buffer::indent)))
                    .on_action(cx.listener(|this, _: &Outdent, _, cx| this.change(cx, Buffer::outdent)))
                    .on_action(cx.listener(|this, _: &input::Backspace, _, cx| this.change(cx, Buffer::backspace)))
                    .on_action(cx.listener(|this, _: &input::Delete, _, cx| this.change(cx, Buffer::delete)))
                    .on_action(cx.listener(|this, _: &DeleteWordBack, _, cx| this.change(cx, |buffer| buffer.delete_word(false))))
                    .on_action(cx.listener(|this, _: &DeleteWordForward, _, cx| this.change(cx, |buffer| buffer.delete_word(true))))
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
                            this.change(cx, |buffer| buffer.replace(None, &text));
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
                    .child(Code { editor: cx.entity() }),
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
