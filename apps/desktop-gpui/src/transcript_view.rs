//! The conversation: agent replies as formatted text, tool calls as one-line rows that open, approvals,
//! and the message box under them. Shared by Chat, Dev and Cowork.
use super::*;
use crate::markdown::{Block, Inline, Marks};
use gpui::{ClipboardItem, FontStyle, HighlightStyle, StyledText, UnderlineStyle};
use theme::mixed;
use widgets::control;

/// Reading width of the Chat column, about 90 characters.
const COLUMN: f32 = 780.;
/// Closer to the end than this counts as "at the bottom", so new text keeps scrolling.
const NEAR_END: f32 = 80.;

fn styled(t: &Theme, body: &Inline) -> StyledText {
    let marks = body.spans.iter().map(|(range, marks)| (range.clone(), highlight(t, *marks)));
    StyledText::new(body.text.clone()).with_highlights(marks.collect::<Vec<_>>())
}

fn highlight(t: &Theme, marks: Marks) -> HighlightStyle {
    HighlightStyle {
        color: (marks.code || marks.link).then(|| t.accent.into()),
        background_color: marks.code.then(|| t.panel_2.into()),
        font_weight: marks.bold.then_some(FontWeight::SEMIBOLD),
        font_style: marks.italic.then_some(FontStyle::Italic),
        underline: marks.link.then(|| UnderlineStyle { thickness: px(1.), color: None, wavy: false }),
        ..Default::default()
    }
}

#[cfg(test)]
mod tests {
    use super::names_a_file;

    #[test]
    fn only_file_tools_offer_to_open_a_file() {
        assert!(names_a_file("read", "src/a.py") && names_a_file("edit", "a.rs") && names_a_file("Write", "a.md"));
        assert!(!names_a_file("bash", "python a.py") && !names_a_file("read", "src") && !names_a_file("read", ""));
    }
}

/// Tools that work on one file, and are shown with its path.
fn names_a_file(tool: &str, target: &str) -> bool {
    let tool = tool.to_lowercase();
    !target.is_empty() && ["read", "write", "edit", "patch"].iter().any(|word| tool.contains(word)) && std::path::Path::new(target).extension().is_some()
}

fn copy_button(t: &Theme, id: String, name: &'static str, text: String, cx: &mut Context<Shell>) -> AnyElement {
    let hover = t.text;
    control(t, SharedString::from(id), name)
        .px(px(6.))
        .min_h(px(28.))
        .flex()
        .items_center()
        .rounded(px(widgets::R_SMALL))
        .border_1()
        .border_color(alpha(t.line, 0.0))
        .text_size(px(12.))
        .text_color(t.muted)
        .hover(move |style| style.text_color(hover))
        .child("Copy")
        .on_click(cx.listener(move |this, _, _, cx| {
            cx.write_to_clipboard(ClipboardItem::new_string(text.clone()));
            this.toast("Copied", Tone::Ok);
            cx.notify();
        }))
        .into_any_element()
}

/// Marks the first step of a folded row in the set of open rows.
const FOLD: u64 = 1 << 63;

/// A square button with a picture. Its name is for screen readers and stands in the tooltip.
fn icon_button(t: &Theme, id: &'static str, name: &'static str, picture: Icon, color: gpui::Rgba) -> gpui::Stateful<gpui::Div> {
    let hover = t.panel_2;
    widgets::control(t, id, name)
        .flex_none()
        .size(px(30.))
        .flex()
        .items_center()
        .justify_center()
        .rounded(px(widgets::R_SMALL))
        .border_1()
        .border_color(t.edge())
        .bg(widgets::sheen(t))
        .hover(move |style| style.bg(hover))
        .child(icon(picture, 17., color))
}

