use crate::activity::{self, Activity, State};
use crate::args::CliArgs;
use crate::banner;
use crate::discovery::{infaix_home, Discovery};
use crate::headless::open_session;
use crate::http::{json_str, Client};
use crate::models::{self, ModelRow};
use crate::notes;
use crate::picker::{Entry, Kind, Picker, Row};
use crate::secrets;
use crate::sse::spawn_sse;
use crate::text::{self, Resolved, Seg, Tone};
use crate::update::{self, Found};
use crossterm::event::{self, DisableMouseCapture, EnableMouseCapture, Event, KeyCode, KeyEvent, KeyEventKind, KeyModifiers, MouseButton, MouseEvent, MouseEventKind};
use crossterm::terminal::{disable_raw_mode, enable_raw_mode, EnterAlternateScreen, LeaveAlternateScreen};
use crossterm::ExecutableCommand;
use ratatui::layout::{Alignment, Constraint, Direction, Layout, Position, Rect};
use ratatui::style::{Color, Modifier, Style};
use ratatui::buffer::Buffer;
use ratatui::text::{Line, Span};
use ratatui::widgets::{Block, BorderType, Borders, Clear, List, ListItem, Padding, Paragraph};
use ratatui::Terminal;
use serde_json::{json, Value};
use std::fs;
use std::io::{stdout, Stdout};
use std::sync::mpsc::{self, Receiver, Sender};
use std::thread;
use std::time::{Duration, Instant};

/// One skin of the terminal instrument. Dark is the Infaix brand palette, light keeps its purple (DESIGN.md).
#[derive(Clone, Copy)]
struct Palette {
    ground: Color,
    panel: Color,
    line: Color,
    paper: Color,
    muted: Color,
    accent: Color,
    ok: Color,
    danger: Color,
    code: Color,
}

// Infaix brand palette (infaix.com globals.css): void ground, purple accent.
const DARK: Palette = Palette {
    ground: Color::Rgb(8, 7, 12),
    panel: Color::Rgb(17, 16, 25),
    line: Color::Rgb(48, 42, 61),
    paper: Color::Rgb(240, 237, 245),
    muted: Color::Rgb(155, 150, 165),
    accent: Color::Rgb(179, 107, 255),
    ok: Color::Rgb(126, 226, 176),
    danger: Color::Rgb(224, 153, 153),
    code: Color::Rgb(27, 24, 38),
};

const LIGHT: Palette = Palette {
    ground: Color::Rgb(246, 244, 250),
    panel: Color::Rgb(255, 255, 255),
    line: Color::Rgb(214, 207, 226),
    paper: Color::Rgb(22, 19, 29),
    muted: Color::Rgb(92, 86, 106),
    accent: Color::Rgb(109, 46, 224),
    ok: Color::Rgb(27, 122, 69),
    danger: Color::Rgb(180, 35, 24),
    code: Color::Rgb(234, 230, 242),
};

fn palette(light: bool) -> Palette {
    if light { LIGHT } else { DARK }
}

/// How many colours the terminal shows.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Depth {
    Full,
    /// 256 colours: the Terminal app on older Macs, and anything that does not say it can do more.
    Table,
    /// NO_COLOR is set: the terminal's own colours only.
    Plain,
}

fn depth(var: impl Fn(&str) -> Option<String>) -> Depth {
    let set = |name: &str| var(name).filter(|value| !value.is_empty());
    if set("NO_COLOR").is_some() {
        Depth::Plain
    } else if set("COLORTERM").is_some_and(|value| value == "truecolor" || value == "24bit") || set("WT_SESSION").is_some() || cfg!(windows) {
        Depth::Full
    } else {
        Depth::Table
    }
}

/// Nearest entry of the 256 colour table: the 6x6x6 cube, or the grey ramp when that is closer.
fn table_color(r: u8, g: u8, b: u8) -> Color {
    const STEPS: [i32; 6] = [0, 95, 135, 175, 215, 255];
    let near = |value: u8| (0..6).min_by_key(|&i| (STEPS[i] - value as i32).abs()).unwrap_or(0);
    let off = |x: i32, y: i32, z: i32| (x - r as i32).pow(2) + (y - g as i32).pow(2) + (z - b as i32).pow(2);
    let (x, y, z) = (near(r), near(g), near(b));
    let grey = ((r as i32 + g as i32 + b as i32) / 3 - 3).clamp(0, 239) / 10;
    let level = 8 + grey * 10;
    if off(level, level, level) < off(STEPS[x], STEPS[y], STEPS[z]) {
        Color::Indexed(232 + grey as u8)
    } else {
        Color::Indexed((16 + 36 * x + 6 * y + z) as u8)
    }
}

/// Fits a finished frame to the terminal, so no drawing code has to think about it.
fn adapt(buffer: &mut Buffer, depth: Depth, p: Palette) {
    if depth == Depth::Full {
        return;
    }
    for cell in &mut buffer.content {
        if depth == Depth::Plain {
            if cell.bg == p.accent {
                cell.modifier.insert(Modifier::REVERSED);
            }
            (cell.fg, cell.bg) = (Color::Reset, Color::Reset);
            continue;
        }
        for color in [&mut cell.fg, &mut cell.bg] {
            if let Color::Rgb(r, g, b) = *color {
                *color = table_color(r, g, b);
            }
        }
    }
}

const WIPE_MS: u64 = 420;
const COLLAPSE_MS: u64 = 240;
const TOAST_MS: u64 = 4000;
const CHECK_MS: u64 = 360;
const TICK_MS: u64 = 800;

/// Transcript entries kept in memory.
const LINES_KEPT: usize = 400;
/// Tool output shown per entry, in characters, before and after Ctrl+O.
const OUTPUT_CLIP: usize = 160;
const OUTPUT_CLIP_EXPANDED: usize = 2000;
/// Separates a tool line's head from its raw output, so the output can be clipped at render time.
const OUTPUT_SEP: char = '\u{1f}';
const COMPOSER_MAX_ROWS: usize = 8;
const APPROVAL_MAX_ROWS: usize = 6;
const PAGE_ROWS: usize = 8;
/// The side panel appears when the terminal is at least this wide.
const SIDE_FROM: u16 = 112;
const SIDE_WIDTH: u16 = 36;
const MENU_ROWS: usize = 8;
const REVEAL_MS: u64 = 520;
const HOME_WIDTH: u16 = 78;
/// The largest a list gets.
const PICKER_ROWS: u16 = 18;
const PICKER_WIDTH: u16 = 96;

struct Toast {
    text: String,
    danger: bool,
    born: Instant,
    closing: Option<Instant>,
}

/// Motion and skin state for the TUI. Every effect is time based and stops by itself.
struct Fx {
    light: bool,
    reduced: bool,
    wipe: Option<Instant>,
    status_shown: String,
    status_at: Instant,
    cost_from: f64,
    cost_to: f64,
    cost_at: Instant,
    settled_at: Option<Instant>,
    toasts: Vec<Toast>,
}

impl Default for Fx {
    fn default() -> Self {
        let now = Instant::now();
        Self {
            light: false,
            reduced: std::env::var("INFAIX_REDUCED_MOTION").is_ok_and(|value| value == "1"),
            wipe: None,
            status_shown: String::new(),
            status_at: now,
            cost_from: 0.0,
            cost_to: 0.0,
            cost_at: now,
            settled_at: None,
            toasts: Vec::new(),
        }
    }
}

impl Fx {
    fn progress(&self, start: Instant, ms: u64) -> f32 {
        if self.reduced || ms == 0 {
            return 1.0;
        }
        (start.elapsed().as_secs_f32() * 1000.0 / ms as f32).clamp(0.0, 1.0)
    }

    fn toast(&mut self, text: impl Into<String>, danger: bool) {
        self.toasts.push(Toast { text: clean(&text.into()), danger, born: Instant::now(), closing: None });
        if self.toasts.len() > 4 {
            self.toasts.remove(0);
        }
    }

    fn cost(&self) -> f64 {
        let t = ease_out(self.progress(self.cost_at, TICK_MS)) as f64;
        self.cost_from + (self.cost_to - self.cost_from) * t
    }

    fn set_cost(&mut self, value: f64) {
        self.cost_from = self.cost();
        self.cost_to = value;
        self.cost_at = Instant::now();
    }

    /// Housekeeping before each frame: notice status changes, finish the wipe, retire toasts.
    fn step(&mut self, status: &str) {
        if status != self.status_shown {
            self.status_shown = status.to_string();
            self.status_at = Instant::now();
        }
        if let Some(start) = self.wipe {
            if self.progress(start, WIPE_MS) >= 1.0 {
                self.light = !self.light;
                self.wipe = None;
            }
        }
        let now = Instant::now();
        for toast in &mut self.toasts {
            if toast.closing.is_none() && now.duration_since(toast.born) > Duration::from_millis(TOAST_MS) {
                toast.closing = Some(now);
            }
        }
        let reduced = self.reduced;
        self.toasts.retain(|toast| {
            toast.closing.is_none_or(|at| !reduced && at.elapsed() < Duration::from_millis(COLLAPSE_MS))
        });
    }

    fn start_wipe(&mut self) {
        if self.reduced {
            self.light = !self.light;
        } else if self.wipe.is_none() {
            self.wipe = Some(Instant::now());
        }
    }
}

fn ease_out(t: f32) -> f32 {
    1.0 - (1.0 - t).powi(3)
}

fn ease_in_out(t: f32) -> f32 {
    if t < 0.5 { 4.0 * t * t * t } else { 1.0 - (-2.0 * t + 2.0).powi(3) / 2.0 }
}

/// Text decode: characters resolve left to right out of a short scramble.
fn decode(text: &str, start: Instant, reduced: bool) -> String {
    if reduced {
        return text.to_string();
    }
    const GLYPHS: [char; 10] = ['#', '%', '&', '*', '+', '=', '/', '?', '~', ':'];
    let elapsed = start.elapsed().as_millis() as usize;
    text.chars()
        .enumerate()
        .map(|(index, ch)| {
            if ch.is_whitespace() || elapsed >= 40 + index * 18 {
                ch
            } else {
                GLYPHS[(index * 7 + elapsed / 40) % GLYPHS.len()]
            }
        })
        .collect()
}

const MODES: [&str; 3] = ["default", "accept-edits", "plan"];
const MODE_HELP: [(&str, &str); 3] = [("default", "edits and commands wait for your OK"), ("accept-edits", "edits files without asking, commands still ask"), ("plan", "reads and plans, changes nothing")];
const SLASH: [(&str, &str); 35] = [
    ("/help", "this list"),
    ("/new", "start a new session"),
    ("/sessions", "pick another session"),
    ("/open", "switch session: /open <id>"),
    ("/resume", "same as /sessions"),
    ("/fork", "fork current session"),
    ("/model", "choose the model that answers (Ctrl+N)"),
    ("/effort", "how long the model thinks before it answers (Ctrl+E)"),
    ("/mode", "what the agent may do without asking (Shift+Tab)"),
    ("/cost", "usage for this session"),
    ("/todos", "list todos"),
    ("/trust", "whether scripts and tools of this folder may run"),
    ("/compact", "compact history"),
    ("/rewind", "rewind: /rewind <n> [code|conversation|both]"),
    ("/abort", "stop the active run"),
    ("/takeback", "take back your last message that the agent has not read yet"),
    ("/trace", "what ran, how long it took, who allowed it, what it cost"),
    ("/doctor", "run diagnostics"),
    ("/clear", "clear the transcript"),
    ("/theme", "switch dark and light (Ctrl+T)"),
    ("/skills", "pick skills that go with every message"),
    ("/skill", "pin or unpin one skill by its name"),
    ("/use", "require a skill for one task: /use <skill> <task>"),
    ("/loop", "mission loop until done: /loop [--check <cmd> ;] <goal>"),
    ("/missions", "list mission loops"),
    ("/stop", "stop a mission loop: /stop <id prefix>"),
    ("/build", "build this project and list the errors"),
    ("/test", "run this project's tests"),
    ("/run", "run one of this project's scripts: /run <script>, or /run stop"),
    ("/update", "InfaixCode itself, your models, or your extensions"),
    ("/memory", "what the agent remembers for this folder; /memory add <text> saves a note"),
    ("/jobs", "commands running in the background in this chat; pick one to stop it"),
    ("/mouse", "clicks on or off. Off lets the terminal select text"),
    ("/quit", "leave the TUI; engine keeps running"),
    ("/exit", "same as /quit"),
];

/// Commands whose values are listed once they are chosen.
const WITH_VALUES: [&str; 12] = ["/model", "/effort", "/mode", "/skill", "/use", "/open", "/trust", "/run", "/update", "/mouse", "/memory", "/jobs"];

/// These open a list when they stand alone, so Enter runs them at once.
const OPENS_LIST: [&str; 10] = ["/model", "/effort", "/mode", "/skill", "/open", "/trust", "/update", "/mouse", "/memory", "/jobs"];

/// Take words. The others stand alone: "/build the login page" is a wish for the agent, not the command.
const TAKES: [&str; 17] = ["/use", "/update", "/mouse", "/open", "/model", "/effort", "/mode", "/trust", "/compact", "/rewind", "/skills", "/skill", "/loop", "/stop", "/run", "/memory", "/jobs"];
/// A tool approval waiting for y or n.
struct Approval {
    id: String,
    tool: String,
    command: String,
    path: String,
    url: String,
    change: String,
    reason: String,
    /// First row on screen, and whether the last row has been on screen. Yes only counts after that.
    scroll: std::cell::Cell<usize>,
    read: std::cell::Cell<bool>,
    since: Instant,
    /// A decision is on its way to the engine; keys are ignored until it lands or fails.
    busy: bool,
}

/// Engine calls the UI thread must not wait on. The worker thread runs them in order.
enum Job {
    Send { path: String, text: String, body: Value },
    Abort { path: String },
    Decide { path: String, id: String, approved: bool },
    Changes { session: String },
    /// A message for the agent while it works.
    Steer { path: String, text: String },
    /// What the command menu offers after "/model", "/skill" and "/open".
    Lists { project: String },
    /// Runs a script of the project and waits for its end.
    Script { project: String, wanted: String },
    /// Something slow that must not hold up the others. It gets a client that waits longer.
    Aside(Box<dyn FnOnce(&Client) -> Outcome + Send>),
}

/// The job that reads what the agent remembers for a folder. `open` shows the list when it comes back.
fn memory_job(project: String, open: bool) -> Job {
    Job::Aside(Box::new(move |client| Outcome::Memory { result: notes::fetch_memory(client, &project), open }))
}

/// Names and explanations for the command menu.
#[derive(Default)]
struct Lists {
    models: Vec<ModelRow>,
    skills: Vec<(String, String)>,
    sessions: Vec<(String, String)>,
    tasks: Vec<(String, String)>,
}

/// What a click on a place does.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Hit {
    /// A row of the open list.
    Pick(usize),
    /// A row of the command menu.
    Menu(usize),
    Open(Kind),
    /// Inside a list, but on none of its rows.
    Nothing,
}

/// Result of a `Job`, read by the event loop.
enum Outcome {
    Sent { text: String, result: Result<Value, String> },
    Aborted(Result<Value, String>),
    Decided { id: String, approved: bool, result: Result<Value, String> },
    Changed { session: String, result: Result<Value, String> },
    Steered { text: String, result: Result<Value, String> },
    Listed(Lists),
    Ran(Result<Value, String>),
    Looked(Result<Found, String>),
    /// Lines to show, and whether the lists have to be read again.
    Said(Result<Vec<String>, String>, bool),
    Extensions(Result<(Vec<(String, String)>, Vec<String>), String>),
    Extension { id: String, result: Result<(String, Vec<String>), String> },
    /// What the agent remembers for the folder. `open` is set when the user asked for the list.
    Memory { result: Result<notes::Memory, String>, open: bool },
    /// The background commands of a chat. Shown only while that chat is still open.
    Jobs { session: String, result: Result<Vec<notes::Job>, String> },
}

struct App {
    /// Commands the engine offers: yours, the project's, and the built-in ECC ones ("/ecc:plan").
    commands: Vec<(String, String)>,
    lists: Lists,
    /// Leave the screen and update.
    update: bool,
    project: String,
    session_id: String,
    model: String,
    mode: String,
    ctx: Option<u32>,
    cost_usd: f64,
    status: String,
    lines: Vec<String>,
    /// The last line is an answer still being written.
    live: bool,
    todos: Vec<String>,
    input: String,
    cursor: usize,
    history: Vec<String>,
    history_idx: Option<usize>,
    running: bool,
    pending_approval: Option<Approval>,
    /// Requests behind the one on screen: subagents can ask at the same time.
    waiting_approvals: Vec<Approval>,
    /// Messages the agent has not read yet, by id.
    unread: Vec<(String, String)>,
    quit_armed: Option<Instant>,
    /// Rows scrolled up from the bottom of the transcript.
    scroll: usize,
    /// Transcript lines that arrived while scrolled up.
    new_lines: usize,
    expand_tools: bool,
    picker: Option<Picker>,
    /// What the job on screen does and uses.
    activity: Activity,
    /// Places of the last frame that take a click.
    hits: std::cell::RefCell<Vec<(Rect, Hit)>>,
    mouse: bool,
    first_prompt: Option<String>,
    fx: Fx,
    /// Skill ids pinned to every message (at most four).
    skills: Vec<String>,
    /// Ids of the notes and skills that wait for an answer, as last read. None until the first read.
    suggestions: Option<Vec<String>>,
    /// The notes and skills as last read, to show all of one before the question about it.
    memory: notes::Memory,
    jobs: Sender<Job>,
    quit: bool,
    /// The chosen row of the command menu.
    menu_idx: usize,
    title: String,
    /// Files this session changed, with a mark for new and removed ones.
    changed: Vec<(char, String)>,
    /// Tool calls still running: call id and the transcript line that announced it.
    calls: Vec<(String, String)>,
    run_at: Option<Instant>,
    opened: Instant,
    depth: Depth,
    /// Transcript width and height in the last frame, used by key handling.
    view_w: usize,
    view_h: usize,
}

struct TerminalGuard;

impl Drop for TerminalGuard {
    fn drop(&mut self) {
        let _ = stdout().execute(DisableMouseCapture);
        let _ = disable_raw_mode();
        let _ = stdout().execute(LeaveAlternateScreen);
    }
}

pub fn accept_key(kind: KeyEventKind) -> bool {
    !matches!(kind, KeyEventKind::Release)
}

const EMPTY_HINT: &str = "No messages yet. Enter sends. Esc stops. y or n answers an approval. /help lists commands.";

pub fn run_tui(client: &Client, args: &CliArgs) -> Result<i32, String> {
    let project = args
        .project
        .clone()
        .unwrap_or_else(|| std::env::current_dir().map(|p| p.to_string_lossy().into_owned()).unwrap_or_else(|_| ".".into()));
    let settings = client.get("/v1/settings")?;
    let (jobs, results) = spawn_worker(client.discovery.clone());
    let mut app = App {
        commands: Vec::new(),
        lists: Lists::default(),
        update: false,
        project: project.clone(),
        session_id: String::new(),
        model: args
            .model
            .clone()
            .or_else(|| settings.get("model").and_then(Value::as_str).map(str::to_string))
            .unwrap_or_else(|| "echo/echo".into()),
        mode: args
            .permission_mode
            .clone()
            .or_else(|| settings.get("mode").and_then(Value::as_str).map(str::to_string))
            .unwrap_or_else(|| "default".into()),
        ctx: None,
        cost_usd: 0.0,
        status: "idle".into(),
        lines: vec![EMPTY_HINT.into()],
        live: false,
        todos: Vec::new(),
        input: String::new(),
        cursor: 0,
        history: load_history(),
        history_idx: None,
        running: false,
        pending_approval: None,
        waiting_approvals: Vec::new(),
        unread: Vec::new(),
        quit_armed: None,
        scroll: 0,
        new_lines: 0,
        expand_tools: false,
        picker: None,
        activity: Activity::default(),
        hits: Default::default(),
        mouse: std::env::var("INFAIX_MOUSE").map_or(true, |value| value != "0"),
        first_prompt: args.prompt.as_ref().map(|text| text.trim().to_string()).filter(|text| !text.is_empty()),
        fx: Fx::default(),
        skills: args.skills.clone(),
        suggestions: None,
        memory: notes::Memory::default(),
        jobs,
        quit: false,
        menu_idx: 0,
        title: String::new(),
        changed: Vec::new(),
        calls: Vec::new(),
        run_at: None,
        opened: Instant::now(),
        depth: depth(|name| std::env::var(name).ok()),
        view_w: 0,
        view_h: 0,
    };

    // The list only adds commands. Without it everything else still works.
    if let Ok(Value::Array(rows)) = client.get(&format!("/v1/commands?projectRoot={}", urlencode(&project))) {
        app.commands = rows
            .iter()
            .filter(|row| row.get("source").and_then(Value::as_str) != Some("builtin"))
            .map(|row| (json_str(row, "name"), json_str(row, "description")))
            .collect();
    }

    let _ = app.jobs.send(Job::Lists { project: project.clone() });
    // Only remembers what waits now, so that a suggestion that comes later is the one that is new.
    let _ = app.jobs.send(memory_job(project.clone(), false));

    let last_id = if args.resume_pick {
        // Nothing of other chats: only what happens from here on, and none of it without a chat.
        app.picker = Some(session_picker(client, "")?);
        app.lines.push("Pick a session, or press Esc and type /new.".into());
        Some("now".into())
    } else {
        let session = open_session(client, args, &project)?;
        load_session(client, &mut app, &json_str(&session, "id"))?
    };

    let (tx, rx) = mpsc::channel();
    spawn_sse(client.discovery.port, client.discovery.token.clone(), last_id, tx);
    if !args.resume_pick {
        if let Some(prompt) = app.first_prompt.take() {
            // A first prompt that is a slash command runs as one: infaix "/loop make the tests pass".
            if !(prompt.starts_with('/') && handle_slash(client, &mut app, &prompt)?) {
                send_prompt(&mut app, &prompt);
            }
        }
    }

    enable_raw_mode().map_err(|err| err.to_string())?;
    let _guard = TerminalGuard;
    stdout().execute(EnterAlternateScreen).map_err(|err| err.to_string())?;
    if app.mouse {
        // Without it everything still works from the keyboard.
        let _ = stdout().execute(EnableMouseCapture);
    }
    let mut terminal = Terminal::new(ratatui::backend::CrosstermBackend::new(stdout())).map_err(|err| err.to_string())?;
    event_loop(&mut terminal, client, &mut app, rx, results)?;
    if app.update {
        drop(terminal);
        drop(_guard);
        return Ok(update::run_update(&["--yes".to_string()]));
    }
    Ok(0)
}

