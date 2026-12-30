//! Native InfaixCode desktop. Chat, Dev, and Cowork tabs on the local engine.
//! The terminal client stays `apps/cli-rs`. assumes OD-26, OD-28.
//!
//! Engine I/O runs on `worker`; this file only renders state and turns input into `Cmd`s.
//! Motion lives in `motion` and is time based: frames are requested only while something moves.
// No console window behind the app when it is started from a shortcut.
#![cfg_attr(all(windows, not(debug_assertions)), windows_subsystem = "windows")]
mod agent_edits;
mod agents_view;
mod chats;
mod keys_view;
mod room_view;
mod title_bar;
mod buffer;
mod build_view;
mod effort;
mod slash;
mod steps;
mod cowork_view;
mod dev_extra;
mod diff;
mod discovery;
mod editor;
mod activity;
mod attach;
mod flow;
mod flow_view;
mod graph;
mod map_view;
mod http;
mod image_view;
mod docks;
mod learn_view;
mod local_view;
mod lsp;
mod menubar;
mod panels;
mod studio;
mod input;
mod markdown;
mod menu_view;
mod models_view;
mod order_view;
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
mod icons;
mod market_view;
mod dictation;
mod folder_view;
mod run_view;
mod pet;
mod stats_view;
mod working;
#[path = "../../cli-rs/src/secrets.rs"]
mod secrets;
mod languages;
mod speech;
mod voice;
mod voice_view;
mod words;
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
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::sync::mpsc::{Receiver, Sender};
use std::time::{Duration, Instant};
use term::UserTerminal;
use theme::{Skin, Theme, alpha, theme};
use prefs::Prefs;
use flow::{Cache, Undo};
use docks::{Dock, View};
use image_view::Picture;
use menubar::{Do, What};
use icons::{Icon, icon};
use voice::{Heard, LANGS, Voice, VoiceMsg, append_phrase};
use title_bar::BAR_H;
use widgets::{bind, DISPLAY, MONO, UI, avatar, ghost, primary, tag, tip};
use worker::{ChangeRow, Cmd, MissionRow, ModelRow, Msg, SkillRow};

const INTER_TTF: &[u8] = include_bytes!("../assets/fonts/Inter.ttf");
const GROTESK_TTF: &[u8] = include_bytes!("../assets/fonts/SpaceGrotesk.ttf");
/// The mark without a ground of its own: as it is, darker for light themes, and both again for small places.
const LOGOS: [&[u8]; 4] = [
    include_bytes!("../assets/infaix-logo.png"),
    include_bytes!("../assets/infaix-logo-light.png"),
    include_bytes!("../assets/infaix-logo-small.png"),
    include_bytes!("../assets/infaix-logo-light-small.png"),
];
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
        Submit, ToggleTheme, ShowChat, ShowDev, ShowCowork, ShowMap, ShowMarket, ShowStats, ToggleCommands, Dismiss, ToggleMotion, PrevModel, NextModel,
        ToggleVoice, QuickOpen, FocusAgent, ShowSettings, ToggleSkills, FocusNext, FocusPrev,
        ChooseModel, StopTurn, Allow, Deny, NewSession, GoBack
    ]
);

