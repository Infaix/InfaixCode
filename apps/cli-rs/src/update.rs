//! `infaix update`: the same updater as the desktop button, with its progress as plain lines.
use crate::discovery::{find_repo_root, node};
use serde_json::Value;
use std::io::{BufRead, BufReader};
use std::process::{Command, Stdio};

fn run(command: &[&str]) -> Result<Value, String> {
    let repo = find_repo_root().ok_or("the InfaixCode folder was not found")?;
    let mut child = Command::new(node())
        .arg("apps/updater/src/main.ts")
        .args(command)
        .current_dir(repo)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|err| format!("the updater did not start: {err}"))?;
    let mut answer = Err("the updater stopped before it was done".to_string());
    let out = child.stdout.take().ok_or("the updater gave no output")?;
    for line in BufReader::new(out).lines().map_while(Result::ok) {
        let Ok(data) = serde_json::from_str::<Value>(&line) else { continue };
        if let Some(result) = data.get("result") {
            answer = Ok(result.clone());
        } else if let Some(err) = data.get("error").and_then(Value::as_str) {
            answer = Err(err.to_string());
        } else {
            let text = |key: &str| data.get(key).and_then(Value::as_str).unwrap_or("").to_string();
            println!("  {:<9} {}", text("step"), text("detail"));
        }
    }
    let _ = child.wait();
    answer
}

pub fn run_update(args: &[String]) -> i32 {
    let has = |name: &str| args.iter().any(|arg| arg == name);
    match if has("--finish") { finish() } else { update(has("--check")) } {
        Ok(text) => {
            println!("{text}");
            0
        }
        Err(err) => {
            eprintln!("infaix: {err}");
            1
        }
    }
}

fn finish() -> Result<String, String> {
    // The desktop app was not open for this, so the installer does not open it either.
    let saved = run(&["finish", "--quiet"])?;
    if saved.get("installer").and_then(Value::as_bool) == Some(true) {
        return Ok("The new version is being installed now. It takes about a minute; then start infaix again. Your data was backed up first.".into());
    }
    Ok(format!("Updated. Your data was backed up to {}.", saved.get("backup").and_then(Value::as_str).unwrap_or("the backups folder")))
}

fn update(only_check: bool) -> Result<String, String> {
    let found = run(&[if only_check { "check" } else { "apply" }])?;
    let commits: Vec<&str> = found.get("commits").and_then(Value::as_array).into_iter().flatten().filter_map(|row| row.get("title")?.as_str()).collect();
    for title in &commits {
        println!("  + {title}");
    }
    match found.get("state").and_then(Value::as_str) {
        Some("blocked") => Err(found.get("reason").and_then(Value::as_str).unwrap_or("this copy cannot be updated").to_string()),
        Some("available") => Ok("A new version is there. Run infaix update to get it. Your data is kept.".into()),
        _ if commits.is_empty() => Ok("You have the latest version.".into()),
        _ => finish().map_err(|err| format!("{err}\nOr run infaix update --finish when it is done.")),
    }
}
