//! The user's terminal: a shell behind a screen emulator, so colours, prompts and full-screen programs work.
//! Separate from the agent: the agent never writes here.
use crate::theme::Theme;
use gpui::{FontWeight, HighlightStyle, Keystroke, Rgba, UnderlineStyle, px, rgb};
use portable_pty::{ChildKiller, CommandBuilder, MasterPty, PtySize, native_pty_system};
use std::io::{Read, Write};
use std::num::NonZeroU16;
use std::ops::Range;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;

const SCROLLBACK: usize = 5000;
/// Never handed to a program this app starts.
pub const PRIVATE_ENV: [&str; 7] = ["NVIDIA_API_KEY", "OPENROUTER_API_KEY", "EXPLABS_API_KEY", "OPENCODE_API_KEY", "DEEPSEEK_API_KEY", "OPENAI_API_KEY", "INFAIX_GATE_ADMIN_TOKEN"];

type Out = Arc<Mutex<Box<dyn Write + Send>>>;

pub struct UserTerminal {
    screen: Arc<Mutex<vt100::Parser>>,
    out: Option<Out>,
    master: Option<Box<dyn MasterPty + Send>>,
    killer: Option<Box<dyn ChildKiller + Send + Sync>>,
    /// New output since the last frame.
    fresh: Arc<AtomicBool>,
    ended: Arc<AtomicBool>,
    pub error: Option<String>,
    size: (u16, u16),
}

fn cells(count: u16) -> NonZeroU16 {
    NonZeroU16::new(count).unwrap_or(NonZeroU16::MIN)
}

/// The shell people have on this system, and how to start it.
fn shell() -> CommandBuilder {
    if cfg!(windows) {
        let mut command = CommandBuilder::new("powershell.exe");
        command.arg("-NoLogo");
        return command;
    }
    let mut command = CommandBuilder::new(std::env::var("SHELL").ok().filter(|path| !path.is_empty()).unwrap_or_else(|| "/bin/sh".into()));
    // A login shell: apps started from the Dock or a launcher do not have the PATH a terminal has.
    command.arg("-l");
    command.env("TERM", "xterm-256color");
    command
}

impl UserTerminal {
    pub fn start(folder: &str) -> Self {
        let size = (24, 100);
        let mut term = Self {
            screen: Arc::new(Mutex::new(vt100::Parser::new(cells(size.0), cells(size.1), SCROLLBACK))),
            out: None,
            master: None,
            killer: None,
            fresh: Arc::new(AtomicBool::new(true)),
            ended: Arc::new(AtomicBool::new(false)),
            error: None,
            size,
        };
        if let Err(err) = term.open(folder) {
            term.error = Some(err);
        }
        term
    }

    fn open(&mut self, folder: &str) -> Result<(), String> {
        let pair = native_pty_system().openpty(PtySize { rows: self.size.0, cols: self.size.1, pixel_width: 0, pixel_height: 0 }).map_err(|err| err.to_string())?;
        let mut command = shell();
        if std::path::Path::new(folder).is_dir() {
            command.cwd(folder);
        }
        for key in PRIVATE_ENV {
            command.env_remove(key);
        }
        let child = pair.slave.spawn_command(command).map_err(|err| err.to_string())?;
        let mut reader = pair.master.try_clone_reader().map_err(|err| err.to_string())?;
        let out: Out = Arc::new(Mutex::new(pair.master.take_writer().map_err(|err| err.to_string())?));
        self.killer = Some(child.clone_killer());
        let (screen, fresh, ended, reply) = (self.screen.clone(), self.fresh.clone(), self.ended.clone(), out.clone());
        thread::spawn(move || {
            let mut child = child;
            let _ = child.wait();
            ended.store(true, Ordering::Relaxed);
        });
        thread::spawn(move || {
            let mut buf = [0u8; 8192];
            while let Ok(n) = reader.read(&mut buf) {
                if n == 0 {
                    break;
                }
                let Ok(mut parser) = screen.lock() else { break };
                parser.process(&buf[..n]);
                // Programs ask where the cursor is and wait for the answer. Windows does so before showing the first prompt.
                if buf[..n].windows(4).any(|part| part == b"\x1b[6n") {
                    let (row, col) = parser.screen().cursor_position();
                    // In one write: Windows reads each piece on its own, and half an answer looks like keys.
                    let answer = format!("\x1b[{};{}R", row + 1, col + 1);
                    if let Ok(mut out) = reply.lock() {
                        let _ = out.write_all(answer.as_bytes()).and_then(|_| out.flush());
                    }
                }
                drop(parser);
                fresh.store(true, Ordering::Relaxed);
            }
            fresh.store(true, Ordering::Relaxed);
        });
        self.out = Some(out);
        self.master = Some(pair.master);
        Ok(())
    }