/// Starts the thread that runs engine calls for abort, sending and approval decisions.
/// The UI thread queues a `Job` and reads the `Outcome` later, so it never waits on the engine.
fn spawn_worker(discovery: Discovery) -> (Sender<Job>, Receiver<Outcome>) {
    let (job_tx, job_rx) = mpsc::channel::<Job>();
    let (out_tx, out_rx) = mpsc::channel::<Outcome>();
    thread::spawn(move || {
        let client = Client::new(discovery.clone());
        for job in job_rx {
            let outcome = match job {
                Job::Send { path, text, body } => Outcome::Sent { text, result: client.post_once(&path, body) },
                Job::Abort { path } => Outcome::Aborted(client.post_empty(&path)),
                Job::Decide { path, id, approved } => Outcome::Decided {
                    id,
                    approved,
                    result: client.post(&path, json!({ "approved": approved })),
                },
                Job::Steer { path, text } => Outcome::Steered { result: client.post_once(&path, json!({ "text": text })), text },
                Job::Lists { project } => Outcome::Listed(read_lists(&client, &project)),
                Job::Script { project, wanted } => {
                    // On its own thread: a build takes long, and Esc must still work.
                    let (client, done) = (Client::new(discovery.clone()), out_tx.clone());
                    thread::spawn(move || done.send(Outcome::Ran(run_script(&client, &project, &wanted))));
                    continue;
                }
                Job::Aside(work) => {
                    let (discovery, done) = (discovery.clone(), out_tx.clone());
                    thread::spawn(move || done.send(work(&Client::patient(discovery))));
                    continue;
                }
                Job::Changes { session } => Outcome::Changed { result: client.get(&format!("/v1/sessions/{session}/changes")), session },
            };
            if out_tx.send(outcome).is_err() {
                break;
            }
        }
    });
    (job_tx, out_rx)
}

fn read_lists(client: &Client, project: &str) -> Lists {
    let root = urlencode(project);
    let rows = |path: String, key: &str| -> Vec<Value> {
        let body = client.get(&path).unwrap_or(Value::Null);
        let list = if key.is_empty() { &body } else { &body[key] };
        list.as_array().cloned().unwrap_or_default()
    };
    let words = |row: &Value, key: &str| clean(&json_str(row, key));
    Lists {
        models: models::read(client).unwrap_or_default(),
        skills: rows(format!("/v1/skills?root={root}"), "").iter().map(|row| (words(row, "id"), words(row, "description"))).collect(),
        sessions: list_sessions(client).unwrap_or_default().into_iter().map(|(id, _, title)| (id, clean(&title))).collect(),
        tasks: rows(format!("/v1/tasks?root={root}"), "tasks").iter().map(|row| (words(row, "name"), words(row, "command"))).collect(),
    }
}

/// Starts a script through the engine and waits. `wanted` is a kind ("build", "test") or a script's name.
fn run_script(client: &Client, project: &str, wanted: &str) -> Result<Value, String> {
    let root = urlencode(project);
    let body = client.get(&format!("/v1/tasks?root={root}"))?;
    let tasks = body["tasks"].as_array().cloned().unwrap_or_default();
    let found = tasks.iter().find(|row| json_str(row, "name") == wanted).or_else(|| tasks.iter().find(|row| json_str(row, "kind") == wanted));
    let Some(task) = found else {
        return Err(format!("nothing here to {wanted}. If this folder is not trusted yet: /trust on"));
    };
    let mut body = client.post_once("/v1/build", json!({ "root": project, "command": json_str(task, "command") }))?;
    let mut misses = 0;
    while body["build"]["running"].as_bool() == Some(true) {
        thread::sleep(Duration::from_millis(700));
        match client.get(&format!("/v1/build?root={root}")) {
            Ok(next) => (body, misses) = (next, 0),
            Err(err) if misses > 5 => return Err(err),
            Err(_) => misses += 1,
        }
    }
    Ok(body["build"].clone())
}

fn script_lines(build: &Value) -> Vec<String> {
    let command = clean(&json_str(build, "command"));
    if build["exit"].as_i64() == Some(0) {
        return vec![format!("  ok    {command}")];
    }
    let mut lines = vec![format!("  fail  {command} {}", build["exit"].as_i64().map_or("was stopped".into(), |exit| format!("ended with code {exit}")))];
    let problems = build["problems"].as_array().cloned().unwrap_or_default();
    lines.extend(problems.iter().take(12).map(|row| format!("        {}:{}  {}", clean(&json_str(row, "file")), row["line"], clean(&json_str(row, "text")))));
    if problems.len() > 12 {
        lines.push(format!("        and {} more", problems.len() - 12));
    }
    if problems.is_empty() {
        let output = json_str(build, "output");
        let rows: Vec<&str> = output.lines().filter(|line| !line.trim().is_empty()).collect();
        lines.extend(rows[rows.len().saturating_sub(12)..].iter().map(|line| format!("        {}", clean(line))));
    }
    lines
}

fn queue(app: &mut App, job: Job) {
    if app.jobs.send(job).is_err() {
        app.running = false;
        app.status = "error".into();
        app.lines.push("  fail  engine worker stopped; restart infaix".into());
        app.fx.toast("engine worker stopped", true);
    }
}

fn event_loop(
    terminal: &mut Terminal<ratatui::backend::CrosstermBackend<Stdout>>,
    client: &Client,
    app: &mut App,
    rx: Receiver<Value>,
    results: Receiver<Outcome>,
) -> Result<(), String> {
    'screen: loop {
        let size = terminal.size().map_err(|err| err.to_string())?;
        let area = Rect::new(0, 0, size.width, size.height);
        let geo = regions(area, app);
        app.view_w = geo.transcript.width.saturating_sub(2) as usize;
        app.view_h = geo.transcript.height as usize;
        let rows_before = transcript_row_count(app, app.view_w);
        let lines_before = app.lines.len();

        while let Ok(event) = rx.try_recv() {
            if let Some(id) = event.get("sessionId").and_then(Value::as_str) {
                if app.session_id.is_empty() {
                    continue;
                }
                if id != app.session_id {
                    app.activity.hear_agent(id, event["type"].as_str().unwrap_or(""), &event["payload"]);
                    continue;
                }
            }
            apply_event(app, &event);
        }
        while let Ok(outcome) = results.try_recv() {
            apply_outcome(app, outcome);
        }

        // A moving mouse reports every step, so all that is waiting is taken before the next frame.
        let mut wait = Duration::from_millis(50);
        let started = Instant::now();
        while started.elapsed() < Duration::from_millis(80) && event::poll(wait).map_err(|err| err.to_string())? {
            wait = Duration::ZERO;
            let done = match event::read().map_err(|err| err.to_string())? {
                Event::Key(key) if accept_key(key.kind) => handle_key(client, app, key),
                Event::Mouse(mouse) => {
                    // A second click in the same moment would land on what the first one changed.
                    let pressed = matches!(mouse.kind, MouseEventKind::Down(_));
                    let done = handle_mouse(client, app, mouse);
                    if pressed && matches!(done, Ok(false)) {
                        break;
                    }
                    done
                }
                _ => Ok(false),
            };
            match done {
                Ok(true) => break 'screen,
                Ok(false) => {}
                Err(err) => {
                    app.lines.push(format!("  fail  {err}"));
                    app.status = "error".into();
                    app.fx.toast(err, true);
                }
            }
        }

        // Keep the reader's place: rows added below the view push it further from the bottom.
        let rows_after = transcript_row_count(app, app.view_w);
        if app.scroll > 0 {
            let added = rows_after as i64 - rows_before as i64;
            app.scroll = (app.scroll as i64 + added).max(0) as usize;
            app.new_lines += app.lines.len().saturating_sub(lines_before);
        }
        trim_lines(app);
        let total = transcript_row_count(app, app.view_w);
        app.scroll = text::scroll_clamp(app.scroll, total, app.view_h);
        if app.scroll == 0 {
            app.new_lines = 0;
        }

        let status = app.status.clone();
        app.fx.step(&status);
        terminal
            .draw(|frame| {
                draw(frame, app);
                adapt(frame.buffer_mut(), app.depth, palette(app.fx.light));
            })
            .map_err(|err| err.to_string())?;
    }
    Ok(())
}

/// Before what is typed there now, never over it.
fn give_back(app: &mut App, text: &str) {
    app.input = if app.input.trim().is_empty() { text.to_string() } else { format!("{text}\n{}", app.input) };
    app.cursor = app.input.len();
}

fn changed_file(row: &Value) -> (char, String) {
    let was = row["existedBefore"].as_bool().unwrap_or(true);
    let is = row["existsAfter"].as_bool().unwrap_or(true);
    (if !was { '+' } else if !is { '-' } else { '~' }, clean(&json_str(row, "path")))
}

/// Text from outside on one line, without characters that could move the cursor.
pub fn clean(text: &str) -> String {
    text.chars().map(|ch| if ch.is_control() { ' ' } else { ch }).collect()
}

/// Nothing said yet: the start screen shows instead of an empty transcript.
fn at_home(app: &App) -> bool {
    app.pending_approval.is_none() && !app.running && app.lines.iter().all(|line| line == EMPTY_HINT)
}

fn trim_lines(app: &mut App) {
    if app.lines.len() > LINES_KEPT {
        let extra = app.lines.len() - LINES_KEPT;
        app.lines.drain(0..extra);
    }
}

fn keep_open_approvals(app: &mut App, open: &[String]) {
    let shown = app.pending_approval.take().into_iter();
    let mut still: Vec<Approval> = shown.chain(std::mem::take(&mut app.waiting_approvals)).filter(|approval| open.contains(&approval.id)).collect();
    if !still.is_empty() {
        app.pending_approval = Some(still.remove(0));
    } else if app.status == "approval" {
        app.status = "idle".into();
    }
    app.waiting_approvals = still;
}

/// Takes one request away and brings up the next. True when it was still open.
fn close_approval(app: &mut App, id: &str) -> bool {
    let before = app.waiting_approvals.len();
    app.waiting_approvals.retain(|approval| approval.id != id);
    if app.pending_approval.as_ref().is_none_or(|approval| approval.id != id) {
        return app.waiting_approvals.len() < before;
    }
    app.pending_approval = None;
    if !app.waiting_approvals.is_empty() {
        let mut next = app.waiting_approvals.remove(0);
        next.since = Instant::now();
        app.pending_approval = Some(next);
    }
    true
}

fn apply_outcome(app: &mut App, outcome: Outcome) {
    match outcome {
        Outcome::Sent { text, result: Err(err) } => {
            app.running = false;
            app.status = "error".into();
            app.lines.push(format!("  fail  message not sent: {err}"));
            if app.input.is_empty() {
                app.input = text;
                app.cursor = app.input.len();
            }
            app.fx.toast(format!("message not sent: {err}"), true);
        }
        Outcome::Sent { result: Ok(_), .. } => {}
        Outcome::Aborted(Err(err)) => {
            app.status = if app.running { "running".into() } else { "idle".into() };
            app.lines.push(format!("  fail  stop not sent: {err}"));
            app.fx.toast(format!("stop not sent: {err}"), true);
        }
        Outcome::Aborted(Ok(_)) => {}
        Outcome::Steered { text, result: Err(err) } => {
            if err.contains("not working any more") {
                (app.running, app.status) = (false, "idle".into());
            }
            app.lines.push(format!("  fail  message not sent: {}", clean(&err)));
            give_back(app, &text);
        }
        Outcome::Steered { result: Ok(_), .. } => {}
        Outcome::Listed(lists) => app.lists = lists,
        Outcome::Ran(Ok(build)) => app.lines.extend(script_lines(&build)),
        Outcome::Ran(Err(err)) => app.lines.push(format!("  fail  {}", clean(&err))),
        Outcome::Looked(Err(err)) => app.lines.push(format!("  fail  {}", clean(&err))),
        Outcome::Looked(Ok(found)) => {
            app.lines.extend(found.lines("/update install gets it."));
            if found.available {
                ask(app, &format!("Install InfaixCode {}?", found.latest), "update", "Install it", "Leaves this screen. Your chats, settings and keys stay");
            }
        }
        Outcome::Said(Err(err), _) => app.lines.push(format!("  fail  {}", clean(&err))),
        Outcome::Said(Ok(lines), read) => {
            app.lines.extend(lines);
            if read {
                let _ = app.jobs.send(Job::Lists { project: app.project.clone() });
            }
        }
        Outcome::Extensions(Err(err)) => app.lines.push(format!("  fail  {}", clean(&err))),
        Outcome::Extensions(Ok((new, lines))) => {
            app.lines.extend(new.iter().map(|(id, _)| format!("{id} has a newer version. /update skills {id}")));
            app.lines.extend(lines);
        }
        Outcome::Memory { result: Err(err), open } => {
            // The background read is quiet: the next change of the notes brings it again.
            if open {
                app.lines.push(format!("  fail  {}", clean(&err)));
            }
        }
        Outcome::Memory { result: Ok(memory), open } => {
            let ids = notes::waiting_ids(&memory);
            // Only a suggestion that was not on the last read is news.
            if !open && app.suggestions.as_ref().is_some_and(|before| notes::any_new(&ids, before)) {
                app.lines.push(notes::WANTS_MEMORY.into());
            }
            app.suggestions = Some(ids);
            if open {
                show_memory(app, &memory);
            }
            app.memory = memory;
        }
        Outcome::Jobs { session, result } if session == app.session_id => match result {
            Ok(jobs) if jobs.is_empty() => app.lines.push(notes::NO_JOBS.into()),
            Ok(jobs) => app.picker = Some(Picker::new(Kind::Command, "Background commands of this chat", notes::job_rows(&jobs))),
            Err(err) => app.lines.push(format!("  fail  {}", clean(&err))),
        },
        Outcome::Jobs { .. } => {}
        Outcome::Extension { result: Err(err), .. } => app.lines.push(format!("  fail  {}", clean(&err))),
        Outcome::Extension { id, result: Ok((commit, lines)) } => {
            app.lines.extend(lines);
            ask(app, &format!("Install this version of {id}?"), &format!("extension {id} {commit}"), "Install it", "It adds text only, and runs no programs of its own");
        }
        // The list is a help, not the work: when it fails, the last one stays.
        Outcome::Changed { session, result } => {
            if let (true, Ok(value)) = (session == app.session_id, result) {
                app.changed = value["files"].as_array().into_iter().flatten().map(changed_file).collect();
            }
        }
        Outcome::Decided { id, approved, result: Ok(_) } => {
            close_approval(app, &id);
            app.lines.push(if approved { "approval: allowed".into() } else { "approval: denied".into() });
        }
        Outcome::Decided { id, result: Err(err), .. } if err.contains("no longer waiting") => {
            close_approval(app, &id);
            app.lines.push(format!("approval: {err}"));
        }
        Outcome::Decided { id, result: Err(err), .. } => {
            // The approval stays on screen so the user can answer again.
            if let Some(approval) = app.pending_approval.as_mut().filter(|approval| approval.id == id) {
                approval.busy = false;
            }
            app.lines.push(format!("  fail  approval not sent, still waiting: {err}"));
            app.fx.toast(format!("approval not sent: {err}"), true);
        }
    }
}

fn handle_key(client: &Client, app: &mut App, key: KeyEvent) -> Result<bool, String> {
    if key.modifiers.contains(KeyModifiers::CONTROL) && matches!(key.code, KeyCode::Char('c') | KeyCode::Char('d')) {
        if key.code == KeyCode::Char('d')
            || app.quit_armed.is_some_and(|at| at.elapsed() < Duration::from_secs(2))
        {
            return Ok(true);
        }
        app.quit_armed = Some(Instant::now());
        app.status = "press Ctrl+C again to exit".into();
        return Ok(false);
    }
    if app.picker.is_some() {
        return handle_picker(client, app, key);
    }
    if app.pending_approval.is_some() {
        handle_approval_key(app, key);
        return Ok(false);
    }
    match key.code {
        KeyCode::Esc => {
            if !slash_menu(app).is_empty() {
                app.input.clear();
                app.cursor = 0;
                app.menu_idx = 0;
            } else if app.running {
                app.status = "stopping".into();
                queue(app, Job::Abort { path: format!("/v1/sessions/{}/abort", app.session_id) });
            }
        }
        KeyCode::Enter if key.modifiers.contains(KeyModifiers::SHIFT) => insert_char(app, '\n'),
        KeyCode::Enter => {
            // Enter on a menu row that is not typed out yet takes the row. It runs at once unless it needs more words.
            if let Some((cmd, help)) = menu_choice(app).filter(|(cmd, _)| *cmd != app.input) {
                let value = cmd.contains(' ');
                // "/use ponytail" still needs the task, and so do "/memory add" (the note) and "/jobs stop" (the id).
                let more = cmd.starts_with("/use ") || matches!(cmd.as_str(), "/memory add" | "/jobs stop") || !value && !OPENS_LIST.contains(&cmd.as_str()) && (!SLASH.iter().any(|(own, _)| *own == cmd) || help.contains('<') || WITH_VALUES.contains(&cmd.as_str()));
                app.input = if more { format!("{cmd} ") } else { cmd };
                app.cursor = app.input.len();
                app.menu_idx = 0;
                if more {
                    return Ok(false);
                }
            }
            app.menu_idx = 0;
            let text = app.input.trim().to_string();
            app.input.clear();
            app.cursor = 0;
            app.history_idx = None;
            if text.is_empty() {
                return Ok(false);
            }
            remember(app, &text);
            if handle_slash(client, app, &text)? {
                return Ok(app.quit);
            }
            send_prompt(app, &text);
        }
        KeyCode::Tab => {
            if let Some((cmd, _)) = menu_choice(app) {
                // Its values are listed next.
                app.input = if WITH_VALUES.contains(&cmd.as_str()) { format!("{cmd} ") } else { cmd };
                app.cursor = app.input.len();
                app.menu_idx = 0;
            }
        }
        KeyCode::Backspace => {
            let prev = prev_boundary(&app.input, app.cursor);
            app.input.replace_range(prev..app.cursor, "");
            app.cursor = prev;
        }
        KeyCode::Delete => {
            let next = next_boundary(&app.input, app.cursor);
            app.input.replace_range(app.cursor..next, "");
        }
        KeyCode::Left => app.cursor = prev_boundary(&app.input, app.cursor),
        KeyCode::Right => app.cursor = next_boundary(&app.input, app.cursor),
        KeyCode::Home if app.input.is_empty() => {
            let total = transcript_row_count(app, app.view_w);
            app.scroll = total.saturating_sub(app.view_h);
        }
        KeyCode::Home => app.cursor = 0,
        KeyCode::End if app.input.is_empty() => {
            app.scroll = 0;
            app.new_lines = 0;
        }
        KeyCode::End => app.cursor = app.input.len(),
        KeyCode::Up if app.history_idx.is_none() && !slash_menu(app).is_empty() => app.menu_idx = app.menu_idx.saturating_sub(1),
        KeyCode::Down if app.history_idx.is_none() && !slash_menu(app).is_empty() => {
            app.menu_idx = (app.menu_idx + 1).min(slash_menu(app).len() - 1);
        }
        KeyCode::Up => history_step(app, -1),
        KeyCode::Down => history_step(app, 1),
        KeyCode::PageUp => {
            let total = transcript_row_count(app, app.view_w);
            app.scroll = text::scroll_clamp(app.scroll.saturating_add(PAGE_ROWS), total, app.view_h);
        }
        KeyCode::PageDown => app.scroll = app.scroll.saturating_sub(PAGE_ROWS),
        KeyCode::BackTab => cycle_mode(client, app)?,
        KeyCode::Char('t') if key.modifiers.contains(KeyModifiers::CONTROL) => app.fx.start_wipe(),
        KeyCode::Char('p') if key.modifiers.contains(KeyModifiers::CONTROL) => {
            // Opens the command menu, and closes it again. A draft is never thrown away.
            if app.input == "/" {
                app.input.clear();
            } else if app.input.is_empty() {
                app.input.push('/');
            } else {
                app.fx.toast("Send or clear your message first, then Ctrl+P", false);
            }
            app.cursor = app.input.len();
            app.menu_idx = 0;
            app.history_idx = None;
        }
        KeyCode::Char('r') if key.modifiers.contains(KeyModifiers::CONTROL) => open_list(client, app, Kind::Sessions, "")?,
        KeyCode::Char('n') if key.modifiers.contains(KeyModifiers::CONTROL) => open_list(client, app, Kind::Models, "")?,
        KeyCode::Char('e') if key.modifiers.contains(KeyModifiers::CONTROL) => open_list(client, app, Kind::Effort, "")?,
        KeyCode::Char('o') if key.modifiers.contains(KeyModifiers::CONTROL) => {
            app.expand_tools = !app.expand_tools;
            app.lines.push(if app.expand_tools {
                "tool output: expanded".into()
            } else {
                "tool output: collapsed".into()
            });
        }
        KeyCode::Char('\\') if app.input.ends_with('\\') => {
            app.input.pop();
            app.cursor = app.input.len();
            insert_char(app, '\n');
        }
        KeyCode::Char(ch) if !key.modifiers.contains(KeyModifiers::CONTROL) => insert_char(app, ch),
        _ => {}
    }
    Ok(false)
}

