//! Native InfaixCode desktop. Chat, Dev, and Cowork tabs on the local engine.
//! The terminal client stays `apps/cli-rs`. assumes OD-26, OD-28.
//!
//! Engine I/O runs on `worker`; this file only renders state and turns input into `Cmd`s.
//! Motion lives in `motion` and is time based: frames are requested only while something moves.
mod cowork_view;
mod dev_extra;
mod diff;
mod discovery;
mod http;
mod input;
mod motion;
mod prefs;
mod settings_view;
mod skills_view;
mod sse;
mod term;
mod theme;
mod voice;
mod widgets;
mod worker;

use gpui::{
    AnyElement, App, Bounds, Context, Entity, FocusHandle, Focusable, FontWeight, Image,
    ImageFormat, KeyBinding, MouseButton, MouseDownEvent, MouseMoveEvent, MouseUpEvent, PathBuilder, ScrollHandle,
    SharedString, UniformListScrollHandle, Window, WindowBounds, WindowOptions, actions, canvas, div, img, point,
    prelude::*, px, relative, size, uniform_list,
};
use gpui_platform::application;
use input::{InputColors, Quit, TextInput};
use motion::{Tween, decode, ease_in_out, ease_out, lerp, odometer, progress};
use ropey::Rope;
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::sync::mpsc::{Receiver, Sender};
use std::time::{Duration, Instant};
use term::UserTerminal;
use theme::{Skin, Theme, alpha, theme};
use prefs::Prefs;
use voice::{Voice, VoiceMsg, append_phrase};
use widgets::{DISPLAY, MONO, UI, avatar, ghost, primary, tag, tip};
use worker::{ChangeRow, Cmd, MissionRow, ModelRow, Msg, SkillRow};

const INTER_TTF: &[u8] = include_bytes!("../assets/fonts/Inter.ttf");
const GROTESK_TTF: &[u8] = include_bytes!("../assets/fonts/SpaceGrotesk.ttf");
const LOGO_PNG: &[u8] = include_bytes!("../assets/infaix-logo.png");
const ECHO_ROUTE: &str = "echo/echo";

// Durations, in ms. Each one has a job; see DESIGN.md "Motion".
const WIPE_SWEEP: u64 = 520;
const WIPE_FADE: u64 = 220;
const COLLAPSE: u64 = 240;
const TOAST_IN: u64 = 200;
const TOAST_LIFE: Duration = Duration::from_millis(4200);
const CHECK_DRAW: u64 = 420;
const SNAP: u64 = 180;
const SWIPE_OPEN: f32 = -136.0;

actions!(
    shell,
    [
        Submit, ToggleTheme, ShowChat, ShowDev, ShowCowork, ToggleCommands, Dismiss, ToggleMotion, PrevModel, NextModel,
        ToggleVoice, QuickOpen, FocusAgent, ShowSettings, ToggleSkills, FocusNext, FocusPrev
    ]
);

#[derive(Clone, Copy, PartialEq, Eq)]
enum Tab {
    Chat,
    Dev,
    Cowork,
    Settings,
}

enum Engine {
    Starting,
    Ready,
    Failed(String),
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Who {
    You,
    Agent,
    Tool,
    Note,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Tone {
    Info,
    Ok,
    Danger,
}

struct Toast {
    id: u64,
    text: String,
    tone: Tone,
    born: Instant,
    closing: Option<Instant>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Col {
    Queued,
    Working,
    Done,
}

impl Col {
    fn name(self) -> &'static str {
        match self {
            Col::Queued => "Queued",
            Col::Working => "Working",
            Col::Done => "Done",
        }
    }
}

struct Card {
    id: u64,
    text: String,
    col: Col,
    done_at: Option<Instant>,
    deleting: Option<Instant>,
}

/// Payload and preview for a lifted board card.
#[derive(Clone)]
struct CardDrag {
    id: u64,
    text: String,
    t: Theme,
}

impl Render for CardDrag {
    fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        // Lift: larger shadow and the accent edge say "this is in your hand".
        div()
            .w(px(252.))
            .px(px(14.))
            .py(px(11.))
            .rounded(px(4.))
            .bg(self.t.panel_2)
            .border_1()
            .border_color(self.t.accent)
            .shadow_lg()
            .text_color(self.t.text)
            .font_family(UI)
            .text_size(px(13.))
            .child(self.text.clone())
    }
}

struct Swipe {
    id: String,
    offset: f32,
    anchor: Option<f32>,
    moved: bool,
    settle: Option<(f32, f32, Instant)>,
}

struct Shell {
    skin: Skin,
    /// Start of the theme wipe and whether the skin has been swapped under it yet.
    wipe: Option<(Instant, bool)>,
    reduced: bool,
    tab: Tab,
    palette: bool,
    composer: Entity<TextInput>,
    term_input: Entity<TextInput>,
    focus: FocusHandle,
    cmd: Sender<Cmd>,
    rx: Receiver<Msg>,
    engine: Engine,
    project_root: String,
    session: Option<String>,
    sending: bool,
    pending_clear: Option<String>,
    lines: Vec<(Who, String)>,
    /// The last line is an answer still being written.
    live: bool,
    transcript_scroll: ScrollHandle,
    sessions: Option<Vec<(String, String)>>,
    hidden: HashSet<String>,
    collapsing: HashMap<String, Instant>,
    swipe: Option<Swipe>,
    files: Option<Vec<(String, String, bool)>>,
    file_dir: String,
    quick_results: Vec<String>,
    quick_sent: String,
    editor: Rope,
    editor_path: String,
    editor_scroll: UniformListScrollHandle,
    terminal: UserTerminal,
    models: Vec<ModelRow>,
    model_idx: usize,
    carousel: Tween,
    status: String,
    status_at: Instant,
    toasts: Vec<Toast>,
    stack_spread: Tween,
    team_spread: Tween,
    cards: Vec<Card>,
    next_id: u64,
    approval: Option<(String, String)>,
    today_tokens: Tween,
    today_cost: Tween,
    logo: Arc<Image>,
    prefs: Prefs,
    voice: Voice,
    voice_state: VoiceState,
    voice_last: String,
    skills: Option<Vec<SkillRow>>,
    pinned: Vec<String>,
    skills_open: bool,
    skill_query: Entity<TextInput>,
    skill_page: usize,
    skill_source: Option<&'static str>,
    missions: Vec<MissionRow>,
    check_input: Entity<TextInput>,
    rounds: u8,
    trusted: Option<bool>,
    changes: Option<Vec<ChangeRow>>,
    diff_of: Option<String>,
    /// Ops for the file under review, cached for the same reason.
    diff_ops: Option<(String, Option<Vec<(diff::Op, String)>>)>,
    quick_open: bool,
    quick_input: Entity<TextInput>,
    name_input: Entity<TextInput>,
    sections: HashSet<&'static str>,
    model_menu: bool,
    port: u16,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum VoiceState {
    Off,
    Starting,
    Listening,
}

impl Focusable for Shell {
    fn focus_handle(&self, _: &App) -> FocusHandle {
        self.focus.clone()
    }
}

impl Shell {
    fn t(&self) -> Theme {
        theme(self.skin)
    }

    fn id(&mut self) -> u64 {
        self.next_id += 1;
        self.next_id
    }

    fn set_status(&mut self, text: impl Into<String>) {
        let text = text.into();
        if text != self.status {
            self.status = text;
            self.status_at = Instant::now();
        }
    }

    fn toast(&mut self, text: impl Into<String>, tone: Tone) {
        let id = self.id();
        self.toasts.push(Toast { id, text: text.into(), tone, born: Instant::now(), closing: None });
    }

    fn send_cmd(&mut self, cmd: Cmd) {
        if self.cmd.send(cmd).is_err() {
            self.set_status("engine worker stopped");
        }
    }

    fn push_line(&mut self, who: Who, text: String) {
        self.lines.push((who, text));
        if self.lines.len() > 400 {
            let extra = self.lines.len() - 400;
            self.lines.drain(0..extra);
        }
        self.transcript_scroll.scroll_to_bottom();
    }

    fn apply_skin(&mut self, cx: &mut Context<Self>) {
        let t = self.t();
        let colors = InputColors {
            bg: t.panel,
            text: t.text,
            placeholder: t.muted,
            caret: t.accent,
            selection: alpha(t.accent, 0.3),
        };
        // Every text field follows the skin, not just the composer.
        for field in [&self.composer, &self.skill_query, &self.check_input, &self.quick_input, &self.name_input] {
            field.update(cx, |input, cx| {
                input.colors = colors;
                cx.notify();
            });
        }
        self.term_input.update(cx, |input, cx| {
            input.colors = InputColors { bg: t.code, ..colors };
            cx.notify();
        });
    }

    // ---------- engine messages ----------

