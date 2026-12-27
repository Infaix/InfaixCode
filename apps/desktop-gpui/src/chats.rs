//! Chats and past agents: the list with search and pins, deleting with undo, names, and asking several models at once.
use super::*;
use widgets::control;

/// Models beside the first one. Every one of them costs a turn of its own.
const RIVALS: usize = 2;
/// How often the other models' answers are fetched while they are being written.
const PEEK: Duration = Duration::from_millis(1500);

/// Another model that gets the same question.
#[derive(Clone, Default)]
pub(crate) struct Rival {
    pub route: String,
    pub session: Option<String>,
    pub lines: Vec<Line>,
    pub busy: bool,
    pub error: Option<String>,
}

/// What the model list was opened for.
#[derive(Clone, Default, PartialEq)]
pub(crate) enum PickFor {
    #[default]
    Chat,
    Compare,
    Default,
    Mate(String),
    /// To join the order of Automatic.
    Order,
}

pub(crate) struct Chats {
    /// When each chat was last used, in seconds since 1970.
    pub at: HashMap<String, u64>,
    /// The engine has said which chats were already working when the app started.
    pub asked_running: bool,
    pub query: Entity<TextInput>,
    pub title: Entity<TextInput>,
    pub renaming: bool,
    /// The list of past agents over the agent panel.
    pub open: bool,
    pub rivals: Vec<Rival>,
    pub asked: Instant,
}

impl Chats {
    pub fn new(cx: &mut Context<Shell>) -> Self {
        let query = cx.new(|cx| TextInput::new("Search chats", cx));
        cx.observe(&query, |_, _, cx| cx.notify()).detach();
        Self { at: HashMap::new(), asked_running: false, query, title: cx.new(|cx| TextInput::new("Name of this chat", cx)), renaming: false, open: false, rivals: Vec::new(), asked: Instant::now() }
    }

    pub fn fields(&self) -> [&Entity<TextInput>; 2] {
        [&self.query, &self.title]
    }
}

/// Seconds since 1970 of a time like 2026-12-23T14:24:00.000Z.
pub(crate) fn seconds(iso: &str) -> Option<u64> {
    let part = |from: usize, to: usize| iso.get(from..to)?.parse::<i64>().ok();
    let (year, month, day) = (part(0, 4)?, part(5, 7)?, part(8, 10)?);
    // Days since 1970 with the year starting in March, so the leap day comes last.
    let (y, m) = if month > 2 { (year, month - 3) } else { (year - 1, month + 9) };
    let days = y * 365 + y / 4 - y / 100 + y / 400 + (m * 153 + 2) / 5 + day - 1 - 719_468;
    u64::try_from(days * 86_400 + part(11, 13)? * 3600 + part(14, 16)? * 60 + part(17, 19)?).ok()
}

/// The heading a chat of this age stands under.
pub(crate) fn age(now: u64, at: Option<u64>) -> &'static str {
    match at.map(|at| now.saturating_sub(at) / 3600) {
        Some(0..24) => "Last 24 hours",
        Some(24..168) => "Last 7 days",
        Some(168..720) => "Last 30 days",
        _ => "Older",
    }
}

fn now() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|age| age.as_secs()).unwrap_or(0)
}

impl Shell {
    // ---------- deleting ----------

    /// Takes chats off the list at once. They are deleted for good when the Undo message is gone.
    pub(crate) fn delete_chats(&mut self, ids: Vec<String>) {
        self.swipe = None;
        let (busy, ids): (Vec<String>, Vec<String>) = ids.into_iter().partition(|id| self.running.contains(id) || (self.starting && self.session.as_ref() == Some(id)));
        if ids.is_empty() {
            if !busy.is_empty() {
                self.toast("This agent is still working. Stop it first, then delete it.", Tone::Info);
            }
            return;
        }
        for id in &ids {
            self.collapsing.insert(id.clone(), Instant::now());
        }
        if let Some(open) = self.session.clone().filter(|open| ids.contains(open)) {
            // Move on to the chat next to it, as closing a tab does.
            let next = self.sessions.iter().flatten().map(|(id, _)| id.clone()).find(|id| *id != open && !ids.contains(id) && !self.gone(id));
            match next.filter(|_| self.tab == Tab::Dev) {
                Some(next) => self.show_session(next),
                None => {
                    self.session = None;
                    self.changes = None;
                    self.clear_transcript();
                }
            }
        }
        self.prefs.deleting.extend(ids.iter().cloned());
        self.save_prefs();
        let text = if ids.len() == 1 { "Chat deleted".to_string() } else { format!("{} chats deleted", ids.len()) };
        self.toast_undo(text, Undo::Chats(ids));
    }

