//! Activity: what the agent did in this session, step by step, with times, cost and who allowed it.
//! It shares the bottom pane of the Dev tab with the terminal. Each of your messages can be gone back to.
use super::*;
use serde::Deserialize;
use serde_json::json;
use widgets::{control, radio};

#[derive(Deserialize, Clone, Default)]
#[serde(rename_all = "camelCase", default)]
pub(crate) struct Step {
    id: String,
    kind: String,
    title: String,
    detail: String,
    at: String,
    ms: Option<u64>,
    state: String,
    input: Option<String>,
    output: Option<String>,
    input_tokens: Option<u64>,
    output_tokens: Option<u64>,
    cost_usd: Option<f64>,
    estimated: bool,
}

#[derive(Deserialize, Clone, Default)]
#[serde(rename_all = "camelCase", default)]
struct Totals {
    tools: u64,
    failed: u64,
    approvals: u64,
    model_calls: u64,
    input_tokens: u64,
    output_tokens: u64,
    cost_usd: f64,
}

#[derive(Deserialize, Clone, Default)]
#[serde(default)]
struct Trace {
    rows: Vec<Step>,
    dropped: u64,
    totals: Totals,
}

#[derive(Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
struct Checkpoint {
    id: String,
    event_id: String,
    files: u64,
    bash_side_effects: bool,
}

#[derive(Clone, Copy, PartialEq, Eq, Default)]
enum Only {
    #[default]
    All,
    Tools,
    Asked,
    Failed,
}

const FILTERS: [(Only, &str); 4] = [(Only::All, "All"), (Only::Tools, "Tools"), (Only::Asked, "Approvals"), (Only::Failed, "Problems")];

impl Only {
    fn keeps(self, step: &Step) -> bool {
        match self {
            Only::All => true,
            Only::Tools => step.kind == "tool",
            Only::Asked => step.kind == "approval",
            Only::Failed => matches!(step.state.as_str(), "failed" | "denied" | "stopped"),
        }
    }
}

#[derive(Default)]
pub(crate) struct Activity {
    trace: Option<Trace>,
    checkpoints: Vec<Checkpoint>,
    /// The session the trace belongs to.
    of: Option<String>,
    pub(crate) loading: bool,
    pub stale: bool,
    only: Only,
    picked: Option<String>,
    back_to: Option<Checkpoint>,
}

/// Short words for a duration.
/// Enough of an output to see what went wrong: its end, where the error usually is.
pub(crate) fn last_part(text: &str) -> String {
    const MOST: usize = 1500;
    let skip = text.chars().count().saturating_sub(MOST);
    let text = text.chars().skip(skip).collect::<String>().trim().to_string();
    if skip == 0 { text } else { format!("...{text}") }
}

fn took(ms: u64) -> String {
    match ms {
        0..=999 => format!("{ms} ms"),
        1000..=59_999 => format!("{:.1} s", ms as f64 / 1000.),
        _ => format!("{} min {} s", ms / 60_000, ms % 60_000 / 1000),
    }
}

fn state_words(step: &Step) -> &'static str {
    match (step.kind.as_str(), step.state.as_str()) {
        ("approval", "ok") => "allowed",
        (_, "ok") => "done",
        (_, "failed") => "failed",
        (_, "denied") => "denied",
        (_, "waiting") => "running",
        ("approval", "stopped") => "not answered",
        (_, "stopped") => "stopped",
        _ => "",
    }
}

impl Shell {
    pub(crate) fn show_activity(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.toggle_view(crate::docks::View::Activity, window, cx);
    }

    /// Keeps the list current while it is on screen: one request at a time, and another when something happened since.
    pub(crate) fn refresh_activity(&mut self) {
        if self.activity.of != self.session {
            self.activity = Activity { only: self.activity.only, of: self.session.clone(), stale: true, ..Default::default() };
        }
        let Some(session) = self.session.clone() else { return };
        // Without an engine nothing can be sent, so the change stays marked until it can be.
        if self.activity.loading || !matches!(self.engine, Engine::Ready) || !std::mem::take(&mut self.activity.stale) {
            return;
        }
        self.activity.loading = true;
        self.load_errors.remove("trace");
        self.send_cmd(Cmd::Api { method: "GET", path: format!("/v1/sessions/{session}/checkpoints"), body: Value::Null, what: "checkpoints" });
        self.send_cmd(Cmd::Api { method: "GET", path: format!("/v1/sessions/{session}/trace"), body: Value::Null, what: "trace" });
    }

