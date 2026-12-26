//! What a job does and uses while it runs: its commands, skills, subagents, tokens and time. Counts from the provider
//! are exact. What streamed in since the last one is guessed from its length and says "about".
use crate::secrets;
use crate::text;
use serde_json::Value;
use std::time::{SystemTime, UNIX_EPOCH};

#[derive(Clone, Copy, PartialEq, Eq, Debug, Default)]
pub enum State {
    #[default]
    Working,
    /// A question is open that only you can answer.
    Waiting,
    Done,
    Stopped,
    Failed,
}

impl State {
    pub fn word(self) -> &'static str {
        match self {
            State::Working => "working",
            State::Waiting => "waiting for you",
            State::Done => "done",
            State::Stopped => "stopped",
            State::Failed => "failed",
        }
    }

    pub fn open(self) -> bool {
        matches!(self, State::Working | State::Waiting)
    }
}

/// Tokens of one agent.
#[derive(Default, Clone, Debug)]
pub struct Tokens {
    pub input: u64,
    pub cached: u64,
    pub output: u64,
    pub estimated: bool,
    /// Letters that arrived since the last count.
    letters: usize,
}

impl Tokens {
    fn hear(&mut self, kind: &str, payload: &Value) {
        match kind {
            "message.assistant.delta" => self.letters += payload["text"].as_str().map_or(0, |text| text.chars().count()),
            "usage.recorded" => {
                let number = |key: &str| payload[key].as_u64().unwrap_or(0);
                self.input += number("inputTokens");
                self.cached += number("cacheReadTokens");
                self.output += number("outputTokens");
                self.estimated |= payload["estimated"].as_bool() == Some(true);
                self.letters = 0;
            }
            _ => {}
        }
    }

    /// About four letters are one token, as in the engine.
    fn live(&self) -> u64 {
        self.letters.div_ceil(4) as u64
    }

    fn add(&mut self, other: &Tokens) {
        self.input += other.input;
        self.cached += other.cached;
        self.output += other.output;
        self.estimated |= other.estimated;
        self.letters += other.letters;
    }

    pub fn total(&self) -> u64 {
        self.input + self.output + self.live()
    }

    pub fn words(&self) -> String {
        if self.total() == 0 {
            return "no token count yet".into();
        }
        let cached = if self.cached > 0 { format!(" ({} from cache)", thousands(self.cached)) } else { String::new() };
        let about = |guessed: bool| if guessed { "about " } else { "" };
        format!("{}{} tokens in{cached}, {}{} out", about(self.estimated), thousands(self.input), about(self.estimated || self.live() > 0), thousands(self.output + self.live()))
    }
}

pub struct Agent {
    pub id: String,
    pub name: String,
    pub task: String,
    pub state: State,
    /// The command it runs, or the last one it ran.
    pub step: String,
    pub steps: usize,
    pub tokens: Tokens,
    began: Option<f64>,
    ended: Option<f64>,
    /// Its open requests.
    asked: Vec<String>,
}

#[derive(Default)]
pub struct Activity {
    began: Option<f64>,
    ended: Option<f64>,
    pub state: State,
    pub skills: Vec<String>,
    pub agents: Vec<Agent>,
    own: Tokens,
    /// Commands that run now: call id and what it is.
    calls: Vec<(String, String)>,
    pub steps: usize,
}

/// "2026-12-26T09:35:03.826Z" in seconds since 1970.
fn seconds_of(ts: &str) -> Option<f64> {
    let (day, clock) = ts.trim_end_matches('Z').split_once('T')?;
    let mut parts = day.splitn(3, '-').map(|part| part.parse::<i64>().ok());
    let (y, m, d) = (parts.next()??, parts.next()??, parts.next()??);
    let mut parts = clock.splitn(3, ':').map(|part| part.parse::<f64>().ok());
    let (hour, min, sec) = (parts.next()??, parts.next()??, parts.next()??);
    // Days since 1970, counting years from March so that the leap day comes last.
    let y = if m <= 2 { y - 1 } else { y };
    let (era, yoe) = (y.div_euclid(400), y.rem_euclid(400));
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1;
    let days = era * 146_097 + yoe * 365 + yoe / 4 - yoe / 100 + doy - 719_468;
    Some(days as f64 * 86_400. + hour * 3600. + min * 60. + sec)
}