    fn drain(&mut self, window: &mut Window, cx: &mut Context<Self>) -> bool {
        let mut changed = false;
        while let Ok(msg) = self.rx.try_recv() {
            changed = true;
            match msg {
                Msg::Ready { port } => {
                    self.port = port;
                    self.engine = Engine::Ready;
                    self.send_cmd(Cmd::Skills { root: self.project_root.clone() });
                    self.send_cmd(Cmd::Missions);
                    self.send_cmd(Cmd::TrustState { root: self.project_root.clone() });
                    self.set_status(format!("engine ready on port {port}"));
                    self.send_cmd(Cmd::Sessions);
                    self.send_cmd(Cmd::Models);
                    self.send_cmd(Cmd::Usage);
                    self.send_cmd(Cmd::Files { root: self.project_root.clone(), dir: String::new() });
                }
                Msg::Failed(err) => {
                    self.set_status("engine did not start");
                    self.toast(format!("Engine did not start: {err}"), Tone::Danger);
                    self.engine = Engine::Failed(err);
                }
                Msg::Sessions(rows) => self.sessions = Some(rows),
                Msg::Files { dir, rows } => {
                    self.file_dir = dir;
                    self.files = Some(rows);
                }
                Msg::Mentions { query, paths } => {
                    if query == self.quick_sent {
                        self.quick_results = paths;
                    }
                }
                Msg::File { path, text } => {
                    self.editor = Rope::from_str(&text);
                    self.editor_path = path;
                    self.editor_scroll.scroll_to_item(0, gpui::ScrollStrategy::Top);
                }
                Msg::Sent { session } => {
                    self.session = Some(session);
                    self.set_status("turn running");
                    if let Some(sent) = self.pending_clear.take() {
                        // Clear only after the engine accepted it, and only if unchanged.
                        let current = self.composer.read(cx).text().to_string();
                        if current.trim() == sent.trim() {
                            self.composer.update(cx, |input, cx| {
                                let _ = input.take_text(window, cx);
                            });
                        }
                    }
                    self.send_cmd(Cmd::Sessions);
                }
                Msg::SendFailed { err } => {
                    self.sending = false;
                    self.pending_clear = None;
                    self.set_status("send failed");
                    self.toast(format!("Message not sent, it is still in the box. {err}"), Tone::Danger);
                }
                Msg::Transcript { session, events } => {
                    self.session = Some(session);
                    self.live = false;
                    self.lines.clear();
                    self.approval = None;
                    for event in &events {
                        self.ingest(event, true);
                    }
                    if self.lines.is_empty() {
                        self.push_line(Who::Note, "This session has no messages yet.".into());
                    }
                }
                Msg::Models(rows) => {
                    let mut rows = rows;
                    if !rows.iter().any(|row| row.route == ECHO_ROUTE) {
                        rows.insert(0, ModelRow { route: ECHO_ROUTE.into(), label: "echo, offline test model".into(), free: true });
                    }
                    self.models = rows;
                    if let Some(i) = self.models.iter().position(|row| row.route == self.prefs.default_model) {
                        self.model_idx = i;
                        self.carousel.set(i as f64, true);
                    }
                    self.model_idx = self.model_idx.min(self.models.len().saturating_sub(1));
                }
                Msg::Usage { today } => {
                    self.today_tokens.set(today.tokens, self.reduced);
                    self.today_cost.set(today.cost, self.reduced);
                }
                Msg::Decided { approved } => {
                    self.approval = None;
                    self.toast(if approved { "Tool call allowed" } else { "Tool call denied" }, Tone::Info);
                }
                Msg::Event(event) => self.ingest(&event, false),
                Msg::Error(err) => self.toast(err, Tone::Danger),
                Msg::Skills(rows) => {
                    let known: HashSet<String> = rows.iter().map(|row| row.id.clone()).collect();
                    self.pinned.retain(|id| known.contains(id));
                    self.skills = Some(rows);
                }
                Msg::Missions(rows) => {
                    // A snapshot must not overwrite a newer live update that arrived while it was in flight.
                    let live: HashMap<String, MissionRow> = self.missions.drain(..).map(|m| (m.id.clone(), m)).collect();
                    self.missions = rows
                        .into_iter()
                        .map(|row| match live.get(&row.id) {
                            Some(newer) if newer.updated > row.updated => newer.clone(),
                            _ => row,
                        })
                        .collect();
                }
                Msg::MissionStarted { session } => {
                    let changed_session = self.session.as_deref() != Some(session.as_str());
                    self.session = Some(session.clone());
                    if changed_session {
                        self.send_cmd(Cmd::Transcript { session });
                    }
                    self.toast("Mission loop started. It keeps going until the check passes or it hits a limit.", Tone::Ok);
                    self.send_cmd(Cmd::Missions);
                    self.send_cmd(Cmd::Sessions);
                }
                Msg::Changes { session, files } => {
                    if self.session.as_deref() == Some(session.as_str()) {
                        self.changes = Some(files);
                        // Keep an open review current instead of dropping its cache.
                        if let Some(path) = self.diff_of.clone() {
                            self.review(path);
                        }
                    }
                }
                Msg::TrustState(trusted) => self.trusted = Some(trusted),
                Msg::Trusted { trusted } => {
                    self.trusted = Some(trusted);
                    self.toast(if trusted { "Folder trusted: check commands can run" } else { "Folder no longer trusted" }, Tone::Info);
                }
                Msg::Done(text) => {
                    self.toast(text, Tone::Ok);
                    self.send_cmd(Cmd::Missions);
                }
            }
        }
        for msg in self.voice.drain() {
            changed = true;
            match msg {
                VoiceMsg::Listening => {
                    self.voice_state = VoiceState::Listening;
                    self.set_status("listening");
                }
                VoiceMsg::Text(phrase) => {
                    self.voice_last = phrase.clone();
                    let next = append_phrase(&self.composer.read(cx).text(), &phrase);
                    self.composer.update(cx, |input, cx| input.set_text(&next, cx));
                }
                VoiceMsg::Error(err) => {
                    self.voice_state = VoiceState::Off;
                    self.toast(format!("Voice input stopped: {err}"), Tone::Danger);
                }
                VoiceMsg::Stopped => self.voice_state = VoiceState::Off,
            }
        }
        changed
    }

    fn ingest(&mut self, event: &Value, replay: bool) {
        let kind = event.get("type").and_then(Value::as_str).unwrap_or("");
        if kind == "stream.state" {
            let ok = event.pointer("/payload/ok").and_then(Value::as_bool).unwrap_or(false);
            let detail = event.pointer("/payload/detail").and_then(Value::as_str).unwrap_or("").to_string();
            if !ok {
                self.toast(format!("Live updates paused: {detail}"), Tone::Danger);
            }
            return;
        }
        if kind == "mission.updated" {
            if let Some(mission) = event.pointer("/payload/mission") {
                let row = worker::mission_row(mission);
                match self.missions.iter_mut().find(|m| m.id == row.id) {
                    Some(slot) => *slot = row,
                    None => self.missions.insert(0, row),
                }
            }
            return;
        }
        if !replay {
            let Some(current) = &self.session else { return };
            if event.get("sessionId").and_then(Value::as_str).is_some_and(|id| id != current) {
                return;
            }
        }
        let payload = event.get("payload").cloned().unwrap_or(Value::Null);
        let text = |key: &str| payload.get(key).and_then(Value::as_str).unwrap_or("").to_string();
        match kind {
            "message.user" => {
                self.live = false;
                self.push_line(Who::You, text("text"));
            }
            "message.assistant.delta" => {
                match self.lines.last_mut() {
                    Some((Who::Agent, last)) if self.live => {
                        last.push_str(&text("text"));
                        self.transcript_scroll.scroll_to_bottom();
                    }
                    _ => self.push_line(Who::Agent, text("text")),
                }
                self.live = true;
            }
            "message.assistant.final" => {
                let content = text("content");
                if std::mem::take(&mut self.live) {
                    self.lines.pop();
                }
                if !content.trim().is_empty() {
                    self.push_line(Who::Agent, content);
                }
            }
            "tool.requested" => self.push_line(Who::Tool, format!("run  {}", text("name"))),
            "tool.finished" => {
                let ok = payload.get("ok").and_then(Value::as_bool).unwrap_or(false);
                let brief: String = text("output").chars().take(160).collect();
                self.push_line(Who::Tool, format!("{}  {}  {brief}", if ok { "ok" } else { "fail" }, text("name")));
            }
            "tool.denied" => self.push_line(Who::Tool, format!("denied  {}", text("name"))),
            "approval.requested" => {
                let tool = payload.pointer("/request/tool").and_then(Value::as_str).unwrap_or("tool").to_string();
                if !replay {
                    self.approval = Some((text("id"), tool.clone()));
                    self.set_status("approval waiting");
                }
            }
            "approval.decided" => self.approval = None,
            "todo.updated" => self.sync_cards(&payload),
            "agent.settled" if !replay => {
                self.sending = false;
                let ok = payload.get("ok").and_then(Value::as_bool).unwrap_or(false);
                self.set_status(if ok { "turn finished" } else { "turn failed" });
                self.toast(if ok { "Turn finished" } else { "Turn failed, see the transcript" }, if ok { Tone::Ok } else { Tone::Danger });
                self.send_cmd(Cmd::Usage);
                self.send_cmd(Cmd::Sessions);
                if let Some(session) = self.session.clone() {
                    self.send_cmd(Cmd::Changes { session });
                }
            }
            _ => {}
        }
    }

    /// Agent todos become board cards. Cards the user moved keep their column.
    fn sync_cards(&mut self, payload: &Value) {
        let Some(rows) = payload.get("todos").and_then(Value::as_array) else { return };
        for row in rows {
            let text = row
                .get("content")
                .or_else(|| row.get("text"))
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            if text.is_empty() {
                continue;
            }
            let col = match row.get("status").and_then(Value::as_str).unwrap_or("pending") {
                "completed" | "done" => Col::Done,
                "in_progress" | "doing" => Col::Working,
                _ => Col::Queued,
            };
            if let Some(card) = self.cards.iter_mut().find(|card| card.text == text) {
                if card.col != col && col == Col::Done {
                    card.done_at = Some(Instant::now());
                }
                card.col = col;
            } else {
                let id = self.id();
                let done_at = (col == Col::Done).then(Instant::now);
                self.cards.push(Card { id, text, col, done_at, deleting: None });
            }
        }
    }

