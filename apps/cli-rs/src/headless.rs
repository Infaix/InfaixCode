use crate::args::{CliArgs, OutputFormat};
use crate::http::{json_str, Client};
use crate::sse::spawn_sse;
use serde_json::{json, Value};
use std::io::{self, Write};
use std::sync::mpsc;
use std::time::{Duration, Instant};

pub fn run_headless(client: &Client, args: &CliArgs) -> i32 {
    match run_headless_inner(client, args) {
        Ok(code) => code,
        Err(err) => {
            eprintln!("infaix: {err}");
            1
        }
    }
}

fn run_headless_inner(client: &Client, args: &CliArgs) -> Result<i32, String> {
    let project = args
        .project
        .clone()
        .unwrap_or_else(|| std::env::current_dir().map(|p| p.to_string_lossy().into_owned()).unwrap_or_else(|_| ".".into()));
    let session = open_session(client, args, &project)?;
    let session_id = json_str(&session, "id");
    let transcript = client.get(&format!("/v1/sessions/{session_id}/transcript"))?;
    let last_id = transcript
        .get("events")
        .and_then(Value::as_array)
        .and_then(|events| events.last())
        .and_then(|event| event.get("id"))
        .and_then(Value::as_str)
        .map(str::to_string);

    let (tx, rx) = mpsc::channel();
    spawn_sse(client.discovery.port, client.discovery.token.clone(), last_id, tx);

    let mut body = json!({ "text": args.prompt.clone().unwrap_or_default() });
    if let Some(model) = &args.model {
        body["model"] = json!(model);
    }
    if let Some(mode) = &args.permission_mode {
        body["mode"] = json!(mode);
    }
    client.post(&format!("/v1/sessions/{session_id}/messages"), body)?;

    let deadline = Instant::now() + Duration::from_secs(120);
    let mut final_text = String::new();
    let mut saw_delta = false;
    let mut usage = json!({ "inputTokens": 0, "outputTokens": 0, "costUsd": 0 });
    let mut settled: Option<Value> = None;
    while Instant::now() < deadline {
        match rx.recv_timeout(Duration::from_millis(200)) {
            Ok(event) => {
                if event.get("sessionId").and_then(Value::as_str).is_some_and(|id| id != session_id) {
                    continue;
                }
                let kind = event.get("type").and_then(Value::as_str).unwrap_or("");
                let payload = event.get("payload").cloned().unwrap_or(Value::Null);
                match kind {
                    "message.assistant.delta" => {
                        let text = payload.get("text").and_then(Value::as_str).unwrap_or("");
                        if args.output_format == OutputFormat::Text {
                            print!("{text}");
                            let _ = io::stdout().flush();
                            saw_delta = true;
                        } else if args.output_format == OutputFormat::StreamJson {
                            println!("{}", event);
                        }
                    }
                    // Beside the answer, so a script that reads the answer is not disturbed.
                    "model.switched" if args.output_format == OutputFormat::Text => {
                        eprintln!("{}", payload.get("text").and_then(Value::as_str).unwrap_or(""));
                    }
                    "message.assistant.final" => {
                        final_text = payload.get("content").and_then(Value::as_str).unwrap_or("").to_string();
                        if args.output_format == OutputFormat::StreamJson {
                            println!("{}", event);
                        }
                    }
                    "usage.recorded" => {
                        add_usage(&mut usage, &payload);
                        if args.output_format == OutputFormat::StreamJson {
                            println!("{}", event);
                        }
                    }
                    "approval.requested" => {
                        let id = payload.get("id").and_then(Value::as_str).unwrap_or("");
                        // Nobody is here to ask, so refuse. What a mode allows never reaches this point.
                        if !id.is_empty() {
                            let _ = client.post(&format!("/v1/approvals/{id}/decide"), json!({ "approved": false }));
                        }
                    }
                    "agent.settled" => {
                        settled = Some(payload);
                        if args.output_format == OutputFormat::StreamJson {
                            println!("{}", event);
                        }
                        break;
                    }
                    _ => {
                        if args.output_format == OutputFormat::StreamJson
                            && event.get("durable").and_then(Value::as_bool).unwrap_or(false)
                        {
                            println!("{}", event);
                        }
                    }
                }
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {}
            Err(mpsc::RecvTimeoutError::Disconnected) => break,
        }
    }

    let settled = settled.ok_or_else(|| "run did not settle".to_string())?;
    let ok = settled.get("ok").and_then(Value::as_bool).unwrap_or(false);
    let aborted = settled.get("aborted").and_then(Value::as_bool).unwrap_or(false);
    let error = settled.get("error").and_then(Value::as_str).unwrap_or("");
    match args.output_format {
        OutputFormat::Text => {
            if saw_delta {
                println!();
            } else if !final_text.is_empty() {
                println!("{final_text}");
            }
            if !error.is_empty() {
                eprintln!("run failed: {error}");
            }
        }
        OutputFormat::Json => {
            println!(
                "{}",
                json!({
                    "sessionId": session_id,
                    "ok": ok,
                    "text": final_text,
                    "usage": usage,
                })
            );
        }
        OutputFormat::StreamJson => {}
    }
    if aborted {
        Ok(130)
    } else if !ok {
        if error.contains("denied") || error.contains("blocked") {
            Ok(3)
        } else {
            Ok(1)
        }
    } else {
        Ok(0)
    }
}

pub fn open_session(client: &Client, args: &CliArgs, project: &str) -> Result<Value, String> {
    if args.resume_pick {
        return Err("headless resume needs a session id".into());
    }
    if let Some(id) = args.resume.as_ref().filter(|value| !value.is_empty()) {
        return client.get(&format!("/v1/sessions/{id}"));
    }
    if args.continue_last {
        if let Some(session) = last_session_for_project(client, project)? {
            return Ok(session);
        }
    }
    client.post(
        "/v1/sessions",
        json!({
            "projectRoot": project,
            "title": args.prompt.clone().unwrap_or_else(|| "New session".into()).chars().take(60).collect::<String>(),
        }),
    )
}

fn last_session_for_project(client: &Client, project: &str) -> Result<Option<Value>, String> {
    let projects = client.get("/v1/projects")?;
    let Some(list) = projects.as_array() else {
        return Ok(None);
    };
    let found = list.iter().find(|row| {
        row.get("rootPath")
            .and_then(Value::as_str)
            .is_some_and(|root| paths_equal(root, project))
    });
    let Some(project_row) = found else {
        return Ok(None);
    };
    let project_id = json_str(project_row, "id");
    let last = client.get(&format!("/v1/projects/{project_id}/sessions?last=1"))?;
    if last.is_null() {
        Ok(None)
    } else {
        Ok(Some(last))
    }
}

fn paths_equal(left: &str, right: &str) -> bool {
    let norm = |value: &str| value.replace('\\', "/").trim_end_matches('/').to_ascii_lowercase();
    norm(left) == norm(right)
}

fn add_usage(usage: &mut Value, payload: &Value) {
    let input = usage["inputTokens"].as_i64().unwrap_or(0) + payload.get("inputTokens").and_then(Value::as_i64).unwrap_or(0);
    let output = usage["outputTokens"].as_i64().unwrap_or(0) + payload.get("outputTokens").and_then(Value::as_i64).unwrap_or(0);
    let cost = usage["costUsd"].as_f64().unwrap_or(0.0) + payload.get("costUsd").and_then(Value::as_f64).unwrap_or(0.0);
    usage["inputTokens"] = json!(input);
    usage["outputTokens"] = json!(output);
    usage["costUsd"] = json!(cost);
}
