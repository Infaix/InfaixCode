//! Voice input, always on this computer. Two ways: a speech model (see speech.rs), which is accurate, and the recognizer
//! that comes with Windows, which is there without a download and gets many words wrong.
use crate::prefs::Prefs;
use serde_json::{Value, json};
use std::io::{BufRead, BufReader, Write};
use std::path::Path;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::mpsc::{self, Receiver, Sender};
use std::thread;
use std::time::{Duration, Instant};

#[derive(Debug, PartialEq)]
pub enum VoiceMsg {
    Listening,
    /// How loud it is, 0 to 1.
    Level(f32),
    /// What the last words sound like so far. It still changes.
    Part(String),
    Text(String),
    /// You stopped, and the last words are being worked out.
    Finishing,
    /// The end. With the whole text when it was heard once more in one go.
    Done(Option<String>),
    /// Which part of the computer does the work.
    Place(String),
    Microphones(Vec<String>),
    Error(String),
}

#[derive(Clone, PartialEq, Debug)]
pub enum Source {
    Windows(String),
    Model { engine: String, path: String, title: String, language: String, microphone: String, words: Vec<String>, processor: bool },
}

impl Source {
    /// What the settings ask for, if it is there.
    pub fn from(prefs: &Prefs) -> Option<Source> {
        let there = |path: &str| !path.is_empty() && Path::new(path).exists();
        if prefs.voice_model != WINDOWS && there(&prefs.voice_engine) && there(&prefs.voice_path) {
            return Some(Source::Model {
                engine: prefs.voice_engine.clone(),
                path: prefs.voice_path.clone(),
                title: prefs.voice_title.clone(),
                language: prefs.voice_speech.clone(),
                microphone: prefs.microphone.clone(),
                words: prefs.voice_words.clone(),
                processor: prefs.voice_processor,
            });
        }
        cfg!(windows).then(|| Source::Windows(prefs.voice_lang.clone()))
    }

    pub fn title(&self) -> &str {
        match self {
            Source::Windows(_) => "Basic Windows recognizer",
            Source::Model { title, .. } => title,
        }
    }
}

/// Windows has a recognizer of its own.
pub const HERE: bool = cfg!(windows);

/// The choice of the recognizer that comes with Windows.
pub const WINDOWS: &str = "windows";

#[derive(Clone, Copy, PartialEq)]
enum Doing {
    Nothing,
    Listening,
    Finishing,
}

pub struct Voice {
    child: Option<(Child, Option<ChildStdin>)>,
    doing: Doing,
    since: Instant,
    /// Each child's messages carry its generation, so a stopped child's late lines are ignored.
    generation: u64,
    rx: Receiver<(u64, VoiceMsg)>,
    tx: Sender<(u64, VoiceMsg)>,
}

/// The model stays in memory this long, so the next recording starts at once.
const KEEP: Duration = Duration::from_secs(300);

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

/// Languages to name for models that do not find it out by themselves.
pub const SPEECH: [(&str, &str); 12] = [
    ("auto", "Find it out"), ("en", "English"), ("fr", "French"), ("de", "German"), ("es", "Spanish"), ("it", "Italian"), ("pt", "Portuguese"), ("nl", "Dutch"), ("pl", "Polish"), ("tr", "Turkish"), ("ja", "Japanese"), ("zh", "Chinese"),
];