    pub(crate) fn gone(&self, id: &str) -> bool {
        self.hidden.contains(id) || self.prefs.deleting.iter().any(|other| other == id)
    }

    pub(crate) fn keep_chats(&mut self, ids: &[String]) {
        for id in ids {
            self.collapsing.remove(id);
            self.hidden.remove(id);
        }
        self.prefs.deleting.retain(|id| !ids.contains(id));
        self.save_prefs();
    }

    /// Deletes for good what can no longer be undone.
    pub(crate) fn purge_chats(&mut self) {
        if self.prefs.deleting.is_empty() || !matches!(self.engine, Engine::Ready) {
            return;
        }
        let kept: HashSet<&String> = self.toasts.iter().filter_map(|toast| toast.undo.as_ref()).filter_map(|undo| if let Undo::Chats(ids) = undo { Some(ids) } else { None }).flatten().collect();
        let due: Vec<String> = self.prefs.deleting.iter().filter(|id| !kept.contains(id)).cloned().collect();
        if due.is_empty() {
            return;
        }
        for id in due {
            self.prefs.deleting.retain(|other| *other != id);
            self.hidden.insert(id.clone());
            self.send_cmd(Cmd::DeleteChat { id });
        }
        self.save_prefs();
    }

    pub(crate) fn chat_gone(&mut self, id: String, err: Option<String>) {
        match err {
            None => {
                if let Some(rows) = &mut self.sessions {
                    rows.retain(|(row, _)| *row != id);
                }
                self.transcripts.remove(&id);
                self.hidden.remove(&id);
                self.prefs.pinned_chats.retain(|pin| *pin != id);
                self.save_cache();
            }
            Some(err) => {
                self.keep_chats(&[id]);
                self.toast(format!("The chat was not deleted: {err}"), Tone::Danger);
            }
        }
    }

    // ---------- the list ----------

