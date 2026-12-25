//! Engine I/O off the UI thread. The shell sends `Cmd`s and drains `Msg`s on a timer,
//! so a slow or hung engine never freezes the window.
use crate::discovery::{engine_is_old, ensure_engine};
use crate::http::{Client, json_str};
use crate::sse::spawn_sse;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::sync::mpsc::{self, Receiver, Sender};
use std::thread;

pub enum Cmd {
    Sessions,
    DeleteChat { id: String },
    /// The same question to another model, in a chat of its own.
    Rival { route: String, session: Option<String>, root: String, text: String },
    /// Runs beside the others, for requests that wait on a provider. `what` may end with whom it is about.
    Side { method: &'static str, path: String, body: Value, what: String },
    Files { root: String, dir: String },
    Mentions { root: String, query: String },
    File { root: String, path: String },
    /// `at` names the text this was, so edits typed while it runs stay marked as unsaved.
    Save { root: String, editor: u64, at: u64, path: String, text: String, version: Option<String> },
    Create { root: String, path: String },
    /// Which of these (path, version) files are different on disk now?
    CheckFiles { root: String, files: Vec<(String, String)> },
    /// Puts back the text a file had before the agent's change, if nobody changed it since.
    Revert { root: String, path: String, before: String, after: String },
    Send { session: Option<String>, root: String, text: String, model: String, skills: Vec<String>, mode: String },
    Skills { root: String },
    Missions,
    MissionStart { session: Option<String>, root: String, goal: String, check: String, rounds: u8, skills: Vec<String>, model: String },
    MissionStop { id: String },
    MissionResume { id: String },
    Changes { session: String },
    Trust { session: Option<String>, root: String, trusted: bool },
    OpenKeys,
    TrustState { root: String },
    /// `ahead`: fetched before it was asked for, only kept.
    Transcript { session: String, ahead: bool },
    Models,
    Usage,
    Decide { id: String, approved: bool },
    Stop { session: String },
    /// Runs one of the engine's commands, such as /ecc:plan.
    Command { session: Option<String>, root: String, name: String, args: String, mode: String },
    Commands { root: String },
    /// Reads the engine settings, or changes the built-in ECC switch when given.
    EngineSettings { ecc: Option<bool> },
    Image { root: String, path: String },
    /// A plain request whose answer goes back as it is. `what` says what was asked for.
    Api { method: &'static str, path: String, body: Value, what: &'static str },
    /// For the editor window. These run beside everything else, because Git and models can take a while.
    Ide { method: &'static str, path: String, body: Value, tag: crate::studio::Tag },
}

#[derive(Clone, Serialize, Deserialize)]
pub struct ModelRow {
    pub route: String,
    pub label: String,
    pub free: bool,
    pub context: Option<u64>,
    /// USD per token.
    pub price_in: Option<f64>,
    pub price_out: Option<f64>,
    /// How hard it can think, from its provider. Empty when it has no such choice.
    #[serde(default)]
    pub efforts: Vec<String>,
    #[serde(default)]
    pub effort_default: Option<String>,
    #[serde(default)]
    pub effort: Option<String>,
}

#[derive(Clone, Copy, Default)]
pub struct Spend {
    pub tokens: f64,
    pub cost: f64,
}

#[derive(Clone)]
pub struct SkillRow {
    pub id: String,
    pub name: String,
    pub description: String,
    pub source: String,
}

#[derive(Clone)]
pub struct MissionRow {
    pub id: String,
    pub session: String,
    pub goal: String,
    pub check: String,
    pub status: String,
    pub reason: String,
    pub round: u64,
    pub max_rounds: u64,
    pub updated: String,
}

#[derive(Clone)]
pub struct ChangeRow {
    pub path: String,
    pub before: Option<String>,
    pub after: Option<String>,
    /// (added, removed), computed here off the UI thread; None when the file is too large to diff.
    pub counts: Option<(usize, usize)>,
}

pub enum Msg {
    Ready { port: u16 },
    Failed(String),
    /// Rows, and when each was last used.
    /// Id and title, when each last changed, and the ones with an agent at work.
    Sessions(Vec<(String, String)>, HashMap<String, u64>, Vec<String>),
    ChatGone { id: String, err: Option<String> },
    Rival { route: String, session: Option<String>, err: Option<String> },
    Side { what: String, answer: Result<Value, String> },
    /// Folder listing: (path, name, is_dir) rows for `dir` ("" is the project root).
    Files { dir: String, rows: Vec<(String, String, bool)> },
    Mentions { query: String, paths: Vec<String> },
    File(crate::editor::Opened),
    Saved { editor: u64, at: u64, version: String },
    SaveFailed { editor: u64, err: String },
    Created { path: String },
    FilesChanged(Vec<crate::editor::Opened>),
    Reverted { path: String },
    /// The session exists and the message is about to be posted, so its first events can be shown.
    SessionReady { session: String },
    Sent,
    SendFailed { session: Option<String>, err: String },
    Stopped { session: String, was_running: bool },
    StopFailed(String),
    /// A list did not load. The view shows the reason with a way to try again.
    LoadFailed { what: &'static str, err: String },
    Transcript { session: String, events: Vec<Value>, ahead: bool },
    Commands(Vec<(String, String)>),
    EngineSettings { ecc: bool },
    Image(crate::image_view::Picture),
    Nothing,
    Api { what: &'static str, body: Value },
    Ide { tag: crate::studio::Tag, answer: Result<Value, String> },
    Models(Vec<ModelRow>),
    Usage { today: Spend },
    Decided { id: String, approved: bool },
    DecideFailed { id: String, err: String },
    Skills(Vec<SkillRow>),
    Missions(Vec<MissionRow>),
    MissionStarted { session: String },
    Changes { session: String, files: Vec<ChangeRow> },
    Trusted { trusted: bool },
    TrustState(bool),
    /// The running engine or gate started before the code on disk was last changed.
    OldEngine,
    Done(String),
    Event(Value),
    Error(String),
}

pub fn start() -> (Sender<Cmd>, Receiver<Msg>) {
    let (cmd_tx, cmd_rx) = mpsc::channel::<Cmd>();
    let (msg_tx, msg_rx) = mpsc::channel::<Msg>();
    thread::spawn(move || {
        let discovery = match ensure_engine() {
            Ok(discovery) => discovery,
            Err(err) => {
                let _ = msg_tx.send(Msg::Failed(err));
                return;
            }
        };
        let _ = msg_tx.send(Msg::Ready { port: discovery.port });
        let old = msg_tx.clone();
        thread::spawn(move || {
            if engine_is_old() {
                let _ = old.send(Msg::OldEngine);
            }
        });
        let (event_tx, event_rx) = mpsc::channel::<Value>();
        // Only what happens from now on: the lists are asked for on their own.
        spawn_sse(discovery.port, discovery.token.clone(), Some("now".into()), event_tx);
        let forward = msg_tx.clone();
        thread::spawn(move || {
            while let Ok(event) = event_rx.recv() {
                if forward.send(Msg::Event(event)).is_err() {
                    return;
                }
            }
        });
        let client = Client::new(discovery);
        while let Ok(cmd) = cmd_rx.recv() {
            let msg = run(&client, cmd, &msg_tx);
            if msg_tx.send(msg).is_err() {
                return;
            }
        }
    });
    (cmd_tx, msg_rx)
}

fn open_file(client: &Client, root: &str, path: &str) -> Result<crate::editor::Opened, String> {
    let body = client.get(&format!("/v1/file?edit=1&root={}&path={}", encode(root), encode(path)))?;
    Ok(crate::editor::Opened {
        path: json_str(&body, "path"),
        text: json_str(&body, "text"),
        version: json_str(&body, "version"),
        read_only: body.get("readOnly").and_then(Value::as_str).map(str::to_string),
    })
}

fn run(client: &Client, cmd: Cmd, early: &Sender<Msg>) -> Msg {
    let failed = |what: &'static str, err: String| Msg::LoadFailed { what, err: format!("Could not load the {what}: {err}") };
    match cmd {
        Cmd::Sessions => match client.get("/v1/sessions") {
            Ok(Value::Array(rows)) => Msg::Sessions(
                rows.iter()
                    .map(|row| (json_str(row, "id"), json_str(row, "title")))
                    .collect(),
                rows.iter().filter_map(|row| Some((json_str(row, "id"), crate::chats::seconds(&json_str(row, "updatedAt"))?))).collect(),
                rows.iter().filter(|row| row["running"].as_bool() == Some(true)).map(|row| json_str(row, "id")).collect(),
            ),
            Ok(_) => Msg::Sessions(Vec::new(), HashMap::new(), Vec::new()),
            Err(err) => failed("sessions", err),
        },
        Cmd::DeleteChat { id } => {
            let err = client.delete(&format!("/v1/sessions/{}", encode(&id))).err();
            // Someone else deleted it already.
            Msg::ChatGone { id, err: err.filter(|err| !err.starts_with("session not found")) }
        }
        Cmd::Rival { route, session, root, text } => {
            let (client, done) = (client.patient(), early.clone());
            thread::spawn(move || {
                // Named after the model, so the chats of one question can be told apart.
                let model = route.rsplit('/').next().unwrap_or(&route);
                let title = format!("{model}: {}", text.lines().next().unwrap_or("").chars().take(60).collect::<String>());
                let msg = match open_session(&client, session, &root, &title) {
                    Err(err) => Msg::Rival { route, session: None, err: Some(err) },
                    Ok(id) => {
                        // Plan mode reads and changes nothing, so several models can work in one folder.
                        let sent = client.post_once(&format!("/v1/sessions/{id}/messages"), json!({ "text": text, "model": route, "mode": "plan" }));
                        Msg::Rival { route, session: Some(id), err: sent.err() }
                    }
                };
                let _ = done.send(msg);
            });
            Msg::Nothing
        }
        Cmd::Side { method, path, body, what } => {
            let (client, done) = (client.patient(), early.clone());
            thread::spawn(move || {
                let answer = client.request(method, &path, (!body.is_null()).then_some(body));
                let _ = done.send(Msg::Side { what, answer });
            });
            Msg::Nothing
        }
        Cmd::Files { root, dir } => match client.get(&format!("/v1/files?root={}&path={}", encode(&root), encode(&dir))) {
            Ok(body) => Msg::Files {
                rows: body
                    .get("entries")
                    .and_then(Value::as_array)
                    .map(|rows| {
                        rows.iter()
                            .map(|row| (json_str(row, "path"), json_str(row, "name"), json_str(row, "type") == "dir"))
                            .collect()
                    })
                    .unwrap_or_default(),
                dir,
            },
            Err(err) => failed("files", err),
        },
        Cmd::Mentions { root, query } => match client.get(&format!("/v1/mentions?root={}&q={}", encode(&root), encode(&query))) {
            Ok(body) => Msg::Mentions {
                paths: body
                    .get("files")
                    .and_then(Value::as_array)
                    .map(|rows| rows.iter().filter_map(|v| v.as_str().map(str::to_string)).collect())
                    .unwrap_or_default(),
                query,
            },
            Err(err) => Msg::Error(format!("File search failed: {err}")),
        },
        Cmd::File { root, path } => {
            match open_file(client, &root, &path) {
                Ok(file) => Msg::File(file),
                Err(err) => Msg::Error(format!("{path} did not open: {err}")),
            }
        }
        Cmd::Save { root, editor, at, path, text, version } => {
            match client.put("/v1/file", json!({ "root": root, "path": path, "text": text, "version": version })) {
                Ok(body) => Msg::Saved { editor, at, version: json_str(&body, "version") },
                Err(err) => Msg::SaveFailed { editor, err },
            }
        }
        Cmd::Create { root, path } => match client.put("/v1/file", json!({ "root": root, "path": path, "text": "", "version": Value::Null })) {
            Ok(body) => Msg::Created { path: json_str(&body, "path") },
            Err(err) => Msg::Error(format!("{path} was not created: {err}")),
        },
        Cmd::CheckFiles { root, files } => Msg::FilesChanged(
            files
                .into_iter()
                .filter_map(|(path, version)| open_file(client, &root, &path).ok().filter(|file| file.version != version))
                .collect(),
        ),
        Cmd::Revert { root, path, before, after } => {
            let done = open_file(client, &root, &path).and_then(|file| {
                if file.text != after {
                    return Err("the file changed since the agent edited it".into());
                }
                client.put("/v1/file", json!({ "root": root, "path": path, "text": before, "version": file.version }))
            });
            match done {
                Ok(_) => Msg::Reverted { path },
                Err(err) => Msg::Error(format!("{path} was not undone: {err}")),
            }
        }
        Cmd::Send { session, root, text, model, skills, mode } => {
            let title: String = text.lines().next().unwrap_or("").chars().take(60).collect();
            let session = match open_session(client, session, &root, &title) {
                Ok(id) => id,
                Err(err) => return Msg::SendFailed { session: None, err },
            };
            let _ = early.send(Msg::SessionReady { session: session.clone() });
            match client.post_once(&format!("/v1/sessions/{session}/messages"), json!({ "text": text, "model": model, "skills": skills, "mode": mode })) {
                Ok(_) => Msg::Sent,
                Err(err) => Msg::SendFailed { session: Some(session), err },
            }
        }
        Cmd::Skills { root } => match client.get(&format!("/v1/skills?root={}", encode(&root))) {
            Ok(Value::Array(rows)) => Msg::Skills(
                rows.iter()
                    .map(|row| SkillRow {
                        id: json_str(row, "id"),
                        name: json_str(row, "name"),
                        description: json_str(row, "description"),
                        source: json_str(row, "source"),
                    })
                    .collect(),
            ),
            Ok(_) => failed("skills", "the engine sent an unexpected reply".into()),
            Err(err) => failed("skills", err),
        },
        Cmd::Missions => match client.get("/v1/missions") {
            Ok(Value::Array(rows)) => Msg::Missions(rows.iter().map(mission_row).collect()),
            Ok(_) => Msg::Missions(Vec::new()),
            Err(err) => Msg::Error(format!("Missions did not load: {err}")),
        },
        Cmd::MissionStart { session, root, goal, check, rounds, skills, model } => {
            let session = match ensure_session(client, session, &root) {
                Ok(id) => id,
                Err(err) => return Msg::Error(format!("Mission did not start: {err}")),
            };
            let body = json!({ "sessionId": session, "goal": goal, "check": check, "maxRounds": rounds, "skills": skills, "model": model });
            match client.post_once("/v1/missions", body) {
                Ok(_) => Msg::MissionStarted { session },
                Err(err) => Msg::Error(format!("Mission did not start: {err}")),
            }
        }
        Cmd::MissionStop { id } => match client.post(&format!("/v1/missions/{}/stop", encode(&id)), json!({})) {
            Ok(_) => Msg::Done("Mission stopped".into()),
            Err(err) => Msg::Error(format!("Mission did not stop: {err}")),
        },
        Cmd::MissionResume { id } => match client.post(&format!("/v1/missions/{}/resume", encode(&id)), json!({ "rounds": 4 })) {
            Ok(_) => Msg::Done("Mission resumed with 4 more rounds".into()),
            Err(err) => Msg::Error(format!("Mission did not resume: {err}")),
        },
        Cmd::Changes { session } => match client.get(&format!("/v1/sessions/{}/changes", encode(&session))) {
            Ok(body) => Msg::Changes {
                files: body
                    .get("files")
                    .and_then(Value::as_array)
                    .map(|rows| {
                        rows.iter()
                            .map(|row| {
                                let before = row.get("before").and_then(Value::as_str).map(str::to_string);
                                let after = row.get("after").and_then(Value::as_str).map(str::to_string);
                                let counts = crate::diff::diff_lines(before.as_deref().unwrap_or(""), after.as_deref().unwrap_or(""))
                                    .as_deref()
                                    .map(crate::diff::counts);
                                ChangeRow { path: json_str(row, "path"), before, after, counts }
                            })
                            .collect()
                    })
                    .unwrap_or_default(),
                session,
            },
            Err(err) => failed("changes", err),
        },
        Cmd::Trust { session, root, trusted } => {
            let session = match ensure_session(client, session, &root) {
                Ok(id) => id,
                Err(err) => return Msg::Error(format!("Trust was not changed: {err}")),
            };
            let project = match client.get(&format!("/v1/sessions/{}", encode(&session))) {
                Ok(row) => json_str(&row, "projectId"),
                Err(err) => return Msg::Error(format!("Trust was not changed: {err}")),
            };
            match client.put(&format!("/v1/projects/{}/trust", encode(&project)), json!({ "trusted": trusted })) {
                Ok(body) => Msg::Trusted { trusted: body.get("trusted").and_then(Value::as_bool).unwrap_or(false) },
                Err(err) => Msg::Error(format!("Trust was not changed: {err}")),
            }
        }
        Cmd::TrustState { root } => {
            let same = |a: &str, b: &str| a.trim_end_matches(['/', '\\']).eq_ignore_ascii_case(b.trim_end_matches(['/', '\\']));
            let project = match client.get("/v1/projects") {
                Ok(Value::Array(rows)) => rows.into_iter().find(|row| same(&json_str(row, "rootPath"), &root)),
                _ => None,
            };
            match project {
                None => Msg::TrustState(false),
                Some(row) => match client.get(&format!("/v1/projects/{}/trust", encode(&json_str(&row, "id")))) {
                    Ok(body) => Msg::TrustState(body.get("trusted").and_then(Value::as_bool).unwrap_or(false)),
                    Err(_) => Msg::TrustState(false),
                },
            }
        }
        Cmd::OpenKeys => match client.post("/v1/keys/open", json!({})) {
            Ok(_) => Msg::Done("Opened the keys folder".into()),
            Err(err) => Msg::Error(format!("Keys folder did not open: {err}")),
        },
        Cmd::Transcript { session, ahead } => match client.get(&format!("/v1/sessions/{session}/transcript")) {
            Ok(body) => Msg::Transcript {
                events: body.get("events").and_then(Value::as_array).cloned().unwrap_or_default(),
                session,
                ahead,
            },
            Err(_) if ahead => Msg::Nothing,
            Err(err) => Msg::Error(format!("The session did not refresh: {err}")),
        },
        Cmd::Commands { root } => match client.get(&format!("/v1/commands?projectRoot={}", encode(&root))) {
            Ok(Value::Array(rows)) => Msg::Commands(
                rows.iter()
                    // The built-in ones are actions of the text clients. This app has its own.
                    .filter(|row| json_str(row, "source") != "builtin")
                    .map(|row| (json_str(row, "name"), json_str(row, "description")))
                    .collect(),
            ),
            _ => Msg::Nothing,
        },
        Cmd::Command { session, root, name, args, mode } => {
            let session = match open_session(client, session, &root, format!("{name} {args}").trim()) {
                Ok(id) => id,
                Err(err) => return Msg::SendFailed { session: None, err },
            };
            let _ = early.send(Msg::SessionReady { session: session.clone() });
            match client.post_once(&format!("/v1/sessions/{session}/command"), json!({ "name": name, "args": args, "mode": mode })) {
                Ok(_) => Msg::Sent,
                Err(err) => Msg::SendFailed { session: Some(session), err },
            }
        }
        Cmd::EngineSettings { ecc } => {
            let answer = match ecc {
                Some(on) => client.put("/v1/settings", json!({ "ecc": on })),
                None => client.get("/v1/settings"),
            };
            match answer {
                Ok(body) => Msg::EngineSettings { ecc: body.get("ecc").and_then(Value::as_bool).unwrap_or(false) },
                Err(err) => Msg::Error(format!("The setting was not changed: {err}")),
            }
        }
        Cmd::Api { method, path, body, what } => match client.request(method, &path, (!body.is_null()).then_some(body)) {
            Ok(body) => Msg::Api { what, body },
            Err(err) if matches!(what, "team" | "tools" | "trace") => failed(what, err),
            Err(err) => Msg::Error(err),
        },
        Cmd::Ide { method, path, body, tag } => {
            let (client, done) = (client.patient(), early.clone());
            thread::spawn(move || {
                let answer = client.request(method, &path, (!body.is_null()).then_some(body));
                let _ = done.send(Msg::Ide { tag, answer });
            });
            Msg::Nothing
        }
        Cmd::Image { root, path } => {
            // Decoding a large picture takes a while, so it does not hold up other requests.
            let done = early.clone();
            thread::spawn(move || {
                let _ = done.send(match crate::image_view::load(&root, &path) {
                    Ok(picture) => Msg::Image(picture),
                    Err(err) => Msg::Error(format!("{path} did not open: {err}")),
                });
            });
            Msg::Nothing
        }
        Cmd::Models => match client.get("/v1/models") {
            Ok(Value::Array(rows)) => Msg::Models(
                rows.iter()
                    .map(|row| ModelRow {
                        route: json_str(row, "route"),
                        label: json_str(row, "model"),
                        free: row.get("free").and_then(Value::as_bool).unwrap_or(false),
                        context: row.get("contextTokens").and_then(Value::as_u64),
                        price_in: row.get("priceIn").and_then(Value::as_f64),
                        price_out: row.get("priceOut").and_then(Value::as_f64),
                        efforts: row["efforts"].as_array().into_iter().flatten().filter_map(Value::as_str).map(str::to_string).collect(),
                        effort_default: row["effortDefault"].as_str().map(str::to_string),
                        effort: row["effort"].as_str().map(str::to_string),
                    })
                    .filter(|row| !row.route.is_empty())
                    .collect(),
            ),
            Ok(_) => Msg::Models(Vec::new()),
            Err(err) => failed("models", err),
        },
        Cmd::Usage => match client.get("/v1/usage/summary") {
            Ok(body) => {
                let spend = |key: &str| Spend {
                    tokens: body.pointer(&format!("/{key}/tokens")).and_then(Value::as_f64).unwrap_or(0.0),
                    cost: body.pointer(&format!("/{key}/costUsd")).and_then(Value::as_f64).unwrap_or(0.0),
                };
                Msg::Usage { today: spend("today") }
            }
            Err(err) => Msg::Error(format!("Usage did not load: {err}")),
        },
        Cmd::Stop { session } => match client.post_empty(&format!("/v1/sessions/{}/abort", encode(&session))) {
            Ok(body) => Msg::Stopped { session, was_running: body.get("aborted").and_then(Value::as_bool).unwrap_or(false) },
            Err(err) => Msg::StopFailed(err),
        },
        Cmd::Decide { id, approved } => {
            match client.post(&format!("/v1/approvals/{}/decide", encode(&id)), json!({ "approved": approved })) {
                Ok(_) => Msg::Decided { id, approved },
                Err(err) => Msg::DecideFailed { id, err: err.to_string() },
            }
        }
    }
}

fn ensure_session(client: &Client, session: Option<String>, root: &str) -> Result<String, String> {
    open_session(client, session, root, "Desktop session")
}

fn open_session(client: &Client, session: Option<String>, root: &str, title: &str) -> Result<String, String> {
    match session {
        Some(id) => Ok(id),
        None => client.post("/v1/sessions", json!({ "projectRoot": root, "title": title })).map(|row| json_str(&row, "id")),
    }
}

pub fn mission_row(row: &Value) -> MissionRow {
    MissionRow {
        id: json_str(row, "id"),
        session: json_str(row, "sessionId"),
        goal: json_str(row, "goal"),
        check: json_str(row, "check"),
        status: json_str(row, "status"),
        reason: json_str(row, "reason"),
        round: row.get("round").and_then(Value::as_u64).unwrap_or(0),
        max_rounds: row.get("maxRounds").and_then(Value::as_u64).unwrap_or(0),
        updated: json_str(row, "updatedAt"),
    }
}

/// Percent-encodes everything outside RFC 3986 unreserved characters.
/// Backslash and colon are encoded too: the `http` crate rejects a raw `\` in a URI.
pub fn encode(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for byte in value.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' | b'/' => out.push(byte as char),
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::encode;

    #[test]
    fn encodes_windows_paths() {
        assert_eq!(encode("D:\\a b\\c.rs"), "D%3A%5Ca%20b%5Cc.rs");
    }
}