    pub fn ended(&self) -> bool {
        self.ended.load(Ordering::Relaxed)
    }

    pub fn take_fresh(&self) -> bool {
        self.fresh.swap(false, Ordering::Relaxed)
    }

    pub fn resize(&mut self, rows: u16, cols: u16) {
        let size = (rows.clamp(2, 300), cols.clamp(10, 500));
        if size == self.size {
            return;
        }
        self.size = size;
        if let Ok(mut parser) = self.screen.lock() {
            parser.screen_mut().set_size(cells(size.0), cells(size.1));
        }
        if let Some(master) = &self.master {
            let _ = master.resize(PtySize { rows: size.0, cols: size.1, pixel_width: 0, pixel_height: 0 });
        }
    }

    fn send(&self, bytes: &[u8]) {
        if let Some(mut out) = self.out.as_ref().and_then(|out| out.lock().ok()) {
            let _ = out.write_all(bytes).and_then(|_| out.flush());
        }
    }

    /// Positive scrolls back into older output.
    pub fn scroll(&self, rows: i32) {
        if let Ok(mut parser) = self.screen.lock() {
            let at = parser.screen().scrollback() as i32 + rows;
            parser.screen_mut().set_scrollback(at.max(0) as usize);
        }
    }

    pub fn key(&self, key: &Keystroke) -> bool {
        let app = self.screen.lock().is_ok_and(|parser| parser.screen().application_cursor());
        let Some(bytes) = key_bytes(key, app) else { return false };
        self.scroll(i32::MIN / 2);
        self.send(&bytes);
        true
    }

    /// Types a command and presses Enter.
    pub fn run(&self, command: &str) {
        self.send(command.replace(['\r', '\n'], " ").as_bytes());
        self.send(b"\r");
    }

    pub fn paste(&self, text: &str) {
        let bracketed = self.screen.lock().is_ok_and(|parser| parser.screen().bracketed_paste());
        self.send(paste_bytes(text, bracketed).as_bytes());
    }

    pub fn text(&self) -> String {
        self.screen.lock().map(|parser| parser.screen().contents()).unwrap_or_default()
    }