fn handle_approval_key(app: &mut App, key: KeyEvent) {
    if let Some(approval) = &app.pending_approval {
        let at = approval.scroll.get();
        let to = match key.code {
            KeyCode::Up => Some(at.saturating_sub(1)),
            KeyCode::Down => Some(at.saturating_add(1)),
            KeyCode::PageUp => Some(at.saturating_sub(APPROVAL_MAX_ROWS - 1)),
            KeyCode::PageDown => Some(at.saturating_add(APPROVAL_MAX_ROWS - 1)),
            KeyCode::Home => Some(0),
            KeyCode::End => Some(usize::MAX),
            _ => None,
        };
        if let Some(to) = to {
            approval.scroll.set(to); // drawing clamps it
            return;
        }
    }
    // Ctrl+Y means something else in most programs.
    if key.modifiers.intersects(KeyModifiers::CONTROL | KeyModifiers::ALT) {
        return;
    }
    let approved = match key.code {
        KeyCode::Char('y') | KeyCode::Char('Y') => true,
        KeyCode::Char('n') | KeyCode::Char('N') | KeyCode::Esc => false,
        _ => return,
    };
    let Some(approval) = app.pending_approval.as_mut() else {
        return;
    };
    if approval.busy {
        return;
    }
    if approved && !approval.read.get() {
        app.status = "scroll down to read all of it, then press y".into();
        return;
    }
    // A held or early y was probably meant for the request before this one.
    if approved && approval.since.elapsed() < Duration::from_millis(600) {
        approval.since = Instant::now(); // so a key held down never gets there
        app.status = "new request: read it, then press y".into();
        return;
    }
    approval.busy = true;
    let job = Job::Decide {
        path: format!("/v1/approvals/{}/decide", approval.id),
        id: approval.id.clone(),
        approved,
    };
    queue(app, job);
}

fn handle_picker(client: &Client, app: &mut App, key: KeyEvent) -> Result<bool, String> {
    // A question is about the text above it, which can be longer than the screen.
    if app.picker.as_ref().is_some_and(|picker| picker.kind == Kind::Confirm) && matches!(key.code, KeyCode::PageUp | KeyCode::PageDown) {
        let total = transcript_row_count(app, app.view_w);
        let to = if key.code == KeyCode::PageUp { app.scroll.saturating_add(PAGE_ROWS) } else { app.scroll.saturating_sub(PAGE_ROWS) };
        app.scroll = text::scroll_clamp(to, total, app.view_h);
        return Ok(false);
    }
    let Some(picker) = app.picker.as_mut() else { return Ok(false) };
    let control = key.modifiers.contains(KeyModifiers::CONTROL);
    match key.code {
        KeyCode::Esc => {
            app.picker = None;
            if app.session_id.is_empty() {
                app.lines.push("No session is open. /sessions picks one, /new starts one.".into());
            }
        }
        KeyCode::Up => picker.step(-1),
        KeyCode::Down | KeyCode::Tab => picker.step(1),
        KeyCode::BackTab => picker.step(-1),
        KeyCode::PageUp => picker.step(-(PAGE_ROWS as isize)),
        KeyCode::PageDown => picker.step(PAGE_ROWS as isize),
        KeyCode::Home => picker.at = 0,
        KeyCode::End => picker.step(isize::MAX),
        KeyCode::Backspace => drop(picker.untyped()),
        KeyCode::Char('f') if control && picker.kind == Kind::Models => mark_favourite(client, app)?,
        KeyCode::Char(ch) if !control => picker.typed(ch),
        KeyCode::Enter => return pick(client, app),
        _ => {}
    }
    Ok(false)
}

/// Marks or unmarks the chosen model. The desktop app shows the same favourites.
fn mark_favourite(client: &Client, app: &mut App) -> Result<(), String> {
    let Some(picker) = app.picker.as_ref() else { return Ok(()) };
    let (filter, at) = (picker.filter.clone(), picker.at);
    let Some(row) = picker.chosen().filter(|row| row.value != models::AUTO).cloned() else { return Ok(()) };
    let mine = client.post("/v1/models/mine", if row.star { json!({ "remove": row.value }) } else { json!({ "add": row.value }) })?;
    app.lists.models = models::arrange(&client.get("/v1/models")?, &mine);
    let mut next = models::model_picker(&app.lists.models, &app.model);
    filter.chars().for_each(|ch| next.typed(ch));
    // Stay on the model, wherever it went.
    next.at = next.shown().iter().position(|&index| next.rows[index].value == row.value).unwrap_or(at);
    app.picker = Some(next);
    Ok(())
}

/// Does what the chosen row says. True ends the screen.
fn pick(client: &Client, app: &mut App) -> Result<bool, String> {
    let Some(picker) = app.picker.as_mut() else { return Ok(false) };
    let kind = picker.kind;
    let Some(row) = picker.chosen().cloned() else { return Ok(false) };
    if kind == Kind::Skills {
        // Stays open: people pin more than one.
        if let Some(at) = app.skills.iter().position(|skill| *skill == row.value) {
            app.skills.remove(at);
        } else if app.skills.len() >= 4 {
            app.fx.toast("Four skills at most. Unpin one first", true);
            return Ok(false);
        } else {
            app.skills.push(row.value.clone());
        }
        if let Some(shown) = picker.rows.iter_mut().find(|other| other.value == row.value) {
            shown.on = !row.on;
        }
        return Ok(false);
    }
    app.picker = None;
    match kind {
        Kind::Sessions => {
            load_session(client, app, &row.value)?;
            if let Some(prompt) = app.first_prompt.take() {
                send_prompt(app, &prompt);
            }
        }
        Kind::Models => choose_model(client, app, &row.value)?,
        Kind::Effort => choose_effort(client, app, &row.value)?,
        Kind::Mode => set_mode(client, app, &row.value)?,
        Kind::Command => {
            handle_slash(client, app, &row.value)?;
        }
        Kind::Confirm => return confirmed(client, app, &row.value),
        Kind::Skills => {}
    }
    Ok(app.quit)
}

/// The actions that `ask` asks about. Only a chosen row gets here, never something that was typed.
fn confirmed(client: &Client, app: &mut App, action: &str) -> Result<bool, String> {
    let words: Vec<&str> = action.split(' ').collect();
    match words[..] {
        // "Not now" carries no action: nothing to do.
        [""] => app.lines.push("Nothing was changed.".into()),
        ["memory", verb, id] => memory_answer(app, verb, id),
        ["jobs", "stop", id] => {
            let (session, id) = (app.session_id.clone(), id.to_string());
            queue(app, Job::Aside(Box::new(move |client| Outcome::Said(notes::stop_job(client, &session, &id), false))));
        }
        ["update"] if app.running => app.lines.push("The agent is still working. Let it finish or press Esc, then update.".into()),
        ["update"] => {
            app.update = true;
            app.quit = true;
        }
        ["rewind", at, scope] => rewind_cmd(client, app, &format!("{at} {scope} sure"))?,
        ["extension", id, commit] => {
            let (id, commit) = (id.to_string(), commit.to_string());
            queue(app, Job::Aside(Box::new(move |client| Outcome::Said(models::install_extension(client, &id, &commit).map(|line| vec![line]), true))));
        }
        _ => app.lines.push("  fail  Nothing was changed: this version has a name InfaixCode cannot read.".into()),
    }
    Ok(app.quit)
}

fn handle_mouse(client: &Client, app: &mut App, mouse: MouseEvent) -> Result<bool, String> {
    let rows: isize = match mouse.kind {
        MouseEventKind::ScrollUp => -1,
        MouseEventKind::ScrollDown => 1,
        MouseEventKind::Down(MouseButton::Left) => {
            let at = Position::new(mouse.column, mouse.row);
            let hit = app.hits.borrow().iter().rev().find(|(place, _)| place.contains(at)).map(|(_, hit)| *hit);
            return click(client, app, hit);
        }
        _ => return Ok(false),
    };
    if let Some(picker) = app.picker.as_mut().filter(|picker| picker.kind != Kind::Confirm) {
        picker.step(rows);
    } else if let Some(approval) = &app.pending_approval {
        approval.scroll.set(approval.scroll.get().saturating_add_signed(rows));
    } else {
        let total = transcript_row_count(app, app.view_w);
        app.scroll = text::scroll_clamp(app.scroll.saturating_add_signed(-3 * rows), total, app.view_h);
    }
    Ok(false)
}

/// A request for your OK is only ever answered with a key: a click can land there by accident.
fn click(client: &Client, app: &mut App, hit: Option<Hit>) -> Result<bool, String> {
    match hit {
        Some(Hit::Pick(nth)) => {
            if let Some(picker) = app.picker.as_mut() {
                picker.at = nth;
            }
            pick(client, app)
        }
        Some(Hit::Nothing) => Ok(false),
        // Beside the list: close it, and do nothing else.
        _ if app.picker.is_some() => {
            app.picker = None;
            Ok(false)
        }
        _ if app.pending_approval.is_some() => Ok(false),
        Some(Hit::Menu(nth)) => {
            app.menu_idx = nth;
            handle_key(client, app, KeyEvent::new(KeyCode::Enter, KeyModifiers::NONE))
        }
        Some(Hit::Open(kind)) => open_list(client, app, kind, "").map(|()| false),
        None => Ok(false),
    }
}

/// Byte index of the char before `cursor`; never splits a UTF-8 character.
fn prev_boundary(text: &str, cursor: usize) -> usize {
    let cursor = cursor.min(text.len());
    text[..cursor].char_indices().last().map(|(index, _)| index).unwrap_or(0)
}

/// Byte index just after the char at `cursor`.
fn next_boundary(text: &str, cursor: usize) -> usize {
    let cursor = cursor.min(text.len());
    text[cursor..].chars().next().map(|ch| cursor + ch.len_utf8()).unwrap_or(cursor)
}

fn insert_char(app: &mut App, ch: char) {
    app.menu_idx = 0;
    app.input.insert(app.cursor, ch);
    app.cursor += ch.len_utf8();
}

fn history_step(app: &mut App, dir: i32) {
    if app.history.is_empty() {
        return;
    }
    let next = match (app.history_idx, dir) {
        (None, -1) => Some(app.history.len() - 1),
        (Some(0), -1) => Some(0),
        (Some(idx), -1) => Some(idx - 1),
        (Some(idx), 1) if idx + 1 < app.history.len() => Some(idx + 1),
        (Some(_), 1) => {
            app.history_idx = None;
            app.input.clear();
            app.cursor = 0;
            return;
        }
        _ => app.history_idx,
    };
    if let Some(idx) = next {
        app.history_idx = Some(idx);
        app.input = app.history[idx].clone();
        app.cursor = app.input.len();
    }
}

fn remember(app: &mut App, text: &str) {
    if app.history.last().map(String::as_str) != Some(text) {
        app.history.push(text.to_string());
        if app.history.len() > 200 {
            app.history.remove(0);
        }
        save_history(&app.history);
    }
}

fn history_path() -> std::path::PathBuf {
    infaix_home().join("cli-history.txt")
}

fn load_history() -> Vec<String> {
    fs::read_to_string(history_path())
        .unwrap_or_default()
        .lines()
        .filter(|line| !line.trim().is_empty())
        .map(str::to_string)
        .collect()
}

fn save_history(history: &[String]) {
    let _ = fs::create_dir_all(infaix_home());
    let _ = fs::write(history_path(), history.join("\n") + "\n");
}

/// Runs a slash command. Returns false when the text is not a command and should be sent as a message.
/// An unknown or ambiguous "/word" is answered here and never sent to the model.
fn handle_slash(client: &Client, app: &mut App, text: &str) -> Result<bool, String> {
    let Some(word) = text::command_word(text) else {
        return Ok(false);
    };
    let alone = text.trim() == word;
    if !alone && SLASH.iter().any(|(name, _)| *name == word) && !TAKES.contains(&word) {
        return Ok(false);
    }
    if let Some((skill, _)) = app.lists.skills.iter().find(|(id, _)| word[1..] == **id && !SLASH.iter().any(|(name, _)| *name == word) && !app.commands.iter().any(|(name, _)| name == word)).cloned() {
        send_with_skill(app, skill, text.trim()[word.len()..].trim(), text);
        return Ok(true);
    }
    let engine_commands = app.commands.clone();
    let names: Vec<&str> = SLASH.iter().map(|(cmd, _)| *cmd).chain(engine_commands.iter().map(|(cmd, _)| cmd.as_str())).collect();
    let name = match text::resolve_command(word, &names) {
        Resolved::Exact(cmd) => cmd,
        // "/he said it works" and "/tests are failing" are sentences: with words behind it, only a whole name counts.
        _ if !alone => return Ok(false),
        Resolved::Unique(cmd) => cmd,
        Resolved::Ambiguous(options) => {
            give_back(app, text);
            let more = if options.len() > 6 { format!(" and {} more", options.len() - 6) } else { String::new() };
            app.lines.push(format!("{word} matches {}{more}. Tab completes.", options[..options.len().min(6)].join(", ")));
            return Ok(true);
        }
        // "/2.0 changed the API" is a sentence.
        Resolved::Unknown { .. } if !word[1..].chars().all(|c| c.is_ascii_alphabetic() || matches!(c, '-' | ':')) => return Ok(false),
        Resolved::Unknown { closest } => {
            give_back(app, text);
            app.lines.push(format!("Unknown command {word}. Closest match: {closest}. /help lists commands."));
            return Ok(true);
        }
    };
    let rest = text.trim().strip_prefix(word).unwrap_or("").trim();
    match name {
        "/quit" | "/exit" => app.quit = true,
        "/help" => {
            for (cmd, help) in SLASH {
                app.lines.push(format!("{cmd:<12} {help}"));
            }
            if !app.commands.is_empty() {
                app.lines.push(format!("and {} more from your files and ECC: type /ecc: to see them", app.commands.len()));
            }
        }
        "/abort" => {
            if app.running {
                app.status = "stopping".into();
            }
            queue(app, Job::Abort { path: format!("/v1/sessions/{}/abort", app.session_id) });
            app.lines.push("abort requested".into());
        }
        "/theme" => app.fx.start_wipe(),
        "/update" => update_cmd(client, app, rest)?,
        "/memory" => memory_cmd(app, rest),
        "/jobs" => jobs_cmd(app, rest),
        "/mouse" => {
            app.mouse = match rest {
                "on" => true,
                "off" => false,
                _ => !app.mouse,
            };
            let _ = if app.mouse { stdout().execute(EnableMouseCapture).map(|_| ()) } else { stdout().execute(DisableMouseCapture).map(|_| ()) };
            app.fx.toast(if app.mouse { "Clicks are on. Hold Shift to select text" } else { "Clicks are off. The keyboard does everything" }, false);
        }
        "/use" => match rest.split_once(char::is_whitespace).unwrap_or((rest, "")) {
            ("", _) => app.lines.push("usage: /use <skill> <task>. /skills lists them.".into()),
            (skill, task) => {
                client.get(&format!("/v1/skills/{}?root={}", urlencode(skill), urlencode(&app.project)))?;
                send_with_skill(app, skill.to_string(), task.trim(), text);
            }
        },
        "/build" | "/test" => {
            app.lines.push(format!("{} started. You can go on working; the result shows here.", &name[1..]));
            queue(app, Job::Script { project: app.project.clone(), wanted: name[1..].to_string() });
        }
        "/run" => match rest {
            "" => app.lines.push("usage: /run <script>. Type /run and a space to see them.".into()),
            "stop" => {
                client.post("/v1/build/stop", json!({ "root": app.project }))?;
            }
            script => {
                app.lines.push(format!("{script} started. /run stop ends it."));
                queue(app, Job::Script { project: app.project.clone(), wanted: script.to_string() });
            }
        },
        "/effort" => {
            if rest.is_empty() {
                open_list(client, app, Kind::Effort, "")?;
            } else {
                choose_effort(client, app, rest)?;
            }
        }
        "/clear" => {
            app.lines = vec![EMPTY_HINT.into()];
            app.scroll = 0;
            app.new_lines = 0;
        }
        "/new" => {
            let session = client.post(
                "/v1/sessions",
                json!({ "projectRoot": app.project, "title": "New session" }),
            )?;
            load_session(client, app, &json_str(&session, "id"))?;
        }
        "/sessions" | "/resume" => open_list(client, app, Kind::Sessions, "")?,
        "/trace" => {
            let trace = client.get(&format!("/v1/sessions/{}/trace", app.session_id))?;
            app.lines.extend(trace_lines(&trace));
        }
        "/open" => {
            if rest.is_empty() {
                open_list(client, app, Kind::Sessions, "")?;
            } else {
                load_session(client, app, rest)?;
            }
        }
        "/fork" => {
            let fork = client.post(&format!("/v1/sessions/{}/fork", app.session_id), json!({}))?;
            load_session(client, app, &json_str(&fork, "id"))?;
            app.lines.push(format!("forked to {}", app.session_id));
        }
        "/model" => {
            if rest.is_empty() {
                open_list(client, app, Kind::Models, "")?;
            } else {
                choose_model(client, app, rest)?;
            }
        }
        "/mode" => {
            if rest.is_empty() {
                open_list(client, app, Kind::Mode, "")?;
            } else {
                set_mode(client, app, rest)?;
            }
        }
        "/cost" => {
            let usage = client.get(&format!("/v1/usage?sessionId={}", app.session_id))?;
            let mut cost = 0.0;
            let mut tokens = 0i64;
            let mut count = 0;
            if let Some(rows) = usage.as_array() {
                count = rows.len();
                for row in rows {
                    cost += row.get("cost_usd").or_else(|| row.get("costUsd")).and_then(Value::as_f64).unwrap_or(0.0);
                    tokens += row.get("input_tokens").or_else(|| row.get("inputTokens")).and_then(Value::as_i64).unwrap_or(0);
                    tokens += row.get("output_tokens").or_else(|| row.get("outputTokens")).and_then(Value::as_i64).unwrap_or(0);
                }
            }
            app.cost_usd = cost;
            app.lines.push(format!("{count} request(s), {tokens} tokens, ${cost:.6}"));
        }
        "/todos" => {
            let todos = client.get(&format!("/v1/sessions/{}/todos", app.session_id))?;
            if let Some(rows) = todos.as_array() {
                for row in rows {
                    let done = row.get("done").and_then(Value::as_bool).unwrap_or(false)
                        || row.get("status").and_then(Value::as_str) == Some("completed");
                    let text = row.get("text").or_else(|| row.get("content")).and_then(Value::as_str).unwrap_or("");
                    app.lines.push(format!("{} {text}", if done { "[x]" } else { "[ ]" }));
                }
            }
        }
        "/trust" => {
            let project_id = project_id_for(client, &app.project)?;
            if rest == "on" || rest == "off" {
                let trusted = rest == "on";
                client.put(&format!("/v1/projects/{project_id}/trust"), json!({ "trusted": trusted }))?;
                app.lines.push(format!("workspace trust: {}", if trusted { "on" } else { "off" }));
            } else {
                let trust = client.get(&format!("/v1/projects/{project_id}/trust"))?;
                let trusted = trust.get("trusted").and_then(Value::as_bool).unwrap_or(false);
                let row = |label: &str, about: &str, value: &str, on: bool| Row { value: value.into(), label: label.into(), about: about.into(), on, ..Default::default() };
                app.picker = Some(Picker::new(Kind::Command, "Trust this folder", vec![row("Not trusted", "nothing of this folder runs by itself", "/trust off", !trusted), row("Trusted", "its scripts, hooks and tools may run", "/trust on", trusted)]));
            }
        }
        "/compact" => {
            let body = if rest.is_empty() { json!({}) } else { json!({ "focus": rest }) };
            client.post(&format!("/v1/sessions/{}/compact", app.session_id), body)?;
            app.lines.push("compaction requested".into());
        }
        "/rewind" => rewind_cmd(client, app, rest)?,
        "/skills" => {
            open_list(client, app, Kind::Skills, rest)?;
        }
        "/skill" => {
            if rest.is_empty() {
                open_list(client, app, Kind::Skills, "")?;
            } else if let Some(i) = app.skills.iter().position(|s| s == rest) {
                app.skills.remove(i);
                app.fx.toast(format!("unpinned {rest}"), true);
            } else if app.skills.len() >= 4 {
                app.lines.push("four skills at most: unpin one first with /skill <name>".into());
            } else {
                client.get(&format!("/v1/skills/{}?root={}", urlencode(rest), urlencode(&app.project)))?;
                app.skills.push(rest.to_string());
                app.fx.toast(format!("pinned {rest}"), true);
            }
        }
        "/loop" => {
            let (check, goal) = match rest.strip_prefix("--check ") {
                Some(more) => match more.split_once(';') {
                    Some((check, goal)) => (check.trim(), goal.trim()),
                    None => (more.trim(), ""),
                },
                None => ("", rest),
            };
            if goal.is_empty() {
                app.lines.push("usage: /loop <goal>   or   /loop --check npm test ; <goal>".into());
            } else {
                let body = json!({ "sessionId": app.session_id, "goal": goal, "check": check, "model": app.model, "skills": app.skills });
                let mission = client.post("/v1/missions", body)?;
                let id = mission.get("id").and_then(Value::as_str).unwrap_or("");
                let rounds = mission.get("maxRounds").and_then(Value::as_u64).unwrap_or(0);
                app.lines.push(format!("loop {}  up to {rounds} rounds  {goal}", tail6(id)));
                app.fx.toast("mission loop started", true);
            }
        }
        "/missions" => {
            let rows = client.get("/v1/missions")?;
            let mut any = false;
            for row in rows.as_array().into_iter().flatten().take(15) {
                any = true;
                app.lines.push(mission_line(row));
            }
            if !any {
                app.lines.push("no missions yet: /loop <goal>".into());
            }
        }
        "/stop" => {
            let rows = client.get("/v1/missions")?;
            let found = rows.as_array().into_iter().flatten().find(|row| {
                let id = row.get("id").and_then(Value::as_str).unwrap_or("");
                !rest.is_empty() && id.to_lowercase().ends_with(&rest.to_lowercase())
            });
            match found.and_then(|row| row.get("id").and_then(Value::as_str)) {
                Some(id) => {
                    client.post(&format!("/v1/missions/{id}/stop"), json!({}))?;
                    app.lines.push(format!("stopped {rest}"));
                }
                None => app.lines.push("no mission ends with that id: see /missions".into()),
            }
        }
        "/doctor" => {
            let report = client.get("/v1/doctor")?;
            app.lines.push(format!("doctor ok={}", report.get("ok").and_then(Value::as_bool).unwrap_or(false)));
        }
        "/takeback" => match app.unread.last().cloned() {
            None => app.lines.push("nothing is waiting: the agent has read it all".into()),
            Some((id, _)) => {
                let taken = client.delete(&format!("/v1/sessions/{}/steer/{}", app.session_id, urlencode(&id)))?;
                give_back(app, taken["text"].as_str().unwrap_or(""));
            }
        },
        command => send_command(app, command, rest),
    }
    Ok(true)
}

