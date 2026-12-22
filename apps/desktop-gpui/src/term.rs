//! User terminal. Separate from the agent transcript: the agent never writes here.
use portable_pty::{CommandBuilder, PtySize, PtySystem, native_pty_system};
use std::io::{Read, Write};
use std::sync::{Arc, Mutex};
use std::thread;

const MAX_LINES: usize = 400;
const MAX_PARTIAL: usize = 4000;

#[derive(Default)]
struct Screen {
    lines: Vec<String>,
    partial: String,
}

pub struct UserTerminal {
    screen: Arc<Mutex<Screen>>,
    writer: Mutex<Option<Box<dyn Write + Send>>>,
}

impl UserTerminal {
    pub fn start() -> Self {
        let screen = Arc::new(Mutex::new(Screen::default()));
        let writer = Mutex::new(None);
        let system = native_pty_system();
        match open_shell(system.as_ref(), screen.clone()) {
            Ok(out) => {
                if let Ok(mut guard) = writer.lock() {
                    *guard = Some(out);
                }
            }
            Err(err) => {
                if let Ok(mut guard) = screen.lock() {
                    guard.lines.push(format!("Terminal could not start: {err}"));
                }
            }
        }
        Self { screen, writer }
    }

    /// Finished lines plus the line still being typed (a prompt has no newline).
    pub fn snapshot(&self) -> Vec<String> {
        let Ok(guard) = self.screen.lock() else { return Vec::new() };
        let mut out = guard.lines.clone();
        if !guard.partial.is_empty() {
            out.push(guard.partial.clone());
        }
        out
    }

    pub fn write_line(&self, line: &str) {
        if let Ok(mut guard) = self.writer.lock() {
            if let Some(writer) = guard.as_mut() {
                let _ = write!(writer, "{line}\r\n");
                let _ = writer.flush();
            }
        }
    }
}

/// Removes CSI, OSC and two-byte escape sequences. State survives across reads.
#[derive(Default)]
pub struct AnsiStrip {
    state: u8, // 0 text, 1 after ESC, 2 in CSI, 3 in OSC, 4 OSC saw ESC
}

impl AnsiStrip {
    pub fn push(&mut self, input: &str, out: &mut String) {
        for ch in input.chars() {
            match self.state {
                0 if ch == '\u{1b}' => self.state = 1,
                0 => out.push(ch),
                1 => {
                    self.state = match ch {
                        '[' => 2,
                        ']' => 3,
                        _ => 0,
                    }
                }
                2 => {
                    if ('@'..='~').contains(&ch) {
                        self.state = 0;
                    }
                }
                3 => {
                    if ch == '\u{7}' {
                        self.state = 0;
                    } else if ch == '\u{1b}' {
                        self.state = 4;
                    }
                }
                _ => self.state = if ch == '\\' { 0 } else { 3 },
            }
        }
    }
}

/// Feeds cleaned text into the screen: `\n` ends a line, `\r` restarts the current one.
fn feed(screen: &mut Screen, text: &str) {
    for ch in text.chars() {
        match ch {
            '\n' => {
                let line = std::mem::take(&mut screen.partial);
                if !line.trim().is_empty() {
                    screen.lines.push(line);
                }
            }
            '\r' => {}
            c if c.is_control() && c != '\t' => {}
            c => {
                if screen.partial.len() < MAX_PARTIAL {
                    screen.partial.push(c);
                }
            }
        }
    }
    if screen.lines.len() > MAX_LINES {
        let extra = screen.lines.len() - MAX_LINES;
        screen.lines.drain(0..extra);
    }
}

fn open_shell(system: &dyn PtySystem, screen: Arc<Mutex<Screen>>) -> Result<Box<dyn Write + Send>, String> {
    let pair = system
        .openpty(PtySize {
            rows: 24,
            cols: 100,
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|err| err.to_string())?;
    let mut command = CommandBuilder::new(if cfg!(windows) { "cmd.exe" } else { "sh" });
    for key in ["NVIDIA_API_KEY", "OPENROUTER_API_KEY", "EXPLABS_API_KEY", "OPENCODE_API_KEY", "DEEPSEEK_API_KEY", "OPENAI_API_KEY", "INFAIX_GATE_ADMIN_TOKEN"] {
        command.env_remove(key);
    }
    let _child = pair.slave.spawn_command(command).map_err(|err| err.to_string())?;
    let mut reader = pair.master.try_clone_reader().map_err(|err| err.to_string())?;
    thread::spawn(move || {
        let mut buf = [0u8; 4096];
        let mut carry: Vec<u8> = Vec::new();
        let mut strip = AnsiStrip::default();
        loop {
            let Ok(n) = reader.read(&mut buf) else { break };
            if n == 0 {
                break;
            }
            carry.extend_from_slice(&buf[..n]);
            // Keep an incomplete UTF-8 tail for the next read instead of turning it into U+FFFD.
            let valid = match std::str::from_utf8(&carry) {
                Ok(_) => carry.len(),
                Err(err) if err.error_len().is_none() => err.valid_up_to(),
                Err(_) => carry.len(),
            };
            let text = String::from_utf8_lossy(&carry[..valid]).into_owned();
            carry.drain(..valid);
            let mut clean = String::new();
            strip.push(&text, &mut clean);
            if let Ok(mut guard) = screen.lock() {
                feed(&mut guard, &clean);
            }
        }
    });
    pair.master.take_writer().map_err(|err| err.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strips_csi_and_osc_across_chunks() {
        let mut strip = AnsiStrip::default();
        let mut out = String::new();
        strip.push("a\u{1b}[3", &mut out);
        strip.push("1mb\u{1b}]0;title\u{7}c", &mut out);
        assert_eq!(out, "abc");
    }

    #[test]
    fn keeps_prompt_without_newline_and_handles_cr() {
        let mut screen = Screen::default();
        feed(&mut screen, "one\r\nC:\\> ");
        assert_eq!(screen.lines, vec!["one".to_string()]);
        assert_eq!(screen.partial, "C:\\> ");
    }
}
