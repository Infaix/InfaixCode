// Based on gpui 0.3.0 examples/input.rs (Apache-2.0, Zed Industries). Added here: wrapping, several lines,
// and scrolling that keeps the caret in view.
#![allow(dead_code, unused_imports)]

use std::ops::Range;

use gpui::{
    App, Bounds, ClipboardItem, Context, CursorStyle, ElementId, ElementInputHandler, Entity,
    EntityInputHandler, FocusHandle, Focusable, GlobalElementId, KeyBinding, Keystroke, LayoutId,
    MouseButton, MouseDownEvent, MouseMoveEvent, MouseUpEvent, PaintQuad, Pixels, Point,
    AvailableSpace, ContentMask, SharedString, Style, TextRun, UTF16Selection, UnderlineStyle, Window, WindowBounds,
    WindowOptions, WrappedLine, actions, black, div, fill, hsla, opaque_grey, point, prelude::*, px, relative,
    Rgba, rgb, rgba, size, white, yellow,
};
use unicode_segmentation::*;

actions!(
    text_input,
    [
        Backspace,
        Delete,
        Left,
        Right,
        SelectLeft,
        SelectRight,
        SelectAll,
        Up,
        Down,
        SelectUp,
        SelectDown,
        Newline,
        Home,
        End,
        ShowCharacterPalette,
        Paste,
        Cut,
        Copy,
        Quit,
    ]
);

pub struct TextInput {
    focus_handle: FocusHandle,
    content: SharedString,
    placeholder: SharedString,
    selected_range: Range<usize>,
    selection_reversed: bool,
    marked_range: Option<Range<usize>>,
    last_layout: Option<Laid>,
    /// Rows the box may grow to. One means a single-line field.
    max_rows: usize,
    /// The view around it takes files and pictures from the clipboard.
    takes_files: bool,
    /// Holds an API key: shown as stars, never copied out, and only plain characters go in.
    secret: bool,
    /// How far the text is moved so the caret stays visible.
    scroll: Point<Pixels>,
    last_bounds: Option<Bounds<Pixels>>,
    is_selecting: bool,
    pub colors: InputColors,
}

/// The shaped text: one entry per typed line, each possibly wrapped into several rows.
struct Laid {
    lines: Vec<(usize, WrappedLine)>,
    text: SharedString,
    row: Pixels,
}

impl Laid {
    fn new(text: SharedString, size: Pixels, runs: &[TextRun], wrap: Option<Pixels>, row: Pixels, window: &mut Window) -> Self {
        let shaped = window.text_system().shape_text(text.clone(), size, runs, wrap, None).unwrap_or_default();
        let mut start = 0;
        let lines = shaped
            .into_iter()
            .map(|line| {
                let at = start;
                start += line.len() + 1; // the newline
                (at, line)
            })
            .collect();
        Self { lines, text, row }
    }

    fn rows(line: &WrappedLine) -> usize {
        line.wrap_boundaries().len() + 1
    }

    fn height(&self) -> Pixels {
        self.row * self.lines.iter().map(|(_, line)| Self::rows(line)).sum::<usize>().max(1)
    }

    /// Top left of the character at this byte offset, relative to the text.
    fn position(&self, index: usize) -> Point<Pixels> {
        let mut top = px(0.);
        for (start, line) in &self.lines {
            if index <= start + line.len() {
                let at = line.position_for_index(index.saturating_sub(*start), self.row).unwrap_or_default();
                return point(at.x, at.y + top);
            }
            top += self.row * Self::rows(line);
        }
        point(px(0.), top)
    }

    fn index(&self, at: Point<Pixels>) -> usize {
        if at.y < px(0.) {
            return 0;
        }
        let mut top = px(0.);
        for (start, line) in &self.lines {
            let height = self.row * Self::rows(line);
            if at.y < top + height {
                let local = point(at.x.max(px(0.)), at.y - top);
                return start + line.closest_index_for_position(local, self.row).unwrap_or_else(|edge| edge);
            }
            top += height;
        }
        self.text.len()
    }

