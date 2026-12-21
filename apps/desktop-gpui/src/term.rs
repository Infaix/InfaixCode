//! User terminal. Separate from the agent transcript: the agent never writes here.
use portable_pty::{CommandBuilder, PtySize, PtySystem, native_pty_system};
use std::io::{Read, Write};
use std::sync::{Arc, Mutex};
use std::thread;

pub struct UserTerminal {
    lines: Arc<Mutex<Vec<String>>>,
    writer: Mutex<Option<Box<dyn Write + Send>>>,
}

impl UserTerminal {
    pub fn start() -> Self {
        let lines = Arc::new(Mutex::new(vec!["terminal · separate from the agent".to_string()]));
        let writer = Mutex::new(None);
        let system = native_pty_system();
        match open_shell(system.as_ref(), lines.clone()) {
            Ok(out) => {
                *writer.lock().expect("terminal writer") = Some(out);
            }
            Err(err) => {
                lines.lock().expect("terminal lines").push(format!("terminal failed: {err}"));
            }
        }
        Self { lines, writer }
    }

    pub fn snapshot(&self) -> Vec<String> {
        self.lines.lock().expect("terminal lines").clone()
    }

    pub fn write_line(&self, line: &str) {
        if let Some(writer) = self.writer.lock().expect("terminal writer").as_mut() {
            let _ = write!(writer, "{line}\r\n");
            let _ = writer.flush();
        }
    }
}

fn open_shell(system: &dyn PtySystem, lines: Arc<Mutex<Vec<String>>>) -> Result<Box<dyn Write + Send>, String> {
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
        let mut pending = String::new();
        loop {
            let Ok(n) = reader.read(&mut buf) else { break };
            if n == 0 {
                break;
            }
            pending.push_str(&String::from_utf8_lossy(&buf[..n]));
            while let Some(index) = pending.find('\n') {
                let line = pending.drain(..=index).collect::<String>();
                let clean = line.trim_end_matches(['\r', '\n']).to_string();
                if clean.is_empty() {
                    continue;
                }
                let mut guard = lines.lock().expect("terminal lines");
                guard.push(clean);
                if guard.len() > 400 {
                    let drop_n = guard.len() - 400;
                    guard.drain(0..drop_n);
                }
            }
        }
    });
    pair.master.take_writer().map_err(|err| err.to_string())
}
