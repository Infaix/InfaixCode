//! Native InfaixCode desktop. Chat, Dev, and Cowork tabs on the local engine.
//! The terminal client stays `apps/cli-rs`. assumes OD-26, OD-28.
//!
//! Engine I/O runs on `worker`; this file only renders state and turns input into `Cmd`s.
//! Motion lives in `motion` and is time based: frames are requested only while something moves.
mod buffer;
mod cowork_view;
mod dev_extra;
mod diff;
mod discovery;
mod editor;
mod activity;
mod flow;
mod flow_view;
mod http;
mod image_view;
mod input;
mod markdown;
mod menu_view;
mod models_view;
mod motion;
mod prefs;
mod settings_view;
mod skills_view;
mod sse;
mod syntax;
mod term;
mod theme;
mod transcript_view;
mod updates;
mod voice;
mod widgets;
mod worker;
mod workspace;

use gpui::{
    AnyElement, App, Bounds, Context, Entity, FocusHandle, Focusable, FontWeight, Image,
    ImageFormat, KeyBinding, MouseButton, MouseDownEvent, MouseMoveEvent, MouseUpEvent, PathBuilder, ScrollHandle,
    SharedString, Window, WindowBounds, WindowOptions, actions, canvas, div, img, point,
    prelude::*, px, relative, size,
};
use gpui_platform::application;
use input::{InputColors, Quit, TextInput};
use motion::{Tween, decode, ease_in_out, ease_out, lerp, odometer, progress};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::sync::mpsc::{Receiver, Sender};
use std::time::{Duration, Instant};
use term::UserTerminal;
use theme::{Skin, Theme, alpha, theme};
use prefs::Prefs;
use flow::{Cache, Undo};
use image_view::Picture;
use voice::{Voice, VoiceMsg, append_phrase};
use widgets::{bind, DISPLAY, MONO, UI, avatar, ghost, primary, tag, tip};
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
/// Errors stay long enough to read twice.
const ERROR_LIFE: Duration = Duration::from_secs(12);
const CHECK_DRAW: u64 = 420;
const SNAP: u64 = 180;
const SWIPE_OPEN: f32 = -136.0;