    /// One rectangle per row covered by the range, relative to the text.
    fn rects(&self, range: Range<usize>, width: Pixels) -> Vec<Bounds<Pixels>> {
        let (from, to) = (self.position(range.start), self.position(range.end));
        if from.y == to.y {
            return vec![Bounds::from_corners(from, point(to.x, to.y + self.row))];
        }
        let mut out = vec![Bounds::from_corners(from, point(width.max(from.x), from.y + self.row))];
        if to.y > from.y + self.row {
            out.push(Bounds::from_corners(point(px(0.), from.y + self.row), point(width, to.y)));
        }
        out.push(Bounds::from_corners(point(px(0.), to.y), point(to.x, to.y + self.row)));
        out
    }
}

/// Colors the shell sets from the active skin.
#[derive(Clone, Copy)]
pub struct InputColors {
    pub bg: Rgba,
    pub text: Rgba,
    pub placeholder: Rgba,
    pub caret: Rgba,
    pub selection: Rgba,
}

impl Default for InputColors {
    fn default() -> Self {
        Self {
            bg: rgb(0x0d0d1e),
            text: rgb(0xf2f2f2),
            placeholder: rgb(0x9ea0c7),
            caret: rgb(0x8585ff),
            selection: rgba(0x8585ff40),
        }
    }
}

impl TextInput {
    fn left(&mut self, _: &Left, window: &mut Window, cx: &mut Context<Self>) {
        if self.selected_range.is_empty() {
            self.move_to(self.previous_boundary(self.cursor_offset()), window, cx);
        } else {
            self.move_to(self.selected_range.start, window, cx)
        }
    }

    fn right(&mut self, _: &Right, window: &mut Window, cx: &mut Context<Self>) {
        if self.selected_range.is_empty() {
            self.move_to(self.next_boundary(self.selected_range.end), window, cx);
        } else {
            self.move_to(self.selected_range.end, window, cx)
        }
    }

    fn select_left(&mut self, _: &SelectLeft, window: &mut Window, cx: &mut Context<Self>) {
        self.select_to(self.previous_boundary(self.cursor_offset()), window, cx);
    }

    fn select_right(&mut self, _: &SelectRight, window: &mut Window, cx: &mut Context<Self>) {
        self.select_to(self.next_boundary(self.cursor_offset()), window, cx);
    }

    /// Moves by one row, keeping the column. At the edge it goes to the start or the end.
    fn vertical(&self, rows: f32) -> usize {
        let Some(laid) = self.last_layout.as_ref().filter(|laid| laid.text == self.content) else {
            return self.cursor_offset();
        };
        let at = laid.position(self.cursor_offset());
        laid.index(point(at.x, at.y + laid.row * (rows + 0.5)))
    }

    fn up(&mut self, _: &Up, window: &mut Window, cx: &mut Context<Self>) {
        if self.max_rows == 1 {
            return cx.propagate(); // lists above a search box use the arrows
        }
        self.move_to(self.vertical(-1.), window, cx);
    }

    fn down(&mut self, _: &Down, window: &mut Window, cx: &mut Context<Self>) {
        if self.max_rows == 1 {
            return cx.propagate();
        }
        self.move_to(self.vertical(1.), window, cx);
    }

    fn select_up(&mut self, _: &SelectUp, window: &mut Window, cx: &mut Context<Self>) {
        self.select_to(self.vertical(-1.), window, cx);
    }

    fn select_down(&mut self, _: &SelectDown, window: &mut Window, cx: &mut Context<Self>) {
        self.select_to(self.vertical(1.), window, cx);
    }

    fn newline(&mut self, _: &Newline, window: &mut Window, cx: &mut Context<Self>) {
        if self.max_rows > 1 {
            self.replace_text_in_range(None, "\n", window, cx);
        }
    }

    fn select_all(&mut self, _: &SelectAll, window: &mut Window, cx: &mut Context<Self>) {
        self.move_to(0, window, cx);
        self.select_to(self.content.len(), window, cx)
    }

    fn home(&mut self, _: &Home, window: &mut Window, cx: &mut Context<Self>) {
        let line = self.content[..self.cursor_offset()].rfind('\n').map_or(0, |at| at + 1);
        self.move_to(line, window, cx);
    }