    /// Rows on screen with their styling, ready to draw. The cursor is a reversed cell.
    pub fn rows(&self, t: &Theme, focused: bool) -> Vec<(String, Vec<(Range<usize>, HighlightStyle)>)> {
        let Ok(parser) = self.screen.lock() else { return Vec::new() };
        let screen = parser.screen();
        let cursor = (!screen.hide_cursor() && screen.scrollback() == 0 && !self.ended()).then(|| screen.cursor_position());
        let (rows, cols) = screen.size();
        (0..rows.get())
            .map(|row| {
                let mut text = String::new();
                let mut marks: Vec<(Range<usize>, HighlightStyle)> = Vec::new();
                for col in 0..cols.get() {
                    let Some(cell) = screen.cell(row, col) else { break };
                    if cell.is_wide_continuation() {
                        continue;
                    }
                    let start = text.len();
                    text.push_str(if cell.has_contents() { cell.contents() } else { " " });
                    let (mut front, mut back) = (color(t, cell.fgcolor(), cell.bold()), color(t, cell.bgcolor(), false));
                    if cell.inverse() {
                        (front, back) = (Some(back.unwrap_or(t.code)), Some(front.unwrap_or(t.text)));
                    }
                    if cursor == Some((row, col)) {
                        (front, back) = if focused { (Some(t.code), Some(t.accent)) } else { (front, Some(t.line)) };
                    }
                    let style = HighlightStyle {
                        color: front.map(Into::into),
                        background_color: back.map(Into::into),
                        font_weight: cell.bold().then_some(FontWeight::SEMIBOLD),
                        underline: cell.underline().then(|| UnderlineStyle { thickness: px(1.), color: None, wavy: false }),
                        ..Default::default()
                    };
                    match marks.last_mut() {
                        Some((range, last)) if *last == style && range.end == start => range.end = text.len(),
                        _ if style != HighlightStyle::default() => marks.push((start..text.len(), style)),
                        _ => {}
                    }
                }
                (text, marks)
            })
            .collect()
    }
}

impl Drop for UserTerminal {
    fn drop(&mut self) {
        if let Some(killer) = &mut self.killer {
            let _ = killer.kill();
        }
    }
}

/// The 16 named colours follow the theme's lightness so they stay readable on both grounds.
fn color(t: &Theme, color: vt100::Color, bright: bool) -> Option<Rgba> {
    let index = match color {
        vt100::Color::Default => return None,
        vt100::Color::Rgb(r, g, b) => return Some(rgb(u32::from_be_bytes([0, r, g, b]))),
        vt100::Color::Idx(index) => index,
    };
    let dark = t.bg.r < 0.5;
    Some(match (index, bright) {
        (0, false) => if dark { rgb(0x4a4458) } else { t.text },
        (0, true) | (8, _) => t.muted,
        (1 | 9, _) => t.danger,
        (2 | 10, _) => t.ok,
        (3 | 11, _) => t.syn_number,
        (4 | 12, _) => t.syn_function,
        (5 | 13, _) => t.accent,
        (6 | 14, _) => t.syn_property,
        (7 | 15, _) => t.text,
        (16..=231, _) => {
            let n = index as u32 - 16;
            let level = |v: u32| if v == 0 { 0 } else { 55 + v * 40 };
            rgb(level(n / 36) << 16 | level(n / 6 % 6) << 8 | level(n % 6))
        }
        (232..=255, _) => rgb((8 + (index as u32 - 232) * 10) * 0x010101),
    })
}

/// What a key sends to the shell. None leaves the key to the app.
fn key_bytes(key: &Keystroke, app: bool) -> Option<Vec<u8>> {
    let m = &key.modifiers;
    if m.platform {
        return None;
    }
    let code = 1 + u8::from(m.shift) + 2 * u8::from(m.alt) + 4 * u8::from(m.control);
    let csi = |end: char| match (code, app) {
        (1, true) => format!("\x1bO{end}"),
        (1, false) => format!("\x1b[{end}"),
        _ => format!("\x1b[1;{code}{end}"),
    };
    let tilde = |n: u8| if code == 1 { format!("\x1b[{n}~") } else { format!("\x1b[{n};{code}~") };
    let text = match key.key.as_str() {
        "enter" => "\r".into(),
        "tab" if m.shift => "\x1b[Z".into(),
        "tab" => "\t".into(),
        "escape" => "\x1b".into(),
        "backspace" => if m.control { "\x17".into() } else { "\x7f".into() },
        "space" if m.control => "\0".into(),
        "up" => csi('A'),
        "down" => csi('B'),
        "right" => csi('C'),
        "left" => csi('D'),
        "home" => csi('H'),
        "end" => csi('F'),
        "insert" => tilde(2),
        "delete" => tilde(3),
        "pageup" => tilde(5),
        "pagedown" => tilde(6),
        // Ctrl+Alt together types characters such as @ or { on many keyboards.
        one if m.control && !m.alt => {
            let mut chars = one.chars();
            let (Some(c), None) = (chars.next(), chars.next()) else { return None };
            match c.to_ascii_lowercase() {
                c @ 'a'..='z' => String::from((c as u8 - b'a' + 1) as char),
                '[' => "\x1b".into(),
                '\\' => "\x1c".into(),
                ']' => "\x1d".into(),
                '/' | '_' => "\x1f".into(),
                _ => return None,
            }
        }
        _ => {
            let typed = key.key_char.clone()?;
            if m.alt && !m.control { format!("\x1b{typed}") } else { typed }
        }
    };
    Some(text.into_bytes())
}