    pub(crate) fn activity_failed(&mut self) {
        self.activity.loading = false;
    }

    pub(crate) fn activity_answer(&mut self, what: &str, body: Value) {
        match what {
            "trace" => {
                self.activity.loading = false;
                // An answer for the session you left is fetched again for the one you are in.
                if self.activity.of == self.session {
                    // An answer that cannot be read must say so, or the list stays on "Loading" for good.
                    match serde_json::from_value(body) {
                        Ok(trace) => {
                            self.activity.trace = Some(trace);
                            self.load_errors.remove("trace");
                        }
                        Err(err) => {
                            self.activity.trace = None;
                            self.load_errors.insert("trace", format!("Could not read the activity: {err}"));
                        }
                    }
                }
            }
            "checkpoints" => self.activity.checkpoints = serde_json::from_value(body).unwrap_or_default(),
            _ => {
                let count = |key: &str| body[key].as_array().map_or(0, Vec::len);
                let done = match count("restored") + count("deleted") {
                    0 => "Went back".to_string(),
                    1 => "Went back. One file changed".into(),
                    n => format!("Went back. {n} files changed"),
                };
                self.toast(done, Tone::Ok);
                if let Some(note) = body["note"].as_str() {
                    self.toast(note.to_string(), Tone::Info);
                }
                if let Some(session) = self.session.clone() {
                    self.transcripts.remove(&session);
                    self.clear_transcript();
                    self.refreshing = true;
                    self.send_cmd(Cmd::Transcript { session, ahead: false });
                }
                self.activity.stale = true;
            }
        }
    }

    pub(crate) fn activity_pane(&self, t: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let act = &self.activity;
        let totals = act.trace.as_ref().map(|trace| trace.totals.clone()).unwrap_or_default();
        let last = act.trace.as_ref().and_then(|trace| trace.rows.last()).cloned();
        let cut_short = last.is_some_and(|step| step.kind == "end" && step.state != "ok") && !self.busy();
        let sum = format!(
            "{}, {} tools, {} failed, {} approvals, {} model calls, {} in, {} out",
            steps::money(totals.cost_usd), totals.tools, totals.failed, totals.approvals, totals.model_calls, thousands(totals.input_tokens), thousands(totals.output_tokens)
        );
        let mut filters = div().id("activity-filter").flex().gap(px(4.)).role(gpui::Role::RadioGroup).aria_label("Show");
        for (only, name) in FILTERS {
            filters = filters.child(radio(t, SharedString::from(format!("only-{name}")), name, act.only == only).text_size(px(12.)).on_click(cx.listener(move |this, _, _, cx| {
                this.activity.only = only;
                cx.notify();
            })));
        }
        let head = div()
            .flex()
            .items_center()
            .gap(px(12.))
            .px(px(14.))
            .py(px(5.))
            .child(filters)
            .child(div().flex_1().min_w_0().truncate().text_size(px(12.)).text_color(t.muted).when(act.trace.is_some(), |el| el.child(sum)))
            .when(cut_short, |el| {
                el.child(
                    ghost(t, "activity-continue", "Continue")
                        .px(px(8.))
                        .py(px(2.))
                        .text_size(px(12.))
                        .tooltip(tip(t, "The last turn did not finish. This asks the agent to go on from there"))
                        .on_click(cx.listener(|this, _, _, cx| {
                            this.send_text("Continue from where you stopped.".into(), cx);
                            cx.notify();
                        })),
                )
            });
        let body = if self.session.is_none() {
            quiet(t, "Open or start a session to see what its agent does.")
        } else if let Some(trace) = &act.trace {
            let rows: Vec<&Step> = trace.rows.iter().filter(|step| act.only.keeps(step)).collect();
            if rows.is_empty() {
                quiet(t, if trace.rows.is_empty() { "Nothing has run in this session yet." } else { "Nothing of this kind in this session." })
            } else {
                let picked = act.picked.as_ref().and_then(|id| trace.rows.iter().find(|step| &step.id == id));
                let mut list = div().id("activity-list").role(gpui::Role::List).aria_label("What the agent did").flex_1().min_w_0().h_full().overflow_y_scroll().pb(px(8.));
                if trace.dropped > 0 {
                    list = list.child(div().px(px(14.)).py(px(4.)).text_size(px(12.)).text_color(t.muted).child(format!("{} older steps are not listed.", trace.dropped)));
                }
                // Newest first: what just happened is what you look for.
                for step in rows.iter().rev() {
                    list = list.child(self.step_row(t, step, cx));
                }
                div()
                    .flex_1()
                    .min_h_0()
                    .flex()
                    .child(list)
                    .when_some(picked, |el, step| el.child(div().w(px(1.)).h_full().bg(t.line)).child(self.step_detail(t, step, cx)))
                    .into_any_element()
            }
        } else {
            div().p(px(14.)).child(self.load_state(t, "trace", "Loading activity.", cx)).into_any_element()
        };
        div().size_full().flex_none().flex().flex_col().bg(t.panel).child(head).child(body).into_any_element()
    }

