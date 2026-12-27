//! Local models: LM Studio and Ollama on this computer, a short list of models worth trying, and their downloads.
use super::*;
use widgets::{control, progress_bar, radio};

#[derive(Clone, Default, PartialEq, Debug)]
pub(crate) struct LocalApp {
    pub kind: String,
    pub name: String,
    pub link: String,
    pub running: bool,
    pub connected: bool,
    pub installed: bool,
    pub models: u64,
}

#[derive(Clone, Default, PartialEq, Debug)]
pub(crate) struct Pick {
    pub id: String,
    pub name: String,
    pub about: String,
    pub size: u64,
    /// Works with this app only.
    pub only: String,
    /// The apps that already have it.
    pub have: Vec<String>,
}

#[derive(Clone, Default, PartialEq, Debug)]
pub(crate) struct Job {
    pub id: String,
    pub kind: String,
    pub name: String,
    pub state: String,
    pub done: u64,
    pub total: u64,
    pub error: String,
    pub can_stop: bool,
}

#[derive(Clone, Default, PartialEq, Debug)]
pub(crate) struct Looked {
    pub repo: String,
    pub files: Vec<(String, u64)>,
    pub chosen: String,
}

#[derive(Default)]
pub(crate) struct View {
    pub apps: Vec<LocalApp>,
    pub picks: Vec<Pick>,
    pub jobs: Vec<Job>,
}

pub(crate) struct Local {
    pub view: Option<View>,
    pub query: Entity<TextInput>,
    pub looked: Option<Looked>,
    pub looking: bool,
    /// The app that downloads: the one you chose, or the first that runs.
    pub into: Option<String>,
    pub connecting: Option<String>,
    pub said: Option<(bool, String)>,
    pub asked: Option<Instant>,
}

impl Local {
    pub fn new(cx: &mut Context<Shell>) -> Self {
        let query = cx.new(|cx| TextInput::new("Link or name, e.g. IteraCompute/IteraCoder-9B-v2-GGUF", cx));
        cx.observe(&query, |_, _, cx| cx.notify()).detach();
        Self { view: None, query, looked: None, looking: false, into: None, connecting: None, said: None, asked: None }
    }
}

pub(crate) fn read_view(body: &Value) -> View {
    let text = |row: &Value, key: &str| row[key].as_str().unwrap_or("").to_string();
    let flag = |row: &Value, key: &str| row[key].as_bool().unwrap_or(false);
    let number = |row: &Value, key: &str| row[key].as_f64().unwrap_or(0.).max(0.) as u64;
    let rows = |key: &str| body[key].as_array().cloned().unwrap_or_default();
    View {
        apps: rows("apps")
            .iter()
            .map(|row| LocalApp {
                kind: text(row, "kind"),
                name: text(row, "name"),
                link: Some(text(row, "link")).filter(|link| link.starts_with("https://")).unwrap_or_default(),
                running: flag(row, "running"),
                connected: flag(row, "connected"),
                installed: flag(row, "installed"),
                models: number(row, "models"),
            })
            .collect(),
        picks: rows("picks")
            .iter()
            .map(|row| Pick {
                id: text(row, "id"),
                name: text(row, "name"),
                about: text(row, "about"),
                size: number(row, "size"),
                only: text(row, "only"),
                have: row["in"].as_array().into_iter().flatten().filter_map(|kind| kind.as_str().map(str::to_string)).collect(),
            })
            .collect(),
        jobs: rows("jobs")
            .iter()
            .map(|row| Job {
                id: text(row, "id"),
                kind: text(row, "kind"),
                name: text(row, "name"),
                state: text(row, "state"),
                done: number(row, "done"),
                total: number(row, "total"),
                error: text(row, "error"),
                can_stop: flag(row, "canStop"),
            })
            .collect(),
    }
}

/// The app that downloads: the one chosen while it still runs, else the first that does.
pub(crate) fn target(apps: &[LocalApp], chosen: Option<&str>) -> Option<String> {
    let ready = |app: &&LocalApp| app.running && app.connected;
    apps.iter().filter(ready).find(|app| Some(app.kind.as_str()) == chosen).or_else(|| apps.iter().find(ready)).map(|app| app.kind.clone())
}

