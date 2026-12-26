//! How the app moves: sheets you can swipe away, going back with a peek at where you land, undo, and showing the
//! last known data at once while fresh data loads.
use super::*;
use serde::{Deserialize, Serialize};

/// Dragging a sheet further down than this lets it go.
const DISMISS: f32 = 90.;
const PEEK: f64 = 40.;
const HOVER_BEFORE_PREFETCH: Duration = Duration::from_millis(80);
const KEEP_TRANSCRIPTS: usize = 20;

#[derive(Clone)]
pub(crate) enum Undo {
    Chats(Vec<String>),
    Card(Card),
    /// Copies the engine kept of files that were changed, by id.
    Files(String),
}

/// Session titles and model names from last time, shown while the engine starts.
#[derive(Default, Serialize, Deserialize)]
#[serde(default)]
pub(crate) struct Cache {
    pub sessions: Vec<(String, String)>,
    pub models: Vec<ModelRow>,
}

impl Cache {
    fn file() -> std::path::PathBuf {
        discovery::infaix_home().join("desktop-cache.json")
    }

    pub fn load() -> Self {
        std::fs::read_to_string(Self::file()).ok().and_then(|text| serde_json::from_str(&text).ok()).unwrap_or_default()
    }

    /// Only a head start for the next launch, so a failed write is not worth a message.
    fn save(&self) {
        if let Ok(text) = serde_json::to_string(self) {
            let _ = std::fs::write(Self::file(), text);
        }
    }
}

pub(crate) const EMPTY: &str = "This session has no messages yet.";

impl Tab {
    pub(crate) fn name(self) -> &'static str {
        match self {
            Tab::Chat => "Chat",
            Tab::Dev => "Editor",
            Tab::Cowork => "Cowork",
            Tab::Map => "Map",
            Tab::Market => "Marketplace",
            Tab::Stats => "Stats",
            Tab::Settings => "Settings",
        }
    }

    fn order(self) -> i32 {
        self as i32
    }
}

impl Shell {
    // ---------- sheets ----------

    pub(crate) fn close_sheets(&mut self) {
        self.palette = false;
        self.skills_open = false;
        self.quick_open = false;
        self.model_open = false;
        self.model_drop = false;
        self.sheet_closing = false;
        self.sheet_grab = None;
        self.aim_wait = None;
        self.close_back();
    }

    pub(crate) fn sheet_opened(&mut self) {
        self.sheet_closing = false;
        self.sheet_grab = None;
        self.sheet_y.jump(18.);
        self.sheet_y.set(0., self.reduced);
    }

    /// Dimmed layer with the open sheet on it. The bar at the top drags the sheet; let go low enough and it leaves,
    /// and it can be caught again while it is still moving.
    pub(crate) fn backdrop(&self, t: &Theme, sheet: gpui::Stateful<gpui::Div>, cx: &mut Context<Self>) -> AnyElement {
        let y = self.sheet_y.value(self.reduced) as f32;
        let fade = (1. - y / 420.).clamp(0., 1.);
        let drag = cx.listener(|this: &mut Self, event: &MouseMoveEvent, _, cx| this.drag_sheet(event, cx));
        let drag_outside = cx.listener(|this: &mut Self, event: &MouseMoveEvent, _, cx| this.drag_sheet(event, cx));
        let drop = cx.listener(|this: &mut Self, _: &MouseUpEvent, _, cx| this.drop_sheet(cx));
        let drop_outside = cx.listener(|this: &mut Self, _: &MouseUpEvent, _, cx| this.drop_sheet(cx));
        let grip = div()
            .id("sheet-grip")
            .flex_none()
            .h(px(18.))
            .w_full()
            .flex()
            .items_center()
            .justify_center()
            .cursor_grab()
            .child(div().w(px(36.)).h(px(4.)).rounded_full().bg(t.line))
            .on_mouse_down(
                MouseButton::Left,
                cx.listener(|this, event: &MouseDownEvent, _, cx| {
                    let y = this.sheet_y.value(this.reduced) as f32;
                    this.sheet_closing = false;
                    this.sheet_y.jump(y as f64);
                    this.sheet_grab = Some(f32::from(event.position.y) - y);
                    cx.notify();
                }),
            );
        div()
            .id("backdrop")
            .absolute()
            .top_0()
            .left_0()
            .size_full()
            .occlude()
            .bg(alpha(t.bg, 0.68 * fade))
            .flex()
            .justify_center()
            .items_start()
            .pt(px(64.))
            .on_mouse_move(drag_outside)
            .on_mouse_up(MouseButton::Left, drop_outside)
            .on_mouse_down(
                MouseButton::Left,
                cx.listener(|this, _, window, cx| {
                    this.close_sheets();
                    window.focus(&this.composer.focus_handle(cx), cx);
                    cx.notify();
                }),
            )
            .child(
                div()
                    .relative()
                    .top(px(y))
                    .opacity(fade)
                    .occlude()
                    .on_mouse_move(drag)
                    .on_mouse_up(MouseButton::Left, drop)
                    .rounded(px(widgets::R_CARD))
                    .bg(widgets::lens(&t))
                    .border_1()
                    .border_color(widgets::rim(&t))
                    .shadow_lg()
                    .flex()
                    .flex_col()
                    .child(grip)
                    .child(sheet.flex().flex_col()),
            )
            .into_any_element()
    }

