//! Native InfaixCode desktop. Chat, Dev, and Cowork tabs on the local engine.
//! The terminal client stays `apps/cli-rs`. assumes OD-26, OD-28.
mod discovery;
mod http;
mod input;
mod sse;
mod term;

use discovery::{ensure_engine, Discovery};
use gpui::{
    App, Bounds, Context, Entity, EntityInputHandler, FocusHandle, Focusable, KeyBinding, Window, WindowBounds,
    WindowOptions, div, prelude::*, px, rgb, size,
};
use gpui_platform::application;
use http::{json_str, Client};
use input::{Quit, TextInput};
use ropey::Rope;
use serde_json::{json, Value};
use sse::spawn_sse;
use std::sync::mpsc::{self, Receiver};
use std::sync::{Arc, Mutex};
use std::thread;
use term::UserTerminal;

#[derive(Clone, Copy, PartialEq, Eq)]
enum Tab {
    Chat,
    Dev,
    Cowork,
}

enum EngineSlot {
    Starting,
    Ready(Discovery),
    Failed(String),
}

struct Shell {
    tab: Tab,
    composer: Entity<TextInput>,
    term_input: Entity<TextInput>,
    focus: FocusHandle,
    engine: Arc<Mutex<EngineSlot>>,
    client: Option<Client>,
    events: Option<Receiver<Value>>,
    session_id: Option<String>,
    transcript: Vec<String>,
    activity: Vec<String>,
    sessions: Vec<String>,
    files: Vec<(String, String)>,
    editor: Rope,
    editor_path: String,
    status: String,
    palette: bool,
    terminal: UserTerminal,
    project_root: String,
}

impl Focusable for Shell {
    fn focus_handle(&self, _: &App) -> FocusHandle {
        self.focus.clone()
    }
}

impl Shell {
    fn poll(&mut self, cx: &mut Context<Self>) {
        if self.client.is_none() {
            let slot = self.engine.lock().ok().map(|guard| match &*guard {
                EngineSlot::Starting => None,
                EngineSlot::Ready(discovery) => Some(Ok(discovery.clone())),
                EngineSlot::Failed(err) => Some(Err(err.clone())),
            });
            match slot.flatten() {
                Some(Ok(discovery)) => {
                    self.status = format!("engine · port {}", discovery.port);
                    self.client = Some(Client::new(discovery));
                    self.refresh_sessions();
                    self.refresh_files();
                }
                Some(Err(err)) => self.status = err,
                None => {}
            }
        }
        let pending = self.events.as_ref().map(|rx| {
            let mut pending = Vec::new();
            while let Ok(event) = rx.try_recv() {
                pending.push(event);
            }
            pending
        });
        if let Some(pending) = pending {
            for event in pending {
                self.ingest(&event);
            }
        }
        let _ = cx;
    }

    fn ingest(&mut self, event: &Value) {
        if let Some(session_id) = &self.session_id {
            if event.get("sessionId").and_then(Value::as_str).is_some_and(|id| id != session_id) {
                return;
            }
        }
        let kind = event.get("type").and_then(Value::as_str).unwrap_or("");
        let payload = event.get("payload").cloned().unwrap_or(Value::Null);
        match kind {
            "message.user" => self.transcript.push(format!("you  {}", payload.get("text").and_then(Value::as_str).unwrap_or(""))),
            "message.assistant.final" => {
                self.transcript.push(format!("agent  {}", payload.get("content").and_then(Value::as_str).unwrap_or("")))
            }
            "tool.started" | "tool.finished" | "tool.output" => {
                let name = payload.get("name").and_then(Value::as_str).unwrap_or("tool");
                self.activity.push(format!("{kind}  {name}"));
            }
            "approval.requested" => {
                let id = payload.get("id").and_then(Value::as_str).unwrap_or("");
                self.activity.push(format!("approval  {id}"));
                self.status = format!("approval waiting · {id}");
            }
            "agent.settled" => self.status = "turn settled".into(),
            _ => {}
        }
    }

    fn refresh_sessions(&mut self) {
        let Some(client) = &self.client else { return };
        if let Ok(Value::Array(rows)) = client.get("/v1/sessions") {
            self.sessions = rows
                .iter()
                .map(|row| format!("{}  {}", json_str(row, "id"), json_str(row, "title")))
                .collect();
        }
    }