#[derive(Clone, Copy, PartialEq, Eq)]
enum Tab {
    Dev,
    Chat,
    Cowork,
    Map,
    Market,
    Stats,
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

/// The part of a tool call worth showing: its command, path, or search. Hidden before it is cut, so no first half of a key is left.
fn brief_args(args: &Value) -> String {
    let parsed = args.as_str().and_then(|raw| serde_json::from_str::<Value>(raw).ok());
    let args = parsed.as_ref().unwrap_or(args);
    ["command", "path", "file_path", "pattern", "query", "url", "description", "prompt"]
        .iter()
        .find_map(|key| args.get(key).and_then(Value::as_str))
        .map(|text| secrets::hide(&text.lines().next().unwrap_or("").chars().take(4000).collect::<String>()).chars().take(160).collect())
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
    /// Where the agent put it last. It only moves a card again when it has something new to say.
    told: Option<Col>,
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
            .rounded(px(widgets::R_CARD))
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
    /// Colours of an installed theme, in place of the built-in ones.
    custom: Option<Theme>,
    studio: studio::Studio,
    /// The settings page on screen.
    section: &'static str,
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
    map: map_view::Map,
    activity: activity::Activity,
    chats: chats::Chats,
    keys: keys_view::Keys,
    order: order_view::Order,
    local: local_view::Local,
    agents: agents_view::Agents,
    learn: learn_view::Learn,
    /// How full a conversation gets before older messages are summarised, 0 to 1.
    compact_at: f64,
    /// What the open model list is for.
    picking: chats::PickFor,
    model_scroll: gpui::UniformListScrollHandle,
    /// All providers are being asked for their models.
    syncing: bool,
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
    /// Which version of the Infaix skills is in use, and whether newer ones are fetched.
    skill_sync: Option<Value>,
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
    slash: slash::State,
    effort_open: bool,
    /// What the level was before the change that is on its way to the engine.
    effort_undo: Option<(String, Option<String>)>,
    /// Sent while the agent works and not read by it yet: id and text.
    waiting: Vec<(String, String)>,
    /// On their way to a working agent: number, chat and text.
    steering: Vec<(u64, String, String)>,
    /// Not read by the agent of a chat. Goes back into the box when that chat is open.
    returned: HashMap<String, String>,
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
    model_drop: bool,
    drop_closed: Option<Instant>,
    model_query: Entity<TextInput>,
    model_free: bool,
    /// Highlighted row in the open search list.
    pick: usize,
    /// The last line is an answer still being written.
    live: bool,
    /// Stored events are being replayed into lines: nothing may move the open chat.
    replaying: bool,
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
    /// What the agent asked you, with answers to pick from.
    question: Option<(String, Vec<String>)>,
    /// Messages written by hand since the app started. Only in these do "/" and "@" mean something.
    typed: HashSet<String>,
    usage_report: Option<Value>,
    stats: stats_view::Stats,
    /// What the job on screen uses.
    job: working::Job,
    /// Since the app started, for things that move on and on.
    clock: Instant,
    last_busy: Instant,
    last_done: Option<Instant>,
    pet_drawn: (pet::Mood, Instant),
    /// Requests behind the one on screen: subagents can ask at the same time.
    asks: Vec<Ask>,
    today_tokens: Tween,
    today_cost: Tween,
    logos: [Arc<Image>; 4],
    prefs: Prefs,
    voice: Voice,
    voice_state: VoiceState,
    voice_page: voice_view::VoicePage,
    voice_last: String,
    heard: Heard,
    /// Files that go along with the next message, and those of the last one until it has arrived.
    attached: Vec<attach::Attached>,
    /// Pictures and documents the engine still looks at: number, name and place.
    attaching: Vec<(u64, String, std::path::PathBuf)>,
    pasted: usize,
    /// The files of the message in `pending`.
    sent_files: Vec<attach::Attached>,
    /// The last message, so "Ask again" has its files and skill too.
    last_sent: attach::Sent,
    /// The message that waits at the engine, by chat, to give it back the way you wrote it.
    waited: Option<(String, attach::Sent)>,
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
    port: u16,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum VoiceState {
    Off,
    Starting,
    Listening,
    Finishing,
}

impl Focusable for Shell {
    fn focus_handle(&self, _: &App) -> FocusHandle {
        self.focus.clone()
    }
}

impl Shell {
    fn t(&self) -> Theme {
        match self.custom {
            Some(custom) => custom,
            None if self.prefs.glass => theme::see_through(theme(self.skin)),
            None => theme(self.skin),
        }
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
        // Without an engine the reason is on screen already, with a way to start it again.
        if self.cmd.send(cmd).is_err() && !matches!(self.engine, Engine::Failed(_)) {
            self.set_status("engine worker stopped");
        }
    }

    /// Whether a new line moves the chat to its end: your own line does, an answer does when the reader is already
    /// there, and a replay of stored events never does.
    fn follows(&self, who: Who) -> bool {
        !self.replaying && (who == Who::You || self.at_end())
    }

    fn push_line(&mut self, who: Who, text: String) -> &mut Line {
        if self.follows(who) {
            self.transcript_scroll.scroll_to_bottom();
        }
        if who == Who::You {
            self.lines.retain(|line| line.who != Who::Note || line.text != flow::EMPTY);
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
        self.refreshing = false;
        self.context = None;
        self.waiting.clear();
        // It belonged to the chat that is left.
        self.stopping = false;
        self.lines.clear();
        self.open_tools.clear();
        self.approval = None;
        self.question = None;
        self.asks.clear();
        self.order.stuck = None;
        self.order.later = None;
        self.order.in_use = false;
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
        // An answer that was on its way comes no more.
        self.activity.loading = false;
        self.activity.stale = true;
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
            "keys" => return self.load_keys(),
            "map" => return self.load_map(),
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
        for field in [&self.composer, &self.skill_query, &self.check_input, &self.menu_query, &self.model_query, &self.quick_input, &self.name_input, &self.new_file_input].into_iter().chain(self.crew.fields.all()).chain(self.studio.fields()).chain(self.chats.fields()).chain([&self.keys.field, &self.map.query]) {
            field.update(cx, |input, cx| {
                input.colors = colors;
                cx.notify();
            });
        }
        self.restyle_editors(cx);
    }

    // ---------- engine messages ----------

    fn drain(&mut self, window: &mut Window, cx: &mut Context<Self>) -> bool {
        self.tick_local();
        self.tick_voice();
        self.tick_agents();
        self.tick_learn();
        self.tick_build();
        self.follow_file(cx);
        self.tick_stats();
        let mut changed = self.tick_working() | self.tick_pet() | self.drain_workspace(cx) | self.drain_updates(cx) | self.drain_team() | self.drain_studio(window, cx);
        while let Ok(msg) = self.rx.try_recv() {
            changed = true;
            match msg {
                Msg::OldEngine => {
                    self.updates.old_engine = true;
                    // What it could not answer is explained by its age.
                    self.toasts.retain(|toast| toast.tone != Tone::Danger);
                    self.toast("The engine is still running an older version. Restart it from the top bar to get what is new.", Tone::Info);
                }
                Msg::Ready { port } => {
                    self.port = port;
                    self.engine = Engine::Ready;
                    self.updates.old_engine = false;
                    self.chats.asked_running = false;
                    self.send_cmd(Cmd::Skills { root: self.project_root.clone() });
                    self.send_cmd(Cmd::Missions);
                    self.send_cmd(Cmd::Commands { root: self.project_root.clone() });
                    self.send_cmd(Cmd::EngineSettings { ecc: None });
                    self.ask_skill_sync();
                    self.send_cmd(Cmd::TrustState { root: self.project_root.clone() });
                    self.set_status(format!("engine ready on port {port}"));
                    self.check_update();
                    self.load_installed();
                    self.load_languages();
                    self.load_tasks();
                    if !matches!(self.prefs.theme.as_str(), "dark" | "light" | "system") {
                        self.load_theme(self.prefs.theme.clone());
                    }
                    self.send_cmd(Cmd::Sessions);
                    self.send_cmd(Cmd::Models);
                    self.load_order();
                    self.send_cmd(Cmd::Side { method: "GET", path: "/v1/settings".into(), body: Value::Null, what: "settings".into() });
                    self.send_cmd(Cmd::Side { method: "GET", path: "/v1/models/mine".into(), body: Value::Null, what: "mine".into() });
                    self.send_cmd(Cmd::Usage);
                    self.send_cmd(Cmd::Files { root: self.project_root.clone(), dir: String::new() });
                    if matches!(self.tab, Tab::Cowork | Tab::Map | Tab::Market | Tab::Stats | Tab::Settings) {
                        self.load_tab();
                    }
                }
                Msg::Failed(err) => {
                    self.set_status("engine did not start");
                    self.toast("The engine did not start.", Tone::Danger);
                    self.engine = Engine::Failed(err);
                }
                Msg::LoadFailed { what, err } => {
                    self.activity_failed();
                    self.load_errors.insert(what, err);
                }
                Msg::Sessions(mut rows, at, busy) => {
                    // They show inside the chat that started them.
                    rows.retain(|(_, title)| !title.starts_with("subagent: "));
                    self.chats.at = at;
                    // Once per start: after that the events say what starts and ends.
                    if !std::mem::replace(&mut self.chats.asked_running, true) {
                        self.running.extend(busy);
                    }
                    self.load_errors.remove("sessions");
                    self.sessions = Some(rows);
                    self.save_cache();
                }
                Msg::ChatGone { id, err } => self.chat_gone(id, err),
                Msg::Rival { route, session, err } => self.rival_started(route, session, err),
                Msg::Side { what, answer } => self.side_answer(what, answer, cx),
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
                    if query == self.studio.mention_sent {
                        self.studio.mention_found = paths.clone();
                    }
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
                Msg::SendFailed { session, err } => self.send_failed(session, err, cx),
                Msg::Transcript { session, events, ahead } => self.take_transcript(session, events, ahead),
                Msg::Models(rows) => {
                    self.load_errors.remove("models");
                    let mut rows = rows;
                    // A refresh keeps the chosen model. Only the first load uses the default from Settings.
                    let keep = self.selected_model().unwrap_or_else(|| self.prefs.default_model.clone());
                    if !rows.iter().any(|row| row.route == ECHO_ROUTE) {
                        rows.insert(0, ModelRow { route: ECHO_ROUTE.into(), label: "echo, offline test model".into(), free: true, context: None, price_in: None, price_out: None, efforts: Vec::new(), effort_default: None, effort: None });
                    }
                    if !rows.iter().any(|row| row.route == order_view::AUTO) {
                        rows.insert(0, order_view::auto_row());
                    }
                    self.models = rows;
                    if let Some(i) = self.models.iter().position(|row| row.route == keep) {
                        self.model_idx = i;
                    }
                    self.model_idx = self.model_idx.min(self.models.len().saturating_sub(1));
                    self.settle_carousel(true);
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
                    Some("jobs.updated") if event["sessionId"].as_str().is_some_and(|id| id.starts_with("build:")) => self.load_build(),
                    Some(kind @ ("learn.updated" | "jobs.updated" | "skill.offer")) => self.learn_event(kind, &event),
                    Some("mcp.updated") => self.servers = event["payload"]["servers"].as_array().cloned(),
                    _ => self.ingest(&event, false),
                },
                Msg::Api { what: "tools", body } => {
                    self.load_errors.remove("tools");
                    self.servers = body["servers"].as_array().cloned();
                }
                Msg::Api { what: what @ ("trace" | "checkpoints" | "rewind"), body } => self.activity_answer(what, body),
                Msg::Api { what, body } => self.team_answer(what, body, cx),
                Msg::Ide { tag, answer } => self.ide_answer(tag, answer, window, cx),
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
                        self.load_copies();
                        self.check_files(cx);
                        // Keep an open review current instead of dropping its cache.
                        if let Some(path) = self.diff_of.clone() {
                            self.review(path);
                        }
                    }
                }
                Msg::TrustState(trusted) => {
                    self.trusted = Some(trusted);
                    self.load_tasks();
                    self.git_changed();
                }
                Msg::Trusted { trusted } => {
                    self.trusted = Some(trusted);
                    self.load_tasks();
                    self.git_changed();
                    self.load_marks();
                    if !trusted {
                        self.studio.hub = lsp::Hub::new(self.project_root.clone());
                    }
                    self.toast(if trusted { "Folder trusted: check commands can run" } else { "Folder no longer trusted" }, Tone::Info);
                }
                Msg::Done(text) => {
                    self.toast(text, Tone::Ok);
                    self.send_cmd(Cmd::Missions);
                }
            }
        }
        if let Some(text) = self.session.as_ref().and_then(|id| self.returned.remove(id)) {
            changed = true;
            self.back_in_box(&text, cx);
            self.toast("The agent ended before it read your last message. It is back in the box.", Tone::Info);
        }
        self.parse_replies();
        for msg in self.voice.drain() {
            changed = true;
            match msg {
                VoiceMsg::Listening => {
                    self.voice_state = VoiceState::Listening;
                    self.set_status("listening");
                }
                VoiceMsg::Level(level) => self.heard.level(level),
                VoiceMsg::Part(text) => self.heard.part = self.corrected(&text),
                VoiceMsg::Text(phrase) => {
                    let phrase = self.corrected(&phrase);
                    self.heard.phrase(&phrase);
                }
                VoiceMsg::Finishing => self.voice_state = VoiceState::Finishing,
                VoiceMsg::Place(place) => self.voice_page.place = place,
                VoiceMsg::Microphones(names) => self.voice_page.microphones = Some(names),
                VoiceMsg::Error(err) => {
                    self.voice_done(None, cx);
                    self.toast(format!("Voice input stopped: {err}"), Tone::Danger);
                }
                VoiceMsg::Done(text) => {
                    self.voice_done(text, cx);
                    self.set_status("voice off");
                }
            }
        }
        changed
    }

    fn ingest(&mut self, event: &Value, replay: bool) {
        let kind = event.get("type").and_then(Value::as_str).unwrap_or("");
        if kind == "stream.state" {
            let ok = event.pointer("/payload/ok").and_then(Value::as_bool).unwrap_or(false);
            let detail = event.pointer("/payload/detail").and_then(Value::as_str).unwrap_or("").to_string();
            if !replay && !ok {
                self.toast(format!("Live updates paused: {detail}"), Tone::Danger);
            }
            return;
        }
        // Replayed stored events only build lines: the guards below keep live-only state alone, and `lines_from`
        // in flow.rs saves and restores what the shared event code touches (order, question).
        if kind == "session.deleted" {
            if !replay && let Some(id) = event.pointer("/payload/id").and_then(Value::as_str) {
                self.chat_gone(id.to_string(), None);
            }
            return;
        }
        if kind == "skills.synced" {
            if !replay {
                self.toast("The Infaix skills were updated from GitHub", Tone::Ok);
                self.send_cmd(Cmd::Skills { root: self.project_root.clone() });
                self.ask_skill_sync();
            }
            return;
        }
        if kind == "models.mine" {
            if !replay && let Some(mine) = event.get("payload") {
                self.take_mine(mine);
            }
            return;
        }
        if kind == "mission.updated" {
            if !replay && let Some(mission) = event.pointer("/payload/mission") {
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
                        if event.pointer("/payload/ok").and_then(Value::as_bool) == Some(true) {
                            self.last_done = Some(Instant::now());
                        }
                        let known = self.sessions.iter().flatten().find(|(row, _)| row == id).map(|(_, title)| title.clone());
                        if let Some(title) = known.filter(|_| self.session.as_deref() != Some(id)) {
                            self.toast(format!("Finished: {title}"), Tone::Ok);
                        }
                    }
                    _ => {}
                }
            }
            if kind == "message.unheard" && let Some(id) = event.get("sessionId").and_then(Value::as_str) {
                let text = self.as_written(id, event.pointer("/payload/text").and_then(Value::as_str).unwrap_or(""));
                return self.give_back(id, &text);
            }
            if matches!(kind, "approval.requested" | "question.asked")
                && let Some(id) = event.get("sessionId").and_then(Value::as_str).filter(|id| self.session.as_deref() != Some(id))
                && let Some(title) = self.sessions.iter().flatten().find(|(row, _)| row == id).map(|(_, title)| title.clone())
            {
                self.toast(format!("{title} is waiting for your answer"), Tone::Info);
            }
            let Some(current) = &self.session else { return };
            if let Some(id) = event.get("sessionId").and_then(Value::as_str).filter(|id| id != current) {
                self.job.hear_helper(id, kind, &event["payload"]);
                return;
            }
            if !kind.ends_with(".delta") && kind != "tool.output" {
                self.activity.stale = true;
            }
        }
        let payload = event.get("payload").cloned().unwrap_or(Value::Null);
        let text = |key: &str| payload.get(key).and_then(Value::as_str).unwrap_or("").to_string();
        self.job.hear(kind, &payload, event.get("ts").and_then(Value::as_str).unwrap_or(""));
        // The line that says what the job took comes below the answer.
        if kind == "agent.settled" && self.follows(Who::Agent) {
            self.transcript_scroll.scroll_to_bottom();
        }
        match kind {
            "chat.wait" if !replay => self.take_later(&payload),
            "message.waiting" if !replay => self.waiting.push((text("id"), text("text"))),
            "message.taken" => {
                let id = text("id");
                self.waiting.retain(|(known, _)| *known != id);
            }
            "message.user" if payload.get("during").is_some() => {
                self.live = false;
                let id = text("during");
                self.waiting.retain(|(known, _)| *known != id);
                self.push_line(Who::You, attach::shown(&text("text")));
            }
            "message.user" => {
                self.question = None;
                self.live = false;
                self.order.stuck = None;
                self.order.in_use = payload.get("auto").and_then(Value::as_bool).unwrap_or(false);
                // Already on screen since you pressed Send: the engine's copy confirms it.
                let mine = if replay { None } else { self.pending.take() };
                match mine.and_then(|(id, _)| self.lines.iter_mut().find(|line| line.id == id)) {
                    Some(line) if !line.text.starts_with('/') => line.text = attach::shown(&text("text")),
                    Some(_) => {}
                    None => {
                        self.push_line(Who::You, attach::shown(&text("text")));
                    }
                }
            }
            "message.assistant.delta" => {
                let piece = text("text");
                let follow = self.follows(Who::Agent);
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
            "context.compacted" => {
                self.live = false;
                let size = |key: &str| payload.get(key).and_then(Value::as_f64).unwrap_or(0.);
                self.push_line(Who::Note, format!("Older messages were summarised to make room: about {:.0} instead of {:.0} tokens.", size("after"), size("before")));
                if !replay && let Some((used, _)) = &mut self.context {
                    *used = size("after").min(*used);
                }
            }
            "context.compact_failed" => {
                self.push_line(Who::Note, "Older messages could not be summarised this time. The agent goes on and tries again later.".into());
            }
            "agent.note" => {
                self.live = false;
                self.push_line(Who::Note, text("text"));
            }
            "model.switched" => {
                self.live = false;
                self.push_line(Who::Note, text("text"));
                if !replay {
                    self.load_order();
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
            "context.usage" if !replay => {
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
            "tool.boxed" => {
                let call = text("id");
                if let Some(line) = self.lines.iter_mut().rev().find(|line| line.who == Who::Tool && line.call == call) {
                    line.title.push_str("  in the sandbox");
                }
            }
            "check.found" => {
                self.live = false;
                self.push_line(Who::Note, format!("The agent goes on, because its change brought in errors.\n{}", text("text")));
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
            "question.asked" => {
                let options = event.pointer("/payload/options").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str).map(str::to_string).collect();
                self.question = Some((text("question"), options));
            }
            "todo.updated" => self.sync_cards(&payload),
            "agent.settled" if !replay => {
                self.waiting.clear();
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
                    // A model was the reason: offer the next one.
                    let (model, reason) = (text("model"), text("why"));
                    if !reason.is_empty() && reason != "your_limit" && let Some(line) = self.lines.last() {
                        let next = if self.order.in_use { Some(order_view::AUTO.to_string()) } else { order_view::next_after(&self.order.steps, &model) };
                        self.order.stuck = next.map(|route| order_view::Stuck::after(line.id, route));
                        self.load_order();
                    }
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
                if card.told.replace(col) == Some(col) {
                    continue;
                }
                if card.col != col && col == Col::Done {
                    card.done_at = Some(Instant::now());
                }
                card.col = col;
            } else {
                let id = self.id();
                let done_at = (col == Col::Done).then(Instant::now);
                self.cards.push(Card { id, text, col, told: Some(col), done_at, deleting: None });
            }
        }
    }

    // ---------- actions ----------

    fn selected_model(&self) -> Option<String> {
        self.models.get(self.model_idx).map(|row| row.route.clone())
    }

    fn send_failed(&mut self, session: Option<String>, err: String, cx: &mut Context<Self>) {
        self.starting = false;
        // 409 means that session really is busy with another turn.
        if let Some(session) = session.filter(|_| !err.ends_with("(409)")) {
            self.running.remove(&session);
        }
        self.set_status("send failed");
        // Take back the message that was shown early, and return its text unless you typed on.
        let mut back_in_box = false;
        let mut unsent: Option<String> = None;
        if let Some((line, text)) = self.pending.take() {
            let files = std::mem::take(&mut self.sent_files);
            self.files_back(files);
            self.lines.retain(|l| l.id != line);
            back_in_box = self.composer.read(cx).text().trim().is_empty();
            unsent = Some(text.clone());
            if back_in_box {
                // Once in the box it counts as typed, so words the agent wrote lose their "@" and "/" first.
                let text = if self.typed.contains(&text) { text } else { agent_edits::harmless(&text) };
                self.composer.update(cx, |input, cx| input.set_text(&text, cx));
            }
        }
        let resting = err.contains("can be asked right now");
        let err = if resting { err.trim_end_matches(" (503)").to_string() } else { err };
        self.fail_note(format!("Message not sent.{} {err}", if back_in_box { " It is back in the box." } else { "" }));
        if resting && let Some(line) = self.lines.last() {
            // "Try again now" wakes every model and sends the words that did not go out.
            let say = unsent.filter(|text| !text.trim().is_empty()).unwrap_or_else(|| order_view::CONTINUE.into());
            self.order.stuck = Some(order_view::Stuck::unsent(line.id, say));
            self.load_order();
        }
    }

    /// Sends words as they are. Commands and "@" names count only when the person typed them: an answer that the
    /// agent offered must not be able to run a command or attach the terminal.
    fn send_text(&mut self, text: String, cx: &App) -> bool {
        let typed = self.typed.contains(&text);
        if !matches!(self.engine, Engine::Ready) {
            self.toast("The engine is not ready yet. Your message is still in the box.", Tone::Danger);
            return false;
        }
        if self.busy() {
            return self.steer(text, cx);
        }
        // Never fall back to another model in silence.
        let Some(model) = self.selected_model() else {
            self.toast("No model is loaded yet. Your message is still in the box.", Tone::Danger);
            return false;
        };
        let command = text.split_whitespace().next().filter(|word| typed && self.commands.iter().any(|(name, _)| name == word)).map(str::to_string);
        self.starting = true;
        self.set_status("sending");
        let line = self.push_line(Who::You, text.clone()).id;
        self.pending = Some((line, text.clone()));
        self.sent_files.clear();
        if let Some(name) = command {
            let args = text[name.len()..].trim().to_string();
            self.send_cmd(Cmd::Command { session: self.session.clone(), root: self.project_root.clone(), name, args, mode: self.prefs.mode.clone() });
            return true;
        }
        self.used_model(&model);
        self.settle_carousel(true);
        let comparing = self.tab == Tab::Chat && !self.chats.rivals.is_empty();
        self.sent_files = std::mem::take(&mut self.attached);
        let words = text.clone();
        let (text, skills) = self.whole_message(text, &self.sent_files, cx);
        self.last_sent = attach::Sent { words, files: self.sent_files.clone(), whole: text.clone() };
        if comparing {
            self.ask_rivals(&text);
        }
        self.send_cmd(Cmd::Send {
            session: self.session.clone(),
            root: self.project_root.clone(),
            text,
            model,
            skills,
            // Several models in one folder must not write over each other.
            mode: if comparing { "plan".into() } else { self.prefs.mode.clone() },
        });
        true
    }

    /// Your words with everything that goes along: files, "@" names, the open file, and the skills.
    pub(crate) fn whole_message(&self, text: String, files: &[attach::Attached], cx: &App) -> (String, Vec<String>) {
        let typed = self.typed.contains(&text);
        // "/name" with a skill: it goes along with this message only.
        let skill = if typed { self.skill_in(&text) } else { None };
        let extra = if typed { self.mentioned(&text, cx) } else { String::new() } + &attach::packed(files);
        let mut skills = self.pinned.clone();
        let text = match skill {
            Some((id, say)) => {
                if !skills.contains(&id) {
                    skills.truncate(skills_view::MAX_PINNED - 1);
                    skills.push(id);
                }
                say
            }
            None => text,
        };
        // Cursor-style context: in the editor, the open file goes with the message unless turned off.
        let open = self.editor().map(|editor| editor.read(cx)).filter(|_| self.tab == Tab::Dev && self.prefs.include_open_file);
        let text = match open {
            Some(editor) => format!(
                "{text}\n\n(Open file in the editor: {}, cursor on line {}{})",
                editor.path,
                editor.place().0,
                if editor.dirty() { ", with edits that are not saved to disk" } else { "" }
            ),
            None => text,
        } + &extra;
        (text, skills)
    }

    fn submit(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.new_file_input.focus_handle(cx).is_focused(window) {
            self.create_file(window, cx);
            return;
        }
        // Enter in the other single-line fields does that field's own job, never a send.
        if self.quick_input.focus_handle(cx).is_focused(window) {
            // ":120" goes to that line of the file you are in.
            let line = self.quick_input.read(cx).text().trim().strip_prefix(':').and_then(|line| line.trim().parse::<usize>().ok());
            if let (Some(line), Some(editor)) = (line, self.editor().cloned()) {
                self.quick_open = false;
                self.set_tab(Tab::Dev);
                editor.update(cx, |editor, cx| editor.go_to_line(line.max(1), cx));
                self.focus_main(window, cx);
                cx.notify();
                return;
            }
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
        if self.local.query.focus_handle(cx).is_focused(window) {
            self.look_up_model(cx);
            cx.notify();
            return;
        }
        if self.keys.field.focus_handle(cx).is_focused(window) {
            self.save_key(window, cx);
            cx.notify();
            return;
        }
        if [&self.stats.price_in, &self.stats.price_out].iter().any(|input| input.focus_handle(cx).is_focused(window)) {
            self.save_price(cx);
            cx.notify();
            return;
        }
        if self.stats.query.focus_handle(cx).is_focused(window) {
            return;
        }
        if self.voice_page.word.focus_handle(cx).is_focused(window) {
            self.add_voice_word(cx);
            cx.notify();
            return;
        }
        if [&self.voice_page.heard, &self.voice_page.write].iter().any(|input| input.focus_handle(cx).is_focused(window)) {
            self.add_voice_swap(cx);
            cx.notify();
            return;
        }
        if self.chats.title.focus_handle(cx).is_focused(window) {
            self.save_title(cx);
            cx.notify();
            return;
        }
        if self.crew.fields.say.focus_handle(cx).is_focused(window) {
            self.say(window, cx);
            cx.notify();
            return;
        }
        if self.chats.query.focus_handle(cx).is_focused(window) {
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
        if self.model_drop && self.model_query.focus_handle(cx).is_focused(window) {
            self.drop_choose(window, cx);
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
        if self.studio.fields().iter().any(|field| field.focus_handle(cx).is_focused(window)) || self.skill_query.focus_handle(cx).is_focused(window) {
            return;
        }
        self.submit_message(window, cx);
    }

    /// A message for the agent while it works. It reads it before its next step.
    fn steer(&mut self, text: String, cx: &App) -> bool {
        let typed = self.typed.contains(&text);
        let command = typed && text.starts_with('/') && slash::parts(&text).is_some_and(|(word, _)| self.commands.iter().any(|(name, _)| name.trim_start_matches('/') == word) || self.is_skill(word));
        let Some(session) = self.session.clone().filter(|id| self.running.contains(id) && !self.stopping && !command) else {
            self.toast(if command { "Commands wait until the agent has finished. It is still in the box." } else { "The agent is just starting or stopping. Your message is still in the box." }, Tone::Info);
            return false;
        };
        let files = attach::packed(&std::mem::take(&mut self.attached));
        let extra = if typed { self.mentioned(&text, cx) } else { String::new() } + &files;
        let id = self.id();
        self.send_cmd(Cmd::Side { method: "POST", path: format!("/v1/sessions/{session}/steer"), body: json!({ "text": text.clone() + &extra }), what: format!("steer {id}") });
        // The files come back with the words if the engine does not take them.
        self.steering.push((id, session, text + &files));
        true
    }

    /// The engine took the message, or it goes back into the box.
    fn steer_answer(&mut self, id: &str, answer: Result<Value, String>) {
        let Some(at) = self.steering.iter().position(|(known, ..)| known.to_string() == id) else { return };
        let (_, session, text) = self.steering.remove(at);
        let Err(err) = answer else { return };
        self.give_back(&session, &text);
        if err.contains("not working any more") {
            // Nothing runs there, whatever was missed: the next Enter sends it as a new message.
            self.running.remove(&session);
        } else {
            self.toast(format!("Message not sent. {err}"), Tone::Danger);
        }
    }

    /// Asks the engine for a message the agent has not read yet.
    pub(crate) fn take_back(&mut self, id: &str) {
        let Some(session) = self.session.clone() else { return };
        self.send_cmd(Cmd::Side { method: "DELETE", path: format!("/v1/sessions/{session}/steer/{id}"), body: Value::Null, what: format!("taken {session}") });
    }

    pub(crate) fn taken_answer(&mut self, session: &str, answer: Result<Value, String>, cx: &mut Context<Self>) {
        match answer {
            Ok(body) => {
                let whole = body["text"].as_str().unwrap_or("");
                // What was attached goes along again when you send it, so only your own words come back.
                let own = self.typed.iter().filter(|typed| !typed.is_empty() && whole.starts_with(typed.as_str())).max_by_key(|typed| typed.len()).cloned();
                let (words, files) = attach::split(whole);
                let text = own.unwrap_or(words) + &attach::packed(&files);
                if self.session.as_deref() == Some(session) {
                    self.back_in_box(&text, cx);
                } else {
                    self.give_back(session, &text);
                }
            }
            Err(err) if err.contains("read it already") => self.toast("Too late: the agent has read it already.", Tone::Info),
            Err(err) => self.toast(format!("The message was not taken back. {err}"), Tone::Danger),
        }
    }

    fn give_back(&mut self, session: &str, text: &str) {
        let kept = self.returned.entry(session.to_string()).or_default();
        if !kept.is_empty() {
            kept.push('\n');
        }
        kept.push_str(text);
    }

    /// Before what is typed there now, never over it.
    pub(crate) fn back_in_box(&mut self, text: &str, cx: &mut Context<Self>) {
        let (text, files) = attach::split(text);
        self.files_back(files);
        // Once in the box it counts as typed, so words you did not type lose their "@" and "/" first.
        let text = if self.typed.contains(&text) { text } else { agent_edits::harmless(&text) };
        self.composer.update(cx, |input, cx| {
            let draft = input.text().to_string();
            input.set_text(&if draft.trim().is_empty() { text } else { format!("{text}\n{draft}") }, cx);
        });
    }

    fn submit_message(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.take_mention(self.studio.mention_pick, window, cx) {
            return;
        }
        if self.enter_slash(window, cx) {
            return;
        }
        let text = self.composer.read(cx).text().trim().to_string();
        if self.voice.listening() {
            // Look at what was heard first.
            return self.toggle_voice(cx);
        }
        if !self.attaching.is_empty() {
            return self.toast("A file is still being read. Send again in a moment, or remove it.", Tone::Info);
        }
        if text.is_empty() {
            if !self.attached.is_empty() {
                self.toast("Say in the box what should happen with the files.", Tone::Info);
            }
            return;
        }
        self.typed.insert(text.clone());
        let taken = self.busy();
        if self.send_text(text, cx) && taken {
            self.composer.update(cx, |input, cx| input.set_text("", cx));
        }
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

    /// The recording is over: what was heard goes into the message box, where you can change it before you send it.
    fn voice_done(&mut self, whole: Option<String>, cx: &mut Context<Self>) {
        self.voice_state = VoiceState::Off;
        let pieces = std::mem::take(&mut self.heard).whole();
        let said = whole.map_or(pieces, |text| self.corrected(&text));
        if !said.is_empty() {
            self.voice_last = said.clone();
            let next = append_phrase(&self.composer.read(cx).text(), &said);
            self.composer.update(cx, |input, cx| input.set_text(&next, cx));
            self.refocus = true;
        }
    }

    fn toggle_voice(&mut self, _: &mut Context<Self>) {
        if self.voice.busy() {
            // The text comes when the last words are worked out.
            self.voice.stop();
        } else {
            let Some(source) = voice::Source::from(&self.prefs) else {
                return self.toast("Voice input needs a speech model. Get one in Settings, Voice input.", Tone::Info);
            };
            self.heard = Heard::default();
            self.voice_state = VoiceState::Starting;
            self.set_status("starting voice input");
            self.voice.start(&source);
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
        self.cards.push(Card { id, text, col: Col::Queued, told: None, done_at: None, deleting: None });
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
        // Until the engine has a chat for it, the message would land in the new one.
        if self.starting {
            return self.toast("One moment: your message is still being sent.", Tone::Info);
        }
        // The models stay side by side for the next question.
        for rival in &mut self.chats.rivals {
            *rival = chats::Rival { route: std::mem::take(&mut rival.route), ..Default::default() };
        }
        self.chats.renaming = false;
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
        self.prefs.theme = if self.prefs.light { "light" } else { "dark" }.into();
        self.save_prefs();
        if self.reduced {
            self.skin = self.skin.other();
            self.custom = None;
            self.apply_skin(cx);
        } else {
            self.wipe = Some((Instant::now(), false));
        }
    }

    /// Uses a theme by its settings name. "system" follows the computer.
    fn use_theme(&mut self, name: &str, window: &Window, cx: &mut Context<Self>) {
        self.prefs.theme = name.to_string();
        if !matches!(name, "dark" | "light" | "system") {
            self.load_theme(name.to_string());
            return;
        }
        let light = match name {
            "system" => matches!(window.appearance(), gpui::WindowAppearance::Light | gpui::WindowAppearance::VibrantLight),
            _ => name == "light",
        };
        let want = if light { Skin::Sky } else { Skin::Hermes };
        self.prefs.light = light;
        self.save_prefs();
        if self.skin != want && self.custom.is_none() && !self.reduced {
            self.wipe = Some((Instant::now(), false));
        } else {
            self.custom = None;
            self.skin = want;
            self.apply_skin(cx);
        }
    }

    fn step_model(&mut self, dir: i32) {
        let top = self.top_models();
        let Some(at) = top.iter().position(|i| *i == self.model_idx) else { return };
        let next = (at as i32 + dir).clamp(0, top.len() as i32 - 1) as usize;
        self.model_idx = top[next];
        self.settle_carousel(self.reduced);
    }

    fn select_model(&mut self, index: usize) {
        self.model_idx = index;
        self.settle_carousel(self.reduced);
    }

    /// Brings the model in use to the middle of the row on the Chat page.
    fn settle_carousel(&mut self, at_once: bool) {
        let at = self.top_models().iter().position(|i| *i == self.model_idx).unwrap_or(0);
        self.carousel.set(at as f64, at_once);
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

    fn open_session(&mut self, id: String) {
        if self.session.as_ref() != Some(&id) {
            self.leave();
            self.chats.rivals.clear();
            self.chats.renaming = false;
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
        self.purge_chats();
        moving |= self.poll_rivals();
        moving |= self.tick_map();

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

pub(crate) fn background(glass: bool) -> gpui::WindowBackgroundAppearance {
    if glass { gpui::WindowBackgroundAppearance::Blurred } else { gpui::WindowBackgroundAppearance::Opaque }
}

impl Render for Shell {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        // Theme wipe: sweep the new ground across, swap the skin under it, then fade it away.
        if let Some((start, false)) = self.wipe {
            if start.elapsed().as_millis() as u64 >= WIPE_SWEEP {
                self.skin = self.skin.other();
                self.custom = None;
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
            Tab::Map => self.map_view(&t, cx),
            Tab::Market => self.market_view(&t, cx),
            Tab::Stats => self.stats_view(&t, cx),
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
            .on_action(cx.listener(|this, _: &ShowMap, _, cx| {
                this.set_tab(Tab::Map);
                cx.notify();
            }))
            .on_action(cx.listener(|this, _: &ShowStats, _, cx| {
                this.set_tab(Tab::Stats);
                cx.notify();
            }))
            .on_action(cx.listener(|this, _: &ShowMarket, _, cx| {
                this.set_tab(Tab::Market);
                cx.notify();
            }))
            .on_action(cx.listener(|this, _: &NewSession, window, cx| {
                this.set_tab(if this.tab == Tab::Settings { Tab::Dev } else { this.tab });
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
                let studio = &mut this.studio;
                let closed = studio.look.take().is_some() || studio.confirm.take().is_some() || studio.moving.take().is_some() || studio.picked_file.take().is_some() || studio.renaming.take().is_some() || studio.asking.take().is_some();
                if closed || this.space.ask.take().is_some() || std::mem::take(&mut this.space.naming) || this.close_back() {
                    this.focus_main(window, cx);
                    cx.notify();
                    return;
                }
                let had_overlay = std::mem::take(&mut this.chats.renaming) || this.keys.open.take().is_some();
                if had_overlay {
                    this.keys.field.update(cx, |input, cx| drop(input.take_text(window, cx)));
                    window.focus(&this.focus, cx);
                    cx.notify();
                    return;
                }
                let had_overlay = this.palette || this.skills_open || this.quick_open || this.model_open || this.model_drop;
                if !had_overlay && this.map_back(cx) {
                    cx.notify();
                    return;
                }
                if !had_overlay {
                    this.diff_of = None;
                    this.studio.sides = None;
                }
                this.close_sheets();
                this.swipe = None;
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
                this.toggle_voice(cx);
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
                this.toggle_dock(Dock::Left);
                cx.notify();
            }))
            .on_action(cx.listener(|this, _: &ToggleAgent, window, cx| {
                this.toggle_dock(Dock::Right);
                this.focus_main(window, cx);
                cx.notify();
            }))
            .on_action(cx.listener(|this, _: &ShowActivity, window, cx| this.show_activity(window, cx)))
            .on_action(cx.listener(|this, action: &Do, window, cx| this.perform(&action.0, window, cx)))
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
                if this.tab == Tab::Dev {
                    this.show_view(View::Agent, window, cx);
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
                if this.model_open {
                    this.follow_pick(cx);
                } else if this.model_drop {
                    this.drop_follow(cx);
                }
                cx.notify();
            }))
            .on_action(cx.listener(|this, _: &input::Down, _, cx| {
                let last = if this.palette {
                    this.menu_entries(cx).len()
                } else if this.model_open {
                    this.model_matches(cx).len()
                } else if this.model_drop {
                    this.drop_models(cx).len()
                } else {
                    this.quick_len(cx)
                };
                this.pick = (this.pick + 1).min(last.saturating_sub(1));
                if this.model_open {
                    this.follow_pick(cx);
                } else if this.model_drop {
                    this.drop_follow(cx);
                }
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
            .child(self.title_bar(&t, window, cx))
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
                    .child(self.side_tabs(&t, cx))
                    .child(div().flex_1().min_w_0().h_full().relative().flex().left(px((1. - shown) * 16. * self.tab_from + peek)).opacity(0.35 + 0.65 * shown).child(body))
                    .when(peek > 1., |el| {
                        let place = self.back.last().map(|(tab, _)| tab.name()).unwrap_or("");
                        el.child(
                            div().absolute().left(px(10.)).top(px(14.)).px(px(10.)).py(px(6.)).rounded(px(widgets::R_CARD)).bg(t.panel_2).border_1().border_color(t.accent).shadow_md().child(format!("Back to {place}")),
                        )
                    })
            })
            .when(self.palette, |el| el.child(self.menu_sheet(&t, cx)))
            .when(self.skills_open, |el| el.child(self.skills_sheet(&t, cx)))
            .when(self.quick_open, |el| el.child(self.quick_open_sheet(&t, cx)))
            .when(self.model_open, |el| el.child(self.models_sheet(&t, cx)))
            .when(self.space.ask.is_some(), |el| el.child(self.close_dialog(&t, cx)))
            .when(self.back_open(), |el| el.child(self.back_dialog(&t, cx)))
            .children(self.look_sheet(&t, cx))
            .child(self.status_bar(&t, cx))
            .children(self.move_menu(&t, cx))
            .children(self.file_menu(&t, cx))
            .children(self.confirm_view(&t, cx))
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
            let now = self.t();
            div()
                .absolute()
                .top_0()
                .left_0()
                .size_full()
                .bg(alpha(now.bg, 1.0 - p))
                .into_any_element()
        }
    }

    /// The strip on the left edge: the editor is the app, Chat and Cowork stand beside it.
    fn side_tabs(&self, t: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let tab = |label: &'static str, value: Tab, picture: Icon, cx: &mut Context<Self>| {
            let active = self.tab == value;
            let hover_text = t.text;
            let keys = match value {
                Tab::Chat => "Talk to one model. Ctrl+2",
                Tab::Dev => "Code, agents and terminal. Ctrl+1",
                Tab::Cowork => "Mission loop and board. Ctrl+3",
                Tab::Map => "Which file refers to which. Ctrl+4",
                Tab::Market => "Skills, themes and tools to install. Ctrl+5",
                Tab::Stats => "Tokens, skills and achievements. Ctrl+6",
                Tab::Settings => "Profile and settings. Ctrl+,",
            };
            widgets::control(t, label, label)
                .role(gpui::Role::Tab)
                .tooltip(tip(t, keys))
                .w_full()
                .h(px(56.))
                .flex()
                .flex_col()
                .items_center()
                .justify_center()
                .gap(px(4.))
                .rounded(px(widgets::R_CARD))
                .border_1()
                .text_size(px(12.))
                .when(active, |el| el.bg(widgets::sheen(t)).shadow_sm())
                .border_color(if active { t.edge() } else { alpha(t.accent, 0.0) })
                .text_color(if active { t.text } else { t.muted })
                .font_weight(if active { FontWeight::SEMIBOLD } else { FontWeight::NORMAL })
                .cursor_pointer()
                .hover(move |style| style.text_color(hover_text))
                .child(icon(picture, 20., if active { t.accent } else { t.muted }))
                .child(label)
                .on_click(cx.listener(move |this, _, _, cx| {
                    this.set_tab(value);
                    cx.notify();
                }))
        };
        div()
            .id("side-tabs")
            .role(gpui::Role::TabList)
            .aria_label("Parts of the app")
            .w(px(76.))
            .h_full()
            .flex_none()
            .flex()
            .flex_col()
            .gap(px(4.))
            .p(px(6.))
            .bg(t.bg_soft)
            .border_r_1()
            .border_color(t.line)
            .child(tab("Editor", Tab::Dev, Icon::Code, cx))
            .child(tab("Chat", Tab::Chat, Icon::Chat, cx))
            .child(tab("Cowork", Tab::Cowork, Icon::Team, cx))
            .child(tab("Map", Tab::Map, Icon::Graph, cx))
            .child(tab("Market", Tab::Market, Icon::Store, cx))
            .child(tab("Stats", Tab::Stats, Icon::Bars, cx))
            .child(div().flex_1())
            .children(self.pet_corner(t, cx))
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
            // Above the message box, and at the top while a question waits: a toast never covers the buttons of either.
            .map(|el| if self.approval.is_some() || self.question.is_some() { el.top(px(BAR_H + 90.)) } else { el.bottom(px(140. + self.learn_height())) })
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
                    .rounded(px(widgets::R_CARD))
                    .bg(widgets::lens(&t))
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

    pub(crate) fn session_row(&self, t: &Theme, id: &str, title: &str, cx: &mut Context<Self>) -> AnyElement {
        let row_h = 40.0;
        let collapse = self.collapsing.get(id).map(|at| ease_out(progress(*at, COLLAPSE, self.reduced))).unwrap_or(0.0);
        let offset = self.swipe.as_ref().filter(|swipe| swipe.id == id).map(|swipe| swipe.offset).unwrap_or(0.0);
        let active = self.session.as_deref() == Some(id);
        let id_owned = id.to_string();
        let key_id = id_owned.clone();
        let (hover_id, down_id, move_id, open_id, hide_id, click_id) =
            (id_owned.clone(), id_owned.clone(), id_owned.clone(), id_owned.clone(), id_owned.clone(), id_owned.clone());
        let title = if title.trim().is_empty() { "New chat".to_string() } else { title.to_string() };
        let working = self.running.contains(id);
        let actions = self.row_actions(t, id, &title, active, cx);
        let hover = t.panel;
        div()
            .id(SharedString::from(format!("row-{id}")))
            .group("row")
            .relative()
            .h(px(row_h * (1.0 - collapse)))
            .opacity(1.0 - collapse)
            .overflow_hidden()
            .flex_none()
            .on_hover(cx.listener(move |this, inside: &bool, _, cx| {
                this.hover_row = inside.then(|| (hover_id.clone(), Instant::now()));
                cx.notify();
            }))
            // Actions revealed by the swipe, there only while the row is moved.
            .when(offset < -0.5, |el| el.child(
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
                            .child("Delete")
                            .on_click(cx.listener(move |this, _, _, cx| {
                                this.delete_chats(vec![hide_id.clone()]);
                                cx.notify();
                            })),
                    ),
            ))
            // The row itself slides over the actions.
            .child(
                widgets::control(t, SharedString::from(format!("face-{id}")), format!("Open {title}. The Delete key deletes it"))
                    .on_key_down(cx.listener(move |this, event: &gpui::KeyDownEvent, _, cx| {
                        if event.keystroke.key == "delete" {
                            this.delete_chats(vec![key_id.clone()]);
                            cx.notify();
                        }
                    }))
                    .absolute()
                    .top_0()
                    .bottom_0()
                    .left(px(offset))
                    .w_full()
                    .pl(px(14.))
                    .pr(px(8.))
                    .flex()
                    .items_center()
                    .gap(px(8.))
                    .bg(if active { t.panel } else { t.bg_soft })
                    .border_1()
                    .border_color(alpha(t.line, 0.))
                    .hover(move |style| style.bg(hover))
                    .when(working, |el| el.child(div().size(px(6.)).flex_none().rounded_full().bg(t.accent)))
                    .child(div().flex_1().min_w_0().truncate().text_size(px(13.)).child(title))
                    .child(actions)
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
                            this.chats.open = false;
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
        let top = self.top_models();
        let mut order: Vec<usize> = (0..top.len()).filter(|i| (*i as f32 - pos).abs() < 2.6).collect();
        order.sort_by(|a, b| {
            let da = (*a as f32 - pos).abs();
            let db = (*b as f32 - pos).abs();
            db.partial_cmp(&da).unwrap_or(std::cmp::Ordering::Equal)
        });
        for at in order {
            let index = top[at];
            let row = &self.models[index];
            let d = at as f32 - pos;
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
                    .role(gpui::Role::Button)
                    .aria_label(format!("Use {}", row.label))
                    // Dimmer further out, but still readable.
                    .opacity((1.0 - 0.12 * d.abs()).max(0.0))
                    .rounded(px(widgets::R_CARD))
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
                            .text_size(px(12.))
                            .text_color(t.muted)
                            .child(div().truncate().font_family(UI).child(models_view::provider_name(row.route.split('/').next().unwrap_or(""))))
                            .when(row.free, |el| el.child(div().text_color(t.ok).child("free"))),
                    )
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.select_model(index);
                        cx.notify();
                    })),
            );
        }
        strip
            .when(top.len() < 2, |el| el.child(div().absolute().right(px(16.)).top(px(38.)).text_size(px(12.)).text_color(t.muted).child("Models you star or use show here")))
            .when(top.len() > 1, |el| el.child(
                ghost(t, "prev-model", "Prev").absolute().left(px(12.)).top(px(32.)).on_click(cx.listener(|this, _, _, cx| {
                    this.step_model(-1);
                    cx.notify();
                })),
            ).child(
                ghost(t, "next-model", "Next").absolute().right(px(12.)).top(px(32.)).on_click(cx.listener(|this, _, _, cx| {
                    this.step_model(1);
                    cx.notify();
                })),
            ))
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
                    .child(div().text_size(px(12.)).text_color(alpha(t.muted, spread)).child(name)),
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
            .rounded(px(widgets::R_CARD))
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
                    .rounded(px(widgets::R_CARD))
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

/// The project to open. An installed app that is started from a shortcut gets a folder that is no project, such as your
/// whole home folder. It then opens what was open last, or a new folder of its own in Documents.
fn start_folder(given: Option<std::path::PathBuf>, last: &str, installed: Option<&std::path::Path>) -> String {
    use std::path::{Path, PathBuf};
    let text = |path: &Path| path.to_string_lossy().into_owned();
    let Some(app) = installed else { return given.as_deref().map(text).unwrap_or_else(|| ".".into()) };
    let home = std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME")).map(PathBuf::from).unwrap_or_default();
    let shared = |path: &Path| {
        path == home || path.parent().is_none() || path.starts_with(app.parent().unwrap_or(app)) || std::env::var_os("SystemRoot").is_some_and(|windows| path.starts_with(windows))
    };
    if let Some(path) = given.filter(|path| !shared(path)) {
        return text(&path);
    }
    let last = PathBuf::from(last);
    if last.is_absolute() && last.is_dir() && !shared(&last) {
        return text(&last);
    }
    let fresh = home.join("Documents").join("InfaixCode");
    if std::fs::create_dir_all(&fresh).is_ok() { text(&fresh) } else { text(&home) }
}

fn main() {
    match std::env::args().nth(1).as_deref() {
        Some("--voice-helper") => return speech::helper(),
        #[cfg(windows)]
        Some("--dictation") => return dictation::run(),
        _ => {}
    }
    let reduced = std::env::var("INFAIX_REDUCED_MOTION").is_ok_and(|value| value == "1");

    let (mut prefs, prefs_warning) = Prefs::load();
    // A folder that was picked is opened as it is. One that only happens to be the current one may be a shortcut's.
    let picked = std::env::args().nth(1).filter(|word| word == "--folder").and_then(|_| std::env::args_os().nth(2)).map(std::path::PathBuf::from).filter(|path| folder_view::trouble(path).is_none());
    let project_root = picked.map(|path| path.to_string_lossy().into_owned()).unwrap_or_else(|| start_folder(std::env::current_dir().ok(), &prefs.last_folder, discovery::installed().as_deref()));
    if prefs.last_folder != project_root || prefs.recent_folders.first() != Some(&project_root) {
        folder_view::remember(&mut prefs.recent_folders, &project_root);
        prefs.last_folder = project_root.clone();
        let _ = prefs.save();
    }
    let reduced = reduced || prefs.reduced;

    application().run(move |cx: &mut App| {
        // Brand typefaces from Infaix/infaix (OFL, see assets/fonts): Space Grotesk for display, Inter for text.
        if let Err(err) = cx.text_system().add_fonts(vec![std::borrow::Cow::Borrowed(INTER_TTF), std::borrow::Cow::Borrowed(GROTESK_TTF)]) {
            eprintln!("fonts not loaded: {err}");
        }
        cx.bind_keys(input::enter_keys());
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
            bind("mod-shift-e", Do(What::Show(View::Files)), None),
            bind("mod-shift-f", Do(What::Show(View::Search)), None),
            bind("mod-shift-g", Do(What::Show(View::Git)), None),
            bind("mod-shift-x", Do(What::Show(View::Extensions)), None),
            bind("mod-shift-o", Do(What::Show(View::Outline)), None),
            bind("mod-shift-j", Do(What::NewTerminal), None),
            bind("mod-alt-s", Do(What::SaveAll), None),
            bind("mod-o", Do(What::OpenFolder(false)), None),
            bind("mod-\\", Do(What::Split), None),
            bind("mod-g", Do(What::GoLine), None),
            bind("mod-=", Do(What::TextSize(1)), None),
            bind("mod--", Do(What::TextSize(-1)), None),
            KeyBinding::new("f8", Do(What::Problem(true)), None),
            KeyBinding::new("shift-f8", Do(What::Problem(false)), None),
            KeyBinding::new("f10", Do(What::Menu), None),
            bind("mod-p", QuickOpen, None),
            bind("mod-l", FocusAgent, None),
            bind("mod-,", ShowSettings, None),
            bind("mod-/", ToggleSkills, None),
            bind("mod-t", ToggleTheme, None),
            bind("mod-1", ShowDev, None),
            bind("mod-2", ShowChat, None),
            KeyBinding::new("alt-j", Do(What::Change(1)), None),
            KeyBinding::new("alt-k", Do(What::Change(-1)), None),
            KeyBinding::new("alt-enter", Do(What::Settle(true)), None),
            KeyBinding::new("shift-alt-enter", Do(What::Settle(false)), None),
            bind("mod-3", ShowCowork, None),
            bind("mod-4", ShowMap, None),
            bind("mod-5", ShowMarket, None),
            bind("mod-6", ShowStats, None),
            bind("mod-k", ToggleCommands, None),
            KeyBinding::new("escape", Dismiss, None),
            bind("mod-m", ToggleMotion, None),
            bind("mod-[", PrevModel, None),
            bind("mod-]", NextModel, None),
            bind("mod-s", SaveFile, None),
            bind("mod-w", CloseFile, None),
            KeyBinding::new("ctrl-tab", NextFile, None),
            KeyBinding::new("ctrl-shift-tab", PreviousFile, None),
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
                titlebar: Some(gpui::TitlebarOptions { title: Some("InfaixCode".into()), appears_transparent: true, traffic_light_position: Some(point(px(12.), px(12.))) }),
                window_background: background(prefs.glass),
                ..Default::default()
            },
            move |window, cx| {
                let composer = cx.new(|cx| TextInput::multiline("Ask about this folder. Type / for commands", 8, cx).with_files());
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
                let logos = LOGOS.map(|png| Arc::new(Image::from_bytes(ImageFormat::Png, png.to_vec())));
                let shell = cx.new(|cx| {
                    cx.observe(&composer, |_, _, cx| cx.notify()).detach();
                    cx.observe(&skill_query, |this: &mut Shell, _, cx| {
                        this.skill_page = 0;
                        cx.notify();
                    })
                    .detach();
                    for query in [&model_query, &menu_query] {
                        cx.observe(query, |this: &mut Shell, _, cx| {
                            this.pick = if this.model_drop { this.drop_start(cx) } else { 0 };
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
                    cx.observe(&composer, |this: &mut Shell, _, cx| {
                        this.follow_mention(cx);
                        this.follow_slash(cx);
                    })
                    .detach();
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
                        custom: None,
                        studio: studio::Studio::new(project_root.clone(), cx),
                        section: "profile",
                        wipe: None,
                        reduced,
                        tab: Tab::Dev,
                        palette: false,
                        composer,
                        new_file_input,
                        space: workspace::Workspace::new(cx),
                        updates: updates::Updates::new(),
                        crew: flow_view::Crew::new(cx),
                        map: map_view::Map::new(cx),
                        activity: activity::Activity::default(),
                        chats: chats::Chats::new(cx),
                        keys: keys_view::Keys::new(cx),
                        order: Default::default(),
                        local: local_view::Local::new(cx),
            agents: Default::default(),
                        learn: learn_view::Learn::new(cx),
                        compact_at: 0.85,
                        picking: Default::default(),
                        model_scroll: Default::default(),
                        syncing: false,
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
                        skill_sync: None,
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
                        slash: Default::default(),
                        effort_open: false,
                        effort_undo: None,
                        waiting: Vec::new(),
                        steering: Vec::new(),
                        returned: HashMap::new(),
                        ecc: None,
                        picture: None,
                        provider: None,
                        aim_last: None,
                        aim_wait: None,
                        lines: Vec::new(),
                        open_tools: HashSet::new(),
                        load_errors: HashMap::new(),
                        model_open: false,
                        model_drop: false,
                        drop_closed: None,
                        model_query,
                        model_free: false,
                        pick: 0,
                        live: false,
                        replaying: false,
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
                        question: None,
                        typed: HashSet::new(),
                        usage_report: None,
                        stats: stats_view::Stats::new(|hint| cx.new(|cx| TextInput::new(hint, cx))),
                        job: Default::default(),
                        clock: Instant::now(),
                        last_busy: Instant::now(),
                        last_done: None,
                        pet_drawn: (pet::Mood::Resting, Instant::now()),
                        asks: Vec::new(),
                        today_tokens: Tween::new(0.0, 900),
                        today_cost: Tween::new(0.0, 900),
                        logos,
                        rounds: prefs.mission_rounds,
                        pinned: prefs.skills.clone(),
                        prefs: prefs.clone(),
                        voice: Voice::new(),
                        voice_state: VoiceState::Off,
                        voice_page: voice_view::VoicePage::new(cx),
                        voice_last: String::new(),
            heard: Heard::default(),
            attached: Vec::new(),
            attaching: Vec::new(),
            pasted: 0,
            sent_files: Vec::new(),
            last_sent: attach::Sent::default(),
            waited: None,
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
                        port: 0,
                    };
                    shell.set_status("starting engine");
                    if let Some(warning) = prefs_warning.clone() {
                        shell.toast(warning, Tone::Danger);
                    }
                    if shell.prefs.theme == "system" {
                        shell.use_theme("system", window, cx);
                        shell.wipe = None;
                        shell.skin = if shell.prefs.light { Skin::Sky } else { Skin::Hermes };
                    }
                    shell.apply_skin(cx);
                    shell.apply_editor(cx);
                    cx.observe_window_appearance(window, |this: &mut Shell, window, cx| {
                        if this.prefs.theme == "system" {
                            this.use_theme("system", window, cx);
                        }
                    })
                    .detach();
                    // Coming back from another program: it may have changed the open files.
                    cx.observe_window_activation(window, |this: &mut Shell, window, cx| {
                        if window.is_window_active() {
                            this.check_files(cx);
                            this.git_changed();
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

#[cfg(test)]
mod tests {
    use super::*;
    use gpui::TestAppContext;
    use std::sync::mpsc::channel;

    #[test]
    fn a_shortcut_opens_a_project_and_not_the_program_folder() {
        let dir = std::env::temp_dir().join(format!("infaix-start-{}", std::process::id()));
        let (app, project) = (dir.join("Programs/InfaixCode/app"), dir.join("project"));
        std::fs::create_dir_all(&app).unwrap();
        std::fs::create_dir_all(&project).unwrap();
        let text = |path: &std::path::Path| path.to_string_lossy().into_owned();
        let start = |given: &std::path::Path, last: &str| super::start_folder(Some(given.to_path_buf()), last, Some(&app));
        assert_eq!(start(&project, ""), text(&project));
        assert_eq!(start(&app, &text(&project)), text(&project));
        assert_eq!(start(app.parent().unwrap(), &text(&project)), text(&project));
        assert_eq!(super::start_folder(Some(app.clone()), "", None), text(&app), "a checkout opens what it is given");
        let _ = std::fs::remove_dir_all(dir);
    }

    fn model_row(route: &str, label: &str) -> ModelRow {
        ModelRow { route: route.into(), label: label.into(), free: false, context: None, price_in: None, price_out: None, efforts: Vec::new(), effort_default: None, effort: None }
    }

    fn user_event(session: &str, text: &str, auto: bool) -> Value {
        let mut payload = json!({ "text": text });
        if auto {
            payload["auto"] = json!(true);
        }
        json!({ "type": "message.user", "sessionId": session, "payload": payload })
    }

    /// A shell with no engine behind it. Commands land in the receiver, so a test sees what would be sent.
    fn shell_for_test(cx: &mut Context<Shell>, cmd: Sender<Cmd>, rx: Receiver<Msg>) -> Shell {
        let text = |hint: &str, cx: &mut Context<Shell>| cx.new(|cx| TextInput::new(hint, cx));
        Shell {
            skin: Skin::Hermes,
            custom: None,
            studio: studio::Studio::new(".".into(), cx),
            section: "profile",
            wipe: None,
            reduced: true,
            tab: Tab::Chat,
            palette: false,
            composer: cx.new(|cx| TextInput::multiline("Ask about this folder. Type / for commands", 8, cx).with_files()),
            new_file_input: text("New file", cx),
            space: workspace::Workspace::new(cx),
            updates: updates::Updates::new(),
            crew: flow_view::Crew::new(cx),
            map: map_view::Map::new(cx),
            activity: activity::Activity::default(),
            chats: chats::Chats::new(cx),
            keys: keys_view::Keys::new(cx),
            order: order_view::Order::default(),
            local: local_view::Local::new(cx),
            agents: Default::default(),
            learn: learn_view::Learn::new(cx),
            compact_at: 0.85,
            picking: Default::default(),
            model_scroll: Default::default(),
            syncing: false,
            pointer: (0., 0.),
            servers: None,
            quitting: false,
            context: None,
            focus: cx.focus_handle(),
            cmd,
            rx,
            engine: Engine::Ready,
            project_root: ".".into(),
            session: None,
            starting: false,
            skill_sync: None,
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
            menu_query: text("Search actions", cx),
            commands: Vec::new(),
            slash: Default::default(),
            effort_open: false,
            effort_undo: None,
            waiting: Vec::new(),
            steering: Vec::new(),
            returned: HashMap::new(),
            ecc: None,
            picture: None,
            provider: None,
            aim_last: None,
            aim_wait: None,
            lines: Vec::new(),
            open_tools: HashSet::new(),
            load_errors: HashMap::new(),
            model_open: false,
            model_drop: false,
            drop_closed: None,
            model_query: text("Search models", cx),
            model_free: false,
            pick: 0,
            live: false,
            replaying: false,
            transcript_scroll: ScrollHandle::new(),
            sessions: None,
            hidden: HashSet::new(),
            collapsing: HashMap::new(),
            swipe: None,
            files: None,
            quick_results: Vec::new(),
            quick_sent: String::new(),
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
            question: None,
            typed: HashSet::new(),
            usage_report: None,
            stats: stats_view::Stats::new(|hint| cx.new(|cx| TextInput::new(hint, cx))),
            job: Default::default(),
            clock: Instant::now(),
            last_busy: Instant::now(),
            last_done: None,
            pet_drawn: (pet::Mood::Resting, Instant::now()),
            asks: Vec::new(),
            today_tokens: Tween::new(0.0, 900),
            today_cost: Tween::new(0.0, 900),
            logos: LOGOS.map(|png| Arc::new(Image::from_bytes(ImageFormat::Png, png.to_vec()))),
            prefs: Prefs::default(),
            voice: Voice::new(),
            voice_state: VoiceState::Off,
                        voice_page: voice_view::VoicePage::new(cx),
            voice_last: String::new(),
            heard: Heard::default(),
            attached: Vec::new(),
            attaching: Vec::new(),
            pasted: 0,
            sent_files: Vec::new(),
            last_sent: attach::Sent::default(),
            waited: None,
            skills: None,
            pinned: Vec::new(),
            skills_open: false,
            skill_query: text("Search skills", cx),
            skill_page: 0,
            skill_source: None,
            missions: Vec::new(),
            check_input: text("Check command", cx),
            rounds: 4,
            trusted: None,
            changes: None,
            diff_of: None,
            diff_ops: None,
            quick_open: false,
            quick_input: text("Type part of a file name", cx),
            name_input: text("Your name", cx),
            port: 0,
        }
    }

    fn test_shell(cx: &mut TestAppContext) -> (Entity<Shell>, Receiver<Cmd>) {
        let (cmd, cmds) = channel::<Cmd>();
        let (_msgs, rx) = channel::<Msg>();
        let shell = cx.update(|cx| cx.new(|cx| shell_for_test(cx, cmd, rx)));
        (shell, cmds)
    }

    #[gpui::test]
    fn a_prefetch_leaves_the_open_chats_order_and_question_alone(cx: &mut TestAppContext) {
        let (shell, _cmds) = test_shell(cx);
        shell.update(cx, |shell, _| {
            shell.tab = Tab::Chat;
            shell.session = Some("open".into());
            shell.order.in_use = true;
            let stuck = order_view::Stuck::unsent(7, "Fix the tests".into());
            shell.order.stuck = Some(stuck.clone());
            shell.question = Some(("Which one?".into(), vec!["a".into(), "b".into()]));
            shell.context = Some((5000.0, 10_000.0));
            let mine = Line { id: 1, who: Who::You, text: "hello".into(), title: String::new(), call: String::new(), ok: None, blocks: None };
            shell.lines = vec![mine];
            // Another chat, sent on a picked model, with a question, a compacted context, a mission and a failed turn.
            let events = vec![
                user_event("other", "hello there", false),
                json!({ "type": "question.asked", "sessionId": "other", "payload": { "question": "Pick one", "options": ["x"] } }),
                json!({ "type": "context.compacted", "sessionId": "other", "payload": { "before": 6000, "after": 20 } }),
                json!({ "type": "context.usage", "sessionId": "other", "payload": { "used": 99, "limit": 100 } }),
                json!({ "type": "mission.updated", "sessionId": "other", "payload": { "mission": { "id": "m1", "sessionId": "other", "goal": "Ship it" } } }),
                json!({ "type": "stream.state", "sessionId": "other", "payload": { "ok": false, "detail": "lost" } }),
                json!({ "type": "agent.settled", "sessionId": "other", "payload": { "ok": false, "error": "stopped", "model": "p/m1", "why": "down" } }),
            ];
            shell.take_transcript("other".into(), events, true);
            assert!(shell.order.in_use, "a prefetch must not clear Automatic on the open chat");
            assert_eq!(shell.order.stuck.as_ref(), Some(&stuck), "the stuck button stays");
            assert_eq!(shell.question, Some(("Which one?".into(), vec!["a".into(), "b".into()])), "the pending question stays");
            assert_eq!(shell.context, Some((5000.0, 10_000.0)), "the context meter of the open chat stays");
            assert!(shell.missions.is_empty(), "missions of another chat are not added here");
            assert!(shell.toasts.is_empty(), "a prefetched stream error does not toast here");
            assert_eq!(shell.lines.len(), 1, "the lines on screen stay");
            let kept = shell.transcripts.get("other").expect("the other chat is kept for its click");
            assert!(kept.iter().any(|line| line.who == Who::You && line.text == "hello there"));
            // And the other way round: Automatic in the prefetched chat does not turn it on here.
            shell.order.in_use = false;
            shell.order.stuck = None;
            shell.take_transcript("auto-chat".into(), vec![user_event("auto-chat", "hi", true)], true);
            assert!(!shell.order.in_use, "a prefetch must not turn Automatic on either");
            assert!(!shell.replaying, "the replay flag is put back");
        });
    }

    #[gpui::test]
    fn the_message_box_is_free_again_after_summarising(cx: &mut TestAppContext) {
        let (shell, _cmds) = test_shell(cx);
        shell.update(cx, |shell, cx| {
            shell.session = Some("s1".into());
            shell.compact_now();
            assert!(shell.busy(), "it is working");
            shell.ingest(&json!({ "type": "agent.settled", "sessionId": "s1", "payload": { "ok": true } }), false);
            assert!(!shell.busy(), "and done");
            shell.compact_now();
            shell.side_answer("compacted s1".into(), Err("no model".into()), cx);
            assert!(!shell.busy(), "also when it was refused");
        });
    }

    #[gpui::test]
    fn another_chat_says_that_it_waits_and_your_board_stays_as_you_left_it(cx: &mut TestAppContext) {
        let (shell, _cmds) = test_shell(cx);
        shell.update(cx, |shell, _| {
            shell.session = Some("s1".into());
            shell.sessions = Some(vec![("s2".into(), "Fix login".into())]);
            shell.ingest(&json!({ "type": "approval.requested", "sessionId": "s2", "payload": { "id": "a" } }), false);
            assert_eq!(shell.toasts.len(), 1);
            assert!(shell.approval.is_none(), "the question itself belongs to the other chat");
            let todo = |status: &str| json!({ "todos": [{ "content": "Test it", "status": status }] });
            shell.sync_cards(&todo("pending"));
            shell.cards[0].col = Col::Done;
            shell.sync_cards(&todo("pending"));
            assert!(shell.cards[0].col == Col::Done, "you moved it");
            shell.sync_cards(&todo("in_progress"));
            assert!(shell.cards[0].col == Col::Working, "the agent has news");
        });
    }

    #[gpui::test]
    fn a_message_to_a_working_agent_waits_until_it_is_read(cx: &mut TestAppContext) {
        let (shell, cmds) = test_shell(cx);
        shell.update(cx, |shell, cx| {
            shell.tab = Tab::Chat;
            shell.session = Some("s1".into());
            shell.models = vec![model_row("p/m1", "M1")];
            shell.running.insert("s1".into());
            shell.commands = vec![("/compact".into(), "Compact".into())];
            shell.typed.extend(["Use tabs".to_string(), "/compact now".into()]);
            assert!(!shell.send_text("/compact now".into(), cx), "a command waits in the box");
            assert!(cmds.try_iter().all(|cmd| !matches!(cmd, Cmd::Side { .. } | Cmd::Send { .. })));
            assert!(shell.send_text("Use tabs".into(), cx));
            assert!(cmds.try_iter().any(|cmd| matches!(cmd, Cmd::Side { path, .. } if path == "/v1/sessions/s1/steer")));
            shell.ingest(&json!({ "type": "message.waiting", "sessionId": "s1", "payload": { "id": "a", "text": "Use tabs" } }), false);
            assert_eq!(shell.waiting.len(), 1);
            shell.take_back("a");
            assert!(cmds.try_iter().any(|cmd| matches!(cmd, Cmd::Side { method: "DELETE", path, .. } if path == "/v1/sessions/s1/steer/a")));
            shell.taken_answer("s1", Ok(json!({ "text": "Use tabs\n\n[file a.txt]" })), cx);
            shell.ingest(&json!({ "type": "message.taken", "sessionId": "s1", "payload": { "id": "a" } }), false);
            assert!(shell.waiting.is_empty());
            assert_eq!(shell.composer.read(cx).text(), "Use tabs", "without what was attached");
            shell.composer.update(cx, |input, cx| input.set_text("", cx));
            shell.side_answer("waiting s1".into(), Ok(json!({ "waiting": [{ "id": "a", "text": "Use tabs" }] })), cx);
            assert_eq!(shell.waiting.len(), 1, "back in the chat, the list is back too");
            shell.order.in_use = true;
            shell.ingest(&json!({ "type": "message.user", "sessionId": "s1", "payload": { "text": "Use tabs", "during": "a" } }), false);
            assert!(shell.waiting.is_empty() && shell.order.in_use, "read, and Automatic is still on");
            assert!(shell.lines.iter().any(|line| line.who == Who::You && line.text == "Use tabs"));
            // Refused: back into the box, before what was typed since.
            shell.composer.update(cx, |input, cx| input.set_text("and more", cx));
            assert!(shell.send_text("Use tabs".into(), cx));
            assert!(shell.send_text("Use tabs".into(), cx), "a second one before the first is answered");
            let ids: Vec<String> = shell.steering.iter().map(|(id, ..)| id.to_string()).collect();
            shell.steer_answer(&ids[1], Ok(Value::Null));
            shell.steer_answer(&ids[0], Err("the agent is not working any more (409)".into()));
            assert!(!shell.busy(), "the chat is not stuck");
            assert_eq!(shell.returned.get("s1").map(String::as_str), Some("Use tabs"));
            shell.back_in_box("Use tabs", cx);
            assert_eq!(shell.composer.read(cx).text(), "Use tabs\nand more");
            shell.ingest(&json!({ "type": "message.unheard", "sessionId": "other", "payload": { "text": "for later" } }), false);
            assert_eq!(shell.returned.get("other").map(String::as_str), Some("for later"), "kept for its own chat");
            shell.back_in_box("see @terminal", cx);
            assert!(!shell.composer.read(cx).text().contains("@terminal"), "words nobody typed here cannot attach anything");
        });
    }

    #[gpui::test]
    fn slash_lists_what_fits_and_its_values(cx: &mut TestAppContext) {
        let (shell, cmds) = test_shell(cx);
        shell.update(cx, |shell, cx| {
            shell.tab = Tab::Chat;
            shell.models = vec![model_row("p/big", "big"), model_row("q/small", "small")];
            shell.skills = Some(vec![SkillRow { id: "tidy-up".into(), name: "Tidy up".into(), description: "Cleans".into(), source: "official".into() }]);
            let mut typed = |shell: &mut Shell, text: &str| {
                shell.composer.update(cx, |input, cx| input.set_text(text, cx));
                shell.follow_slash(cx);
                shell.slash_rows(cx).iter().map(|row| row.fill().to_string()).collect::<Vec<_>>()
            };
            assert_eq!(typed(shell, "/mod")[0], "/model");
            assert_eq!(typed(shell, "/model sma"), ["/model q/small"]);
            assert_eq!(typed(shell, "/tidy"), ["/tidy-up"]);
            assert!(!typed(shell, "/eff").contains(&"/effort".to_string()), "this model has no levels");
            shell.models[0].efforts = vec!["low".into(), "high".into()];
            assert_eq!(typed(shell, "/effort hi"), ["/effort high"]);
            assert!(typed(shell, "look at /model").is_empty());
            assert!(typed(shell, "/new\nplease fix this").is_empty(), "a message of several lines is no command");
            assert_eq!(shell.skill_in("/tidy-up the tests"), Some(("tidy-up".into(), "the tests".into())));
            let _ = cmds.try_iter().count();
            shell.set_effort(Some("high".into()));
            assert!(cmds.try_iter().any(|cmd| matches!(cmd, Cmd::Side { path, body, .. } if path == "/v1/models/effort" && body["level"] == "high")));
            shell.effort_answer(Err("no".into()));
            assert_eq!(shell.models[0].effort, None, "a refused level is taken back");
        });
    }

    #[gpui::test]
    fn a_replay_never_moves_the_open_chat_to_the_end(cx: &mut TestAppContext) {
        let (shell, _cmds) = test_shell(cx);
        shell.update(cx, |shell, _| {
            shell.tab = Tab::Chat;
            shell.session = Some("open".into());
            shell.replaying = true;
            assert!(!shell.follows(Who::You) && !shell.follows(Who::Agent), "a replay never scrolls the open chat");
            shell.replaying = false;
            assert!(shell.follows(Who::You), "your own line moves the chat to its end");
            shell.take_transcript("other".into(), vec![user_event("other", "hello there", false)], true);
            assert!(!shell.replaying, "the replay flag is put back");
            let kept = shell.transcripts.get("other").expect("the other chat is kept for its click");
            assert!(kept.iter().any(|line| line.who == Who::You && line.text == "hello there"));
        });
    }

    #[gpui::test]
    fn opening_a_chat_sets_the_order_from_its_last_message(cx: &mut TestAppContext) {
        let (shell, _cmds) = test_shell(cx);
        shell.update(cx, |shell, _| {
            shell.tab = Tab::Chat;
            shell.session = Some("open".into());
            shell.models = vec![order_view::auto_row(), model_row("p/m1", "M1")];
            shell.model_idx = 1;
            shell.take_transcript("open".into(), vec![user_event("open", "first", true), user_event("open", "second", false)], false);
            assert!(!shell.order.in_use, "the last message went out on a picked model");
            shell.take_transcript("open".into(), vec![user_event("open", "first", false), user_event("open", "second", true)], false);
            assert!(shell.order.in_use, "the last message went out on Automatic");
            assert_eq!(shell.selected_model().as_deref(), Some(order_view::AUTO), "the model list shows Automatic again");
        });
    }

    #[gpui::test]
    fn try_again_now_sends_the_unsent_message_once_the_models_are_awake(cx: &mut TestAppContext) {
        let (shell, cmds) = test_shell(cx);
        shell.update(cx, |shell, cx| {
            shell.tab = Tab::Chat;
            shell.session = Some("s1".into());
            shell.models = vec![order_view::auto_row(), model_row("p/m1", "M1")];
            shell.model_idx = 1;
            shell.order.in_use = true;
            shell.order.stuck = Some(order_view::Stuck::unsent(9, "Fix the tests".into()));
            // The refused message went back into the box.
            shell.composer.update(cx, |input, cx| input.set_text("Fix the tests", cx));
            shell.go_on(order_view::AUTO.into(), cx);
        });
        match cmds.try_recv() {
            Ok(Cmd::Side { method, path, what, .. }) => assert_eq!((method, path.as_str(), what.as_str()), ("POST", "/v1/models/order/wake", "order-woken")),
            _ => panic!("Try again now must ask every model again first"),
        }
        assert!(cmds.try_recv().is_err(), "no message goes out before the models are awake");
        shell.update(cx, |shell, cx| {
            assert!(shell.order.stuck.as_ref().is_some_and(|stuck| stuck.waking), "the button waits for the wake");
            shell.order_answer("order-woken", Ok(json!({})), cx);
        });
        let mut sent = None;
        while let Ok(cmd) = cmds.try_recv() {
            if let Cmd::Send { text, model, .. } = cmd {
                sent = Some((text, model));
            }
        }
        let (text, model) = sent.expect("the failed message was sent again");
        assert_eq!((text.as_str(), model.as_str()), ("Fix the tests", "auto"), "the same message goes out on Automatic");
        shell.update(cx, |shell, cx| {
            assert!(shell.order.stuck.is_none(), "the button is gone once the message is on its way");
            assert_eq!(shell.composer.read(cx).text(), "", "the words left the box with the message");
            assert!(shell.lines.iter().any(|line| line.who == Who::You && line.text == "Fix the tests"));
            assert!(shell.starting && shell.pending.is_some());
            assert_eq!(shell.selected_model().as_deref(), Some(order_view::AUTO));
        });
    }

    #[gpui::test]
    fn a_failed_wake_keeps_the_button_and_a_failed_turn_goes_on(cx: &mut TestAppContext) {
        let (shell, cmds) = test_shell(cx);
        shell.update(cx, |shell, cx| {
            shell.tab = Tab::Chat;
            shell.session = Some("s1".into());
            shell.models = vec![order_view::auto_row(), model_row("p/m1", "M1")];
            shell.order.in_use = true;
            shell.order.stuck = Some(order_view::Stuck::after(4, order_view::AUTO.into()));
            shell.go_on(order_view::AUTO.into(), cx);
        });
        assert!(matches!(cmds.try_recv(), Ok(Cmd::Side { path, .. }) if path == "/v1/models/order/wake"));
        shell.update(cx, |shell, cx| shell.order_answer("order-woken", Err("offline (502)".into()), cx));
        shell.update(cx, |shell, _| {
            let stuck = shell.order.stuck.as_ref().expect("the button stays after a failed wake");
            assert!(!stuck.waking, "it can be used again");
            assert_eq!(stuck.say, order_view::CONTINUE);
        });
        assert!(cmds.try_recv().is_err(), "nothing was sent");
        shell.update(cx, |shell, cx| shell.go_on(order_view::AUTO.into(), cx));
        assert!(matches!(cmds.try_recv(), Ok(Cmd::Side { path, .. }) if path == "/v1/models/order/wake"), "the second click asks every model again");
        shell.update(cx, |shell, cx| shell.order_answer("order-woken", Ok(json!({})), cx));
        shell.update(cx, |shell, _| {
            assert!(shell.order.stuck.is_none());
            assert!(shell.lines.iter().any(|line| line.who == Who::You && line.text == order_view::CONTINUE));
            assert!(shell.pending.as_ref().is_some_and(|(_, text)| text == order_view::CONTINUE));
        });
    }

    #[gpui::test]
    fn files_stay_with_their_own_message(cx: &mut TestAppContext) {
        let (shell, cmds) = test_shell(cx);
        let sent = |cmds: &std::sync::mpsc::Receiver<Cmd>| {
            cmds.try_iter().filter_map(|cmd| match cmd { Cmd::Send { text, .. } => Some(text), Cmd::Side { path, body, .. } if path.ends_with("/steer") => body["text"].as_str().map(str::to_string), _ => None }).last().unwrap()
        };
        let file = |name: &str| attach::Attached { path: name.into(), name: name.into(), text: "inside".into(), picture: None };
        shell.update(cx, |shell, cx| {
            shell.tab = Tab::Chat;
            shell.session = Some("s1".into());
            shell.models = vec![model_row("p/m1", "M1")];
            shell.typed.extend(["fix this".to_string(), "more".into()]);
            // Refused: words and file are back, and go out together the next time.
            shell.attached = vec![file("a.txt")];
            assert!(shell.send_text("fix this".into(), cx) && shell.attached.is_empty());
            assert!(sent(&cmds).contains("[Attached file: a.txt]"));
            shell.send_failed(Some("s1".into()), "offline".into(), cx);
            assert_eq!(shell.attached.iter().map(|file| file.name.as_str()).collect::<Vec<_>>(), ["a.txt"]);
            assert!(shell.send_text("fix this".into(), cx));
            let whole = sent(&cmds);
            shell.ingest(&json!({ "type": "message.user", "sessionId": "s1", "payload": { "text": whole } }), false);
            // While it works: refused with a file, and both come back.
            shell.attached = vec![file("b.txt")];
            assert!(shell.send_text("more".into(), cx));
            assert!(sent(&cmds).contains("b.txt"));
            let id = shell.steering[0].0.to_string();
            shell.steer_answer(&id, Err("the agent is not working any more (409)".into()));
            let back = shell.returned.remove("s1").unwrap();
            shell.composer.update(cx, |input, cx| input.set_text("", cx));
            shell.back_in_box(&back, cx);
            assert_eq!((shell.composer.read(cx).text().to_string(), shell.attached.len(), shell.attached[0].name.as_str()), ("more".into(), 1, "b.txt"));
            // The same words again, without a file: no file from before.
            shell.attached.clear();
            shell.running.clear();
            shell.starting = false;
            assert!(shell.send_text("fix this".into(), cx));
            assert!(!sent(&cmds).contains("Attached file"));
        });
    }

    #[gpui::test]
    fn a_refused_send_is_sent_again_after_try_again_now(cx: &mut TestAppContext) {
        let (shell, cmds) = test_shell(cx);
        shell.update(cx, |shell, cx| {
            shell.tab = Tab::Chat;
            shell.session = Some("s1".into());
            shell.models = vec![order_view::auto_row(), model_row("p/m1", "M1")];
            shell.order.in_use = true;
            shell.typed.insert("Fix the tests".into());
            assert!(shell.send_text("Fix the tests".into(), cx));
            // Like submit_message: the box is empty while the message is on its way.
            shell.composer.update(cx, |input, cx| input.set_text("", cx));
            shell.send_failed(Some("s1".into()), "No model in your order can be asked right now.\nAll models are resting. (503)".into(), cx);
        });
        shell.update(cx, |shell, cx| {
            let stuck = shell.order.stuck.as_ref().expect("the note offers Try again now");
            assert_eq!((stuck.route.as_str(), stuck.say.as_str(), stuck.unsent), (order_view::AUTO, "Fix the tests", true));
            assert_eq!(shell.composer.read(cx).text(), "Fix the tests", "the refused message is back in the box");
            assert!(shell.lines.iter().any(|line| line.who == Who::Note && line.text.starts_with("Message not sent.")));
            assert!(!shell.lines.iter().any(|line| line.who == Who::You), "the early line was taken back");
            assert!(!shell.starting && !shell.running.contains("s1"));
        });
        while cmds.try_recv().is_ok() {}
        shell.update(cx, |shell, cx| shell.go_on(order_view::AUTO.into(), cx));
        assert!(matches!(cmds.try_recv(), Ok(Cmd::Side { path, .. }) if path == "/v1/models/order/wake"));
        shell.update(cx, |shell, cx| shell.order_answer("order-woken", Ok(json!({})), cx));
        let mut sent = None;
        while let Ok(cmd) = cmds.try_recv() {
            if let Cmd::Send { text, model, .. } = cmd {
                sent = Some((text, model));
            }
        }
        assert_eq!(sent, Some(("Fix the tests".into(), "auto".into())), "the refused message itself goes out again");
        shell.update(cx, |shell, cx| {
            assert!(shell.order.stuck.is_none());
            assert_eq!(shell.composer.read(cx).text(), "", "the words leave the box with the message");
            assert!(shell.lines.iter().any(|line| line.who == Who::You && line.text == "Fix the tests"));
            assert!(!shell.lines.iter().any(|line| line.who == Who::Note && line.text.starts_with("Message not sent.")), "the old note is replaced by the message");
        });
    }

    #[gpui::test]
    fn a_failed_turn_on_automatic_is_sent_again_after_try_again_now(cx: &mut TestAppContext) {
        let (shell, cmds) = test_shell(cx);
        shell.update(cx, |shell, _| {
            shell.tab = Tab::Chat;
            shell.session = Some("s1".into());
            shell.models = vec![order_view::auto_row(), model_row("p/m1", "M1")];
            shell.order.in_use = true;
            shell.push_line(Who::You, "Fix the tests".into());
            shell.ingest(
                &json!({ "type": "agent.settled", "sessionId": "s1", "payload": { "ok": false, "error": "OpenCode Go reached its limit.", "model": "p/m1", "why": "used_up" } }),
                false,
            );
            let note = shell.lines.last().expect("a note about the failed turn");
            assert!(note.who == Who::Note, "a note about the failed turn");
            assert_eq!(note.text, "This turn failed. OpenCode Go reached its limit.");
            let stuck = shell.order.stuck.as_ref().expect("the note offers Try again now");
            assert_eq!((stuck.line, stuck.route.as_str(), stuck.say.as_str(), stuck.unsent), (note.id, order_view::AUTO, order_view::CONTINUE, false));
        });
        while cmds.try_recv().is_ok() {}
        shell.update(cx, |shell, cx| shell.go_on(order_view::AUTO.into(), cx));
        assert!(matches!(cmds.try_recv(), Ok(Cmd::Side { path, .. }) if path == "/v1/models/order/wake"));
        shell.update(cx, |shell, cx| shell.order_answer("order-woken", Ok(json!({})), cx));
        let mut sent = None;
        while let Ok(cmd) = cmds.try_recv() {
            if let Cmd::Send { text, model, .. } = cmd {
                sent = Some((text, model));
            }
        }
        assert_eq!(sent, Some((order_view::CONTINUE.into(), "auto".into())));
        shell.update(cx, |shell, _| {
            assert!(shell.order.stuck.is_none());
            assert!(shell.lines.iter().any(|line| line.who == Who::Note && line.text.starts_with("This turn failed.")), "the note about the failed turn stays");
            assert!(shell.lines.iter().any(|line| line.who == Who::You && line.text == order_view::CONTINUE));
        });
    }

    #[gpui::test]
    fn a_retry_the_engine_cannot_take_keeps_the_button_and_puts_the_words_in_the_box(cx: &mut TestAppContext) {
        let (shell, cmds) = test_shell(cx);
        shell.update(cx, |shell, cx| {
            shell.tab = Tab::Chat;
            shell.session = Some("s1".into());
            shell.models = vec![order_view::auto_row(), model_row("p/m1", "M1")];
            shell.order.in_use = true;
            shell.starting = true; // a turn is still running
            shell.order.stuck = Some(order_view::Stuck::unsent(9, "Fix the tests".into()));
            shell.go_on(order_view::AUTO.into(), cx);
        });
        let _ = cmds.try_recv();
        shell.update(cx, |shell, cx| shell.order_answer("order-woken", Ok(json!({})), cx));
        shell.update(cx, |shell, cx| {
            assert!(shell.order.stuck.is_some(), "nothing was sent, so the button stays");
            assert_eq!(shell.composer.read(cx).text(), "Fix the tests", "the words wait in the box");
            assert!(shell.starting);
            assert!(!shell.lines.iter().any(|line| line.who == Who::You));
        });
    }

    #[gpui::test]
    fn the_activity_list_waits_for_the_engine_and_says_when_a_trace_cannot_be_read(cx: &mut TestAppContext) {
        let (shell, cmds) = test_shell(cx);
        shell.update(cx, |shell, _| {
            shell.session = Some("s1".into());
            shell.engine = Engine::Starting;
            shell.refresh_activity();
        });
        assert!(cmds.try_recv().is_err(), "nothing can be sent before the engine is up");
        shell.update(cx, |shell, _| {
            shell.engine = Engine::Ready;
            shell.refresh_activity();
        });
        let mut paths = Vec::new();
        while let Ok(cmd) = cmds.try_recv() {
            if let Cmd::Api { path, .. } = cmd {
                paths.push(path);
            }
        }
        assert!(paths.iter().any(|path| path.ends_with("/trace")), "the list is read once the engine is up, so it does not stay on Loading");
        shell.update(cx, |shell, _| {
            shell.activity_answer("trace", json!("not a trace"));
            assert!(shell.load_errors.contains_key("trace"), "a trace that cannot be read says so instead of loading for ever");
        });
    }

    #[gpui::test]
    fn tab_on_a_slash_pick_past_a_shorter_list_fills_the_row_shown(cx: &mut TestAppContext) {
        let (shell, _cmds) = test_shell(cx);
        shell.update(cx, |shell, cx| {
            shell.tab = Tab::Chat;
            shell.commands = (0..20).map(|i| (format!("/cmd-{i:02}"), String::new())).collect();
            shell.composer.update(cx, |input, cx| input.set_text("/", cx));
            // Walk to the last row of the long list, then let the list get shorter while the text stays "/".
            let before = shell.slash_rows(cx).len();
            for _ in 1..before {
                shell.walk_slash(1, cx);
            }
            shell.commands.clear();
            let rows = shell.slash_rows(cx);
            assert!(rows.len() < before, "the list got shorter");
            assert!(shell.fill_slash(cx), "the highlighted row is still used");
            let text = shell.composer.read(cx).text().to_string();
            assert_eq!(text.trim_end(), rows.last().expect("a row is shown").fill(), "Tab fills the row the list shows as picked");
        });
    }

    #[gpui::test]
    fn a_saved_skill_is_read_once_the_engine_has_written_it(cx: &mut TestAppContext) {
        let (shell, cmds) = test_shell(cx);
        shell.update(cx, |shell, _| shell.learn_answer("learn-done", "", Ok(json!({}))));
        let mut asked = false;
        while let Ok(cmd) = cmds.try_recv() {
            asked |= matches!(cmd, Cmd::Skills { .. });
        }
        assert!(asked, "the skills are read after the save has answered, so the new skill is listed");
    }

    #[test]
    fn a_registry_tool_is_installed_when_its_command_is_listed() {
        let listed = vec![json!({ "name": "playwright", "command": "npx", "args": ["-y", "@playwright/mcp"], "enabled": false })];
        let same = json!({ "id": "io.github.x/playwright", "command": "npx", "args": ["-y", "@playwright/mcp"] });
        let other = json!({ "id": "io.github.x/other", "command": "npx", "args": ["-y", "@x/other"] });
        assert!(crate::panels::tool_is_listed(&listed, &same), "same command and arguments: already added");
        assert!(!crate::panels::tool_is_listed(&listed, &other), "another tool is not added");
        let blocked = json!({ "id": "io.github.x/blocked", "command": "", "args": [] });
        assert!(!crate::panels::tool_is_listed(&[json!({ "command": "", "args": [] })], &blocked), "a tool that cannot be added is never shown as added");
    }

    #[gpui::test]
    fn a_message_waits_with_its_files_and_comes_back_with_them(cx: &mut TestAppContext) {
        let (shell, cmds) = test_shell(cx);
        shell.update(cx, |shell, cx| {
            shell.session = Some("s1".into());
            shell.pinned = vec!["ponytail".into()];
            shell.typed.insert("read it".into());
            shell.attached = vec![attach::Attached { path: "a.txt".into(), name: "a.txt".into(), text: "inside".into(), picture: None }];
            shell.fail_note("Message not sent.".into());
            let line = shell.lines.last().unwrap().id;
            shell.order.stuck = Some(order_view::Stuck::unsent(line, "read it".into()));
            shell.wait_on(cx);
            let body = cmds.try_iter().find_map(|cmd| match cmd { Cmd::Side { path, body, .. } if path.ends_with("/wait") => Some(body), _ => None }).unwrap();
            assert!(body["text"].as_str().unwrap().starts_with("read it") && body["text"].as_str().unwrap().contains("inside"));
            assert_eq!(body["skills"], json!(["ponytail"]));
            assert!(shell.attached.is_empty(), "the file does not go out with the next message too");
            shell.side_answer("later s1".into(), Ok(json!({ "time": "03:10", "starting": false })), cx);
            assert!(shell.order.stuck.is_none() && shell.order.later.is_some());
            shell.side_answer("later-stop s1".into(), Ok(json!({ "text": body["text"] })), cx);
            assert_eq!((shell.composer.read(cx).text().to_string(), shell.attached.len(), shell.order.later.clone()), ("read it".into(), 1, None));
            // Refused: everything is back too.
            shell.attached = vec![attach::Attached { path: "b.txt".into(), name: "b.txt".into(), text: "b".into(), picture: None }];
            shell.order.stuck = Some(order_view::Stuck::unsent(line, "read it".into()));
            shell.wait_on(cx);
            shell.side_answer("later s1".into(), Err("offline".into()), cx);
            assert_eq!((shell.composer.read(cx).text().to_string(), shell.attached.len()), ("read it".into(), 1));
            // The answer comes when another chat is open: the words stay with their own chat.
            shell.composer.update(cx, |input, cx| input.set_text("", cx));
            shell.order.stuck = Some(order_view::Stuck::unsent(line, "read it".into()));
            shell.wait_on(cx);
            shell.session = Some("s2".into());
            shell.side_answer("later s1".into(), Err("offline".into()), cx);
            assert!(shell.attached.is_empty() && shell.composer.read(cx).text().is_empty());
            assert!(shell.returned["s1"].starts_with("read it") && shell.returned["s1"].contains("b.txt"));
        });
    }

    #[gpui::test]
    fn asking_again_takes_its_own_files_and_leaves_the_next_ones(cx: &mut TestAppContext) {
        let (shell, cmds) = test_shell(cx);
        let file = |name: &str| attach::Attached { path: name.into(), name: name.into(), text: "inside".into(), picture: None };
        shell.update(cx, |shell, cx| {
            shell.tab = Tab::Chat;
            shell.models = vec![model_row("p/m1", "M1")];
            let sent = || cmds.try_iter().filter_map(|cmd| match cmd { Cmd::Send { text, .. } => Some(text), _ => None }).last();
            shell.attached = vec![file("a.txt")];
            assert!(shell.send_text("With tabs, please".into(), cx));
            let whole = sent().unwrap();
            shell.session = Some("s1".into());
            shell.ingest(&json!({ "type": "message.user", "sessionId": "s1", "payload": { "text": whole } }), false);
            shell.starting = false;
            shell.running.clear();
            shell.attached = vec![file("next.txt")];
            shell.ask_again(cx);
            let again = sent().unwrap();
            assert!(again.contains("a.txt") && !again.contains("next.txt"), "{again}");
            assert_eq!(shell.attached.iter().map(|file| file.name.as_str()).collect::<Vec<_>>(), ["next.txt"]);
            // Its files are not known: nothing goes out. A sentence that only starts like that does.
            shell.starting = false;
            shell.push_line(Who::You, "Read this\n\nWith old.pdf".into());
            shell.ask_again(cx);
            assert!(sent().is_none());
            shell.push_line(Who::You, "With tabs, reformat".into());
            shell.ask_again(cx);
            assert_eq!(sent().as_deref(), Some("With tabs, reformat"));
        });
    }

    #[gpui::test]
    fn a_room_message_that_was_not_sent_comes_back(cx: &mut TestAppContext) {
        let (shell, _cmds) = test_shell(cx);
        shell.update(cx, |shell, cx| {
            shell.side_answer("said ship it now".into(), Err("offline".into()), cx);
            assert_eq!(shell.crew.fields.say.read(cx).text(), "ship it now");
            shell.side_answer("said again".into(), Ok(json!({})), cx);
            assert_eq!(shell.crew.fields.say.read(cx).text(), "ship it now");
        });
    }

    #[gpui::test]
    fn a_document_is_read_by_the_engine_and_a_wait_shows(cx: &mut TestAppContext) {
        let (shell, _cmds) = test_shell(cx);
        shell.update(cx, |shell, cx| {
            shell.session = Some("s1".into());
            shell.attaching = vec![(7, "plan.pdf".into(), "plan.pdf".into()), (8, "gone.pdf".into(), "gone.pdf".into())];
            shell.side_answer("attach 7".into(), Ok(json!({ "kind": "text", "name": "plan.pdf", "text": "[Page 1]\nHi" })), cx);
            shell.side_answer("attach 8".into(), Err("gone.pdf: it is damaged (400)".into()), cx);
            // Taken off the message while it was read.
            shell.side_answer("attach 9".into(), Ok(json!({ "kind": "text", "text": "late" })), cx);
            assert_eq!((shell.attached.len(), shell.attached[0].text.as_str(), shell.attaching.len()), (1, "[Page 1]\nHi", 0));
            shell.ingest(&json!({ "type": "chat.wait", "sessionId": "s1", "payload": { "time": "03:10", "starting": false } }), false);
            assert_eq!(shell.order.later.as_deref(), Some("03:10"));
            shell.ingest(&json!({ "type": "chat.wait", "sessionId": "s1", "payload": {} }), false);
            assert_eq!(shell.order.later, None);
        });
    }
}