    fn end(&mut self, _: &End, window: &mut Window, cx: &mut Context<Self>) {
        let from = self.cursor_offset();
        let line = self.content[from..].find('\n').map_or(self.content.len(), |at| from + at);
        self.move_to(line, window, cx);
    }

    fn backspace(&mut self, _: &Backspace, window: &mut Window, cx: &mut Context<Self>) {
        if self.selected_range.is_empty() {
            let prev = self.previous_boundary(self.cursor_offset());
            if self.cursor_offset() == prev {
                window.play_system_bell();
                return;
            }
            self.select_to(prev, window, cx)
        }
        self.replace_text_in_range(None, "", window, cx)
    }

    fn delete(&mut self, _: &Delete, window: &mut Window, cx: &mut Context<Self>) {
        if self.selected_range.is_empty() {
            let next = self.next_boundary(self.cursor_offset());
            if self.cursor_offset() == next {
                window.play_system_bell();
                return;
            }
            self.select_to(next, window, cx)
        }
        self.replace_text_in_range(None, "", window, cx)
    }

    fn on_mouse_down(
        &mut self,
        event: &MouseDownEvent,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.is_selecting = true;
        window.request_virtual_keyboard();

        if event.modifiers.shift {
            self.select_to(self.index_for_mouse_position(event.position), window, cx);
        } else {
            self.move_to(self.index_for_mouse_position(event.position), window, cx)
        }
    }

    fn on_mouse_up(&mut self, _: &MouseUpEvent, _window: &mut Window, _: &mut Context<Self>) {
        self.is_selecting = false;
    }

    fn on_mouse_move(
        &mut self,
        event: &MouseMoveEvent,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.is_selecting {
            self.select_to(self.index_for_mouse_position(event.position), window, cx);
        }
    }

    fn show_character_palette(
        &mut self,
        _: &ShowCharacterPalette,
        window: &mut Window,
        _: &mut Context<Self>,
    ) {
        window.show_character_palette();
    }

    fn paste(&mut self, _: &Paste, window: &mut Window, cx: &mut Context<Self>) {
        let item = cx.read_from_clipboard();
        // Text wins when there is both, as from a word processor.
        if self.takes_files && item.as_ref().is_some_and(|item| !item.entries().is_empty() && !item.entries().iter().any(|entry| matches!(entry, gpui::ClipboardEntry::String(_)))) {
            return cx.propagate();
        }
        if let Some(text) = item.and_then(|item| item.text()) {
            let text = text.replace("\r\n", "\n").replace('\r', "\n");
            let text = if self.max_rows > 1 { text } else { text.replace('\n', " ") };
            self.replace_text_in_range(None, &text, window, cx);
        }
    }

    fn copy(&mut self, _: &Copy, _: &mut Window, cx: &mut Context<Self>) {
        if !self.selected_range.is_empty() && !self.secret {
            cx.write_to_clipboard(ClipboardItem::new_string(
                self.content[self.selected_range.clone()].to_string(),
            ));
        }
    }
    fn cut(&mut self, _: &Cut, window: &mut Window, cx: &mut Context<Self>) {
        if !self.selected_range.is_empty() && !self.secret {
            cx.write_to_clipboard(ClipboardItem::new_string(
                self.content[self.selected_range.clone()].to_string(),
            ));
            self.replace_text_in_range(None, "", window, cx)
        }
    }

    fn move_to(&mut self, offset: usize, window: &Window, cx: &mut Context<Self>) {
        self.selected_range = offset..offset;
        self.selection_reversed = false;
        window.notify_text_selection_changed(&self.focus_handle);
        cx.notify()
    }

    fn cursor_offset(&self) -> usize {
        if self.selection_reversed {
            self.selected_range.start
        } else {
            self.selected_range.end
        }
    }

    fn index_for_mouse_position(&self, position: Point<Pixels>) -> usize {
        if self.content.is_empty() {
            return 0;
        }

        let (Some(bounds), Some(laid)) = (self.last_bounds.as_ref(), self.last_layout.as_ref())
        else {
            return 0;
        };
        // Selecting can outlive an edit, so the answer is kept inside the current text.
        let index = laid.index(position - bounds.origin + self.scroll).min(self.content.len());
        if self.content.is_char_boundary(index) { index } else { self.previous_boundary(index) }
    }