    fn refresh_files(&mut self) {
        let Some(client) = &self.client else { return };
        let root = urlencoding(&self.project_root);
        if let Ok(body) = client.get(&format!("/v1/files?root={root}")) {
            if let Some(entries) = body.get("entries").and_then(Value::as_array) {
                self.files = entries
                    .iter()
                    .map(|entry| (json_str(entry, "path"), json_str(entry, "name")))
                    .collect();
            }
        }
    }

    fn open_file(&mut self, relative: &str) {
        let Some(client) = &self.client else { return };
        let root = urlencoding(&self.project_root);
        let path = urlencoding(relative);
        if let Ok(body) = client.get(&format!("/v1/file?root={root}&path={path}")) {
            let text = body.get("text").or_else(|| body.get("content")).and_then(Value::as_str).unwrap_or("");
            self.editor = Rope::from_str(text);
            self.editor_path = relative.to_string();
        }
    }

    fn send(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let text = self.composer.update(cx, |input, cx| input.take_text(window, cx));
        let text = text.trim().to_string();
        if text.is_empty() {
            return;
        }
        let Some(client) = &self.client else {
            self.status = "engine is not ready".into();
            return;
        };
        if self.session_id.is_none() {
            match client.post("/v1/sessions", json!({ "projectRoot": self.project_root, "title": "Desktop session" })) {
                Ok(session) => self.session_id = Some(json_str(&session, "id")),
                Err(err) => {
                    self.status = err;
                    return;
                }
            }
        }
        let session_id = self.session_id.clone().unwrap_or_default();
        if self.events.is_none() {
            let (tx, rx) = mpsc::channel();
            spawn_sse(client.discovery.port, client.discovery.token.clone(), None, tx);
            self.events = Some(rx);
        }
        let model = if self.tab == Tab::Chat { "echo/echo" } else { "echo/echo" };
        match client.post(&format!("/v1/sessions/{session_id}/messages"), json!({ "text": text, "model": model })) {
            Ok(_) => {
                self.status = "turn running".into();
                self.refresh_sessions();
            }
            Err(err) => self.status = err,
        }
    }

    fn start_mission(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.tab = Tab::Cowork;
        let goal = self.composer.read(cx).text().to_string();
        let goal = if goal.trim().is_empty() {
            "Inspect the project and report the next engineering step.".to_string()
        } else {
            goal
        };
        self.composer.update(cx, |input, cx| {
            let _ = input.take_text(window, cx);
        });
        self.transcript.push("cowork  Lead · Scout · Builder · Critic · Verifier".into());
        self.transcript.push("cowork  isolation: none (boxes land in NA-08)".into());
        let prompt = format!(
            "You are the Lead of a Cowork mission. Goal: {goal}. Split the goal into subtasks and use the task tool for parallel work. Stop when the goal is met or you are stuck."
        );
        self.composer.update(cx, |input, cx| {
            input.replace_placeholder_text(&prompt, window, cx);
        });
        self.send(window, cx);
    }

    fn send_terminal(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let line = self.term_input.update(cx, |input, cx| input.take_text(window, cx));
        if !line.trim().is_empty() {
            self.terminal.write_line(line.trim());
        }
    }
}

impl TextInput {
    fn replace_placeholder_text(&mut self, text: &str, window: &mut Window, cx: &mut Context<Self>) {
        self.replace_text_in_range(None, text, window, cx);
    }
}

impl Render for Shell {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        self.poll(cx);
        window.request_animation_frame();
        let tab = self.tab;
        let status = self.status.clone();
        let transcript = self.transcript.clone();
        let activity = self.activity.clone();
        let sessions = self.sessions.clone();
        let files = self.files.clone();
        let editor_path = self.editor_path.clone();
        let editor_lines: Vec<String> = self.editor.lines().take(80).map(|line| line.to_string()).collect();
        let term_lines = self.terminal.snapshot();
        let palette = self.palette;

