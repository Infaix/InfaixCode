//! Push-to-talk dictation, offline. Windows ships SAPI recognizers (en-US, en-GB here), so the first
//! backend runs System.Speech dictation in a hidden PowerShell child and streams each phrase back.
//! Handy (cjpais/handy) is the reference for the flow; its transcribe-cpp + Parakeet engine is the
//! planned upgrade once cmake and LLVM are installed. Audio never leaves the machine.
use std::io::{BufRead, BufReader};
use std::process::{Child, Command, Stdio};
use std::sync::mpsc::{self, Receiver, Sender};
use std::thread;

pub enum VoiceMsg {
    Listening,
    /// How loud it is, 0 to 1.
    Level(f32),
    /// What the last words sound like so far. It still changes.
    Part(String),
    Text(String),
    Error(String),
    Stopped,
}

pub struct Voice {
    child: Option<Child>,
    /// Each child's messages carry its generation, so a stopped child's late lines are ignored.
    generation: u64,
    rx: Receiver<(u64, VoiceMsg)>,
    tx: Sender<(u64, VoiceMsg)>,
}

const SCRIPT: &str = r#"
$ErrorActionPreference = 'Stop'
function Say($text) { [Console]::Out.WriteLine($text); [Console]::Out.Flush() }
try {
  [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
  Add-Type -AssemblyName System.Speech
  $culture = [System.Globalization.CultureInfo]::new($env:INFAIX_VOICE_LANG)
  $engine = [System.Speech.Recognition.SpeechRecognitionEngine]::new($culture)
  $engine.LoadGrammar([System.Speech.Recognition.DictationGrammar]::new())
  $engine.SetInputToDefaultAudioDevice()
  Register-ObjectEvent $engine SpeechHypothesized -SourceIdentifier PART
  Register-ObjectEvent $engine SpeechRecognized -SourceIdentifier TEXT
  Register-ObjectEvent $engine RecognizeCompleted -SourceIdentifier END
  $engine.RecognizeAsync([System.Speech.Recognition.RecognizeMode]::Multiple)
  Say 'READY'
  $last = 0
  while ($true) {
    foreach ($event in @(Get-Event)) {
      Remove-Event -EventIdentifier $event.EventIdentifier
      $said = $event.SourceEventArgs
      switch ($event.SourceIdentifier) {
        'PART' { Say ('PART ' + $said.Result.Text) }
        'TEXT' { Say ('TEXT ' + $said.Result.Text) }
        'END' { if ($said.Error) { throw $said.Error }; exit }
      }
    }
    $level = $engine.AudioLevel
    if ($level -or $last) { Say ('LEVEL ' + $level) }
    $last = $level
    Start-Sleep -Milliseconds 60
  }
} catch {
  Say ('ERROR ' + $_.Exception.Message)
}
"#;

pub const LANGS: [(&str, &str); 2] = [("en-US", "English (US)"), ("en-GB", "English (UK)")];

/// Offline dictation uses the speech recognizers Windows ships with. A Mac has its own dictation, which types into any field.
pub const HERE: bool = cfg!(windows);

impl Voice {
    pub fn new() -> Self {
        let (tx, rx) = mpsc::channel();
        Self { child: None, generation: 0, rx, tx }
    }

    pub fn listening(&self) -> bool {
        self.child.is_some()
    }

    pub fn start(&mut self, lang: &str) {
        if self.child.is_some() {
            return;
        }
        if !HERE {
            let _ = self.tx.send((self.generation, VoiceMsg::Error("press the dictation key of your Mac instead: it types into the message box".into())));
            return;
        }
        let lang = if LANGS.iter().any(|(code, _)| *code == lang) { lang } else { "en-US" };
        let mut command = Command::new("powershell.exe");
        command
            // -Command - does not run multi-line blocks from stdin, so the script goes as -EncodedCommand.
            .args(["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", &encoded_command(SCRIPT)])
            .env("INFAIX_VOICE_LANG", lang)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
        }
        let mut child = match command.spawn() {
            Ok(child) => child,
            Err(err) => {
                let _ = self.tx.send((self.generation, VoiceMsg::Error(format!("could not start speech recognition: {err}"))));
                return;
            }
        };
        let Some(stdout) = child.stdout.take() else {
            let _ = child.kill();
            return;
        };
        self.generation += 1;
        let generation = self.generation;
        let tx = self.tx.clone();
        thread::spawn(move || {
            for line in BufReader::new(stdout).lines() {
                let Ok(line) = line else { break };
                let msg = if line == "READY" {
                    VoiceMsg::Listening
                } else if let Some(level) = line.strip_prefix("LEVEL ") {
                    VoiceMsg::Level(level.trim().parse::<f32>().unwrap_or(0.) / 100.)
                } else if let Some(text) = line.strip_prefix("PART ") {
                    VoiceMsg::Part(text.trim().to_string())
                } else if let Some(text) = line.strip_prefix("TEXT ") {
                    VoiceMsg::Text(text.trim().to_string())
                } else if let Some(err) = line.strip_prefix("ERROR ") {
                    VoiceMsg::Error(err.trim().to_string())
                } else {
                    continue;
                };
                if tx.send((generation, msg)).is_err() {
                    return;
                }
            }
            let _ = tx.send((generation, VoiceMsg::Stopped));
        });
        self.child = Some(child);
    }

    pub fn stop(&mut self) {
        if let Some(mut child) = self.child.take() {
            let _ = child.kill();
            let _ = child.wait();
            // Anything the old child still sends belongs to a past generation.
            self.generation += 1;
        }
    }

    /// Messages since the last call. A child that ended on its own (error, no mic) is cleared.
    pub fn drain(&mut self) -> Vec<VoiceMsg> {
        let current = self.generation;
        let msgs: Vec<VoiceMsg> = self.rx.try_iter().filter(|(g, _)| *g == current).map(|(_, m)| m).collect();
        if msgs.iter().any(|m| matches!(m, VoiceMsg::Error(_) | VoiceMsg::Stopped)) {
            self.stop();
        }
        msgs
    }
}