    fn select_to(&mut self, offset: usize, window: &Window, cx: &mut Context<Self>) {
        if self.selection_reversed {
            self.selected_range.start = offset
        } else {
            self.selected_range.end = offset
        };
        if self.selected_range.end < self.selected_range.start {
            self.selection_reversed = !self.selection_reversed;
            self.selected_range = self.selected_range.end..self.selected_range.start;
        }
        window.notify_text_selection_changed(&self.focus_handle);
        cx.notify()
    }

    fn offset_from_utf16(&self, offset: usize) -> usize {
        let mut utf8_offset = 0;
        let mut utf16_count = 0;

        for ch in self.content.chars() {
            if utf16_count >= offset {
                break;
            }
            utf16_count += ch.len_utf16();
            utf8_offset += ch.len_utf8();
        }

        utf8_offset
    }

    fn offset_to_utf16(&self, offset: usize) -> usize {
        let mut utf16_offset = 0;
        let mut utf8_count = 0;

        for ch in self.content.chars() {
            if utf8_count >= offset {
                break;
            }
            utf8_count += ch.len_utf8();
            utf16_offset += ch.len_utf16();
        }

        utf16_offset
    }

    fn range_to_utf16(&self, range: &Range<usize>) -> Range<usize> {
        self.offset_to_utf16(range.start)..self.offset_to_utf16(range.end)
    }

    fn range_from_utf16(&self, range_utf16: &Range<usize>) -> Range<usize> {
        self.offset_from_utf16(range_utf16.start)..self.offset_from_utf16(range_utf16.end)
    }

    fn previous_boundary(&self, offset: usize) -> usize {
        self.content
            .grapheme_indices(true)
            .rev()
            .find_map(|(idx, _)| (idx < offset).then_some(idx))
            .unwrap_or(0)
    }

    fn next_boundary(&self, offset: usize) -> usize {
        self.content
            .grapheme_indices(true)
            .find_map(|(idx, _)| (idx > offset).then_some(idx))
            .unwrap_or(self.content.len())
    }

    fn reset(&mut self, window: &Window, cx: &mut Context<Self>) {
        self.content = "".into();
        self.selected_range = 0..0;
        self.selection_reversed = false;
        self.marked_range = None;
        self.last_layout = None;
        self.last_bounds = None;
        self.scroll = Point::default();
        self.is_selecting = false;
        window.notify_text_input_changed(&self.focus_handle);
        cx.notify();
    }
}

impl EntityInputHandler for TextInput {
    fn text_for_range(
        &mut self,
        range_utf16: Range<usize>,
        actual_range: &mut Option<Range<usize>>,
        _window: &mut Window,
        _cx: &mut Context<Self>,
    ) -> Option<String> {
        let range = self.range_from_utf16(&range_utf16);
        actual_range.replace(self.range_to_utf16(&range));
        Some(self.shown()[range].to_string())
    }

    fn selected_text_range(
        &mut self,
        _ignore_disabled_input: bool,
        _window: &mut Window,
        _cx: &mut Context<Self>,
    ) -> Option<UTF16Selection> {
        Some(UTF16Selection {
            range: self.range_to_utf16(&self.selected_range),
            reversed: self.selection_reversed,
        })
    }

    fn set_selected_text_range(
        &mut self,
        range_utf16: Range<usize>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.selected_range = self.range_from_utf16(&range_utf16);
        self.selection_reversed = false;
        window.notify_text_selection_changed(&self.focus_handle);
        cx.notify();
    }

    fn text_length_utf16(
        &mut self,
        _window: &mut Window,
        _cx: &mut Context<Self>,
    ) -> Option<usize> {
        Some(self.content.encode_utf16().count())
    }

    fn marked_text_range(
        &self,
        _window: &mut Window,
        _cx: &mut Context<Self>,
    ) -> Option<Range<usize>> {
        self.marked_range
            .as_ref()
            .map(|range| self.range_to_utf16(range))
    }

