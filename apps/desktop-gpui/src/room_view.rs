//! The team's room: everything teammates did in this folder as one conversation, and a box to write to one of them.
//! Also the ready-made flows to start from.
use super::*;
use flow_view::{Place, Run, status_look};
use serde::Deserialize;
use widgets::control;

/// Longer results fold.
const FOLD: usize = 700;
const SHOW: usize = 60;

#[derive(Clone, Deserialize, Default, Debug)]
#[serde(rename_all = "camelCase", default)]
pub(crate) struct Talk {
    pub id: String,
    pub name: String,
    pub project_root: String,
    pub session_id: String,
    pub text: String,
    pub reply: String,
    pub status: String,
    pub started_at: String,
}

/// One entry of the room.
#[derive(Clone, Debug, PartialEq)]
struct Post {
    at: String,
    key: String,
    who: String,
    /// The step, or who was asked.
    about: String,
    text: String,
    status: String,
    session: Option<String>,
    flow: Option<String>,
}

/// "3 min ago", from two times in seconds.
pub(crate) fn ago(now: u64, at: u64) -> String {
    match now.saturating_sub(at) {
        0..60 => "just now".into(),
        s @ 60..3600 => format!("{} min ago", s / 60),
        s @ 3600..86_400 => format!("{} h ago", s / 3600),
        s @ 86_400..172_800 => format!("{} day ago", s / 86_400),
        s => format!("{} days ago", s / 86_400),
    }
}

pub(crate) fn since(iso: &str) -> String {
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|age| age.as_secs()).unwrap_or(0);
    chats::seconds(iso).map(|at| ago(now, at)).unwrap_or_default()
}

/// Everything that was said, oldest first. Steps that have not begun yet say nothing.
fn posts(talks: &[&Talk], runs: &[(&Run, String)], name_of: impl Fn(&Run, &str) -> String) -> Vec<Post> {
    let mut out = Vec::new();
    for talk in talks {
        out.push(Post { at: talk.started_at.clone(), key: format!("{}-q", talk.id), who: "You".into(), about: format!("to {}", talk.name), text: talk.text.clone(), status: String::new(), session: None, flow: None });
        out.push(Post { at: talk.started_at.clone(), key: talk.id.clone(), who: talk.name.clone(), about: String::new(), text: talk.reply.clone(), status: talk.status.clone(), session: Some(talk.session_id.clone()), flow: None });
    }
    for (run, name) in runs {
        out.push(Post { at: run.started_at.clone(), key: format!("{}-q", run.id), who: if run.scheduled { "Schedule".into() } else { "You".into() }, about: format!("started {name}"), text: run.input.clone(), status: String::new(), session: None, flow: None });
        for step in run.steps.iter().filter(|step| step.status != "waiting") {
            out.push(Post {
                at: if step.started_at.is_empty() { run.started_at.clone() } else { step.started_at.clone() },
                key: format!("{}-{}", run.id, step.n),
                who: name_of(run, &step.step_id),
                about: run.title(&step.step_id),
                text: step.output.clone(),
                status: step.status.clone(),
                session: step.session_id.clone(),
                flow: Some(run.flow_id.clone()),
            });
        }
    }
    // Stable, so a question stays above its answer when both have the same time.
    out.sort_by(|a, b| a.at.cmp(&b.at));
    out
}

impl Shell {
    pub(crate) fn initials(name: &str) -> String {
        name.split_whitespace().filter_map(|word| word.chars().next()).take(2).collect::<String>().to_uppercase()
    }

    fn room_posts(&self) -> Vec<Post> {
        let talks: Vec<&Talk> = self.crew.talks.iter().filter(|talk| self.here(&talk.project_root)).collect();
        let runs: Vec<(&Run, String)> = self.crew.runs.iter().filter(|run| self.here(&run.flow.project_root)).map(|run| (run, self.crew.flow_name(&run.flow_id))).collect();
        let mut posts = posts(&talks, &runs, |run, step| match run.flow.steps.iter().find(|def| def.id == step) {
            Some(def) if def.kind == "check" => "Check".into(),
            Some(def) if def.kind == "approve" => "Your OK".into(),
            Some(def) => self.crew.mates.iter().find(|mate| Some(&mate.id) == def.teammate_id.as_ref()).map(|mate| mate.name.clone()).unwrap_or_else(|| "Former teammate".into()),
            None => "Step".into(),
        });
        posts.drain(..posts.len().saturating_sub(SHOW));
        posts
    }