    // ---------- actions ----------

    fn selected_model(&self) -> String {
        self.models
            .get(self.model_idx)
            .map(|row| row.route.clone())
            .unwrap_or_else(|| ECHO_ROUTE.into())
    }

    fn send_text(&mut self, text: String) {
        if !matches!(self.engine, Engine::Ready) {
            self.toast("The engine is not ready yet. Your message is still in the box.", Tone::Danger);
            return;
        }
        if self.sending {
            self.toast("A turn is still running.", Tone::Info);
            return;
        }
        self.sending = true;
        self.set_status("sending");
        let model = self.selected_model();
        // Cursor-style context: in Dev, the open file goes with the message unless turned off.
        let text = if self.tab == Tab::Dev && self.prefs.include_open_file && !self.editor_path.is_empty() {
            format!("{text}

(Open file in the editor: {})", self.editor_path)
        } else {
            text
        };
        self.send_cmd(Cmd::Send {
            session: self.session.clone(),
            root: self.project_root.clone(),
            text,
            model,
            skills: self.pinned.clone(),
        });
    }

    fn submit(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.term_input.focus_handle(cx).is_focused(window) {
            self.run_terminal(window, cx);
            return;
        }
        // Enter in the other single-line fields does that field's own job, never a send.
        if self.quick_input.focus_handle(cx).is_focused(window) {
            if let Some((path, _)) = self.quick_first(cx) {
                self.quick_open = false;
                self.set_tab(Tab::Dev);
                self.diff_of = None;
                self.send_cmd(Cmd::File { root: self.project_root.clone(), path });
                window.focus(&self.composer.focus_handle(cx), cx);
            }
            cx.notify();
            return;
        }
        if self.name_input.focus_handle(cx).is_focused(window) {
            self.save_name(cx);
            cx.notify();
            return;
        }
        if self.check_input.focus_handle(cx).is_focused(window) {
            self.start_mission(window, cx);
            cx.notify();
            return;
        }
        if self.skill_query.focus_handle(cx).is_focused(window) {
            return;
        }
        let text = self.composer.read(cx).text().trim().to_string();
        if text.is_empty() {
            return;
        }
        self.pending_clear = Some(text.clone());
        self.send_text(text);
        cx.notify();
    }

    fn start_mission(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if !matches!(self.engine, Engine::Ready) {
            self.toast("The engine is not ready yet.", Tone::Danger);
            return;
        }
        let goal = self.composer.read(cx).text().trim().to_string();
        if goal.is_empty() {
            self.toast("Type the mission goal in the box first.", Tone::Info);
            return;
        }
        let check = self.check_input.read(cx).text().trim().to_string();
        if !check.is_empty() && self.trusted != Some(true) {
            self.toast("A check command runs on your machine. Turn on Trust this folder first.", Tone::Danger);
            return;
        }
        self.composer.update(cx, |input, cx| {
            let _ = input.take_text(window, cx);
        });
        self.push_line(Who::Note, format!("Mission loop: {goal}"));
        self.send_cmd(Cmd::MissionStart {
            session: self.session.clone(),
            root: self.project_root.clone(),
            goal,
            check,
            rounds: self.rounds,
            skills: self.pinned.clone(),
            model: self.selected_model(),
        });
    }

    fn toggle_voice(&mut self) {
        if self.voice.listening() {
            self.voice.stop();
            self.voice_state = VoiceState::Off;
            self.set_status("voice off");
        } else {
            self.voice_state = VoiceState::Starting;
            self.set_status("starting voice input");
            self.voice.start(&self.prefs.voice_lang);
        }
    }

    fn save_prefs(&mut self) {
        self.prefs.clamp();
        if let Err(err) = self.prefs.save() {
            self.toast(format!("Settings were not saved: {err}"), Tone::Danger);
        }
    }

    fn add_card(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let text = self.composer.update(cx, |input, cx| input.take_text(window, cx));
        let text = text.trim().to_string();
        if text.is_empty() {
            self.toast("Type the card text in the box first.", Tone::Info);
            return;
        }
        let id = self.id();
        self.cards.push(Card { id, text, col: Col::Queued, done_at: None, deleting: None });
    }

    fn move_card(&mut self, id: u64, col: Col) {
        if let Some(card) = self.cards.iter_mut().find(|card| card.id == id) {
            if card.col != col && col == Col::Done {
                card.done_at = Some(Instant::now());
            }
            card.col = col;
        }
    }

    fn run_terminal(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let line = self.term_input.update(cx, |input, cx| input.take_text(window, cx));
        if !line.trim().is_empty() {
            self.terminal.write_line(line.trim());
        }
    }

    fn set_tab(&mut self, tab: Tab) {
        self.tab = tab;
        self.palette = false;
        if tab == Tab::Dev && self.files.is_none() && matches!(self.engine, Engine::Ready) {
            self.send_cmd(Cmd::Files { root: self.project_root.clone(), dir: String::new() });
        }
        if tab == Tab::Dev {
            if let Some(session) = self.session.clone() {
                self.send_cmd(Cmd::Changes { session });
            }
        }
        if tab == Tab::Cowork && matches!(self.engine, Engine::Ready) {
            self.send_cmd(Cmd::Missions);
        }
    }

    fn toggle_theme(&mut self, cx: &mut Context<Self>) {
        if self.wipe.is_some() {
            return;
        }
        self.prefs.light = self.skin.other() == Skin::Sky;
        self.save_prefs();
        if self.reduced {
            self.skin = self.skin.other();
            self.apply_skin(cx);
        } else {
            self.wipe = Some((Instant::now(), false));
        }
    }

    fn step_model(&mut self, dir: i32) {
        if self.models.is_empty() {
            return;
        }
        let last = self.models.len() as i32 - 1;
        self.model_idx = (self.model_idx as i32 + dir).clamp(0, last) as usize;
        self.carousel.set(self.model_idx as f64, self.reduced);
    }

    fn select_model(&mut self, index: usize) {
        self.model_idx = index;
        self.carousel.set(index as f64, self.reduced);
    }

    fn decide(&mut self, approved: bool) {
        if let Some((id, _)) = self.approval.clone() {
            self.send_cmd(Cmd::Decide { id, approved });
        }
    }

    fn hide_session(&mut self, id: String) {
        self.swipe = None;
        self.collapsing.insert(id.clone(), Instant::now());
        if self.session.as_deref() == Some(id.as_str()) {
            self.session = None;
            self.live = false;
            self.lines.clear();
        }
    }

    fn open_session(&mut self, id: String) {
        self.swipe = None;
        self.send_cmd(Cmd::Transcript { session: id });
    }

    // ---------- time ----------

    /// Retires finished animations. Returns true while anything still moves.
    fn tick(&mut self, cx: &mut Context<Self>) -> bool {
        let reduced = self.reduced;
        let now = Instant::now();
        let mut moving = false;

        if let Some((start, _)) = self.wipe {
            let elapsed = start.elapsed().as_millis() as u64;
            if elapsed >= WIPE_SWEEP + WIPE_FADE || reduced {
                self.wipe = None;
            }
            moving = true;
        }

        for toast in &mut self.toasts {
            if toast.closing.is_none() && now.duration_since(toast.born) > TOAST_LIFE && self.stack_spread.target() < 0.5 {
                toast.closing = Some(now);
            }
        }
        self.toasts.retain(|toast| toast.closing.is_none_or(|at| progress(at, COLLAPSE, reduced) < 1.0));
        if self.toasts.len() > 6 {
            let extra = self.toasts.len() - 6;
            self.toasts.drain(0..extra);
        }
        moving |= !self.toasts.is_empty();

        self.cards.retain(|card| card.deleting.is_none_or(|at| progress(at, COLLAPSE, reduced) < 1.0));
        moving |= self.cards.iter().any(|card| {
            card.deleting.is_some() || card.done_at.is_some_and(|at| progress(at, CHECK_DRAW, reduced) < 1.0)
        });

        let done: Vec<String> = self
            .collapsing
            .iter()
            .filter(|(_, at)| progress(**at, COLLAPSE, reduced) >= 1.0)
            .map(|(id, _)| id.clone())
            .collect();
        for id in done {
            self.collapsing.remove(&id);
            self.hidden.insert(id);
        }
        moving |= !self.collapsing.is_empty();

        if let Some(swipe) = &mut self.swipe {
            if let Some((from, to, at)) = swipe.settle {
                let p = progress(at, SNAP, reduced);
                swipe.offset = lerp(from, to, ease_out(p));
                if p >= 1.0 {
                    swipe.settle = None;
                }
                moving = true;
            }
        }

        moving |= self.voice_state != VoiceState::Off && !reduced;
        moving |= self.carousel.active(reduced)
            || self.stack_spread.active(reduced)
            || self.team_spread.active(reduced)
            || self.today_tokens.active(reduced)
            || self.today_cost.active(reduced)
            || decode(&self.status, self.status_at, reduced).1;
        let _ = cx;
        moving
    }
}

// ---------- small building blocks ----------

fn label(t: &Theme, text: impl Into<SharedString>) -> gpui::Div {
    div().text_size(px(12.)).font_weight(FontWeight::SEMIBOLD).text_color(t.muted).child(text.into())
}

/// Check mark that draws itself: two strokes, revealed by length.
fn check_mark(progress: f32, color: gpui::Rgba, side: f32) -> impl IntoElement {
    canvas(
        |_, _, _| (),
        move |bounds, _, window, _| {
            if progress <= 0.0 {
                return;
            }
            let o = bounds.origin;
            let s = f32::from(bounds.size.width);
            let at = |x: f32, y: f32| point(o.x + px(s * x), o.y + px(s * y));
            let (a, b, c) = ((0.16, 0.54), (0.40, 0.78), (0.86, 0.24));
            let l1 = ((b.0 - a.0) as f32).hypot(b.1 - a.1);
            let l2 = ((c.0 - b.0) as f32).hypot(c.1 - b.1);
            let drawn = progress.clamp(0.0, 1.0) * (l1 + l2);
            let mut path = PathBuilder::stroke(px(2.));
            path.move_to(at(a.0, a.1));
            if drawn <= l1 {
                let k = drawn / l1;
                path.line_to(at(lerp(a.0, b.0, k), lerp(a.1, b.1, k)));
            } else {
                let k = (drawn - l1) / l2;
                path.line_to(at(b.0, b.1));
                path.line_to(at(lerp(b.0, c.0, k), lerp(b.1, c.1, k)));
            }
            if let Ok(path) = path.build() {
                window.paint_path(path, color);
            }
        },
    )
    .w(px(side))
    .h(px(side))
    .flex_none()
}

/// Odometer readout: each digit column rolls; higher digits move only on carry.
fn odometer_view(t: &Theme, value: f64) -> gpui::Div {
    let line = 18.0;
    let digits = odometer(value, 1);
    let count = digits.len();
    let mut row = div().flex().font_family(MONO).text_size(px(13.)).line_height(px(line)).text_color(t.text);
    for (index, pos) in digits.into_iter().enumerate() {
        if index > 0 && (count - index) % 3 == 0 {
            row = row.child(div().child(","));
        }
        let pos = pos % 10.0;
        row = row.child(
            div().h(px(line)).overflow_hidden().child(
                div()
                    .flex()
                    .flex_col()
                    .mt(px(-pos * line))
                    .children((0..=10).map(move |digit| div().h(px(line)).child(format!("{}", digit % 10)))),
            ),
        );
    }
    row
}

// ---------- render ----------

impl Render for Shell {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        // Theme wipe: sweep the new ground across, swap the skin under it, then fade it away.
        if let Some((start, false)) = self.wipe {
            if start.elapsed().as_millis() as u64 >= WIPE_SWEEP {
                self.skin = self.skin.other();
                self.apply_skin(cx);
                self.wipe = Some((start, true));
            }
        }
        if self.tick(cx) {
            window.request_animation_frame();
        }