/// Sizes the way the download pages show them.
pub(crate) fn gigabytes(bytes: u64) -> String {
    if bytes < 1_000_000_000 { format!("{} MB", (bytes as f64 / 1e6).round()) } else { format!("{:.1} GB", bytes as f64 / 1e9) }
}

fn part_of(job: &Job) -> f32 {
    if job.total == 0 { 0. } else { (job.done as f64 / job.total as f64).clamp(0., 1.) as f32 }
}

fn job_state(job: &Job) -> String {
    match job.state.as_str() {
        "running" if job.done == 0 => "Starting the download".into(),
        "running" => format!("{} of {}, {:.0}%{}", gigabytes(job.done), gigabytes(job.total), part_of(job) * 100., if job.can_stop { "" } else { ". To stop it, use Downloads in LM Studio" }),
        "done" => "Ready to use".into(),
        "stopped" => "Stopped. Clear this and download it again to go on where it was".into(),
        _ => format!("Not downloaded. {}", job.error),
    }
}

impl Shell {
    pub(crate) fn load_local(&mut self) {
        self.local.asked = Some(Instant::now());
        self.send_cmd(Cmd::Side { method: "GET", path: "/v1/local".into(), body: Value::Null, what: "local".into() });
    }

    /// Keeps the page true while it is open: every second during a download, else now and then.
    pub(crate) fn tick_local(&mut self) {
        let busy = self.local.view.as_ref().is_some_and(|view| view.jobs.iter().any(|job| job.state == "running"));
        let seen = self.tab == Tab::Settings && self.section == "local";
        let every = if busy { 1 } else { 5 };
        if (seen || busy) && matches!(self.engine, Engine::Ready) && self.local.asked.is_none_or(|at| at.elapsed() > Duration::from_secs(every)) {
            self.load_local();
        }
    }

    fn connect_local(&mut self, kind: &str) {
        if self.local.connecting.is_none() {
            self.local.connecting = Some(kind.to_string());
            self.local.said = None;
            self.send_cmd(Cmd::Side { method: "POST", path: "/v1/local/connect".into(), body: json!({ "kind": kind }), what: "local-connected".into() });
        }
    }

    pub(crate) fn look_up_model(&mut self, cx: &App) {
        let name = self.local.query.read(cx).text().trim().to_string();
        if !name.is_empty() && !std::mem::replace(&mut self.local.looking, true) {
            (self.local.looked, self.local.said) = (None, None);
            self.send_cmd(Cmd::Side { method: "POST", path: "/v1/local/look".into(), body: json!({ "name": name }), what: "local-looked".into() });
        }
    }

    fn download_local(&mut self, mut body: Value) {
        let Some(kind) = self.local.view.as_ref().and_then(|view| target(&view.apps, self.local.into.as_deref())) else {
            return self.toast("Connect LM Studio or Ollama first.", Tone::Danger);
        };
        let kind = match body["only"].as_str() {
            Some(only) if !only.is_empty() => only.to_string(),
            _ => kind,
        };
        body["kind"] = json!(kind);
        self.local.said = None;
        self.send_cmd(Cmd::Side { method: "POST", path: "/v1/local/download".into(), body, what: "local-started".into() });
    }