pub fn now() -> f64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0., |time| time.as_secs_f64())
}

pub fn thousands(number: u64) -> String {
    let digits = number.to_string();
    let mut out = String::new();
    for (at, digit) in digits.chars().enumerate() {
        if at > 0 && (digits.len() - at) % 3 == 0 {
            out.push(',');
        }
        out.push(digit);
    }
    out
}

pub fn time(seconds: f64) -> String {
    let seconds = seconds.clamp(0., 1e9) as u64;
    match seconds {
        0..60 => format!("{seconds}s"),
        60..3600 => format!("{}m {:02}s", seconds / 60, seconds % 60),
        _ => format!("{}h {:02}m", seconds / 3600, seconds % 3600 / 60),
    }
}

/// One line for a tool call: its name and what it works on, with secrets taken out.
pub fn step_line(name: &str, arguments: &Value) -> String {
    let read = arguments.as_str().and_then(|text| serde_json::from_str::<Value>(text).ok());
    let args = read.as_ref().unwrap_or(arguments);
    let about = ["command", "path", "file_path", "pattern", "query", "url", "subagent", "id", "description"].iter().find_map(|key| args[*key].as_str()).unwrap_or("");
    // Hidden before it is cut, so no first half of a key is left over.
    let plain: String = about.chars().take(4000).map(|ch| if ch.is_control() { ' ' } else { ch }).collect();
    let hidden = secrets::hide(&plain);
    let (about, cut) = text::clip_chars(&hidden, 400);
    // The model chooses the name, so it must not steer the terminal either.
    let name = clean(name);
    format!("{name}  {about}{}", if cut > 0 { "…" } else { "" }).trim_end().to_string()
}

impl Activity {
    pub fn knows(&self, id: &str) -> bool {
        self.agents.iter().any(|agent| agent.id == id)
    }

    /// An event of the chat on screen.
    pub fn hear(&mut self, kind: &str, payload: &Value, ts: &str) {
        let said = |key: &str| payload[key].as_str().unwrap_or("").to_string();
        self.own.hear(kind, payload);
        match kind {
            "message.user" if payload.get("during").is_none() => {
                *self = Activity { began: seconds_of(ts), ..Default::default() };
                for key in ["skills", "always"] {
                    payload[key].as_array().into_iter().flatten().filter_map(Value::as_str).for_each(|name| self.skill(name));
                }
            }
            "tool.requested" => {
                let (name, line) = (said("name"), step_line(&said("name"), &payload["arguments"]));
                if name == "load_skill" {
                    self.skill(line.trim_start_matches("load_skill").trim());
                }
                self.steps += 1;
                self.calls.push((said("id"), line));
            }
            "tool.finished" | "tool.denied" => self.calls.retain(|(id, _)| *id != said("id")),
            "subagent.updated" => {
                let state = match payload["status"].as_str() {
                    Some("done") => State::Done,
                    Some("stopped") => State::Stopped,
                    Some("failed") => State::Failed,
                    _ => State::Working,
                };
                let id = said("id");
                let at = match self.agents.iter().position(|agent| agent.id == id) {
                    Some(at) => at,
                    None if id.is_empty() || self.agents.len() >= 200 => return,
                    None => {
                        self.agents.push(Agent { id, name: clean(&said("name")), task: clean(&said("task")), state, step: String::new(), steps: 0, tokens: Tokens::default(), began: seconds_of(ts), ended: None, asked: Vec::new() });
                        self.agents.len() - 1
                    }
                };
                let agent = &mut self.agents[at];
                agent.state = state;
                if !state.open() {
                    (agent.ended, agent.tokens.letters) = (seconds_of(ts), 0);
                }
            }
            "approval.requested" => {
                let (id, by) = (said("id"), said("sessionId"));
                match self.agents.iter_mut().find(|agent| agent.id == by) {
                    Some(agent) => {
                        agent.asked.push(id);
                        agent.state = State::Waiting;
                    }
                    None => self.state = State::Waiting,
                }
            }
            "approval.decided" => {
                let id = said("id");
                match self.agents.iter_mut().find(|agent| agent.asked.contains(&id)) {
                    Some(agent) => {
                        agent.asked.retain(|asked| *asked != id);
                        if agent.asked.is_empty() && agent.state == State::Waiting {
                            agent.state = State::Working;
                        }
                    }
                    None if self.state == State::Waiting => self.state = State::Working,
                    None => {}
                }
            }
            "agent.settled" => {
                self.state = if payload["aborted"].as_bool() == Some(true) {
                    State::Stopped
                } else if payload["ok"].as_bool() == Some(true) {
                    State::Done
                } else {
                    State::Failed
                };
                (self.ended, self.own.letters) = (seconds_of(ts), 0);
                self.calls.clear();
                // Nothing a job started outlives it.
                for agent in self.agents.iter_mut().filter(|agent| agent.state.open()) {
                    (agent.state, agent.ended) = (State::Stopped, seconds_of(ts));
                }
            }
            _ => {}
        }
    }