        let t = self.t();
        let body = match self.tab {
            Tab::Chat => self.chat_view(&t, cx),
            Tab::Dev => self.dev_view(&t, cx),
            Tab::Cowork => self.cowork_view(&t, cx),
            Tab::Settings => self.settings_view(&t, cx),
        };

        div()
            .id("shell")
            .key_context("Shell")
            .track_focus(&self.focus)
            .on_action(cx.listener(|this, _: &Submit, window, cx| this.submit(window, cx)))
            .on_action(cx.listener(|this, _: &ToggleTheme, _, cx| {
                this.toggle_theme(cx);
                cx.notify();
            }))
            .on_action(cx.listener(|this, _: &ShowChat, _, cx| {
                this.set_tab(Tab::Chat);
                cx.notify();
            }))
            .on_action(cx.listener(|this, _: &ShowDev, _, cx| {
                this.set_tab(Tab::Dev);
                cx.notify();
            }))
            .on_action(cx.listener(|this, _: &ShowCowork, _, cx| {
                this.set_tab(Tab::Cowork);
                cx.notify();
            }))
            .on_action(cx.listener(|this, _: &ToggleCommands, _, cx| {
                this.palette = !this.palette;
                cx.notify();
            }))
            .on_action(cx.listener(|this, _: &Dismiss, window, cx| {
                let had_overlay = this.skills_open || this.quick_open || this.model_menu;
                this.palette = false;
                this.swipe = None;
                this.skills_open = false;
                this.quick_open = false;
                this.model_menu = false;
                if had_overlay {
                    window.focus(&this.composer.focus_handle(cx), cx);
                }
                cx.notify();
            }))
            .on_action(cx.listener(|this, _: &ToggleMotion, _, cx| {
                this.reduced = !this.reduced;
                cx.notify();
            }))
            .on_action(cx.listener(|this, _: &PrevModel, _, cx| {
                this.step_model(-1);
                cx.notify();
            }))
            .on_action(cx.listener(|this, _: &NextModel, _, cx| {
                this.step_model(1);
                cx.notify();
            }))
            .on_action(cx.listener(|this, _: &ToggleVoice, _, cx| {
                this.toggle_voice();
                cx.notify();
            }))
            .on_action(cx.listener(|this, _: &QuickOpen, window, cx| {
                this.open_quick(window, cx);
                cx.notify();
            }))
            .on_action(cx.listener(|this, _: &FocusAgent, window, cx| {
                if this.tab == Tab::Settings {
                    this.set_tab(Tab::Dev);
                }
                window.focus(&this.composer.focus_handle(cx), cx);
                cx.notify();
            }))
            .on_action(cx.listener(|this, _: &ShowSettings, _, cx| {
                this.set_tab(Tab::Settings);
                cx.notify();
            }))
            .on_action(cx.listener(|this, _: &ToggleSkills, window, cx| {
                this.open_skills(window, cx);
                cx.notify();
            }))
            .on_action(cx.listener(|_, _: &FocusNext, window, cx| window.focus_next(cx)))
            .on_action(cx.listener(|_, _: &FocusPrev, window, cx| window.focus_prev(cx)))
            .size_full()
            .relative()
            .flex()
            .flex_col()
            .bg(t.bg)
            .text_color(t.text)
            .font_family(UI)
            .text_size(px(self.prefs.text_size as f32))
            .child(self.title_bar(&t, cx))
            .when(self.palette, |el| el.child(self.command_strip(&t, cx)))
            .child(div().flex_1().flex().min_h_0().child(body))
            .when(self.skills_open, |el| el.child(self.skills_sheet(&t, cx)))
            .when(self.quick_open, |el| el.child(self.quick_open_sheet(&t, cx)))
            .child(self.toast_stack(&t, cx))
            .when_some(self.wipe, |el, (start, _)| el.child(self.wipe_overlay(start, window)))
    }
}

impl Shell {
    fn wipe_overlay(&self, start: Instant, window: &Window) -> AnyElement {
        let elapsed = start.elapsed().as_millis() as u64;
        let width = f32::from(window.viewport_size().width);
        if elapsed < WIPE_SWEEP {
            let p = ease_in_out(progress(start, WIPE_SWEEP, self.reduced));
            let target = theme(self.skin.other());
            div()
                .absolute()
                .top_0()
                .left_0()
                .bottom_0()
                .w(px(width * p))
                .bg(target.bg)
                .border_r_2()
                .border_color(target.accent)
                .into_any_element()
        } else {
            let p = ((elapsed - WIPE_SWEEP) as f32 / WIPE_FADE as f32).clamp(0.0, 1.0);
            let now = theme(self.skin);
            div()
                .absolute()
                .top_0()
                .left_0()
                .size_full()
                .bg(alpha(now.bg, 1.0 - p))
                .into_any_element()
        }
    }

