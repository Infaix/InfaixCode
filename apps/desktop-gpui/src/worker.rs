//! Engine I/O off the UI thread. The shell sends `Cmd`s and drains `Msg`s on a timer,
//! so a slow or hung engine never freezes the window.
use crate::discovery::ensure_engine;
use crate::http::{Client, json_str};
use crate::sse::spawn_sse;
use serde_json::{Value, json};
use std::sync::mpsc::{self, Receiver, Sender};
use std::thread;

pub enum Cmd {
    Sessions,
    Files { root: String, dir: String },
    Mentions { root: String, query: String },
    File { root: String, path: String },
    Send { session: Option<String>, root: String, text: String, model: String, skills: Vec<String> },
    Skills { root: String },
    Missions,
    MissionStart { session: Option<String>, root: String, goal: String, check: String, rounds: u8, skills: Vec<String>, model: String },
    MissionStop { id: String },
    MissionResume { id: String },
    Changes { session: String },
    Trust { session: Option<String>, root: String, trusted: bool },
    OpenKeys,
    TrustState { root: String },
    Transcript { session: String },
    Models,
    Usage,
    Decide { id: String, approved: bool },
}

pub struct ModelRow {
    pub route: String,
    pub label: String,
    pub free: bool,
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
    Sessions(Vec<(String, String)>),
    /// Folder listing: (path, name, is_dir) rows for `dir` ("" is the project root).
    Files { dir: String, rows: Vec<(String, String, bool)> },
    Mentions { query: String, paths: Vec<String> },
    File { path: String, text: String },
    Sent { session: String },
    SendFailed { err: String },
    Transcript { session: String, events: Vec<Value> },
    Models(Vec<ModelRow>),
    Usage { today: Spend },
    Decided { approved: bool },
    Skills(Vec<SkillRow>),
    Missions(Vec<MissionRow>),
    MissionStarted { session: String },
    Changes { session: String, files: Vec<ChangeRow> },
    Trusted { trusted: bool },
    TrustState(bool),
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
        let (event_tx, event_rx) = mpsc::channel::<Value>();
        spawn_sse(discovery.port, discovery.token.clone(), None, event_tx);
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
            let msg = run(&client, cmd);
            if msg_tx.send(msg).is_err() {
                return;
            }
        }
    });
    (cmd_tx, msg_rx)
}

fn run(client: &Client, cmd: Cmd) -> Msg {
    match cmd {
        Cmd::Sessions => match client.get("/v1/sessions") {
            Ok(Value::Array(rows)) => Msg::Sessions(
                rows.iter()
                    .map(|row| (json_str(row, "id"), json_str(row, "title")))
                    .collect(),
            ),
            Ok(_) => Msg::Sessions(Vec::new()),
            Err(err) => Msg::Error(format!("Sessions did not load: {err}")),
        },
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
            Err(err) => Msg::Error(format!("Files did not load: {err}")),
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
            match client.get(&format!("/v1/file?root={}&path={}", encode(&root), encode(&path))) {
                Ok(body) => Msg::File {
                    text: body
                        .get("text")
                        .or_else(|| body.get("content"))
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string(),
                    path,
                },
                Err(err) => Msg::Error(format!("{path} did not open: {err}")),
            }
        }
        Cmd::Send { session, root, text, model, skills } => {
            let session = match ensure_session(client, session, &root) {
                Ok(id) => id,
                Err(err) => return Msg::SendFailed { err },
            };
            match client.post(&format!("/v1/sessions/{session}/messages"), json!({ "text": text, "model": model, "skills": skills })) {
                Ok(_) => Msg::Sent { session },
                Err(err) => Msg::SendFailed { err },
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
            Ok(_) => Msg::Error("Skills did not load: the engine sent an unexpected reply".into()),
            Err(err) => Msg::Error(format!("Skills did not load: {err}")),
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
            match client.post("/v1/missions", body) {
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
            Err(err) => Msg::Error(format!("Changes did not load: {err}")),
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
        Cmd::Transcript { session } => match client.get(&format!("/v1/sessions/{session}/transcript")) {
            Ok(body) => Msg::Transcript {
                events: body.get("events").and_then(Value::as_array).cloned().unwrap_or_default(),
                session,
            },
            Err(err) => Msg::Error(format!("Session did not open: {err}")),
        },
        Cmd::Models => match client.get("/v1/models") {
            Ok(Value::Array(rows)) => Msg::Models(
                rows.iter()
                    .map(|row| ModelRow {
                        route: json_str(row, "route"),
                        label: json_str(row, "model"),
                        free: row.get("free").and_then(Value::as_bool).unwrap_or(false),
                    })
                    .filter(|row| !row.route.is_empty())
                    .collect(),
            ),
            Ok(_) => Msg::Models(Vec::new()),
            Err(err) => Msg::Error(format!("Models did not load: {err}")),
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
        Cmd::Decide { id, approved } => {
            match client.post(&format!("/v1/approvals/{}/decide", encode(&id)), json!({ "approved": approved })) {
                Ok(_) => Msg::Decided { approved },
                Err(err) => Msg::Error(format!("Approval was not sent: {err}")),
            }
        }
    }
}

fn ensure_session(client: &Client, session: Option<String>, root: &str) -> Result<String, String> {
    match session {
        Some(id) => Ok(id),
        None => client.post("/v1/sessions", json!({ "projectRoot": root, "title": "Desktop session" })).map(|row| json_str(&row, "id")),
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
