//! ACP agent over stdio. Translates Agent Client Protocol JSON-RPC into the
//! local engine HTTP API. Keys stay in the gate. Approvals go through the engine.
use crate::http::Client;
use crate::sse::spawn_sse;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{self, BufRead, Write};
use std::sync::mpsc::{self, Receiver};
use std::thread;
use std::time::{Duration, Instant};

const PROTOCOL_VERSION: u64 = 1;

pub fn run_acp(client: &Client) -> i32 {
    match run_acp_inner(client) {
        Ok(()) => 0,
        Err(err) => {
            eprintln!("infaix acp: {err}");
            1
        }
    }
}

fn run_acp_inner(client: &Client) -> Result<(), String> {
    let stdin = io::stdin();
    let mut sessions: HashMap<String, String> = HashMap::new();
    let mut next_client_id: u64 = 10_000;
    let (line_tx, line_rx) = mpsc::channel::<String>();
    thread::spawn(move || {
        for line in stdin.lock().lines() {
            match line {
                Ok(text) => {
                    if line_tx.send(text).is_err() {
                        break;
                    }
                }
                Err(_) => break,
            }
        }
    });

    loop {
        let line = match line_rx.recv() {
            Ok(line) => line,
            Err(_) => return Ok(()),
        };
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let message: Value = match serde_json::from_str(trimmed) {
            Ok(value) => value,
            Err(err) => {
                write_rpc(json!({ "jsonrpc": "2.0", "id": null, "error": { "code": -32700, "message": format!("parse error: {err}") } }))?;
                continue;
            }
        };
        if message.get("method").is_none() {
            continue;
        }
        let method = message.get("method").and_then(Value::as_str).unwrap_or("");
        let id = message.get("id").cloned();
        let params = message.get("params").cloned().unwrap_or(Value::Null);
        if method == "session/cancel" {
            if let Some(session_id) = params.get("sessionId").and_then(Value::as_str) {
                let engine_id = sessions.get(session_id).cloned().unwrap_or_else(|| session_id.to_string());
                let _ = client.post_empty(&format!("/v1/sessions/{engine_id}/abort"));
            }
            continue;
        }
        let Some(id) = id else { continue };
        let result = match method {
            "initialize" => Ok(initialize_result()),
            "session/new" => new_session(client, &params, &mut sessions),
            "session/load" => load_session(client, &params, &mut sessions),
            "session/prompt" => prompt(client, &params, &sessions, &line_rx, &mut next_client_id),
            other => Err(format!("method not found: {other}")),
        };
        match result {
            Ok(value) => write_rpc(json!({ "jsonrpc": "2.0", "id": id, "result": value }))?,
            Err(err) => write_rpc(json!({
                "jsonrpc": "2.0",
                "id": id,
                "error": { "code": -32000, "message": err }
            }))?,
        }
    }
}

fn initialize_result() -> Value {
    json!({
        "protocolVersion": PROTOCOL_VERSION,
        "agentCapabilities": {
            "loadSession": true,
            "promptCapabilities": { "image": false, "audio": false, "embeddedContext": false },
            "mcpCapabilities": { "http": false, "sse": false }
        },
        "agentInfo": { "name": "infaix", "title": "InfaixCode", "version": env!("CARGO_PKG_VERSION") },
        "authMethods": []
    })
}

fn new_session(client: &Client, params: &Value, sessions: &mut HashMap<String, String>) -> Result<Value, String> {
    let cwd = params.get("cwd").and_then(Value::as_str).unwrap_or(".");
    let created = client.post("/v1/sessions", json!({ "projectRoot": cwd, "title": "ACP session" }))?;
    let session_id = created.get("id").and_then(Value::as_str).ok_or("engine did not return a session id")?.to_string();
    sessions.insert(session_id.clone(), session_id.clone());
    Ok(json!({ "sessionId": session_id }))
}

fn load_session(client: &Client, params: &Value, sessions: &mut HashMap<String, String>) -> Result<Value, String> {
    let session_id = params.get("sessionId").and_then(Value::as_str).ok_or("sessionId required")?;
    let transcript = client.get(&format!("/v1/sessions/{session_id}/transcript"))?;
    sessions.insert(session_id.to_string(), session_id.to_string());
    if let Some(events) = transcript.get("events").and_then(Value::as_array) {
        for event in events {
            emit_engine_event(session_id, event, true)?;
        }
    }
    Ok(json!({}))
}