    fn drag_sheet(&mut self, event: &MouseMoveEvent, cx: &mut Context<Self>) {
        let Some(anchor) = self.sheet_grab else { return };
        if event.pressed_button != Some(MouseButton::Left) {
            return self.drop_sheet(cx);
        }
        self.sheet_y.jump((f32::from(event.position.y) - anchor).max(0.) as f64);
        cx.notify();
    }

    fn drop_sheet(&mut self, cx: &mut Context<Self>) {
        if self.sheet_grab.take().is_none() {
            return;
        }
        self.sheet_closing = self.sheet_y.target() as f32 > DISMISS;
        self.sheet_y.set(if self.sheet_closing { 420. } else { 0. }, self.reduced);
        cx.notify();
    }

    // ---------- back ----------

    /// Remembers where you are before going somewhere else.
    pub(crate) fn leave(&mut self) {
        let here = (self.tab, self.session.clone());
        if self.back.last() != Some(&here) {
            self.back.push(here);
            if self.back.len() > 30 {
                self.back.remove(0);
            }
        }
    }

    pub(crate) fn go_back(&mut self) {
        self.cancel_peek();
        let Some((tab, session)) = self.back.pop() else { return };
        self.show_tab(tab);
        if session != self.session {
            match session {
                Some(id) => self.show_session(id),
                None => {
                    self.stash_transcript();
                    self.session = None;
                    self.changes = None;
                    self.clear_transcript();
                }
            }
        }
    }

    /// Holding the mouse's back button slides the page and names where you would land. Letting go goes there.
    pub(crate) fn start_peek(&mut self) {
        if !self.back.is_empty() {
            self.peeking = true;
            self.peek_x.set(PEEK, self.reduced);
        }
    }

    pub(crate) fn cancel_peek(&mut self) -> bool {
        let was = std::mem::take(&mut self.peeking);
        self.peek_x.set(0., self.reduced);
        was
    }

    pub(crate) fn show_tab(&mut self, tab: Tab) {
        if tab != self.tab {
            self.tab_from = if tab.order() > self.tab.order() { 1. } else { -1. };
            self.tab_shift.jump(0.);
            self.tab_shift.set(1., self.reduced);
        }
        self.tab = tab;
        self.palette = false;
        self.load_tab();
    }

    /// What the open tab shows. Asked for again once the engine is up, for a tab opened before that.
    pub(crate) fn load_tab(&mut self) {
        let tab = self.tab;
        if tab == Tab::Dev && self.files.is_none() && matches!(self.engine, Engine::Ready) {
            self.reload("files");
        }
        if tab == Tab::Dev {
            self.reload("changes");
        }
        if tab == Tab::Cowork && matches!(self.engine, Engine::Ready) {
            self.send_cmd(Cmd::Missions);
            self.load_team();
        }
        if tab == Tab::Market && self.studio.ext_found.is_none() && matches!(self.engine, Engine::Ready) {
            self.load_installed();
            self.studio.shelf = studio::Shelf::Skills;
            self.ide_get("packs/search", &[("q", "")], studio::Tag::Found);
        }
        if tab == Tab::Stats && matches!(self.engine, Engine::Ready) {
            self.load_stats();
        }
        if tab == Tab::Map {
            self.load_map();
        }
        if tab == Tab::Settings && matches!(self.engine, Engine::Ready) {
            self.send_cmd(Cmd::EngineSettings { ecc: None });
            self.reload("tools");
            self.load_keys();
        }
    }

    // ---------- last known data first ----------

    pub(crate) fn stash_transcript(&mut self) {
        if let Some(id) = self.session.clone().filter(|_| !self.live && self.pending.is_none() && !self.lines.is_empty()) {
            if self.transcripts.len() >= KEEP_TRANSCRIPTS {
                self.transcripts.clear();
            }
            self.transcripts.insert(id, std::mem::take(&mut self.lines));
        }
    }

    /// Shows what is known about a session now, and asks for the current state behind it.
    pub(crate) fn show_session(&mut self, id: String) {
        self.swipe = None;
        self.stash_transcript();
        self.clear_transcript();
        self.stopping = false;
        self.changes = None;
        self.lines = self.transcripts.get(&id).cloned().unwrap_or_default();
        self.refreshing = true;
        self.session = Some(id.clone());
        self.transcript_scroll.scroll_to_bottom();
        self.send_cmd(Cmd::Transcript { session: id, ahead: false });
    }