    /// An event of a subagent's own chat.
    pub fn hear_agent(&mut self, id: &str, kind: &str, payload: &Value) {
        let Some(agent) = self.agents.iter_mut().find(|agent| agent.id == id) else { return };
        agent.tokens.hear(kind, payload);
        if kind == "tool.requested" {
            agent.steps += 1;
            agent.step = step_line(payload["name"].as_str().unwrap_or("tool"), &payload["arguments"]);
        }
    }

    fn skill(&mut self, name: &str) {
        let name = clean(name);
        if !name.is_empty() && !self.skills.contains(&name) && self.skills.len() < 24 {
            self.skills.push(name);
        }
    }

    /// Everything the job used, its subagents included.
    pub fn tokens(&self) -> Tokens {
        let mut all = self.own.clone();
        self.agents.iter().for_each(|agent| all.add(&agent.tokens));
        all
    }

    pub fn took(&self) -> Option<f64> {
        Some(self.ended.unwrap_or_else(now) - self.began?)
    }

    /// The command that runs now.
    pub fn step(&self) -> Option<&str> {
        self.calls.last().map(|(_, line)| line.as_str())
    }

    pub fn waiting(&self) -> bool {
        self.state == State::Waiting || self.agents.iter().any(|agent| agent.state == State::Waiting)
    }

    /// What the whole job took, for the end of its transcript.
    pub fn summary(&self) -> Option<String> {
        let tokens = self.tokens();
        if tokens.total() == 0 || self.state.open() {
            return None;
        }
        let time = self.took().map(|took| format!(" in {}", time(took))).unwrap_or_default();
        let agents = match self.agents.len() {
            0 => String::new(),
            1 => ", 1 subagent".into(),
            many => format!(", {many} subagents"),
        };
        let steps = match self.steps {
            0 => String::new(),
            1 => ", 1 step".into(),
            many => format!(", {many} steps"),
        };
        let guess = if tokens.estimated { ". Estimated where the provider sent no count" } else { "" };
        Some(format!("{}{time}: {}{steps}{agents}{guess}", self.state.word(), tokens.words()))
    }
}

impl Agent {
    pub fn took(&self) -> Option<f64> {
        Some(self.ended.unwrap_or_else(now) - self.began?)
    }
}

fn clean(text: &str) -> String {
    text.chars().map(|ch| if ch.is_control() { ' ' } else { ch }).collect()
}