    fn title_bar(&self, t: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let (status, _) = decode(&self.status, self.status_at, self.reduced);
        let dot = match self.engine {
            Engine::Ready => t.ok,
            Engine::Starting => t.muted,
            Engine::Failed(_) => t.danger,
        };
        let tab = |label: &'static str, value: Tab, cx: &mut Context<Self>| {
            let active = self.tab == value;
            let hover_text = t.text;
            let keys = match value {
                Tab::Chat => "Talk to one model. Ctrl+1",
                Tab::Dev => "Editor, agent and terminal. Ctrl+2",
                Tab::Cowork => "Mission loop and board. Ctrl+3",
                Tab::Settings => "Profile and settings. Ctrl+,",
            };
            widgets::control(t, label, label)
                .role(gpui::Role::Tab)
                .tooltip(tip(t, keys))
                .h_full()
                .px(px(12.))
                .flex()
                .items_center()
                .border_b_2()
                .border_color(if active { t.accent } else { alpha(t.accent, 0.0) })
                .text_color(if active { t.text } else { t.muted })
                .font_weight(if active { FontWeight::SEMIBOLD } else { FontWeight::NORMAL })
                .cursor_pointer()
                .hover(move |style| style.text_color(hover_text))
                .child(label)
                .on_click(cx.listener(move |this, _, _, cx| {
                    this.set_tab(value);
                    cx.notify();
                }))
        };
        div()
            .h(px(48.))
            .flex_none()
            .flex()
            .items_center()
            .gap(px(14.))
            .pl(px(10.))
            .pr(px(12.))
            .bg(t.bg_soft)
            .border_b_1()
            .border_color(t.line)
            .child(
                // Official mark, unaltered, at the navbar size from Infaix/infaix (14 x 34).
                div()
                    .w(px(24.))
                    .h(px(40.))
                    .rounded(px(3.))
                    .bg(t.logo_tile)
                    .flex()
                    .items_center()
                    .justify_center()
                    .child(img(self.logo.clone()).w(px(14.)).h(px(34.))),
            )
            .child(div().font_family(DISPLAY).text_size(px(16.)).font_weight(FontWeight::SEMIBOLD).child("InfaixCode"))
            .child(
                div()
                    .h_full()
                    .flex()
                    .ml(px(8.))
                    .child(tab("Chat", Tab::Chat, cx))
                    .child(tab("Dev", Tab::Dev, cx))
                    .child(tab("Cowork", Tab::Cowork, cx)),
            )
            .child(div().flex_1())
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(6.))
                    .child(label(t, "Today"))
                    .child(odometer_view(t, self.today_tokens.value(self.reduced)))
                    .child(div().text_size(px(12.)).text_color(t.muted).child("tokens"))
                    .child(
                        div()
                            .font_family(MONO)
                            .text_size(px(13.))
                            .child(format!("${:.4}", self.today_cost.value(self.reduced))),
                    ),
            )
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(6.))
                    .w(px(220.))
                    .child(div().size(px(7.)).rounded_full().bg(dot))
                    .child(div().font_family(MONO).text_size(px(12.)).text_color(t.muted).truncate().child(status)),
            )
            .child(ghost(t, "theme", self.skin.switch_label()).on_click(cx.listener(|this, _, _, cx| {
                this.toggle_theme(cx);
                cx.notify();
            })))
            .child(ghost(t, "commands", "Commands").tooltip(tip(t, "All commands and shortcuts. Ctrl+K")).on_click(cx.listener(|this, _, _, cx| {
                this.palette = !this.palette;
                cx.notify();
            })))
            .child(
                widgets::control(t, "profile", "Profile and settings")
                    .tooltip(tip(t, "Profile and settings. Ctrl+,"))
                    .rounded_full()
                    .border_1()
                    .border_color(if self.tab == Tab::Settings { t.accent } else { alpha(t.line, 0.0) })
                    .child(avatar(t, self.prefs.initials(), 28.0, self.tab == Tab::Settings))
                    .on_click(cx.listener(|this, _, _, cx| {
                        this.set_tab(if this.tab == Tab::Settings { Tab::Chat } else { Tab::Settings });
                        cx.notify();
                    })),
            )
            .into_any_element()
    }

    fn command_strip(&self, t: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let item = |id: &'static str, text: &'static str, keys: &'static str| {
            let hover = t.panel;
            div()
                .id(id)
                .flex()
                .gap(px(8.))
                .px(px(10.))
                .py(px(5.))
                .rounded(px(3.))
                .cursor_pointer()
                .hover(move |style| style.bg(hover))
                .child(div().child(text))
                .child(div().font_family(MONO).text_size(px(12.)).text_color(t.muted).child(keys))
        };
        div()
            .flex()
            .flex_wrap()
            .items_center()
            .gap(px(4.))
            .px(px(12.))
            .py(px(6.))
            .bg(t.panel_2)
            .border_b_1()
            .border_color(t.line)
            .child(item("c-chat", "Chat", "Ctrl+1").on_click(cx.listener(|this, _, _, cx| {
                this.set_tab(Tab::Chat);
                cx.notify();
            })))
            .child(item("c-dev", "Dev", "Ctrl+2").on_click(cx.listener(|this, _, _, cx| {
                this.set_tab(Tab::Dev);
                cx.notify();
            })))
            .child(item("c-cowork", "Cowork", "Ctrl+3").on_click(cx.listener(|this, _, _, cx| {
                this.set_tab(Tab::Cowork);
                cx.notify();
            })))
            .child(item("c-theme", self.skin.switch_label(), "Ctrl+T").on_click(cx.listener(|this, _, _, cx| {
                this.toggle_theme(cx);
                cx.notify();
            })))
            .child(
                item("c-motion", if self.reduced { "Turn motion on" } else { "Reduce motion" }, "Ctrl+M").on_click(
                    cx.listener(|this, _, _, cx| {
                        this.reduced = !this.reduced;
                        cx.notify();
                    }),
                ),
            )
            .child(item("c-voice", if self.voice.listening() { "Stop voice input" } else { "Voice input" }, "Ctrl+Space").on_click(cx.listener(|this, _, _, cx| {
                this.toggle_voice();
                cx.notify();
            })))
            .child(item("c-skills", "Skills", "Ctrl+/").on_click(cx.listener(|this, _, window, cx| {
                this.open_skills(window, cx);
                cx.notify();
            })))
            .child(item("c-quick", "Open file", "Ctrl+P").on_click(cx.listener(|this, _, window, cx| {
                this.open_quick(window, cx);
                cx.notify();
            })))
            .child(item("c-settings", "Settings", "Ctrl+,").on_click(cx.listener(|this, _, _, cx| {
                this.set_tab(Tab::Settings);
                cx.notify();
            })))
            .child(item("c-close", "Close", "Esc").on_click(cx.listener(|this, _, _, cx| {
                this.palette = false;
                cx.notify();
            })))
            .into_any_element()
    }

    fn toast_stack(&self, t: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let spread = self.stack_spread.value(self.reduced) as f32;
        let height = 56.0;
        let count = self.toasts.len();
        let visible = count.min(4);
        let stack_h = lerp(height + 16.0, (height + 8.0) * visible as f32, spread).max(height);
        let mut stack = div()
            .id("toasts")
            .absolute()
            .bottom(px(16.))
            .right(px(16.))
            .w(px(340.))
            .h(px(if count == 0 { 0.0 } else { stack_h }))
            .on_hover(cx.listener(|this, hovered: &bool, _, cx| {
                this.stack_spread.set(if *hovered { 1.0 } else { 0.0 }, this.reduced);
                cx.notify();
            }));
        // Oldest first so the newest paints on top.
        for (depth, toast) in self.toasts.iter().rev().enumerate().take(visible).collect::<Vec<_>>().into_iter().rev() {
            let enter = ease_out(progress(toast.born, TOAST_IN, self.reduced));
            let close = toast.closing.map(|at| ease_out(progress(at, COLLAPSE, self.reduced))).unwrap_or(0.0);
            let d = depth as f32;
            let y = lerp(d * 8.0, d * (height + 8.0), spread) - (1.0 - enter) * 12.0;
            let inset = lerp(d * 10.0, 0.0, spread);
            let fade = enter * (1.0 - close) * if depth == 0 { 1.0 } else { lerp(0.75, 1.0, spread) };
            let tone = match toast.tone {
                Tone::Info => t.accent,
                Tone::Ok => t.ok,
                Tone::Danger => t.danger,
            };
            let id = toast.id;
            stack = stack.child(
                div()
                    .id(SharedString::from(format!("toast-{id}")))
                    .absolute()
                    .bottom(px(y))
                    .left(px(inset))
                    .right(px(inset))
                    .h(px(height * (1.0 - close)))
                    .overflow_hidden()
                    .opacity(fade)
                    .rounded(px(4.))
                    .bg(t.panel_2)
                    .border_1()
                    .border_color(alpha(tone, 0.6))
                    .shadow_md()
                    .px(px(12.))
                    .flex()
                    .items_center()
                    .gap(px(10.))
                    .cursor_pointer()
                    .when(toast.tone == Tone::Ok, |el| {
                        el.child(check_mark(progress(toast.born, CHECK_DRAW, self.reduced), tone, 16.0))
                    })
                    .when(toast.tone != Tone::Ok, |el| el.child(div().size(px(7.)).rounded_full().bg(tone)))
                    .child(div().flex_1().text_size(px(13.)).text_color(t.text).line_clamp(2).child(toast.text.clone()))
                    .on_click(cx.listener(move |this, _, _, cx| {
                        if let Some(toast) = this.toasts.iter_mut().find(|toast| toast.id == id) {
                            toast.closing.get_or_insert_with(Instant::now);
                        }
                        cx.notify();
                    })),
            );
        }
        stack.into_any_element()
    }

    fn composer_row(&self, t: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let ready = matches!(self.engine, Engine::Ready) && !self.sending;
        let names: HashMap<&str, &str> =
            self.skills.iter().flatten().map(|row| (row.id.as_str(), row.name.as_str())).collect();
        let pinned = self.pinned.clone();
        let mut chips = div().flex().flex_wrap().items_center().gap(px(6.));
        for id in pinned {
            let name = names.get(id.as_str()).copied().unwrap_or(id.as_str()).to_string();
            let remove = id.clone();
            chips = chips.child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(4.))
                    .pl(px(8.))
                    .pr(px(2.))
                    .py(px(1.))
                    .rounded(px(3.))
                    .border_1()
                    .border_color(alpha(t.accent, 0.5))
                    .text_size(px(12.))
                    .child(div().text_color(t.accent).child(name.clone()))
                    .child(
                        widgets::control(t, SharedString::from(format!("unpin-{id}")), format!("Remove skill {name}"))
                            .px(px(4.))
                            .rounded(px(2.))
                            .text_color(t.muted)
                            .hover(|style| style.underline())
                            .child("x")
                            .on_click(cx.listener(move |this, _, _, cx| {
                                this.pinned.retain(|p| p != &remove);
                                cx.notify();
                            })),
                    ),
            );
        }
        let listening = self.voice_state != VoiceState::Off;
        let pulse = if self.reduced { 1.0 } else { 0.55 + 0.45 * ((self.status_at.elapsed().as_millis() as f32 / 260.0).sin().abs()) };
        let mic_label = match self.voice_state {
            VoiceState::Off => "Voice",
            VoiceState::Starting => "Starting",
            VoiceState::Listening => "Listening",
        };
        div()
            .flex_none()
            .flex()
            .flex_col()
            .gap(px(8.))
            .px(px(16.))
            .py(px(12.))
            .border_t_1()
            .border_color(t.line)
            .when(!self.pinned.is_empty() || listening, |el| {
                el.child(
                    div()
                        .flex()
                        .items_center()
                        .gap(px(10.))
                        .when(!self.pinned.is_empty(), |el| el.child(label(t, "Skills")).child(chips))
                        .when(listening, |el| {
                            el.child(
                                div()
                                    .flex()
                                    .items_center()
                                    .gap(px(6.))
                                    .text_size(px(12.))
                                    .text_color(t.muted)
                                    .child(div().size(px(8.)).rounded_full().bg(alpha(t.danger, pulse)))
                                    .child(if self.voice_state == VoiceState::Listening {
                                        "Listening on this computer. Speak, then press Ctrl+Space to stop."
                                    } else {
                                        "Starting speech recognition."
                                    }),
                            )
                        }),
                )
            })
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(8.))
                    // The Dev agent pane is narrow: its buttons sit on their own row above the box.
                    .when(self.tab == Tab::Dev, |el| el.flex_wrap())
                    .child(
                        ghost(t, "mic", mic_label)
                            .when(listening, |el| el.border_color(t.danger).text_color(t.danger))
                            .tooltip(tip(t, "Dictate offline with Windows speech recognition. Ctrl+Space"))
                            .on_click(cx.listener(|this, _, _, cx| {
                                this.toggle_voice();
                                cx.notify();
                            })),
                    )
                    .child(
                        ghost(t, "skills", if self.pinned.is_empty() { "Skills".to_string() } else { format!("Skills {}", self.pinned.len()) })
                            .tooltip(tip(t, "Pin up to four Infaix skills to your messages. Ctrl+/"))
                            .on_click(cx.listener(|this, _, window, cx| {
                                this.open_skills(window, cx);
                                cx.notify();
                            })),
                    )
                    .child(
                        div()
                            .flex_1()
                            .when(self.tab == Tab::Dev, |el| el.min_w(px(260.)))
                            .rounded(px(3.))
                            .border_1()
                            .border_color(t.line)
                            .overflow_hidden()
                            .child(self.composer.clone()),
                    )
                    .child(
                        primary(t, "send", if self.sending { "Running" } else { "Send" }, ready)
                            .on_click(cx.listener(|this, _, window, cx| this.submit(window, cx))),
                    ),
            )
            .into_any_element()
    }

    fn approval_bar(&self, t: &Theme, cx: &mut Context<Self>) -> Option<AnyElement> {
        let (_, tool) = self.approval.clone()?;
        Some(
            div()
                .flex_none()
                .flex()
                .items_center()
                .gap(px(10.))
                .mx(px(16.))
                .mb(px(8.))
                .px(px(12.))
                .py(px(8.))
                .rounded(px(4.))
                .bg(t.panel_2)
                .border_1()
                .border_color(t.accent)
                .child(div().flex_1().child(format!("The agent wants to run {tool}.")))
                .child(primary(t, "allow", "Allow", true).on_click(cx.listener(|this, _, _, cx| {
                    this.decide(true);
                    cx.notify();
                })))
                .child(ghost(t, "deny", "Deny").on_click(cx.listener(|this, _, _, cx| {
                    this.decide(false);
                    cx.notify();
                })))
                .into_any_element(),
        )
    }

    fn transcript(&self, t: &Theme, compact: bool) -> AnyElement {
        let empty = match &self.engine {
            Engine::Starting => Some("Starting the local engine.".to_string()),
            Engine::Failed(err) => Some(format!("The engine did not start: {err}")),
            Engine::Ready if self.lines.is_empty() => Some(
                "Ask about this folder. Enter sends, Ctrl+T switches theme, Ctrl+K opens commands.".to_string(),
            ),
            Engine::Ready => None,
        };
        let mut list = div()
            .id(if compact { "transcript-compact" } else { "transcript" })
            .flex_1()
            .min_h_0()
            .overflow_y_scroll()
            .track_scroll(&self.transcript_scroll)
            .px(px(if compact { 14. } else { 28. }))
            .py(px(16.))
            .flex()
            .flex_col()
            .gap(px(14.));
        if let Some(text) = empty {
            let tone = if matches!(self.engine, Engine::Failed(_)) { t.danger } else { t.muted };
            return list.child(div().text_color(tone).child(text)).into_any_element();
        }
        for (who, text) in &self.lines {
            let (tag, tag_color, body_color, mono) = match who {
                Who::You => ("you", t.accent, t.text, false),
                Who::Agent => ("agent", t.muted, t.text, false),
                Who::Tool => ("tool", t.muted, t.muted, true),
                Who::Note => ("note", t.muted, t.muted, false),
            };
            list = list.child(
                div()
                    .flex()
                    .flex_col()
                    .gap(px(3.))
                    .child(div().font_family(MONO).text_size(px(11.)).text_color(tag_color).child(tag))
                    .child(
                        div()
                            .text_color(body_color)
                            .when(mono, |el| el.font_family(MONO).text_size(px(12.)))
                            .child(text.clone()),
                    ),
            );
        }
        list.into_any_element()
    }

    // ---------- Chat ----------

    fn chat_view(&self, t: &Theme, cx: &mut Context<Self>) -> AnyElement {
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
                    .child(self.model_carousel(t, cx))
                    .child(self.transcript(t, false))
                    .children(self.approval_bar(t, cx))
                    .child(self.composer_row(t, cx)),
            )
            .into_any_element()
    }

    fn session_rail(&self, t: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let mut rail = div()
            .w(px(264.))
            .flex_none()
            .flex()
            .flex_col()
            .bg(t.bg_soft)
            .border_r_1()
            .border_color(t.line)
            .child(
                div()
                    .flex()
                    .items_center()
                    .justify_between()
                    .px(px(14.))
                    .py(px(12.))
                    .child(label(t, "Sessions"))
                    .child(ghost(t, "new-session", "New session").on_click(cx.listener(|this, _, _, cx| {
                        this.session = None;
                        this.live = false;
                        this.lines.clear();
                        this.approval = None;
                        cx.notify();
                    }))),
            );
        let rows: Vec<&(String, String)> = match &self.sessions {
            None => {
                let text = if matches!(self.engine, Engine::Failed(_)) { "Sessions are unavailable." } else { "Loading sessions." };
                return rail.child(div().px(px(14.)).text_color(t.muted).child(text)).into_any_element();
            }
            Some(rows) => rows.iter().filter(|(id, _)| !self.hidden.contains(id)).collect(),
        };
        if rows.is_empty() {
            return rail
                .child(div().px(px(14.)).text_color(t.muted).child("No sessions yet. Send a message to start one."))
                .into_any_element();
        }
        let mut list = div().id("sessions").flex_1().overflow_y_scroll().flex().flex_col();
        for (id, title) in rows {
            list = list.child(self.session_row(t, id, title, cx));
        }
        rail = rail
            .child(list)
            .child(div().px(px(14.)).py(px(8.)).text_size(px(11.)).text_color(t.muted).child("Drag a row left for Open and Hide."));
        rail.into_any_element()
    }

    fn session_row(&self, t: &Theme, id: &str, title: &str, cx: &mut Context<Self>) -> AnyElement {
        let row_h = 44.0;
        let collapse = self.collapsing.get(id).map(|at| ease_out(progress(*at, COLLAPSE, self.reduced))).unwrap_or(0.0);
        let offset = self.swipe.as_ref().filter(|swipe| swipe.id == id).map(|swipe| swipe.offset).unwrap_or(0.0);
        let active = self.session.as_deref() == Some(id);
        let id_owned = id.to_string();
        let (down_id, move_id, open_id, hide_id, click_id) =
            (id_owned.clone(), id_owned.clone(), id_owned.clone(), id_owned.clone(), id_owned.clone());
        let title = if title.trim().is_empty() { id.to_string() } else { title.to_string() };
        let hover = t.panel;
        div()
            .id(SharedString::from(format!("row-{id}")))
            .relative()
            .h(px(row_h * (1.0 - collapse)))
            .opacity(1.0 - collapse)
            .overflow_hidden()
            .flex_none()
            // Actions revealed by the swipe.
            .child(
                div()
                    .absolute()
                    .top_0()
                    .bottom_0()
                    .right_0()
                    .flex()
                    .child(
                        div()
                            .id(SharedString::from(format!("open-{id}")))
                            .w(px(68.))
                            .h_full()
                            .flex()
                            .items_center()
                            .justify_center()
                            .bg(t.panel_2)
                            .text_color(t.text)
                            .cursor_pointer()
                            .child("Open")
                            .on_click(cx.listener(move |this, _, _, cx| {
                                this.open_session(open_id.clone());
                                cx.notify();
                            })),
                    )
                    .child(
                        div()
                            .id(SharedString::from(format!("hide-{id}")))
                            .w(px(68.))
                            .h_full()
                            .flex()
                            .items_center()
                            .justify_center()
                            .bg(t.danger)
                            .text_color(t.on_fill)
                            .cursor_pointer()
                            .child("Hide")
                            .on_click(cx.listener(move |this, _, _, cx| {
                                this.hide_session(hide_id.clone());
                                cx.notify();
                            })),
                    ),
            )
            // The row itself slides over the actions.
            .child(
                div()
                    .id(SharedString::from(format!("face-{id}")))
                    .absolute()
                    .top_0()
                    .bottom_0()
                    .left(px(offset))
                    .w_full()
                    .px(px(14.))
                    .flex()
                    .items_center()
                    .gap(px(8.))
                    .bg(if active { t.panel } else { t.bg_soft })
                    .border_b_1()
                    .border_color(t.line)
                    .cursor_pointer()
                    .hover(move |style| style.bg(hover))
                    .when(active, |el| el.child(div().size(px(6.)).rounded_full().bg(t.accent)))
                    .child(div().flex_1().truncate().child(title))
                    .on_mouse_down(
                        MouseButton::Left,
                        cx.listener(move |this, event: &MouseDownEvent, _, cx| {
                            let x = f32::from(event.position.x);
                            let offset = this.swipe.as_ref().filter(|s| s.id == down_id).map(|s| s.offset).unwrap_or(0.0);
                            this.swipe = Some(Swipe { id: down_id.clone(), offset, anchor: Some(x - offset), moved: false, settle: None });
                            cx.notify();
                        }),
                    )
                    .on_mouse_move(cx.listener(move |this, event: &MouseMoveEvent, _, cx| {
                        let Some(swipe) = this.swipe.as_mut().filter(|s| s.id == move_id) else { return };
                        let (Some(anchor), Some(MouseButton::Left)) = (swipe.anchor, event.pressed_button) else { return };
                        let next = (f32::from(event.position.x) - anchor).clamp(SWIPE_OPEN, 0.0);
                        if (next - swipe.offset).abs() > 0.5 {
                            swipe.moved |= (next - swipe.offset).abs() > 3.0 || swipe.moved;
                            swipe.offset = next;
                            cx.notify();
                        }
                    }))
                    .on_mouse_up(MouseButton::Left, cx.listener(|this, _: &MouseUpEvent, _, cx| {
                        this.end_swipe();
                        cx.notify();
                    }))
                    .on_mouse_up_out(MouseButton::Left, cx.listener(|this, _: &MouseUpEvent, _, cx| {
                        this.end_swipe();
                        cx.notify();
                    }))
                    .on_click(cx.listener(move |this, _, _, cx| {
                        let tapped = this.swipe.as_ref().is_none_or(|s| !s.moved && s.offset > -2.0);
                        if tapped {
                            this.open_session(click_id.clone());
                        }
                        cx.notify();
                    })),
            )
            .into_any_element()
    }

    fn end_swipe(&mut self) {
        let Some(swipe) = self.swipe.as_mut() else { return };
        if swipe.anchor.take().is_none() {
            return;
        }
        let to = if swipe.offset < SWIPE_OPEN / 2.0 { SWIPE_OPEN } else { 0.0 };
        swipe.settle = Some((swipe.offset, to, Instant::now()));
    }

    fn model_carousel(&self, t: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let height = 96.0;
        let mut strip = div()
            .id("models")
            .relative()
            .flex_none()
            .h(px(height))
            .w_full()
            .overflow_hidden()
            .border_b_1()
            .border_color(t.line);
        if self.models.is_empty() {
            let text = match self.engine {
                Engine::Ready => "Loading models.",
                Engine::Starting => "Models load when the engine is ready.",
                Engine::Failed(_) => "Models are unavailable.",
            };
            return strip
                .child(div().size_full().flex().items_center().justify_center().text_color(t.muted).child(text))
                .into_any_element();
        }
        let pos = self.carousel.value(self.reduced) as f32;
        // Far cards first so the selected one paints on top.
        let mut order: Vec<usize> = (0..self.models.len()).filter(|i| (*i as f32 - pos).abs() < 2.6).collect();
        order.sort_by(|a, b| {
            let da = (*a as f32 - pos).abs();
            let db = (*b as f32 - pos).abs();
            db.partial_cmp(&da).unwrap_or(std::cmp::Ordering::Equal)
        });
        for index in order {
            let row = &self.models[index];
            let d = index as f32 - pos;
            let k = 1.0 - 0.18 * d.abs();
            let w = 212.0 * k;
            let h = 60.0 * k;
            let selected = index == self.model_idx;
            strip = strip.child(
                div()
                    .id(SharedString::from(format!("model-{index}")))
                    .absolute()
                    .top(px((height - h) / 2.0))
                    .left(relative(0.5))
                    .ml(px(d * 204.0 - w / 2.0))
                    .w(px(w))
                    .h(px(h))
                    .opacity((1.0 - 0.34 * d.abs()).max(0.0))
                    .rounded(px(4.))
                    .bg(if selected { t.panel } else { t.bg_soft })
                    .border_1()
                    .border_color(if selected { t.accent } else { t.line })
                    .when(selected, |el| el.shadow_md())
                    .px(px(12.))
                    .flex()
                    .flex_col()
                    .justify_center()
                    .gap(px(2.))
                    .cursor_pointer()
                    .child(div().text_size(px(13.)).truncate().child(row.label.clone()))
                    .child(
                        div()
                            .flex()
                            .gap(px(6.))
                            .font_family(MONO)
                            .text_size(px(11.))
                            .text_color(t.muted)
                            .child(div().truncate().child(row.route.clone()))
                            .when(row.free, |el| el.child(div().text_color(t.ok).child("free"))),
                    )
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.select_model(index);
                        cx.notify();
                    })),
            );
        }
        strip
            .child(
                ghost(t, "prev-model", "Prev").absolute().left(px(12.)).top(px(32.)).on_click(cx.listener(|this, _, _, cx| {
                    this.step_model(-1);
                    cx.notify();
                })),
            )
            .child(
                ghost(t, "next-model", "Next").absolute().right(px(12.)).top(px(32.)).on_click(cx.listener(|this, _, _, cx| {
                    this.step_model(1);
                    cx.notify();
                })),
            )
            .into_any_element()
    }

    // ---------- Dev ----------

    // ---------- Cowork ----------

    fn team(&self, t: &Theme, cx: &mut Context<Self>) -> AnyElement {
        // Avatar fan out: roles overlap at rest and spread with their names on hover.
        // Initials stand for roles, not people, so there are no invented portraits.
        let spread = self.team_spread.value(self.reduced) as f32;
        let roles = [("L", "Lead"), ("S", "Scout"), ("B", "Builder"), ("C", "Critic"), ("V", "Verifier")];
        let mut row = div()
            .id("team")
            .flex()
            .items_start()
            .on_hover(cx.listener(|this, hovered: &bool, _, cx| {
                this.team_spread.set(if *hovered { 1.0 } else { 0.0 }, this.reduced);
                cx.notify();
            }));
        for (index, (initial, name)) in roles.into_iter().enumerate() {
            row = row.child(
                div()
                    .flex()
                    .flex_col()
                    .items_center()
                    .gap(px(4.))
                    .when(index > 0, |el| el.ml(px(lerp(-12.0, 10.0, spread))))
                    .child(
                        div()
                            .size(px(32.))
                            .rounded_full()
                            .border_2()
                            .border_color(t.bg)
                            .bg(t.panel_2)
                            .flex()
                            .items_center()
                            .justify_center()
                            .text_size(px(12.))
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(if index == 0 { t.accent } else { t.text })
                            .child(initial),
                    )
                    .child(div().text_size(px(11.)).text_color(alpha(t.muted, spread)).child(name)),
            );
        }
        row.into_any_element()
    }

    fn board_column(&self, t: &Theme, col: Col, cx: &mut Context<Self>) -> AnyElement {
        let cards: Vec<&Card> = self.cards.iter().filter(|card| card.col == col).collect();
        let over_bg = t.panel_2;
        let over_line = t.accent;
        let mut column = div()
            .id(col.name())
            .flex_1()
            .min_w_0()
            .flex()
            .flex_col()
            .gap(px(8.))
            .p(px(10.))
            .rounded(px(4.))
            .bg(t.bg_soft)
            .border_1()
            .border_color(t.line)
            .drag_over::<CardDrag>(move |style, _, _, _| style.bg(over_bg).border_color(over_line))
            .on_drop(cx.listener(move |this, drag: &CardDrag, _, cx| {
                this.move_card(drag.id, col);
                cx.notify();
            }))
            .child(
                div()
                    .flex()
                    .justify_between()
                    .child(label(t, col.name()))
                    .child(div().font_family(MONO).text_size(px(12.)).text_color(t.muted).child(format!("{}", cards.len()))),
            );
        if cards.is_empty() {
            column = column.child(div().text_size(px(12.)).text_color(t.muted).child(match col {
                Col::Queued => "Cards you add or the Lead plans land here.",
                Col::Working => "Drag a card here when work starts.",
                Col::Done => "Drag a card here when it passes its check.",
            }));
        }
        for card in cards {
            let collapse = card.deleting.map(|at| ease_out(progress(at, COLLAPSE, self.reduced))).unwrap_or(0.0);
            let drag = CardDrag { id: card.id, text: card.text.clone(), t: *t };
            let id = card.id;
            let lift = t.accent;
            column = column.child(
                div()
                    .id(SharedString::from(format!("card-{}", card.id)))
                    .max_h(px(140.0 * (1.0 - collapse)))
                    .opacity(1.0 - collapse)
                    .overflow_hidden()
                    .px(px(12.))
                    .py(px(10.))
                    .rounded(px(4.))
                    .bg(t.panel)
                    .border_1()
                    .border_color(t.line)
                    .cursor_grab()
                    .hover(move |style| style.border_color(lift))
                    .flex()
                    .items_start()
                    .gap(px(8.))
                    .when_some(card.done_at, |el, at| el.child(check_mark(progress(at, CHECK_DRAW, self.reduced), t.ok, 16.0)))
                    .child(div().flex_1().text_size(px(13.)).child(card.text.clone()))
                    .child(
                        div()
                            .id(SharedString::from(format!("del-{}", card.id)))
                            .text_size(px(12.))
                            .text_color(t.muted)
                            .cursor_pointer()
                            .hover(|style| style.underline())
                            .child("Delete")
                            .on_click(cx.listener(move |this, _, _, cx| {
                                if let Some(card) = this.cards.iter_mut().find(|card| card.id == id) {
                                    card.deleting.get_or_insert_with(Instant::now);
                                }
                                cx.notify();
                            })),
                    )
                    .on_drag(drag, |drag, _, _, cx| cx.new(|_| drag.clone())),
            );
        }
        column.into_any_element()
    }

}