    /// Chats that match the search, pinned ones first, each with the heading it stands under.
    fn chat_rows(&self, cx: &App) -> Vec<(&'static str, String, String)> {
        let query = self.chats.query.read(cx).text().to_string();
        let now = now();
        let mut rows: Vec<(&'static str, String, String)> = self
            .sessions
            .iter()
            .flatten()
            .filter(|(id, title)| (!self.gone(id) || self.collapsing.contains_key(id)) && models_view::matches(title, &query))
            .map(|(id, title)| {
                let head = if self.prefs.pinned_chats.contains(id) { "Pinned" } else { age(now, self.chats.at.get(id).copied()) };
                (head, id.clone(), title.clone())
            })
            .collect();
        rows.sort_by_key(|(head, ..)| ["Pinned", "Last 24 hours", "Last 7 days", "Last 30 days", "Older"].iter().position(|name| name == head));
        rows
    }

    /// Search box and rows, for the chat rail and the list of past agents.
    pub(crate) fn chat_list(&self, t: &Theme, cx: &mut Context<Self>) -> AnyElement {
        if self.sessions.is_none() {
            let body = if matches!(self.engine, Engine::Failed(_)) { div().text_color(t.muted).child("Chats are unavailable.").into_any_element() } else { self.load_state(t, "sessions", "Loading chats.", cx) };
            return div().px(px(14.)).child(body).into_any_element();
        }
        let rows = self.chat_rows(cx);
        let mut list = div().id("sessions").flex_1().min_h_0().overflow_y_scroll().flex().flex_col();
        if rows.is_empty() {
            let empty = self.chats.query.read(cx).text().trim().is_empty();
            list = list.child(div().px(px(14.)).py(px(8.)).text_size(px(13.)).text_color(t.muted).child(if empty { "No chats yet. Send a message to start one." } else { "No chat has that name. Try fewer words." }));
        }
        let mut last = "";
        for (head, id, title) in rows {
            if head != last {
                last = head;
                list = list.child(div().flex_none().px(px(14.)).pt(px(10.)).pb(px(4.)).text_size(px(12.)).text_color(t.muted).child(head));
            }
            list = list.child(self.session_row(t, &id, &title, cx));
        }
        div()
            .flex_1()
            .min_h_0()
            .flex()
            .flex_col()
            .child(div().flex_none().mx(px(10.)).mb(px(6.)).rounded(px(widgets::R_SMALL)).border_1().border_color(t.line).overflow_hidden().child(self.chats.query.clone()))
            .when(self.load_errors.contains_key("sessions"), |el| {
                el.child(
                    div().px(px(14.)).pb(px(8.)).flex().items_center().justify_between().text_size(px(12.)).text_color(t.danger).child("Showing the last known list.").child(ghost(t, "sessions-again", "Try again").on_click(cx.listener(|this, _, _, cx| {
                        this.reload("sessions");
                        cx.notify();
                    }))),
                )
            })
            .child(list)
            .into_any_element()
    }

    pub(crate) fn session_rail(&self, t: &Theme, cx: &mut Context<Self>) -> AnyElement {
        div()
            .w(px(272.))
            .flex_none()
            .h_full()
            .flex()
            .flex_col()
            .bg(t.bg_soft)
            .border_r_1()
            .border_color(t.line)
            .child(
                div().flex().items_center().justify_between().px(px(14.)).py(px(10.)).child(label(t, "Chats")).child(ghost(t, "new-session", "New chat").tooltip(tip(t, "Ctrl+Shift+N")).on_click(cx.listener(|this, _, window, cx| {
                    this.new_session(window, cx);
                    cx.notify();
                }))),
            )
            .child(self.chat_list(t, cx))
            .into_any_element()
    }

    /// Past agents, in place of the conversation in the agent panel.
    pub(crate) fn past_agents(&self, t: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let old: Vec<String> = self.sessions.iter().flatten().map(|(id, _)| id.clone()).filter(|id| !self.gone(id) && !self.running.contains(id) && !self.prefs.pinned_chats.contains(id) && self.session.as_ref() != Some(id)).collect();
        div()
            .flex_1()
            .min_h_0()
            .flex()
            .flex_col()
            .child(
                div()
                    .px(px(14.))
                    .py(px(10.))
                    .flex()
                    .items_center()
                    .gap(px(8.))
                    .child(div().flex_1().child(label(t, "Past agents")))
                    .when(!old.is_empty(), |el| {
                        el.child(ghost(t, "delete-all", format!("Delete all {}", old.len())).px(px(8.)).py(px(3.)).text_size(px(12.)).text_color(t.danger).tooltip(tip(t, "Keeps pinned agents, working ones, and the one you have open")).on_click(cx.listener(move |this, _, _, cx| {
                            this.delete_chats(old.clone());
                            cx.notify();
                        })))
                    })
                    .child(ghost(t, "past-close", "Back").px(px(8.)).py(px(3.)).text_size(px(12.)).on_click(cx.listener(|this, _, _, cx| {
                        this.chats.open = false;
                        cx.notify();
                    }))),
            )
            .child(self.chat_list(t, cx))
            .into_any_element()
    }

    /// Small buttons at the end of a row: they show under the pointer, or when the keyboard gets there.
    pub(crate) fn row_actions(&self, t: &Theme, id: &str, title: &str, active: bool, cx: &mut Context<Self>) -> AnyElement {
        let pinned = self.prefs.pinned_chats.iter().any(|pin| pin == id);
        let button = |key: &str, name: String, text: &'static str, seen: bool| {
            let (hover, line) = (t.panel_2, t.line);
            control(t, SharedString::from(format!("{key}-{id}")), name)
                .flex_none()
                .h(px(24.))
                .min_w(px(24.))
                .px(px(6.))
                .flex()
                .items_center()
                .justify_center()
                .rounded(px(widgets::R_SMALL))
                .border_1()
                .border_color(alpha(t.line, 0.))
                .text_size(px(12.))
                .text_color(t.muted)
                .opacity(if seen { 1. } else { 0. })
                .group_hover("row", |style| style.opacity(1.))
                .focus(|style| style.opacity(1.))
                .hover(move |style| style.bg(hover).border_color(line))
                .child(text)
                // The row slides when dragged. These buttons do not start that.
                .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
        };
        let (pin, gone) = (id.to_string(), id.to_string());
        div()
            .flex()
            .flex_none()
            .gap(px(2.))
            .child(button("pin", format!("{} {title}", if pinned { "Unpin" } else { "Pin" }), if pinned { "Unpin" } else { "Pin" }, false).on_click(cx.listener(move |this, _, _, cx| {
                cx.stop_propagation();
                let pins = &mut this.prefs.pinned_chats;
                match pins.iter().position(|other| *other == pin) {
                    Some(at) => drop(pins.remove(at)),
                    None => pins.insert(0, pin.clone()),
                }
                this.save_prefs();
                cx.notify();
            })))
            .child(button("delete", format!("Delete {title}"), "×", active).tooltip(tip(t, "Delete this chat")).on_click(cx.listener(move |this, _, _, cx| {
                cx.stop_propagation();
                this.delete_chats(vec![gone.clone()]);
                cx.notify();
            })))
            .into_any_element()
    }

