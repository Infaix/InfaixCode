//! Settings, Other agents and Sandbox: agents that are already on this computer, and where commands may run by themselves.
use super::*;
use widgets::toggle;

#[derive(Clone, Default, PartialEq, Debug)]
pub(crate) struct AgentRow {
    id: String,
    name: String,
    plan: String,
    login: String,
    link: String,
    installed: bool,
    on: bool,
}

#[derive(Clone, Default, PartialEq, Debug)]
pub(crate) struct BoxState {
    on: bool,
    /// Why this project cannot use it. Empty when it can.
    missing: String,
    network: bool,
    open: Vec<String>,
}

#[derive(Default)]
pub(crate) struct Agents {
    rows: Option<Vec<AgentRow>>,
    sandbox: Option<BoxState>,
    pub checks: bool,
    failed: Option<String>,
    asked: Option<Instant>,
}

fn read_agents(body: &Value) -> Vec<AgentRow> {
    let text = |row: &Value, key: &str| row[key].as_str().unwrap_or("").to_string();
    body["agents"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|row| AgentRow {
            id: text(row, "id"),
            name: text(row, "name"),
            plan: text(row, "plan"),
            login: text(row, "login"),
            link: Some(text(row, "link")).filter(|link| link.starts_with("https://")).unwrap_or_default(),
            installed: row["installed"].as_bool().unwrap_or(false),
            on: row["on"].as_bool().unwrap_or(false),
        })
        .collect()
}

fn read_box(body: &Value) -> BoxState {
    BoxState {
        on: body["on"].as_bool().unwrap_or(false),
        missing: if body["works"].as_bool() == Some(true) { String::new() } else { body["missing"].as_str().unwrap_or("It does not work here.").to_string() },
        network: body["network"].as_bool().unwrap_or(false),
        open: body["open"].as_array().into_iter().flatten().filter_map(Value::as_str).map(|disk| disk.trim_end_matches('\\').trim_end_matches(':').to_string()).collect(),
    }
}

/// What the sandbox cannot do on this computer, in plain words.
fn limits(state: &BoxState) -> String {
    let mut parts = vec!["It can read other files on this computer, but not the folders with your keys.".to_string()];
    if state.network {
        parts.push("It can use the internet and logins that Windows keeps for you: Windows cannot stop that without an administrator.".into());
    } else {
        parts.push("It has no internet, so installing packages asks you first.".into());
    }
    if !state.open.is_empty() {
        parts.push(format!("It can also write to drive {}, because {} no file permissions.", state.open.join(" and "), if state.open.len() == 1 { "that disk keeps" } else { "those disks keep" }));
    }
    parts.join(" ")
}

impl Shell {
    pub(crate) fn tick_agents(&mut self) {
        let seen = self.tab == Tab::Settings && matches!(self.section, "agents" | "sandbox") && matches!(self.engine, Engine::Ready);
        if seen && self.agents.asked.is_none_or(|at| at.elapsed() > Duration::from_secs(20)) {
            self.load_agents();
        }
    }

    pub(crate) fn load_agents(&mut self) {
        self.agents.asked = Some(Instant::now());
        let get = |path: String, what: &str| Cmd::Side { method: "GET", path, body: Value::Null, what: what.into() };
        self.send_cmd(get("/v1/outside-agents".into(), "agents"));
        self.send_cmd(get(format!("/v1/box?root={}", worker::encode(&self.project_root)), "box"));
    }

    pub(crate) fn agents_answer(&mut self, what: &str, answer: Result<Value, String>) {
        match (what, answer) {
            ("agents", Ok(body)) => (self.agents.rows, self.agents.failed) = (Some(read_agents(&body)), None),
            ("box", Ok(body)) => (self.agents.sandbox, self.agents.failed) = (Some(read_box(&body)), None),
            ("agents-set", Ok(_)) => {
                self.load_agents();
                self.send_cmd(Cmd::Models);
            }
            ("agents-set", Err(err)) => {
                self.toast(format!("The setting was not saved: {err}"), Tone::Danger);
                self.load_agents();
            }
            (_, Err(err)) => self.agents.failed = Some(err),
            _ => {}
        }
    }

    fn put_setting(&mut self, body: Value) {
        self.send_cmd(Cmd::Side { method: "PUT", path: "/v1/settings".into(), body, what: "agents-set".into() });
    }

    fn agents_wait(&self, t: &Theme, loading: &'static str, cx: &mut Context<Self>) -> AnyElement {
        match &self.agents.failed {
            None => div().id("agents-wait").role(gpui::Role::Status).aria_label(loading).w_full().child(widgets::skeleton(t, 3)).into_any_element(),
            Some(err) => div()
                .flex()
                .flex_col()
                .items_start()
                .gap(px(8.))
                .child(div().text_size(px(13.)).text_color(t.danger).child(err.clone()))
                .child(ghost(t, "agents-again", "Try again").on_click(cx.listener(|this, _, _, cx| {
                    this.agents.failed = None;
                    this.load_agents();
                    cx.notify();
                })))
                .into_any_element(),
        }
    }