    fn unmark_text(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.marked_range = None;
        window.notify_text_input_changed(&self.focus_handle);
        cx.notify();
    }

    fn replace_text_in_range(
        &mut self,
        range_utf16: Option<Range<usize>>,
        new_text: &str,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let new_text = &*self.allowed(new_text).into_owned();
        let range = range_utf16
            .as_ref()
            .map(|range_utf16| self.range_from_utf16(range_utf16))
            .or(self.marked_range.clone())
            .unwrap_or(self.selected_range.clone());

        self.content =
            (self.content[0..range.start].to_owned() + new_text + &self.content[range.end..])
                .into();
        self.selected_range = range.start + new_text.len()..range.start + new_text.len();
        self.selection_reversed = false;
        self.marked_range.take();
        window.notify_text_input_changed(&self.focus_handle);
        cx.notify();
    }

    fn replace_and_mark_text_in_range(
        &mut self,
        range_utf16: Option<Range<usize>>,
        new_text: &str,
        new_selected_range_utf16: Option<Range<usize>>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.secret {
            return self.replace_text_in_range(range_utf16, new_text, window, cx);
        }
        let range = range_utf16
            .as_ref()
            .map(|range_utf16| self.range_from_utf16(range_utf16))
            .or(self.marked_range.clone())
            .unwrap_or(self.selected_range.clone());

        self.content =
            (self.content[0..range.start].to_owned() + new_text + &self.content[range.end..])
                .into();
        if !new_text.is_empty() {
            self.marked_range = Some(range.start..range.start + new_text.len());
        } else {
            self.marked_range = None;
        }
        let insertion_start_utf16 = self.offset_to_utf16(range.start);
        let inserted_length_utf16 = new_text.encode_utf16().count();
        self.selected_range = new_selected_range_utf16
            .map(|selected| {
                self.range_from_utf16(
                    &(insertion_start_utf16 + selected.start.min(inserted_length_utf16)
                        ..insertion_start_utf16 + selected.end.min(inserted_length_utf16)),
                )
            })
            .unwrap_or_else(|| range.start + new_text.len()..range.start + new_text.len());
        self.selection_reversed = false;

        window.notify_text_input_changed(&self.focus_handle);
        cx.notify();
    }

    fn bounds_for_range(
        &mut self,
        range_utf16: Range<usize>,
        bounds: Bounds<Pixels>,
        _window: &mut Window,
        _cx: &mut Context<Self>,
    ) -> Option<Bounds<Pixels>> {
        let last_layout = self.last_layout.as_ref()?;
        if last_layout.text != self.content {
            return None;
        }
        let range = self.range_from_utf16(&range_utf16);
        let mut rect = *last_layout.rects(range, bounds.size.width).first()?;
        rect.origin = rect.origin + bounds.origin - self.scroll;
        Some(rect)
    }

    fn selection_bounds_for_range(
        &mut self,
        range_utf16: Range<usize>,
        bounds: Bounds<Pixels>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Vec<Bounds<Pixels>> {
        self.bounds_for_range(range_utf16, bounds, window, cx)
            .into_iter()
            .collect()
    }

    fn character_index_for_point(
        &mut self,
        point: gpui::Point<Pixels>,
        _window: &mut Window,
        _cx: &mut Context<Self>,
    ) -> Option<usize> {
        let line_point = self.last_bounds?.localize(&point)?;
        let last_layout = self.last_layout.as_ref()?;

        if last_layout.text != self.content {
            return None;
        }
        let utf8_index = last_layout.index(line_point + self.scroll);
        Some(self.offset_to_utf16(utf8_index))
    }
}

pub struct TextElement {
    input: Entity<TextInput>,
}

pub struct PrepaintState {
    laid: Option<Laid>,
    scroll: Point<Pixels>,
    cursor: Option<PaintQuad>,
    selection: Vec<PaintQuad>,
}

/// Text to draw (or the placeholder) with its styling. Used for measuring and painting, so both agree.
fn styled(input: &TextInput, window: &Window) -> (SharedString, Pixels, Vec<TextRun>) {
    let style = window.text_style();
    let (text, color) = if input.content.is_empty() {
        (input.placeholder.clone(), input.colors.placeholder.into())
    } else {
        (input.shown(), style.color)
    };
    let run = TextRun { len: text.len(), font: style.font(), color, background_color: None, underline: None, strikethrough: None };
    let runs = match input.marked_range.as_ref().filter(|marked| marked.end <= text.len()) {
        Some(marked) => {
            let underline = Some(UnderlineStyle { color: Some(run.color), thickness: px(1.0), wavy: false });
            vec![
                TextRun { len: marked.start, ..run.clone() },
                TextRun { len: marked.end - marked.start, underline, ..run.clone() },
                TextRun { len: text.len() - marked.end, ..run },
            ]
            .into_iter()
            .filter(|run| run.len > 0)
            .collect()
        }
        None => vec![run],
    };
    (text, style.font_size.to_pixels(window.rem_size()), runs)
}

impl Element for TextElement {
    type RequestLayoutState = ();
    type PrepaintState = PrepaintState;