    pub(crate) fn local_answer(&mut self, what: &str, answer: Result<Value, String>) {
        let plain = |err: String| {
            let text = err.rsplit_once(" (").map_or(err.as_str(), |(text, _)| text).trim_end_matches('.').to_string();
            text.chars().next().map(|first| first.to_uppercase().collect::<String>() + &text[first.len_utf8()..]).unwrap_or_default() + "."
        };
        match (what, answer) {
            ("local", Ok(body)) => {
                self.load_errors.remove("local");
                let view = read_view(&body);
                let was = |id: &str| self.local.view.as_ref().is_some_and(|old| old.jobs.iter().any(|job| job.id == id && job.state == "running"));
                let ready: Vec<String> = view.jobs.iter().filter(|job| job.state == "done" && was(&job.id)).map(|job| job.name.clone()).collect();
                self.local.view = Some(view);
                for name in ready {
                    self.toast(format!("{name} is on this computer now. Choose it as your model, or add it to your order."), Tone::Ok);
                    self.send_cmd(Cmd::Models);
                }
            }
            ("local", Err(err)) => drop(self.load_errors.insert("local", err)),
            ("local-connected", answer) => {
                self.local.connecting = None;
                self.local.said = Some(match answer {
                    Ok(body) => {
                        self.send_cmd(Cmd::Models);
                        self.load_order();
                        let models = body["models"].as_u64().unwrap_or(0);
                        (true, if models == 0 { "Connected. It has no models yet: download one below.".into() } else { format!("Connected. {models} {} ready to pick.", if models == 1 { "model is" } else { "models are" }) })
                    }
                    Err(err) => (false, plain(err)),
                });
                self.load_local();
            }
            ("local-looked", answer) => {
                self.local.looking = false;
                match answer {
                    Ok(body) => {
                        self.local.looked = Some(Looked {
                            repo: body["repo"].as_str().unwrap_or("").into(),
                            files: body["files"].as_array().into_iter().flatten().filter_map(|row| Some((row["quant"].as_str()?.to_string(), row["size"].as_u64()?))).collect(),
                            chosen: body["best"].as_str().unwrap_or("").into(),
                        });
                    }
                    Err(err) => self.local.said = Some((false, plain(err))),
                }
            }
            ("local-started", answer) => {
                if let Err(err) = answer {
                    self.local.said = Some((false, plain(err)));
                } else {
                    self.local.looked = None;
                }
                self.load_local();
            }
            ("local-stopped", answer) => {
                if let Err(err) = answer {
                    self.toast(plain(err), Tone::Danger);
                }
                self.load_local();
            }
            _ => {}
        }
    }