        div()
            .size_full()
            .flex()
            .flex_col()
            .bg(rgb(0x0c1214))
            .text_color(rgb(0xe7eef0))
            .child(title_bar(tab, &status, cx))
            .child(if palette {
                div()
                    .px_3()
                    .py_2()
                    .bg(rgb(0x172024))
                    .child("Ctrl+K  Chat · Dev · Cowork · Send · Start mission · Terminal stays in the bottom pane and in infaix")
                    .into_any_element()
            } else {
                div().into_any_element()
            })
            .child(match tab {
                Tab::Chat => chat_body(sessions, transcript, self.composer.clone()).into_any_element(),
                Tab::Dev => dev_body(files, editor_path, editor_lines, transcript, activity, term_lines, self.composer.clone(), self.term_input.clone(), cx).into_any_element(),
                Tab::Cowork => cowork_body(transcript, activity, self.composer.clone(), cx).into_any_element(),
            })
    }
}

fn title_bar(tab: Tab, status: &str, cx: &mut Context<Shell>) -> impl IntoElement {
    div()
        .flex()
        .items_center()
        .gap_2()
        .px_3()
        .py_2()
        .bg(rgb(0x12191c))
        .child(tab_button("Chat", Tab::Chat, tab, cx))
        .child(tab_button("Dev", Tab::Dev, tab, cx))
        .child(tab_button("Cowork", Tab::Cowork, tab, cx))
        .child(div().flex_grow_1().child(status.to_string()))
        .child(
            div()
                .id("send")
                .px_3()
                .py_1()
                .bg(rgb(0x3cb8a4))
                .text_color(rgb(0x0c1214))
                .cursor_pointer()
                .child("Send")
                .on_click(cx.listener(|this, _, window, cx| this.send(window, cx))),
        )
}

fn tab_button(label: &'static str, value: Tab, current: Tab, cx: &mut Context<Shell>) -> impl IntoElement {
    let active = value == current;
    div()
        .id(label)
        .px_3()
        .py_1()
        .cursor_pointer()
        .bg(rgb(if active { 0x3cb8a4 } else { 0x172024 }))
        .text_color(rgb(if active { 0x0c1214 } else { 0xe7eef0 }))
        .child(label)
        .on_click(cx.listener(move |this, _, _, cx| {
            this.tab = value;
            if value == Tab::Dev {
                this.refresh_files();
            }
            cx.notify();
        }))
}

fn chat_body(sessions: Vec<String>, transcript: Vec<String>, composer: Entity<TextInput>) -> impl IntoElement {
    div()
        .flex()
        .flex_grow_1()
        .child(
            div()
                .w(px(240.))
                .p_2()
                .bg(rgb(0x12191c))
                .child(div().child("Sessions"))
                .children(sessions.into_iter().map(|row| div().text_sm().child(row))),
        )
        .child(
            div()
                .flex()
                .flex_col()
                .flex_grow_1()
                .p_2()
                .child(div().child("Chat"))
                .children(transcript.into_iter().map(|line| div().text_sm().child(line)))
                .child(div().flex_grow_1())
                .child(composer),
        )
}

fn dev_body(
    files: Vec<(String, String)>,
    editor_path: String,
    editor_lines: Vec<String>,
    transcript: Vec<String>,
    activity: Vec<String>,
    term_lines: Vec<String>,
    composer: Entity<TextInput>,
    term_input: Entity<TextInput>,
    cx: &mut Context<Shell>,
) -> impl IntoElement {
    div()
        .flex()
        .flex_col()
        .flex_grow_1()
        .child(
            div()
                .flex()
                .flex_grow_1()
                .child(
                    div()
                        .w(px(220.))
                        .p_2()
                        .bg(rgb(0x12191c))
                        .child(div().child("Files"))
                        .children(files.into_iter().map(|(path, name)| {
                            let open_path = path.clone();
                            div()
                                .id(path)
                                .text_sm()
                                .cursor_pointer()
                                .child(name)
                                .on_click(cx.listener(move |this, _, _, cx| {
                                    this.open_file(&open_path);
                                    cx.notify();
                                }))
                        })),
                )
                .child(
                    div()
                        .flex()
                        .flex_col()
                        .flex_grow_1()
                        .p_2()
                        .child(div().child(if editor_path.is_empty() { "Editor".into() } else { editor_path }))
                        .children(editor_lines.into_iter().map(|line| {
                            div().font_family("Consolas").text_sm().child(line)
                        })),
                )
                .child(
                    div()
                        .w(px(280.))
                        .p_2()
                        .bg(rgb(0x12191c))
                        .child(div().child("Agent"))
                        .children(transcript.into_iter().map(|line| div().text_sm().child(line)))
                        .child(div().child("Activity"))
                        .children(activity.into_iter().map(|line| div().text_sm().child(line)))
                        .child(composer),
                ),
        )
        .child(
            div()
                .h(px(180.))
                .p_2()
                .bg(rgb(0x081012))
                .child(div().child("Terminal · separate from the agent"))
                .children(term_lines.into_iter().rev().take(8).collect::<Vec<_>>().into_iter().rev().map(|line| {
                    div().font_family("Consolas").text_sm().child(line)
                }))
                .child(term_input)
                .child(
                    div()
                        .id("term-send")
                        .cursor_pointer()
                        .child("Run in terminal")
                        .on_click(cx.listener(|this, _, window, cx| this.send_terminal(window, cx))),
                ),
        )
}