    fn id(&self) -> Option<ElementId> {
        None
    }

    fn source_location(&self) -> Option<&'static core::panic::Location<'static>> {
        None
    }

    fn request_layout(
        &mut self,
        _id: Option<&GlobalElementId>,
        _inspector_id: Option<&gpui::InspectorElementId>,
        window: &mut Window,
        cx: &mut App,
    ) -> (LayoutId, Self::RequestLayoutState) {
        let mut style = Style::default();
        style.size.width = relative(1.).into();
        let row = window.line_height();
        let input = self.input.read(cx);
        let max_rows = input.max_rows;
        if max_rows == 1 {
            style.size.height = row.into();
            return (window.request_layout(style, [], cx), ());
        }
        let (text, font_size, runs) = styled(input, window);
        let measure = move |known: gpui::Size<Option<Pixels>>, space: gpui::Size<AvailableSpace>, window: &mut Window, _: &mut App| {
            let width = known.width.or(match space.width {
                AvailableSpace::Definite(width) => Some(width),
                _ => None,
            });
            let laid = Laid::new(text.clone(), font_size, &runs, width, row, window);
            size(width.unwrap_or(px(0.)), laid.height().min(row * max_rows))
        };
        (window.request_measured_layout(style, measure), ())
    }

    fn prepaint(
        &mut self,
        _id: Option<&GlobalElementId>,
        _inspector_id: Option<&gpui::InspectorElementId>,
        bounds: Bounds<Pixels>,
        _request_layout: &mut Self::RequestLayoutState,
        window: &mut Window,
        cx: &mut App,
    ) -> Self::PrepaintState {
        let input = self.input.read(cx);
        let (text, font_size, runs) = styled(input, window);
        let wrap = (input.max_rows > 1).then_some(bounds.size.width);
        let laid = Laid::new(text, font_size, &runs, wrap, window.line_height(), window);
        let caret = laid.position(input.cursor_offset());

        // Follow the caret: down and right when it leaves the box, back when there is room again.
        let mut scroll = input.scroll;
        let caret_width = px(2.);
        scroll.x = if wrap.is_some() { px(0.) } else { scroll.x.min(caret.x).max(caret.x + caret_width - bounds.size.width).max(px(0.)) };
        let deepest = (laid.height() - bounds.size.height).max(px(0.));
        scroll.y = scroll.y.min(caret.y).max(caret.y + laid.row - bounds.size.height).min(deepest).max(px(0.));

        let origin = bounds.origin - scroll;
        let colors = input.colors;
        let (selection, cursor) = if input.selected_range.is_empty() {
            (Vec::new(), Some(fill(Bounds::new(origin + caret, size(caret_width, laid.row)), colors.caret)))
        } else {
            let rects = laid.rects(input.selected_range.clone(), bounds.size.width + scroll.x);
            (rects.into_iter().map(|rect| fill(Bounds::new(rect.origin + origin, rect.size), colors.selection)).collect(), None)
        };
        PrepaintState { laid: Some(laid), scroll, cursor, selection }
    }