    pub(crate) fn local_section(&self, t: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let Some(view) = &self.local.view else {
            return self.load_state(t, "local", "Looking for LM Studio and Ollama.", cx);
        };
        let small = |id: String, text: &str| ghost(t, SharedString::from(id), text.to_string()).flex_none().px(px(10.)).py(px(4.)).text_size(px(12.));
        let head = |text: &'static str| div().pt(px(20.)).pb(px(4.)).font_weight(FontWeight::SEMIBOLD).child(text);
        let into = target(&view.apps, self.local.into.as_deref());
        let mut body = div().flex().flex_col();
        for app in &view.apps {
            let ready = app.running && app.connected;
            let state = match (app.running, app.connected, app.installed) {
                (true, true, _) => format!("Running. {} {}", app.models, if app.models == 1 { "model" } else { "models" }),
                (true, false, _) => format!("Running with {} {}, not connected yet", app.models, if app.models == 1 { "model" } else { "models" }),
                (false, _, true) => "Installed, not running. Connect starts it".into(),
                _ => "Not on this computer".into(),
            };
            let (kind, link) = (app.kind.clone(), app.link.clone());
            let busy = self.local.connecting.as_ref() == Some(&app.kind);
            body = body.child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(12.))
                    .py(px(12.))
                    .border_b_1()
                    .border_color(alpha(t.line, 0.6))
                    .child(div().size(px(8.)).flex_none().rounded_full().border_1().border_color(if ready { t.ok } else { t.muted }).when(ready, |el| el.bg(t.ok)))
                    .child(div().flex_1().min_w_0().child(div().child(app.name.clone())).child(div().text_size(px(12.)).text_color(t.muted).child(state)))
                    .child(if app.installed || app.running {
                        small(format!("local-connect-{kind}"), if busy { "Connecting" } else if ready { "Refresh" } else { "Connect" })
                            .aria_label(format!("{} {}", if ready { "Refresh the models of" } else { "Connect" }, app.name))
                            .on_click(cx.listener(move |this, _, _, cx| {
                                this.connect_local(&kind);
                                cx.notify();
                            }))
                    } else {
                        small(format!("local-get-{kind}"), &format!("Get {}", app.name)).tooltip(tip(t, link.clone())).on_click(move |_, _, cx| cx.open_url(&link))
                    }),
            );
        }
        let ready: Vec<&LocalApp> = view.apps.iter().filter(|app| app.running && app.connected).collect();
        // Progress shows in the row you pressed, so no other button slides under the pointer.
        let others = view.jobs.iter().filter(|job| !view.picks.iter().any(|pick| pick.name == job.name)).map(|job| self.setting_row(t, &job.name, &job_state(job), self.job_control(t, job, cx))).collect::<Vec<_>>();
        let picks = view.picks.iter().map(|pick| {
            let have = pick.have.iter().filter_map(|kind| view.apps.iter().find(|app| app.kind == *kind)).map(|app| app.name.clone()).collect::<Vec<_>>().join(" and ");
            let goes_to = if pick.only.is_empty() { into.clone() } else { ready.iter().find(|app| app.kind == pick.only).map(|app| app.kind.clone()) };
            let there = goes_to.as_ref().is_some_and(|kind| pick.have.contains(kind));
            let job = view.jobs.iter().find(|job| job.name == pick.name && job.state != "done");
            let needs = view.apps.iter().find(|app| app.kind == pick.only).map(|app| format!(" Needs {}.", app.name)).unwrap_or_default();
            let (id, only) = (pick.id.clone(), pick.only.clone());
            let button = if let Some(job) = job {
                self.job_control(t, job, cx)
            } else if there {
                div().flex_none().text_size(px(12.)).text_color(t.ok).child(format!("In {have}")).into_any_element()
            } else if goes_to.is_some() {
                small(format!("pick-{id}"), "Download")
                    .aria_label(format!("Download {}, {}", pick.name, gigabytes(pick.size)))
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.download_local(json!({ "pick": id, "only": only }));
                        cx.notify();
                    }))
                    .into_any_element()
            } else {
                div().flex_none().text_size(px(12.)).text_color(t.muted).child("Connect first").into_any_element()
            };
            self.setting_row(t, &format!("{}, {}", pick.name, gigabytes(pick.size)), &job.map_or_else(|| format!("{}{needs}", pick.about), job_state), button)
        }).collect::<Vec<_>>();
        let typed = !self.local.query.read(cx).text().trim().is_empty();
        body.when_some(self.local.said.clone(), |el, (ok, text)| {
            el.child(control(t, "local-said", text.clone()).cursor_default().role(gpui::Role::Status).py(px(8.)).text_size(px(12.)).text_color(if ok { t.ok } else { t.danger }).child(text))
        })
        .child(head("Recommended"))
        .child(div().pb(px(4.)).text_size(px(12.)).text_color(t.muted).child("Free to use and private: nothing you write leaves this computer. A model also needs about its own size in memory, and 2 to 4 GB for the conversation."))
        .when(ready.len() > 1, |el| {
            el.child(div().flex().flex_wrap().items_center().gap(px(14.)).py(px(6.)).child(div().text_size(px(13.)).child("Download into")).children(ready.iter().map(|app| {
                let kind = app.kind.clone();
                radio(t, SharedString::from(format!("into-{kind}")), app.name.clone(), into.as_ref() == Some(&kind)).on_click(cx.listener(move |this, _, _, cx| {
                    this.local.into = Some(kind.clone());
                    cx.notify();
                }))
            })))
        })
        .children(picks)
        .child(head("Another model"))
        .child(div().pb(px(8.)).text_size(px(12.)).text_color(t.muted).child("Any model from huggingface.co with GGUF in its name. You see its size before anything is downloaded."))
        .child(
            div()
                .flex()
                .items_center()
                .gap(px(8.))
                .child(div().flex_1().min_w_0().rounded(px(widgets::R_SMALL)).border_1().border_color(t.line).overflow_hidden().child(self.local.query.clone()))
                .child(ghost(t, "local-look", if self.local.looking { "Looking" } else { "Look it up" }).flex_none().when(!typed, |el| el.text_color(t.muted)).on_click(cx.listener(|this, _, _, cx| {
                    this.look_up_model(cx);
                    cx.notify();
                }))),
        )
        .children(others)
        .when_some(self.local.looked.clone(), |el, looked| {
            let size = looked.files.iter().find(|(quant, _)| *quant == looked.chosen).map_or(0, |(_, size)| *size);
            let (repo, chosen) = (looked.repo.clone(), looked.chosen.clone());
            el.child(
                div()
                    .mt(px(10.))
                    .p(px(12.))
                    .rounded(px(widgets::R_CARD))
                    .border_1()
                    .border_color(t.line)
                    .flex()
                    .flex_col()
                    .gap(px(10.))
                    .child(div().child(looked.repo.clone()))
                    .child(div().text_size(px(12.)).text_color(t.muted).child("Smaller versions are faster and need less memory, larger ones are more exact. Q4_K_M is the usual choice."))
                    .child(div().flex().flex_wrap().gap(px(12.)).children(looked.files.iter().take(24).map(|(quant, size)| {
                        let pick = quant.clone();
                        radio(t, SharedString::from(format!("quant-{quant}")), format!("{quant}, {}", gigabytes(*size)), *quant == looked.chosen).on_click(cx.listener(move |this, _, _, cx| {
                            if let Some(looked) = &mut this.local.looked {
                                looked.chosen = pick.clone();
                            }
                            cx.notify();
                        }))
                    })))
                    .child(div().flex().child(
                        primary(t, "local-take", if into.is_some() { format!("Download {}", gigabytes(size)) } else { "Connect an app first".into() }, into.is_some()).on_click(cx.listener(move |this, _, _, cx| {
                            this.download_local(json!({ "repo": repo, "quant": chosen }));
                            cx.notify();
                        })),
                    )),
            )
        })
        .into_any_element()
    }

    /// What a download offers: how far it is, and a way to stop it.
    fn job_control(&self, t: &Theme, job: &Job, cx: &mut Context<Self>) -> AnyElement {
        let (running, id) = (job.state == "running", job.id.clone());
        div()
            .flex()
            .flex_none()
            .items_center()
            .gap(px(12.))
            .when(running, |el| el.child(div().w(px(110.)).child(progress_bar(t, part_of(job), t.accent))))
            .when(!running || job.can_stop, |el| {
                el.child(ghost(t, SharedString::from(format!("job-stop-{id}")), if running { "Stop" } else { "Clear" }).px(px(10.)).py(px(4.)).text_size(px(12.)).aria_label(format!("{} the download of {}", if running { "Stop" } else { "Clear" }, job.name)).on_click(cx.listener(move |this, _, _, cx| {
                    this.send_cmd(Cmd::Side { method: "DELETE", path: format!("/v1/local/{id}"), body: Value::Null, what: "local-stopped".into() });
                    cx.notify();
                })))
            })
            .into_any_element()
    }

    // ---------- how full the conversation is ----------

    /// How much of the model's room the conversation takes. Pressing it summarises older messages now.
    pub(crate) fn context_meter(&self, t: &Theme, cx: &mut Context<Self>) -> Option<AnyElement> {
        let (used, limit) = self.context?;
        let part = (used / limit.max(1.)).clamp(0., 1.) as f32;
        let color = if part > 0.9 { t.danger } else { t.accent };
        let text = format!("This conversation uses {used:.0} of the {limit:.0} tokens this model has room for. Older messages are summarised by themselves at {:.0}%. Press to do it now", self.compact_at * 100.);
        Some(
            ghost(t, "context", "")
                .aria_label(format!("Conversation {:.0}% full. Summarise older messages now", part * 100.))
                .flex_none()
                .flex()
                .items_center()
                .gap(px(6.))
                .px(px(8.))
                .py(px(3.))
                .text_size(px(12.))
                .text_color(t.muted)
                .tooltip(tip(t, text))
                .child(div().w(px(40.)).child(progress_bar(t, part, color)))
                .child(format!("{:.0}%", part * 100.))
                .on_click(cx.listener(|this, _, _, cx| {
                    this.compact_now();
                    cx.notify();
                }))
                .into_any_element(),
        )
    }

    pub(crate) fn compact_now(&mut self) {
        let Some(session) = self.session.clone().filter(|_| !self.busy()) else {
            return self.toast("Wait until the agent has finished, then press it again.", Tone::Info);
        };
        // Not "starting": no message of yours follows that would end it. The end of the run does.
        self.running.insert(session.clone());
        self.set_status("summarising older messages");
        self.send_cmd(Cmd::Side { method: "POST", path: format!("/v1/sessions/{session}/compact"), body: json!({ "model": self.selected_model() }), what: format!("compacted {session}") });
    }

    pub(crate) fn set_compact_at(&mut self, value: f64) {
        self.compact_at = (value * 100.).round().clamp(50., 90.) / 100.;
        self.send_cmd(Cmd::Side { method: "PUT", path: "/v1/settings".into(), body: json!({ "compactAt": self.compact_at }), what: "settings".into() });
    }

    pub(crate) fn compact_setting(&self, t: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let at = self.compact_at;
        self.setting_row(
            t,
            "Summarise long conversations",
            "When a conversation fills this much of the model's room, older messages become a short summary and the agent goes on. The last ones stay word for word. Lower is safer with small local models, higher keeps more detail.",
            div()
                .flex()
                .flex_none()
                .items_center()
                .gap(px(8.))
                .child(widgets::step_button(t, "compact-less", "Summarise earlier", "−", at > 0.51).on_click(cx.listener(move |this, _, _, cx| {
                    this.set_compact_at(at - 0.05);
                    cx.notify();
                })))
                .child(div().w(px(44.)).flex().justify_center().font_family(MONO).child(format!("{:.0}%", at * 100.)))
                .child(widgets::step_button(t, "compact-more", "Summarise later", "+", at < 0.89).on_click(cx.listener(move |this, _, _, cx| {
                    this.set_compact_at(at + 0.05);
                    cx.notify();
                }))),
        )
        .into_any_element()
    }
}