fn message(line: &str) -> Option<VoiceMsg> {
    if let Some(level) = line.strip_prefix("LEVEL ") {
        return Some(VoiceMsg::Level(level.trim().parse::<f32>().unwrap_or(0.) / 100.));
    }
    if let Some(text) = line.strip_prefix("PART ") {
        return Some(VoiceMsg::Part(text.trim().to_string()));
    }
    if let Some(text) = line.strip_prefix("TEXT ") {
        return Some(VoiceMsg::Text(text.trim().to_string()));
    }
    if let Some(err) = line.strip_prefix("ERROR ") {
        return Some(VoiceMsg::Error(err.trim().to_string()));
    }
    if line == "READY" {
        return Some(VoiceMsg::Listening);
    }
    let said: Value = serde_json::from_str(line).ok()?;
    let text = |key: &str| said[key].as_str().map(str::to_string);
    if let Some(level) = said["level"].as_f64() {
        return Some(VoiceMsg::Level(level as f32));
    }
    if let Some(names) = said["microphones"].as_array() {
        return Some(VoiceMsg::Microphones(names.iter().filter_map(|name| name.as_str().map(str::to_string)).collect()));
    }
    None.or_else(|| text("part").map(VoiceMsg::Part))
        .or_else(|| text("text").map(VoiceMsg::Text))
        .or_else(|| text("done").map(|text| VoiceMsg::Done(Some(text))))
        .or_else(|| text("place").map(VoiceMsg::Place))
        .or_else(|| text("error").map(VoiceMsg::Error))
        .or_else(|| said["listening"].as_bool().map(|_| VoiceMsg::Listening))
        .or_else(|| said["finishing"].as_bool().map(|_| VoiceMsg::Finishing))
}

impl Voice {
    pub fn new() -> Self {
        let (tx, rx) = mpsc::channel();
        Self { child: None, doing: Doing::Nothing, since: Instant::now(), generation: 0, rx, tx }
    }

    pub fn listening(&self) -> bool {
        self.doing == Doing::Listening
    }

    pub fn busy(&self) -> bool {
        self.doing != Doing::Nothing
    }

    fn fail(&mut self, why: String) {
        let _ = self.tx.send((self.generation, VoiceMsg::Error(why)));
    }

    pub fn start(&mut self, source: &Source) {
        if self.busy() {
            return;
        }
        match source {
            Source::Windows(lang) => {
                let lang = if LANGS.iter().any(|(code, _)| code == lang) { lang } else { "en-US" };
                let mut command = Command::new("powershell.exe");
                command
                    // -Command - does not run multi-line blocks from stdin, so the script goes as -EncodedCommand.
                    .args(["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", &encoded_command(SCRIPT)])
                    .env("INFAIX_VOICE_LANG", lang)
                    .stdin(Stdio::null());
                self.end();
                if !self.spawn(command) {
                    return;
                }
            }
            Source::Model { engine, path, language, microphone, words, processor, .. } => {
                let ask = json!({
                    "do": "listen", "engine": engine, "model": path, "language": language, "microphone": microphone, "words": words, "processor": processor,
                    // For tests: a recording in place of the microphone.
                    "file": std::env::var("INFAIX_VOICE_FILE").unwrap_or_default(),
                });
                if !self.ask(&ask) {
                    return;
                }
            }
        }
        self.doing = Doing::Listening;
        self.since = Instant::now();
    }

    /// The names of the microphones come back as a message.
    pub fn find_microphones(&mut self) {
        if !self.busy() {
            self.ask(&json!({ "do": "microphones" }));
            self.since = Instant::now();
        }
    }

    /// Tells the helper, and starts it first when it does not run.
    fn ask(&mut self, ask: &Value) -> bool {
        let alive = self.child.as_mut().is_some_and(|(child, input)| input.is_some() && matches!(child.try_wait(), Ok(None)));
        if !alive {
            self.end();
            let program = match std::env::current_exe() {
                Ok(program) => program,
                Err(err) => {
                    self.fail(format!("the speech helper was not found: {err}"));
                    return false;
                }
            };
            let mut command = Command::new(program);
            command.arg("--voice-helper").stdin(Stdio::piped());
            if !self.spawn(command) {
                return false;
            }
        }
        let sent = self.child.as_mut().and_then(|(_, input)| input.as_mut()).is_some_and(|input| writeln!(input, "{ask}").and_then(|_| input.flush()).is_ok());
        if !sent {
            self.end();
            self.fail("the speech helper stopped".into());
        }
        sent
    }