    fn post(&self, t: &Theme, post: &Post, cx: &mut Context<Self>) -> AnyElement {
        let mine = post.who == "You";
        let (state, color) = status_look(t, &post.status);
        // Told apart from the rows of a run by the first bits of a hash of the name.
        let fold = post.key.bytes().fold(0xcbf2_9ce4_8422_2325u64, |hash, byte| (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)) | (1 << 62);
        let open = self.open_tools.contains(&fold);
        let long = post.text.chars().count() > FOLD;
        let text = if long && !open { format!("{}...", post.text.chars().take(FOLD).collect::<String>()) } else { post.text.clone() };
        let small = |id: &str, name: &'static str| control(t, SharedString::from(format!("{id}-{}", post.key)), name).text_size(px(12.)).text_color(t.accent).child(name);
        div()
            .flex()
            .gap(px(12.))
            .child(avatar(t, Self::initials(&post.who), 30., post.status == "running"))
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .flex()
                    .flex_col()
                    .gap(px(4.))
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap(px(8.))
                            .child(div().flex_none().font_weight(FontWeight::SEMIBOLD).child(post.who.clone()))
                            .child(div().min_w_0().truncate().text_size(px(12.)).text_color(t.muted).child(post.about.clone()))
                            .child(div().flex_none().text_size(px(12.)).text_color(t.muted).child(since(&post.at)))
                            .when(!state.is_empty() && !mine, |el| el.child(div().flex_none().text_size(px(12.)).text_color(color).child(state))),
                    )
                    .when(!text.trim().is_empty(), |el| el.child(div().text_size(px(13.)).line_height(relative(1.5)).child(text)))
                    .child(
                        div()
                            .flex()
                            .gap(px(14.))
                            .when(long, |el| {
                                el.child(small("room-more", if open { "Show less" } else { "Show all" }).on_click(cx.listener(move |this, _, _, cx| {
                                    if !this.open_tools.remove(&fold) {
                                        this.open_tools.insert(fold);
                                    }
                                    cx.notify();
                                })))
                            })
                            .when_some(post.session.clone().filter(|id| !self.gone(id)), |el, session| {
                                el.child(small("room-open", "Open the conversation").on_click(cx.listener(move |this, _, _, cx| {
                                    this.open_session(session.clone());
                                    this.set_tab(Tab::Chat);
                                    cx.notify();
                                })))
                            })
                            .when_some(post.flow.clone().filter(|_| post.status == "asking"), |el, flow| {
                                el.child(small("room-answer", "Answer it").on_click(cx.listener(move |this, _, _, cx| {
                                    this.show_flow(flow.clone(), cx);
                                    cx.notify();
                                })))
                            }),
                    ),
            )
            .into_any_element()
    }

    pub(crate) fn say(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let to = self.crew.to.clone().filter(|id| self.crew.mates.iter().any(|mate| mate.id == *id)).or_else(|| self.crew.mates.first().map(|mate| mate.id.clone()));
        let Some(to) = to else { return };
        if self.crew.fields.say.read(cx).text().trim().is_empty() || !matches!(self.engine, Engine::Ready) {
            return;
        }
        let text = self.crew.fields.say.update(cx, |input, cx| input.take_text(window, cx));
        self.flush_team();
        // The words go along in the name of the request, so they are there again when it fails.
        self.send_cmd(Cmd::Side { method: "POST", path: format!("/v1/teammates/{to}/ask"), body: json!({ "text": text.trim(), "projectRoot": self.project_root }), what: format!("said {}", text.trim()) });
        self.crew.room_scroll.scroll_to_bottom();
    }

    pub(crate) fn said_answer(&mut self, words: &str, answer: Result<Value, String>, cx: &mut Context<Self>) {
        let Err(err) = answer else { return };
        self.crew.fields.say.update(cx, |input, cx| {
            let typed = input.text().to_string();
            input.set_text(&if typed.trim().is_empty() { words.to_string() } else { format!("{words}\n{typed}") }, cx);
        });
        self.toast(format!("Message not sent, it is back in the box. {err}"), Tone::Danger);
    }

    pub(crate) fn room_view(&self, t: &Theme, cx: &mut Context<Self>) -> AnyElement {
        if !self.crew.loaded {
            return div().size_full().p(px(20.)).child(self.load_state(t, "team", "Loading your team.", cx)).into_any_element();
        }
        let posts = self.room_posts();
        let feed = if posts.is_empty() {
            div()
                .flex_1()
                .flex()
                .flex_col()
                .items_center()
                .justify_center()
                .gap(px(8.))
                .child(div().font_family(DISPLAY).text_size(px(20.)).font_weight(FontWeight::SEMIBOLD).child("Nothing said here yet"))
                .child(div().max_w(px(440.)).text_center().text_color(t.muted).child(if self.crew.mates.is_empty() { "Add a teammate on the left, or start a flow. What they do shows here as one conversation." } else { "Write to a teammate below, or run a flow. What they do shows here as one conversation." }))
                .into_any_element()
        } else {
            let mut list = div().w_full().max_w(px(820.)).flex().flex_col().gap(px(20.));
            for post in &posts {
                list = list.child(self.post(t, post, cx));
            }
            div().id("room").flex_1().min_h_0().overflow_y_scroll().track_scroll(&self.crew.room_scroll).child(div().flex().justify_center().px(px(24.)).py(px(20.)).child(list)).into_any_element()
        };
        let to = self.crew.to.clone().or_else(|| self.crew.mates.first().map(|mate| mate.id.clone()));
        let mut people = div().flex().flex_wrap().items_center().gap(px(6.)).child(div().text_size(px(12.)).text_color(t.muted).child("To"));
        for mate in &self.crew.mates {
            let id = mate.id.clone();
            people = people.child(self.chip(t, format!("to-{id}"), mate.name.clone(), to.as_ref() == Some(&id)).tooltip(tip(t, mate.job.clone())).on_click(cx.listener(move |this, _, _, cx| {
                this.crew.to = Some(id.clone());
                cx.notify();
            })));
        }
        let ready = !self.crew.fields.say.read(cx).text().trim().is_empty() && matches!(self.engine, Engine::Ready);
        div()
            .size_full()
            .flex()
            .child(self.team_rail(t, cx))
            .child(
                div().flex_1().min_w_0().flex().flex_col().child(feed).when(!self.crew.mates.is_empty(), |el| {
                    el.child(
                        div().flex_none().flex().justify_center().px(px(16.)).pb(px(12.)).child(
                            div()
                                .w_full()
                                .max_w(px(820.))
                                .p(px(8.))
                                .flex()
                                .flex_col()
                                .gap(px(8.))
                                .rounded(px(widgets::R_CARD))
                                .border_1()
                                .border_color(t.line)
                                .bg(t.panel)
                                .child(people)
                                .child(div().flex().items_end().gap(px(8.)).child(div().flex_1().child(self.crew.fields.say.clone())).child(primary(t, "say", "Send", ready).on_click(cx.listener(|this, _, window, cx| {
                                    this.say(window, cx);
                                    cx.notify();
                                })))),
                        ),
                    )
                }),
            )
            .into_any_element()
    }

    /// Ready-made flows, shown when there is none yet and for every new one.
    pub(crate) fn flow_gallery(&self, t: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let ready = matches!(self.engine, Engine::Ready);
        let mut list = div().w_full().max_w(px(640.)).flex().flex_col().border_t_1().border_color(t.line);
        for row in &self.crew.templates {
            let text = |key: &str| row[key].as_str().unwrap_or("").to_string();
            let (key, name) = (text("key"), text("name"));
            let hover = t.panel;
            list = list.child(
                control(t, SharedString::from(format!("template-{key}")), format!("Start with {name}"))
                    .w_full()
                    .px(px(12.))
                    .py(px(12.))
                    .flex()
                    .items_center()
                    .gap(px(16.))
                    .border_b_1()
                    .border_color(t.line)
                    .hover(move |style| style.bg(hover))
                    .child(div().flex_1().min_w_0().child(div().font_weight(FontWeight::SEMIBOLD).child(name)).child(div().text_size(px(13.)).text_color(t.muted).child(text("about"))))
                    .child(div().flex_none().text_size(px(12.)).text_color(t.accent).child("Use this"))
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.flush_team();
                        this.api("POST", "/v1/flow-templates".into(), json!({ "template": key, "projectRoot": this.project_root }), "flow");
                        cx.notify();
                    })),
            );
        }
        div()
            .id("gallery")
            .flex_1()
            .min_w_0()
            .overflow_y_scroll()
            .flex()
            .flex_col()
            .items_center()
            .gap(px(12.))
            .px(px(24.))
            .py(px(40.))
            .child(div().w_full().max_w(px(640.)).font_family(DISPLAY).text_size(px(22.)).font_weight(FontWeight::SEMIBOLD).child("Start a flow"))
            .child(div().w_full().max_w(px(640.)).text_color(t.muted).child("Results move along the lines from step to step, and a failed check can send work back. Nothing runs until you press Run."))
            .child(list)
            .child(
                div()
                    .w_full()
                    .max_w(px(640.))
                    .flex()
                    .gap(px(8.))
                    .child(ghost(t, "empty-flow", "Start with an empty flow").when(!ready, |el| el.opacity(0.5)).on_click(cx.listener(|this, _, _, cx| {
                        this.flush_team();
                        this.api("POST", "/v1/flows".into(), json!({ "projectRoot": this.project_root, "name": "New flow" }), "flow");
                        cx.notify();
                    })))
                    .when(self.crew.gallery && self.crew.flow.is_some(), |el| {
                        el.child(ghost(t, "gallery-close", "Back").on_click(cx.listener(|this, _, _, cx| {
                            this.crew.gallery = false;
                            cx.notify();
                        })))
                    }),
            )
            .child(div().w_full().max_w(px(640.)).text_size(px(12.)).text_color(t.muted).child("Teammates that write code may edit files in this folder without asking. Commands still ask you, except the check you see in the flow, which needs a folder you trust."))
            .into_any_element()
    }

    /// Goes to a flow on the canvas.
    pub(crate) fn show_flow(&mut self, id: String, cx: &mut Context<Self>) {
        self.flush_team();
        self.crew.place = Place::Flows;
        self.crew.gallery = false;
        self.crew.run_pick = None;
        self.crew.flow = Some(id);
        self.pick(flow_view::Pick::Nothing, cx);
        self.want_cost();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn puts_talks_and_runs_in_one_order() {
        let talk = Talk { id: "t".into(), name: "Ada".into(), text: "hi".into(), reply: "yes".into(), status: "done".into(), started_at: "2026-01-02T00:00:00Z".into(), ..Default::default() };
        let run: Run = serde_json::from_value(json!({ "id": "r", "flowId": "f", "input": "go", "startedAt": "2026-01-01T00:00:00Z", "status": "running", "steps": [
            { "n": 1, "stepId": "a", "status": "pass", "startedAt": "2026-01-01T00:00:00Z", "output": "one" },
            { "n": 2, "stepId": "b", "status": "running", "startedAt": "2026-01-03T00:00:00Z", "output": "" },
            { "n": 3, "stepId": "c", "status": "waiting", "output": "" },
        ] }))
        .unwrap();
        let all = posts(&[&talk], &[(&run, "Flow".into())], |_, step| step.to_string());
        assert_eq!(all.iter().map(|post| post.who.as_str()).collect::<Vec<_>>(), ["You", "a", "You", "Ada", "b"]);
        assert_eq!(all[0].about, "started Flow");
        assert_eq!((ago(100, 90), ago(1000, 100), ago(90_000, 0)), ("just now".into(), "15 min ago".into(), "1 day ago".into()));
    }
}