fn rewind_cmd(client: &Client, app: &mut App, rest: &str) -> Result<(), String> {
    let checkpoints = client.get(&format!("/v1/sessions/{}/checkpoints", app.session_id))?;
    let Some(rows) = checkpoints.as_array() else {
        app.lines.push("no checkpoints".into());
        return Ok(());
    };
    if rest.is_empty() {
        if rows.is_empty() {
            app.lines.push("no checkpoints".into());
        }
        let label = |i: usize, row: &Value| Some(clean(&json_str(row, "label"))).filter(|label| !label.trim().is_empty()).unwrap_or_else(|| format!("Point {i}"));
        let row = |(i, row): (usize, &Value)| Row { value: format!("/rewind {i} both"), label: label(i, row), about: json_str(row, "createdAt").replace('T', " ").chars().take(16).collect(), ..Default::default() };
        if !rows.is_empty() {
            app.picker = Some(Picker::new(Kind::Command, "Go back to before", rows.iter().enumerate().map(row).collect()));
        }
        return Ok(());
    }
    // Files go back too, so it asks first. "sure" is what the question adds.
    let (rest, sure) = rest.strip_suffix(" sure").map_or((rest, false), |rest| (rest, true));
    let mut parts = rest.split_whitespace();
    let idx: usize = parts.next().unwrap_or("").parse().map_err(|_| "rewind index must be a number".to_string())?;
    let scope = parts.next().unwrap_or("both");
    let Some(row) = rows.get(idx) else {
        app.lines.push("invalid checkpoint".into());
        return Ok(());
    };
    if !["code", "conversation", "both"].contains(&scope) {
        app.lines.push("usage: /rewind <n> [code|conversation|both]".into());
        return Ok(());
    }
    if !sure {
        let about = match scope {
            "code" => "Files go back. What was changed since then is lost",
            "conversation" => "The later messages are removed",
            _ => "Files and messages go back. What came after is lost",
        };
        ask(app, &format!("Go back to {idx}?"), &format!("rewind {idx} {scope}"), "Go back", about);
        return Ok(());
    }
    let checkpoint_id = row.get("id").and_then(Value::as_str).unwrap_or("");
    let result = client.post(
        &format!("/v1/sessions/{}/rewind", app.session_id),
        json!({ "checkpointId": checkpoint_id, "scope": scope }),
    )?;
    app.lines.push(format!(
        "rewound. restored {}, deleted {}, events {}",
        result.get("restored").and_then(Value::as_array).map(Vec::len).unwrap_or(0),
        result.get("deleted").and_then(Value::as_array).map(Vec::len).unwrap_or(0),
        result.get("eventsRemoved").and_then(Value::as_u64).unwrap_or(0)
    ));
    load_session(client, app, &app.session_id.clone())?;
    Ok(())
}

/// `/memory` lists what the agent remembers for this folder. It is read in the background, so the list opens a moment later.
fn memory_cmd(app: &mut App, rest: &str) {
    let root = app.project.clone();
    match notes::parse_memory(rest) {
        notes::MemoryCmd::List => queue(app, memory_job(root, true)),
        notes::MemoryCmd::Add(text) => queue(app, Job::Aside(Box::new(move |client| Outcome::Said(notes::add_note(client, &root, &text), false)))),
        notes::MemoryCmd::Decide(id) => confirm_suggestion(app, &id, false),
        notes::MemoryCmd::Draft(id) => confirm_suggestion(app, &id, true),
        notes::MemoryCmd::Forget(id) => {
            let rows = vec![
                Row { value: String::new(), label: "Not now".into(), about: "Nothing changes".into(), ..Default::default() },
                Row { value: format!("memory forget {id}"), label: "Forget it".into(), about: "The agent will no longer use it. This cannot be undone".into(), ..Default::default() },
            ];
            app.picker = Some(Picker::new(Kind::Confirm, "Forget this note?", rows));
        }
        notes::MemoryCmd::Usage => app.lines.push(notes::MEMORY_USAGE.into()),
    }
}

/// Asks keep or not for a note the agent proposed, or save or not for a skill it wrote. Opens on "Not now".
fn confirm_suggestion(app: &mut App, id: &str, skill: bool) {
    let Some(text) = notes::suggestion_text(&app.memory, id, skill) else {
        return app.lines.push("That does not wait for an answer any more. See /memory.".into());
    };
    app.lines.push(text);
    app.scroll = 0;
    let item = notes::Item { id: id.to_string(), ..Default::default() };
    let question = if skill { "Save this skill?" } else { "Keep this note?" };
    app.picker = Some(Picker::new(Kind::Confirm, question, notes::suggestion_rows(&item, skill)));
}

/// Shows the list of `/memory`, or says that there is nothing yet. A list that is already open is not replaced.
fn show_memory(app: &mut App, memory: &notes::Memory) {
    let rows = notes::memory_rows(memory);
    if rows.is_empty() {
        app.lines.push(notes::NO_MEMORY.into());
    } else if app.picker.is_none() {
        app.picker = Some(Picker::new(Kind::Command, "Memory of this folder", rows));
    } else {
        app.fx.toast("Close the open list, then /memory again", false);
    }
}

/// Runs what the user chose in the question about a note or a skill: "memory keep n2", "memory forget n2" and so on.
fn memory_answer(app: &mut App, verb: &str, id: &str) {
    let (root, verb, id) = (app.project.clone(), verb.to_string(), id.to_string());
    queue(app, Job::Aside(Box::new(move |client| Outcome::Said(notes::decide(client, &root, &verb, &id), false))));
}

/// `/jobs` lists the background commands of this chat. Stopping one asks first.
fn jobs_cmd(app: &mut App, rest: &str) {
    if app.session_id.is_empty() {
        app.lines.push("No chat is open. /new starts one, /sessions picks one.".into());
        return;
    }
    let session = app.session_id.clone();
    match notes::parse_jobs(rest) {
        notes::JobsCmd::List => queue(app, Job::Aside(Box::new(move |client| Outcome::Jobs { result: notes::fetch_jobs(client, &session), session }))),
        notes::JobsCmd::Stop(id) => {
            let rows = vec![
                Row { value: String::new(), label: "Not now".into(), about: "Nothing changes".into(), ..Default::default() },
                Row { value: format!("jobs stop {id}"), label: "Stop it".into(), about: "It, and what it started, end now".into(), ..Default::default() },
            ];
            app.picker = Some(Picker::new(Kind::Confirm, "Stop this command?", rows));
        }
        notes::JobsCmd::Usage => app.lines.push(notes::JOBS_USAGE.into()),
    }
}

/// Runs one of the engine's commands: the engine expands its text and starts the turn.
fn send_command(app: &mut App, name: &str, args: &str) {
    let path = format!("/v1/sessions/{}/command", app.session_id);
    queue_turn(app, path, format!("{name} {args}").trim().to_string(), json!({ "name": name, "args": args }));
}

/// Queues a message for the worker. The composer keeps the text until the engine accepts it.
fn send_prompt(app: &mut App, text: &str) {
    if app.running {
        app.status = "running".into();
        app.scroll = 0;
        return queue(app, Job::Steer { path: format!("/v1/sessions/{}/steer", app.session_id), text: text.to_string() });
    }
    let path = format!("/v1/sessions/{}/messages", app.session_id);
    let body = json!({ "text": text, "model": app.model, "mode": app.mode, "skills": app.skills });
    queue_turn(app, path, text.to_string(), body);
}

fn queue_turn(app: &mut App, path: String, text: String, body: Value) {
    if app.running {
        app.lines.push("wait for the current turn, or press Esc to stop".into());
        return;
    }
    app.running = true;
    app.run_at = Some(Instant::now());
    app.status = "running".into();
    app.scroll = 0;
    app.new_lines = 0;
    queue(app, Job::Send { path, text, body });
}

fn cycle_mode(client: &Client, app: &mut App) -> Result<(), String> {
    let idx = MODES.iter().position(|mode| *mode == app.mode).unwrap_or(0);
    let next = MODES[(idx + 1) % MODES.len()];
    set_mode(client, app, next)
}

fn set_mode(client: &Client, app: &mut App, mode: &str) -> Result<(), String> {
    if !MODES.contains(&mode) {
        app.lines.push(format!("unknown mode {mode}"));
        return Ok(());
    }
    client.put(
        &format!("/v1/sessions/{}/mode", app.session_id),
        json!({ "mode": mode }),
    )?;
    app.mode = mode.to_string();
    app.fx.toast(format!("mode: {mode}"), false);
    Ok(())
}

fn session_picker(client: &Client, current: &str) -> Result<Picker, String> {
    let rows = list_sessions(client)?.into_iter().map(|(id, status, title)| Row {
        label: Some(clean(&title)).filter(|title| !title.trim().is_empty()).unwrap_or_else(|| "Untitled".into()),
        about: format!("{status}  {}", tail6(&id)),
        on: id == current,
        value: id,
        ..Default::default()
    });
    Ok(Picker::new(Kind::Sessions, "Session", rows.collect()))
}

/// Opens one of the lists. They are read again each time, so what changed in the desktop app shows.
fn open_list(client: &Client, app: &mut App, kind: Kind, filter: &str) -> Result<(), String> {
    let row = |value: &str, about: &str, on: bool| Row { value: value.into(), label: value.into(), about: about.into(), on, ..Default::default() };
    let mut picker = match kind {
        Kind::Sessions => session_picker(client, &app.session_id)?,
        Kind::Models => {
            app.lists.models = models::read(client)?;
            models::model_picker(&app.lists.models, &app.model)
        }
        Kind::Effort => {
            app.lists.models = models::read(client)?;
            match models::effort_picker(&app.lists.models, &app.model) {
                Ok(picker) => picker,
                Err(why) => {
                    app.fx.toast(why.clone(), false);
                    app.lines.push(why);
                    return Ok(());
                }
            }
        }
        Kind::Mode => Picker::new(kind, "Mode", MODE_HELP.iter().map(|(mode, help)| row(mode, help, *mode == app.mode)).collect()),
        Kind::Skills => {
            let rows = client.get(&format!("/v1/skills?root={}", urlencode(&app.project)))?;
            app.lists.skills = rows.as_array().into_iter().flatten().map(|row| (clean(&json_str(row, "id")), clean(&json_str(row, "description")))).collect();
            let mut rows: Vec<Row> = app.lists.skills.iter().map(|(id, about)| row(id, about, app.skills.contains(id))).collect();
            rows.sort_by_key(|row| !row.on);
            Picker::new(kind, "Skills for every message", rows)
        }
        Kind::Command | Kind::Confirm => return Ok(()),
    };
    if picker.rows.is_empty() {
        app.fx.toast(if kind == Kind::Sessions { "No sessions yet" } else { "Nothing to choose from yet" }, false);
        return Ok(());
    }
    filter.chars().for_each(|ch| picker.typed(ch));
    app.picker = Some(picker);
    Ok(())
}

/// Asks before something that cannot be taken back. It opens on "Not now", so a stray Enter does nothing.
fn ask(app: &mut App, question: &str, action: &str, yes: &str, about: &str) {
    // Never in the middle of a sentence, or over another question. The command is still there to be typed.
    if !app.input.trim().is_empty() || app.picker.is_some() || app.pending_approval.is_some() {
        return;
    }
    let row = |value: &str, label: &str, about: &str| Row { value: value.into(), label: label.into(), about: about.into(), ..Default::default() };
    app.picker = Some(Picker::new(Kind::Confirm, question, vec![row("", "Not now", "Nothing changes"), row(action, yes, about)]));
}

fn choose_model(client: &Client, app: &mut App, route: &str) -> Result<(), String> {
    if route != models::AUTO && !app.lists.models.is_empty() && !app.lists.models.iter().any(|row| row.route == route) {
        app.lines.push(format!("{route} is not in your list. /model shows it, /update models refreshes it."));
        return Ok(());
    }
    let next = client.put("/v1/settings", json!({ "model": route }))?;
    app.model = json_str(&next, "model");
    app.fx.toast(format!("model: {}", app.model), false);
    Ok(())
}

fn choose_effort(client: &Client, app: &mut App, level: &str) -> Result<(), String> {
    app.lists.models = models::read(client)?;
    match models::effort_picker(&app.lists.models, &app.model) {
        Err(why) => app.lines.push(why),
        Ok(levels) if !levels.rows.iter().any(|row| row.value == level) => {
            app.lines.push(format!("{} offers {}", app.model, levels.rows.iter().map(|row| row.value.as_str()).collect::<Vec<_>>().join(", ")));
        }
        Ok(_) => {
            models::set_effort(client, &app.model, level)?;
            if let Some(row) = app.lists.models.iter_mut().find(|row| row.route == app.model) {
                row.effort = (level != models::AUTO).then(|| level.to_string());
            }
            app.fx.toast(format!("effort: {level}"), false);
        }
    }
    Ok(())
}

/// Sends one message that has to use a skill. The pinned ones stay as they are.
fn send_with_skill(app: &mut App, skill: String, task: &str, typed: &str) {
    if app.running {
        app.lines.push("a skill goes with a new message: wait until the agent has finished".into());
        give_back(app, typed);
        return;
    }
    let say = if task.is_empty() { format!("Use the skill {skill} on what we are working on.") } else { task.to_string() };
    let before = app.skills.clone();
    if !app.skills.contains(&skill) {
        app.skills.truncate(3);
        app.skills.push(skill);
    }
    send_prompt(app, &say);
    app.skills = before;
}

fn update_cmd(client: &Client, app: &mut App, rest: &str) -> Result<(), String> {
    let (what, more) = rest.split_once(char::is_whitespace).unwrap_or((rest, ""));
    match (what, more.trim()) {
        ("", _) => {
            let row = |label: &str, about: String, value: &str| Row { value: value.into(), label: label.into(), about, ..Default::default() };
            app.picker = Some(Picker::new(Kind::Command, "Update", vec![
                row("Look for a new InfaixCode", format!("you have {}", env!("CARGO_PKG_VERSION")), "/update check"),
                row("Refresh the models", "asks your providers for their newest".into(), "/update models"),
                row("Look for newer extensions", "skills and commands from GitHub".into(), "/update skills"),
            ]));
        }
        ("check", _) => {
            app.fx.toast("Looking for a new version", false);
            queue(app, Job::Aside(Box::new(|_| Outcome::Looked(update::look()))));
        }
        ("install", _) if app.running => app.lines.push("The agent is still working. Let it finish or press Esc, then update.".into()),
        ("install", _) => ask(app, "Install the newest InfaixCode?", "update", "Install it", "Leaves this screen. Your chats, settings and keys stay"),
        ("models", _) => {
            app.fx.toast("Asking your providers for their models", false);
            queue(app, Job::Aside(Box::new(|client| Outcome::Said(models::sync(client), true))));
        }
        ("skills", "") => {
            app.fx.toast("Looking for newer extensions", false);
            queue(app, Job::Aside(Box::new(|client| Outcome::Extensions(models::newer_extensions(client)))));
        }
        ("skills", id) => {
            let id = id.to_string();
            queue(app, Job::Aside(Box::new(move |client| Outcome::Extension { result: models::about_extension(client, &id), id })));
        }
        _ => app.lines.push("usage: /update [check|install|models|skills [owner/repo]]".into()),
    }
    let _ = client;
    Ok(())
}

fn took(ms: Option<u64>) -> String {
    match ms {
        None => String::new(),
        Some(ms) if ms < 1000 => format!("{ms} ms"),
        Some(ms) if ms < 60_000 => format!("{:.1} s", ms as f64 / 1000.0),
        Some(ms) => format!("{} min {} s", ms / 60_000, ms % 60_000 / 1000),
    }
}

