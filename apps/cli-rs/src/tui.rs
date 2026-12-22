use crate::args::CliArgs;
use crate::discovery::{infaix_home, Discovery};
use crate::headless::open_session;
use crate::http::{json_str, Client};
use crate::sse::spawn_sse;
use crate::text::{self, Resolved, Seg, Tone};
use crossterm::event::{self, Event, KeyCode, KeyEvent, KeyEventKind, KeyModifiers};
use crossterm::terminal::{disable_raw_mode, enable_raw_mode, EnterAlternateScreen, LeaveAlternateScreen};
use crossterm::ExecutableCommand;
use ratatui::layout::{Alignment, Constraint, Direction, Layout, Rect};
use ratatui::style::{Color, Modifier, Style};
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
        self.toasts.push(Toast { text: text.into(), danger, born: Instant::now(), closing: None });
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
const SLASH: [(&str, &str); 24] = [
    ("/help", "this list"),
    ("/new", "start a new session"),
    ("/sessions", "list sessions"),
    ("/open", "switch session: /open <id>"),
    ("/resume", "pick a session"),
    ("/fork", "fork current session"),
    ("/model", "show or set the model route"),
    ("/mode", "default | accept-edits | plan"),
    ("/cost", "usage for this session"),
    ("/todos", "list todos"),
    ("/trust", "show or set trust: /trust on|off"),
    ("/compact", "compact history"),
    ("/rewind", "rewind: /rewind <n> [code|conversation|both]"),
    ("/abort", "stop the active run"),
    ("/doctor", "run diagnostics"),
    ("/clear", "clear the transcript"),
    ("/theme", "switch dark and light (Ctrl+T)"),
    ("/skills", "list Infaix skills: /skills [search]"),
    ("/skill", "pin or unpin a skill for your messages: /skill <name>"),
    ("/loop", "mission loop until done: /loop [--check <cmd> ;] <goal>"),
    ("/missions", "list mission loops"),
    ("/stop", "stop a mission loop: /stop <id prefix>"),
    ("/quit", "leave the TUI; engine keeps running"),
    ("/exit", "same as /quit"),
];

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
}

/// Result of a `Job`, read by the event loop.
enum Outcome {
    Sent { text: String, result: Result<Value, String> },
    Aborted(Result<Value, String>),
    Decided { id: String, approved: bool, result: Result<Value, String> },
}

struct App {
    /// Commands the engine offers: yours, the project's, and the built-in ECC ones ("/ecc:plan").
    commands: Vec<(String, String)>,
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
    quit_armed: Option<Instant>,
    /// Rows scrolled up from the bottom of the transcript.
    scroll: usize,
    /// Transcript lines that arrived while scrolled up.
    new_lines: usize,
    expand_tools: bool,
    picker: Option<Vec<(String, String, String)>>,
    picker_idx: usize,
    first_prompt: Option<String>,
    fx: Fx,
    /// Skill ids pinned to every message (at most four).
    skills: Vec<String>,
    jobs: Sender<Job>,
    quit: bool,
    /// Transcript width and height in the last frame, used by key handling.
    view_w: usize,
    view_h: usize,
}

struct TerminalGuard;