    // ---------- the open chat ----------

    fn chat_title(&self) -> String {
        let id = self.session.as_deref();
        self.sessions.iter().flatten().find(|(row, _)| Some(row.as_str()) == id).map(|(_, title)| title.clone()).filter(|title| !title.trim().is_empty()).unwrap_or_else(|| if id.is_some() { "This chat".into() } else { "New chat".into() })
    }

    pub(crate) fn save_title(&mut self, cx: &mut Context<Self>) {
        self.chats.renaming = false;
        let title = self.chats.title.read(cx).text().split_whitespace().collect::<Vec<_>>().join(" ");
        if let Some(id) = self.session.clone().filter(|_| !title.is_empty()) {
            self.rename_chat(id, title);
        }
    }

    pub(crate) fn rename_chat(&mut self, id: String, title: String) {
        if let Some(row) = self.sessions.iter_mut().flatten().find(|(row, _)| *row == id) {
            row.1 = title.clone();
        }
        self.send_cmd(Cmd::Side { method: "PUT", path: format!("/v1/sessions/{id}"), body: json!({ "title": title }), what: "renamed".into() });
    }

    fn chat_text(&self) -> String {
        let part = |line: &Line| match line.who {
            Who::You => Some(format!("**You**\n\n{}", attach::plain(&line.text))),
            Who::Agent => Some(format!("**{}**\n\n{}", if line.title.is_empty() { "Agent" } else { &line.title }, line.text)),
            _ => None,
        };
        self.lines.iter().filter_map(part).collect::<Vec<_>>().join("\n\n")
    }