/// The engine's timeline of this session as transcript lines, with the totals last.
pub fn trace_lines(trace: &Value) -> Vec<String> {
    let mut out = Vec::new();
    let rows = trace["rows"].as_array().cloned().unwrap_or_default();
    if rows.is_empty() {
        return vec!["Nothing has run in this session yet.".into()];
    }
    if let Some(dropped) = trace["dropped"].as_u64().filter(|n| *n > 0) {
        out.push(format!("{dropped} older steps left out"));
    }
    for row in &rows {
        let state = json_str(row, "state");
        let mark = match state.as_str() {
            "ok" => "ok  ",
            "failed" => "fail",
            "denied" => "deny",
            "waiting" => "wait",
            "stopped" => "stop",
            _ => "    ",
        };
        let kind = json_str(row, "kind");
        let title = if kind == "approval" { format!("asked: {}", json_str(row, "title")) } else { json_str(row, "title") };
        let mut line = format!("trace  {mark}  {:>9}  {}  {}", took(row["ms"].as_u64()), clean(&title), clean(&json_str(row, "detail")));
        if kind == "model" {
            let about = if row["estimated"].as_bool() == Some(true) { "about " } else { "" };
            line.push_str(&format!("{about}{} in, {} out, ${:.4}", row["inputTokens"], row["outputTokens"], row["costUsd"].as_f64().unwrap_or(0.0)));
        }
        out.push(line.trim_end().to_string());
    }
    let totals = &trace["totals"];
    out.push(format!(
        "trace  {} model calls ({}), {} tool calls ({}), {} failed, {} approvals, ${:.4}",
        totals["modelCalls"],
        took(totals["modelMs"].as_u64()),
        totals["tools"],
        took(totals["toolMs"].as_u64()),
        totals["failed"],
        totals["approvals"],
        totals["costUsd"].as_f64().unwrap_or(0.0)
    ));
    out
}

fn list_sessions(client: &Client) -> Result<Vec<(String, String, String)>, String> {
    let sessions = client.get("/v1/sessions")?;
    let mut rows = Vec::new();
    if let Some(list) = sessions.as_array() {
        // Subagents show inside the chat that started them.
        for row in list.iter().filter(|row| !row["title"].as_str().unwrap_or("").starts_with("subagent: ")) {
            rows.push((
                json_str(row, "id"),
                json_str(row, "status"),
                json_str(row, "title"),
            ));
        }
    }
    Ok(rows)
}

fn waits_line(at: &str) -> String {
    format!("  Waiting for a model. This chat goes on by itself at about {}. A new message from you ends the waiting.", clean(at))
}

fn load_session(client: &Client, app: &mut App, session_id: &str) -> Result<Option<String>, String> {
    let session = client.get(&format!("/v1/sessions/{session_id}"))?;
    let transcript = client.get(&format!("/v1/sessions/{session_id}/transcript"))?;
    app.session_id = json_str(&session, "id");
    app.title = clean(&json_str(&session, "title"));
    app.changed.clear();
    app.calls.clear();
    app.live = false;
    app.activity = Activity::default();
    app.lines.clear();
    app.todos.clear();
    app.running = false;
    app.status = "idle".into();
    app.pending_approval = None;
    app.waiting_approvals.clear();
    app.scroll = 0;
    app.new_lines = 0;
    // The messages below add up what this chat has cost.
    app.cost_usd = 0.0;
    app.fx.set_cost(0.0);
    if let Some(events) = transcript.get("events").and_then(Value::as_array) {
        for event in events {
            apply_event(app, event);
        }
    }
    if app.pending_approval.is_some() {
        // The transcript can end on a request whose engine stopped before anyone answered. Only open ones may show.
        let open = client.get("/v1/approvals?status=pending")?;
        let open: Vec<String> = open.as_array().into_iter().flatten().map(|row| json_str(row, "id")).collect();
        keep_open_approvals(app, &open);
    }
    if let Some(at) = client.get(&format!("/v1/sessions/{session_id}/steer")).ok().and_then(|body| body["later"]["time"].as_str().map(str::to_string)) {
        app.lines.push(waits_line(&at));
    }
    if app.lines.is_empty() {
        app.lines.push(EMPTY_HINT.into());
    }
    let session = app.session_id.clone();
    let _ = app.jobs.send(Job::Changes { session });
    Ok(transcript
        .get("events")
        .and_then(Value::as_array)
        .and_then(|events| events.last())
        .and_then(|event| event.get("id"))
        .and_then(Value::as_str)
        .map(str::to_string))
}

fn project_id_for(client: &Client, project: &str) -> Result<String, String> {
    let projects = client.get("/v1/projects")?;
    let Some(list) = projects.as_array() else {
        return Err("no projects".into());
    };
    let norm = |value: &str| value.replace('\\', "/").trim_end_matches('/').to_ascii_lowercase();
    let want = norm(project);
    list.iter()
        .find(|row| row.get("rootPath").and_then(Value::as_str).is_some_and(|root| norm(root) == want))
        .map(|row| json_str(row, "id"))
        .filter(|id| !id.is_empty())
        .ok_or_else(|| "project not found; send a message first so the engine creates it".into())
}

/// Last six characters of an id, safe for any text.
fn tail6(id: &str) -> String {
    let n = id.chars().count();
    id.chars().skip(n.saturating_sub(6)).collect()
}

fn mission_line(row: &Value) -> String {
    let id = row.get("id").and_then(Value::as_str).unwrap_or("");
    let status = row.get("status").and_then(Value::as_str).unwrap_or("");
    let round = row.get("round").and_then(Value::as_u64).unwrap_or(0);
    let max = row.get("maxRounds").and_then(Value::as_u64).unwrap_or(0);
    let goal: String = row.get("goal").and_then(Value::as_str).unwrap_or("").chars().take(60).collect();
    let reason = row.get("reason").and_then(Value::as_str).unwrap_or("");
    let tail = if reason.is_empty() { String::new() } else { format!("  ({reason})") };
    format!("loop {}  {status:<9} {round}/{max}  {goal}{tail}", tail6(id))
}

fn urlencode(value: &str) -> String {
    value
        .bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' | b'/' => (b as char).to_string(),
            _ => format!("%{b:02X}"),
        })
        .collect()
}

fn apply_event(app: &mut App, event: &Value) {
    let kind = event.get("type").and_then(Value::as_str).unwrap_or("");
    let payload = event.get("payload").cloned().unwrap_or(Value::Null);
    app.activity.hear(kind, &payload, event.get("ts").and_then(Value::as_str).unwrap_or(""));
    match kind {
        "models.mine" => {
            // Marked or used in the desktop app, or in another terminal.
            let stars: Vec<&str> = payload["favourites"].as_array().into_iter().flatten().filter_map(Value::as_str).collect();
            for row in &mut app.lists.models {
                row.star = stars.contains(&row.route.as_str());
            }
            app.lists.models.sort_by_key(|row| (stars.iter().position(|star| *star == row.route).unwrap_or(usize::MAX), !row.free));
        }
        "chat.wait" => {
            if let Some(at) = payload["time"].as_str().filter(|_| payload["starting"] != true) {
                app.lines.push(waits_line(at));
            }
        }
        "learn.updated" => {
            // The engine sends the folder with the event; another folder's notes are not this chat's business.
            if payload["root"].as_str().is_none_or(|root| root == app.project) {
                let job = memory_job(app.project.clone(), false);
                queue(app, job);
            }
        }
        "subagent.updated" => {
            if let Some(agent) = app.activity.agents.iter().find(|agent| Some(agent.id.as_str()) == payload["id"].as_str() && !agent.state.open()) {
                let line = agent_result(agent);
                app.lines.push(line);
            }
        }
        "mission.updated" => {
            // Only status changes are worth a line; per-round updates show in the transcript itself.
            if let Some(m) = payload.get("mission") {
                let status = m.get("status").and_then(Value::as_str).unwrap_or("");
                if status != "running" {
                    app.lines.push(mission_line(m));
                    if matches!(status, "done" | "stuck" | "exhausted" | "paused" | "failed") {
                        app.fx.toast(format!("mission {status}"), status == "done");
                    }
                }
            }
        }
        "message.waiting" => {
            let text = clean(payload.get("text").and_then(Value::as_str).unwrap_or(""));
            app.lines.push(format!("wait  {text}"));
            app.unread.push((json_str(&payload, "id"), text));
        }
        "message.taken" => {
            let id = json_str(&payload, "id");
            if let Some(at) = app.unread.iter().position(|(known, _)| *known == id) {
                let line = format!("wait  {}", app.unread.remove(at).1);
                if let Some(at) = app.lines.iter().rposition(|known| *known == line) {
                    app.lines.remove(at);
                }
            }
        }
        "message.unheard" => {
            let text = payload.get("text").and_then(Value::as_str).unwrap_or("");
            app.lines.push("the agent ended before it read your last message, it is back in the box".into());
            give_back(app, text);
        }
        "message.user" => {
            let text = payload.get("text").and_then(Value::as_str).unwrap_or("");
            match payload.get("during").and_then(Value::as_str) {
                Some(id) => app.unread.retain(|(known, _)| known != id),
                None => app.unread.clear(),
            }
            app.live = false;
            app.lines.retain(|line| line != EMPTY_HINT);
            app.lines.push(format!("you  {}", text::picture_names(text)));
        }
        "message.assistant.delta" => {
            let text = payload.get("text").and_then(Value::as_str).unwrap_or("");
            match app.lines.last_mut() {
                Some(last) if app.live => last.push_str(text),
                _ => app.lines.push(format!("ai   {text}")),
            }
            app.live = true;
        }
        "message.assistant.final" => {
            let text = payload.get("content").and_then(Value::as_str).unwrap_or("");
            if std::mem::take(&mut app.live) {
                app.lines.pop();
            }
            if !text.trim().is_empty() {
                app.lines.push(format!("ai   {text}"));
            }
        }
        "agent.note" | "model.switched" => {
            app.live = false;
            app.lines.push(format!("  {}", clean(payload.get("text").and_then(Value::as_str).unwrap_or(""))));
        }
        "tool.requested" => {
            let name = payload.get("name").and_then(Value::as_str).unwrap_or("tool");
            let step = activity::step_line(name, &payload["arguments"]);
            let (step, cut) = text::clip_chars(&step, OUTPUT_CLIP);
            let line = format!("  ...  {step}{}", if cut > 0 { "…" } else { "" });
            app.calls.push((json_str(&payload, "id"), line.clone()));
            app.lines.push(line);
        }
        "tool.finished" => {
            // The raw output is kept whole; render clips it, so Ctrl+O also applies to older entries.
            let name = payload.get("name").and_then(Value::as_str).unwrap_or("tool");
            let ok = payload.get("ok").and_then(Value::as_bool).unwrap_or(false);
            let output = secrets::hide(&payload.get("output").and_then(Value::as_str).unwrap_or("").replace(OUTPUT_SEP, ""));
            let tag = if ok { "ok" } else { "fail" };
            // The result takes the place of the line that announced the call.
            let id = json_str(&payload, "id");
            let asked = app.calls.iter().position(|(call, _)| *call == id).map(|at| app.calls.remove(at).1);
            let at = asked.as_ref().and_then(|asked| app.lines.iter().rposition(|line| line == asked));
            let head = asked.as_deref().and_then(|line| line.strip_prefix("  ...  ")).unwrap_or(name);
            let line = format!("  {tag}  {head}{OUTPUT_SEP}{output}");
            match at {
                Some(at) => app.lines[at] = line,
                None => app.lines.push(line),
            }
        }
        "tool.denied" => {
            let name = payload.get("name").and_then(Value::as_str).unwrap_or("tool");
            app.lines.push(format!("  denied  {name}"));
        }
        "approval.requested" => {
            let request = payload.get("request").cloned().unwrap_or(Value::Null);
            let field = |key: &str| request.get(key).and_then(Value::as_str).unwrap_or("").trim().to_string();
            let mut tool = field("tool");
            if tool.is_empty() {
                tool = field("name");
            }
            if tool.is_empty() {
                tool = "tool".into();
            }
            let approval = Approval {
                id: payload.get("id").and_then(Value::as_str).unwrap_or("").to_string(),
                tool: tool.clone(),
                command: field("command"),
                path: field("path"),
                url: [field("url"), field("query")].into_iter().filter(|text| !text.is_empty()).collect::<Vec<_>>().join("\n"),
                change: field("change"),
                reason: field("reason"),
                scroll: Default::default(),
                read: Default::default(),
                since: Instant::now(),
                busy: false,
            };
            let target = [&approval.command, &approval.path, &approval.url].into_iter().find(|text| !text.is_empty()).cloned().unwrap_or_default();
            let mut line = format!("approval  {tool}");
            if !target.is_empty() {
                line.push_str(&format!("  {}", secrets::hide(&target)));
            }
            line.push_str("  y allow, n deny");
            app.lines.push(line);
            app.fx.toast(format!("{tool} needs approval: y allows, n denies"), false);
            let known = |other: &Approval| other.id == approval.id;
            if app.pending_approval.as_ref().is_some_and(known) || app.waiting_approvals.iter().any(known) {
                return;
            }
            if app.pending_approval.is_some() {
                app.waiting_approvals.push(approval);
            } else {
                app.pending_approval = Some(approval);
            }
            app.status = "approval".into();
        }
        "approval.decided" => {
            // Only the request that was answered goes away. A newer one may already be on screen.
            let id = payload.get("id").and_then(Value::as_str).unwrap_or("");
            if close_approval(app, id) {
                if payload.get("expired").and_then(Value::as_bool).unwrap_or(false) {
                    app.lines.push("approval: closed, nobody answered in time or the turn ended".into());
                }
            }
        }
        "todo.updated" => {
            app.todos = payload
                .get("todos")
                .and_then(Value::as_array)
                .map(|rows| {
                    rows.iter()
                        .take(5)
                        .map(|row| {
                            format!(
                                "{} {}",
                                row.get("status").and_then(Value::as_str).unwrap_or("pending"),
                                row.get("content")
                                    .or_else(|| row.get("text"))
                                    .and_then(Value::as_str)
                                    .unwrap_or("")
                            )
                        })
                        .collect()
                })
                .unwrap_or_default();
        }
        "context.usage" => {
            if let Some(pct) = payload.get("pct").and_then(Value::as_f64) {
                app.ctx = Some(if pct <= 1.5 { (pct * 100.0).round() as u32 } else { pct.round() as u32 });
            }
        }
        "usage.recorded" => {
            app.cost_usd += payload.get("costUsd").and_then(Value::as_f64).unwrap_or(0.0);
            app.fx.set_cost(app.cost_usd);
        }
        "mode.changed" => {
            if let Some(mode) = payload.get("mode").and_then(Value::as_str) {
                app.mode = mode.to_string();
            }
        }
        "session.updated" => {
            if let Some(title) = payload["title"].as_str() {
                app.title = clean(title);
            }
        }
        "agent.settled" => {
            app.running = false;
            app.run_at = None;
            app.calls.clear();
            let session = app.session_id.clone();
            let _ = app.jobs.send(Job::Changes { session });
            // Whatever that turn was still asking is over.
            app.pending_approval = None;
            app.waiting_approvals.clear();
            let ok = payload.get("ok").and_then(Value::as_bool).unwrap_or(false);
            app.status = if ok { "done".into() } else { "error".into() };
            if ok {
                app.fx.settled_at = Some(Instant::now());
            } else {
                app.fx.toast("turn failed, see the transcript", true);
            }
            app.lines.extend(app.activity.summary().map(|line| format!("  {line}")));
        }
        _ => {}
    }
}

/// What a subagent left behind, as one line of the transcript.
fn agent_result(agent: &activity::Agent) -> String {
    let mut parts = Vec::new();
    if agent.steps > 0 {
        parts.push(format!("{} {}", agent.steps, if agent.steps == 1 { "step" } else { "steps" }));
    }
    if agent.tokens.total() > 0 {
        parts.push(agent.tokens.words());
    }
    let time = agent.took().map(|took| format!(" in {}", activity::time(took))).unwrap_or_default();
    let tag = match agent.state {
        State::Done => "  ok  ",
        State::Failed => "  fail  ",
        _ => "  ",
    };
    let more = if parts.is_empty() { String::new() } else { format!(": {}", parts.join(", ")) };
    format!("{tag}subagent {} {}{time}{more}", agent.name, agent.state.word())
}

fn blend(from: Color, to: Color, part: f32) -> Color {
    let (Color::Rgb(a, b, c), Color::Rgb(x, y, z)) = (from, to) else { return to };
    let mix = |from: u8, to: u8| (from as f32 + (to as f32 - from as f32) * part).round() as u8;
    Color::Rgb(mix(a, x), mix(b, y), mix(c, z))
}

/// The sign before a job or a subagent. Each state has its own shape, so it reads without colours too.
fn state_mark(app: &App, state: State, p: Palette) -> Span<'static> {
    let strong = |color: Color| Style::default().fg(color);
    match state {
        State::Working => {
            let strength = if app.fx.reduced { 1. } else { activity::pulse(app.opened.elapsed().as_secs_f32()) };
            let white = if app.fx.light { p.paper } else { Color::Rgb(255, 255, 255) };
            // Without colours it cannot fade, so it fills and empties.
            let sign = if app.depth == Depth::Plain && strength < 0.6 { "○ " } else { "● " };
            Span::styled(sign, strong(blend(p.ground, white, strength)))
        }
        State::Waiting => Span::styled("? ", strong(p.accent).add_modifier(Modifier::BOLD)),
        State::Done => Span::styled("✓ ", strong(p.ok)),
        State::Stopped => Span::styled("■ ", strong(p.muted)),
        State::Failed => Span::styled("× ", strong(p.danger)),
    }
}

/// What goes on right now: the job, its command, its skills and its subagents.
fn activity_lines(app: &App, p: Palette, width: usize, most: usize) -> Vec<Line<'static>> {
    if !app.running || most == 0 {
        return Vec::new();
    }
    let job = &app.activity;
    let faint = Style::default().fg(p.muted);
    let line = |mut spans: Vec<Span<'static>>, rest: Vec<(String, Style)>| {
        let mut room = width.saturating_sub(spans_width(&spans));
        for (text, style) in rest {
            let cut = text::take_width(&text, room);
            room -= text::display_width(&cut);
            spans.push(Span::styled(cut, style));
        }
        Line::from(spans)
    };
    let state = if app.pending_approval.is_some() || job.waiting() { State::Waiting } else { State::Working };
    let word = if app.status == "stopping" { "Stopping" } else if state == State::Waiting { "Waiting for you" } else if app.live { "Writing" } else { "Working" };
    let took = job.took().or_else(|| app.run_at.map(|at| at.elapsed().as_secs_f64())).map(|took| format!("  {}", activity::time(took))).unwrap_or_default();
    let mut out = vec![line(vec![state_mark(app, state, p)], vec![(word.into(), Style::default().fg(p.paper)), (took, faint), (format!("  {}", job.tokens().words()), faint)])];
    if let Some(step) = job.step() {
        out.push(line(vec![Span::raw("  ")], vec![(step.to_string(), faint)]));
    }
    if !job.skills.is_empty() {
        out.push(line(vec![Span::raw("  ")], vec![("Skills  ".into(), faint), (job.skills.join(", "), Style::default().fg(p.accent))]));
    }
    // Those that still work come first, and one line is kept to say how many are not shown.
    let mut agents: Vec<&activity::Agent> = job.agents.iter().collect();
    agents.sort_by_key(|agent| !agent.state.open());
    let room = most.saturating_sub(out.len());
    let fits = if agents.len() > room { room.saturating_sub(1) } else { agents.len() };
    for agent in &agents[..fits] {
        let about = if agent.step.is_empty() { agent.task.clone() } else { agent.step.clone() };
        let took = agent.took().map(|took| format!("  {}", activity::time(took))).unwrap_or_default();
        let tokens = if agent.tokens.total() > 0 { format!("  {}{} tokens", if agent.tokens.estimated { "about " } else { "" }, activity::thousands(agent.tokens.total())) } else { String::new() };
        out.push(line(vec![Span::raw("  "), state_mark(app, agent.state, p)], vec![(agent.name.clone(), Style::default().fg(p.paper)), (format!("  {}{took}{tokens}  ", agent.state.word()), faint), (about, faint)]));
    }
    if fits < agents.len() && room > 0 {
        out.push(line(vec![Span::raw("  ")], vec![(format!("and {} more subagents", agents.len() - fits), faint)]));
    }
    out.truncate(most);
    out
}

fn panel(title: &str, focused: bool, p: Palette) -> Block<'_> {
    Block::default()
        .borders(Borders::ALL)
        .border_type(BorderType::Rounded)
        .title(Span::styled(title, Style::default().fg(if focused { p.accent } else { p.muted })))
        .border_style(Style::default().fg(if focused { p.accent } else { p.line }))
        .style(Style::default().bg(p.panel).fg(p.paper))
}

/// Colour of a plain transcript line, by the words it carries.
fn line_color(line: &str, p: Palette) -> Color {
    if line.starts_with("  fail  ") || line.starts_with("  denied") || line.starts_with("trace  fail") || line.starts_with("trace  deny") {
        p.danger
    } else if line.starts_with("  ok  ") {
        p.ok
    } else {
        p.muted
    }
}