impl Drop for TerminalGuard {
    fn drop(&mut self) {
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
        quit_armed: None,
        scroll: 0,
        new_lines: 0,
        expand_tools: false,
        picker: None,
        picker_idx: 0,
        first_prompt: args.prompt.as_ref().map(|text| text.trim().to_string()).filter(|text| !text.is_empty()),
        fx: Fx::default(),
        skills: Vec::new(),
        jobs,
        quit: false,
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

    let mut last_id = None;
    if args.resume_pick {
        app.picker = Some(list_sessions(client)?);
        app.lines.push("pick a session: arrows, Enter, or type the number".into());
    } else {
        let session = open_session(client, args, &project)?;
        last_id = load_session(client, &mut app, &json_str(&session, "id"))?;
    }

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
    let mut terminal = Terminal::new(ratatui::backend::CrosstermBackend::new(stdout())).map_err(|err| err.to_string())?;
    event_loop(&mut terminal, client, &mut app, rx, results)?;
    Ok(0)
}

/// Starts the thread that runs engine calls for abort, sending and approval decisions.
/// The UI thread queues a `Job` and reads the `Outcome` later, so it never waits on the engine.
fn spawn_worker(discovery: Discovery) -> (Sender<Job>, Receiver<Outcome>) {
    let (job_tx, job_rx) = mpsc::channel::<Job>();
    let (out_tx, out_rx) = mpsc::channel::<Outcome>();
    thread::spawn(move || {
        let client = Client::new(discovery);
        for job in job_rx {
            let outcome = match job {
                Job::Send { path, text, body } => Outcome::Sent { text, result: client.post_once(&path, body) },
                Job::Abort { path } => Outcome::Aborted(client.post_empty(&path)),
                Job::Decide { path, id, approved } => Outcome::Decided {
                    id,
                    approved,
                    result: client.post(&path, json!({ "approved": approved })),
                },
            };
            if out_tx.send(outcome).is_err() {
                break;
            }
        }
    });
    (job_tx, out_rx)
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
    loop {
        let size = terminal.size().map_err(|err| err.to_string())?;
        let area = Rect::new(0, 0, size.width, size.height);
        let geo = regions(area, app);
        app.view_w = geo.transcript.width.saturating_sub(2) as usize;
        app.view_h = geo.transcript.height as usize;
        let rows_before = transcript_row_count(app, app.view_w);
        let lines_before = app.lines.len();

        while let Ok(event) = rx.try_recv() {
            if let Some(id) = event.get("sessionId").and_then(Value::as_str) {
                if !app.session_id.is_empty() && id != app.session_id {
                    continue;
                }
            }
            apply_event(app, &event);
        }
        while let Ok(outcome) = results.try_recv() {
            apply_outcome(app, outcome);
        }

        if event::poll(Duration::from_millis(50)).map_err(|err| err.to_string())? {
            if let Event::Key(key) = event::read().map_err(|err| err.to_string())? {
                if accept_key(key.kind) {
                    match handle_key(client, app, key) {
                        Ok(true) => break,
                        Ok(false) => {}
                        Err(err) => {
                            app.lines.push(format!("  fail  {err}"));
                            app.status = "error".into();
                            app.fx.toast(err, true);
                        }
                    }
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
        terminal.draw(|frame| draw(frame, app)).map_err(|err| err.to_string())?;
    }
    Ok(())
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
            if app.running {
                app.status = "stopping".into();
                queue(app, Job::Abort { path: format!("/v1/sessions/{}/abort", app.session_id) });
            }
        }
        KeyCode::Enter if key.modifiers.contains(KeyModifiers::SHIFT) => insert_char(app, '\n'),
        KeyCode::Enter => {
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
            let first = slash_menu(app).first().map(|(cmd, _)| cmd.to_string());
            if let Some(cmd) = first {
                app.input = cmd;
                app.cursor = app.input.len();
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
        KeyCode::Up => history_step(app, -1),
        KeyCode::Down => history_step(app, 1),
        KeyCode::PageUp => {
            let total = transcript_row_count(app, app.view_w);
            app.scroll = text::scroll_clamp(app.scroll.saturating_add(PAGE_ROWS), total, app.view_h);
        }
        KeyCode::PageDown => app.scroll = app.scroll.saturating_sub(PAGE_ROWS),
        KeyCode::BackTab => cycle_mode(client, app)?,
        KeyCode::Char('t') if key.modifiers.contains(KeyModifiers::CONTROL) => app.fx.start_wipe(),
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
    let len = app.picker.as_ref().map(Vec::len).unwrap_or(0);
    match key.code {
        KeyCode::Esc | KeyCode::Char('q') => {
            app.picker = None;
            if app.session_id.is_empty() {
                app.lines.push("no session open. /sessions picks one, /new starts one".into());
            }
        }
        KeyCode::Up => app.picker_idx = app.picker_idx.saturating_sub(1),
        KeyCode::Down => {
            if len > 0 {
                app.picker_idx = (app.picker_idx + 1).min(len - 1);
            }
        }
        KeyCode::Enter => {
            let chosen = app
                .picker
                .as_ref()
                .and_then(|rows| rows.get(app.picker_idx).cloned());
            app.picker = None;
            if let Some((id, _, _)) = chosen {
                load_session(client, app, &id)?;
                if let Some(prompt) = app.first_prompt.take() {
                    send_prompt(app, &prompt);
                }
            } else {
                let session = client.post(
                    "/v1/sessions",
                    json!({ "projectRoot": app.project, "title": "New session" }),
                )?;
                load_session(client, app, &json_str(&session, "id"))?;
            }
        }
        KeyCode::Char(ch) if ch.is_ascii_digit() => {
            let n = ch.to_digit(10).unwrap_or(0) as usize;
            if n >= 1 && n <= len {
                app.picker_idx = n - 1;
            }
        }
        _ => {}
    }
    Ok(false)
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
    let engine_commands = app.commands.clone();
    let names: Vec<&str> = SLASH.iter().map(|(cmd, _)| *cmd).chain(engine_commands.iter().map(|(cmd, _)| cmd.as_str())).collect();
    let name = match text::resolve_command(word, &names) {
        Resolved::Exact(cmd) | Resolved::Unique(cmd) => cmd,
        Resolved::Ambiguous(options) => {
            let more = if options.len() > 6 { format!(" and {} more", options.len() - 6) } else { String::new() };
            app.lines.push(format!("{word} matches {}{more}. Tab completes.", options[..options.len().min(6)].join(", ")));
            return Ok(true);
        }
        Resolved::Unknown { closest } => {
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
        "/sessions" | "/resume" => {
            let rows = list_sessions(client)?;
            if rows.is_empty() {
                app.lines.push("no sessions".into());
            }
            for (i, (id, status, title)) in rows.iter().enumerate() {
                app.lines.push(format!("{}  {id}  {status}  {title}", i + 1));
            }
            app.lines.push("type /open <id> to switch".into());
        }
        "/open" => {
            if rest.is_empty() {
                app.lines.push("usage: /open <session-id>".into());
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
                let models = client.get("/v1/models")?;
                if let Some(rows) = models.as_array() {
                    for row in rows.iter().take(40) {
                        let route = row.get("route").and_then(Value::as_str).unwrap_or("");
                        let class = row.get("classification").and_then(Value::as_str).unwrap_or("");
                        app.lines.push(format!("{route}  {class}"));
                    }
                }
                app.lines.push(format!("current: {}", app.model));
            } else {
                let next = client.put("/v1/settings", json!({ "model": rest }))?;
                app.model = json_str(&next, "model");
                app.lines.push(format!("model {}", app.model));
            }
        }
        "/mode" => {
            if rest.is_empty() {
                app.lines.push(format!("current mode: {}", app.mode));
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
                app.lines.push(format!("workspace trust: {}", if trusted { "on" } else { "off" }));
            }
        }
        "/compact" => {
            let body = if rest.is_empty() { json!({}) } else { json!({ "focus": rest }) };
            client.post(&format!("/v1/sessions/{}/compact", app.session_id), body)?;
            app.lines.push("compaction requested".into());
        }
        "/rewind" => rewind_cmd(client, app, rest)?,
        "/skills" => {
            let rows = client.get(&format!("/v1/skills?root={}", urlencode(&app.project)))?;
            let needle = rest.to_lowercase();
            let mut shown = 0;
            for row in rows.as_array().into_iter().flatten() {
                let id = row.get("id").and_then(Value::as_str).unwrap_or("");
                let desc = row.get("description").and_then(Value::as_str).unwrap_or("");
                if !needle.is_empty() && !id.to_lowercase().contains(&needle) && !desc.to_lowercase().contains(&needle) {
                    continue;
                }
                let pin = if app.skills.iter().any(|s| s == id) { "*" } else { " " };
                let brief: String = desc.chars().take(90).collect();
                app.lines.push(format!("{pin} {id:<28} {brief}"));
                shown += 1;
                if shown >= 40 {
                    app.lines.push("  ... narrow it: /skills <search>".into());
                    break;
                }
            }
            if shown == 0 {
                app.lines.push("no skills match".into());
            }
        }
        "/skill" => {
            if rest.is_empty() {
                let list = if app.skills.is_empty() { "none".to_string() } else { app.skills.join(", ") };
                app.lines.push(format!("pinned skills: {list}"));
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
        for (i, row) in rows.iter().enumerate() {
            let id = row.get("id").and_then(Value::as_str).unwrap_or("");
            app.lines.push(format!("{i}: {id}"));
        }
        app.lines.push("usage: /rewind <n> [code|conversation|both]".into());
        return Ok(());
    }
    let mut parts = rest.split_whitespace();
    let idx: usize = parts.next().unwrap_or("").parse().map_err(|_| "rewind index must be a number".to_string())?;
    let scope = parts.next().unwrap_or("both");
    let Some(row) = rows.get(idx) else {
        app.lines.push("invalid checkpoint".into());
        return Ok(());
    };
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

/// Runs one of the engine's commands: the engine expands its text and starts the turn.
fn send_command(app: &mut App, name: &str, args: &str) {
    let path = format!("/v1/sessions/{}/command", app.session_id);
    queue_turn(app, path, format!("{name} {args}").trim().to_string(), json!({ "name": name, "args": args }));
}

/// Queues a message for the worker. The composer keeps the text until the engine accepts it.
fn send_prompt(app: &mut App, text: &str) {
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
    app.lines.push(format!("mode {mode}"));
    Ok(())
}

fn list_sessions(client: &Client) -> Result<Vec<(String, String, String)>, String> {
    let sessions = client.get("/v1/sessions")?;
    let mut rows = Vec::new();
    if let Some(list) = sessions.as_array() {
        for row in list {
            rows.push((
                json_str(row, "id"),
                json_str(row, "status"),
                json_str(row, "title"),
            ));
        }
    }
    Ok(rows)
}

fn load_session(client: &Client, app: &mut App, session_id: &str) -> Result<Option<String>, String> {
    let session = client.get(&format!("/v1/sessions/{session_id}"))?;
    let transcript = client.get(&format!("/v1/sessions/{session_id}/transcript"))?;
    app.session_id = json_str(&session, "id");
    app.live = false;
    app.lines.clear();
    app.todos.clear();
    app.running = false;
    app.status = "idle".into();
    app.pending_approval = None;
    app.waiting_approvals.clear();
    app.scroll = 0;
    app.new_lines = 0;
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
    if app.lines.is_empty() {
        app.lines.push(EMPTY_HINT.into());
    }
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
    match kind {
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
        "message.user" => {
            let text = payload.get("text").and_then(Value::as_str).unwrap_or("");
            app.live = false;
            app.lines.push(format!("you  {text}"));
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
        "tool.requested" => {
            let name = payload.get("name").and_then(Value::as_str).unwrap_or("tool");
            app.lines.push(format!("  {name}"));
        }
        "tool.finished" => {
            // The raw output is kept whole; render clips it, so Ctrl+O also applies to older entries.
            let name = payload.get("name").and_then(Value::as_str).unwrap_or("tool");
            let ok = payload.get("ok").and_then(Value::as_bool).unwrap_or(false);
            let output = payload.get("output").and_then(Value::as_str).unwrap_or("").replace(OUTPUT_SEP, "");
            let tag = if ok { "ok" } else { "fail" };
            app.lines.push(format!("  {tag}  {name}{OUTPUT_SEP}{output}"));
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
                url: if field("url").is_empty() { field("query") } else { field("url") },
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
                line.push_str(&format!("  {target}"));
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
        "agent.settled" => {
            app.running = false;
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
        }
        _ => {}
    }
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
    if line.contains("  fail  ") || line.starts_with("  denied") {
        p.danger
    } else if line.contains("  ok  ") {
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

/// Puts the tag on the first row of a message and indents the rest under it.
fn tagged_rows(tag: &'static str, tag_style: Style, rows: Vec<Vec<Span<'static>>>) -> Vec<Line<'static>> {
    rows.into_iter()
        .enumerate()
        .map(|(index, spans)| {
            let lead = if index == 0 { Span::styled(tag, tag_style) } else { Span::raw(" ".repeat(tag.len())) };
            let mut all = vec![lead];
            all.extend(spans);
            Line::from(all)
        })
        .collect()
}

/// Rows for one transcript entry, wrapped to `width` columns.
fn entry_rows(line: &str, width: usize, expanded: bool, p: Palette) -> Vec<Line<'static>> {
    let body_width = width.saturating_sub(5).max(1);
    if let Some(body) = line.strip_prefix("you  ") {
        let rows = text::wrap_plain(body, body_width)
            .into_iter()
            .map(|row| vec![Span::styled(row, Style::default().fg(p.paper))])
            .collect();
        return tagged_rows("you  ", Style::default().fg(p.accent).add_modifier(Modifier::BOLD), rows);
    }
    if let Some(body) = line.strip_prefix("ai   ") {
        let mut rows = Vec::new();
        for row in text::markdown_rows(body) {
            for wrapped in text::wrap_segments(&row, body_width) {
                rows.push(wrapped.into_iter().map(|piece| seg_span(piece, p)).collect());
            }
        }
        return tagged_rows("ai   ", Style::default().fg(p.muted).add_modifier(Modifier::BOLD), rows);
    }
    if let Some((head, body)) = line.split_once(OUTPUT_SEP) {
        let (kept, cut) = text::clip_chars(body, if expanded { OUTPUT_CLIP_EXPANDED } else { OUTPUT_CLIP });
        let shown = if cut > 0 { format!("{kept} +{cut} chars") } else { kept.to_string() };
        let indent = " ".repeat(text::display_width(head) + 2);
        let plain = format!("{head}  {}", shown.replace('\n', &format!("\n{indent}")));
        let color = line_color(head, p);
        return text::wrap_plain(&plain, width)
            .into_iter()
            .map(|row| Line::from(Span::styled(row, Style::default().fg(color))))
            .collect();
    }
    let color = line_color(line, p);
    text::wrap_plain(line, width)
        .into_iter()
        .map(|row| Line::from(Span::styled(row, Style::default().fg(color))))
        .collect()
}

fn transcript_rows(app: &App, width: usize, p: Palette) -> Vec<Line<'static>> {
    let mut rows = Vec::new();
    for line in &app.lines {
        rows.extend(entry_rows(line, width, app.expand_tools, p));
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

/// Screen rows of the frame, top to bottom.
struct Regions {
    header: Rect,
    rule: Rect,
    transcript: Rect,
    picker: Rect,
    slash: Rect,
    todos: Rect,
    composer: Rect,
    status: Rect,
}

/// Commands that match what is typed: the CLI's own first, then the engine's.
fn slash_menu(app: &App) -> Vec<(&str, &str)> {
    let all: Vec<(&str, &str)> = SLASH.iter().copied().chain(app.commands.iter().map(|(cmd, help)| (cmd.as_str(), help.as_str()))).collect();
    text::slash_matches(&app.input, &all)
}

fn regions(area: Rect, app: &App) -> Regions {
    let matches = if app.pending_approval.is_some() {
        0
    } else {
        slash_menu(app).len()
    };
    let todo_height = if app.todos.is_empty() { 0 } else { (app.todos.len() as u16) + 2 };
    let slash_height = if matches == 0 { 0 } else { (matches as u16).min(8) + 2 };
    let picker_height = if app.picker.is_some() { 10 } else { 0 };
    let chunks = Layout::default()
        .direction(Direction::Vertical)
        .constraints([
            Constraint::Length(1),
            Constraint::Length(1),
            Constraint::Min(6),
            Constraint::Length(picker_height),
            Constraint::Length(slash_height),
            Constraint::Length(todo_height),
            Constraint::Length(composer_height(app, area.width)),
            Constraint::Length(1),
        ])
        .split(area);
    Regions {
        header: chunks[0],
        rule: chunks[1],
        transcript: chunks[2],
        picker: chunks[3],
        slash: chunks[4],
        todos: chunks[5],
        composer: chunks[6],
        status: chunks[7],
    }
}

/// The composer grows with its wrapped text up to COMPOSER_MAX_ROWS; an approval takes its detail rows.
fn composer_height(app: &App, width: u16) -> u16 {
    let inner = width.saturating_sub(2) as usize;
    if let Some(approval) = &app.pending_approval {
        let rows = text::approval_rows(&approval.tool, &approval.command, &approval.path, &approval.url, &approval.change, &approval.reason, inner);
        return rows.len().clamp(1, APPROVAL_MAX_ROWS) as u16 + 2;
    }
    let layout = text::input_layout(&app.input, app.cursor, inner);
    layout.rows.len().clamp(1, COMPOSER_MAX_ROWS) as u16 + 2
}

fn header_line(app: &App, p: Palette, width: usize) -> Line<'static> {
    let mark = " InfaixCode ";
    let mark_w = text::display_width(mark);
    let model_full = format!("model {} ", app.model);
    let model = if mark_w + text::display_width(&model_full) <= width {
        model_full
    } else {
        text::take_width(&model_full, width.saturating_sub(mark_w))
    };
    let room = width.saturating_sub(mark_w + text::display_width(&model) + 1);
    let project = if room >= 4 { format!(" {} ", text::truncate_left(&app.project, room - 2)) } else { String::new() };
    let used = mark_w + text::display_width(&project) + text::display_width(&model);
    Line::from(vec![
        Span::styled(mark, Style::default().fg(p.paper).add_modifier(Modifier::BOLD)),
        Span::styled(project, Style::default().fg(p.muted)),
        Span::raw(" ".repeat(width.saturating_sub(used))),
        Span::styled(model, Style::default().fg(p.accent)),
    ])
}

/// Mode, context gauge, cost and the decoded status. The cost is left out before the session id is.
fn status_spans(app: &App, p: Palette, with_cost: bool) -> Vec<Span<'static>> {
    let mut spans = vec![
        Span::styled(format!(" {} ", app.mode), Style::default().fg(p.ground).bg(p.accent)),
        Span::raw("  "),
    ];
    if let Some(pct) = app.ctx {
        let filled = ((pct.min(100) as usize) + 5) / 10;
        spans.push(Span::styled("ctx ", Style::default().fg(p.muted)));
        spans.push(Span::styled("▰".repeat(filled), Style::default().fg(if pct > 80 { p.danger } else { p.accent })));
        spans.push(Span::styled("▱".repeat(10 - filled), Style::default().fg(p.line)));
        spans.push(Span::styled(format!(" {pct}%  "), Style::default().fg(p.muted)));
    }
    if with_cost {
        spans.push(Span::styled(format!("${:.4}  ", app.fx.cost()), Style::default().fg(p.paper)));
    }
    if app.status == "done" {
        if let Some(at) = app.fx.settled_at {
            spans.push(Span::styled(check_frame(app.fx.progress(at, CHECK_MS)), Style::default().fg(p.ok)));
        }
    }
    let status_color = if app.status == "error" { p.danger } else { p.muted };
    spans.push(Span::styled(decode(&app.status, app.fx.status_at, app.fx.reduced), Style::default().fg(status_color)));
    spans
}

fn spans_width(spans: &[Span]) -> usize {
    spans.iter().map(|span| text::display_width(&span.content)).sum()
}

fn draw(frame: &mut ratatui::Frame, app: &App) {
    let p = palette(app.fx.light);
    let area = frame.area();
    frame.render_widget(Block::default().style(Style::default().bg(p.ground).fg(p.paper)), area);
    let geo = regions(area, app);

    frame.render_widget(
        Paragraph::new(header_line(app, p, area.width as usize)).style(Style::default().bg(p.ground)),
        geo.header,
    );
    frame.render_widget(
        Paragraph::new(Span::styled("─".repeat(area.width as usize), Style::default().fg(p.line))),
        geo.rule,
    );

    // Transcript: rows are wrapped first, then the window sits `scroll` rows above the bottom.
    let visible = geo.transcript.height as usize;
    let width = geo.transcript.width.saturating_sub(2) as usize;
    let rows = transcript_rows(app, width, p);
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

    if let Some(rows) = &app.picker {
        let items: Vec<ListItem> = rows
            .iter()
            .enumerate()
            .map(|(i, (id, status, title))| {
                let chosen = i == app.picker_idx;
                ListItem::new(Line::from(vec![
                    Span::styled(if chosen { "› " } else { "  " }, Style::default().fg(p.accent)),
                    Span::styled(format!("{}  ", i + 1), Style::default().fg(p.muted)),
                    Span::styled(title.clone(), Style::default().fg(if chosen { p.accent } else { p.paper })),
                    Span::styled(format!("  {status}  {id}"), Style::default().fg(p.muted)),
                ]))
            })
            .collect();
        frame.render_widget(List::new(items).block(panel(" sessions  Enter opens, Esc closes ", true, p)), geo.picker);
    }

    let matches = if app.pending_approval.is_some() {
        Vec::new()
    } else {
        slash_menu(app)
    };
    if !matches.is_empty() {
        let items: Vec<ListItem> = matches
            .iter()
            .take(8)
            .map(|(cmd, help)| {
                ListItem::new(Line::from(vec![
                    Span::styled(format!("{cmd:<11} "), Style::default().fg(p.accent)),
                    Span::styled(help.to_string(), Style::default().fg(p.muted)),
                ]))
            })
            .collect();
        frame.render_widget(List::new(items).block(panel(" commands  Tab completes ", true, p)), geo.slash);
    }

    if !app.todos.is_empty() {
        let items: Vec<ListItem> = app
            .todos
            .iter()
            .map(|todo| {
                let (status, text) = todo.split_once(' ').unwrap_or(("pending", todo.as_str()));
                let (mark, color) = match status {
                    "completed" | "done" => ("✓ ", p.ok),
                    "in_progress" | "doing" => ("◐ ", p.accent),
                    _ => ("○ ", p.muted),
                };
                ListItem::new(Line::from(vec![
                    Span::styled(mark, Style::default().fg(color)),
                    Span::styled(text.to_string(), Style::default().fg(p.paper)),
                ]))
            })
            .collect();
        frame.render_widget(List::new(items).block(panel(" todos ", false, p)), geo.todos);
    }

    let inner = geo.composer.width.saturating_sub(2) as usize;
    if let Some(approval) = &app.pending_approval {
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
            format!(" approval  sending decision {more}")
        } else if below > 0 {
            format!(" approval  {below} more rows, Down to read, n deny {more}")
        } else {
            format!(" approval  y allow, n deny {more}")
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
        let title = if app.running { " message  Esc stops " } else { " message  Enter sends, Ctrl+T theme " };
        let shown_rows = geo.composer.height.saturating_sub(2) as usize;
        let layout = text::input_layout(&app.input, app.cursor, inner);
        let top = text::view_top(layout.row, shown_rows);
        let lines: Vec<Line> = if app.input.is_empty() {
            vec![Line::from(Span::styled("Ask about this folder", Style::default().fg(p.muted)))]
        } else {
            layout
                .rows
                .iter()
                .skip(top)
                .take(shown_rows)
                .map(|row| Line::from(Span::styled(row.clone(), Style::default().fg(p.paper))))
                .collect()
        };
        frame.render_widget(Paragraph::new(lines).block(panel(title, true, p)), geo.composer);
        if app.picker.is_none() {
            let col = layout.col.min(inner.saturating_sub(1)) as u16;
            let row = (layout.row - top) as u16;
            frame.set_cursor_position((geo.composer.x + 1 + col, geo.composer.y + 1 + row));
        }
    }

    frame.render_widget(
        Paragraph::new(Line::from(status_candidates(app, p, geo.status.width as usize))).style(Style::default().bg(p.ground)),
        geo.status,
    );

    // Toast stack, top right: newest on top, slides in, collapses as it leaves.
    let width = 46.min(area.width.saturating_sub(2));
    let mut y = geo.transcript.y;
    for toast in app.fx.toasts.iter().rev() {
        let enter = ease_out(app.fx.progress(toast.born, 200));
        let collapse = toast.closing.map(|at| app.fx.progress(at, COLLAPSE_MS)).unwrap_or(0.0);
        let height = (3.0 * (1.0 - collapse)).round() as u16;
        if height == 0 || y + height > geo.composer.y {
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

/// The status line as spans, with the session id dropped first and then the cost, so it fits `width`.
fn status_candidates(app: &App, p: Palette, width: usize) -> Vec<Span<'static>> {
    let id = format!("{} ", app.session_id);
    let options = [(true, true), (true, false), (false, false)];
    let mut chosen = None;
    for (with_cost, with_id) in options {
        let spans = status_spans(app, p, with_cost);
        let right = if with_id { text::display_width(&id) } else { 0 };
        if spans_width(&spans) + right <= width {
            chosen = Some((spans, with_id));
            break;
        }
    }
    let (mut spans, with_id) = chosen.unwrap_or_else(|| (status_spans(app, p, false), false));
    if with_id {
        let pad = width.saturating_sub(spans_width(&spans) + text::display_width(&id));
        spans.push(Span::raw(" ".repeat(pad)));
        spans.push(Span::styled(id, Style::default().fg(p.muted)));
    }
    spans
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_app() -> App {
        let (jobs, _) = mpsc::channel();
        App {
            commands: vec![("/ecc:plan".into(), "Plan first".into())],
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
            quit_armed: None,
            scroll: 0,
            new_lines: 0,
            expand_tools: false,
            picker: None,
            picker_idx: 0,
            first_prompt: None,
            fx: Fx::default(),
            skills: Vec::new(),
            jobs,
            quit: false,
            view_w: 80,
            view_h: 10,
        }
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
}