fn cowork_body(transcript: Vec<String>, activity: Vec<String>, composer: Entity<TextInput>, cx: &mut Context<Shell>) -> impl IntoElement {
    div()
        .flex()
        .flex_grow_1()
        .child(
            div()
                .w(px(220.))
                .p_2()
                .bg(rgb(0x12191c))
                .child(div().child("Team"))
                .child(div().child("Lead"))
                .child(div().child("Scout"))
                .child(div().child("Builder"))
                .child(div().child("Builder"))
                .child(div().child("Critic"))
                .child(div().child("Verifier"))
                .child(
                    div()
                        .id("mission")
                        .mt_2()
                        .px_2()
                        .py_1()
                        .bg(rgb(0x3cb8a4))
                        .text_color(rgb(0x0c1214))
                        .cursor_pointer()
                        .child("Start mission")
                        .on_click(cx.listener(|this, _, window, cx| this.start_mission(window, cx))),
                ),
        )
        .child(
            div()
                .flex()
                .flex_col()
                .flex_grow_1()
                .p_2()
                .child(div().child("Board"))
                .child(div().text_sm().child("Isolation is none until boxes land. Approvals stay on."))
                .children(transcript.into_iter().map(|line| div().text_sm().child(line)))
                .children(activity.into_iter().map(|line| div().text_sm().child(line)))
                .child(div().flex_grow_1())
                .child(composer),
        )
}

fn urlencoding(value: &str) -> String {
    let mut out = String::new();
    for byte in value.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' | b'/' | b':' | b'\\' => out.push(byte as char),
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}

fn main() {
    let engine = Arc::new(Mutex::new(EngineSlot::Starting));
    let engine_thread = engine.clone();
    thread::spawn(move || {
        let slot = match ensure_engine() {
            Ok(discovery) => EngineSlot::Ready(discovery),
            Err(err) => EngineSlot::Failed(err),
        };
        if let Ok(mut guard) = engine_thread.lock() {
            *guard = slot;
        }
    });
    let project_root = std::env::current_dir()
        .map(|path| path.to_string_lossy().into_owned())
        .unwrap_or_else(|_| ".".into());

    application().run(move |cx: &mut App| {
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
        ]);
        cx.on_action(|_: &Quit, cx| cx.quit());
        let bounds = Bounds::centered(None, size(px(1280.0), px(800.0)), cx);
        let engine = engine.clone();
        let project_root = project_root.clone();
        cx.open_window(
            WindowOptions {
                window_bounds: Some(WindowBounds::Windowed(bounds)),
                ..Default::default()
            },
            move |window, cx| {
                let composer = cx.new(|cx| TextInput::new("Message, or a mission goal…", cx));
                let term_input = cx.new(|cx| TextInput::new("Terminal command", cx));
                window.focus(&composer.focus_handle(cx), cx);
                cx.new(|cx| {
                    cx.observe(&composer, |_, _, cx| cx.notify()).detach();
                    Shell {
                        tab: Tab::Chat,
                        composer,
                        term_input,
                        focus: cx.focus_handle(),
                        engine,
                        client: None,
                        events: None,
                        session_id: None,
                        transcript: Vec::new(),
                        activity: Vec::new(),
                        sessions: Vec::new(),
                        files: Vec::new(),
                        editor: Rope::new(),
                        editor_path: String::new(),
                        status: "starting engine".into(),
                        palette: false,
                        terminal: UserTerminal::start(),
                        project_root,
                    }
                })
            },
        )
        .detach_and_log_err(cx);
        cx.activate(true);
    });
}