/// What was said since you pressed the microphone. It stays out of the message box until you stop.
#[derive(Default)]
pub struct Heard {
    pub text: String,
    pub part: String,
    pub levels: std::collections::VecDeque<f32>,
}

/// Bars of the sound picture.
pub const BARS: usize = 48;

impl Heard {
    pub fn level(&mut self, level: f32) {
        self.levels.push_back(level.clamp(0., 1.));
        while self.levels.len() > BARS {
            self.levels.pop_front();
        }
    }

    pub fn phrase(&mut self, text: &str) {
        self.text = append_phrase(&self.text, text);
        self.part.clear();
    }

    /// Everything, with the words that were still being worked out.
    pub fn whole(&self) -> String {
        append_phrase(&self.text, &self.part)
    }
}

impl Drop for Voice {
    fn drop(&mut self) {
        self.stop();
    }
}

/// PowerShell -EncodedCommand: base64 of the script as UTF-16LE.
fn encoded_command(script: &str) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let bytes: Vec<u8> = script.encode_utf16().flat_map(u16::to_le_bytes).collect();
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let n = (chunk[0] as u32) << 16 | (*chunk.get(1).unwrap_or(&0) as u32) << 8 | *chunk.get(2).unwrap_or(&0) as u32;
        for i in 0..4 {
            if i <= chunk.len() {
                out.push(TABLE[(n >> (18 - 6 * i) & 63) as usize] as char);
            } else {
                out.push('=');
            }
        }
    }
    out
}

/// Joins a dictated phrase onto what is already typed, with one space and a capital after a full stop.
pub fn append_phrase(current: &str, phrase: &str) -> String {
    let phrase = phrase.trim();
    if phrase.is_empty() {
        return current.to_string();
    }
    let base = current.trim_end();
    if base.is_empty() {
        return phrase.to_string();
    }
    let mut chars = phrase.chars();
    let phrase = if base.ends_with(['.', '!', '?']) {
        chars.next().map(|c| c.to_uppercase().collect::<String>() + chars.as_str()).unwrap_or_default()
    } else {
        phrase.to_string()
    };
    format!("{base} {phrase}")
}

#[cfg(test)]
mod tests {
    use super::{BARS, Heard, append_phrase, encoded_command};

    #[test]
    fn keeps_the_last_words_when_you_stop_early() {
        let mut heard = Heard::default();
        heard.part = "open the".into();
        heard.phrase("Open the page.");
        heard.part = "then run".into();
        assert_eq!(heard.whole(), "Open the page. Then run");
        (0..100).for_each(|_| heard.level(3.));
        assert_eq!((heard.levels.len(), heard.levels[0]), (BARS, 1.));
    }

    #[test]
    fn encodes_utf16le_base64() {
        // "hi" as UTF-16LE is 68 00 69 00.
        assert_eq!(encoded_command("hi"), "aABpAA==");
    }

    #[test]
    fn appends_with_spacing_and_capitals() {
        assert_eq!(append_phrase("", " hello "), "hello");
        assert_eq!(append_phrase("fix the bug", "in main"), "fix the bug in main");
        assert_eq!(append_phrase("Done.", "next thing"), "Done. Next thing");
        assert_eq!(append_phrase("keep", ""), "keep");
    }
}