fn seg_span(piece: Seg, p: Palette) -> Span<'static> {
    let style = match piece.tone {
        Tone::Plain => Style::default().fg(p.paper),
        Tone::Bold => Style::default().fg(p.paper).add_modifier(Modifier::BOLD),
        Tone::Code => Style::default().fg(p.paper).bg(p.code),
        Tone::Heading => Style::default().fg(p.accent).add_modifier(Modifier::BOLD),
    };
    Span::styled(piece.text, style)
}

/// Rows for one transcript entry, wrapped to `width` columns.
fn entry_rows(line: &str, width: usize, expanded: bool, p: Palette) -> Vec<Line<'static>> {
    let body_width = width.saturating_sub(4).max(1);
    if let Some(body) = line.strip_prefix("you  ") {
        // Your words sit on a panel with a bar, so a long transcript can be scanned for them.
        let bar = |row: String| {
            let pad = " ".repeat(body_width.saturating_sub(text::display_width(&row)) + 2);
            Line::from(vec![Span::styled("▌ ", Style::default().fg(p.accent)), Span::styled(row, Style::default().fg(p.paper)), Span::raw(pad)]).style(Style::default().bg(p.panel))
        };
        let mut rows: Vec<Line<'static>> = text::wrap_text(body, body_width).into_iter().map(bar).collect();
        rows.push(Line::default());
        return rows;
    }
    if let Some(body) = line.strip_prefix("ai   ") {
        let mut rows = Vec::new();
        for row in text::markdown_rows(body) {
            for wrapped in text::wrap_words(&row, body_width) {
                let mut spans = vec![Span::raw("  ")];
                spans.extend(wrapped.into_iter().map(|piece| seg_span(piece, p)));
                rows.push(Line::from(spans));
            }
        }
        rows.push(Line::default());
        return rows;
    }
    let color = line_color(line, p);
    let (head, body) = line.split_once(OUTPUT_SEP).unwrap_or((line, ""));
    let call = [("  ok  ", "  ✓ "), ("  fail  ", "  × "), ("  ...  ", "  ◌ ")].into_iter().find_map(|(tag, mark)| head.strip_prefix(tag).map(|rest| (mark, rest)));
    let Some((mark, rest)) = call else {
        return text::wrap_text(line, width).into_iter().map(|row| Line::from(Span::styled(row, Style::default().fg(color)))).collect();
    };
    let mut rows: Vec<Line<'static>> = text::wrap_text(rest, body_width)
        .into_iter()
        .enumerate()
        .map(|(index, row)| Line::from(vec![Span::styled(if index == 0 { mark } else { "    " }, Style::default().fg(color)), Span::styled(row, Style::default().fg(p.paper))]))
        .collect();
    if !body.trim().is_empty() {
        let (kept, cut) = text::clip_chars(body, if expanded { OUTPUT_CLIP_EXPANDED } else { OUTPUT_CLIP });
        let kept = if expanded { kept.to_string() } else { kept.split_whitespace().collect::<Vec<_>>().join(" ") };
        let shown = if cut > 0 { format!("{kept} +{cut} chars") } else { kept };
        let faint = Style::default().fg(if mark == "  × " { p.danger } else { p.muted });
        rows.extend(text::wrap_text(&shown, body_width).into_iter().map(|row| Line::from(Span::styled(format!("    {row}"), faint))));
    }
    rows
}

fn transcript_rows(app: &App, width: usize, p: Palette) -> Vec<Line<'static>> {
    let mut rows = Vec::new();
    for line in &app.lines {
        let entry = entry_rows(line, width, app.expand_tools, p);
        // What you said and what it answered get air above them. Steps stay together.
        let spoken = line.starts_with("you  ") || line.starts_with("ai   ");
        if spoken && rows.last().is_some_and(|row: &Line| row.width() > 0) {
            rows.push(Line::default());
        }
        rows.extend(entry);
    }
    rows
}

fn transcript_row_count(app: &App, width: usize) -> usize {
    transcript_rows(app, width, palette(app.fx.light)).len()
}

/// Check mark drawn as a stroke: the down stroke, then the up stroke, then the settled glyph.
fn check_frame(progress: f32) -> &'static str {
    if progress < 0.34 {
        "╲ "
    } else if progress < 0.67 {
        "╲╱"
    } else {
        "✓ "
    }
}

/// Where everything goes in one frame. Empty rectangles are not drawn.
#[derive(Default)]
struct Regions {
    home: bool,
    banner: Rect,
    header: Rect,
    rule: Rect,
    transcript: Rect,
    side: Rect,
    activity: Rect,
    slash: Rect,
    todos: Rect,
    composer: Rect,
    tips: Rect,
    status: Rect,
}

/// Commands that match what is typed: the CLI's own first, then the engine's.
fn slash_menu(app: &App) -> Vec<(String, String)> {
    let Some(rest) = app.input.strip_prefix('/').filter(|rest| !rest.contains('\n')) else { return Vec::new() };
    let own = |rows: Vec<(&str, &str)>, before: &str| rows.into_iter().map(|(name, help)| (format!("{before}{name}"), help.to_string())).collect();
    fn pairs(rows: &[(String, String)]) -> Vec<(&str, &str)> {
        rows.iter().map(|(name, help)| (name.as_str(), help.as_str())).collect()
    }
    let Some((name, typed)) = rest.split_once(' ') else {
        if text::command_word(&app.input).is_none() && !rest.is_empty() {
            return Vec::new();
        }
        let mut found: Vec<(String, String)> = own(text::best_fits(rest, &SLASH), "");
        found.extend(own(text::best_fits(rest, &pairs(&app.commands)), ""));
        found.extend::<Vec<_>>(own(text::best_fits(rest, &pairs(&app.lists.skills)), "/"));
        // What is typed in full or begins a name goes before what only mentions it.
        found.sort_by_key(|(name, help)| text::fit(name, help, rest));
        return found;
    };
    let models: Vec<(&str, &str)>;
    let efforts: Vec<(&str, &str)>;
    let rows: Vec<(&str, &str)> = match name {
        "model" => {
            models = app.lists.models.iter().map(|row| (row.route.as_str(), row.about.as_str())).collect();
            models
        }
        "effort" => {
            let levels = app.lists.models.iter().find(|row| row.route == app.model).map(|row| row.efforts.as_slice()).unwrap_or_default();
            efforts = if levels.is_empty() { Vec::new() } else { std::iter::once(("auto", "what the model does by itself")).chain(levels.iter().map(|level| (level.as_str(), ""))).collect() };
            efforts
        }
        "mode" => MODE_HELP.to_vec(),
        "memory" => vec![("add", "save a note for this folder: /memory add <text>")],
        "jobs" => vec![("stop", "stop a running command: /jobs stop <id>")],
        "update" => vec![("check", "look for a new InfaixCode"), ("install", "leave and get it"), ("models", "ask your providers for their newest models"), ("skills", "look for newer extensions")],
        "mouse" => vec![("on", "click models, effort, mode and rows"), ("off", "the terminal selects text as usual")],
        "trust" => vec![("on", "scripts, hooks and tools of this folder may run"), ("off", "nothing of this folder runs by itself")],
        "skill" | "use" => pairs(&app.lists.skills),
        "open" => pairs(&app.lists.sessions),
        "run" => pairs(&app.lists.tasks),
        _ => return Vec::new(),
    };
    own(text::best_fits(typed, &rows), &format!("/{name} "))
}

fn menu_choice(app: &App) -> Option<(String, String)> {
    let rows = slash_menu(app);
    let at = app.menu_idx.min(rows.len().saturating_sub(1));
    rows.into_iter().nth(at)
}

const TIPS: [(&str, &str); 5] = [("Ctrl+P", "commands"), ("Ctrl+N", "model"), ("Ctrl+E", "effort"), ("Shift+Tab", "mode"), ("Ctrl+R", "sessions")];
/// Rows the activity view may take, and the height a window needs before it takes more than one.
const ACTIVITY_ROWS: usize = 8;
const ACTIVITY_FROM: u16 = 20;

fn regions(area: Rect, app: &App) -> Regions {
    let matches = if app.pending_approval.is_some() { 0 } else { slash_menu(app).len() };
    // A question can be about the text above it, so it takes its own room and covers nothing.
    let asks = app.picker.as_ref().filter(|picker| picker.kind == Kind::Confirm).map_or(0, |picker| picker.window(usize::MAX).len() as u16 + 2);
    let slash_height = if matches == 0 { asks } else { matches.min(MENU_ROWS) as u16 + 2 };
    if at_home(app) {
        return home_regions(area, app, slash_height);
    }
    let side_width = if area.width >= SIDE_FROM { SIDE_WIDTH } else { 0 };
    let main = area.width - side_width;
    let todo_height = if app.todos.is_empty() || side_width > 0 { 0 } else { (app.todos.len() as u16) + 2 };
    let most = if area.height >= ACTIVITY_FROM { ACTIVITY_ROWS.min(area.height as usize / 4) } else { 1 };
    let activity_height = activity_lines(app, palette(app.fx.light), main.saturating_sub(2) as usize, most).len() as u16;
    let rows = Layout::default()
        .direction(Direction::Vertical)
        .constraints([Constraint::Length(1), Constraint::Length(1), Constraint::Min(6), Constraint::Length(1)])
        .split(area);
    let column = Rect { width: main, ..rows[2] };
    let chunks = Layout::default()
        .direction(Direction::Vertical)
        .constraints([
            Constraint::Min(3),
            Constraint::Length(activity_height),
            Constraint::Length(slash_height),
            Constraint::Length(todo_height),
            Constraint::Length(composer_height(app, main)),
        ])
        .split(column);
    Regions {
        header: rows[0],
        rule: rows[1],
        transcript: chunks[0],
        side: Rect { x: area.x + main, width: side_width, ..rows[2] },
        activity: chunks[1],
        slash: chunks[2],
        todos: chunks[3],
        composer: chunks[4],
        status: rows[3],
        ..Regions::default()
    }
}

/// The start screen: the wordmark with the message box under it, in the middle of the window.
fn home_regions(area: Rect, app: &App, slash_height: u16) -> Regions {
    let box_width = area.width.saturating_sub(4).min(HOME_WIDTH).max(area.width.min(20));
    let box_height = composer_height(app, box_width);
    let room = area.height.saturating_sub(box_height + 5);
    let art = banner::wordmark(area.width.saturating_sub(4) as usize, room as usize, false, 1.0);
    let art_height = (art.len() as u16).min(room);
    let used = art_height + 2 + box_height + 2;
    let top = area.y + area.height.saturating_sub(1).saturating_sub(used) / 2;
    let x = area.x + (area.width - box_width) / 2;
    let art_width = art.iter().map(Line::width).max().unwrap_or(0) as u16;
    let composer = Rect { x, y: top + art_height + 2, width: box_width, height: box_height };
    let under = composer.y + composer.height;
    let below = (area.y + area.height).saturating_sub(under + 1);
    // The menu opens downwards when it fits, else over the wordmark.
    let slash = if slash_height == 0 {
        Rect::default()
    } else if slash_height <= below {
        Rect { x, y: under, width: box_width, height: slash_height }
    } else {
        let height = slash_height.min(composer.y - area.y);
        Rect { x, y: composer.y - height, width: box_width, height }
    };
    Regions {
        home: true,
        banner: Rect { x: area.x + area.width.saturating_sub(art_width) / 2, y: top, width: art_width.min(area.width), height: art_height },
        // Kept for scrolling and toasts, which need a place on every screen.
        transcript: Rect { height: top.saturating_sub(area.y), ..area },
        composer,
        slash,
        tips: Rect { x, y: under + 1, width: box_width, height: below.min(1) },
        status: Rect { y: area.y + area.height.saturating_sub(1), height: area.height.min(1), ..area },
        ..Regions::default()
    }
}

/// The composer grows with its wrapped text up to COMPOSER_MAX_ROWS; an approval takes its detail rows.
fn composer_height(app: &App, width: u16) -> u16 {
    if let Some(approval) = &app.pending_approval {
        let inner = width.saturating_sub(2) as usize;
        let rows = text::approval_rows(&approval.tool, &approval.command, &approval.path, &approval.url, &approval.change, &approval.reason, inner);
        return rows.len().clamp(1, APPROVAL_MAX_ROWS) as u16 + 2;
    }
    let layout = text::input_layout(&app.input, app.cursor, width.saturating_sub(4) as usize);
    layout.rows.len().clamp(1, COMPOSER_MAX_ROWS) as u16 + 3
}

/// Left and right parts of one row. The left one is cut when both do not fit.
fn split_row(left: Vec<Span<'static>>, right: Vec<Span<'static>>, width: usize) -> Line<'static> {
    let room = width.saturating_sub(spans_width(&right));
    let mut spans = Vec::new();
    let mut used = 0;
    for span in left {
        let wide = text::display_width(&span.content);
        if used + wide > room {
            let cut = text::take_width(&span.content, room.saturating_sub(used));
            used += text::display_width(&cut);
            spans.push(Span::styled(cut, span.style));
            break;
        }
        used += wide;
        spans.push(span);
    }
    spans.push(Span::raw(" ".repeat(room.saturating_sub(used))));
    spans.extend(right);
    Line::from(spans)
}

fn header_line(app: &App, p: Palette, width: usize) -> Line<'static> {
    let title = if app.title.is_empty() { "New session".to_string() } else { app.title.clone() };
    let left = vec![
        Span::styled(" INFAIXCODE  ", Style::default().fg(p.accent).add_modifier(Modifier::BOLD)),
        Span::styled(title, Style::default().fg(p.paper)),
    ];
    let folder = text::truncate_left(&app.project, width / 3);
    split_row(left, vec![Span::styled(format!("  {folder} "), Style::default().fg(p.muted))], width)
}

fn gauge(pct: u32, p: Palette) -> Vec<Span<'static>> {
    let filled = ((pct.min(100) as usize) + 5) / 10;
    vec![
        Span::styled("▰".repeat(filled), Style::default().fg(if pct > 80 { p.danger } else { p.accent })),
        Span::styled("▱".repeat(10 - filled), Style::default().fg(p.line)),
        Span::styled(format!(" {pct}%"), Style::default().fg(p.muted)),
    ]
}

/// What is going on, and for how long.
fn status_spans(app: &App, p: Palette) -> Vec<Span<'static>> {
    let mut spans = vec![Span::raw(" ")];
    if app.status == "done" {
        if let Some(at) = app.fx.settled_at {
            spans.push(Span::styled(check_frame(app.fx.progress(at, CHECK_MS)), Style::default().fg(p.ok)));
        }
    }
    if app.running {
        spans.push(state_mark(app, if app.pending_approval.is_some() { State::Waiting } else { State::Working }, p));
    }
    let color = if app.status == "error" { p.danger } else { p.muted };
    spans.push(Span::styled(decode(&app.status, app.fx.status_at, app.fx.reduced), Style::default().fg(color)));
    spans
}

/// The side panel: what this session is, holds, costs and changed.
fn side_lines(app: &App, p: Palette, width: usize, height: usize) -> Vec<Line<'static>> {
    let head = |text: &str| Line::from(Span::styled(text.to_string(), Style::default().fg(p.paper).add_modifier(Modifier::BOLD)));
    let faint = |text: String| Line::from(Span::styled(text, Style::default().fg(p.muted)));
    let mut out = vec![head("Context")];
    match app.ctx {
        Some(pct) => out.push(Line::from(gauge(pct, p))),
        None => out.push(faint("Shown after the first answer".into())),
    }
    out.push(faint(format!("${:.4} spent", app.fx.cost())));
    let tokens = app.activity.tokens();
    if tokens.total() > 0 {
        out.push(faint(format!("{}{} tokens this task", if tokens.estimated || app.live { "About " } else { "" }, activity::thousands(tokens.total()))));
    }
    if !app.todos.is_empty() {
        out.push(Line::default());
        out.push(head("Plan"));
        for todo in &app.todos {
            let (mark, color, text) = todo_parts(todo, p);
            for (index, row) in text::wrap_text(text, width.saturating_sub(2)).into_iter().take(2).enumerate() {
                out.push(Line::from(vec![Span::styled(if index == 0 { mark } else { "  " }, Style::default().fg(color)), Span::styled(row, Style::default().fg(p.paper))]));
            }
        }
    }
    out.push(Line::default());
    out.push(head("Changed files"));
    if app.changed.is_empty() {
        out.push(faint("None yet".into()));
    }
    let room = height.saturating_sub(out.len() + 6).max(3);
    for (mark, path) in app.changed.iter().take(room) {
        let color = match mark {
            '+' => p.ok,
            '-' => p.danger,
            _ => p.accent,
        };
        out.push(Line::from(vec![Span::styled(format!("{mark} "), Style::default().fg(color)), Span::styled(text::truncate_left(path, width.saturating_sub(2)), Style::default().fg(p.paper))]));
    }
    if app.changed.len() > room {
        out.push(faint(format!("and {} more", app.changed.len() - room)));
    }
    if !app.skills.is_empty() {
        out.push(Line::default());
        out.push(head("Pinned skills"));
        out.extend(app.skills.iter().map(|skill| faint(text::take_width(skill, width))));
    }
    out.push(Line::default());
    out.push(faint(format!("Session {}", tail6(&app.session_id))));
    out
}

fn todo_parts(todo: &str, p: Palette) -> (&'static str, Color, &str) {
    let (status, text) = todo.split_once(' ').unwrap_or(("pending", todo));
    match status {
        "completed" | "done" => ("✓ ", p.ok, text),
        "in_progress" | "doing" => ("◐ ", p.accent, text),
        _ => ("○ ", p.muted, text),
    }
}

fn spans_width(spans: &[Span]) -> usize {
    spans.iter().map(|span| text::display_width(&span.content)).sum()
}

/// Mode, model and effort under the message box. Each opens its list on a click, or with the key in the hints.
fn choices(app: &App, p: Palette, at: Rect) -> Vec<Span<'static>> {
    let mut spans = Vec::new();
    let effort = app.lists.models.iter().find(|row| row.route == app.model && !row.efforts.is_empty()).map(|row| format!("effort {}", row.effort.as_deref().unwrap_or("auto")));
    let model = if app.model == models::AUTO { "Automatic".to_string() } else { app.model.clone() };
    for (kind, text, style) in [
        (Kind::Mode, Some(app.mode.clone()), Style::default().fg(p.accent).add_modifier(Modifier::BOLD)),
        (Kind::Models, Some(model), Style::default().fg(p.paper)),
        (Kind::Effort, effort, Style::default().fg(p.paper)),
    ] {
        let Some(text) = text else { continue };
        let x = spans_width(&spans) as u16;
        let label = format!("{} ▾", clean(&text));
        let width = (text::display_width(&label) as u16).min(at.width.saturating_sub(x));
        if width > 0 {
            app.hits.borrow_mut().push((Rect { x: at.x + x, width, ..at }, Hit::Open(kind)));
        }
        spans.push(Span::styled(label, style));
        spans.push(Span::raw("  "));
    }
    spans
}