    fn chat_header(&self, t: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let title = self.chat_title();
        let small = |id: &'static str, text: &'static str, hint: &'static str| ghost(t, id, text).px(px(8.)).py(px(3.)).text_size(px(12.)).tooltip(tip(t, hint));
        let talked = self.lines.iter().any(|line| line.who == Who::You);
        let name = if self.chats.renaming {
            div()
                .flex_1()
                .flex()
                .items_center()
                .gap(px(8.))
                .child(div().flex_1().max_w(px(420.)).rounded(px(widgets::R_SMALL)).border_1().border_color(t.accent).overflow_hidden().child(self.chats.title.clone()))
                .child(small("title-save", "Save name", "Enter").on_click(cx.listener(|this, _, _, cx| {
                    this.save_title(cx);
                    cx.notify();
                })))
                .into_any_element()
        } else {
            div().flex_1().min_w_0().truncate().font_family(DISPLAY).text_size(px(15.)).font_weight(FontWeight::SEMIBOLD).child(title.clone()).into_any_element()
        };
        div()
            .h(px(44.))
            .flex_none()
            .flex()
            .items_center()
            .gap(px(6.))
            .px(px(16.))
            .border_b_1()
            .border_color(t.line)
            .child(name)
            .when(self.session.is_some() && !self.chats.renaming, |el| {
                el.child(small("chat-rename", "Rename", "Give this chat a name you will find again").on_click(cx.listener(move |this, _, window, cx| {
                    this.chats.renaming = true;
                    this.chats.title.update(cx, |input, cx| input.set_text(&title, cx));
                    window.focus(&this.chats.title.focus_handle(cx), cx);
                    cx.notify();
                })))
            })
            .when(talked, |el| {
                el.child(small("chat-copy", "Copy chat", "Copies the whole conversation as Markdown").on_click(cx.listener(|this, _, _, cx| {
                    cx.write_to_clipboard(gpui::ClipboardItem::new_string(this.chat_text()));
                    this.toast("Conversation copied", Tone::Ok);
                    cx.notify();
                })))
                .child(small("chat-editor", "Open in Editor", "Goes on with this chat beside your code").on_click(cx.listener(|this, _, window, cx| {
                    this.set_tab(Tab::Dev);
                    this.show_view(View::Agent, window, cx);
                    cx.notify();
                })))
                .child(small("chat-goal", "Run as a goal", "Opens the goal loop with your last message as the goal. Nothing starts until you press Start loop").on_click(cx.listener(|this, _, window, cx| {
                    let goal = this.lines.iter().rev().find(|line| line.who == Who::You).map(|line| attach::plain(&line.text)).unwrap_or_default();
                    let goal = if this.typed.contains(&goal) { goal } else { agent_edits::harmless(&goal) };
                    this.composer.update(cx, |input, cx| input.set_text(&goal, cx));
                    this.crew.place = flow_view::Place::Loop;
                    this.set_tab(Tab::Cowork);
                    window.focus(&this.composer.focus_handle(cx), cx);
                    cx.notify();
                })))
            })
            .when(self.chats.rivals.len() < RIVALS, |el| {
                el.child(small("chat-compare", "Compare", "Ask another model the same thing, side by side").on_click(cx.listener(|this, _, window, cx| {
                    this.open_models_for(PickFor::Compare, window, cx);
                    cx.notify();
                })))
            })
            .into_any_element()
    }

    /// Sends the last question again. The first answer stays above.
    pub(crate) fn ask_again(&mut self, cx: &mut Context<Self>) {
        let Some(text) = self.lines.iter().rev().find(|line| line.who == Who::You).map(|line| line.text.clone()) else { return };
        let (words, files) = if attach::shown(&self.last_sent.whole) == text {
            (self.last_sent.words.clone(), self.last_sent.files.clone())
        } else {
            // After a restart only the names of files are known. A model must not think that it got them.
            if attach::pictures(&text).0.rsplit_once("\n\n").is_some_and(|(_, last)| last.starts_with("With ")) {
                self.back_in_box(&text, cx);
                return self.toast("The files of that message are not at hand any more. Attach them again, then send.", Tone::Info);
            }
            attach::split(&text)
        };
        // What you attached for your next message stays for that one.
        let next = std::mem::replace(&mut self.attached, files);
        if self.send_text(words, cx) {
            self.files_back(next);
        } else {
            self.attached = next;
        }
    }

    // ---------- several models ----------

    pub(crate) fn add_rival(&mut self, route: String) {
        if self.selected_model().as_deref() == Some(route.as_str()) || self.chats.rivals.iter().any(|rival| rival.route == route) {
            self.toast("That model already answers here. Choose another one.", Tone::Info);
        } else if self.chats.rivals.len() < RIVALS {
            self.chats.rivals.push(Rival { route, ..Default::default() });
        }
    }