    fn step_row(&self, t: &Theme, step: &Step, cx: &mut Context<Self>) -> AnyElement {
        let on = self.activity.picked.as_deref() == Some(step.id.as_str());
        let color = match step.state.as_str() {
            "ok" => t.ok,
            "failed" | "denied" => t.danger,
            "waiting" => t.accent,
            _ => t.muted,
        };
        let title = match step.kind.as_str() {
            "approval" => format!("Asked: {}", step.title),
            "model" => format!("Model: {}", step.title),
            _ => step.title.clone(),
        };
        let detail = match (step.input_tokens, step.output_tokens) {
            (Some(input), Some(output)) => {
                let about = if step.estimated { "about " } else { "" };
                format!("{about}{} in, {} out, ${:.4}  {}", thousands(input), thousands(output), step.cost_usd.unwrap_or(0.), step.detail)
            }
            _ => step.detail.clone(),
        };
        let point = (step.kind == "you").then(|| self.activity.checkpoints.iter().find(|point| point.event_id == step.id).cloned()).flatten();
        let (id, hover) = (step.id.clone(), t.panel_2);
        let words = state_words(step);
        div()
            .flex()
            .items_center()
            .gap(px(4.))
            .pr(px(14.))
            .when(step.kind == "you", |el| el.border_t_1().border_color(t.line))
            .child(
                control(t, SharedString::from(format!("step-{}", step.id)), format!("{title}. {detail}. {words}"))
                    .flex_1()
                    .min_w_0()
                    .flex()
                    .items_center()
                    .gap(px(10.))
                    .px(px(14.))
                    .py(px(4.))
                    .text_size(px(12.))
                    .when(on, |el| el.bg(t.panel_2))
                    .hover(move |style| style.bg(hover))
                    .child(div().size(px(6.)).flex_none().rounded_full().bg(color))
                    .child(div().w(px(170.)).flex_none().truncate().when(step.kind == "you", |el| el.font_weight(FontWeight::SEMIBOLD)).child(title))
                    .child(div().flex_1().min_w_0().truncate().text_color(t.muted).font_family(if step.kind == "tool" || step.kind == "approval" { MONO } else { widgets::UI }).child(detail))
                    .child(div().w(px(76.)).flex_none().text_color(color).child(words))
                    .child(div().w(px(76.)).flex_none().text_right().font_family(MONO).text_color(t.muted).child(step.ms.map(took).unwrap_or_default()))
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.activity.picked = (this.activity.picked.as_ref() != Some(&id)).then(|| id.clone());
                        cx.notify();
                    })),
            )
            .when_some(point, |el, point| {
                el.child(
                    ghost(t, SharedString::from(format!("back-{}", step.id)), "Go back to here")
                        .px(px(8.))
                        .py(px(1.))
                        .text_size(px(12.))
                        .tooltip(tip(t, "Undo what came after this message"))
                        .on_click(cx.listener(move |this, _, _, cx| {
                            if this.busy() {
                                this.toast("Stop the running turn first", Tone::Info);
                            } else {
                                this.activity.back_to = Some(point.clone());
                                this.sheet_opened();
                            }
                            cx.notify();
                        })),
                )
            })
            .into_any_element()
    }

    fn step_detail(&self, t: &Theme, step: &Step, cx: &mut Context<Self>) -> AnyElement {
        let part = |name: &'static str, id: &'static str, text: &str, cx: &mut Context<Self>| {
            let copy = text.to_string();
            div()
                .flex()
                .flex_col()
                .gap(px(4.))
                .child(
                    div().flex().items_center().justify_between().child(label(t, name)).child(ghost(t, id, "Copy").px(px(6.)).py(px(0.)).text_size(px(12.)).on_click(cx.listener(move |this, _, _, cx| {
                        cx.write_to_clipboard(gpui::ClipboardItem::new_string(copy.clone()));
                        this.toast("Copied", Tone::Ok);
                        cx.notify();
                    }))),
                )
                .child(div().p(px(8.)).rounded(px(widgets::R_SMALL)).bg(t.code).font_family(MONO).text_size(px(12.)).child(text.chars().take(8000).collect::<String>()))
        };
        // "2026-12-22T11:17:32.921Z" is UTC, and says so.
        let when = step.at.get(..19).map(|at| format!("{} UTC", at.replace('T', " "))).unwrap_or_default();
        let input = step.input.as_deref().filter(|text| !text.is_empty() && *text != "{}");
        let output = step.output.as_deref().filter(|text| !text.is_empty());
        div()
            .id("step-detail")
            .w(relative(0.45))
            .flex_none()
            .h_full()
            .overflow_y_scroll()
            .px(px(14.))
            .pb(px(10.))
            .flex()
            .flex_col()
            .gap(px(10.))
            .child(div().font_weight(FontWeight::SEMIBOLD).child(step.title.clone()))
            .child(div().text_size(px(12.)).text_color(t.muted).child(when))
            .children(match step.state.as_str() {
                "failed" | "denied" => {
                    let words = format!("This step went wrong: {} {}\n{}\nFind out why, and fix it.", step.title, step.detail, last_part(step.output.as_deref().unwrap_or("")));
                    Some(ghost(t, "step-fix", "Ask the agent to fix it").text_size(px(12.)).tooltip(tip(t, "Puts what went wrong into the message box")).on_click(cx.listener(move |this, _, window, cx| this.tell_agent(&words, window, cx))))
                }
                "waiting" => Some(ghost(t, "step-answer", "Answer it").text_size(px(12.)).tooltip(tip(t, "Shows the whole request, with Allow and Deny")).on_click(cx.listener(|this, _, window, cx| this.show_view(View::Agent, window, cx)))),
                _ => None,
            })
            .when(input.is_none() && !step.detail.is_empty(), |el| el.child(div().text_size(px(13.)).child(step.detail.clone())))
            .when_some(input, |el, text| el.child(part("Asked for", "copy-input", text, cx)))
            .when_some(output, |el, text| el.child(part("Came back", "copy-output", text, cx)))
            .into_any_element()
    }

    pub(crate) fn back_open(&self) -> bool {
        self.activity.back_to.is_some()
    }

    pub(crate) fn close_back(&mut self) -> bool {
        self.activity.back_to.take().is_some()
    }

    pub(crate) fn back_dialog(&self, t: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let Some(point) = &self.activity.back_to else { return div().into_any_element() };
        let files = match point.files {
            0 => "No files changed after it.".to_string(),
            1 => "One file goes back to how it was.".into(),
            n => format!("{n} files go back to how they were."),
        };
        let choice = |id: &'static str, name: &'static str, scope: &'static str, main: bool, cx: &mut Context<Self>| {
            let point = point.id.clone();
            let button = if main { primary(t, id, name, true) } else { ghost(t, id, name) };
            button.on_click(cx.listener(move |this, _, _, cx| {
                this.activity.back_to = None;
                if let Some(session) = this.session.clone() {
                    this.send_cmd(Cmd::Api { method: "POST", path: format!("/v1/sessions/{session}/rewind"), body: json!({ "checkpointId": point, "scope": scope }), what: "rewind" });
                }
                cx.notify();
            }))
        };
        let sheet = div()
            .id("back-dialog")
            .role(gpui::Role::AlertDialog)
            .aria_label("Go back to this message?")
            .w(px(480.))
            .p(px(18.))
            .gap(px(12.))
            .child(div().font_family(DISPLAY).text_size(px(18.)).font_weight(FontWeight::SEMIBOLD).child("Go back to this message?"))
            .child(div().text_size(px(13.)).text_color(t.muted).child(format!("Your message and all that followed leave this conversation. {files} This cannot be undone.")))
            .when(point.bash_side_effects, |el| el.child(div().text_size(px(13.)).text_color(t.danger).child("Commands ran after it. What they did stays as it is.")))
            .child(
                div()
                    .flex()
                    .justify_end()
                    .gap(px(8.))
                    .child(ghost(t, "back-cancel", "Cancel").on_click(cx.listener(|this, _, _, cx| {
                        this.activity.back_to = None;
                        cx.notify();
                    })))
                    .when(point.files > 0, |el| {
                        el.child(choice("back-code", "Only the files", "code", false, cx)).child(choice("back-chat", "Only the conversation", "conversation", false, cx))
                    })
                    .child(choice("back-both", "Go back", "both", true, cx)),
            );
        self.backdrop(t, sheet, cx)
    }
}