/// How strong the dot is at this moment: it fades in and out, and never goes away completely.
pub fn pulse(seconds: f32) -> f32 {
    0.25 + 0.75 * (0.5 - 0.5 * (seconds * std::f32::consts::TAU / 1.6).cos())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn started() -> Activity {
        let mut job = Activity::default();
        job.hear("message.user", &json!({ "text": "go", "skills": ["ponytail"], "always": ["ponytail", "infaix-router"] }), "2026-12-26T23:59:50.000Z");
        job
    }

    #[test]
    fn a_tool_name_cannot_steer_the_terminal() {
        let line = step_line("ls\u{1b}[2J\u{9b}31m", &json!({ "path": "a\u{1b}]0;x\u{7}" }));
        assert!(!line.chars().any(char::is_control), "{line:?}");
    }

    #[test]
    fn counts_say_about_until_they_are_exact() {
        let mut job = started();
        assert_eq!(job.tokens().words(), "no token count yet");
        job.hear("message.assistant.delta", &json!({ "text": "12345678" }), "");
        assert_eq!(job.tokens().words(), "0 tokens in, about 2 out");
        job.hear("usage.recorded", &json!({ "inputTokens": 12000, "cacheReadTokens": 1000, "outputTokens": 30 }), "");
        assert_eq!(job.tokens().words(), "12,000 tokens in (1,000 from cache), 30 out");
        assert_eq!(job.summary(), None, "not while it runs");
        job.hear("agent.settled", &json!({ "ok": true }), "2026-12-27T00:01:00.000Z");
        assert_eq!(job.summary().unwrap(), "done in 1m 10s: 12,000 tokens in (1,000 from cache), 30 out");
        assert_eq!(job.skills, ["ponytail", "infaix-router"]);
    }

    #[test]
    fn subagents_are_told_apart() {
        let mut job = started();
        for (id, name) in [("a", "scout"), ("b", "tester"), ("c", "writer")] {
            job.hear("subagent.updated", &json!({ "id": id, "name": name, "task": "look", "status": "working" }), "2026-12-26T23:59:51.000Z");
        }
        assert!(job.knows("a") && !job.knows("x"));
        job.hear_agent("a", "tool.requested", &json!({ "name": "bash", "arguments": { "command": "TOKEN=abc npm\ntest" } }));
        job.hear_agent("a", "usage.recorded", &json!({ "inputTokens": 100, "outputTokens": 5, "estimated": true }));
        job.hear_agent("x", "usage.recorded", &json!({ "inputTokens": 9 }));
        assert_eq!((job.agents[0].step.as_str(), job.agents[0].steps), ("bash  TOKEN=[hidden] npm test", 1));
        assert_eq!(job.tokens().words(), "about 100 tokens in, about 5 out");
        job.hear("approval.requested", &json!({ "id": "q", "sessionId": "b" }), "");
        assert_eq!((job.agents[1].state, job.state, job.waiting()), (State::Waiting, State::Working, true));
        job.hear("approval.decided", &json!({ "id": "q" }), "");
        assert_eq!((job.agents[1].state, job.waiting()), (State::Working, false));
        job.hear("subagent.updated", &json!({ "id": "a", "status": "done" }), "2026-12-26T23:59:55.000Z");
        job.hear("subagent.updated", &json!({ "id": "b", "status": "failed" }), "2026-12-26T23:59:55.000Z");
        assert_eq!(job.agents[0].took(), Some(4.));
        job.hear("agent.settled", &json!({ "ok": false }), "2026-12-26T23:59:56.000Z");
        assert_eq!(job.agents.iter().map(|agent| agent.state).collect::<Vec<_>>(), [State::Done, State::Failed, State::Stopped]);
        assert!(job.summary().unwrap().starts_with("failed in 6s: about 100"));
        job.hear("message.user", &json!({ "text": "next" }), "");
        assert!(job.agents.is_empty() && job.took().is_none());
    }

    #[test]
    fn small_things() {
        assert_eq!(seconds_of("1970-01-02T00:00:01Z"), Some(86_401.));
        assert_eq!(seconds_of("2024-03-01T00:00:00Z").unwrap() - seconds_of("2024-02-28T00:00:00Z").unwrap(), 2. * 86_400.);
        assert_eq!(seconds_of("soon"), None);
        assert_eq!((time(59.9), time(61.), time(3700.)), ("59s".into(), "1m 01s".into(), "1h 01m".into()));
        assert_eq!((thousands(999), thousands(1_234_567)), ("999".into(), "1,234,567".into()));
        assert!((0..40).map(|at| pulse(at as f32 / 10.)).all(|strength| (0.24..=1.01).contains(&strength)));
        assert_eq!(step_line("task", &json!("{\"subagent\":\"scout\",\"prompt\":\"x\"}")), "task  scout");
    }
}