    /// Gives the other models the question that was just sent.
    pub(crate) fn ask_rivals(&mut self, text: &str) {
        for at in 0..self.chats.rivals.len() {
            let id = self.id();
            let rival = &mut self.chats.rivals[at];
            rival.busy = true;
            rival.error = None;
            rival.lines.push(Line { id, who: Who::You, text: text.to_string(), title: String::new(), call: String::new(), ok: None, blocks: None });
            let (route, session) = (rival.route.clone(), rival.session.clone());
            self.send_cmd(Cmd::Rival { route, session, root: self.project_root.clone(), text: text.to_string() });
        }
        self.chats.asked = Instant::now();
    }

    pub(crate) fn rival_started(&mut self, route: String, session: Option<String>, err: Option<String>) {
        let Some(rival) = self.chats.rivals.iter_mut().find(|rival| rival.route == route) else { return };
        rival.session = session.or(rival.session.take());
        if err.is_some() {
            rival.busy = false;
            rival.error = err;
        }
    }

    /// Follows the other models while they write. Returns true while one of them does.
    pub(crate) fn poll_rivals(&mut self) -> bool {
        let busy: Vec<String> = self.chats.rivals.iter().filter(|rival| rival.busy).filter_map(|rival| rival.session.clone()).collect();
        if busy.is_empty() || self.chats.asked.elapsed() < PEEK {
            return self.chats.rivals.iter().any(|rival| rival.busy);
        }
        self.chats.asked = Instant::now();
        for session in busy {
            self.send_cmd(Cmd::Transcript { session, ahead: true });
        }
        true
    }

    /// Takes over a transcript that was fetched for one of the other models.
    pub(crate) fn rival_lines(&mut self, session: &str, events: &[Value], lines: &[Line]) {
        let Some(rival) = self.chats.rivals.iter_mut().find(|rival| rival.session.as_deref() == Some(session)) else { return };
        let count = |kind: &str| events.iter().filter(|event| event.get("type").and_then(Value::as_str) == Some(kind)).count();
        let during = events.iter().filter(|event| event.pointer("/payload/during").is_some()).count();
        let (asked, settled) = (count("message.user") - during, count("agent.settled"));
        if asked >= rival.lines.iter().filter(|line| line.who == Who::You).count() {
            rival.lines = lines.to_vec();
            rival.busy = settled < asked;
            if !rival.busy
                && let Some(end) = events.iter().rev().find(|event| event.get("type").and_then(Value::as_str) == Some("agent.settled"))
                && end.pointer("/payload/ok").and_then(Value::as_bool) != Some(true)
            {
                rival.error = Some(end.pointer("/payload/error").and_then(Value::as_str).unwrap_or("This turn failed.").to_string());
            }
        }
    }

    fn rival_column(&self, t: &Theme, at: usize, rival: &Rival, cx: &mut Context<Self>) -> AnyElement {
        let name = self.models.iter().find(|row| row.route == rival.route).map(|row| row.label.clone()).unwrap_or_else(|| rival.route.clone());
        let route = rival.route.clone();
        let answered = !rival.busy && rival.session.is_some() && rival.lines.iter().any(|line| line.who == Who::Agent);
        div()
            .flex_1()
            .min_w_0()
            .flex()
            .flex_col()
            .border_l_1()
            .border_color(t.line)
            .child(
                self.column_head(t, name.clone())
                    .when(answered, |el| {
                        let session = rival.session.clone().unwrap_or_default();
                        el.child(ghost(t, SharedString::from(format!("rival-keep-{at}")), "Go on with this").px(px(8.)).py(px(2.)).text_size(px(12.)).tooltip(tip(t, "Ends the comparison and continues in this model's chat")).on_click(cx.listener(move |this, _, _, cx| {
                            if let Some(index) = this.models.iter().position(|row| row.route == route) {
                                this.select_model(index);
                            }
                            this.open_session(session.clone());
                            cx.notify();
                        })))
                    })
                    .child(control(t, SharedString::from(format!("rival-drop-{at}")), format!("Stop comparing with {name}")).px(px(7.)).py(px(2.)).text_color(t.muted).child("×").on_click(cx.listener(move |this, _, _, cx| {
                        if at < this.chats.rivals.len() {
                            let gone = this.chats.rivals.remove(at);
                            if let Some(session) = gone.session.filter(|_| gone.busy) {
                                this.send_cmd(Cmd::Side { method: "POST", path: format!("/v1/sessions/{session}/abort"), body: json!({}), what: "stopped".into() });
                            }
                        }
                        cx.notify();
                    }))),
            )
            .child(
                div().id(SharedString::from(format!("rival-{at}"))).flex_1().min_h_0().overflow_y_scroll().p(px(16.)).child(
                    self.conversation(t, &rival.lines, true, cx)
                        .when(rival.lines.is_empty(), |el| el.child(div().text_size(px(13.)).text_color(t.muted).child("Gets the same question as the model on the left.")))
                        .when(rival.busy, |el| el.child(div().text_size(px(12.)).text_color(t.muted).child("Working.")))
                        .when_some(rival.error.clone(), |el, err| el.child(div().text_size(px(13.)).text_color(t.danger).child(err))),
                ),
            )
            .into_any_element()
    }