    pub(crate) fn agents_section(&self, t: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let Some(rows) = &self.agents.rows else { return self.agents_wait(t, "Looking for other agents.", cx) };
        let note = |text: &str| div().max_w(px(680.)).py(px(8.)).text_size(px(12.)).text_color(t.muted).child(text.to_string());
        let mut body = div()
            .flex()
            .flex_col()
            .child(note("Turn one on and it appears in the model menu under Other agents. It works with its own login and plan. InfaixCode never sees that login, and your spending caps here cannot stop it."))
            .child(note("Its questions show up here like those of the InfaixCode agent. Rules in its own settings still count, so it may do some things without asking."));
        let (here, away): (Vec<_>, Vec<_>) = rows.iter().partition(|row| row.installed);
        for row in here {
            let (id, on) = (row.id.clone(), row.on);
            let hint = format!("Paid by {}. If it is not signed in, run \"{}\" once in a terminal.", row.plan, row.login);
            body = body.child(self.setting_row(
                t,
                &row.name,
                &hint,
                toggle(t, SharedString::from(format!("agent-{id}")), row.name.clone(), on).on_click(cx.listener(move |this, _, _, cx| {
                    let rows = this.agents.rows.iter_mut().flatten();
                    let mut ids = Vec::new();
                    for row in rows {
                        if row.id == id {
                            row.on = !on;
                        }
                        if row.on {
                            ids.push(row.id.clone());
                        }
                    }
                    this.put_setting(json!({ "agents": ids }));
                    cx.notify();
                })),
            ));
        }
        if rows.iter().all(|row| !row.installed) {
            body = body.child(note("None of the agents below is installed on this computer."));
        }
        if !away.is_empty() {
            body = body.child(div().pt(px(20.)).pb(px(4.)).font_weight(FontWeight::SEMIBOLD).child("Not on this computer"));
        }
        for row in away {
            let link = row.link.clone();
            let button = ghost(t, SharedString::from(format!("agent-get-{}", row.id)), "How to install").aria_label(format!("How to install {}", row.name)).flex_none().px(px(10.)).py(px(4.)).text_size(px(12.)).tooltip(tip(t, link.clone()));
            body = body.child(self.setting_row(t, &row.name, &format!("Works with {}.", row.plan), button.on_click(move |_, _, cx| cx.open_url(&link))));
        }
        body.into_any_element()
    }

    pub(crate) fn sandbox_section(&self, t: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let Some(state) = &self.agents.sandbox else { return self.agents_wait(t, "Checking the sandbox.", cx) };
        let on = state.on;
        let note = |text: String, color: gpui::Rgba| div().max_w(px(680.)).py(px(8.)).text_size(px(12.)).text_color(color).child(text);
        div()
            .flex()
            .flex_col()
            .child(self.setting_row(
                t,
                "Run commands in a sandbox without asking",
                "The agent runs builds and tests by itself. A command there can change only this project and a temp folder. When it needs more, it asks you as before.",
                toggle(t, "sandbox-on", "Run commands in a sandbox without asking", on).on_click(cx.listener(move |this, _, _, cx| {
                    if let Some(state) = &mut this.agents.sandbox {
                        state.on = !on;
                    }
                    this.put_setting(json!({ "box": !on }));
                    cx.notify();
                })),
            ))
            .child(if state.missing.is_empty() { note(format!("{} Commands you allowed for good in your settings run outside the sandbox.", limits(state)), t.muted) } else { note(format!("Not possible in this project, so commands keep asking. {}", state.missing), t.danger) })
            .child(self.setting_row(
                t,
                "Tell the agent about errors it makes",
                "After a change, the language server on this computer checks the file and new errors go back to the agent. Works in trusted folders for Rust, TypeScript, Python, Go and C, when the server for it is installed.",
                toggle(t, "checks-on", "Tell the agent about errors it makes", self.agents.checks).on_click(cx.listener(|this, _, _, cx| {
                    this.agents.checks = !this.agents.checks;
                    this.put_setting(json!({ "checks": this.agents.checks }));
                    cx.notify();
                })),
            ))
            .child(note("Undo points are kept for 30 days and long command output for 90 days. Chats stay until you delete them.".into(), t.muted))
            .into_any_element()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_what_the_engine_says() {
        let rows = read_agents(&json!({ "agents": [{ "id": "claude", "name": "Claude Code", "link": "file:///x", "installed": true, "on": true }] }));
        assert!(rows[0].installed && rows[0].on && rows[0].link.is_empty(), "only web links are opened");
        let state = read_box(&json!({ "on": true, "works": true, "network": true, "open": ["D:\\"] }));
        assert!(state.missing.is_empty() && limits(&state).contains("It can also write to drive D, because that disk keeps no file permissions."));
        assert_eq!(read_box(&json!({ "works": false, "missing": "No." })).missing, "No.");
        assert!(limits(&BoxState::default()).contains("no internet"));
    }
}
