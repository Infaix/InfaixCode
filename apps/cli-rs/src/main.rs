mod acp;
mod args;
mod banner;
mod commands;
mod discovery;
mod headless;
mod http;
mod sse;
mod text;
mod tui;
mod boxed;
mod update;

use acp::run_acp;

use args::{help_text, parse_args};
use commands::run_command;
use discovery::ensure_engine;
use headless::run_headless;
use http::Client;
use std::env;
use std::io::{self, IsTerminal, Read};
use tui::run_tui;

fn main() {
    let argv: Vec<String> = env::args().skip(1).collect();
    #[cfg(windows)]
    if matches!(argv.first().map(String::as_str), Some("box-run" | "box-check" | "box-clear")) {
        std::process::exit(boxed::main(&argv));
    }
    let mut parsed = match parse_args(&argv) {
        Ok(args) => args,
        Err(err) => {
            eprintln!("infaix: {err}");
            std::process::exit(2);
        }
    };
    if parsed.help {
        print!("{}", help_text());
        return;
    }
    if parsed.version {
        println!("InfaixCode CLI {}", env!("CARGO_PKG_VERSION"));
        return;
    }

    if parsed.headless && parsed.prompt.as_deref().unwrap_or("").trim().is_empty() && !io::stdin().is_terminal() {
        let mut buf = String::new();
        let _ = io::stdin().read_to_string(&mut buf);
        let prompt = buf.trim().to_string();
        if !prompt.is_empty() {
            parsed.prompt = Some(prompt);
        }
    }
    if parsed.headless && parsed.prompt.as_deref().unwrap_or("").trim().is_empty() {
        eprintln!("infaix: headless mode needs a prompt");
        std::process::exit(2);
    }

    // Needs no engine: it stops the one that runs.
    if parsed.command.as_deref() == Some("update") {
        std::process::exit(update::run_update(&parsed.command_args));
    }

    let discovery = match ensure_engine() {
        Ok(discovery) => discovery,
        Err(err) => {
            eprintln!("infaix: {err}");
            std::process::exit(1);
        }
    };
    let client = Client::new(discovery);

    if parsed.doctor {
        match client.get("/v1/doctor") {
            Ok(report) => {
                println!("{}", serde_json::to_string_pretty(&report).unwrap_or_else(|_| report.to_string()));
                let ok = report.get("ok").and_then(|value| value.as_bool()).unwrap_or(false);
                std::process::exit(if ok { 0 } else { 1 });
            }
            Err(err) => {
                eprintln!("infaix: {err}");
                std::process::exit(1);
            }
        }
    }

    if parsed.command.as_deref() == Some("acp") {
        std::process::exit(run_acp(&client));
    }

    if let Some(command) = parsed.command.as_deref() {
        std::process::exit(run_command(&client, command, &parsed.command_args));
    }

    if parsed.headless {
        if parsed.resume_pick {
            eprintln!("infaix: headless resume needs a session id");
            std::process::exit(2);
        }
        std::process::exit(run_headless(&client, &parsed));
    }

    if !io::stdout().is_terminal() {
        eprintln!("infaix: interactive mode needs a terminal; use -p for headless");
        std::process::exit(2);
    }

    match run_tui(&client, &parsed) {
        Ok(code) => std::process::exit(code),
        Err(err) => {
            let _ = crossterm::terminal::disable_raw_mode();
            let _ = crossterm::execute!(std::io::stdout(), crossterm::terminal::LeaveAlternateScreen);
            eprintln!("infaix: {err}");
            std::process::exit(1);
        }
    }
}
