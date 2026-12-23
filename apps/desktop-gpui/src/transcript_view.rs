//! The conversation: agent replies as formatted text, tool calls as one-line rows that open, approvals,
//! and the message box under them. Shared by Chat, Dev and Cowork.
use super::*;
use crate::markdown::{Block, Inline, Marks};
use gpui::{ClipboardItem, FontStyle, HighlightStyle, StyledText, UnderlineStyle};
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

fn copy_button(t: &Theme, id: String, name: &'static str, text: String, cx: &mut Context<Shell>) -> AnyElement {
    let hover = t.text;
    control(t, SharedString::from(id), name)
        .px(px(6.))
        .min_h(px(28.))
        .flex()
        .items_center()
        .rounded(px(3.))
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

impl Shell {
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
                        .rounded(px(4.))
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
                                .child(copy_button(t, format!("copy-{id}-{i}"), "Copy this code", text.clone(), cx)),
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
                    let mut table = div().rounded(px(4.)).border_1().border_color(t.line).overflow_hidden().text_size(px(base - 1.));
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

    fn tool_row(&self, t: &Theme, line: &Line, cx: &mut Context<Self>) -> AnyElement {
        let id = line.id;
        let open = self.open_tools.contains(&id);
        let (mark, color) = match line.ok {
            None => ("run", t.accent),
            Some(true) => ("ok", t.ok),
            Some(false) => ("failed", t.danger),
        };
        let first = line.text.lines().find(|l| !l.trim().is_empty()).unwrap_or("").trim().to_string();
        let hover = t.panel;
        let head = control(t, SharedString::from(format!("tool-{id}")), format!("{} {}, {mark}", if open { "Close" } else { "Open" }, line.title))
            .flex()
            .items_center()
            .gap(px(8.))
            .px(px(8.))
            .py(px(4.))
            .rounded(px(3.))
            .border_1()
            .border_color(alpha(t.line, 0.0))
            .hover(move |style| style.bg(hover))
            .font_family(MONO)
            .text_size(px(12.))
            .child(div().flex_none().w(px(44.)).text_color(color).child(mark))
            .child(div().flex_none().max_w(relative(0.6)).truncate().child(line.title.clone()))
            .child(div().flex_1().min_w_0().truncate().text_color(t.muted).child(if open { String::new() } else { first }))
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
                        .rounded(px(4.))
                        .border_1()
                        .border_color(t.line)
                        .bg(t.code)
                        .child(div().flex().justify_end().px(px(6.)).pt(px(3.)).child(copy_button(t, format!("copy-tool-{id}"), "Copy this output", line.text.clone(), cx)))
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

    fn empty_state(&self, t: &Theme, compact: bool, cx: &mut Context<Self>) -> AnyElement {
        let center = div().flex_1().flex().flex_col().items_center().justify_center().gap(px(12.)).px(px(20.));
        match &self.engine {
            Engine::Starting => center.text_color(t.muted).child("Starting the local engine.").into_any_element(),
            Engine::Failed(err) => center
                .child(div().text_color(t.danger).child("The engine did not start."))
                .child(div().max_w(px(560.)).text_size(px(12.)).text_color(t.muted).child(err.clone()))
                .child(primary(t, if compact { "restart-c" } else { "restart" }, "Start the engine again", true).on_click(cx.listener(|this, _, _, cx| {
                    this.restart_engine();
                    cx.notify();
                })))
                .into_any_element(),
            Engine::Ready if compact => center
                .text_color(t.muted)
                .text_size(px(13.))
                .child(if self.tab == Tab::Cowork { "The Lead's work shows here once a loop starts." } else { "Ask about this folder. Replies and tool calls show here." })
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
                    .child(div().text_color(t.muted).child("Ask a question, or start with one of these."))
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

    pub(crate) fn transcript(&self, t: &Theme, compact: bool, cx: &mut Context<Self>) -> AnyElement {
        if self.refreshing && self.lines.is_empty() {
            return div().flex_1().min_h_0().flex().justify_center().px(px(28.)).py(px(24.)).child(div().w_full().max_w(px(COLUMN)).child(widgets::skeleton(t, 6))).into_any_element();
        }
        if self.lines.is_empty() {
            return div().flex_1().min_h_0().flex().child(self.empty_state(t, compact, cx)).into_any_element();
        }
        let mut col = div().w_full().flex().flex_col().gap(px(if compact { 10. } else { 14. })).when(!compact, |el| el.max_w(px(COLUMN)));
        for line in &self.lines {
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
                            .rounded(px(4.))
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
                            .child(div().min_w_0().truncate().font_family(MONO).text_size(px(11.)).text_color(t.muted).child(if line.title.is_empty() { "agent".to_string() } else { line.title.clone() }))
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
                    .rounded(px(4.))
                    .border_1()
                    .border_color(alpha(t.danger, 0.5))
                    .text_size(px(13.))
                    .text_color(t.danger)
                    .child(line.text.clone())
                    .into_any_element(),
                Who::Note => div()
                    .text_size(px(12.))
                    .text_color(t.muted)
                    .child(line.text.clone())
                    .into_any_element(),
            });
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

    pub(crate) fn approval_bar(&self, t: &Theme, cx: &mut Context<Self>) -> Option<AnyElement> {
        let ask = self.approval.as_ref()?;
        Some(
            div()
                .id("approval")
                .role(gpui::Role::Dialog)
                .aria_label(format!("The agent wants to run {}. {}", ask.tool, ask.detail))
                .flex_none()
                .flex()
                .flex_col()
                .gap(px(8.))
                .mx(px(16.))
                .mb(px(8.))
                .p(px(12.))
                .rounded(px(4.))
                .bg(t.panel_2)
                .border_1()
                .border_color(t.accent)
                .child(div().font_weight(FontWeight::SEMIBOLD).child(match self.asks.len() {
                    0 => format!("The agent wants to run {}", ask.tool),
                    n => format!("The agent wants to run {} ({n} more waiting)", ask.tool),
                }))
                .when(!ask.detail.is_empty(), |el| {
                    el.child(
                        div()
                            .id("approval-detail")
                            .max_h(px(140.))
                            .overflow_y_scroll()
                            .px(px(10.))
                            .py(px(6.))
                            .rounded(px(3.))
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
                        .gap(px(8.))
                        .child(primary(t, "allow", "Allow", true).tooltip(tip(t, "Ctrl+Y")).on_click(cx.listener(|this, _, _, cx| {
                            this.decide(true);
                            cx.notify();
                        })))
                        .child(ghost(t, "deny", "Deny").tooltip(tip(t, "Ctrl+N")).on_click(cx.listener(|this, _, _, cx| {
                            this.decide(false);
                            cx.notify();
                        }))),
                )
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
                    .rounded(px(4.))
                    .border_1()
                    .border_color(t.line)
                    .bg(t.panel)
                    .when(!self.pinned.is_empty(), |el| el.child(div().px(px(8.)).pt(px(8.)).child(chips)))
                    .when(listening, |el| {
                        el.child(
                            div()
                                .flex()
                                .items_center()
                                .gap(px(6.))
                                .px(px(10.))
                                .pt(px(8.))
                                .text_size(px(12.))
                                .text_color(t.muted)
                                .child(div().size(px(8.)).rounded_full().bg(alpha(t.danger, pulse)))
                                .child(if self.voice_state == VoiceState::Listening {
                                    "Listening on this computer. Speak, then press Ctrl+Space to stop."
                                } else {
                                    "Starting speech recognition."
                                }),
                        )
                    })
                    .when(self.tab == Tab::Cowork, |el| {
                        el.child(div().px(px(12.)).pt(px(8.)).text_size(px(12.)).text_color(t.muted).child("Goal for the loop, or one message to the Lead"))
                    })
                    .child(div().p(px(4.)).child(self.composer.clone()))
                    .child(
                        div()
                            .flex()
                            .flex_wrap()
                            .items_center()
                            .gap(px(6.))
                            .px(px(8.))
                            .pb(px(8.))
                            .child(
                                ghost(t, "pick-model", model.clone())
                                    .aria_label(format!("Model: {model}. Choose another"))
                                    .max_w(px(if compact { 150. } else { 260. }))
                                    .truncate()
                                    .tooltip(tip(t, "Choose the model that answers. Ctrl+Shift+M"))
                                    .on_click(cx.listener(|this, _, window, cx| {
                                        this.open_models(window, cx);
                                        cx.notify();
                                    })),
                            )
                            .child(
                                ghost(t, "skills", "Skills").tooltip(tip(t, "Pin up to four Infaix skills to your messages. Ctrl+/")).on_click(cx.listener(|this, _, window, cx| {
                                    this.open_skills(window, cx);
                                    cx.notify();
                                })),
                            )
                            .when(voice::HERE, |el| {
                                el.child(
                                    ghost(t, "mic", if listening { "Stop voice" } else { "Voice" })
                                        .when(listening, |el| el.border_color(t.danger).text_color(t.danger))
                                        .tooltip(tip(t, "Dictate offline with Windows speech recognition. Ctrl+Space"))
                                        .on_click(cx.listener(|this, _, _, cx| {
                                            this.toggle_voice();
                                            cx.notify();
                                        })),
                                )
                            })
                            .child(div().flex_1())
                            .when(self.tab == Tab::Chat, |el| el.child(div().text_size(px(12.)).text_color(t.muted).child("Shift+Enter for a new line")))
                            .child(if busy {
                                primary(t, "stop", if self.stopping { "Stopping" } else { "Stop" }, !self.stopping)
                                    .tooltip(tip(t, "Stop this turn. Ctrl+."))
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.stop_turn();
                                        cx.notify();
                                    }))
                            } else if self.tab == Tab::Cowork {
                                // Start loop is the one filled button on that screen.
                                ghost(t, "send-lead", "Send to the Lead").on_click(cx.listener(|this, _, window, cx| this.submit_message(window, cx)))
                            } else {
                                primary(t, "send", "Send", ready).on_click(cx.listener(|this, _, window, cx| this.submit_message(window, cx)))
                            }),
                    ),
            )
            .into_any_element()
    }
}