    fn paint(
        &mut self,
        _id: Option<&GlobalElementId>,
        _inspector_id: Option<&gpui::InspectorElementId>,
        bounds: Bounds<Pixels>,
        _request_layout: &mut Self::RequestLayoutState,
        prepaint: &mut Self::PrepaintState,
        window: &mut Window,
        cx: &mut App,
    ) {
        let focus_handle = self.input.read(cx).focus_handle.clone();
        window.handle_input(
            &focus_handle,
            ElementInputHandler::new(bounds, self.input.clone()),
            cx,
        );
        let Some(laid) = prepaint.laid.take() else { return };
        let scroll = prepaint.scroll;
        window.with_content_mask(Some(ContentMask { bounds, ..Default::default() }), |window| {
            for quad in prepaint.selection.drain(..) {
                window.paint_quad(quad);
            }
            let mut origin = bounds.origin - scroll;
            for (_, line) in &laid.lines {
                let _ = line.paint(origin, laid.row, gpui::TextAlign::Left, None, window, cx);
                origin.y += laid.row * Laid::rows(line);
            }
            if focus_handle.is_focused(window)
                && let Some(cursor) = prepaint.cursor.take()
            {
                window.paint_quad(cursor);
            }
        });

        self.input.update(cx, |input, _cx| {
            // The placeholder is not text: a click on it must land at the start.
            input.last_layout = (!input.content.is_empty()).then_some(laid);
            input.last_bounds = Some(bounds);
            input.scroll = scroll;
        });
    }
}

impl Render for TextInput {
    fn render(&mut self, _window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        div()
            .id("text-input")
            .flex()
            .role(gpui::Role::TextInput)
            .aria_label(self.placeholder.clone())
            .aria_value(self.shown())
            .key_context(if self.max_rows > 1 { "TextInput Lines" } else { "TextInput" })
            .track_focus(&self.focus_handle(cx))
            .cursor(CursorStyle::IBeam)
            .on_action(cx.listener(Self::backspace))
            .on_action(cx.listener(Self::delete))
            .on_action(cx.listener(Self::left))
            .on_action(cx.listener(Self::right))
            .on_action(cx.listener(Self::select_left))
            .on_action(cx.listener(Self::select_right))
            .on_action(cx.listener(Self::up))
            .on_action(cx.listener(Self::down))
            .on_action(cx.listener(Self::newline))
            .when(self.max_rows > 1, |el| el.on_action(cx.listener(Self::select_up)).on_action(cx.listener(Self::select_down)))
            .on_action(cx.listener(Self::select_all))
            .on_action(cx.listener(Self::home))
            .on_action(cx.listener(Self::end))
            .on_action(cx.listener(Self::show_character_palette))
            .on_action(cx.listener(Self::paste))
            .on_action(cx.listener(Self::cut))
            .on_action(cx.listener(Self::copy))
            .on_mouse_down(MouseButton::Left, cx.listener(Self::on_mouse_down))
            .on_mouse_up(MouseButton::Left, cx.listener(Self::on_mouse_up))
            .on_mouse_up_out(MouseButton::Left, cx.listener(Self::on_mouse_up))
            .on_mouse_move(cx.listener(Self::on_mouse_move))
            .bg(self.colors.bg)
            .text_color(self.colors.text)
            .line_height(px(22.))
            .child(
                div()
                    .min_h(px(36.))
                    .w_full()
                    .px(px(8.))
                    .py(px(7.))
                    .bg(self.colors.bg)
                    .child(TextElement { input: cx.entity() }),
            )
    }
}

impl Focusable for TextInput {
    fn focus_handle(&self, _: &App) -> FocusHandle {
        self.focus_handle.clone()
    }
}

impl TextInput {
    pub fn new(placeholder: &str, cx: &mut Context<Self>) -> Self {
        TextInput {
            focus_handle: cx.focus_handle().tab_stop(true),
            content: "".into(),
            placeholder: placeholder.to_string().into(),
            selected_range: 0..0,
            selection_reversed: false,
            marked_range: None,
            last_layout: None,
            last_bounds: None,
            max_rows: 1,
            takes_files: false,
            secret: false,
            scroll: Point::default(),
            is_selecting: false,
            colors: InputColors::default(),
        }
    }