fn prompt(
    client: &Client,
    params: &Value,
    sessions: &HashMap<String, String>,
    line_rx: &Receiver<String>,
    next_client_id: &mut u64,
) -> Result<Value, String> {
    let session_id = params.get("sessionId").and_then(Value::as_str).ok_or("sessionId required")?;
    let engine_id = sessions.get(session_id).cloned().unwrap_or_else(|| session_id.to_string());
    let text = prompt_text(params);
    if text.trim().is_empty() {
        return Err("prompt text required".into());
    }
    let transcript = client.get(&format!("/v1/sessions/{engine_id}/transcript"))?;
    let last_id = transcript
        .get("events")
        .and_then(Value::as_array)
        .and_then(|events| events.last())
        .and_then(|event| event.get("id"))
        .and_then(Value::as_str)
        .map(str::to_string);
    let (tx, rx) = mpsc::channel();
    spawn_sse(client.discovery.port, client.discovery.token.clone(), last_id, tx);
    client.post(
        &format!("/v1/sessions/{engine_id}/messages"),
        json!({ "text": text }),
    )?;

    // A turn may take hours. After a quiet minute the engine is asked whether it still works on this one.
    let mut quiet = Instant::now();
    let mut missed = 0;
    let mut cancelled = false;
    loop {
        while let Ok(line) = line_rx.try_recv() {
            let Ok(message) = serde_json::from_str::<Value>(line.trim()) else { continue };
            if message.get("method").and_then(Value::as_str) == Some("session/cancel") {
                let _ = client.post_empty(&format!("/v1/sessions/{engine_id}/abort"));
                cancelled = true;
            }
        }
        match rx.recv_timeout(Duration::from_millis(80)) {
            Ok(event) => {
                quiet = Instant::now();
                if event.get("sessionId").and_then(Value::as_str).is_some_and(|id| id != engine_id) {
                    continue;
                }
                let kind = event.get("type").and_then(Value::as_str).unwrap_or("");
                if kind == "approval.requested" {
                    let approved = ask_permission(session_id, &event, line_rx, next_client_id)?;
                    let approval_id = event.pointer("/payload/id").and_then(Value::as_str).unwrap_or("");
                    if !approval_id.is_empty() {
                        let _ = client.post(&format!("/v1/approvals/{approval_id}/decide"), json!({ "approved": approved }));
                    }
                    continue;
                }
                emit_engine_event(session_id, &event, false)?;
                if kind == "agent.settled" {
                    let aborted = event.pointer("/payload/aborted").and_then(Value::as_bool).unwrap_or(false) || cancelled;
                    let ok = event.pointer("/payload/ok").and_then(Value::as_bool).unwrap_or(false);
                    let stop = if aborted {
                        "cancelled"
                    } else if ok {
                        "end_turn"
                    } else {
                        "refusal"
                    };
                    return Ok(json!({ "stopReason": stop }));
                }
            }
            Err(mpsc::RecvTimeoutError::Timeout) if quiet.elapsed() < Duration::from_secs(60) => {}
            Err(mpsc::RecvTimeoutError::Timeout) => {
                quiet = Instant::now();
                // Twice, because the end of a turn can be on its way while this is asked.
                missed = if still_running(client, &engine_id) { 0 } else { missed + 1 };
                if missed >= 2 {
                    break;
                }
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => break,
        }
    }
    Err("run did not settle".into())
}

fn still_running(client: &Client, session: &str) -> bool {
    let Ok(rows) = client.get("/v1/sessions") else { return false };
    rows.as_array().into_iter().flatten().any(|row| row["id"] == session && row["running"] == true)
}

fn ask_permission(
    session_id: &str,
    event: &Value,
    line_rx: &Receiver<String>,
    next_client_id: &mut u64,
) -> Result<bool, String> {
    let request_id = *next_client_id;
    *next_client_id += 1;
    let part = |key: &str| event.pointer(&format!("/payload/request/{key}")).and_then(Value::as_str).unwrap_or("");
    let target: Vec<&str> = ["command", "path", "url", "query"].into_iter().map(part).filter(|text| !text.is_empty()).collect();
    let tool = if part("tool").is_empty() { "tool" } else { part("tool") };
    let tool = if part("reason").starts_with("asked by a subagent") { format!("subagent {tool}") } else { tool.to_string() };
    let content = if part("change").is_empty() { json!([]) } else { json!([{ "type": "content", "content": { "type": "text", "text": part("change") } }]) };
    let title = if target.is_empty() { format!("{tool} (named no target)") } else { format!("{tool}: {}", target.join(" ")) };
    write_rpc(json!({
        "jsonrpc": "2.0",
        "id": request_id,
        "method": "session/request_permission",
        "params": {
            "sessionId": session_id,
            "toolCall": { "toolCallId": event.pointer("/payload/id").cloned().unwrap_or(json!("")), "title": title, "content": content },
            "options": [
                { "optionId": "allow", "name": "Allow", "kind": "allow_once" },
                { "optionId": "deny", "name": "Deny", "kind": "reject_once" }
            ]
        }
    }))?;
    let deadline = Instant::now() + Duration::from_secs(300);
    while Instant::now() < deadline {
        match line_rx.recv_timeout(Duration::from_millis(200)) {
            Ok(line) => {
                let Ok(message) = serde_json::from_str::<Value>(line.trim()) else { continue };
                if message.get("id").and_then(Value::as_u64) == Some(request_id) {
                    let option = message.pointer("/result/outcome/optionId").and_then(Value::as_str).unwrap_or("deny");
                    return Ok(option == "allow" || option == "allow_once");
                }
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {}
            Err(mpsc::RecvTimeoutError::Disconnected) => return Ok(false),
        }
    }
    Ok(false)
}

fn emit_engine_event(session_id: &str, event: &Value, replay: bool) -> Result<(), String> {
    if let Some(update) = session_update(event, replay) {
        write_rpc(json!({
            "jsonrpc": "2.0",
            "method": "session/update",
            "params": { "sessionId": session_id, "update": update }
        }))?;
    }
    Ok(())
}

fn session_update(event: &Value, replay: bool) -> Option<Value> {
    let kind = event.get("type").and_then(Value::as_str).unwrap_or("");
    let payload = event.get("payload").cloned().unwrap_or(Value::Null);
    match kind {
        "message.assistant.delta" => Some(json!({
            "sessionUpdate": "agent_message_chunk",
            "content": { "type": "text", "text": payload.get("text").and_then(Value::as_str).unwrap_or("") }
        })),
        // Live, this repeats text already sent as chunks. A replayed session has no chunks, only this.
        "message.assistant.final" if replay => Some(json!({
            "sessionUpdate": "agent_message_chunk",
            "content": { "type": "text", "text": payload.get("content").and_then(Value::as_str).unwrap_or("") }
        })),
        // Editors have no line for this, so it goes into the reply in brackets.
        "model.switched" => Some(json!({
            "sessionUpdate": "agent_message_chunk",
            "content": { "type": "text", "text": format!("({})\n\n", payload.get("text").and_then(Value::as_str).unwrap_or("")) }
        })),
        "tool.started" | "tool.finished" => Some(json!({
            "sessionUpdate": "tool_call",
            "toolCallId": payload.get("id").cloned().unwrap_or(json!("")),
            "title": payload.get("name").and_then(Value::as_str).unwrap_or("tool"),
            "status": if kind == "tool.finished" { "completed" } else { "in_progress" }
        })),
        _ => None,
    }
}

fn prompt_text(params: &Value) -> String {
    let Some(blocks) = params.get("prompt").and_then(Value::as_array) else {
        return params.get("prompt").and_then(Value::as_str).unwrap_or("").to_string();
    };
    let mut out = String::new();
    for block in blocks {
        if block.get("type").and_then(Value::as_str) == Some("text") {
            if !out.is_empty() {
                out.push('\n');
            }
            out.push_str(block.get("text").and_then(Value::as_str).unwrap_or(""));
        }
    }
    out
}

fn write_rpc(value: Value) -> Result<(), String> {
    let mut stdout = io::stdout();
    writeln!(stdout, "{value}").map_err(|err| err.to_string())?;
    stdout.flush().map_err(|err| err.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prompt_text_joins_text_blocks() {
        let params = json!({ "prompt": [{ "type": "text", "text": "hello" }, { "type": "text", "text": "world" }] });
        assert_eq!(prompt_text(&params), "hello\nworld");
    }

    #[test]
    fn an_answer_is_sent_once() {
        let delta = json!({ "type": "message.assistant.delta", "payload": { "text": "hi" } });
        let change = json!({ "type": "model.switched", "payload": { "text": "a reached its limit. Going on with b." } });
        assert_eq!(session_update(&change, false).unwrap()["content"]["text"], "(a reached its limit. Going on with b.)\n\n");
        let done = json!({ "type": "message.assistant.final", "payload": { "content": "hi" } });
        assert!(session_update(&delta, false).is_some());
        assert!(session_update(&done, false).is_none());
        assert_eq!(session_update(&done, true).unwrap()["content"]["text"], "hi");
    }

    #[test]
    fn initialize_advertises_protocol_v1() {
        let result = initialize_result();
        assert_eq!(result["protocolVersion"], 1);
        assert_eq!(result["agentInfo"]["name"], "infaix");
    }
}