/// The open list, right above the message box, or below it where there is more room.
fn draw_picker(frame: &mut ratatui::Frame, app: &App, picker: &Picker, composer: Rect, p: Palette) {
    let area = frame.area();
    let shown = picker.shown();
    let filtered = picker.rows.len() > 6 || !picker.filter.is_empty();
    let extra = 2 + u16::from(filtered);
    let lines = picker.window(usize::MAX).len().max(1) as u16;
    let above = composer.y.saturating_sub(area.y);
    let below = (area.y + area.height).saturating_sub(composer.y + composer.height + 1);
    let up = above >= below || above >= lines + extra;
    let height = (lines + extra).min(PICKER_ROWS).min(if up { above } else { below });
    if height <= extra || area.width < 12 {
        return;
    }
    let width = composer.width.min(PICKER_WIDTH);
    let rect = Rect { x: composer.x, y: if up { composer.y - height } else { composer.y + composer.height }, width, height };
    let inner = width.saturating_sub(2) as usize;
    let keys = match picker.kind {
        Kind::Models => "Enter picks, Ctrl+F marks a favourite, Esc closes",
        Kind::Skills => "Enter pins or unpins, Esc closes",
        Kind::Confirm => "Enter picks, PgUp reads above, Esc closes",
        _ => "Enter picks, Esc closes",
    };
    let title = format!(" {}  ", text::take_width(&clean(&picker.title), inner.saturating_sub(4)));
    let foot = if text::display_width(keys) + 4 <= inner { format!(" {keys} ") } else { String::new() };
    let mut rows = Vec::new();
    if filtered {
        let left = if picker.filter.is_empty() { Span::styled("Type to narrow the list", Style::default().fg(p.muted)) } else { Span::styled(clean(&picker.filter), Style::default().fg(p.paper)) };
        rows.push(split_row(vec![Span::raw(" "), left], vec![Span::styled(format!("{} ", shown.len()), Style::default().fg(p.muted))], inner));
    }
    if shown.is_empty() {
        rows.push(Line::from(Span::styled(" Nothing fits. Backspace takes letters back.", Style::default().fg(p.muted))));
    }
    app.hits.borrow_mut().push((rect, Hit::Nothing));
    let wide = shown.iter().map(|&at| text::display_width(&picker.rows[at].label)).max().unwrap_or(0).min(inner * 3 / 5);
    for (entry, nth) in picker.window((height - extra) as usize) {
        let at = match entry {
            Entry::Head(at) => {
                rows.push(Line::from(Span::styled(format!(" {}", clean(&picker.rows[at].group)), Style::default().fg(p.muted).add_modifier(Modifier::BOLD))));
                continue;
            }
            Entry::Row(at) => at,
        };
        let (row, chosen) = (&picker.rows[at], nth == picker.at);
        app.hits.borrow_mut().push((Rect { x: rect.x, y: rect.y + 1 + rows.len() as u16, width, height: 1 }, Hit::Pick(nth)));
        let label = text::take_width(&clean(&row.label), wide);
        let gap = " ".repeat(wide.saturating_sub(text::display_width(&label)) + 2);
        let spans = vec![
            Span::styled(if chosen { "› " } else { "  " }, Style::default().fg(p.accent)),
            Span::styled(if row.on { "● " } else if row.star { "+ " } else { "  " }, Style::default().fg(p.accent)),
            Span::styled(label, Style::default().fg(if chosen { p.accent } else { p.paper }).add_modifier(if row.on { Modifier::BOLD } else { Modifier::empty() })),
            Span::raw(gap),
            Span::styled(clean(&row.about), Style::default().fg(p.muted)),
        ];
        rows.push(split_row(spans, Vec::new(), inner).style(Style::default().bg(if chosen { p.code } else { p.panel })));
    }
    frame.render_widget(Clear, rect);
    frame.render_widget(Paragraph::new(rows).block(panel(&title, true, p).title_bottom(Span::styled(foot, Style::default().fg(p.muted)))), rect);
    if filtered {
        frame.set_cursor_position((rect.x + 2 + text::display_width(&picker.filter).min(inner.saturating_sub(2)) as u16, rect.y + 1));
    }
}

