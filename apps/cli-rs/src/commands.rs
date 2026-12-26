use crate::http::{json_str, Client};
use crate::models::{self, encode, AUTO};
use crate::text::tame;
use crate::update::agree;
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
                return say(models::sync(client)?);
            }
            let active = json_str(&client.get("/v1/settings")?, "model");
            for row in models::read(client)? {
                let line = format!("{}{} {}  {}", if row.route == active { "*" } else { " " }, if row.star { "+" } else { " " }, row.route, row.about);
                println!("{}", tame(&line, true));
            }
            Ok(())
        }
        "model" => {
            let Some(route) = args.first() else {
                println!("{}", json_str(&client.get("/v1/settings")?, "model"));
                return Ok(());
            };
            if route != AUTO && !models::read(client)?.iter().any(|row| row.route == *route) {
                return Err(format!("{route} is not in your list. See infaix models, or infaix update models to refresh it"));
            }
            println!("{}", json_str(&client.put("/v1/settings", json!({ "model": route }))?, "model"));
            Ok(())
        }
        "effort" => {
            let active = json_str(&client.get("/v1/settings")?, "model");
            let levels = models::effort_picker(&models::read(client)?, &active)?;
            let Some(level) = args.first() else {
                println!("{active}");
                for row in &levels.rows {
                    println!("{} {}  {}", if row.on { "*" } else { " " }, row.value, row.about);
                }
                return Ok(());
            };
            if !levels.rows.iter().any(|row| row.value == *level) {
                return Err(format!("{active} offers {}", levels.rows.iter().map(|row| row.value.as_str()).collect::<Vec<_>>().join(", ")));
            }
            models::set_effort(client, &active, level)?;
            println!("{active}: {level}");
            Ok(())
        }
        "skills" => {
            let wanted = args.join(" ").to_lowercase();
            let rows = client.get(&format!("/v1/skills?root={}", encode(&project_root(&[]))))?;
            let mut any = false;
            for row in rows.as_array().into_iter().flatten() {
                let line = format!("{}  {}", json_str(row, "id"), json_str(row, "description")).replace(|ch: char| ch.is_control(), " ");
                if line.to_lowercase().contains(&wanted) {
                    any = true;
                    println!("{line}");
                }
            }
            if !any {
                println!("No skill matches. infaix skills lists all of them.");
            }
            Ok(())
        }
        "update" => update(client, args),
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
        "mcp" => mcp(client, args),
        "flows" => flows(client, args),
        "trace" => {
            let id = args.first().ok_or("usage: infaix trace <session id>. See infaix sessions")?;
            for line in crate::tui::trace_lines(&client.get(&format!("/v1/sessions/{}/trace", encode(id)))?) {
                println!("{}", line.strip_prefix("trace  ").unwrap_or(&line));
            }
            Ok(())
        }
        other => Err(format!("unknown command: {other}")),
    }
}

fn say(lines: Vec<String>) -> Result<(), String> {
    lines.iter().for_each(|line| println!("{}", tame(line, true)));
    if lines.iter().any(|line| line.starts_with("  fail")) { Err("not everything worked, see above".into()) } else { Ok(()) }
}

/// "update models" and "update skills". The program itself is updated without the engine, in update.rs.
fn update(client: &Client, args: &[String]) -> Result<(), String> {
    if args[0] == "models" {
        println!("Asking your providers");
        return say(models::sync(client)?);
    }
    let sure = args.iter().any(|arg| arg == "--yes" || arg == "-y");
    let Some(id) = args[1..].iter().find(|arg| !arg.starts_with('-')) else {
        let (new, lines) = models::newer_extensions(client)?;
        for (id, _) in &new {
            println!("{id} has a newer version. infaix update skills {id}");
        }
        return say(lines);
    };
    let (commit, lines) = models::about_extension(client, id)?;
    lines.iter().for_each(|line| println!("{}", tame(line, true)));
    if !sure && !agree("Install this version?") {
        println!("Nothing was changed.");
        return Ok(());
    }
    println!("{}", models::install_extension(client, id, &commit)?);
    Ok(())
}

fn mcp(client: &Client, args: &[String]) -> Result<(), String> {
    const USAGE: &str = "usage: infaix mcp [on <name>|off <name>|add <name> <command> [args]|rm <name>]";
    let name = || args.get(1).ok_or(USAGE);
    let path = |name: &str| format!("/v1/mcp/{}", encode(name));
    match args.first().map(String::as_str).unwrap_or("ls") {
        "ls" => {
            let list = client.get("/v1/mcp")?;
            for row in list["servers"].as_array().into_iter().flatten() {
                let text = |key: &str| row[key].as_str().unwrap_or("");
                let tools = row["tools"].as_array().map_or(0, Vec::len);
                println!("{:<14} {:<10} {tools} tools  {}", text("name"), text("state"), if text("error").is_empty() { text("preset") } else { text("error") });
            }
        }
        state @ ("on" | "off") => {
            let name = name()?;
            let known = client.get("/v1/mcp")?;
            if !known["servers"].as_array().is_some_and(|rows| rows.iter().any(|row| row["name"].as_str() == Some(name))) {
                return Err(format!("no tool server called {name}: see infaix mcp"));
            }
            client.put(&path(name), json!({ "enabled": state == "on" }))?;
            println!("{name} is {state}{}", if state == "on" { ". Agents ask before they use it" } else { "" });
        }
        "add" => {
            let command = args.get(2).ok_or(USAGE)?;
            client.put(&path(name()?), json!({ "command": command, "args": args[3..], "enabled": true, "askFirst": true }))?;
            println!("added {}. Agents ask before they use it", name()?);
        }
        "rm" => {
            client.delete(&path(name()?))?;
            println!("removed {}", name()?);
        }
        _ => return Err(USAGE.into()),
    }
    Ok(())
}

fn flows(client: &Client, args: &[String]) -> Result<(), String> {
    let team = client.get("/v1/team")?;
    let flows = team["flows"].as_array().cloned().unwrap_or_default();
    match args.first().map(String::as_str).unwrap_or("ls") {
        "ls" if flows.is_empty() => println!("No flows yet. Make one in the desktop app, under Cowork"),
        "ls" => {
            for flow in &flows {
                let last = team["runs"].as_array().into_iter().flatten().find(|run| run["flowId"] == flow["id"]);
                let status = last.and_then(|run| run["status"].as_str()).unwrap_or("not run yet");
                println!("{:<28} {} steps  {status}", flow["name"].as_str().unwrap_or(""), flow["steps"].as_array().map_or(0, Vec::len));
            }
        }
        "run" => {
            let name = args.get(1).ok_or("usage: infaix flows run <name> [task]")?;
            let flow = flows.iter().find(|flow| flow["name"].as_str().is_some_and(|own| own.eq_ignore_ascii_case(name))).ok_or_else(|| format!("no flow called {name}: see infaix flows"))?;
            client.post(&format!("/v1/flows/{}/run", encode(flow["id"].as_str().unwrap_or(""))), json!({ "input": args[2..].join(" ") }))?;
            println!("started. It waits in the desktop app, under Cowork, when it needs you");
        }
        _ => return Err("usage: infaix flows [run <name> [task]]".into()),
    }
    Ok(())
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
