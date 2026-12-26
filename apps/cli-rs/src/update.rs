//! `infaix update`: the same updater as the desktop button, with its progress as plain lines.
use crate::discovery::{find_repo_root, node};
use serde_json::Value;
use std::io::{self, BufRead, BufReader, IsTerminal, Write};
use std::process::{Command, Stdio};

/// What a check found.
#[derive(Debug, Default, PartialEq)]
pub struct Found {
    pub available: bool,
    pub current: String,
    pub latest: String,
    pub titles: Vec<String>,
    /// Why there is nothing to install, when that needs saying.
    pub reason: String,
    pub blocked: bool,
}

/// Text from the network, on one line and without characters that move the cursor.
fn plain(text: &str) -> String {
    text.chars().map(|ch| if ch.is_control() { ' ' } else { ch }).collect()
}

pub fn read_found(result: &Value) -> Found {
    let text = |key: &str| plain(result[key].as_str().unwrap_or(""));
    let state = text("state");
    Found {
        available: state == "available",
        blocked: state == "blocked",
        current: text("current"),
        latest: text("latest"),
        titles: result["commits"].as_array().into_iter().flatten().filter_map(|row| Some(plain(row["title"].as_str()?))).collect(),
        reason: text("reason"),
    }
}

impl Found {
    /// The answer in words, for the terminal and for the screen.
    pub fn lines(&self, how: &str) -> Vec<String> {
        let have = if self.current.is_empty() { String::new() } else { format!("Installed: {}", self.current) };
        let mut lines: Vec<String> = (!have.is_empty()).then_some(have).into_iter().collect();
        if self.available {
            lines.push(format!("Available: {}", if self.latest.is_empty() { "a newer version" } else { &self.latest }));
            lines.extend(self.titles.iter().take(8).map(|title| format!("  + {title}")));
            if self.titles.len() > 8 {
                lines.push(format!("  and {} more", self.titles.len() - 8));
            }
            lines.push(format!("{how} Your chats, settings, keys, model choices and skills stay."));
        } else if !self.reason.is_empty() {
            lines.push(self.reason.clone());
        } else {
            lines.push("You have the latest version.".into());
        }
        lines
    }
}

fn run(command: &[&str], mut tell: impl FnMut(&str, &str)) -> Result<Value, String> {
    let repo = find_repo_root().ok_or("the InfaixCode folder was not found")?;
    let mut program = Command::new(node());
    program.arg("apps/updater/src/main.ts").args(command).current_dir(repo).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null());
    let mut child = program.spawn().map_err(|err| format!("the updater did not start: {err}"))?;
    let mut answer = Err("the updater stopped before it was done".to_string());
    let out = child.stdout.take().ok_or("the updater gave no output")?;
    for line in BufReader::new(out).lines().map_while(Result::ok) {
        let Ok(data) = serde_json::from_str::<Value>(&line) else { continue };
        if let Some(result) = data.get("result") {
            answer = Ok(result.clone());
        } else if let Some(err) = data.get("error").and_then(Value::as_str) {
            answer = Err(plain(err));
        } else {
            let text = |key: &str| plain(data[key].as_str().unwrap_or(""));
            tell(&text("step"), &text("detail"));
        }
    }
    let _ = child.wait();
    answer
}

/// Looks for a newer version. Changes nothing.
pub fn look() -> Result<Found, String> {
    run(&["check"], |_, _| {}).map(|result| read_found(&result))
}

fn show(step: &str, detail: &str) {
    println!("  {step:<9} {detail}");
}

/// A question that has to be answered with y. Without a terminal nobody can answer, so it is a no.
pub fn agree(question: &str) -> bool {
    if !io::stdin().is_terminal() {
        return false;
    }
    print!("{question} [y/N] ");
    let _ = io::stdout().flush();
    let mut answer = String::new();
    io::stdin().read_line(&mut answer).is_ok() && matches!(answer.trim().to_lowercase().as_str(), "y" | "yes")
}

pub fn run_update(args: &[String]) -> i32 {
    let has = |names: &[&str]| args.iter().any(|arg| names.contains(&arg.as_str()));
    let known = ["check", "--check", "finish", "--finish", "install", "--yes", "-y"];
    let done = match args.iter().find(|arg| !known.contains(&arg.as_str())) {
        Some(other) => Err(format!("unknown: {other}. Use infaix update [check] [--yes], infaix update models, or infaix update skills")),
        None if has(&["finish", "--finish"]) => finish(),
        None => update(has(&["check", "--check"]), has(&["--yes", "-y"])),
    };
    match done {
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
    let saved = run(&["finish", "--quiet"], show)?;
    if saved.get("installer").and_then(Value::as_bool) == Some(true) {
        return Ok("The new version is being installed now. It takes about a minute; then start infaix again. Your data was backed up first.".into());
    }
    Ok(format!("Updated. Your data was backed up to {}.", saved.get("backup").and_then(Value::as_str).unwrap_or("the backups folder")))
}

fn update(only_check: bool, sure: bool) -> Result<String, String> {
    println!("Looking for a new version");
    let found = look()?;
    if found.blocked {
        return Err(if found.current.is_empty() { found.reason } else { format!("{} Installed: {}.", found.reason, found.current) });
    }
    if !found.available || only_check {
        return Ok(found.lines("Install it with: infaix update.").join("\n"));
    }
    println!("{}", found.lines("The engine stops for a moment.").join("\n"));
    if !sure && !agree("Install it now?") {
        return if io::stdin().is_terminal() { Ok("Nothing was changed.".into()) } else { Err("nobody is here to confirm. Add --yes to install it".into()) };
    }
    let done = read_found(&run(&["apply"], show)?);
    if done.blocked {
        return Err(done.reason);
    }
    if done.titles.is_empty() {
        return Ok("You have the latest version.".into());
    }
    finish().map_err(|err| format!("{err}\nOr run infaix update finish when it is done."))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn says_which_version_is_there_and_which_is_new() {
        let found = read_found(&json!({ "state": "available", "current": "1.0.0", "latest": "1.0.1", "commits": [{ "id": "1.0.1", "title": "Better\u{1b}[2J pickers" }] }));
        let lines = found.lines("Do it.");
        assert_eq!(lines[..3], ["Installed: 1.0.0", "Available: 1.0.1", "  + Better [2J pickers"]);
        assert!(lines[3].starts_with("Do it. Your chats"));
        let none = read_found(&json!({ "state": "current", "current": "1.0.0", "commits": [] }));
        assert_eq!(none.lines(""), ["Installed: 1.0.0", "You have the latest version."]);
        let why = read_found(&json!({ "state": "current", "current": "1.0.0", "reason": "There is no release on GitHub yet." }));
        assert_eq!(why.lines("")[1], "There is no release on GitHub yet.");
        assert!(read_found(&json!({ "state": "blocked", "reason": "x" })).blocked);
    }
}