fn quiet(t: &Theme, text: &'static str) -> AnyElement {
    div().flex_1().flex().items_center().justify_center().text_size(px(13.)).text_color(t.muted).child(text).into_any_element()
}

pub(crate) fn thousands(n: u64) -> String {
    let digits = n.to_string();
    let mut out = String::new();
    for (i, digit) in digits.chars().enumerate() {
        if i > 0 && (digits.len() - i) % 3 == 0 {
            out.push(',');
        }
        out.push(digit);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_engine_trace_and_filters_it() {
        let trace: Trace = serde_json::from_value(json!({
            "rows": [
                { "id": "1", "kind": "you", "title": "You", "detail": "hi", "at": "2026-01-01T00:00:00.000Z", "state": "info" },
                { "id": "2", "kind": "model", "title": "m", "detail": "", "at": "", "state": "ok", "ms": 1500, "inputTokens": 1200, "outputTokens": 3, "costUsd": 0.5, "estimated": true },
                { "id": "3", "kind": "approval", "title": "bash", "detail": "ls", "at": "", "state": "stopped" }
            ],
            "dropped": 2,
            "totals": { "tools": 0, "failed": 0, "approvals": 1, "modelCalls": 1, "inputTokens": 1200, "outputTokens": 3, "costUsd": 0.5, "modelMs": 1, "toolMs": 0 }
        }))
        .unwrap();
        assert_eq!((trace.dropped, trace.totals.input_tokens, trace.rows[1].cost_usd), (2, 1200, Some(0.5)));
        let ids = |only: Only| trace.rows.iter().filter(|step| only.keeps(step)).map(|step| step.id.as_str()).collect::<Vec<_>>();
        assert_eq!((ids(Only::All).len(), ids(Only::Asked), ids(Only::Failed), ids(Only::Tools).len()), (3, vec!["3"], vec!["3"], 0));
        assert_eq!(state_words(&trace.rows[2]), "not answered");
    }

    #[test]
    fn numbers_read_well() {
        assert_eq!([thousands(7), thousands(1234), thousands(1234567)], ["7", "1,234", "1,234,567"]);
        assert_eq!([took(12), took(2500), took(61_000)], ["12 ms", "2.5 s", "1 min 1 s"]);
    }
}