fn main() {
    let project_root = std::env::current_dir()
        .map(|path| path.to_string_lossy().into_owned())
        .unwrap_or_else(|_| ".".into());
    let reduced = std::env::var("INFAIX_REDUCED_MOTION").is_ok_and(|value| value == "1");

    let (prefs, prefs_warning) = Prefs::load();
    let reduced = reduced || prefs.reduced;

    application().run(move |cx: &mut App| {
        // Brand typefaces from Infaix/infaix (OFL, see assets/fonts): Space Grotesk for display, Inter for text.
        if let Err(err) = cx.text_system().add_fonts(vec![std::borrow::Cow::Borrowed(INTER_TTF), std::borrow::Cow::Borrowed(GROTESK_TTF)]) {
            eprintln!("fonts not loaded: {err}");
        }
        cx.bind_keys([
            KeyBinding::new("backspace", input::Backspace, None),
            KeyBinding::new("delete", input::Delete, None),
            KeyBinding::new("left", input::Left, None),
            KeyBinding::new("right", input::Right, None),
            KeyBinding::new("shift-left", input::SelectLeft, None),
            KeyBinding::new("shift-right", input::SelectRight, None),
            KeyBinding::new("ctrl-a", input::SelectAll, None),
            KeyBinding::new("ctrl-v", input::Paste, None),
            KeyBinding::new("ctrl-c", input::Copy, None),
            KeyBinding::new("ctrl-x", input::Cut, None),
            KeyBinding::new("home", input::Home, None),
            KeyBinding::new("end", input::End, None),
            KeyBinding::new("ctrl-q", Quit, None),
            KeyBinding::new("enter", Submit, Some("TextInput")),
            KeyBinding::new("tab", FocusNext, None),
            KeyBinding::new("shift-tab", FocusPrev, None),
            KeyBinding::new("ctrl-space", ToggleVoice, None),
            KeyBinding::new("ctrl-p", QuickOpen, None),
            KeyBinding::new("ctrl-l", FocusAgent, None),
            KeyBinding::new("ctrl-,", ShowSettings, None),
            KeyBinding::new("ctrl-/", ToggleSkills, None),
            KeyBinding::new("ctrl-t", ToggleTheme, None),
            KeyBinding::new("ctrl-1", ShowChat, None),
            KeyBinding::new("ctrl-2", ShowDev, None),
            KeyBinding::new("ctrl-3", ShowCowork, None),
            KeyBinding::new("ctrl-k", ToggleCommands, None),
            KeyBinding::new("escape", Dismiss, None),
            KeyBinding::new("ctrl-m", ToggleMotion, None),
            KeyBinding::new("ctrl-[", PrevModel, None),
            KeyBinding::new("ctrl-]", NextModel, None),
        ]);
        cx.on_action(|_: &Quit, cx| cx.quit());
        let bounds = Bounds::centered(None, size(px(1360.0), px(860.0)), cx);
        let project_root = project_root.clone();
        let prefs = prefs.clone();
        let prefs_warning = prefs_warning.clone();
        cx.open_window(
            WindowOptions {
                window_bounds: Some(WindowBounds::Windowed(bounds)),
                titlebar: Some(gpui::TitlebarOptions { title: Some("InfaixCode".into()), ..Default::default() }),
                ..Default::default()
            },
            move |window, cx| {
                let composer = cx.new(|cx| TextInput::new("Ask about this folder", cx));
                let term_input = cx.new(|cx| TextInput::new("Type a command for your terminal", cx));
                let skill_query = cx.new(|cx| TextInput::new("Search skills by name or purpose", cx));
                let check_input = cx.new(|cx| TextInput::new("Check command, e.g. npm test (optional)", cx));
                let quick_input = cx.new(|cx| TextInput::new("Type part of a file name", cx));
                let name_input = cx.new(|cx| TextInput::new("Your name, shown as initials", cx));
                name_input.update(cx, |input, cx| input.set_text(&prefs.name, cx));
                window.focus(&composer.focus_handle(cx), cx);
                let (cmd, rx) = worker::start();
                let logo = Arc::new(Image::from_bytes(ImageFormat::Png, LOGO_PNG.to_vec()));
                cx.new(|cx| {
                    cx.observe(&composer, |_, _, cx| cx.notify()).detach();
                    cx.observe(&skill_query, |this: &mut Shell, _, cx| {
                        this.skill_page = 0;
                        cx.notify();
                    })
                    .detach();
                    // Ctrl+P searches the whole project through the engine as you type.
                    cx.observe(&quick_input, |this: &mut Shell, input, cx| {
                        let query = input.read(cx).text().trim().to_string();
                        if query != this.quick_sent {
                            this.quick_sent = query.clone();
                            if query.is_empty() {
                                this.quick_results.clear();
                            } else {
                                this.send_cmd(Cmd::Mentions { root: this.project_root.clone(), query });
                            }
                        }
                        cx.notify();
                    })
                    .detach();
                    cx.observe(&name_input, |_, _, cx| cx.notify()).detach();
                    // Drain engine messages ~30 times a second; render only when something arrived.
                    cx.spawn_in(window, async move |this, cx| {
                        loop {
                            cx.background_executor().timer(Duration::from_millis(33)).await;
                            let alive = this.update_in(cx, |shell: &mut Shell, window, cx| {
                                if shell.drain(window, cx) {
                                    cx.notify();
                                }
                            });
                            if alive.is_err() {
                                break;
                            }
                        }
                    })
                    .detach();
                    let mut shell = Shell {
                        skin: if prefs.light { Skin::Sky } else { Skin::Hermes },
                        wipe: None,
                        reduced,
                        tab: Tab::Chat,
                        palette: false,
                        composer,
                        term_input,
                        focus: cx.focus_handle(),
                        cmd,
                        rx,
                        engine: Engine::Starting,
                        project_root,
                        session: None,
                        sending: false,
                        pending_clear: None,
                        lines: Vec::new(),
                        live: false,
                        transcript_scroll: ScrollHandle::new(),
                        sessions: None,
                        hidden: HashSet::new(),
                        collapsing: HashMap::new(),
                        swipe: None,
                        files: None,
                        file_dir: String::new(),
                        quick_results: Vec::new(),
                        quick_sent: String::new(),
                        editor: Rope::new(),
                        editor_path: String::new(),
                        editor_scroll: UniformListScrollHandle::new(),
                        terminal: UserTerminal::start(),
                        models: Vec::new(),
                        model_idx: 0,
                        carousel: Tween::new(0.0, 320),
                        status: String::new(),
                        status_at: Instant::now(),
                        toasts: Vec::new(),
                        stack_spread: Tween::new(0.0, 200),
                        team_spread: Tween::new(0.0, 260),
                        cards: Vec::new(),
                        next_id: 0,
                        approval: None,
                        today_tokens: Tween::new(0.0, 900),
                        today_cost: Tween::new(0.0, 900),
                        logo,
                        rounds: prefs.mission_rounds,
                        pinned: prefs.skills.clone(),
                        prefs: prefs.clone(),
                        voice: Voice::new(),
                        voice_state: VoiceState::Off,
                        voice_last: String::new(),
                        skills: None,
                        skills_open: false,
                        skill_query,
                        skill_page: 0,
                        skill_source: None,
                        missions: Vec::new(),
                        check_input,
                        trusted: None,
                        changes: None,
                        diff_of: None,
                        diff_ops: None,
                        quick_open: false,
                        quick_input,
                        name_input,
                        sections: ["profile", "appearance"].into_iter().collect(),
                        model_menu: false,
                        port: 0,
                    };
                    shell.set_status("starting engine");
                    if let Some(warning) = prefs_warning.clone() {
                        shell.toast(warning, Tone::Danger);
                    }
                    shell.apply_skin(cx);
                    shell
                })
            },
        )
        .detach_and_log_err(cx);
        cx.activate(true);
    });
}