    fn spawn(&mut self, mut command: Command) -> bool {
        for name in crate::term::PRIVATE_ENV {
            command.env_remove(name);
        }
        command.stdout(Stdio::piped()).stderr(Stdio::null());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
        }
        let mut child = match command.spawn() {
            Ok(child) => child,
            Err(err) => {
                self.fail(format!("could not start speech recognition: {err}"));
                return false;
            }
        };
        let Some(stdout) = child.stdout.take() else {
            let _ = child.kill();
            return false;
        };
        self.generation += 1;
        let generation = self.generation;
        let tx = self.tx.clone();
        thread::spawn(move || {
            for line in BufReader::new(stdout).lines() {
                let Ok(line) = line else { break };
                if let Some(msg) = message(&line) && tx.send((generation, msg)).is_err() {
                    return;
                }
            }
            let _ = tx.send((generation, VoiceMsg::Error("speech recognition ended by itself".into())));
        });
        let input = child.stdin.take();
        self.child = Some((child, input));
        true
    }

    /// Ends the recording. A model still works out the last words; the text comes with `Done`.
    pub fn stop(&mut self) {
        if self.doing != Doing::Listening {
            return;
        }
        if self.child.as_ref().is_some_and(|(_, input)| input.is_some()) && self.ask(&json!({ "do": "stop" })) {
            self.doing = Doing::Finishing;
            self.since = Instant::now();
            return;
        }
        self.end();
        let _ = self.tx.send((self.generation, VoiceMsg::Done(None)));
    }

    pub fn cancel(&mut self) {
        if self.busy() {
            self.end();
        }
    }

    fn end(&mut self) {
        self.doing = Doing::Nothing;
        if let Some((mut child, _)) = self.child.take() {
            let _ = child.kill();
            let _ = child.wait();
            // Anything the old child still sends belongs to a past generation.
            self.generation += 1;
        }
    }

    /// Messages since the last call. A child that ended on its own (error, no mic) is cleared.
    pub fn drain(&mut self) -> Vec<VoiceMsg> {
        let current = self.generation;
        let mut msgs: Vec<VoiceMsg> = self.rx.try_iter().filter(|(g, _)| *g == current).map(|(_, m)| m).collect();
        let wait = if self.doing == Doing::Finishing { Duration::from_secs(90) } else { KEEP };
        if msgs.iter().any(|m| matches!(m, VoiceMsg::Error(_))) {
            // One that only looked for microphones may end in peace.
            if !self.busy() {
                msgs.retain(|m| !matches!(m, VoiceMsg::Error(_)));
            }
            self.end();
        } else if msgs.iter().any(|m| matches!(m, VoiceMsg::Done(_))) {
            self.doing = Doing::Nothing;
            self.since = Instant::now();
        } else if self.child.is_some() && self.doing != Doing::Listening && self.since.elapsed() > wait {
            if self.doing == Doing::Finishing {
                msgs.push(VoiceMsg::Error("the speech model did not answer".into()));
            }
            self.end();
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
        self.end();
    }
}

/// PowerShell -EncodedCommand: base64 of the script as UTF-16LE.
fn encoded_command(script: &str) -> String {
    base64(&script.encode_utf16().flat_map(u16::to_le_bytes).collect::<Vec<u8>>())
}

pub(crate) fn base64(bytes: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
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
    use super::{BARS, Heard, VoiceMsg, append_phrase, encoded_command, message};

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
    fn reads_both_kinds_of_lines() {
        assert_eq!(message("PART open the"), Some(VoiceMsg::Part("open the".into())));
        assert_eq!(message(r#"{"done":"Open the page."}"#), Some(VoiceMsg::Done(Some("Open the page.".into()))));
        assert_eq!(message(r#"{"level":0.5}"#), Some(VoiceMsg::Level(0.5)));
        assert_eq!(message(r#"{"listening":true}"#), Some(VoiceMsg::Listening));
        assert_eq!(message("a driver talks"), None);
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