impl Shell {
    /// While the microphone is on: how loud it is, and the words so far. Older words step back.
    fn recording(&self, t: &Theme, pulse: f32) -> AnyElement {
        let ready = self.voice_state == VoiceState::Listening;
        let missing = voice::BARS.saturating_sub(self.heard.levels.len());
        let bars = std::iter::repeat_n(0., missing).chain(self.heard.levels.iter().copied()).map(|level: f32| {
            // Speech is quiet on this scale, so the lower half gets most of the height.
            div().w(px(3.)).h(px(3. + 25. * level.sqrt())).rounded_full().bg(if level > 0.02 { t.accent } else { t.edge() })
        });
        let words: Vec<(String, bool)> = self.heard.text.split_whitespace().map(|word| (word.to_string(), false)).chain(self.heard.part.split_whitespace().map(|word| (word.to_string(), true))).collect();
        let count = words.len();
        let shown = words.into_iter().enumerate().skip(count.saturating_sub(40)).map(|(at, (word, open))| {
            let age = (count - at) as f32 / 40.;
            div().text_color(mixed(t.text, t.muted, (age * 1.4).min(1.))).when(open, |el| el.italic()).child(word)
        });
        div()
            .id("recording")
            .role(gpui::Role::Status)
            .aria_label(if self.heard.text.is_empty() { "Recording".to_string() } else { self.heard.text.clone() })
            .mx(px(8.))
            .mt(px(8.))
            .p(px(10.))
            .rounded(px(widgets::R_SMALL))
            .bg(alpha(t.accent, 0.08))
            .flex()
            .flex_col()
            .gap(px(8.))
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(10.))
                    .child(div().size(px(8.)).flex_none().rounded_full().bg(alpha(t.danger, pulse)))
                    .child(div().h(px(28.)).flex_1().min_w_0().overflow_hidden().flex().items_center().gap(px(2.)).children(bars))
                    .child(div().flex_none().text_size(px(12.)).text_color(t.muted).child(if ready { "Recording" } else { "Starting" })),
            )
            .child(if count == 0 {
                div().text_size(px(13.)).text_color(t.muted).child(if ready { "Speak now. Your words show up here." } else { "Getting the microphone ready." })
            } else {
                div().max_h(px(88.)).overflow_hidden().flex().flex_wrap().gap_x(px(4.)).text_size(px(13.)).children(shown)
            })
            .into_any_element()
    }

    pub(crate) fn at_end(&self) -> bool {
        let handle = &self.transcript_scroll;
        handle.max_offset().y + handle.offset().y <= px(NEAR_END)
    }

    fn blocks(&self, t: &Theme, id: u64, blocks: &[Block], cx: &mut Context<Self>) -> AnyElement {
        let base = self.prefs.text_size as f32;
        let mut col = div().flex().flex_col().gap(px(8.)).line_height(relative(1.55));
        for (i, block) in blocks.iter().enumerate() {
            col = match block {
                Block::Heading(level, body) => col.child(
                    div()
                        .pt(px(if i == 0 { 0. } else { 6. }))
                        .font_family(DISPLAY)
                        .font_weight(FontWeight::SEMIBOLD)
                        .text_size(px(base + match level { 1 => 6., 2 => 4., 3 => 2., _ => 0. }))
                        .line_height(relative(1.3))
                        .child(styled(t, body)),
                ),
                Block::Para(body) => col.child(div().child(styled(t, body))),
                Block::Item { marker, depth, body } => col.child(
                    div()
                        .flex()
                        .gap(px(8.))
                        .pl(px(4. + *depth as f32 * 18.))
                        .child(div().flex_none().min_w(px(14.)).text_color(t.muted).child(marker.clone()))
                        .child(div().flex_1().min_w_0().child(styled(t, body))),
                ),
                Block::Quote(body) => col.child(
                    div().pl(px(12.)).border_l_1().border_color(t.muted).text_color(t.muted).child(styled(t, body)),
                ),
                Block::Rule => col.child(div().h(px(1.)).my(px(4.)).bg(t.line)),
                Block::Code { lang, text } => col.child(
                    div()
                        .rounded(px(widgets::R_CARD))
                        .border_1()
                        .border_color(t.line)
                        .bg(t.code)
                        .child(
                            div()
                                .flex()
                                .items_center()
                                .justify_between()
                                .pl(px(12.))
                                .pr(px(6.))
                                .py(px(3.))
                                .border_b_1()
                                .border_color(t.line)
                                .child(div().font_family(MONO).text_size(px(11.)).text_color(t.muted).child(if lang.is_empty() { "text".to_string() } else { lang.clone() }))
                                .child(div().flex().items_center().children(self.code_buttons(t, &format!("{id}-{i}"), text, cx)).child(copy_button(t, format!("copy-{id}-{i}"), "Copy this code", text.clone(), cx))),
                        )
                        .child(
                            div()
                                .id(SharedString::from(format!("code-{id}-{i}")))
                                .overflow_x_scroll()
                                .px(px(12.))
                                .py(px(10.))
                                .font_family(MONO)
                                .text_size(px(base - 1.))
                                .line_height(relative(1.45))
                                .whitespace_nowrap()
                                .flex()
                                .flex_col()
                                // An empty line needs a character or it collapses.
                                .children(text.lines().map(|line| div().flex_none().child(if line.is_empty() { " ".to_string() } else { line.replace('\t', "    ") }))),
                        ),
                ),
                Block::Table(rows) => {
                    let columns = rows.iter().map(Vec::len).max().unwrap_or(1);
                    let mut table = div().rounded(px(widgets::R_CARD)).border_1().border_color(t.line).overflow_hidden().text_size(px(base - 1.));
                    for (r, row) in rows.iter().enumerate() {
                        let mut line = div().flex().when(r > 0, |el| el.border_t_1().border_color(t.line)).when(r == 0, |el| {
                            el.bg(t.panel_2).font_weight(FontWeight::SEMIBOLD)
                        });
                        for c in 0..columns {
                            let cell = div().flex_1().min_w_0().px(px(10.)).py(px(5.));
                            line = line.child(match row.get(c) {
                                Some(body) => cell.child(styled(t, body)),
                                None => cell,
                            });
                        }
                        table = table.child(line);
                    }
                    col.child(table)
                }
            };
        }
        col.into_any_element()
    }

    /// What else you can do with a piece of code from a reply, besides copying it.
    fn code_buttons(&self, t: &Theme, id: &str, text: &str, cx: &mut Context<Self>) -> Vec<AnyElement> {
        let small = |name: String, words: &'static str| {
            let bright = t.text;
            control(t, SharedString::from(name), words).px(px(6.)).min_h(px(28.)).flex().items_center().rounded(px(widgets::R_SMALL)).border_1().border_color(alpha(t.line, 0.)).text_size(px(12.)).text_color(t.muted).hover(move |style| style.text_color(bright)).child(words)
        };
        let mut out = Vec::new();
        if self.editor().is_some() {
            let code = text.to_string();
            out.push(
                small(format!("insert-{id}"), "Insert").tooltip(tip(t, "Puts it at the cursor in the open file, or over what you selected. You can undo it")).on_click(cx.listener(move |this, _, window, cx| {
                    this.insert_code(&code, window, cx);
                    cx.notify();
                })).into_any_element(),
            );
        }
        // One line only: several could start running before you have read them.
        let line = text.trim();
        if self.space.terminal().is_some() && !line.is_empty() && !line.contains(['\n', '\r']) {
            let line = line.to_string();
            out.push(
                small(format!("term-{id}"), "To terminal").tooltip(tip(t, "Types it into your terminal. It runs when you press Enter there")).on_click(cx.listener(move |this, _, window, cx| {
                    if let Some(term) = this.space.terminal() {
                        term.paste(&line);
                    }
                    this.show_view(View::Terminal, window, cx);
                })).into_any_element(),
            );
        }
        out
    }

    fn insert_code(&mut self, code: &str, window: &mut Window, cx: &mut Context<Self>) {
        let Some(editor) = self.editor().cloned() else { return };
        self.set_tab(Tab::Dev);
        (self.diff_of, self.studio.sides, self.picture) = (None, None, None);
        editor.update(cx, |editor, cx| {
            let range = editor.buffer.selection();
            editor.propose(range, code, cx);
        });
        window.focus(&editor.focus_handle(cx), cx);
    }

    fn tool_row(&self, t: &Theme, line: &Line, cx: &mut Context<Self>) -> AnyElement {
        let id = line.id;
        let open = self.open_tools.contains(&id);
        let denied = line.text.starts_with("Not run: ");
        let (mark, color) = match line.ok {
            None => ("running", t.accent),
            Some(true) => ("", t.ok),
            Some(false) => (if denied { "not run" } else { "failed" }, t.danger),
        };
        let (verb, target) = steps::say(&line.title, line.ok);
        let first = line.text.lines().find(|l| !l.trim().is_empty()).unwrap_or("").trim().to_string();
        let hover = t.panel;
        let head = control(t, SharedString::from(format!("tool-{id}")), format!("{} {verb} {target} {mark}", if open { "Close" } else { "Open" }))
            .flex()
            .items_center()
            .gap(px(8.))
            .px(px(8.))
            .py(px(4.))
            .rounded(px(widgets::R_SMALL))
            .border_1()
            .border_color(alpha(t.line, 0.0))
            .hover(move |style| style.bg(hover))
            .text_size(px(13.))
            .child(div().flex_none().text_color(t.muted).child(verb))
            .child(div().flex_none().max_w(relative(0.6)).truncate().font_family(MONO).text_size(px(12.)).child(target))
            // What came back matters most when it went wrong.
            .child(div().flex_1().min_w_0().truncate().font_family(MONO).text_size(px(12.)).text_color(t.muted).child(if open || line.ok != Some(false) { String::new() } else { first }))
            .when(!mark.is_empty(), |el| el.child(div().flex_none().text_size(px(12.)).text_color(color).child(mark)))
            .when(!line.text.is_empty(), |el| el.child(div().flex_none().text_color(t.muted).child(if open { "▴" } else { "▾" })))
            .on_click(cx.listener(move |this, _, _, cx| {
                if !this.open_tools.remove(&id) {
                    this.open_tools.insert(id);
                }
                cx.notify();
            }));
        div()
            .flex()
            .flex_col()
            .child(head)
            .when(open && !line.text.is_empty(), |el| {
                el.child(
                    div()
                        .mt(px(4.))
                        .rounded(px(widgets::R_CARD))
                        .border_1()
                        .border_color(t.line)
                        .bg(t.code)
                        .child(div().flex().justify_end().px(px(6.)).pt(px(3.)).children(self.tool_buttons(t, line, cx)).child(copy_button(t, format!("copy-tool-{id}"), "Copy this output", line.text.clone(), cx)))
                        .child(
                            div()
                                .id(SharedString::from(format!("tool-out-{id}")))
                                .max_h(px(320.))
                                .overflow_y_scroll()
                                .px(px(12.))
                                .pb(px(10.))
                                .font_family(MONO)
                                .text_size(px(12.))
                                .text_color(t.muted)
                                .child(line.text.clone()),
                        ),
                )
            })
            .into_any_element()
    }

    /// Several finished steps as one line.
    fn fold_row(&self, t: &Theme, lines: &[Line], open: bool, cx: &mut Context<Self>) -> AnyElement {
        let id = lines[0].id | FOLD;
        let failed = lines.iter().filter(|line| line.ok == Some(false)).count();
        let text = steps::sum_up(lines);
        let hover = t.panel;
        control(t, SharedString::from(format!("steps-{id}")), format!("{} {} steps: {text}", if open { "Close" } else { "Open" }, lines.len()))
            .aria_expanded(open)
            .flex()
            .items_center()
            .gap(px(8.))
            .px(px(8.))
            .py(px(4.))
            .rounded(px(widgets::R_SMALL))
            .border_1()
            .border_color(alpha(t.line, 0.0))
            .hover(move |style| style.bg(hover))
            .text_size(px(13.))
            .text_color(t.muted)
            .child(div().flex_1().min_w_0().truncate().child(text))
            .when(failed > 0, |el| el.child(div().flex_none().text_size(px(12.)).text_color(t.danger).child(format!("{failed} failed"))))
            .child(div().flex_none().child(if open { "▴" } else { "▾" }))
            .on_click(cx.listener(move |this, _, _, cx| {
                if !this.open_tools.remove(&id) {
                    this.open_tools.insert(id);
                }
                cx.notify();
            }))
            .into_any_element()
    }

    /// For a page that has nothing to show because the engine is not running.
    pub(crate) fn engine_state(&self, t: &Theme, cx: &mut Context<Self>) -> Option<AnyElement> {
        (!matches!(self.engine, Engine::Ready)).then(|| div().size_full().flex().child(self.empty_state(t, true, cx)).into_any_element())
    }

    fn empty_state(&self, t: &Theme, compact: bool, cx: &mut Context<Self>) -> AnyElement {
        let center = div().flex_1().min_w_0().flex().flex_col().items_center().justify_center().gap(px(12.)).px(px(20.));
        match &self.engine {
            Engine::Starting => center.text_color(t.muted).child("Starting the local engine.").into_any_element(),
            Engine::Failed(err) => center
                .child(div().text_color(t.danger).child("The engine did not start."))
                .child(div().w_full().max_w(px(560.)).text_center().text_size(px(12.)).text_color(t.muted).child(err.clone()))
                .child(primary(t, if compact { "restart-c" } else { "restart" }, "Start the engine again", true).on_click(cx.listener(|this, _, _, cx| {
                    this.restart_engine();
                    cx.notify();
                })))
                .into_any_element(),
            Engine::Ready if compact => center
                .text_color(t.muted)
                .text_size(px(13.))
                .child(div().w_full().text_center().child(if self.tab == Tab::Cowork { "The Lead's work shows here once a loop starts." } else { "Ask about this folder. Replies and tool calls show here." }))
                .into_any_element(),
            Engine::Ready => {
                let folder = std::path::Path::new(&self.project_root).file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| self.project_root.clone());
                let starters = [
                    ("start-explain", "Explain this project", "Read this project and explain what it does, how it is laid out, and how to run it."),
                    ("start-review", "Review recent changes", "Look at the uncommitted changes in this folder and point out bugs or risky parts."),
                    ("start-tests", "Find missing tests", "Find the most important code in this project that has no tests, and suggest which to write first."),
                ];
                let mut row = div().flex().flex_wrap().justify_center().gap(px(8.));
                for (id, text, prompt) in starters {
                    row = row.child(ghost(t, id, text).tooltip(tip(t, "Puts this question in the box. You press Send.")).on_click(cx.listener(move |this, _, window, cx| {
                        // Added after a draft, never over it.
                        let draft = this.composer.read(cx).text().trim().to_string();
                        let text = if draft.is_empty() { prompt.to_string() } else { format!("{draft}\n{prompt}") };
                        this.composer.update(cx, |input, cx| input.set_text(&text, cx));
                        window.focus(&this.composer.focus_handle(cx), cx);
                        cx.notify();
                    })));
                }
                let echo = self.selected_model().as_deref() == Some(ECHO_ROUTE);
                center
                    .child(div().font_family(DISPLAY).text_size(px(26.)).font_weight(FontWeight::SEMIBOLD).child(format!("Working in {folder}")))
                    .child(div().text_color(t.muted).child("Ask a question, type / for commands, or start with one of these."))
                    .child(row)
                    .when(echo, |el| {
                        el.child(
                            div()
                                .mt(px(8.))
                                .flex()
                                .items_center()
                                .gap(px(10.))
                                .text_size(px(12.))
                                .text_color(t.muted)
                                .child("The offline test model is selected. It only repeats what you type.")
                                .child(ghost(t, "start-model", "Choose a model").on_click(cx.listener(|this, _, window, cx| {
                                    this.open_models(window, cx);
                                    cx.notify();
                                }))),
                        )
                    })
                    .into_any_element()
            }
        }
    }

    /// The lines of one conversation, one below the other.
    fn tool_buttons(&self, t: &Theme, line: &Line, cx: &mut Context<Self>) -> Vec<AnyElement> {
        let small = |name: String, words: &'static str| ghost(t, SharedString::from(name), words).px(px(6.)).py(px(2.)).mr(px(4.)).text_size(px(12.));
        let (tool, target) = line.title.split_once("  ").unwrap_or((&line.title, ""));
        let mut out = Vec::new();
        if names_a_file(tool, target) && !line.text.starts_with("ENOENT") {
            let path = target.to_string();
            out.push(small(format!("tool-open-{}", line.id), "Open file").on_click(cx.listener(move |this, _, window, cx| {
                this.set_tab(Tab::Dev);
                this.open_file(path.clone(), cx);
                this.focus_main(window, cx);
                cx.notify();
            })).into_any_element());
        }
        if line.ok == Some(false) {
            let words = format!("This went wrong: {tool} {target}\n{}\nFind out why, and fix it.", activity::last_part(&line.text));
            out.push(small(format!("tool-fix-{}", line.id), "Ask to fix it").tooltip(tip(t, "Puts what went wrong into the message box")).on_click(cx.listener(move |this, _, window, cx| this.tell_agent(&words, window, cx))).into_any_element());
        }
        out
    }

    pub(crate) fn conversation(&self, t: &Theme, lines: &[Line], compact: bool, cx: &mut Context<Self>) -> gpui::Div {
        let mut col = div().w_full().flex().flex_col().gap(px(if compact { 10. } else { 14. })).when(!compact, |el| el.max_w(px(COLUMN)));
        let rows = steps::runs(lines, self.busy());
        for (at, line) in lines.iter().enumerate() {
            if let Some(row) = rows.iter().find(|row| row.contains(&at)) {
                let open = self.open_tools.contains(&(lines[row.start].id | FOLD));
                if at == row.start {
                    col = col.child(self.fold_row(t, &lines[row.clone()], open, cx));
                }
                if open {
                    col = col.child(div().pl(px(16.)).child(self.tool_row(t, line, cx)));
                }
                continue;
            }
            let id = line.id;
            // A command expands to pages of instructions. The start is enough to recognise it.
            let (long, open) = (line.text.len() > 1500, self.open_tools.contains(&id));
            col = col.child(match line.who {
                Who::You => div()
                    .flex()
                    .justify_end()
                    .child(
                        div()
                            .max_w(relative(0.88))
                            .px(px(12.))
                            .py(px(8.))
                            .rounded(px(widgets::R_CARD))
                            .bg(t.panel_2)
                            .border_1()
                            .border_color(t.line)
                            .line_height(relative(1.5))
                            .when(Some(id) == self.pending.as_ref().map(|(line, _)| *line), |el| el.opacity(0.7))
                            .child(if long && !open { format!("{}...", line.text.chars().take(600).collect::<String>()) } else { line.text.clone() })
                            .when(long, |el| {
                                el.child(ghost(t, SharedString::from(format!("more-{id}")), if open { "Show less" } else { "Show all" }).mt(px(8.)).on_click(cx.listener(move |this, _, _, cx| {
                                    if !this.open_tools.remove(&id) {
                                        this.open_tools.insert(id);
                                    }
                                    cx.notify();
                                })))
                            }),
                    )
                    .into_any_element(),
                Who::Agent => div()
                    .flex()
                    .flex_col()
                    .gap(px(4.))
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .justify_between()
                            .child(div().min_w_0().truncate().text_size(px(12.)).text_color(t.muted).child(if line.title.is_empty() { "Agent".to_string() } else { line.title.clone() }))
                            .child(copy_button(t, format!("copy-{id}"), "Copy this reply", line.text.clone(), cx)),
                    )
                    .child(match &line.blocks {
                        Some(blocks) => self.blocks(t, id, blocks, cx),
                        None => div().child(line.text.clone()).into_any_element(),
                    })
                    .into_any_element(),
                Who::Tool => self.tool_row(t, line, cx),
                Who::Note if line.ok == Some(false) => div()
                    .px(px(12.))
                    .py(px(8.))
                    .rounded(px(widgets::R_CARD))
                    .border_1()
                    .border_color(alpha(t.danger, 0.5))
                    .text_size(px(13.))
                    .text_color(t.danger)
                    .flex()
                    .flex_col()
                    .gap(px(8.))
                    .child(line.text.clone())
                    .children(self.stuck_button(t, line.id, cx))
                    .into_any_element(),
                Who::Note => div()
                    .text_size(px(12.))
                    .text_color(t.muted)
                    .child(line.text.clone())
                    .into_any_element(),
            });
        }
        col
    }

    pub(crate) fn transcript(&self, t: &Theme, compact: bool, cx: &mut Context<Self>) -> AnyElement {
        let failed = matches!(self.engine, Engine::Failed(_));
        if self.refreshing && self.lines.is_empty() && !failed {
            return div().flex_1().min_h_0().flex().justify_center().px(px(28.)).py(px(24.)).child(div().w_full().max_w(px(COLUMN)).child(widgets::skeleton(t, 6))).into_any_element();
        }
        if self.lines.is_empty() {
            return div().flex_1().min_h_0().flex().child(self.empty_state(t, compact, cx)).into_any_element();
        }
        let mut col = self.conversation(t, &self.lines, compact, cx);
        if failed {
            col = col.child(div().flex().child(self.empty_state(t, compact, cx)));
        }
        // Asking again costs a turn, so it is a button and never happens by itself.
        if !self.busy() && !self.refreshing && self.lines.last().is_some_and(|line| line.who == Who::Agent || line.ok == Some(false)) && self.lines.iter().any(|line| line.who == Who::You) {
            col = col.child(div().flex().child(ghost(t, if compact { "again-c" } else { "again" }, "Ask again").px(px(8.)).py(px(2.)).text_size(px(12.)).tooltip(tip(t, "Sends your last message once more, to the model chosen below")).on_click(cx.listener(|this, _, _, cx| {
                this.ask_again(cx);
                cx.notify();
            }))));
        }
        if self.refreshing {
            col = col.child(div().text_size(px(12.)).text_color(t.muted).child("Refreshing."));
        } else if self.busy() && !self.live {
            col = col.child(div().text_size(px(12.)).text_color(t.muted).child(if self.stopping {
                "Stopping."
            } else if self.approval.is_some() {
                "Waiting for your answer."
            } else {
                "Working."
            }));
        }
        div()
            .flex_1()
            .min_h_0()
            .relative()
            .flex()
            .flex_col()
            .child(
                div()
                    .id(if compact { "transcript-compact" } else { "transcript" })
                    .flex_1()
                    .min_h_0()
                    .overflow_y_scroll()
                    .track_scroll(&self.transcript_scroll)
                    .child(div().flex().justify_center().px(px(if compact { 14. } else { 28. })).py(px(16.)).child(col)),
            )
            .when(!self.at_end(), |el| {
                el.child(
                    div().absolute().bottom(px(10.)).left_0().right_0().flex().justify_center().child(
                        ghost(t, if compact { "jump-c" } else { "jump" }, "Jump to latest").occlude().bg(t.panel_2).shadow_md().on_click(cx.listener(|this, _, _, cx| {
                            this.transcript_scroll.scroll_to_bottom();
                            cx.notify();
                        })),
                    ),
                )
            })
            .into_any_element()
    }

    /// Messages the agent has not read yet.
    fn waiting_list(&self, t: &Theme, cx: &mut Context<Self>) -> Option<AnyElement> {
        (!self.waiting.is_empty()).then(|| {
            div()
                .px(px(12.))
                .pt(px(8.))
                .flex()
                .flex_col()
                .gap(px(2.))
                .text_size(px(12.))
                .text_color(t.muted)
                .child(if self.selected_model().is_some_and(|route| route.starts_with("agent/")) { "The agent gets this when it has finished:" } else { "The agent reads this before its next step:" })
                .children(self.waiting.iter().enumerate().map(|(at, (id, text))| {
                    let id = id.clone();
                    let line = text.lines().next().unwrap_or("").to_string();
                    div().flex().items_center().gap(px(8.)).child(div().flex_1().min_w_0().truncate().text_color(t.text).child(line.clone())).child(
                        ghost(t, ("take-back", at), "Take back").text_size(px(12.)).aria_label(format!("Take back: {line}")).tooltip(tip(t, "Puts it back in the message box, if the agent has not read it")).on_click(cx.listener(move |this, _, _, cx| {
                            this.take_back(&id);
                            cx.notify();
                        })),
                    )
                }))
                .into_any_element()
        })
    }

    pub(crate) fn approval_bar(&self, t: &Theme, cx: &mut Context<Self>) -> Option<AnyElement> {
        let Some(ask) = self.approval.as_ref() else { return self.question_bar(t, cx) };
        Some(
            div()
                .id("approval")
                .role(gpui::Role::Dialog)
                .aria_label(format!("{} {}", steps::ask_title(&ask.tool), ask.detail))
                .flex_none()
                .flex()
                .flex_col()
                .gap(px(8.))
                .mx(px(16.))
                .mb(px(8.))
                .p(px(12.))
                .rounded(px(widgets::R_CARD))
                .bg(t.panel_2)
                .border_1()
                .border_color(t.accent)
                .child(div().font_weight(FontWeight::SEMIBOLD).child(match self.asks.len() {
                    0 => steps::ask_title(&ask.tool),
                    n => format!("{} ({n} more waiting)", steps::ask_title(&ask.tool)),
                }))
                .when(!ask.detail.is_empty(), |el| {
                    el.child(
                        div()
                            .id("approval-detail")
                            .max_h(px(140.))
                            .overflow_y_scroll()
                            .px(px(10.))
                            .py(px(6.))
                            .rounded(px(widgets::R_SMALL))
                            .bg(t.code)
                            .font_family(MONO)
                            .text_size(px(12.))
                            .child(ask.detail.clone()),
                    )
                })
                .when(ask.detail.len() > 500 || ask.detail.lines().count() > 6, |el| {
                    el.child(div().text_size(px(12.)).text_color(t.danger).child(format!("Long request ({} characters). Scroll the box to read all of it.", ask.detail.chars().count())))
                })
                .when(!ask.reason.is_empty(), |el| el.child(div().text_size(px(12.)).text_color(t.muted).child(ask.reason.clone())))
                .child(
                    div()
                        .flex()
                        .items_center()
                        .gap(px(8.))
                        .child(primary(t, "allow", "Allow", true).on_click(cx.listener(|this, _, _, cx| {
                            this.decide(true);
                            cx.notify();
                        })))
                        .child(menu_view::key_hint(t, "Ctrl+Y"))
                        .child(ghost(t, "deny", "Deny").on_click(cx.listener(|this, _, _, cx| {
                            this.decide(false);
                            cx.notify();
                        })))
                        .child(menu_view::key_hint(t, "Ctrl+N")),
                )
                .into_any_element(),
        )
    }

    /// A question from the agent. Picking an answer sends it as your next message; typing your own works too.
    fn question_bar(&self, t: &Theme, cx: &mut Context<Self>) -> Option<AnyElement> {
        let (question, options) = self.question.as_ref()?;
        let ready = !self.busy();
        Some(
            div()
                .id("question")
                .role(gpui::Role::Dialog)
                .aria_label(format!("The agent asks: {question}"))
                .flex_none()
                .flex()
                .flex_col()
                .gap(px(8.))
                .mx(px(16.))
                .mb(px(8.))
                .p(px(12.))
                .rounded(px(widgets::R_CARD))
                .bg(t.panel_2)
                .border_1()
                .border_color(t.line)
                .child(div().font_weight(FontWeight::SEMIBOLD).child(question.clone()))
                .child(div().flex().flex_col().items_start().gap(px(5.)).children(options.iter().enumerate().map(|(at, option)| {
                    let answer = option.clone();
                    ghost(t, ("answer", at), option.clone()).max_w_full().when(!ready, |el| el.text_color(t.muted).cursor_not_allowed()).on_click(cx.listener(move |this, _, _, cx| {
                        if !this.busy() {
                            // The agent wrote this, even if you once typed the same words.
                            this.typed.remove(&answer);
                            this.send_text(answer.clone(), cx);
                            // Not sent, because no model or engine is there: the question stays.
                            if this.pending.is_some() {
                                this.question = None;
                            }
                        }
                        cx.notify();
                    }))
                })))
                .child(div().text_size(px(12.)).text_color(t.muted).child(if ready { "Pick one, or write your own answer below. This does not allow any tool to run." } else { "You can answer as soon as the agent has finished writing." }))
                .into_any_element(),
        )
    }

    pub(crate) fn composer_row(&self, t: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let busy = self.busy();
        let ready = matches!(self.engine, Engine::Ready) && self.selected_model().is_some();
        let names: HashMap<&str, &str> = self.skills.iter().flatten().map(|row| (row.id.as_str(), row.name.as_str())).collect();
        let mut chips = div().flex().flex_wrap().items_center().gap(px(6.));
        for id in self.pinned.clone() {
            let name = names.get(id.as_str()).copied().unwrap_or(id.as_str()).to_string();
            let remove = id.clone();
            chips = chips.child(
                ghost(t, SharedString::from(format!("unpin-{id}")), format!("{name}  ×")).text_size(px(12.)).py(px(3.)).text_color(t.accent).tooltip(tip(t, "Remove this skill")).on_click(
                    cx.listener(move |this, _, _, cx| {
                        this.pinned.retain(|p| p != &remove);
                        cx.notify();
                    }),
                ),
            );
        }
        let listening = self.voice_state != VoiceState::Off;
        let pulse = if self.reduced { 1.0 } else { 0.55 + 0.45 * ((self.status_at.elapsed().as_millis() as f32 / 260.0).sin().abs()) };
        let model = match self.models.get(self.model_idx) {
            Some(row) => row.label.clone(),
            None if self.load_errors.contains_key("models") => "Models did not load".into(),
            None => "Loading models".into(),
        };
        let compact = self.tab == Tab::Dev;
        div()
            .flex_none()
            .flex()
            .justify_center()
            .px(px(if compact { 10. } else { 16. }))
            .pb(px(12.))
            .pt(px(4.))
            .child(
                div()
                    .w_full()
                    .when(self.tab == Tab::Chat, |el| el.max_w(px(COLUMN)))
                    .flex()
                    .flex_col()
                    .rounded(px(widgets::R_CARD))
                    .border_1()
                    .border_color(mixed(t.line, t.text, 0.12))
                    .bg(widgets::sheen(t))
                    .shadow_md()
                    // Files can be dropped anywhere on the box.
                    .on_drop(cx.listener(|this, paths: &gpui::ExternalPaths, _, cx| {
                        this.attach_files(paths.paths());
                        cx.notify();
                    }))
                    .drag_over::<gpui::ExternalPaths>({
                        let edge = t.accent;
                        move |style, _, _, _| style.border_color(edge)
                    })
                    .when(!self.pinned.is_empty(), |el| el.child(div().px(px(8.)).pt(px(8.)).child(chips)))
                    .children(self.attached_row(t, cx))
                    .when(listening, |el| el.child(self.recording(t, pulse)))
                    .when(self.tab == Tab::Cowork, |el| {
                        el.child(div().px(px(12.)).pt(px(8.)).text_size(px(12.)).text_color(t.muted).child("Goal for the loop, or one message to the Lead"))
                    })
                    .children(self.slash_list(t, cx))
                    .children(self.mention_list(t, cx))
                    .children(self.waiting_list(t, cx))
                    .child(
                        div()
                            .p(px(4.))
                            // While the list is open the arrows walk through it and Escape closes it.
                            .capture_action(cx.listener(|this, _: &input::Down, _, cx| {
                                if this.walk_slash(1, cx) {
                                    return cx.stop_propagation();
                                }
                                this.walk_mentions(1, cx)
                            }))
                            .capture_action(cx.listener(|this, _: &input::Up, _, cx| {
                                if this.walk_slash(-1, cx) {
                                    return cx.stop_propagation();
                                }
                                this.walk_mentions(-1, cx)
                            }))
                            .capture_action(cx.listener(|this, _: &FocusNext, _, cx| {
                                if this.fill_slash(cx) {
                                    cx.stop_propagation();
                                }
                            }))
                            .capture_action(cx.listener(|this, _: &Dismiss, _, cx| {
                                if this.close_slash(cx) {
                                    cx.stop_propagation();
                                    return cx.notify();
                                }
                                if !this.mentions(cx).is_empty() {
                                    this.studio.no_mentions = true;
                                    cx.stop_propagation();
                                    cx.notify();
                                }
                            }))
                            .child(self.composer.clone()),
                    )
                    .children(self.effort_choices(t, cx))
                    .child(
                        div()
                            .flex()
                            // In the narrow panel the model's name gives way, so Send stays on the line.
                            .when(!compact, |el| el.flex_wrap())
                            .items_center()
                            .gap(px(6.))
                            .px(px(8.))
                            .pb(px(8.))
                            // Before the button, so its lower edge sits on top of it.
                            .when(self.model_drop, |el| el.child(div().w(px(0.)).mr(px(-6.)).self_start().flex().items_start().child(self.model_dropdown(t, cx))))
                            .child(
                                ghost(t, "pick-model", format!("{model}  ▾"))
                                    .aria_label(format!("Model: {model}. Choose another"))
                                    .aria_expanded(self.model_drop)
                                    .max_w(px(if compact { 200. } else { 260. }))
                                    .min_w(px(56.))
                                    .flex_shrink(1.)
                                    .when(compact, |el| el.px(px(8.)).text_size(px(12.)))
                                    .truncate()
                                    .tooltip(tip(t, "Choose the model that answers"))
                                    .on_click(cx.listener(|this, _, window, cx| {
                                        if this.drop_closed.take().is_none_or(|at| at.elapsed() > Duration::from_millis(400)) {
                                            this.toggle_model_drop(window, cx);
                                        }
                                        cx.notify();
                                    })),
                            )
                            .child(icon_button(t, "attach", "Attach files", Icon::Clip, t.text).tooltip(tip(t, "Attach text files. You can also drop them on this box")).on_click(cx.listener(|this, _, _, cx| {
                                this.pick_files(cx);
                                cx.notify();
                            })))
                            .children(self.effort_button(t, compact, cx))
                            // The narrow panel has no room for it. Skills are in the "/" list there.
                            .when(!compact, |el| el.child(
                                ghost(t, "skills", "Skills").flex_none().tooltip(tip(t, "Pin up to four Infaix skills to your messages. Ctrl+/")).on_click(cx.listener(|this, _, window, cx| {
                                    this.open_skills(window, cx);
                                    cx.notify();
                                })),
                            ))
                            .when(voice::HERE, |el| {
                                el.child(
                                    icon_button(t, "mic", if listening { "Stop recording" } else { "Record your voice" }, if listening { Icon::Square } else { Icon::Mic }, if listening { t.danger } else { t.text })
                                        .when(listening, |el| el.border_color(t.danger))
                                        .tooltip(tip(t, if listening { "Stop. The text goes into the box, so you can check it first. Ctrl+Space" } else { "Dictate. Windows turns it into text on this computer. Ctrl+Space" }))
                                        .on_click(cx.listener(|this, _, _, cx| {
                                            this.toggle_voice(cx);
                                            cx.notify();
                                        })),
                                )
                            })
                            .child(div().flex_1())
                            .when(!compact, |el| el.children(self.context_meter(t, cx)))
                            .when(self.tab == Tab::Chat, |el| el.child(div().text_size(px(12.)).text_color(t.muted).child(widgets::shortcut(if busy { "Ctrl+Enter sends it to the working agent" } else { "Ctrl+Enter sends" }))))
                            .child(if busy {
                                primary(t, "stop", if self.stopping { "Stopping" } else { "Stop" }, !self.stopping)
                                    .flex_none()
                                    .tooltip(tip(t, "Stop this turn. Ctrl+."))
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.stop_turn();
                                        cx.notify();
                                    }))
                            } else if self.tab == Tab::Cowork {
                                // Start loop is the one filled button on that screen.
                                ghost(t, "send-lead", "Send to the Lead").on_click(cx.listener(|this, _, window, cx| this.submit_message(window, cx)))
                            } else {
                                primary(t, "send", "Send", ready).flex_none().tooltip(tip(t, "Send. Ctrl+Enter")).on_click(cx.listener(|this, _, window, cx| this.submit_message(window, cx)))
                            }),
                    ),
            )
            .into_any_element()
    }
}