    /// Fetches a session's text while the pointer rests on its row, so opening it is instant.
    pub(crate) fn prefetch_hovered(&mut self) -> bool {
        let Some((id, since)) = self.hover_row.clone() else { return false };
        if since.elapsed() < HOVER_BEFORE_PREFETCH {
            return true;
        }
        self.hover_row = None;
        if matches!(self.engine, Engine::Ready) && self.session.as_ref() != Some(&id) && !self.transcripts.contains_key(&id) {
            self.send_cmd(Cmd::Transcript { session: id, ahead: true });
        }
        false
    }

    /// Turns stored events into conversation lines without touching what is on screen.
    fn lines_from(&mut self, events: &[Value]) -> Vec<Line> {
        let shown = std::mem::take(&mut self.lines);
        let (live, approval, status) = (std::mem::take(&mut self.live), self.approval.take(), self.status.clone());
        // Replay runs through the code for live events: the open chat's order, question and scroll stay as they are.
        let (question, in_use, stuck) = (self.question.take(), self.order.in_use, self.order.stuck.take());
        let replaying = std::mem::replace(&mut self.replaying, true);
        for event in events {
            let kind = event.get("type").and_then(Value::as_str).unwrap_or("");
            if kind != "todo.updated" && !kind.starts_with("approval.") {
                self.ingest(event, true);
            }
        }
        self.parse_replies();
        self.replaying = replaying;
        self.live = live;
        self.approval = approval;
        self.status = status;
        self.question = question;
        self.order.in_use = in_use;
        self.order.stuck = stuck;
        std::mem::replace(&mut self.lines, shown)
    }

    pub(crate) fn take_transcript(&mut self, session: String, events: Vec<Value>, ahead: bool) {
        if ahead || self.session.as_ref() != Some(&session) {
            // Fetched ahead of a click, or an answer for a session you have already left.
            let lines = self.lines_from(&events);
            self.rival_lines(&session, &events, &lines);
            self.transcripts.insert(session, lines);
            return;
        }
        self.refreshing = false;
        if self.running.contains(&session) {
            // Written before you left this chat, and maybe still not read.
            self.send_cmd(Cmd::Side { method: "GET", path: format!("/v1/sessions/{session}/steer"), body: Value::Null, what: format!("waiting {session}") });
        }
        let fresh = self.lines_from(&events);
        let same = fresh.len() == self.lines.len() && fresh.iter().zip(&self.lines).all(|(a, b)| a.who == b.who && a.text == b.text);
        // Unchanged: keep the lines, and with them what you opened and where you scrolled to.
        if !same {
            self.clear_transcript();
            self.lines = fresh;
            self.transcript_scroll.scroll_to_bottom();
        }
        // The chat you open uses Automatic again when its last message did.
        self.order.in_use = order_view::Order::last_sent_auto(&events);
        self.model_of_agent();
        for event in &events {
            let kind = event.get("type").and_then(Value::as_str).unwrap_or("");
            if kind == "todo.updated" || kind.starts_with("approval.") {
                self.ingest(event, true);
            }
        }
        if self.lines.is_empty() {
            self.push_line(Who::Note, EMPTY.into());
        }
        if self.tab == Tab::Dev {
            self.reload("changes");
        }
    }

    /// An agent goes on with the model that answered last in it, until you choose another one.
    fn model_of_agent(&mut self) {
        if self.order.in_use {
            if let Some(at) = self.models.iter().position(|row| row.route == order_view::AUTO) {
                self.select_model(at);
            }
            return;
        }
        let Some(name) = self.lines.iter().rev().find(|line| line.who == Who::Agent && !line.title.is_empty()).map(|line| line.title.clone()) else { return };
        let fits = |row: &ModelRow| row.route == name || row.label == name;
        // The same name can come from two providers. The one chosen now is not swapped for its twin.
        if self.models.get(self.model_idx).is_some_and(fits) {
            return;
        }
        if let Some(at) = self.models.iter().position(fits) {
            self.select_model(at);
        }
    }

    pub(crate) fn save_cache(&self) {
        Cache { sessions: self.sessions.clone().unwrap_or_default(), models: self.models.clone() }.save();
    }

    // ---------- undo ----------

    pub(crate) fn toast_undo(&mut self, text: impl Into<String>, undo: Undo) {
        self.toast(text, Tone::Info);
        if let Some(toast) = self.toasts.last_mut() {
            toast.undo = Some(undo);
        }
    }

    pub(crate) fn undo(&mut self, undo: Undo) {
        match undo {
            Undo::Chats(ids) => self.keep_chats(&ids),
            Undo::Files(id) => self.file_action("restore", json!({ "id": id })),
            Undo::Card(card) => match self.cards.iter_mut().find(|other| other.id == card.id) {
                Some(card) => card.deleting = None,
                None => self.cards.push(Card { deleting: None, ..card }),
            },
        }
    }
}