actions!(
    shell,
    [
        SaveFile, CloseFile, NextFile, PreviousFile, AddSelection, ToggleRail, ToggleAgent, ToggleTerminal, ShowActivity,
        Submit, ToggleTheme, ShowChat, ShowDev, ShowCowork, ToggleCommands, Dismiss, ToggleMotion, PrevModel, NextModel,
        ToggleVoice, QuickOpen, FocusAgent, ShowSettings, ToggleSkills, FocusNext, FocusPrev,
        ChooseModel, StopTurn, Allow, Deny, NewSession, GoBack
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

/// One entry of the conversation.
#[derive(Clone)]
struct Line {
    id: u64,
    who: Who,
    text: String,
    /// Agent: the model that answered. Tool: the tool and what it was pointed at.
    title: String,
    /// The tool call this row belongs to, so its result lands in the same row.
    call: String,
    ok: Option<bool>,
    /// Parsed reply. None until the next drain after the text changed.
    blocks: Option<Vec<markdown::Block>>,
}

struct Ask {
    id: String,
    tool: String,
    detail: String,
    reason: String,
    /// A yes in the first moment was probably meant for the request before this one.
    shown: Instant,
}

/// The part of a tool call worth showing: its command, path, or search.
fn brief_args(args: &Value) -> String {
    let parsed = args.as_str().and_then(|raw| serde_json::from_str::<Value>(raw).ok());
    let args = parsed.as_ref().unwrap_or(args);
    ["command", "path", "file_path", "pattern", "query", "url", "description", "prompt"]
        .iter()
        .find_map(|key| args.get(key).and_then(Value::as_str))
        .map(|text| text.lines().next().unwrap_or("").chars().take(160).collect())
        .unwrap_or_default()
}

struct Toast {
    id: u64,
    text: String,
    tone: Tone,
    born: Instant,
    closing: Option<Instant>,
    undo: Option<Undo>,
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

#[derive(Clone)]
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
    new_file_input: Entity<TextInput>,
    space: workspace::Workspace,
    updates: updates::Updates,
    crew: flow_view::Crew,
    activity: activity::Activity,
    starter_builder: Option<String>,
    /// Where the pointer is on the flow canvas.
    pointer: (f32, f32),
    /// Tool servers as the engine describes them.
    servers: Option<Vec<Value>>,
    /// Closing the app once every running save is done.
    quitting: bool,
    /// Tokens the current conversation takes up, and how many the model can hold.
    context: Option<(f64, f64)>,
    focus: FocusHandle,
    cmd: Sender<Cmd>,
    rx: Receiver<Msg>,
    engine: Engine,
    project_root: String,
    session: Option<String>,
    /// A message is on its way to the engine.
    starting: bool,
    /// Sessions with a turn in progress, so switching between them shows the right state.
    running: HashSet<String>,
    stopping: bool,
    /// A message shown before the engine confirmed it: its line and the text, to put back if sending fails.
    pending: Option<(u64, String)>,
    /// Conversations already loaded this run, shown at once while the current state loads.
    transcripts: HashMap<String, Vec<Line>>,
    refreshing: bool,
    hover_row: Option<(String, Instant)>,
    back: Vec<(Tab, Option<String>)>,
    peeking: bool,
    peek_x: Tween,
    tab_shift: Tween,
    tab_from: f32,
    sheet_y: Tween,
    sheet_grab: Option<f32>,
    sheet_closing: bool,
    /// Give the message box the keyboard again on the next frame.
    refocus: bool,
    menu_query: Entity<TextInput>,
    commands: Vec<(String, String)>,
    ecc: Option<bool>,
    picture: Option<Picture>,
    provider: Option<String>,
    /// Where the pointer was in the provider list, and a provider waiting to see if it is only passed over.
    aim_last: Option<(f32, f32)>,
    aim_wait: Option<(Option<String>, Instant)>,
    lines: Vec<Line>,
    open_tools: HashSet<u64>,
    /// Lists that failed to load, by name, with the reason.
    load_errors: HashMap<&'static str, String>,
    model_open: bool,
    model_query: Entity<TextInput>,
    model_free: bool,
    /// Highlighted row in the open search list.
    pick: usize,
    /// The last line is an answer still being written.
    live: bool,
    transcript_scroll: ScrollHandle,
    sessions: Option<Vec<(String, String)>>,
    hidden: HashSet<String>,
    collapsing: HashMap<String, Instant>,
    swipe: Option<Swipe>,
    files: Option<Vec<(String, String, bool)>>,
    quick_results: Vec<String>,
    quick_sent: String,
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
    approval: Option<Ask>,
    /// Requests behind the one on screen: subagents can ask at the same time.
    asks: Vec<Ask>,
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
        self.toasts.push(Toast { id, text: text.into(), tone, born: Instant::now(), closing: None, undo: None });
    }

    fn send_cmd(&mut self, cmd: Cmd) {
        if self.cmd.send(cmd).is_err() {
            self.set_status("engine worker stopped");
        }
    }

    fn push_line(&mut self, who: Who, text: String) -> &mut Line {
        // Follow new text only while the reader is at the end. Their own message always scrolls.
        if who == Who::You || self.at_end() {
            self.transcript_scroll.scroll_to_bottom();
        }
        if self.lines.len() >= 400 {
            let gone = self.lines.remove(0);
            self.open_tools.remove(&gone.id);
        }
        let id = self.id();
        self.lines.push(Line { id, who, text, title: String::new(), call: String::new(), ok: None, blocks: None });
        let last = self.lines.len() - 1;
        &mut self.lines[last]
    }

    fn fail_note(&mut self, text: String) {
        self.push_line(Who::Note, text).ok = Some(false);
    }

    fn clear_transcript(&mut self) {
        self.live = false;
        self.context = None;
        self.lines.clear();
        self.open_tools.clear();
        self.approval = None;
        self.asks.clear();
    }

    /// Parses replies that changed. Once per drain, so a burst of small pieces costs one parse.
    fn parse_replies(&mut self) {
        for line in self.lines.iter_mut().filter(|line| line.who == Who::Agent && line.blocks.is_none()) {
            line.blocks = Some(markdown::parse(&line.text));
        }
    }

    fn busy(&self) -> bool {
        self.starting || self.session.as_ref().is_some_and(|id| self.running.contains(id))
    }

    fn stop_turn(&mut self) {
        let Some(session) = self.session.clone().filter(|id| self.running.contains(id)) else { return };
        self.stopping = true;
        self.set_status("stopping");
        self.send_cmd(Cmd::Stop { session });
    }

    fn restart_engine(&mut self) {
        let (cmd, rx) = worker::start();
        self.cmd = cmd;
        self.rx = rx;
        self.engine = Engine::Starting;
        self.running.clear();
        self.starting = false;
        self.stopping = false;
        self.load_errors.clear();
        self.set_status("starting engine");
    }

    fn reload(&mut self, what: &'static str) {
        self.load_errors.remove(what);
        let root = self.project_root.clone();
        let cmd = match what {
            "models" => Cmd::Models,
            "sessions" => Cmd::Sessions,
            "skills" => Cmd::Skills { root },
            "team" => Cmd::Api { method: "GET", path: "/v1/team".into(), body: Value::Null, what: "team" },
            "tools" => Cmd::Api { method: "GET", path: "/v1/mcp".into(), body: Value::Null, what: "tools" },
            "files" => Cmd::Files { root, dir: String::new() },
            "trace" => {
                self.activity.stale = true;
                return;
            }
            "changes" => match self.session.clone() {
                Some(session) => Cmd::Changes { session },
                None => return,
            },
            _ => return,
        };
        self.send_cmd(cmd);
    }

    /// A list that is not there yet: still loading, or failed with a way to try again.
    fn load_state(&self, t: &Theme, what: &'static str, loading: &'static str, cx: &mut Context<Self>) -> AnyElement {
        let Some(err) = self.load_errors.get(what) else {
            return div().id(what).role(gpui::Role::Status).aria_label(loading).w_full().child(widgets::skeleton(t, 4)).into_any_element();
        };
        div()
            .flex()
            .flex_col()
            .items_start()
            .gap(px(8.))
            .child(div().text_size(px(13.)).text_color(t.danger).child(err.clone()))
            .child(ghost(t, SharedString::from(format!("retry-{what}")), "Try again").on_click(cx.listener(move |this, _, _, cx| {
                this.reload(what);
                cx.notify();
            })))
            .into_any_element()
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
        for field in [&self.composer, &self.skill_query, &self.check_input, &self.menu_query, &self.model_query, &self.quick_input, &self.name_input, &self.new_file_input].into_iter().chain(self.crew.fields.all()) {
            field.update(cx, |input, cx| {
                input.colors = colors;
                cx.notify();
            });
        }
        self.restyle_editors(cx);
    }

    // ---------- engine messages ----------

    fn drain(&mut self, window: &mut Window, cx: &mut Context<Self>) -> bool {
        let mut changed = self.drain_workspace(cx) | self.drain_updates(cx) | self.drain_team();
        while let Ok(msg) = self.rx.try_recv() {
            changed = true;
            match msg {
                Msg::Ready { port } => {
                    self.port = port;
                    self.engine = Engine::Ready;
                    self.send_cmd(Cmd::Skills { root: self.project_root.clone() });
                    self.send_cmd(Cmd::Missions);
                    self.send_cmd(Cmd::Commands { root: self.project_root.clone() });
                    self.send_cmd(Cmd::EngineSettings { ecc: None });
                    self.send_cmd(Cmd::TrustState { root: self.project_root.clone() });
                    self.set_status(format!("engine ready on port {port}"));
                    self.check_update();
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
                Msg::LoadFailed { what, err } => {
                    self.activity_failed();
                    self.load_errors.insert(what, err);
                }
                Msg::Sessions(rows) => {
                    self.load_errors.remove("sessions");
                    self.sessions = Some(rows);
                    self.save_cache();
                }
                Msg::SessionReady { session } => {
                    self.starting = false;
                    self.running.insert(session.clone());
                    self.session.get_or_insert(session);
                    self.set_status("turn running");
                }
                Msg::Stopped { session, was_running } => {
                    // Nothing was running after all (the engine restarted): free the message box.
                    if !was_running {
                        self.running.remove(&session);
                        self.stopping = false;
                        self.set_status("nothing was running");
                    }
                }
                Msg::StopFailed(err) => {
                    self.stopping = false;
                    self.toast(format!("The turn was not stopped: {err}"), Tone::Danger);
                }
                Msg::Files { dir, rows } => {
                    self.load_errors.remove("files");
                    if dir.is_empty() {
                        self.files = Some(rows.clone());
                    }
                    self.space.tree.insert(dir, rows);
                }
                Msg::Mentions { query, paths } => {
                    if query == self.quick_sent {
                        self.quick_results = paths;
                    }
                }
                Msg::File(file) => self.file_opened(file, window, cx),
                Msg::Saved { editor, at, version } => self.saved(editor, at, version, cx),
                Msg::SaveFailed { editor, err } => self.save_failed(editor, err, cx),
                Msg::FilesChanged(files) => self.files_changed(files, cx),
                Msg::Created { path } => {
                    self.reload_tree();
                    self.open_file(path, cx);
                }
                Msg::Reverted { path } => {
                    self.toast(format!("{path} is back to how it was before the agent changed it"), Tone::Ok);
                    self.diff_of = None;
                    self.reload("changes");
                }
                Msg::Sent => self.send_cmd(Cmd::Sessions),
                Msg::Nothing => {}
                Msg::Commands(rows) => self.commands = rows,
                Msg::EngineSettings { ecc } => self.ecc = Some(ecc),
                Msg::Image(picture) => {
                    self.diff_of = None;
                    self.picture = Some(picture);
                }
                Msg::SendFailed { session, err } => {
                    self.starting = false;
                    // 409 means that session really is busy with another turn.
                    if let Some(session) = session.filter(|_| !err.ends_with("(409)")) {
                        self.running.remove(&session);
                    }
                    self.set_status("send failed");
                    // Take back the message that was shown early, and return its text unless you typed on.
                    let mut back_in_box = false;
                    if let Some((line, text)) = self.pending.take() {
                        self.lines.retain(|l| l.id != line);
                        back_in_box = self.composer.read(cx).text().trim().is_empty();
                        if back_in_box {
                            self.composer.update(cx, |input, cx| input.set_text(&text, cx));
                        }
                    }
                    self.fail_note(format!("Message not sent.{} {err}", if back_in_box { " It is back in the box." } else { "" }));
                }
                Msg::Transcript { session, events, ahead } => self.take_transcript(session, events, ahead),
                Msg::Models(rows) => {
                    self.load_errors.remove("models");
                    let mut rows = rows;
                    // A refresh keeps the chosen model. Only the first load uses the default from Settings.
                    let keep = self.selected_model().unwrap_or_else(|| self.prefs.default_model.clone());
                    if !rows.iter().any(|row| row.route == ECHO_ROUTE) {
                        rows.insert(0, ModelRow { route: ECHO_ROUTE.into(), label: "echo, offline test model".into(), free: true, context: None, price_in: None, price_out: None });
                    }
                    self.models = rows;
                    if let Some(i) = self.models.iter().position(|row| row.route == keep) {
                        self.model_idx = i;
                    }
                    self.model_idx = self.model_idx.min(self.models.len().saturating_sub(1));
                    self.carousel.set(self.model_idx as f64, true);
                    self.save_cache();
                }
                Msg::Usage { today } => {
                    self.today_tokens.set(today.tokens, self.reduced);
                    self.today_cost.set(today.cost, self.reduced);
                }
                Msg::DecideFailed { id, err } => {
                    // Answered elsewhere, timed out, or its turn is over: there is nothing left to answer.
                    if err.contains("no longer waiting") {
                        self.close_ask(&id);
                    }
                    self.toast(format!("Your answer was not used: {err}"), Tone::Danger);
                }
                Msg::Decided { id, approved } => {
                    self.close_ask(&id);
                    self.toast(if approved { "Tool call allowed" } else { "Tool call denied" }, Tone::Info);
                }
                Msg::Event(event) => match event.get("type").and_then(Value::as_str) {
                    Some(kind @ ("flow.updated" | "team.updated")) => self.team_event(kind, &event["payload"], cx),
                    Some("mcp.updated") => self.servers = event["payload"]["servers"].as_array().cloned(),
                    _ => self.ingest(&event, false),
                },
                Msg::Api { what: "tools", body } => {
                    self.load_errors.remove("tools");
                    self.servers = body["servers"].as_array().cloned();
                }
                Msg::Api { what: what @ ("trace" | "checkpoints" | "rewind"), body } => self.activity_answer(what, body),
                Msg::Api { what, body } => self.team_answer(what, body, cx),
                Msg::Error(err) => {
                    self.refreshing = false;
                    self.toast(err, Tone::Danger);
                }
                Msg::Skills(rows) => {
                    let known: HashSet<String> = rows.iter().map(|row| row.id.clone()).collect();
                    self.load_errors.remove("skills");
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
                        self.send_cmd(Cmd::Transcript { session, ahead: false });
                    }
                    self.toast("Mission loop started. It keeps going until the check passes or it hits a limit.", Tone::Ok);
                    self.send_cmd(Cmd::Missions);
                    self.send_cmd(Cmd::Sessions);
                }
                Msg::Changes { session, files } => {
                    if self.session.as_deref() == Some(session.as_str()) {
                        self.load_errors.remove("changes");
                        self.changes = Some(files);
                        self.check_files(cx);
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
        self.parse_replies();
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
            // Tracked for every session: a turn can start or finish in one that is not on screen.
            if let Some(id) = event.get("sessionId").and_then(Value::as_str) {
                match kind {
                    "message.user" => {
                        self.running.insert(id.to_string());
                    }
                    "agent.settled" => {
                        self.running.remove(id);
                        let known = self.sessions.iter().flatten().find(|(row, _)| row == id).map(|(_, title)| title.clone());
                        if let Some(title) = known.filter(|_| self.session.as_deref() != Some(id)) {
                            self.toast(format!("Finished: {title}"), Tone::Ok);
                        }
                    }
                    _ => {}
                }
            }
            let Some(current) = &self.session else { return };
            if event.get("sessionId").and_then(Value::as_str).is_some_and(|id| id != current) {
                return;
            }
            if !kind.ends_with(".delta") && kind != "tool.output" {
                self.activity.stale = true;
            }
        }
        let payload = event.get("payload").cloned().unwrap_or(Value::Null);
        let text = |key: &str| payload.get(key).and_then(Value::as_str).unwrap_or("").to_string();
        match kind {
            "message.user" => {
                self.live = false;
                // Already on screen since you pressed Send: the engine's copy confirms it.
                let mine = if replay { None } else { self.pending.take() };
                match mine.and_then(|(id, _)| self.lines.iter_mut().find(|line| line.id == id)) {
                    Some(line) if !line.text.starts_with('/') => line.text = text("text"),
                    Some(_) => {}
                    None => {
                        self.push_line(Who::You, text("text"));
                    }
                }
            }
            "message.assistant.delta" => {
                let piece = text("text");
                let follow = self.at_end();
                match self.lines.last_mut() {
                    Some(line) if self.live && line.who == Who::Agent => {
                        line.text.push_str(&piece);
                        line.blocks = None;
                        if follow {
                            self.transcript_scroll.scroll_to_bottom();
                        }
                    }
                    _ => {
                        self.push_line(Who::Agent, piece);
                    }
                }
                self.live = true;
            }
            "message.assistant.final" => {
                let content = text("content");
                // The live entry becomes the final one, so it keeps its place and its buttons.
                match self.lines.last_mut() {
                    Some(line) if std::mem::take(&mut self.live) && line.who == Who::Agent => {
                        if content.trim().is_empty() {
                            self.lines.pop();
                        } else if line.text != content {
                            line.text = content;
                            line.blocks = None;
                        }
                    }
                    _ if !content.trim().is_empty() => {
                        self.push_line(Who::Agent, content);
                    }
                    _ => {}
                }
            }
            "usage.recorded" if payload.get("purpose").is_none() => {
                let model = text("model");
                if let Some(line) = self.lines.iter_mut().rev().find(|line| line.who == Who::Agent) {
                    if line.title.is_empty() {
                        line.title = model;
                    }
                }
            }
            "context.usage" => {
                let number = |key: &str| payload.get(key).and_then(Value::as_f64);
                self.context = number("used").zip(number("limit"));
            }
            "tool.requested" => {
                let args = brief_args(payload.get("arguments").unwrap_or(&Value::Null));
                let (call, title) = (text("id"), format!("{}  {args}", text("name")).trim_end().to_string());
                let line = self.push_line(Who::Tool, String::new());
                line.call = call;
                line.title = title;
            }
            "tool.finished" | "tool.denied" => {
                let denied = kind == "tool.denied";
                let ok = !denied && payload.get("ok").and_then(Value::as_bool).unwrap_or(false);
                let output = if denied { format!("Not run: {}", text("reason")) } else { text("output") };
                let (call, name) = (text("id"), text("name"));
                let line = match self.lines.iter().rposition(|line| line.who == Who::Tool && !call.is_empty() && line.call == call) {
                    Some(at) => &mut self.lines[at],
                    None => {
                        let line = self.push_line(Who::Tool, String::new());
                        line.title = name;
                        line
                    }
                };
                // A denial is followed by the failed result of the same call. The reason is the useful part.
                if line.ok.is_none() {
                    line.text = output;
                    line.ok = Some(ok);
                }
            }
            "approval.requested" => {
                let part = |key: &str| payload.pointer(&format!("/request/{key}")).and_then(Value::as_str).unwrap_or("").to_string();
                // On replay it only still matters when that turn is running.
                if !replay || self.busy() {
                    let detail: Vec<String> = ["command", "path", "url", "query", "change"].into_iter().map(part).filter(|text| !text.is_empty()).collect();
                    let detail = if detail.is_empty() { "This tool named no command, path or address.".into() } else { detail.join("\n") };
                    let tool = Some(part("tool")).filter(|tool| !tool.is_empty()).unwrap_or_else(|| "a tool".into());
                    let ask = Ask { id: text("id"), tool, detail, reason: part("reason"), shown: Instant::now() };
                    if self.approval.iter().chain(&self.asks).all(|known| known.id != ask.id) {
                        if self.approval.is_some() {
                            self.asks.push(ask);
                        } else {
                            self.approval = Some(ask);
                        }
                    }
                    self.set_status("approval waiting");
                }
            }
            "approval.decided" => self.close_ask(&text("id")),
            "todo.updated" => self.sync_cards(&payload),
            "agent.settled" if !replay => {
                let stopped = std::mem::take(&mut self.stopping);
                self.live = false;
                self.approval = None;
                self.asks.clear();
                let ok = payload.get("ok").and_then(Value::as_bool).unwrap_or(false);
                self.set_status(if stopped { "turn stopped" } else if ok { "turn finished" } else { "turn failed" });
                if stopped {
                    self.push_line(Who::Note, "You stopped this turn.".into());
                } else if ok {
                    self.toast("Turn finished", Tone::Ok);
                } else {
                    let why = Some(text("error")).filter(|why| !why.is_empty()).unwrap_or_else(|| "The engine gave no reason.".into());
                    self.fail_note(format!("This turn failed. {why}"));
                }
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

    fn selected_model(&self) -> Option<String> {
        self.models.get(self.model_idx).map(|row| row.route.clone())
    }

    fn send_text(&mut self, text: String, cx: &App) {
        if !matches!(self.engine, Engine::Ready) {
            self.toast("The engine is not ready yet. Your message is still in the box.", Tone::Danger);
            return;
        }
        if self.busy() {
            self.toast("A turn is still running. Your message is still in the box.", Tone::Info);
            return;
        }
        // Never fall back to another model in silence.
        let Some(model) = self.selected_model() else {
            self.toast("No model is loaded yet. Your message is still in the box.", Tone::Danger);
            return;
        };
        let command = text.split_whitespace().next().filter(|word| self.commands.iter().any(|(name, _)| name == word)).map(str::to_string);
        self.starting = true;
        self.set_status("sending");
        let line = self.push_line(Who::You, text.clone()).id;
        self.pending = Some((line, text.clone()));
        if let Some(name) = command {
            let args = text[name.len()..].trim().to_string();
            self.send_cmd(Cmd::Command { session: self.session.clone(), root: self.project_root.clone(), name, args, mode: self.prefs.mode.clone() });
            return;
        }
        // Cursor-style context: in Dev, the open file goes with the message unless turned off.
        let open = self.editor().map(|editor| editor.read(cx)).filter(|_| self.tab == Tab::Dev && self.prefs.include_open_file);
        let text = match open {
            Some(editor) => format!(
                "{text}\n\n(Open file in the editor: {}, cursor on line {}{})",
                editor.path,
                editor.place().0,
                if editor.dirty() { ", with edits that are not saved to disk" } else { "" }
            ),
            None => text,
        };
        self.send_cmd(Cmd::Send {
            session: self.session.clone(),
            root: self.project_root.clone(),
            text,
            model,
            skills: self.pinned.clone(),
            mode: self.prefs.mode.clone(),
        });
    }

    fn submit(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.new_file_input.focus_handle(cx).is_focused(window) {
            self.create_file(window, cx);
            return;
        }
        // Enter in the other single-line fields does that field's own job, never a send.
        if self.quick_input.focus_handle(cx).is_focused(window) {
            if let Some((path, _)) = self.quick_pick(cx) {
                self.quick_open = false;
                self.set_tab(Tab::Dev);
                self.diff_of = None;
                self.open_quick_pick(path, cx);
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
        if self.menu_query.focus_handle(cx).is_focused(window) {
            if let Some(entry) = self.menu_entries(cx).into_iter().nth(self.pick) {
                self.run_act(entry.act, window, cx);
            }
            cx.notify();
            return;
        }
        if self.model_query.focus_handle(cx).is_focused(window) {
            if let Some(index) = self.model_matches(cx).get(self.pick).copied() {
                self.choose_model(index, window, cx);
            }
            cx.notify();
            return;
        }
        if self.skill_query.focus_handle(cx).is_focused(window) {
            return;
        }
        self.submit_message(window, cx);
    }

    fn submit_message(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let text = self.composer.read(cx).text().trim().to_string();
        if text.is_empty() {
            return;
        }
        self.send_text(text, cx);
        // Shown in the conversation already. A failed send puts it back.
        if self.starting && self.pending.is_some() {
            self.composer.update(cx, |input, cx| {
                let _ = input.take_text(window, cx);
            });
        }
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
        let Some(model) = self.selected_model() else {
            self.toast("No model is loaded yet. Your goal is still in the box.", Tone::Danger);
            return;
        };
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
            model,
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

    fn set_tab(&mut self, tab: Tab) {
        if tab != self.tab {
            self.leave();
        }
        self.show_tab(tab);
    }

    fn new_session(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.leave();
        self.stash_transcript();
        self.session = None;
        self.changes = None;
        self.clear_transcript();
        window.focus(&self.composer.focus_handle(cx), cx);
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

    /// Only the request that was answered goes away. A newer one may already be on screen.
    fn close_ask(&mut self, id: &str) {
        self.asks.retain(|ask| ask.id != id);
        if self.approval.as_ref().is_some_and(|ask| ask.id == id) {
            self.approval = None;
            if !self.asks.is_empty() {
                let mut next = self.asks.remove(0);
                next.shown = Instant::now();
                self.approval = Some(next);
            }
        }
    }

    fn decide(&mut self, approved: bool) {
        if let Some(ask) = &mut self.approval {
            if approved && ask.shown.elapsed() < Duration::from_millis(600) {
                ask.shown = Instant::now(); // so a key held down never gets there
                self.toast("A new request just appeared. Read it, then allow it.", Tone::Info);
                return;
            }
            let id = ask.id.clone();
            self.send_cmd(Cmd::Decide { id, approved });
        }
    }

    fn hide_session(&mut self, id: String) {
        self.swipe = None;
        self.collapsing.insert(id.clone(), Instant::now());
        self.toast_undo("Session hidden from this list", Undo::Hidden(id.clone()));
        if self.session.as_deref() == Some(id.as_str()) {
            self.session = None;
            self.clear_transcript();
        }
    }

    fn open_session(&mut self, id: String) {
        if self.session.as_ref() != Some(&id) {
            self.leave();
        }
        self.show_session(id);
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
            if toast.closing.is_none() && now.duration_since(toast.born) > (if toast.tone == Tone::Danger || toast.undo.is_some() { ERROR_LIFE } else { TOAST_LIFE }) && self.stack_spread.target() < 0.5 {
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

        if self.sheet_closing && !self.sheet_y.active(reduced) {
            self.close_sheets();
            self.refocus = true;
        }
        if let Some((provider, since)) = self.aim_wait.clone() {
            if since.elapsed() >= models_view::AIM_WAIT {
                self.provider = provider;
                self.pick = 0;
                self.aim_wait = None;
            }
            moving = true;
        }
        moving |= self.prefetch_hovered();
        moving |= self.sheet_y.active(reduced) || self.peek_x.active(reduced) || self.tab_shift.active(reduced);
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
        if std::mem::take(&mut self.refocus) {
            window.focus(&self.composer.focus_handle(cx), cx);
        }

        let t = self.t();
        let body = match self.tab {
            Tab::Chat => self.chat_view(&t, cx),
            Tab::Dev => self.dev_view(&t, window, cx),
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
            .on_action(cx.listener(|this, _: &NewSession, window, cx| {
                this.set_tab(if this.tab == Tab::Settings { Tab::Chat } else { this.tab });
                this.new_session(window, cx);
                cx.notify();
            }))
            .on_action(cx.listener(|this, _: &GoBack, _, cx| {
                this.go_back();
                cx.notify();
            }))
            .on_mouse_down(MouseButton::Navigate(gpui::NavigationDirection::Back), cx.listener(|this, _, _, cx| {
                this.start_peek();
                cx.notify();
            }))
            .on_mouse_up(MouseButton::Navigate(gpui::NavigationDirection::Back), cx.listener(|this, _, _, cx| {
                // Esc while holding the button calls the move off.
                if this.cancel_peek() {
                    this.go_back();
                }
                cx.notify();
            }))
            .on_action(cx.listener(|this, _: &ToggleCommands, window, cx| {
                this.open_menu(window, cx);
                cx.notify();
            }))
            .on_action(cx.listener(|this, _: &Dismiss, window, cx| {
                if this.cancel_peek() {
                    cx.notify();
                    return;
                }
                if this.space.ask.take().is_some() || std::mem::take(&mut this.space.naming) || this.close_back() {
                    this.focus_main(window, cx);
                    cx.notify();
                    return;
                }
                let had_overlay = this.palette || this.skills_open || this.quick_open || this.model_menu || this.model_open;
                if !had_overlay {
                    this.diff_of = None;
                }
                this.close_sheets();
                this.swipe = None;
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
            .on_action(cx.listener(|this, _: &SaveFile, _, cx| {
                this.save_active(cx);
                cx.notify();
            }))
            .on_action(cx.listener(|this, _: &CloseFile, _, cx| {
                if this.tab == Tab::Dev {
                    this.close_tab(this.space.active, cx);
                }
                cx.notify();
            }))
            .on_action(cx.listener(|this, _: &NextFile, window, cx| this.step_file(1, window, cx)))
            .on_action(cx.listener(|this, _: &PreviousFile, window, cx| this.step_file(-1, window, cx)))
            .on_action(cx.listener(|this, _: &AddSelection, window, cx| {
                this.add_selection(window, cx);
                cx.notify();
            }))
            .on_action(cx.listener(|this, _: &ToggleRail, _, cx| {
                this.prefs.rail_open = !this.prefs.rail_open;
                this.save_prefs();
                cx.notify();
            }))
            .on_action(cx.listener(|this, _: &ToggleAgent, window, cx| {
                this.prefs.agent_open = !this.prefs.agent_open;
                this.save_prefs();
                this.focus_main(window, cx);
                cx.notify();
            }))
            .on_action(cx.listener(|this, _: &ShowActivity, _, cx| this.show_activity(cx)))
            .on_action(cx.listener(|this, _: &ToggleTerminal, window, cx| {
                this.toggle_terminal(window, cx);
                cx.notify();
            }))
            .on_mouse_move(cx.listener(|this, event: &MouseMoveEvent, _, cx| this.drag_pane(event, cx)))
            .on_mouse_up(MouseButton::Left, cx.listener(|this, _: &MouseUpEvent, _, _| this.end_drag()))
            .on_action(cx.listener(|this, _: &Quit, _, cx| {
                if this.may_quit(cx) {
                    cx.quit();
                }
            }))
            .on_action(cx.listener(|this, _: &FocusAgent, window, cx| {
                if this.tab == Tab::Settings {
                    this.set_tab(Tab::Dev);
                }
                this.prefs.agent_open = true;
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
            .on_action(cx.listener(|this, _: &ChooseModel, window, cx| {
                this.open_models(window, cx);
                cx.notify();
            }))
            .on_action(cx.listener(|this, _: &StopTurn, _, cx| {
                this.stop_turn();
                cx.notify();
            }))
            .on_action(cx.listener(|this, _: &Allow, _, cx| {
                this.decide(true);
                cx.notify();
            }))
            .on_action(cx.listener(|this, _: &Deny, _, cx| {
                this.decide(false);
                cx.notify();
            }))
            .on_action(cx.listener(|this, _: &input::Up, _, cx| {
                this.pick = this.pick.saturating_sub(1);
                cx.notify();
            }))
            .on_action(cx.listener(|this, _: &input::Down, _, cx| {
                let last = if this.palette {
                    this.menu_entries(cx).len()
                } else if this.model_open {
                    this.model_matches(cx).len().min(60)
                } else {
                    this.quick_len(cx)
                };
                this.pick = (this.pick + 1).min(last.saturating_sub(1));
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
            // Digits of equal width, so counts and costs do not wobble as they change.
            .font_features(gpui::FontFeatures(Arc::new(vec![("tnum".into(), 1)])))
            .text_size(px(self.prefs.text_size as f32))
            .child(self.title_bar(&t, cx))
            .child({
                // The page slides in from the side its tab is on, and follows the mouse's back button.
                let shown = self.tab_shift.value(self.reduced) as f32;
                let peek = self.peek_x.value(self.reduced) as f32;
                div()
                    .flex_1()
                    .min_h_0()
                    .relative()
                    .overflow_hidden()
                    .flex()
                    .child(div().size_full().relative().flex().left(px((1. - shown) * 16. * self.tab_from + peek)).opacity(0.35 + 0.65 * shown).child(body))
                    .when(peek > 1., |el| {
                        let place = self.back.last().map(|(tab, _)| tab.name()).unwrap_or("");
                        el.child(
                            div().absolute().left(px(10.)).top(px(14.)).px(px(10.)).py(px(6.)).rounded(px(4.)).bg(t.panel_2).border_1().border_color(t.accent).shadow_md().child(format!("Back to {place}")),
                        )
                    })
            })
            .when(self.palette, |el| el.child(self.menu_sheet(&t, cx)))
            .when(self.skills_open, |el| el.child(self.skills_sheet(&t, cx)))
            .when(self.quick_open, |el| el.child(self.quick_open_sheet(&t, cx)))
            .when(self.model_open, |el| el.child(self.models_sheet(&t, cx)))
            .when(self.space.ask.is_some(), |el| el.child(self.close_dialog(&t, cx)))
            .when(self.back_open(), |el| el.child(self.back_dialog(&t, cx)))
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
            .children(self.update_chip(t, cx))
            .child(ghost(t, "theme", self.skin.switch_label()).on_click(cx.listener(|this, _, _, cx| {
                this.toggle_theme(cx);
                cx.notify();
            })))
            .child(ghost(t, "commands", "Commands").tooltip(tip(t, "Search actions, sessions and commands. Ctrl+K")).on_click(cx.listener(|this, _, window, cx| {
                this.open_menu(window, cx);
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

    fn toast_stack(&self, t: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let spread = self.stack_spread.value(self.reduced) as f32;
        let height = 56.0;
        let count = self.toasts.len();
        let visible = count.min(4);
        let stack_h = lerp(height + 16.0, (height + 8.0) * visible as f32, spread).max(height);
        let mut stack = div()
            .id("toasts")
            .absolute()
            // Above the message box, so a toast never covers Send or Stop.
            .bottom(px(140.))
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
                    .when_some(toast.undo.clone(), |el, undo| {
                        el.child(ghost(t, SharedString::from(format!("undo-{id}")), "Undo").on_click(cx.listener(move |this, _, _, cx| {
                            this.undo(undo.clone());
                            cx.notify();
                        })))
                    })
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
                    .child(self.transcript(t, false, cx))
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
                    .child(ghost(t, "new-session", "New session").on_click(cx.listener(|this, _, window, cx| {
                        this.new_session(window, cx);
                        cx.notify();
                    }))),
            );
        let rows: Vec<&(String, String)> = match &self.sessions {
            None => {
                let body = if matches!(self.engine, Engine::Failed(_)) {
                    div().text_color(t.muted).child("Sessions are unavailable.").into_any_element()
                } else {
                    self.load_state(t, "sessions", "Loading sessions.", cx)
                };
                return rail.child(div().px(px(14.)).child(body)).into_any_element();
            }
            Some(rows) => rows.iter().filter(|(id, _)| !self.hidden.contains(id)).collect(),
        };
        if rows.is_empty() {
            return rail
                .child(div().px(px(14.)).text_color(t.muted).child("No sessions yet. Send a message to start one."))
                .into_any_element();
        }
        if self.load_errors.contains_key("sessions") {
            rail = rail.child(
                div()
                    .px(px(14.))
                    .pb(px(8.))
                    .flex()
                    .items_center()
                    .justify_between()
                    .text_size(px(12.))
                    .text_color(t.danger)
                    .child("Showing the last known list.")
                    .child(ghost(t, "sessions-again", "Try again").on_click(cx.listener(|this, _, _, cx| {
                        this.reload("sessions");
                        cx.notify();
                    }))),
            );
        }
        let mut list = div().id("sessions").flex_1().overflow_y_scroll().flex().flex_col();
        for (id, title) in rows {
            list = list.child(self.session_row(t, id, title, cx));
        }
        rail = rail
            .child(list)
            .when(!self.hidden.is_empty(), |el| {
                el.child(div().px(px(14.)).pt(px(8.)).child(ghost(t, "show-hidden", format!("Show {} hidden", self.hidden.len())).on_click(cx.listener(|this, _, _, cx| {
                    this.hidden.clear();
                    cx.notify();
                }))))
            })
            .child(div().px(px(14.)).py(px(8.)).text_size(px(12.)).text_color(t.muted).child("Drag a row left, or press Delete on it, to hide it."));
        rail.into_any_element()
    }

    fn session_row(&self, t: &Theme, id: &str, title: &str, cx: &mut Context<Self>) -> AnyElement {
        let row_h = 44.0;
        let collapse = self.collapsing.get(id).map(|at| ease_out(progress(*at, COLLAPSE, self.reduced))).unwrap_or(0.0);
        let offset = self.swipe.as_ref().filter(|swipe| swipe.id == id).map(|swipe| swipe.offset).unwrap_or(0.0);
        let active = self.session.as_deref() == Some(id);
        let id_owned = id.to_string();
        let key_id = id_owned.clone();
        let (hover_id, down_id, move_id, open_id, hide_id, click_id) =
            (id_owned.clone(), id_owned.clone(), id_owned.clone(), id_owned.clone(), id_owned.clone(), id_owned.clone());
        let title = if title.trim().is_empty() { id.to_string() } else { title.to_string() };
        let hover = t.panel;
        div()
            .id(SharedString::from(format!("row-{id}")))
            .relative()
            .h(px(row_h * (1.0 - collapse)))
            .opacity(1.0 - collapse)
            .overflow_hidden()
            .flex_none()
            .on_hover(cx.listener(move |this, inside: &bool, _, cx| {
                this.hover_row = inside.then(|| (hover_id.clone(), Instant::now()));
                cx.notify();
            }))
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
                widgets::control(t, SharedString::from(format!("face-{id}")), format!("Open session {title}. Delete hides it"))
                    .on_key_down(cx.listener(move |this, event: &gpui::KeyDownEvent, _, cx| {
                        if event.keystroke.key == "delete" {
                            this.hide_session(key_id.clone());
                            cx.notify();
                        }
                    }))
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
                Engine::Ready => {
                    let state = self.load_state(t, "models", "Loading models.", cx);
                    return strip.child(div().size_full().flex().items_center().justify_center().child(state)).into_any_element();
                }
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
                                let found = this.cards.iter_mut().find(|card| card.id == id && card.deleting.is_none()).map(|card| {
                                    let copy = card.clone();
                                    card.deleting = Some(Instant::now());
                                    copy
                                });
                                if let Some(card) = found {
                                    this.toast_undo("Card deleted", Undo::Card(card));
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
            bind("mod-a", input::SelectAll, None),
            bind("mod-v", input::Paste, None),
            bind("mod-c", input::Copy, None),
            bind("mod-x", input::Cut, None),
            KeyBinding::new("home", input::Home, None),
            KeyBinding::new("end", input::End, None),
            bind("mod-q", Quit, None),
            KeyBinding::new("up", input::Up, None),
            KeyBinding::new("down", input::Down, None),
            KeyBinding::new("shift-up", input::SelectUp, None),
            KeyBinding::new("shift-down", input::SelectDown, None),
            KeyBinding::new("shift-enter", input::Newline, Some("TextInput")),
            KeyBinding::new("enter", Submit, Some("TextInput")),
            bind("mod-shift-n", NewSession, None),
            // Option with an arrow moves by word on a Mac.
            KeyBinding::new(if cfg!(target_os = "macos") { "cmd-alt-left" } else { "alt-left" }, GoBack, None),
            bind("mod-shift-m", ChooseModel, None),
            bind("mod-.", StopTurn, None),
            bind("mod-y", Allow, None),
            bind("mod-n", Deny, None),
            KeyBinding::new("tab", FocusNext, None),
            KeyBinding::new("shift-tab", FocusPrev, None),
            KeyBinding::new("ctrl-space", ToggleVoice, None),
            bind("mod-p", QuickOpen, None),
            bind("mod-l", FocusAgent, None),
            bind("mod-,", ShowSettings, None),
            bind("mod-/", ToggleSkills, None),
            bind("mod-t", ToggleTheme, None),
            bind("mod-1", ShowChat, None),
            bind("mod-2", ShowDev, None),
            bind("mod-3", ShowCowork, None),
            bind("mod-k", ToggleCommands, None),
            KeyBinding::new("escape", Dismiss, None),
            bind("mod-m", ToggleMotion, None),
            bind("mod-[", PrevModel, None),
            bind("mod-]", NextModel, None),
            bind("mod-s", SaveFile, None),
            bind("mod-w", CloseFile, None),
            KeyBinding::new("ctrl-tab", NextFile, None),
            KeyBinding::new("ctrl-shift-tab", PreviousFile, None),
            bind("mod-shift-l", AddSelection, None),
            bind("mod-b", ToggleRail, None),
            bind("mod-alt-b", ToggleAgent, None),
            bind("mod-j", ToggleTerminal, None),
            bind("mod-shift-a", ShowActivity, None),
        ]);
        cx.bind_keys(editor::bindings());
        // In the terminal these belong to the shell, not to the app.
        cx.bind_keys(
            ["enter", "tab", "shift-tab", "escape", "alt-left", "up", "down", "left", "right", "home", "end", "backspace", "delete"]
                .into_iter()
                .chain(if cfg!(target_os = "macos") { [].as_slice() } else {
                    ["ctrl-a", "ctrl-b", "ctrl-c", "ctrl-x", "ctrl-y", "ctrl-n", "ctrl-t", "ctrl-m", "ctrl-[", "ctrl-]", "ctrl-l", "ctrl-p", "ctrl-k", "ctrl-s", "ctrl-w", "ctrl-q", "ctrl-/"].as_slice()
                }.iter().copied())
                .map(|key| KeyBinding::new(key, gpui::NoAction, Some("Terminal"))),
        );
        let bounds = Bounds::centered(None, size(px(1360.0), px(860.0)), cx);
        let project_root = project_root.clone();
        let prefs = prefs.clone();
        let prefs_warning = prefs_warning.clone();
        cx.open_window(
            WindowOptions {
                window_bounds: Some(WindowBounds::Windowed(bounds)),
                // Below this the three Dev columns no longer fit.
                window_min_size: Some(size(px(1040.0), px(640.0))),
                titlebar: Some(gpui::TitlebarOptions { title: Some("InfaixCode".into()), ..Default::default() }),
                ..Default::default()
            },
            move |window, cx| {
                let composer = cx.new(|cx| TextInput::multiline("Ask about this folder", 8, cx));
                let new_file_input = cx.new(|cx| TextInput::new("New file, e.g. src/app.ts", cx));
                let skill_query = cx.new(|cx| TextInput::new("Search skills by name or purpose", cx));
                let check_input = cx.new(|cx| TextInput::new("Check command, e.g. npm test (optional)", cx));
                let menu_query = cx.new(|cx| TextInput::new("Search actions, sessions and commands", cx));
                let model_query = cx.new(|cx| TextInput::new("Search models by name or provider", cx));
                let quick_input = cx.new(|cx| TextInput::new("Type part of a file name", cx));
                let name_input = cx.new(|cx| TextInput::new("Your name, shown as initials", cx));
                name_input.update(cx, |input, cx| input.set_text(&prefs.name, cx));
                window.focus(&composer.focus_handle(cx), cx);
                window.set_window_title("InfaixCode");
                let (cmd, rx) = worker::start();
                let logo = Arc::new(Image::from_bytes(ImageFormat::Png, LOGO_PNG.to_vec()));
                let shell = cx.new(|cx| {
                    cx.observe(&composer, |_, _, cx| cx.notify()).detach();
                    cx.observe(&skill_query, |this: &mut Shell, _, cx| {
                        this.skill_page = 0;
                        cx.notify();
                    })
                    .detach();
                    for query in [&model_query, &menu_query] {
                        cx.observe(query, |this: &mut Shell, _, cx| {
                            this.pick = 0;
                            cx.notify();
                        })
                        .detach();
                    }
                    let cache = Cache::load();
                    // Ctrl+P searches the whole project through the engine as you type.
                    cx.observe(&quick_input, |this: &mut Shell, input, cx| {
                        let query = dev_extra::split_line(input.read(cx).text().trim()).0.to_string();
                        if query != this.quick_sent {
                            this.pick = 0;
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
                        new_file_input,
                        space: workspace::Workspace::new(cx),
                        updates: updates::Updates::new(),
                        crew: flow_view::Crew::new(cx),
                        activity: activity::Activity::default(),
                        starter_builder: None,
                        pointer: (0., 0.),
                        servers: None,
                        quitting: false,
                        context: None,
                        focus: cx.focus_handle(),
                        cmd,
                        rx,
                        engine: Engine::Starting,
                        project_root,
                        session: None,
                        starting: false,
                        running: HashSet::new(),
                        stopping: false,
                        pending: None,
                        transcripts: HashMap::new(),
                        refreshing: false,
                        hover_row: None,
                        back: Vec::new(),
                        peeking: false,
                        peek_x: Tween::new(0.0, 160),
                        tab_shift: Tween::new(1.0, 160),
                        tab_from: 1.0,
                        sheet_y: Tween::new(0.0, 200),
                        sheet_grab: None,
                        sheet_closing: false,
                        refocus: false,
                        menu_query,
                        commands: Vec::new(),
                        ecc: None,
                        picture: None,
                        provider: None,
                        aim_last: None,
                        aim_wait: None,
                        lines: Vec::new(),
                        open_tools: HashSet::new(),
                        load_errors: HashMap::new(),
                        model_open: false,
                        model_query,
                        model_free: false,
                        pick: 0,
                        live: false,
                        transcript_scroll: ScrollHandle::new(),
                        sessions: Some(cache.sessions).filter(|rows| !rows.is_empty()),
                        hidden: HashSet::new(),
                        collapsing: HashMap::new(),
                        swipe: None,
                        files: None,
                        quick_results: Vec::new(),
                        quick_sent: String::new(),
                        model_idx: cache.models.iter().position(|row| row.route == prefs.default_model).unwrap_or(0),
                        models: cache.models,
                        carousel: Tween::new(0.0, 320),
                        status: String::new(),
                        status_at: Instant::now(),
                        toasts: Vec::new(),
                        stack_spread: Tween::new(0.0, 200),
                        team_spread: Tween::new(0.0, 260),
                        cards: Vec::new(),
                        next_id: 0,
                        approval: None,
                        asks: Vec::new(),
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
                    // Coming back from another program: it may have changed the open files.
                    cx.observe_window_activation(window, |this: &mut Shell, window, cx| {
                        if window.is_window_active() {
                            this.check_files(cx);
                        }
                    })
                    .detach();
                    shell
                });
                let guard = shell.downgrade();
                window.on_window_should_close(cx, move |_, cx| guard.update(cx, |this, cx| this.may_quit(cx)).unwrap_or(true));
                shell
            },
        )
        .detach_and_log_err(cx);
        cx.activate(true);
    });
}
