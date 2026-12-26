//! What a job uses while it runs: tokens so far, skills, and the time. Counts from the provider are exact; what has
//! streamed in since the last one is guessed from its length and says "about".
use super::*;

#[derive(Default)]
pub(crate) struct Job {
    /// When it began, in seconds since 1970, by the engine's clock. So it is right also for a chat you come back to.
    began: Option<f64>,
    pub took: Option<Duration>,
    pub input: u64,
    pub cached: u64,
    pub output: u64,
    /// The provider sent no count for a part, so InfaixCode worked it out from the text.
    pub estimated: bool,
    /// Letters that arrived since the last count.
    letters: usize,
    /// Its name, and how it came in.
    pub skills: Vec<(String, &'static str)>,
    /// Subagents of this job.
    helpers: Vec<Helper>,
    drawn: Option<Instant>,
}

/// One subagent: what it is, how it goes, and the last command it ran.
#[derive(Default)]
struct Helper {
    id: String,
    name: String,
    task: String,
    /// "working", "waiting", "done", "stopped" or "failed".
    state: &'static str,
    step: String,
    tokens: u64,
    estimated: bool,
    asked: Vec<String>,
}

/// About four letters are one token, as in the engine.
fn guess(letters: usize) -> u64 {
    letters.div_ceil(4) as u64
}

/// "2026-12-26T09:35:03.826Z" in seconds since 1970.
fn seconds_of(ts: &str) -> Option<f64> {
    let (day, clock) = ts.trim_end_matches('Z').split_once('T')?;
    let mut parts = clock.split(':').map(|part| part.parse::<f64>().ok());
    let (h, m, s) = (parts.next()??, parts.next()??, parts.next()??);
    Some(stats_view::number_of(day)? as f64 * 86_400. + h * 3600. + m * 60. + s)
}

fn now() -> f64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0., |time| time.as_secs_f64())
}

fn between(from: f64, to: f64) -> Duration {
    Duration::from_secs_f64((to - from).clamp(0., 1e9))
}

pub(crate) fn time(took: Duration) -> String {
    let secs = took.as_secs();
    if secs < 60 { format!("{secs}s") } else { format!("{}m {}s", secs / 60, secs % 60) }
}

/// How strong each of the three dots is at this moment: they fade in and out one after the other.
pub(crate) fn dots(seconds: f32) -> [f32; 3] {
    [0., 0.2, 0.4].map(|late| 0.25 + 0.75 * (0.5 - 0.5 * ((seconds - late) * std::f32::consts::TAU / 1.4).cos()))
}

impl Job {
    pub fn hear(&mut self, kind: &str, payload: &Value, ts: &str) {
        let list = |key: &str| payload[key].as_array().into_iter().flatten().filter_map(Value::as_str).map(str::to_string).collect::<Vec<_>>();
        match kind {
            "message.user" if payload.get("during").is_none() => {
                *self = Job { began: seconds_of(ts), ..Default::default() };
                list("skills").into_iter().for_each(|name| self.skill(name, "pinned"));
                list("always").into_iter().for_each(|name| self.skill(name, "always on"));
            }
            "message.assistant.delta" => self.letters += payload["text"].as_str().map_or(0, |text| text.chars().count()),
            "usage.recorded" => {
                let number = |key: &str| payload[key].as_u64().unwrap_or(0);
                self.input += number("inputTokens");
                self.cached += number("cacheReadTokens");
                self.output += number("outputTokens");
                self.estimated |= payload["estimated"].as_bool() == Some(true);
                self.letters = 0;
            }
            "tool.requested" => {
                let raw = &payload["arguments"];
                let read = raw.as_str().and_then(|text| serde_json::from_str::<Value>(text).ok());
                let args = read.as_ref().unwrap_or(raw);
                let name = match payload["name"].as_str() {
                    Some("load_skill") => args["id"].as_str(),
                    // Claude Code's own.
                    Some("Skill") => args["skill"].as_str(),
                    _ => None,
                };
                if let Some(name) = name {
                    self.skill(name.to_string(), "loaded");
                }
            }
            "subagent.updated" => {
                let said = |key: &str| payload[key].as_str().unwrap_or("").to_string();
                let state = ["done", "stopped", "failed"].into_iter().find(|state| said("status") == *state).unwrap_or("working");
                let at = self.helpers.iter().position(|helper| helper.id == said("id"));
                match at {
                    Some(at) => self.helpers[at].state = state,
                    None if self.helpers.len() < 200 => self.helpers.push(Helper { id: said("id"), name: said("name"), task: said("task"), state, ..Default::default() }),
                    None => {}
                }
            }
            "approval.requested" => {
                if let Some(helper) = self.helpers.iter_mut().find(|helper| Some(helper.id.as_str()) == payload["sessionId"].as_str()) {
                    helper.asked.push(payload["id"].as_str().unwrap_or("").to_string());
                    helper.state = "waiting";
                }
            }
            "approval.decided" => {
                for helper in &mut self.helpers {
                    helper.asked.retain(|id| Some(id.as_str()) != payload["id"].as_str());
                    if helper.state == "waiting" && helper.asked.is_empty() {
                        helper.state = "working";
                    }
                }
            }
            "agent.settled" => {
                // Nothing a job started outlives it.
                self.helpers.iter_mut().filter(|helper| matches!(helper.state, "working" | "waiting")).for_each(|helper| helper.state = "stopped");
                self.took = self.began.zip(seconds_of(ts)).map(|(from, to)| between(from, to));
                self.letters = 0;
            }
            _ => {}
        }
    }

