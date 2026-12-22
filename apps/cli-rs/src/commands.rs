use crate::http::Client;
use crossterm::event::{self, Event, KeyCode, KeyEventKind, KeyModifiers};
use crossterm::terminal::{disable_raw_mode, enable_raw_mode};
use serde_json::{json, Value};
use std::env;
use std::io::{self, IsTerminal, Read, Write};

pub fn run_command(client: &Client, command: &str, args: &[String]) -> i32 {
    match run_command_inner(client, command, args) {
        Ok(()) => 0,
        Err(err) => {
            eprintln!("infaix: {err}");
            1
        }
    }
}

fn run_command_inner(client: &Client, command: &str, args: &[String]) -> Result<(), String> {
    match command {
        "sessions" => {
            let sessions = client.get("/v1/sessions")?;
            print_rows(&sessions, &["id", "status", "title"]);
            Ok(())
        }
        "models" => {
            if args.first().map(String::as_str) == Some("sync") {
                let result = client.post("/v1/models/sync", json!({}))?;
                println!("synced {}", result.get("synced").and_then(Value::as_u64).unwrap_or(0));
                return Ok(());
            }
            let models = client.get("/v1/models")?;
            print_rows(&models, &["route", "classification", "free"]);
            Ok(())
        }
        "providers" => providers(client, args),
        "keys" => {
            if args.first().map(String::as_str) == Some("reload") {
                let result = client.post("/v1/keys/reload", json!({}))?;
                println!("{}", serde_json::to_string_pretty(&result).unwrap_or_else(|_| result.to_string()));
                return Ok(());
            }
            let keys = client.get("/v1/keys")?;
            if let Some(file) = keys.get("file").and_then(Value::as_str) {
                println!("{file}");
            } else {
                println!("{}", serde_json::to_string_pretty(&keys).unwrap_or_else(|_| keys.to_string()));
            }
            Ok(())
        }
        "usage" => {
            let usage = client.get("/v1/usage")?;
            println!("{}", serde_json::to_string_pretty(&usage).unwrap_or_else(|_| usage.to_string()));
            Ok(())
        }
        "approvals" => {
            let approvals = client.get("/v1/approvals?status=pending")?;
            print_rows(&approvals, &["id", "kind", "status"]);
            Ok(())
        }
        "engine" => {
            let status = client.get("/v1/status")?;
            println!("{}", serde_json::to_string_pretty(&status).unwrap_or_else(|_| status.to_string()));
            Ok(())
        }
        "commands" => {
            let root = project_root(args);
            let commands = client.get(&format!("/v1/commands?projectRoot={}", encode(&root)))?;
            print_rows(&commands, &["name", "source", "description"]);
            Ok(())
        }
        "hooks" => {
            let root = project_root(args);
            let hooks = client.get(&format!("/v1/hooks?projectRoot={}", encode(&root)))?;
            println!("{}", serde_json::to_string_pretty(&hooks).unwrap_or_else(|_| hooks.to_string()));
            Ok(())
        }
        "agents" => {
            let root = project_root(args);
            let agents = client.get(&format!("/v1/agents?projectRoot={}", encode(&root)))?;
            if let Some(rows) = agents.get("agents").and_then(Value::as_array) {
                print_rows(&Value::Array(rows.clone()), &["name", "scope", "description"]);
            } else {
                println!("{}", serde_json::to_string_pretty(&agents).unwrap_or_else(|_| agents.to_string()));
            }
            Ok(())
        }
        other => Err(format!("unknown command: {other}")),
    }
}