/// Pasted text without control characters: an escape sequence in it could end the paste early
/// and let the rest run as if it was typed.
fn paste_bytes(text: &str, bracketed: bool) -> String {
    let text: String = text.replace("\r\n", "\r").replace('\n', "\r").chars().filter(|c| !c.is_control() || matches!(c, '\t' | '\r')).collect();
    if bracketed { format!("\x1b[200~{text}\x1b[201~") } else { text }
}

#[cfg(test)]
mod tests {
    use super::{UserTerminal, key_bytes, paste_bytes};
    use crate::theme::{Skin, theme};
    use gpui::Keystroke;
    use std::time::{Duration, Instant};

    fn bytes(source: &'static str) -> String {
        String::from_utf8(key_bytes(&Keystroke::parse(source).unwrap(), false).unwrap_or_default()).unwrap()
    }

    #[test]
    fn keys_become_what_shells_expect() {
        assert_eq!(bytes("ctrl-c"), "\x03");
        assert_eq!(bytes("enter"), "\r");
        assert_eq!(bytes("up"), "\x1b[A");
        assert_eq!(bytes("ctrl-right"), "\x1b[1;5C");
        assert_eq!(bytes("shift-tab"), "\x1b[Z");
        assert_eq!(bytes("ctrl-l"), "\x0c");
    }

    #[test]
    fn a_paste_cannot_end_itself_early() {
        let sent = paste_bytes("a\tb\r\nc\x1b[20\x1b[201~1~\u{9b}201~\x03 rm\n", true);
        assert_eq!(sent, "\x1b[200~a\tb\rc[20[201~1~201~ rm\r\x1b[201~");
        assert!(!paste_bytes("\x1b]0;x\x07", false).chars().any(char::is_control));
    }

    #[test]
    fn a_real_shell_answers_with_colours() {
        let mut term = UserTerminal::start(".");
        assert!(term.error.is_none(), "{:?}", term.error);
        term.resize(20, 90);
        let wait = |want: &str| {
            let until = Instant::now() + Duration::from_secs(25);
            while Instant::now() < until && !term.text().contains(want) {
                std::thread::sleep(Duration::from_millis(50));
            }
            assert!(term.text().contains(want), "{want:?} not in {:?}", term.text());
        };
        // The prompt has to show by itself: nobody has typed anything yet.
        wait(if cfg!(windows) { "PS " } else { "" });
        let red = if cfg!(windows) { "Write-Host ('re'+'dish') -ForegroundColor Red\r" } else { "printf '\\033[31mre''dish\\033[0m\\n'\r" };
        term.send(red.as_bytes());
        wait("redish");
        let t = theme(Skin::Hermes);
        let coloured = term.rows(&t, true).into_iter().any(|(text, marks)| marks.iter().any(|(range, style)| text[range.clone()].starts_with("redish") && style.color == Some(t.danger.into())));
        assert!(coloured, "{:?}", term.text());
        term.send(b"exit\r");
        let until = Instant::now() + Duration::from_secs(10);
        while Instant::now() < until && !term.ended() {
            std::thread::sleep(Duration::from_millis(50));
        }
        assert!(term.ended());
    }
}