    /// An event of a subagent's own chat. Its tokens count for the job too.
    pub fn hear_helper(&mut self, id: &str, kind: &str, payload: &Value) {
        let Some(helper) = self.helpers.iter_mut().find(|helper| helper.id == id) else { return };
        match kind {
            "tool.requested" => helper.step = format!("{} {}", payload["name"].as_str().unwrap_or("tool"), brief_args(&payload["arguments"])),
            "usage.recorded" => {
                let number = |key: &str| payload[key].as_u64().unwrap_or(0);
                let guessed = payload["estimated"].as_bool() == Some(true);
                helper.tokens += number("inputTokens") + number("outputTokens");
                helper.estimated |= guessed;
                self.input += number("inputTokens");
                self.cached += number("cacheReadTokens");
                self.output += number("outputTokens");
                self.estimated |= guessed;
            }
            _ => {}
        }
    }

    fn skill(&mut self, name: String, how: &'static str) {
        if !self.skills.iter().any(|(known, _)| *known == name) && self.skills.len() < 24 {
            self.skills.push((name, how));
        }
    }

    pub fn tokens(&self) -> u64 {
        self.input + self.output + guess(self.letters)
    }

    /// "12,340 tokens in, 820 out". Says "about" while a part is guessed.
    pub fn words(&self) -> String {
        let live = guess(self.letters);
        if self.tokens() == 0 {
            return "No token count yet".into();
        }
        let about = if live > 0 || self.estimated { "about " } else { "" };
        let cached = if self.cached > 0 { format!(" ({} from cache)", activity::thousands(self.cached)) } else { String::new() };
        format!("{} tokens in{cached}, {about}{} out", if self.estimated { format!("about {}", activity::thousands(self.input)) } else { activity::thousands(self.input) }, activity::thousands(self.output + live))
    }
}

impl Shell {
    /// The dots need no more than some twelve pictures a second.
    pub(crate) fn tick_working(&mut self) -> bool {
        if !self.busy() || self.reduced && self.job.drawn.is_some_and(|at| at.elapsed() < Duration::from_secs(1)) || self.job.drawn.is_some_and(|at| at.elapsed() < Duration::from_millis(80)) {
            return false;
        }
        self.job.drawn = Some(Instant::now());
        true
    }

    fn skill_chips(&self, t: &Theme) -> gpui::Div {
        let mut row = div().flex().flex_wrap().items_center().gap(px(4.));
        for (name, how) in &self.job.skills {
            row = row.child(div().id(SharedString::from(format!("job-skill-{name}"))).tooltip(tip(t, format!("{name}: {how}"))).child(widgets::tag(t, name.rsplit(':').next().unwrap_or(name).to_string(), if *how == "always on" { t.muted } else { t.accent })));
        }
        row
    }