    fn column_head(&self, t: &Theme, name: String) -> gpui::Div {
        div().h(px(34.)).flex_none().flex().items_center().gap(px(6.)).px(px(14.)).bg(t.bg_soft).border_b_1().border_color(t.line).child(div().flex_1().min_w_0().truncate().font_family(MONO).text_size(px(12.)).child(name))
    }

    pub(crate) fn chat_view(&self, t: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let fresh = self.lines.is_empty() && self.chats.rivals.is_empty() && !self.refreshing;
        let body = if self.chats.rivals.is_empty() {
            self.transcript(t, false, cx)
        } else {
            let name = self.models.get(self.model_idx).map(|row| row.label.clone()).unwrap_or_default();
            let mut row = div().flex_1().min_h_0().flex().child(div().flex_1().min_w_0().flex().flex_col().child(self.column_head(t, name)).child(self.transcript(t, true, cx)));
            for (at, rival) in self.chats.rivals.iter().enumerate() {
                row = row.child(self.rival_column(t, at, rival, cx));
            }
            row.into_any_element()
        };
        div()
            .size_full()
            .flex()
            .child(self.session_rail(t, cx))
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .flex()
                    .flex_col()
                    .child(self.chat_header(t, cx))
                    // Once you are talking, the model button below the message is enough.
                    .when(fresh, |el| el.child(self.model_carousel(t, cx)))
                    .child(body)
                    .children(self.approval_bar(t, cx))
                    .children(self.learn_bar(t, cx))
                    .when(!self.chats.rivals.is_empty(), |el| {
                        el.child(div().flex_none().px(px(16.)).pt(px(6.)).flex().justify_center().text_size(px(12.)).text_color(t.muted).child(format!("{} models answer, and each one counts towards your spending. While comparing they only read, so they cannot change the same files.", self.chats.rivals.len() + 1)))
                    })
                    .child(self.composer_row(t, cx)),
            )
            .into_any_element()
    }
}

#[cfg(test)]
mod tests {
    use super::{age, seconds};

    #[test]
    fn reads_times_and_groups_chats_by_age() {
        assert_eq!(seconds("1970-01-01T00:00:00.000Z"), Some(0));
        assert_eq!(seconds("2000-03-01T00:00:01Z"), Some(951_868_801));
        assert_eq!(seconds("2024-02-29T12:00:00.000Z"), Some(1_709_208_000));
        assert_eq!(seconds("soon"), None);
        let now = 100 * 86_400;
        assert_eq!(age(now, Some(now - 60)), "Last 24 hours");
        assert_eq!(age(now, Some(now + 60)), "Last 24 hours", "a clock that was set back");
        assert_eq!(age(now, Some(now - 3 * 86_400)), "Last 7 days");
        assert_eq!(age(now, Some(now - 20 * 86_400)), "Last 30 days");
        assert_eq!(age(now, None), "Older");
    }
}