fn draw(frame: &mut ratatui::Frame, app: &App) {
    let p = palette(app.fx.light);
    let area = frame.area();
    frame.render_widget(Block::default().style(Style::default().bg(p.ground).fg(p.paper)), area);
    let geo = regions(area, app);
    app.hits.borrow_mut().clear();

    if geo.home {
        let reveal = ease_out(app.fx.progress(app.opened, REVEAL_MS));
        let art = banner::wordmark(area.width.saturating_sub(4) as usize, geo.banner.height as usize, app.fx.light, reveal);
        frame.render_widget(Paragraph::new(art), geo.banner);
        let mut tips = Vec::new();
        for (key, what) in TIPS {
            tips.push(Span::styled(key, Style::default().fg(p.paper)));
            tips.push(Span::styled(format!(" {what}   "), Style::default().fg(p.muted)));
        }
        while spans_width(&tips) > geo.tips.width as usize && tips.len() > 2 {
            tips.truncate(tips.len() - 2);
        }
        frame.render_widget(Paragraph::new(Line::from(tips)).alignment(Alignment::Center), geo.tips);
    }
    frame.render_widget(
        Paragraph::new(header_line(app, p, area.width as usize)).style(Style::default().bg(p.ground)),
        geo.header,
    );
    frame.render_widget(
        Paragraph::new(Span::styled("─".repeat(area.width as usize), Style::default().fg(p.line))),
        geo.rule,
    );
    if geo.side.width > 0 {
        let inside = geo.side.width.saturating_sub(4) as usize;
        frame.render_widget(
            Paragraph::new(side_lines(app, p, inside, geo.side.height as usize))
                .block(Block::default().borders(Borders::LEFT).border_style(Style::default().fg(p.line)).padding(Padding::new(2, 1, 0, 0))),
            geo.side,
        );
    }

    // Transcript: rows are wrapped first, then the window sits `scroll` rows above the bottom.
    let visible = geo.transcript.height as usize;
    let width = geo.transcript.width.saturating_sub(2) as usize;
    let rows = if geo.home { Vec::new() } else { transcript_rows(app, width, p) };
    let scroll = text::scroll_clamp(app.scroll, rows.len(), visible);
    let end = rows.len() - scroll;
    let start = end.saturating_sub(visible);
    frame.render_widget(
        Paragraph::new(rows[start..end].to_vec())
            .block(Block::default().padding(Padding::horizontal(1)))
            .style(Style::default().bg(p.ground)),
        geo.transcript,
    );
    if scroll > 0 && app.new_lines > 0 {
        let note = Rect {
            x: geo.transcript.x,
            y: geo.transcript.y + geo.transcript.height.saturating_sub(1),
            width: geo.transcript.width,
            height: 1,
        };
        frame.render_widget(Clear, note);
        frame.render_widget(
            Paragraph::new(Span::styled(
                format!("{} new lines, End to jump", app.new_lines),
                Style::default().fg(p.accent).add_modifier(Modifier::BOLD),
            ))
            .alignment(Alignment::Right),
            note,
        );
    }

    if geo.activity.height > 0 {
        let inside = geo.activity.width.saturating_sub(2) as usize;
        frame.render_widget(Paragraph::new(activity_lines(app, p, inside, geo.activity.height as usize)).block(Block::default().padding(Padding::horizontal(1))), geo.activity);
    }

    let matches = if app.pending_approval.is_some() {
        Vec::new()
    } else {
        slash_menu(app)
    };
    if !matches.is_empty() {
        let chosen = app.menu_idx.min(matches.len() - 1);
        let fits = geo.slash.height.saturating_sub(2) as usize;
        let first = (chosen + 1).saturating_sub(fits);
        let name_width = matches.iter().map(|(cmd, _)| cmd.len()).max().unwrap_or(0).min(40) + 2;
        let items: Vec<ListItem> = matches
            .iter()
            .enumerate()
            .skip(first)
            .take(fits)
            .map(|(index, (cmd, help))| {
                let on = index == chosen;
                app.hits.borrow_mut().push((Rect { x: geo.slash.x, y: geo.slash.y + 1 + (index - first) as u16, width: geo.slash.width, height: 1 }, Hit::Menu(index)));
                ListItem::new(Line::from(vec![
                    Span::styled(if on { "› " } else { "  " }, Style::default().fg(p.accent)),
                    Span::styled(format!("{cmd:<name_width$}"), Style::default().fg(if on { p.accent } else { p.paper })),
                    Span::styled(clean(help), Style::default().fg(p.muted)),
                ]))
                .style(Style::default().bg(if on { p.code } else { p.panel }))
            })
            .collect();
        let title = format!(" Commands  {} of {}, Enter picks, Esc closes ", chosen + 1, matches.len());
        frame.render_widget(Clear, geo.slash);
        frame.render_widget(List::new(items).block(panel(&title, true, p)), geo.slash);
    }

    if geo.todos.height > 0 {
        let items: Vec<ListItem> = app
            .todos
            .iter()
            .map(|todo| {
                let (mark, color, text) = todo_parts(todo, p);
                ListItem::new(Line::from(vec![
                    Span::styled(mark, Style::default().fg(color)),
                    Span::styled(text.to_string(), Style::default().fg(p.paper)),
                ]))
            })
            .collect();
        frame.render_widget(List::new(items).block(panel(" Plan ", false, p)), geo.todos);
    }

    if let Some(approval) = &app.pending_approval {
        let inner = geo.composer.width.saturating_sub(2) as usize;
        let rows = text::approval_rows(&approval.tool, &approval.command, &approval.path, &approval.url, &approval.change, &approval.reason, inner);
        let fits = geo.composer.height.saturating_sub(2) as usize;
        let top = approval.scroll.get().min(rows.len().saturating_sub(fits));
        approval.scroll.set(top);
        let below = rows.len().saturating_sub(top + fits);
        if below == 0 && fits > 0 {
            approval.read.set(true);
        }
        let more = match app.waiting_approvals.len() {
            0 => String::new(),
            n => format!("({n} more waiting) "),
        };
        let title = if approval.busy {
            format!(" Needs your OK  sending your answer {more}")
        } else if below > 0 {
            format!(" Needs your OK  {below} more rows, Down to read, n denies {more}")
        } else {
            format!(" Needs your OK  y allows, n denies {more}")
        };
        let lines: Vec<Line> = rows
            .into_iter()
            .skip(top)
            .take(fits)
            .map(|row| Line::from(Span::styled(row, Style::default().fg(p.paper))))
            .collect();
        frame.render_widget(
            Paragraph::new(lines).block(panel(&title, true, p).border_style(Style::default().fg(p.danger))),
            geo.composer,
        );
    } else {
        // A filled box with a bar on its left. The bar is the state: accent when it takes text, grey while a turn runs.
        let area = geo.composer;
        let inner = area.width.saturating_sub(4) as usize;
        let shown_rows = area.height.saturating_sub(3) as usize;
        let layout = text::input_layout(&app.input, app.cursor, inner);
        let top = text::view_top(layout.row, shown_rows);
        let mut rows = vec![Line::default()];
        if app.input.is_empty() {
            let hint = if app.running { "Working. Type to tell it something, Esc stops it" } else { "Ask for a change, or type / for commands" };
            rows.push(Line::from(Span::styled(text::take_width(hint, inner), Style::default().fg(p.muted))));
        } else {
            rows.extend(layout.rows.iter().skip(top).take(shown_rows).map(|row| Line::from(Span::styled(row.clone(), Style::default().fg(p.paper)))));
        }
        while rows.len() < area.height.saturating_sub(1) as usize {
            rows.push(Line::default());
        }
        let mut right = Vec::new();
        if geo.side.width == 0 && !geo.home {
            right.extend(app.ctx.map(|pct| gauge(pct, p)).unwrap_or_default());
            right.push(Span::styled(format!("  ${:.4}", app.fx.cost()), Style::default().fg(p.muted)));
        }
        let left = choices(app, p, Rect { x: area.x + 2, y: area.y + area.height.saturating_sub(2), width: inner as u16, height: 1 });
        if spans_width(&left) + spans_width(&right) + 2 > inner {
            right.clear();
        }
        rows.truncate(area.height.saturating_sub(2) as usize);
        rows.push(split_row(left, right, inner));
        rows.push(Line::default());
        let bar: Vec<Line> = (0..area.height).map(|_| Line::from(Span::styled("▌", Style::default().fg(if app.running { p.line } else { p.accent })))).collect();
        frame.render_widget(Clear, area);
        frame.render_widget(Block::default().style(Style::default().bg(p.panel)), area);
        frame.render_widget(Paragraph::new(bar), Rect { width: area.width.min(1), ..area });
        frame.render_widget(Paragraph::new(rows), Rect { x: area.x + 2.min(area.width), width: inner as u16, ..area });
        if app.picker.is_none() {
            let col = layout.col.min(inner.saturating_sub(1)) as u16;
            let row = (layout.row - top) as u16;
            frame.set_cursor_position((area.x + 2 + col, area.y + 1 + row));
        }
    }

    let width = geo.status.width as usize;
    let hints: &[(&str, &str)] = if app.pending_approval.is_some() {
        &[("y", "allow"), ("n", "deny")]
    } else if app.running { &[("Esc", "stop"), ("Ctrl+O", "full output")] } else { &[("Ctrl+P", "commands"), ("Ctrl+N", "model"), ("Ctrl+E", "effort")] };
    let mut right = Vec::new();
    if geo.home {
        right.push(Span::styled(concat!("infaix ", env!("CARGO_PKG_VERSION"), " "), Style::default().fg(p.muted)));
    } else {
        for (key, what) in hints {
            right.push(Span::styled(key.to_string(), Style::default().fg(p.paper)));
            right.push(Span::styled(format!(" {what}  "), Style::default().fg(p.muted)));
        }
    }
    let left = if geo.home && app.status == "idle" {
        vec![Span::styled(format!(" {}", text::truncate_left(&app.project, width.saturating_sub(16))), Style::default().fg(p.muted))]
    } else {
        status_spans(app, p)
    };
    if spans_width(&left) + spans_width(&right) > width {
        right.clear();
    }
    frame.render_widget(Paragraph::new(split_row(left, right, width)).style(Style::default().bg(p.ground)), geo.status);

    if let Some(picker) = &app.picker {
        draw_picker(frame, app, picker, geo.composer, p);
    }

    // Toast stack, top right: newest on top, slides in, collapses as it leaves.
    let width = 46.min(area.width.saturating_sub(2));
    let mut y = geo.transcript.y;
    for toast in app.fx.toasts.iter().rev() {
        let enter = ease_out(app.fx.progress(toast.born, 200));
        let collapse = toast.closing.map(|at| app.fx.progress(at, COLLAPSE_MS)).unwrap_or(0.0);
        let height = (3.0 * (1.0 - collapse)).round() as u16;
        if height == 0 || (y + height > geo.composer.y && !geo.home) {
            continue;
        }
        let slide = ((1.0 - enter) * width as f32 / 2.0) as u16;
        let x = area.width.saturating_sub(width + 1) + slide;
        let rect = Rect { x, y, width: width.saturating_sub(slide), height };
        let color = if toast.danger { p.danger } else { p.accent };
        frame.render_widget(Clear, rect);
        frame.render_widget(
            Paragraph::new(Span::styled(toast.text.clone(), Style::default().fg(p.paper)))
                .block(
                    Block::default()
                        .borders(if height >= 3 { Borders::ALL } else { Borders::TOP | Borders::BOTTOM })
                        .border_type(BorderType::Rounded)
                        .border_style(Style::default().fg(color))
                        .style(Style::default().bg(p.panel)),
                ),
            rect,
        );
        y += height;
    }

    // Dark/light wipe: the next skin's ground sweeps left to right, then the skin swaps.
    if let Some(start) = app.fx.wipe {
        let next = palette(!app.fx.light);
        let cols = (area.width as f32 * ease_in_out(app.fx.progress(start, WIPE_MS))) as u16;
        if cols > 0 {
            let rect = Rect { x: 0, y: 0, width: cols.min(area.width), height: area.height };
            frame.render_widget(Clear, rect);
            frame.render_widget(Block::default().style(Style::default().bg(next.ground)), rect);
            if cols < area.width {
                let edge = Rect { x: cols, y: 0, width: 1, height: area.height };
                frame.render_widget(Block::default().style(Style::default().bg(next.accent)), edge);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_app() -> App {
        let (jobs, _) = mpsc::channel();
        App {
            commands: vec![("/ecc:plan".into(), "Plan first".into())],
            lists: Lists::default(),
            update: false,
            project: ".".into(),
            session_id: "s".into(),
            model: "echo/echo".into(),
            mode: "default".into(),
            ctx: None,
            cost_usd: 0.0,
            status: "idle".into(),
            lines: Vec::new(),
            live: false,
            todos: Vec::new(),
            input: String::new(),
            cursor: 0,
            history: Vec::new(),
            history_idx: None,
            running: true,
            pending_approval: None,
            waiting_approvals: Vec::new(),
            unread: Vec::new(),
            quit_armed: None,
            scroll: 0,
            new_lines: 0,
            expand_tools: false,
            picker: None,
            activity: Activity::default(),
            hits: Default::default(),
            mouse: true,
            first_prompt: None,
            fx: Fx::default(),
            skills: Vec::new(),
            suggestions: None,
        memory: notes::Memory::default(),
            jobs,
            quit: false,
            menu_idx: 0,
            title: "A test".into(),
            changed: Vec::new(),
            calls: Vec::new(),
            run_at: None,
            opened: Instant::now(),
            depth: Depth::Full,
            view_w: 80,
            view_h: 10,
        }
    }

    #[test]
    fn memory_and_jobs_are_commands_that_take_words() {
        assert!(SLASH.iter().any(|(name, _)| *name == "/memory") && SLASH.iter().any(|(name, _)| *name == "/jobs"));
        assert!(TAKES.contains(&"/memory") && TAKES.contains(&"/jobs"), "/memory add <text> is a command, not a sentence");
        assert!(OPENS_LIST.contains(&"/memory") && OPENS_LIST.contains(&"/jobs"));
        let mut app = test_app();
        app.input = "/memory ".into();
        assert_eq!(slash_menu(&app).into_iter().map(|(name, _)| name).collect::<Vec<_>>(), ["/memory add"]);
        app.input = "/jobs ".into();
        assert_eq!(slash_menu(&app).into_iter().map(|(name, _)| name).collect::<Vec<_>>(), ["/jobs stop"]);
    }

    #[test]
    fn a_new_suggestion_is_announced_once() {
        let mut app = test_app();
        let learn = |ids: &[&str]| notes::Memory { waiting: ids.iter().map(|id| notes::Item { id: id.to_string(), text: "Use pnpm".into(), ..Default::default() }).collect(), ..Default::default() };
        // The first read only remembers what waits already.
        apply_outcome(&mut app, Outcome::Memory { result: Ok(learn(&["n2"])), open: false });
        assert!(app.lines.is_empty());
        apply_outcome(&mut app, Outcome::Memory { result: Ok(learn(&["n2"])), open: false });
        assert!(app.lines.is_empty(), "the same suggestion is not new");
        apply_outcome(&mut app, Outcome::Memory { result: Ok(learn(&["n2", "n3"])), open: false });
        assert_eq!(app.lines, [notes::WANTS_MEMORY]);
    }

    #[test]
    fn the_background_commands_open_only_for_their_chat() {
        let mut app = test_app();
        apply_outcome(&mut app, Outcome::Jobs { session: "other".into(), result: Ok(Vec::new()) });
        assert!(app.lines.is_empty() && app.picker.is_none());
        apply_outcome(&mut app, Outcome::Jobs { session: "s".into(), result: Ok(Vec::new()) });
        assert_eq!(app.lines, [notes::NO_JOBS]);
        let job = notes::Job { id: "cmd_1".into(), command: "npm run dev".into(), running: true, exit: String::new() };
        apply_outcome(&mut app, Outcome::Jobs { session: "s".into(), result: Ok(vec![job]) });
        assert_eq!(app.picker.as_ref().expect("the list opens").rows[0].value, "/jobs stop cmd_1");
    }

    #[test]
    fn the_question_about_a_skill_covers_none_of_it() {
        let mut app = test_app();
        app.lines = (0..60).map(|n| format!("line {n}")).collect();
        let body = (1..=8).map(|n| format!("S{n}")).chain(["LAST-STEP push --force".to_string()]).collect::<Vec<_>>().join("\n");
        app.memory = notes::read_memory(&json!({ "drafts": [{ "id": "d1", "name": "ship", "description": "Ships", "body": body, "replaces": true }] }));
        memory_cmd(&mut app, "draft d1");
        for (width, height) in [(90, 30), (130, 40)] {
            let shown = screen(&app, width, height).0.join("\n");
            for text in ["S1", "S8", "LAST-STEP push --force", "replaces it", "Save this skill?", "Not now"] {
                assert!(shown.contains(text), "{text} is not on a screen of {width}x{height}:\n{shown}");
            }
        }
    }

    #[test]
    fn a_suggestion_asks_before_it_is_kept_or_forgotten() {
        let mut app = test_app();
        memory_cmd(&mut app, "decide n2");
        assert!(app.picker.is_none(), "nothing is asked about a note that was not read");
        app.lines.clear();
        app.memory = notes::read_memory(&json!({
            "kept": [{ "id": "n1", "text": "Use npm" }],
            "waiting": [{ "id": "n2", "text": "Use pnpm", "replaces": "n1" }],
            "drafts": [{ "id": "d1", "name": "ship", "description": "Ships", "body": "Step one\u{1b}[2J\nStep two" }],
        }));
        memory_cmd(&mut app, "draft d1");
        assert!(app.lines[0].contains("Step one") && app.lines[0].contains("\nStep two") && !app.lines[0].contains('\u{1b}'), "{}", app.lines[0]);
        app.picker = None;
        memory_cmd(&mut app, "decide n2");
        assert!(app.lines[1].contains("Use pnpm") && app.lines[1].contains("Use npm"), "the note it replaces is named");
        app.lines.clear();
        let picker = app.picker.take().expect("a question opens");
        assert_eq!((picker.kind, picker.rows[0].label.as_str(), picker.rows[1].value.as_str()), (Kind::Confirm, "Not now", "memory keep n2"));
        memory_cmd(&mut app, "forget n1");
        let picker = app.picker.take().expect("forgetting asks too");
        assert_eq!(picker.rows[1].value, "memory forget n1");
        memory_cmd(&mut app, "delete n1");
        assert_eq!(app.lines, [notes::MEMORY_USAGE]);
    }

    #[test]
    fn the_menu_lists_values_and_skills() {
        let mut app = test_app();
        app.lists = Lists {
            models: vec![ModelRow { route: "p/big".into(), about: "free".into(), efforts: vec!["low".into(), "high".into()], ..Default::default() }, ModelRow { route: "echo/echo".into(), about: "local".into(), ..Default::default() }],
            skills: vec![("tidy-up".into(), "Cleans code".into())],
            sessions: vec![("01AB".into(), "Fix login".into())],
            tasks: vec![("npm test".into(), "npm test".into())],
        };
        let rows = |app: &mut App, text: &str| {
            app.input = text.into();
            slash_menu(app).into_iter().map(|(name, _)| name).collect::<Vec<_>>()
        };
        assert_eq!(rows(&mut app, "/mod")[..2], ["/model", "/mode"]);
        assert_eq!(rows(&mut app, "/model big"), ["/model p/big"]);
        assert_eq!(rows(&mut app, "/tidy"), ["/tidy-up"]);
        assert_eq!(rows(&mut app, "/open login"), ["/open 01AB"]);
        assert_eq!(rows(&mut app, "/mode pl"), ["/mode plan"]);
        assert!(rows(&mut app, "/effort ").is_empty(), "this model has no levels");
        app.model = "p/big".into();
        assert_eq!(rows(&mut app, "/effort "), ["/effort auto", "/effort low", "/effort high"]);
        assert!(rows(&mut app, "/usr/bin is missing").is_empty());
    }

    fn picker(kind: Kind, names: &[&str]) -> Picker {
        Picker::new(kind, "A list", names.iter().map(|name| Row { value: name.to_string(), label: name.to_string(), about: "about it".into(), group: "Group".into(), on: *name == names[0], ..Default::default() }).collect())
    }

    fn working_app() -> App {
        let mut app = test_app();
        app.fx.reduced = true;
        for event in [
            json!({"type":"message.user","ts":"2026-12-26T10:00:00Z","payload":{"text":"go","skills":["ponytail"]}}),
            json!({"type":"usage.recorded","payload":{"inputTokens":1200,"outputTokens":30}}),
            json!({"type":"subagent.updated","ts":"2026-12-26T10:00:01Z","payload":{"id":"a","name":"scout","task":"look around","status":"working"}}),
            json!({"type":"subagent.updated","ts":"2026-12-26T10:00:01Z","payload":{"id":"b","name":"tester","task":"run tests","status":"working"}}),
            json!({"type":"tool.requested","payload":{"id":"1","name":"bash","arguments":{"command":"deploy --token abc123"}}}),
        ] {
            apply_event(&mut app, &event);
        }
        app.activity.hear_agent("a", "tool.requested", &json!({"name":"read","arguments":{"path":"src/a.ts"}}));
        app
    }

    #[test]
    fn the_activity_view_tells_states_apart_and_hides_secrets() {
        let mut app = working_app();
        let text = screen(&app, 100, 30).0.join("\n");
        for part in ["● Working", "1,200 tokens in, 30 out", "bash  deploy --token [hidden]", "ponytail", "scout", "read  src/a.ts", "tester", "run tests"] {
            assert!(text.contains(part), "{part}\n{text}");
        }
        assert!(!text.contains("abc123"));
        apply_event(&mut app, &json!({"type":"subagent.updated","ts":"2026-12-26T10:00:05Z","payload":{"id":"b","name":"tester","status":"failed"}}));
        apply_event(&mut app, &json!({"type":"approval.requested","payload":{"id":"q","sessionId":"a","request":{"tool":"bash","command":"curl -u me:abc123 x"}}}));
        let text = screen(&app, 100, 30).0.join("\n");
        assert!(text.contains("? Waiting for you") && text.contains("? scout  waiting for you") && text.contains("× tester  failed"), "{text}");
        assert!(text.contains("curl -u me:abc123 x"), "you judge the real command\n{text}");
        apply_event(&mut app, &json!({"type":"agent.settled","ts":"2026-12-26T10:00:09Z","payload":{"ok":true}}));
        assert_eq!(app.lines.last().unwrap(), "  done in 9s: 1,200 tokens in, 30 out, 1 step, 2 subagents");
        assert!(!screen(&app, 100, 30).0.join("\n").contains("● Working"));
    }

    #[test]
    fn without_colours_the_dot_still_moves_and_with_them_it_fades() {
        let mut app = working_app();
        app.fx.reduced = false;
        let marks = |app: &mut App| (0..16).map(|at| { app.opened = Instant::now() - Duration::from_millis(100 * at); state_mark(app, State::Working, DARK) }).collect::<Vec<_>>();
        let faded = marks(&mut app);
        assert!(faded.iter().all(|mark| mark.content == "● ") && faded.iter().any(|mark| mark.style != faded[0].style));
        app.depth = Depth::Plain;
        let plain = marks(&mut app);
        assert!(plain.iter().any(|mark| mark.content == "● ") && plain.iter().any(|mark| mark.content == "○ "));
    }

    #[test]
    fn lists_draw_in_every_window_and_a_click_finds_the_row_it_shows() {
        let names: Vec<String> = (0..30).map(|n| format!("model-{n}")).collect();
        let names: Vec<&str> = names.iter().map(String::as_str).collect();
        for home in [true, false] {
            for (width, height) in [(12, 6), (20, 8), (40, 12), (80, 24), (112, 30), (200, 60)] {
                let mut app = test_app();
                (app.fx.reduced, app.running) = (true, false);
                app.lines = if home { vec![EMPTY_HINT.into()] } else { vec!["you  hi".into()] };
                app.picker = Some(picker(Kind::Models, &names));
                app.picker.as_mut().unwrap().at = 29;
                let (rows, _) = screen(&app, width, height);
                for (place, hit) in app.hits.borrow().iter() {
                    assert!(place.right() <= width && place.bottom() <= height, "{width}x{height} {place:?}");
                    if let Hit::Pick(nth) = hit {
                        assert!(rows[place.y as usize].contains(&names[*nth][..names[*nth].len().min(4)]), "{width}x{height}\n{}", rows.join("\n"));
                    }
                }
                if height >= 24 {
                    assert!(rows.iter().any(|row| row.contains("› ") && row.contains("model-29")), "{width}x{height}\n{}", rows.join("\n"));
                }
            }
        }
    }

    #[test]
    fn mode_model_and_effort_can_be_clicked() {
        let mut app = test_app();
        app.running = false;
        app.lists.models = vec![ModelRow { route: "p/big".into(), efforts: vec!["high".into()], effort: Some("high".into()), ..Default::default() }];
        app.model = "p/big".into();
        let (rows, _) = screen(&app, 100, 30);
        let hits = app.hits.borrow();
        for (kind, text) in [(Kind::Mode, "default"), (Kind::Models, "p/big"), (Kind::Effort, "effort high")] {
            let place = hits.iter().find(|(_, hit)| *hit == Hit::Open(kind)).unwrap().0;
            let shown: String = rows[place.y as usize].chars().skip(place.x as usize).take(place.width as usize).collect();
            assert_eq!(shown, format!("{text} ▾"));
        }
    }

    #[test]
    fn questions_open_on_the_safe_answer_and_never_over_a_draft() {
        let mut app = test_app();
        app.input = "half a sen".into();
        ask(&mut app, "Install?", "update", "Install it", "");
        assert!(app.picker.is_none());
        app.input.clear();
        ask(&mut app, "Install?", "update", "Install it", "");
        // Typing must not move the other answer to the front.
        app.picker.as_mut().unwrap().typed('i');
        assert_eq!(app.picker.as_ref().unwrap().chosen().unwrap().value, "");
    }

    #[test]
    fn a_failed_script_shows_where() {
        let build = json!({ "command": "tsc", "exit": 2, "problems": [{ "file": "a.ts", "line": 3, "text": "no\u{1b}[2J" }] });
        assert_eq!(script_lines(&build), ["  fail  tsc ended with code 2", "        a.ts:3  no [2J"]);
        assert_eq!(script_lines(&json!({ "command": "tsc", "exit": 0 })), ["  ok    tsc"]);
    }

    fn screen(app: &App, width: u16, height: u16) -> (Vec<String>, Buffer) {
        let mut terminal = ratatui::Terminal::new(ratatui::backend::TestBackend::new(width, height)).unwrap();
        terminal.draw(|frame| draw(frame, app)).unwrap();
        let buffer = terminal.backend().buffer().clone();
        let rows = buffer.content.chunks(width as usize).map(|row| row.iter().map(|cell| cell.symbol()).collect::<String>()).collect();
        (rows, buffer)
    }

    #[test]
    fn every_window_size_draws_without_losing_the_message_box() {
        for home in [true, false] {
            for (width, height) in [(20, 8), (40, 12), (80, 24), (112, 30), (200, 60)] {
                let mut app = test_app();
                app.fx.reduced = true;
                app.running = false;
                app.lines = if home { vec![EMPTY_HINT.into()] } else { vec!["you  hi".into(), "ai   hello".into()] };
                let (rows, _) = screen(&app, width, height);
                let text = rows.join("\n");
                assert!(text.contains("default"), "{width}x{height} home={home}\n{text}");
                assert_eq!(home && height >= 24, text.contains('█'), "{width}x{height} home={home}\n{text}");
                assert_eq!(!home && width >= SIDE_FROM, text.contains("Changed files"));
            }
        }
    }

    #[test]
    fn a_result_replaces_the_line_that_announced_the_call() {
        let mut app = test_app();
        for (id, path) in [("1", "a.ts"), ("2", "b.ts")] {
            apply_event(&mut app, &json!({"type":"tool.requested","payload":{"id":id,"name":"read","arguments":{"path":path}}}));
        }
        apply_event(&mut app, &json!({"type":"tool.finished","payload":{"id":"2","name":"read","ok":true,"output":"two"}}));
        apply_event(&mut app, &json!({"type":"tool.finished","payload":{"id":"1","name":"read","ok":false,"output":"gone"}}));
        assert_eq!(app.lines, vec![format!("  fail  read  a.ts{OUTPUT_SEP}gone"), format!("  ok  read  b.ts{OUTPUT_SEP}two")]);
    }

    #[test]
    fn colours_follow_the_terminal() {
        let with = |pairs: &'static [(&'static str, &'static str)]| depth(move |name| pairs.iter().find(|(key, _)| *key == name).map(|(_, value)| value.to_string()));
        assert_eq!(with(&[("NO_COLOR", "1"), ("COLORTERM", "truecolor")]), Depth::Plain);
        assert_eq!(with(&[("COLORTERM", "truecolor")]), Depth::Full);
        if !cfg!(windows) {
            assert_eq!(with(&[("TERM_PROGRAM", "Apple_Terminal")]), Depth::Table);
        }
        assert_eq!(table_color(255, 255, 255), Color::Indexed(231));
        assert_eq!(table_color(8, 7, 12), Color::Indexed(232));
        let mut app = test_app();
        app.lines = vec!["you  hi".into()];
        for depth in [Depth::Plain, Depth::Table] {
            let (_, mut buffer) = screen(&app, 80, 24);
            adapt(&mut buffer, depth, DARK);
            assert!(buffer.content.iter().all(|cell| !matches!((cell.fg, cell.bg), (Color::Rgb(..), _) | (_, Color::Rgb(..)))));
        }
    }

    #[test]
    fn the_trace_reads_as_one_line_per_step() {
        let lines = trace_lines(&json!({
            "rows": [
                { "kind": "model", "title": "m", "state": "ok", "ms": 2500, "inputTokens": 10, "outputTokens": 2, "costUsd": 0.01, "estimated": true },
                { "kind": "tool", "title": "bash", "detail": "npm test", "state": "failed", "ms": 61000 }
            ],
            "dropped": 0,
            "totals": { "tools": 1, "failed": 1, "approvals": 0, "modelCalls": 1, "modelMs": 2500, "toolMs": 61000, "costUsd": 0.01 }
        }));
        assert_eq!(lines[0], "trace  ok        2.5 s  m  about 10 in, 2 out, $0.0100");
        assert_eq!(lines[1], "trace  fail  1 min 1 s  bash  npm test");
        assert_eq!(lines[2], "trace  1 model calls (2.5 s), 1 tool calls (1 min 1 s), 1 failed, 0 approvals, $0.0100");
        assert_eq!(trace_lines(&json!({ "rows": [] })).len(), 1);
    }

    #[test]
    fn ignores_key_release() {
        assert!(!accept_key(KeyEventKind::Release));
        assert!(accept_key(KeyEventKind::Press));
        assert!(accept_key(KeyEventKind::Repeat));
    }

    #[test]
    fn applies_user_and_assistant_events() {
        let mut app = test_app();
        apply_event(&mut app, &json!({"type":"message.user","payload":{"text":"hello"}}));
        apply_event(&mut app, &json!({"type":"message.assistant.delta","payload":{"text":"Echo"}}));
        apply_event(&mut app, &json!({"type":"message.assistant.final","payload":{"content":"Echo mode"}}));
        apply_event(&mut app, &json!({"type":"agent.settled","payload":{"ok":true}}));
        assert_eq!(app.lines[0], "you  hello");
        assert_eq!(app.lines[1], "ai   Echo mode");
        // A second answer straight after the first gets its own line.
        apply_event(&mut app, &json!({"type":"message.assistant.delta","payload":{"text":"part "}}));
        apply_event(&mut app, &json!({"type":"message.assistant.delta","payload":{"text":"two"}}));
        assert_eq!(app.lines[2], "ai   part two");
        apply_event(&mut app, &json!({"type":"message.assistant.final","payload":{"content":"part two"}}));
        assert_eq!(app.lines[1], "ai   Echo mode");
        assert_eq!(app.lines[2], "ai   part two");
        assert!(!app.running);
    }

    #[test]
    fn approval_carries_command_path_and_reason() {
        let mut app = test_app();
        apply_event(
            &mut app,
            &json!({"type":"approval.requested","payload":{"id":"ap1","request":{"tool":"bash","command":"git push","path":"","reason":"publishes"}}}),
        );
        let approval = app.pending_approval.as_ref().expect("approval");
        assert_eq!((approval.id.as_str(), approval.tool.as_str()), ("ap1", "bash"));
        assert_eq!(approval.command, "git push");
        assert_eq!(approval.reason, "publishes");
        assert!(app.lines.last().is_some_and(|line| line.contains("git push")));
    }

    #[test]
    fn long_tool_output_is_clipped_at_render_and_expands() {
        let output = "x".repeat(300);
        let line = format!("  ok  bash{OUTPUT_SEP}{output}");
        let short: String = entry_rows(&line, 400, false, DARK).iter().map(|row| row.to_string()).collect();
        assert!(short.contains("+140 chars"));
        let long: String = entry_rows(&line, 400, true, DARK).iter().map(|row| row.to_string()).collect();
        assert!(!long.contains("chars"));
    }

    #[test]
    fn failed_send_restores_text_when_composer_is_empty() {
        let mut app = test_app();
        apply_outcome(&mut app, Outcome::Sent { text: "fix it".into(), result: Err("engine down".into()) });
        assert_eq!(app.input, "fix it");
        assert_eq!(app.cursor, 6);
        assert!(!app.running);
        assert!(app.lines.last().is_some_and(|line| line.contains("engine down")));
    }

    #[test]
    fn failed_send_keeps_a_typed_draft() {
        let mut app = test_app();
        app.input = "next".into();
        apply_outcome(&mut app, Outcome::Sent { text: "fix it".into(), result: Err("down".into()) });
        assert_eq!(app.input, "next");
    }

    #[test]
    fn failed_decision_keeps_the_approval_on_screen() {
        let mut app = test_app();
        app.pending_approval = Some(Approval {
            id: "ap1".into(),
            tool: "bash".into(),
            command: String::new(),
            path: String::new(),
            url: String::new(),
            change: String::new(),
            reason: String::new(),
            scroll: Default::default(),
            read: Default::default(),
            since: Instant::now(),
            busy: true,
        });
        apply_outcome(&mut app, Outcome::Decided { id: "ap1".into(), approved: true, result: Err("timeout".into()) });
        let approval = app.pending_approval.as_ref().expect("still pending");
        assert!(!approval.busy);
    }

    #[test]
    fn an_answer_only_closes_its_own_request() {
        let mut app = test_app();
        let ask = |id: &str| json!({"type":"approval.requested","payload":{"id":id,"request":{"tool":"bash","command":"ls"}}});
        apply_event(&mut app, &ask("ap1"));
        apply_event(&mut app, &ask("ap2"));
        apply_event(&mut app, &json!({"type":"approval.decided","payload":{"id":"ap1","approved":true}}));
        assert_eq!(app.pending_approval.as_ref().unwrap().id, "ap2", "the next one comes up");
        apply_event(&mut app, &ask("ap2"));
        apply_event(&mut app, &ask("ap3"));
        assert_eq!(app.waiting_approvals.len(), 1, "a repeated event adds nothing");
        apply_event(&mut app, &json!({"type":"approval.decided","payload":{"id":"ap3","approved":true}}));
        assert_eq!(app.pending_approval.as_ref().unwrap().id, "ap2");
        apply_event(&mut app, &json!({"type":"approval.decided","payload":{"id":"ap2","approved":false,"expired":true}}));
        assert!(app.pending_approval.is_none());
    }

    #[test]
    fn requests_that_are_no_longer_open_do_not_come_back() {
        let mut app = test_app();
        for id in ["dead", "open"] {
            apply_event(&mut app, &json!({"type":"approval.requested","payload":{"id":id,"request":{"tool":"bash","command":"ls"}}}));
        }
        keep_open_approvals(&mut app, &["open".into()]);
        assert_eq!(app.pending_approval.as_ref().unwrap().id, "open");
        keep_open_approvals(&mut app, &[]);
        assert!(app.pending_approval.is_none() && app.waiting_approvals.is_empty());
        assert_eq!(app.status, "idle");
    }

    #[test]
    fn a_long_command_has_to_be_read_before_yes_counts() {
        let mut app = test_app();
        let command = format!("{} && the-end", "echo step ".repeat(80));
        apply_event(&mut app, &json!({"type":"approval.requested","payload":{"id":"ap1","request":{"tool":"bash","command":command,"reason":"why"}}}));
        app.pending_approval.as_mut().unwrap().since = Instant::now() - Duration::from_secs(5);
        let mut terminal = ratatui::Terminal::new(ratatui::backend::TestBackend::new(60, 24)).unwrap();
        terminal.draw(|frame| draw(frame, &app)).unwrap();
        handle_approval_key(&mut app, KeyEvent::from(KeyCode::Char('y')));
        assert!(!app.pending_approval.as_ref().unwrap().busy, "the end was never on screen");
        handle_approval_key(&mut app, KeyEvent::from(KeyCode::End));
        terminal.draw(|frame| draw(frame, &app)).unwrap();
        assert!(app.pending_approval.as_ref().unwrap().read.get());
        handle_approval_key(&mut app, KeyEvent::from(KeyCode::Char('y')));
        assert!(app.pending_approval.as_ref().unwrap().busy);
    }

    #[test]
    fn decided_approval_clears() {
        let mut app = test_app();
        app.pending_approval = Some(Approval {
            id: "ap1".into(),
            tool: "bash".into(),
            command: String::new(),
            path: String::new(),
            url: String::new(),
            change: String::new(),
            reason: String::new(),
            scroll: Default::default(),
            read: Default::default(),
            since: Instant::now(),
            busy: true,
        });
        apply_outcome(&mut app, Outcome::Decided { id: "ap1".into(), approved: false, result: Ok(Value::Null) });
        assert!(app.pending_approval.is_none());
    }

    #[test]
    fn sentences_that_start_with_a_slash_are_sent() {
        let mut app = test_app();
        let client = Client::new(crate::discovery::Discovery { pid: 0, port: 1, token: String::new() });
        for text in ["/tests are failing", "/he said it works", "/the login page", "/theme colours are off", "/build the login page", "/co x"] {
            assert_eq!(handle_slash(&client, &mut app, text), Ok(false), "{text}");
        }
        for text in ["/tset", "/co"] {
            app.input.clear();
            assert_eq!(handle_slash(&client, &mut app, text), Ok(true));
            assert_eq!(app.input, text, "a mistyped command stays in the box");
        }
    }

    #[test]
    fn a_message_taken_back_is_gone_from_the_list() {
        let mut app = test_app();
        for id in ["a", "b", "c"] {
            apply_event(&mut app, &json!({"type":"message.waiting","payload":{"id":id,"text":format!("say {id}")}}));
        }
        apply_event(&mut app, &json!({"type":"message.taken","payload":{"id":"b"}}));
        assert!(!app.lines.iter().any(|line| line.ends_with("say b")));
        apply_event(&mut app, &json!({"type":"message.user","payload":{"during":"a","text":"say a"}}));
        assert_eq!(app.unread, vec![("c".to_string(), "say c".to_string())]);
    }
}