    fn helper_rows(&self, t: &Theme) -> gpui::Div {
        let mut rows = div().flex().flex_col().gap(px(4.)).text_size(px(12.)).text_color(t.muted);
        let mut order: Vec<&Helper> = self.job.helpers.iter().collect();
        order.sort_by_key(|helper| !matches!(helper.state, "working" | "waiting"));
        for helper in order.iter().take(5) {
            let (sign, color) = match helper.state {
                "working" => ("●", alpha(t.text, if self.reduced { 1. } else { dots(self.clock.elapsed().as_secs_f32())[0] })),
                "waiting" => ("?", t.accent),
                "done" => ("✓", t.ok),
                "failed" => ("×", t.danger),
                _ => ("■", t.muted),
            };
            let word = if helper.state == "waiting" { "waiting for you" } else { helper.state };
            let tokens = if helper.tokens > 0 { format!("{}{} tokens", if helper.estimated { "about " } else { "" }, activity::thousands(helper.tokens)) } else { String::new() };
            rows = rows.child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(8.))
                    .child(div().w(px(10.)).flex_none().text_color(color).child(sign))
                    .child(div().flex_none().text_color(t.text).child(helper.name.clone()))
                    .child(div().flex_none().child(word))
                    .child(div().flex_1().min_w_0().truncate().child(if helper.step.is_empty() { helper.task.clone() } else { helper.step.clone() }))
                    .child(div().flex_none().child(tokens)),
            );
        }
        let more = order.len().saturating_sub(5);
        rows.when(more > 0, |el| el.child(format!("and {more} more subagents")))
    }

    /// Under the conversation: what goes on now, or what the last job took.
    pub(crate) fn working_view(&self, t: &Theme) -> Option<AnyElement> {
        let quiet = || div().text_size(px(12.)).text_color(t.muted);
        let job = &self.job;
        if !self.busy() {
            if job.tokens() == 0 {
                return None;
            }
            let time = job.took.map(|took| format!(", {}", time(took))).unwrap_or_default();
            return Some(quiet().flex().flex_col().gap(px(4.)).child(format!("Used {}{time}{}", job.words(), if job.estimated { ". Estimated: the provider sent no count" } else { "" })).when(!job.skills.is_empty(), |el| el.child(self.skill_chips(t))).when(!job.helpers.is_empty(), |el| el.child(self.helper_rows(t))).into_any_element());
        }
        let word = if self.stopping {
            "Stopping"
        } else if self.approval.is_some() {
            "Waiting for your answer"
        } else if self.live {
            "Writing"
        } else {
            "Working"
        };
        let still = self.reduced || self.approval.is_some();
        let seconds = self.clock.elapsed().as_secs_f32();
        let light = if still { [0.6; 3] } else { dots(seconds) };
        let signs = div().flex().items_center().gap(px(4.)).children(light.map(|strength| div().size(px(6.)).rounded_full().bg(alpha(t.accent, strength))));
        let time = job.began.map(|from| time(between(from, now())));
        Some(
            div()
                .id("working")
                .role(gpui::Role::Status)
                .aria_label(word)
                .flex()
                .flex_col()
                .gap(px(6.))
                .child(quiet().flex().flex_wrap().items_center().gap(px(8.)).child(signs).child(div().text_color(t.text).child(word)).children(time).child(job.words()))
                .when(!job.skills.is_empty(), |el| el.child(quiet().flex().items_center().gap(px(6.)).child(div().flex_none().child("Skills")).child(self.skill_chips(t))))
                .when(!job.helpers.is_empty(), |el| el.child(self.helper_rows(t)))
                .into_any_element(),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn counts_are_exact_when_they_arrive_and_about_before() {
        let mut job = Job::default();
        job.hear("message.user", &json!({ "skills": ["ponytail"], "always": ["infaix-router", "ponytail"] }), "");
        assert_eq!(job.words(), "No token count yet");
        job.hear("message.assistant.delta", &json!({ "text": "12345678" }), "");
        assert_eq!(job.words(), "0 tokens in, about 2 out");
        job.hear("usage.recorded", &json!({ "inputTokens": 1200, "cacheReadTokens": 1000, "outputTokens": 30 }), "");
        assert_eq!(job.words(), "1,200 tokens in (1,000 from cache), 30 out");
        job.hear("message.user", &json!({ "during": "x", "text": "more" }), "");
        job.hear("usage.recorded", &json!({ "inputTokens": 800, "outputTokens": 0, "estimated": true }), "");
        assert_eq!((job.tokens(), job.estimated), (2030, true));
        job.hear("tool.requested", &json!({ "name": "load_skill", "arguments": "{\"id\":\"testing\"}" }), "");
        job.hear("subagent.updated", &json!({ "id": "a", "name": "scout", "status": "working" }), "");
        job.hear_helper("a", "usage.recorded", &json!({ "inputTokens": 60, "outputTokens": 10 }));
        job.hear_helper("a", "tool.requested", &json!({ "name": "bash", "arguments": { "command": "x --token abc123" } }));
        job.hear_helper("other", "usage.recorded", &json!({ "inputTokens": 9 }));
        assert_eq!((job.tokens(), job.helpers[0].tokens, job.helpers[0].step.as_str()), (2100, 70, "bash x --token [hidden]"));
        job.hear("approval.requested", &json!({ "id": "q", "sessionId": "a" }), "");
        assert_eq!(job.helpers[0].state, "waiting");
        job.hear("approval.decided", &json!({ "id": "q" }), "");
        assert_eq!(job.helpers[0].state, "working");
        job.hear("tool.requested", &json!({ "name": "Skill", "arguments": { "skill": "a:b" } }), "");
        assert_eq!(job.skills.iter().map(|(name, _)| name.as_str()).collect::<Vec<_>>(), ["ponytail", "infaix-router", "testing", "a:b"]);
        job.hear("message.user", &json!({ "text": "next" }), "2026-12-26T23:59:58.500Z");
        assert_eq!((job.tokens(), job.skills.len()), (0, 0));
        job.hear("agent.settled", &json!({ "ok": true }), "2026-12-27T00:01:00.500Z");
        assert_eq!(job.took, Some(Duration::from_secs(62)));
        assert_eq!((seconds_of("1970-01-02T00:00:01Z"), seconds_of("soon")), (Some(86_401.), None));
    }

    #[test]
    fn the_dots_take_turns_and_never_vanish() {
        for step in 0..60 {
            assert!(dots(step as f32 / 20.).iter().all(|light| (0.24..=1.01).contains(light)));
        }
        assert!(dots(0.7)[0] > dots(0.7)[2]);
        assert_eq!((time(Duration::from_secs(9)), time(Duration::from_secs(125))), ("9s".into(), "2m 5s".into()));
    }
}