#[cfg(test)]
mod tests {
    use super::{gigabytes, read_view, target};
    use serde_json::json;

    #[test]
    fn reads_the_page_and_picks_the_app_that_runs() {
        let view = read_view(&json!({
            "apps": [
                { "kind": "lmstudio", "name": "LM Studio", "link": "https://lmstudio.ai/download", "running": true, "connected": false, "installed": true, "models": 3 },
                { "kind": "ollama", "name": "Ollama", "link": "file:///c:/x.exe", "running": true, "connected": true, "installed": true, "models": 1 },
            ],
            "picks": [{ "id": "a", "name": "A", "size": 5_830_000_000u64, "about": "x", "in": ["ollama"] }],
            "jobs": [{ "id": "1", "kind": "ollama", "name": "A", "state": "running", "done": 1, "total": 4, "canStop": true }],
        }));
        assert_eq!(view.apps[1].link, "", "only web pages are opened");
        assert_eq!(view.picks[0].have, ["ollama"]);
        assert!(view.jobs[0].can_stop && view.jobs[0].total == 4);
        assert_eq!(target(&view.apps, Some("lmstudio")).as_deref(), Some("ollama"), "one that is not connected cannot take a download");
        let mut both = view.apps.clone();
        both[0].connected = true;
        assert_eq!(target(&both, None).as_deref(), Some("lmstudio"));
        assert_eq!(target(&both, Some("ollama")).as_deref(), Some("ollama"));
        assert_eq!(target(&[], None), None);
    }

    #[test]
    fn sizes_read_like_the_download_pages() {
        assert_eq!([gigabytes(986_000_000), gigabytes(5_830_000_000)], ["986 MB", "5.8 GB"]);
    }
}
