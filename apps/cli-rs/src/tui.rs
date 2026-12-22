use crate::args::CliArgs;
use crate::discovery::infaix_home;
use crate::headless::open_session;
use crate::http::{json_str, Client};
use crate::sse::spawn_sse;
use crossterm::event::{self, Event, KeyCode, KeyEvent, KeyEventKind, KeyModifiers};
use crossterm::terminal::{disable_raw_mode, enable_raw_mode, EnterAlternateScreen, LeaveAlternateScreen};
use crossterm::ExecutableCommand;
use ratatui::layout::{Alignment, Constraint, Direction, Layout, Rect};
use ratatui::style::{Color, Modifier, Style};
use ratatui::text::{Line, Span};
use ratatui::widgets::{Block, BorderType, Borders, Clear, List, ListItem, Padding, Paragraph, Wrap};
use ratatui::Terminal;
use serde_json::{json, Value};
use std::fs;
use std::io::{stdout, Stdout};
use std::sync::mpsc;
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
};

fn palette(light: bool) -> Palette {
    if light { LIGHT } else { DARK }
}

const WIPE_MS: u64 = 420;
const COLLAPSE_MS: u64 = 240;
const TOAST_MS: u64 = 4000;
const CHECK_MS: u64 = 360;
const TICK_MS: u64 = 800;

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

struct App {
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
    pending_approval: Option<(String, String)>,
    quit_armed: Option<Instant>,
    scroll: usize,
    expand_tools: bool,
    picker: Option<Vec<(String, String, String)>>,
    picker_idx: usize,
    first_prompt: Option<String>,
    fx: Fx,
    /// Skill ids pinned to every message (at most four).
    skills: Vec<String>,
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

pub fn run_tui(client: &Client, args: &CliArgs) -> Result<i32, String> {
    let project = args
        .project
        .clone()
        .unwrap_or_else(|| std::env::current_dir().map(|p| p.to_string_lossy().into_owned()).unwrap_or_else(|_| ".".into()));
    let settings = client.get("/v1/settings")?;
    let mut app = App {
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
        lines: vec!["No messages yet. Enter sends. Esc stops. y or n answers an approval. /help lists commands.".into()],
        live: false,
        todos: Vec::new(),
        input: String::new(),
        cursor: 0,
        history: load_history(),
        history_idx: None,
        running: false,
        pending_approval: None,
        quit_armed: None,
        scroll: 0,
        expand_tools: false,
        picker: None,
        picker_idx: 0,
        first_prompt: args.prompt.as_ref().map(|text| text.trim().to_string()).filter(|text| !text.is_empty()),
        fx: Fx::default(),
        skills: Vec::new(),
    };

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
                send_prompt(client, &mut app, &prompt)?;
            }
        }
    }

    enable_raw_mode().map_err(|err| err.to_string())?;
    let _guard = TerminalGuard;
    stdout().execute(EnterAlternateScreen).map_err(|err| err.to_string())?;
    let mut terminal = Terminal::new(ratatui::backend::CrosstermBackend::new(stdout())).map_err(|err| err.to_string())?;
    event_loop(&mut terminal, client, &mut app, rx)?;
    Ok(0)
}