fn providers(client: &Client, args: &[String]) -> Result<(), String> {
    match args.first().map(String::as_str).unwrap_or("ls") {
        "ls" => {
            let providers = client.get("/v1/providers")?;
            if let Some(rows) = providers.as_array() {
                for row in rows {
                    let kind = row.get("kind").and_then(Value::as_str).unwrap_or("");
                    let id = row.get("id").and_then(Value::as_str).unwrap_or("");
                    let configured = row
                        .get("configured")
                        .or_else(|| row.get("hasKey"))
                        .and_then(Value::as_bool);
                    println!(
                        "{kind}  {id}  {}",
                        match configured {
                            Some(true) => "configured",
                            Some(false) => "not configured",
                            None => "",
                        }
                    );
                }
            } else {
                println!("{}", serde_json::to_string_pretty(&providers).unwrap_or_else(|_| providers.to_string()));
            }
            Ok(())
        }
        "set-key" => {
            let kind = args.get(1).ok_or("usage: infaix providers set-key <kind>")?;
            let api_key = read_api_key(kind)?;
            if api_key.trim().is_empty() {
                return Err("API key is required".into());
            }
            let result = client.put(
                &format!("/v1/providers/{}/key", encode(kind)),
                json!({ "apiKey": api_key }),
            )?;
            let ok = result.pointer("/test/ok").and_then(Value::as_bool).unwrap_or(false);
            let synced = result.get("synced").and_then(Value::as_u64).unwrap_or(0);
            println!("{kind}: {} · {synced} models", if ok { "ok" } else { "fail" });
            if let Some(detail) = result.pointer("/test/detail").and_then(Value::as_str) {
                if !detail.is_empty() {
                    println!("{detail}");
                }
            }
            Ok(())
        }
        "test" => {
            let id = args.get(1).ok_or("usage: infaix providers test <id>")?;
            let result = client.post("/v1/models/sync", json!({ "providerId": id }))?;
            println!("synced {} models", result.get("synced").and_then(Value::as_u64).unwrap_or(0));
            Ok(())
        }
        "rm" => {
            let id = args.get(1).ok_or("usage: infaix providers rm <id>")?;
            client.delete(&format!("/v1/providers/{}", encode(id)))?;
            println!("removed");
            Ok(())
        }
        _ => Err("usage: infaix providers [ls|set-key <kind>|test <id>|rm <id>]".into()),
    }
}

fn read_api_key(kind: &str) -> Result<String, String> {
    if let Ok(value) = env::var("INFAIX_PROVIDER_KEY") {
        if !value.trim().is_empty() {
            return Ok(value);
        }
    }
    if !io::stdin().is_terminal() {
        let mut buf = String::new();
        io::stdin().read_to_string(&mut buf).map_err(|err| err.to_string())?;
        return Ok(buf.trim().to_string());
    }
    eprint!("API key for {kind}: ");
    let _ = io::stderr().flush();
    enable_raw_mode().map_err(|err| err.to_string())?;
    let mut buf = String::new();
    let result = loop {
        match event::read() {
            Ok(Event::Key(key)) if key.kind != KeyEventKind::Release => match key.code {
                KeyCode::Enter => break Ok(buf),
                KeyCode::Esc => break Err("cancelled".into()),
                KeyCode::Char('c' | 'd') if key.modifiers.contains(KeyModifiers::CONTROL) => break Err("cancelled".into()),
                KeyCode::Backspace => {
                    buf.pop();
                }
                KeyCode::Char(ch) => buf.push(ch),
                _ => {}
            },
            Ok(_) => {}
            Err(err) => break Err(err.to_string()),
        }
    };
    let _ = disable_raw_mode();
    eprintln!();
    result
}

fn project_root(args: &[String]) -> String {
    args.iter()
        .position(|arg| arg == "--project")
        .and_then(|idx| args.get(idx + 1).cloned())
        .unwrap_or_else(|| env::current_dir().map(|p| p.to_string_lossy().into_owned()).unwrap_or_else(|_| ".".into()))
}

fn encode(value: &str) -> String {
    let mut out = String::new();
    for byte in value.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => out.push(byte as char),
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}

fn print_rows(value: &Value, keys: &[&str]) {
    let Some(rows) = value.as_array() else {
        println!("{}", serde_json::to_string_pretty(value).unwrap_or_else(|_| value.to_string()));
        return;
    };
    if rows.is_empty() {
        println!("(none)");
        return;
    }
    for row in rows {
        let cells: Vec<String> = keys
            .iter()
            .map(|key| match row.get(*key) {
                Some(Value::String(text)) => text.clone(),
                Some(Value::Bool(flag)) => flag.to_string(),
                Some(other) => other.to_string(),
                None => String::new(),
            })
            .collect();
        println!("{}", cells.join("  "));
    }
}