    /// A box that wraps, where Enter makes a new line, and that grows to this many rows before it scrolls.
    pub fn multiline(placeholder: &str, rows: usize, cx: &mut Context<Self>) -> Self {
        Self { max_rows: rows.max(2), ..Self::new(placeholder, cx) }
    }

    pub fn with_files(self) -> Self {
        Self { takes_files: true, ..self }
    }

    pub fn secret(placeholder: &str, cx: &mut Context<Self>) -> Self {
        Self { secret: true, ..Self::new(placeholder, cx) }
    }

    /// What may be seen of the text. As long as the text itself, so places in one are places in the other.
    fn shown(&self) -> SharedString {
        if self.secret { "*".repeat(self.content.len()).into() } else { self.content.clone() }
    }

    fn allowed<'a>(&self, text: &'a str) -> std::borrow::Cow<'a, str> {
        if self.secret { text.chars().filter(char::is_ascii_graphic).collect::<String>().into() } else { text.into() }
    }

    pub fn text(&self) -> SharedString {
        self.content.clone()
    }

    /// Replaces the text and puts the caret at the end (voice dictation, settings fields).
    pub fn set_text(&mut self, text: &str, cx: &mut Context<Self>) {
        self.content = text.to_string().into();
        let end = self.content.len();
        self.selected_range = end..end;
        self.selection_reversed = false;
        self.marked_range = None;
        cx.notify();
    }

    pub fn take_text(&mut self, window: &Window, cx: &mut Context<Self>) -> String {
        let text = self.content.to_string();
        self.reset(window, cx);
        text
    }
}

/// In a box with several lines Enter makes a new one, so nothing is sent by accident.
pub(crate) fn enter_keys() -> [gpui::KeyBinding; 4] {
    let send = if cfg!(target_os = "macos") { "cmd-enter" } else { "ctrl-enter" };
    [
        gpui::KeyBinding::new("shift-enter", Newline, Some("TextInput")),
        gpui::KeyBinding::new("enter", crate::Submit, Some("TextInput")),
        gpui::KeyBinding::new("enter", Newline, Some("TextInput && Lines")),
        gpui::KeyBinding::new(send, crate::Submit, Some("TextInput")),
    ]
}

#[cfg(test)]
mod tests {
    use super::*;
    use gpui::{Entity, TestAppContext};

    struct Form {
        lines: Entity<TextInput>,
        one: Entity<TextInput>,
        sent: usize,
    }

    impl Render for Form {
        fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
            div().on_action(cx.listener(|this, _: &crate::Submit, _, _| this.sent += 1)).child(self.lines.clone()).child(self.one.clone())
        }
    }

    #[gpui::test]
    fn enter_adds_a_line_and_only_ctrl_enter_sends(cx: &mut TestAppContext) {
        cx.update(|cx| cx.bind_keys(enter_keys()));
        let (form, cx) = cx.add_window_view(|_, cx| Form { lines: cx.new(|cx| TextInput::multiline("", 8, cx)), one: cx.new(|cx| TextInput::new("", cx)), sent: 0 });
        let (lines, one) = form.read_with(cx, |form, _| (form.lines.clone(), form.one.clone()));
        cx.update(|window, cx| window.focus(&lines.focus_handle(cx), cx));
        cx.run_until_parked();
        cx.simulate_input("a");
        cx.simulate_keystrokes("enter");
        cx.simulate_input("b");
        assert_eq!((lines.read_with(cx, |input, _| input.text().to_string()), form.read_with(cx, |form, _| form.sent)), ("a\nb".to_string(), 0));
        cx.simulate_keystrokes(if cfg!(target_os = "macos") { "cmd-enter" } else { "ctrl-enter" });
        assert_eq!((lines.read_with(cx, |input, _| input.text().to_string()), form.read_with(cx, |form, _| form.sent)), ("a\nb".to_string(), 1));
        // A field with one line still confirms with Enter.
        cx.update(|window, cx| window.focus(&one.focus_handle(cx), cx));
        cx.run_until_parked();
        cx.simulate_keystrokes("enter");
        assert_eq!(form.read_with(cx, |form, _| form.sent), 2);
    }
}