fn event_loop(
    terminal: &mut Terminal<ratatui::backend::CrosstermBackend<Stdout>>,
    client: &Client,
    app: &mut App,
    rx: mpsc::Receiver<Value>,
) -> Result<(), String> {
    loop {
        while let Ok(event) = rx.try_recv() {
            if let Some(id) = event.get("sessionId").and_then(Value::as_str) {
                if !app.session_id.is_empty() && id != app.session_id {
                    continue;
                }
            }
            apply_event(app, &event);
        }
        let status = app.status.clone();
        app.fx.step(&status);
        terminal.draw(|frame| draw(frame, app)).map_err(|err| err.to_string())?;
        if event::poll(Duration::from_millis(50)).map_err(|err| err.to_string())? {
            if let Event::Key(key) = event::read().map_err(|err| err.to_string())? {
                if !accept_key(key.kind) {
                    continue;
                }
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
    Ok(())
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
    if let Some((id, _)) = app.pending_approval.clone() {
        match key.code {
            KeyCode::Char('y') | KeyCode::Char('Y') => {
                client.post(&format!("/v1/approvals/{id}/decide"), json!({ "approved": true }))?;
                app.pending_approval = None;
                app.lines.push("approval: allowed".into());
            }
            KeyCode::Char('n') | KeyCode::Char('N') | KeyCode::Esc => {
                client.post(&format!("/v1/approvals/{id}/decide"), json!({ "approved": false }))?;
                app.pending_approval = None;
                app.lines.push("approval: denied".into());
            }
            _ => {}
        }
        return Ok(false);
    }
    match key.code {
        KeyCode::Esc => {
            if app.running {
                let _ = client.post_empty(&format!("/v1/sessions/{}/abort", app.session_id));
                app.status = "stopping".into();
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
                return Ok(text == "/quit" || text == "/exit");
            }
            send_prompt(client, app, &text)?;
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
        KeyCode::Home => app.cursor = 0,
        KeyCode::End => app.cursor = app.input.len(),
        KeyCode::Up => history_step(app, -1),
        KeyCode::Down => history_step(app, 1),
        KeyCode::PageUp => app.scroll = app.scroll.saturating_add(8),
        KeyCode::PageDown => app.scroll = app.scroll.saturating_sub(8),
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
                    send_prompt(client, app, &prompt)?;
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

fn handle_slash(client: &Client, app: &mut App, text: &str) -> Result<bool, String> {
    if !text.starts_with('/') {
        return Ok(false);
    }
    let mut parts = text.splitn(2, ' ');
    let name = parts.next().unwrap_or("");
    let rest = parts.next().unwrap_or("").trim();
    match name {
        "/quit" | "/exit" => return Ok(true),
        "/help" => {
            for (cmd, help) in SLASH {
                app.lines.push(format!("{cmd:<12} {help}"));
            }
        }
        "/abort" => {
            let _ = client.post_empty(&format!("/v1/sessions/{}/abort", app.session_id));
            app.lines.push("abort requested".into());
        }
        "/theme" => app.fx.start_wipe(),
        "/clear" => {
            app.lines = vec!["No messages yet. Enter sends. Esc stops. y or n answers an approval. /help lists commands.".into()];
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
        _ => {
            send_prompt(client, app, text)?;
        }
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

fn send_prompt(client: &Client, app: &mut App, text: &str) -> Result<(), String> {
    if app.running {
        app.lines.push("wait for the current turn, or press Esc to stop".into());
        return Ok(());
    }
    client.post(
        &format!("/v1/sessions/{}/messages", app.session_id),
        json!({ "text": text, "model": app.model, "mode": app.mode, "skills": app.skills }),
    )?;
    app.running = true;
    app.status = "running".into();
    app.scroll = 0;
    Ok(())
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
    app.scroll = 0;
    if let Some(events) = transcript.get("events").and_then(Value::as_array) {
        for event in events {
            apply_event(app, event);
        }
    }
    if app.lines.is_empty() {
        app.lines.push("No messages yet. Enter sends. Esc stops. y or n answers an approval. /help lists commands.".into());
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
            let name = payload.get("name").and_then(Value::as_str).unwrap_or("tool");
            let ok = payload.get("ok").and_then(Value::as_bool).unwrap_or(false);
            let output = payload.get("output").and_then(Value::as_str).unwrap_or("");
            let brief: String = if app.expand_tools {
                output.chars().take(2000).collect()
            } else {
                output.chars().take(160).collect()
            };
            app.lines.push(format!("  {}  {name}  {brief}", if ok { "ok" } else { "fail" }));
        }
        "tool.denied" => {
            let name = payload.get("name").and_then(Value::as_str).unwrap_or("tool");
            app.lines.push(format!("  denied  {name}"));
        }
        "approval.requested" => {
            let id = payload.get("id").and_then(Value::as_str).unwrap_or("").to_string();
            let tool = payload.pointer("/request/tool").and_then(Value::as_str).unwrap_or("tool");
            app.pending_approval = Some((id, tool.to_string()));
            app.lines.push(format!("approval  {tool}  y allow, n deny"));
            app.fx.toast(format!("{tool} needs approval: y allows, n denies"), false);
            app.status = "approval".into();
        }
        "approval.decided" => {
            app.pending_approval = None;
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
    if app.lines.len() > 400 {
        let extra = app.lines.len() - 400;
        app.lines.drain(0..extra);
    }
}

fn slash_matches(input: &str) -> Vec<String> {
    if !input.starts_with('/') || input.contains(' ') {
        return Vec::new();
    }
    SLASH
        .iter()
        .filter(|(cmd, _)| cmd.starts_with(input))
        .map(|(cmd, help)| format!("{cmd}  {help}"))
        .collect()
}

fn panel(title: &str, focused: bool, p: Palette) -> Block<'_> {
    Block::default()
        .borders(Borders::ALL)
        .border_type(BorderType::Rounded)
        .title(Span::styled(title, Style::default().fg(if focused { p.accent } else { p.muted })))
        .border_style(Style::default().fg(if focused { p.accent } else { p.line }))
        .style(Style::default().bg(p.panel).fg(p.paper))
}

/// Splits a stored transcript line into a styled tag and body.
fn transcript_line(line: &str, p: Palette) -> Line<'static> {
    let tag = |text: &'static str, color: Color| Span::styled(text, Style::default().fg(color).add_modifier(Modifier::BOLD));
    if let Some(rest) = line.strip_prefix("you  ") {
        return Line::from(vec![tag("you  ", p.accent), Span::styled(rest.to_string(), Style::default().fg(p.paper))]);
    }
    if let Some(rest) = line.strip_prefix("ai   ") {
        return Line::from(vec![tag("ai   ", p.muted), Span::styled(rest.to_string(), Style::default().fg(p.paper))]);
    }
    let color = if line.contains("  fail  ") || line.starts_with("  denied") {
        p.danger
    } else if line.contains("  ok  ") {
        p.ok
    } else {
        p.muted
    };
    Line::from(Span::styled(line.to_string(), Style::default().fg(color)))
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

fn draw(frame: &mut ratatui::Frame, app: &App) {
    let p = palette(app.fx.light);
    let area = frame.area();
    frame.render_widget(Block::default().style(Style::default().bg(p.ground).fg(p.paper)), area);
    let matches = slash_matches(&app.input);
    let todo_height = if app.todos.is_empty() { 0 } else { (app.todos.len() as u16) + 2 };
    let slash_height = if matches.is_empty() { 0 } else { (matches.len() as u16).min(8) + 2 };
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
            Constraint::Length(3),
            Constraint::Length(1),
        ])
        .split(area);

    // Header: wordmark, folder, and the model the next message goes to.
    frame.render_widget(
        Paragraph::new(Line::from(vec![
            Span::styled(" InfaixCode ", Style::default().fg(p.paper).add_modifier(Modifier::BOLD)),
            Span::styled(format!(" {} ", app.project), Style::default().fg(p.muted)),
        ]))
        .style(Style::default().bg(p.ground)),
        chunks[0],
    );
    frame.render_widget(
        Paragraph::new(Line::from(vec![
            Span::styled("model ", Style::default().fg(p.muted)),
            Span::styled(format!("{} ", app.model), Style::default().fg(p.accent)),
        ]))
        .alignment(Alignment::Right),
        chunks[0],
    );
    frame.render_widget(
        Paragraph::new(Span::styled("─".repeat(area.width as usize), Style::default().fg(p.line))),
        chunks[1],
    );

    let visible = chunks[2].height as usize;
    let end = app.lines.len().saturating_sub(app.scroll);
    let start = end.saturating_sub(visible);
    let transcript: Vec<ListItem> = app.lines[start..end]
        .iter()
        .map(|line| ListItem::new(transcript_line(line, p)))
        .collect();
    frame.render_widget(
        List::new(transcript).block(Block::default().padding(Padding::horizontal(1))).style(Style::default().bg(p.ground)),
        chunks[2],
    );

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
        frame.render_widget(List::new(items).block(panel(" sessions  Enter opens, Esc closes ", true, p)), chunks[3]);
    }

    if !matches.is_empty() {
        let items: Vec<ListItem> = matches
            .iter()
            .take(8)
            .map(|row| {
                let (cmd, help) = row.split_once("  ").unwrap_or((row.as_str(), ""));
                ListItem::new(Line::from(vec![
                    Span::styled(format!("{cmd:<11}"), Style::default().fg(p.accent)),
                    Span::styled(help.trim().to_string(), Style::default().fg(p.muted)),
                ]))
            })
            .collect();
        frame.render_widget(List::new(items).block(panel(" commands ", true, p)), chunks[4]);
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
        frame.render_widget(List::new(items).block(panel(" todos ", false, p)), chunks[5]);
    }

    let approval = app.pending_approval.is_some();
    let composer_title = if approval { " approval " } else { " message  Enter sends, Ctrl+T theme " };
    let composer = if approval {
        "y allow    n deny".to_string()
    } else if app.input.is_empty() {
        "Ask about this folder".to_string()
    } else {
        app.input.clone()
    };
    let composer_style = if app.input.is_empty() && !approval { Style::default().fg(p.muted) } else { Style::default().fg(p.paper) };
    frame.render_widget(
        Paragraph::new(composer)
            .style(composer_style)
            .wrap(Wrap { trim: false })
            .block(panel(composer_title, true, p).border_style(Style::default().fg(if approval { p.danger } else { p.accent }))),
        chunks[6],
    );
    if !approval && app.picker.is_none() {
        let cols = app.input[..app.cursor.min(app.input.len())].chars().count() as u16;
        let x = chunks[6].x + 1 + cols;
        frame.set_cursor_position((x.min(chunks[6].x + chunks[6].width.saturating_sub(2)), chunks[6].y + 1));
    }

    // Status line: mode, context gauge, a rolling cost readout, and the decoded status.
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
    spans.push(Span::styled(format!("${:.4}  ", app.fx.cost()), Style::default().fg(p.paper)));
    if app.status == "done" {
        if let Some(at) = app.fx.settled_at {
            spans.push(Span::styled(check_frame(app.fx.progress(at, CHECK_MS)), Style::default().fg(p.ok)));
        }
    }
    let status_color = if app.status == "error" { p.danger } else { p.muted };
    spans.push(Span::styled(decode(&app.status, app.fx.status_at, app.fx.reduced), Style::default().fg(status_color)));
    frame.render_widget(Paragraph::new(Line::from(spans)).style(Style::default().bg(p.ground)), chunks[7]);
    frame.render_widget(
        Paragraph::new(Span::styled(format!("{} ", app.session_id), Style::default().fg(p.muted))).alignment(Alignment::Right),
        chunks[7],
    );

    // Toast stack, top right: newest on top, slides in, collapses as it leaves.
    let width = 46.min(area.width.saturating_sub(2));
    let mut y = chunks[2].y;
    for toast in app.fx.toasts.iter().rev() {
        let enter = ease_out(app.fx.progress(toast.born, 200));
        let collapse = toast.closing.map(|at| app.fx.progress(at, COLLAPSE_MS)).unwrap_or(0.0);
        let height = (3.0 * (1.0 - collapse)).round() as u16;
        if height == 0 || y + height > chunks[6].y {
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

    #[test]
    fn ignores_key_release() {
        assert!(!accept_key(KeyEventKind::Release));
        assert!(accept_key(KeyEventKind::Press));
        assert!(accept_key(KeyEventKind::Repeat));
    }

    #[test]
    fn applies_user_and_assistant_events() {
        let mut app = App {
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
            quit_armed: None,
            scroll: 0,
            expand_tools: false,
            picker: None,
            picker_idx: 0,
            first_prompt: None,
            fx: Fx::default(),
            skills: Vec::new(),
        };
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
}
