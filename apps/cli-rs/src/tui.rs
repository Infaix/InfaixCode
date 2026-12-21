use crate::args::CliArgs;
use crate::discovery::infaix_home;
use crate::headless::open_session;
use crate::http::{json_str, Client};
use crate::sse::spawn_sse;
use crossterm::event::{self, Event, KeyCode, KeyEvent, KeyEventKind, KeyModifiers};
use crossterm::terminal::{disable_raw_mode, enable_raw_mode, EnterAlternateScreen, LeaveAlternateScreen};
use crossterm::ExecutableCommand;
use ratatui::layout::{Constraint, Direction, Layout};
use ratatui::style::{Color, Modifier, Style};
use ratatui::text::{Line, Span};
use ratatui::widgets::{Block, Borders, List, ListItem, Paragraph, Wrap};
use ratatui::Terminal;
use serde_json::{json, Value};
use std::fs;
use std::io::{stdout, Stdout};
use std::sync::mpsc;
use std::time::{Duration, Instant};

const COPPER: Color = Color::Rgb(208, 138, 76);
const GRAPHITE: Color = Color::Rgb(20, 18, 16);
const PAPER: Color = Color::Rgb(239, 232, 220);
const MUTED: Color = Color::Rgb(179, 168, 154);
const YOU: Color = Color::Rgb(208, 138, 76);
const MODES: [&str; 3] = ["default", "accept-edits", "plan"];
const SLASH: [(&str, &str); 18] = [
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
        lines: vec!["InfaixCode  ·  Enter send  ·  Esc stop  ·  y/n approve  ·  /help".into()],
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
            send_prompt(client, &mut app, &prompt)?;
        }
    }

    enable_raw_mode().map_err(|err| err.to_string())?;
    stdout().execute(EnterAlternateScreen).map_err(|err| err.to_string())?;
    let _guard = TerminalGuard;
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
        terminal.draw(|frame| draw(frame, app)).map_err(|err| err.to_string())?;
        if event::poll(Duration::from_millis(50)).map_err(|err| err.to_string())? {
            if let Event::Key(key) = event::read().map_err(|err| err.to_string())? {
                if !accept_key(key.kind) {
                    continue;
                }
                if handle_key(client, app, key)? {
                    break;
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
            if app.cursor > 0 {
                app.cursor -= 1;
                app.input.remove(app.cursor);
            }
        }
        KeyCode::Delete => {
            if app.cursor < app.input.len() {
                app.input.remove(app.cursor);
            }
        }
        KeyCode::Left => app.cursor = app.cursor.saturating_sub(1),
        KeyCode::Right => app.cursor = (app.cursor + 1).min(app.input.len()),
        KeyCode::Home => app.cursor = 0,
        KeyCode::End => app.cursor = app.input.len(),
        KeyCode::Up => history_step(app, -1),
        KeyCode::Down => history_step(app, 1),
        KeyCode::PageUp => app.scroll = app.scroll.saturating_add(8),
        KeyCode::PageDown => app.scroll = app.scroll.saturating_sub(8),
        KeyCode::BackTab => cycle_mode(client, app)?,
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
        KeyCode::Esc | KeyCode::Char('q') => return Ok(true),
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
        "/clear" => {
            app.lines = vec!["InfaixCode  ·  Enter send  ·  Esc stop  ·  y/n approve  ·  /help".into()];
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
            app.lines.push(format!("{count} request(s) · {tokens} tokens · ${cost:.6}"));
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
        "rewound · restored {} · deleted {} · events {}",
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
        json!({ "text": text, "model": app.model, "mode": app.mode }),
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
    app.lines = vec!["InfaixCode  ·  Enter send  ·  Esc stop  ·  y/n approve  ·  /help".into()];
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

fn apply_event(app: &mut App, event: &Value) {
    let kind = event.get("type").and_then(Value::as_str).unwrap_or("");
    let payload = event.get("payload").cloned().unwrap_or(Value::Null);
    match kind {
        "message.user" => {
            let text = payload.get("text").and_then(Value::as_str).unwrap_or("");
            app.lines.push(format!("you  {text}"));
        }
        "message.assistant.delta" => {
            let text = payload.get("text").and_then(Value::as_str).unwrap_or("");
            if let Some(last) = app.lines.last_mut() {
                if last.starts_with("ai   ") {
                    last.push_str(text);
                    return;
                }
            }
            app.lines.push(format!("ai   {text}"));
        }
        "message.assistant.final" => {
            let text = payload.get("content").and_then(Value::as_str).unwrap_or("");
            if let Some(last) = app.lines.last_mut() {
                if last.starts_with("ai   ") {
                    *last = format!("ai   {text}");
                    return;
                }
            }
            if !text.is_empty() {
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
        }
        "mode.changed" => {
            if let Some(mode) = payload.get("mode").and_then(Value::as_str) {
                app.mode = mode.to_string();
            }
        }
        "agent.settled" => {
            app.running = false;
            app.status = if payload.get("ok").and_then(Value::as_bool).unwrap_or(false) {
                "idle".into()
            } else {
                "error".into()
            };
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

fn draw(frame: &mut ratatui::Frame, app: &App) {
    let matches = slash_matches(&app.input);
    let todo_height = if app.todos.is_empty() { 0 } else { (app.todos.len() as u16) + 2 };
    let slash_height = if matches.is_empty() { 0 } else { (matches.len() as u16).min(8) + 2 };
    let picker_height = if app.picker.is_some() { 10 } else { 0 };
    let chunks = Layout::default()
        .direction(Direction::Vertical)
        .constraints([
            Constraint::Min(6),
            Constraint::Length(picker_height),
            Constraint::Length(slash_height),
            Constraint::Length(todo_height),
            Constraint::Length(4),
            Constraint::Length(1),
        ])
        .split(frame.area());

    let visible = chunks[0].height.saturating_sub(2) as usize;
    let end = app.lines.len().saturating_sub(app.scroll);
    let start = end.saturating_sub(visible);
    let transcript: Vec<ListItem> = app.lines[start..end]
        .iter()
        .map(|line| {
            let style = if line.starts_with("you  ") {
                Style::default().fg(YOU)
            } else if line.starts_with("ai   ") {
                Style::default().fg(PAPER)
            } else {
                Style::default().fg(MUTED)
            };
            ListItem::new(Line::from(Span::styled(line.clone(), style)))
        })
        .collect();
    frame.render_widget(
        List::new(transcript).block(
            Block::default()
                .borders(Borders::ALL)
                .title(" InfaixCode ")
                .border_style(Style::default().fg(COPPER))
                .style(Style::default().bg(GRAPHITE)),
        ),
        chunks[0],
    );

    if let Some(rows) = &app.picker {
        let items: Vec<ListItem> = rows
            .iter()
            .enumerate()
            .map(|(i, (id, status, title))| {
                let mark = if i == app.picker_idx { ">" } else { " " };
                ListItem::new(format!("{mark} {}  {id}  {status}  {title}", i + 1))
            })
            .collect();
        frame.render_widget(
            List::new(items).block(Block::default().borders(Borders::ALL).title(" sessions ").border_style(Style::default().fg(COPPER))),
            chunks[1],
        );
    }

    if !matches.is_empty() {
        let items: Vec<ListItem> = matches.iter().take(8).map(|row| ListItem::new(row.as_str())).collect();
        frame.render_widget(
            List::new(items).block(Block::default().borders(Borders::ALL).title(" commands ")),
            chunks[2],
        );
    }

    if !app.todos.is_empty() {
        let items: Vec<ListItem> = app.todos.iter().map(|todo| ListItem::new(todo.as_str())).collect();
        frame.render_widget(
            List::new(items).block(Block::default().borders(Borders::ALL).title(" todos ")),
            chunks[3],
        );
    }

    let composer_title = if app.pending_approval.is_some() {
        " approval "
    } else {
        " composer "
    };
    let composer = if app.pending_approval.is_some() {
        "y allow    n deny".to_string()
    } else {
        format!("> {}", app.input)
    };
    frame.render_widget(
        Paragraph::new(composer)
            .wrap(Wrap { trim: false })
            .block(
                Block::default()
                    .borders(Borders::ALL)
                    .title(composer_title)
                    .border_style(Style::default().fg(COPPER)),
            ),
        chunks[4],
    );
    if app.pending_approval.is_none() && app.picker.is_none() {
        let cols = app.input[..app.cursor.min(app.input.len())].chars().count() as u16;
        let x = chunks[4].x + 3 + cols;
        let y = chunks[4].y + 1;
        frame.set_cursor_position((x.min(chunks[4].x + chunks[4].width.saturating_sub(2)), y));
    }

    let ctx = app.ctx.map(|pct| format!(" · ctx {pct}%")).unwrap_or_default();
    let status = format!(
        " {} · {} · {}{} · ${:.4} · engine ok · {} ",
        app.model, app.mode, app.status, ctx, app.cost_usd, app.session_id
    );
    frame.render_widget(
        Paragraph::new(status).style(Style::default().fg(MUTED).add_modifier(Modifier::DIM)),
        chunks[5],
    );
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
        };
        apply_event(&mut app, &json!({"type":"message.user","payload":{"text":"hello"}}));
        apply_event(&mut app, &json!({"type":"message.assistant.delta","payload":{"text":"Echo"}}));
        apply_event(&mut app, &json!({"type":"message.assistant.final","payload":{"content":"Echo mode"}}));
        apply_event(&mut app, &json!({"type":"agent.settled","payload":{"ok":true}}));
        assert_eq!(app.lines[0], "you  hello");
        assert_eq!(app.lines[1], "ai   Echo mode");
        assert!(!app.running);
    }
}
