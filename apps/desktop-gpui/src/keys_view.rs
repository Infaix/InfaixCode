//! API keys: paste one, it is saved on this computer by the gate, and the models it opens show up. The app never
//! gets a saved key back, only whether there is one.
use super::*;
use widgets::{control, toggle};

#[derive(Clone, Default)]
pub(crate) struct Provider {
    pub kind: String,
    pub name: String,
    pub hint: String,
    pub link: String,
    pub needs_key: bool,
    pub has_key: bool,
    pub added: bool,
    pub from_env: bool,
    pub models: u64,
}

pub(crate) struct Keys {
    pub list: Option<Vec<Provider>>,
    /// The file the gate keeps them in.
    pub file: String,
    /// Saved keys are encrypted by Windows, and how many are still in the plain file.
    pub protected: bool,
    pub plain: usize,
    /// The provider whose key is being typed.
    pub open: Option<String>,
    pub field: Entity<TextInput>,
    /// Providers with a request on its way, and what became of the last one.
    pub busy: HashSet<String>,
    pub said: HashMap<String, (bool, String)>,
    /// The key file is being read again.
    pub reading: bool,
    /// What the check of the setup found: name, fine or not, details. Empty while it runs.
    pub checks: Option<Vec<(String, bool, String)>>,
    /// Providers that a plan or free access can cover: their id by kind, and whether the user said so.
    pub plans: HashMap<String, (String, bool)>,
}

impl Keys {
    pub fn new(cx: &mut Context<Shell>) -> Self {
        let field = cx.new(|cx| TextInput::secret("Paste the key here", cx));
        cx.observe(&field, |_, _, cx| cx.notify()).detach();
        Self { list: None, file: String::new(), protected: false, plain: 0, open: None, field, busy: HashSet::new(), said: HashMap::new(), reading: false, checks: None, plans: HashMap::new() }
    }
}

pub(crate) fn read_providers(body: &Value) -> Vec<Provider> {
    let text = |row: &Value, key: &str| row[key].as_str().unwrap_or("").to_string();
    body.as_array()
        .into_iter()
        .flatten()
        // The offline test model has nothing to set up, and the custom kind needs an address, not only a key.
        .filter(|row| !matches!(row["kind"].as_str(), None | Some("echo" | "openai-compatible" | "lmstudio" | "ollama")))
        .map(|row| Provider {
            kind: text(row, "kind"),
            name: text(row, "name"),
            hint: text(row, "keyHint"),
            link: Some(text(row, "docsUrl")).filter(|link| link.starts_with("https://")).unwrap_or_default(),
            needs_key: row["needsKey"].as_bool().unwrap_or(true),
            has_key: row["hasKey"].as_bool().unwrap_or(false),
            added: row["configured"].as_bool().unwrap_or(false),
            from_env: row["fromEnv"].as_bool().unwrap_or(false),
            models: row["modelCount"].as_u64().unwrap_or(0),
        })
        .collect()
}

/// What to say about a saved key, and whether it works.
fn verdict(body: &Value) -> (bool, String) {
    let models = body["synced"].as_u64().unwrap_or(0);
    let problem = body["syncError"].as_str().or(body.pointer("/test/detail").and_then(Value::as_str)).unwrap_or("The provider gave no reason.");
    match body.pointer("/test/key").and_then(Value::as_str) {
        _ if models == 0 => (false, format!("Saved, but no models came back: {}", problem.chars().take(240).collect::<String>())),
        Some("accepted") => (true, format!("The key works. {models} models are ready to pick.")),
        // NVIDIA and OpenCode show their list to anyone and only look at the key when a model answers.
        _ => (true, format!("Saved. {models} models are ready to pick. This provider only checks the key when you send a message.")),
    }
}

impl Shell {
    pub(crate) fn load_keys(&mut self) {
        self.send_cmd(Cmd::Side { method: "GET", path: "/v1/providers/catalog".into(), body: Value::Null, what: "keys-list".into() });
        self.send_cmd(Cmd::Side { method: "GET", path: "/v1/keys".into(), body: Value::Null, what: "keys-file".into() });
        self.send_cmd(Cmd::Side { method: "GET", path: "/v1/providers".into(), body: Value::Null, what: "plans".into() });
    }

    /// Checks that every part the app needs is there.
    pub(crate) fn setup_check(&self, t: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let words = |name: &str| match name {
            "node" => "Node.js, version 24 or newer",
            "home" => "Folder for sessions and settings",
            "keys" => "File for API keys",
            "gate" => "Model gate, which guards keys and spending",
            "providers" => "At least one model provider",
            "models" => "At least one model",
            other => return other.to_string(),
        }
        .to_string();
        let running = self.keys.checks.as_ref().is_some_and(Vec::is_empty);
        div()
            .flex()
            .flex_col()
            .child(self.setting_row(
                t,
                "Check the setup",
                "Looks whether every part the app needs is there.",
                ghost(t, "doctor", if running { "Checking" } else { "Check now" }).on_click(cx.listener(|this, _, _, cx| {
                    this.keys.checks = Some(Vec::new());
                    this.send_cmd(Cmd::Side { method: "GET", path: "/v1/doctor".into(), body: Value::Null, what: "doctor".into() });
                    cx.notify();
                })),
            ))
            .children(self.keys.checks.iter().flatten().map(|(name, ok, detail)| {
                div()
                    .flex()
                    .gap(px(10.))
                    .px(px(12.))
                    .py(px(4.))
                    .text_size(px(12.))
                    .child(div().w(px(60.)).flex_none().text_color(if *ok { t.ok } else { t.danger }).child(if *ok { "Fine" } else { "Missing" }))
                    .child(div().w(px(260.)).flex_none().child(words(name)))
                    .child(div().flex_1().min_w_0().truncate().text_color(t.muted).child(detail.clone()))
            }))
            .into_any_element()
    }

    pub(crate) fn save_key(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(kind) = self.keys.open.clone() else { return };
        let key = self.keys.field.read(cx).text().trim().to_string();
        if key.is_empty() || !self.keys.busy.insert(kind.clone()) {
            return;
        }
        self.keys.said.remove(&kind);
        // Gone from the screen and from the field as soon as it is on its way.
        self.keys.field.update(cx, |input, cx| drop(input.take_text(window, cx)));
        self.keys.open = None;
        self.send_cmd(Cmd::Side { method: "PUT", path: format!("/v1/providers/{kind}/key"), body: json!({ "apiKey": key }), what: format!("key-saved {kind}") });
    }

    /// Answers to requests that run beside the others.
    pub(crate) fn side_answer(&mut self, what: String, answer: Result<Value, String>, cx: &mut Context<Self>) {
        let (what, kind) = what.split_once(' ').map(|(what, kind)| (what.to_string(), kind.to_string())).unwrap_or((what, String::new()));
        self.keys.busy.remove(&kind);
        match (what.as_str(), answer) {
            ("keys-list", Ok(body)) => {
                self.load_errors.remove("keys");
                self.keys.list = Some(read_providers(&body));
            }
            ("effort", answer) => self.effort_answer(answer),
            ("steer", answer) => self.steer_answer(&kind, answer),
            ("later-stop", answer) => self.stopped_waiting(&kind, answer, cx),
            ("later", answer) => self.later_answer(&kind, answer, cx),
            ("waits-mode", Err(err)) => self.toast(format!("Chats that wait for a model keep their old mode. {err}"), Tone::Danger),
            ("said", answer) => self.said_answer(&kind, answer, cx),
            ("attach", answer) => self.attach_answer(&kind, answer),
            ("agents" | "box" | "agents-set", answer) => self.agents_answer(&what, answer),
            ("taken", answer) => self.taken_answer(&kind, answer, cx),
            ("waiting", Ok(body)) if self.session.as_ref() == Some(&kind) => {
                let row = |row: &Value| Some((row["id"].as_str()?.to_string(), row["text"].as_str()?.to_string()));
                self.take_later(&body["later"]);
                self.waiting = body["waiting"].as_array().into_iter().flatten().filter_map(row).collect();
            }
            ("waiting", _) => {}
            ("order" | "order-tried" | "order-woken", answer) => self.order_answer(&what, answer, cx),
            (voice, answer) if voice == "voice" || voice == "voice-done" => self.voice_answer(voice, answer),
            (local, answer) if local == "local" || local.starts_with("local-") => self.local_answer(local, answer),
            (learn, answer) if learn == "learn" || learn.starts_with("learn-") => self.learn_answer(learn, &kind, answer),
            ("settings", Ok(body)) => {
                self.compact_at = body["compactAt"].as_f64().unwrap_or(self.compact_at);
                self.agents.checks = body["checks"].as_bool().unwrap_or(true);
                self.order.always_wait = body["waitAtLimits"].as_bool().unwrap_or(false);
            }
            ("mine", Ok(_)) if !self.prefs.models_shared => {
                // Once: bring the ones this app remembers from before they were shared.
                let body = json!({ "adopt": self.prefs.favourites, "recent": self.prefs.recent_models });
                self.send_cmd(Cmd::Side { method: "POST", path: "/v1/models/mine".into(), body, what: "mine-first".into() });
            }
            ("mine-first", Ok(body)) => {
                self.prefs.models_shared = true;
                self.take_mine(&body);
                self.save_prefs();
            }
            ("mine" | "mine-kept", Ok(body)) => self.take_mine(&body),
            // An engine from before they were shared. The app keeps its own list meanwhile.
            ("mine" | "mine-first", Err(_)) => {}
            ("mine-kept", Err(err)) => self.toast(format!("Favourites are not shared with the command line yet: {err}"), Tone::Danger),
            ("settings", Err(err)) => self.toast(format!("The setting was not saved: {err}"), Tone::Danger),
            ("compacted", Err(err)) => {
                self.running.remove(&kind);
                let said = format!("The conversation was not summarised. {err}");
                if self.session.as_deref() == Some(&kind) { self.fail_note(said) } else { self.toast(said, Tone::Danger) }
            }
            ("skill-switch", Ok(_)) => self.ask_skill_sync(),
            ("skill-switch", Err(err)) => {
                self.toast(format!("The setting was not saved: {err}"), Tone::Danger);
                self.ask_skill_sync();
            }
            ("skill-sync", Ok(body)) => {
                if body["isNew"].as_bool() == Some(false) {
                    self.toast("You have the newest Infaix skills", Tone::Ok);
                }
                self.skill_sync = Some(body);
            }
            ("skill-sync", Err(err)) if kind == "now" => self.toast(err, Tone::Danger),
            ("plans", Ok(body)) => {
                let row = |row: &Value| Some((row["kind"].as_str()?.to_string(), (row["id"].as_str()?.to_string(), row["plan"].as_bool().unwrap_or(false))));
                self.keys.plans = body.as_array().into_iter().flatten().filter(|row| row["planAllowed"].as_bool() == Some(true)).filter_map(row).collect();
            }
            ("plan-set", answer) => {
                if let Err(err) = answer {
                    self.toast(format!("That was not saved: {err}"), Tone::Danger);
                }
                self.load_keys();
                self.load_order();
            }
            ("keys-list", Err(err)) => drop(self.load_errors.insert("keys", err)),
            ("keys-file", Ok(body)) => {
                self.keys.file = body["file"].as_str().unwrap_or("").to_string();
                self.keys.protected = body["protected"].as_bool() == Some(true);
                self.keys.plain = body["plain"].as_array().map_or(0, Vec::len);
            }
            ("key-saved", Ok(body)) => {
                self.keys.said.insert(kind, verdict(&body));
                self.load_keys();
                self.send_cmd(Cmd::Models);
            }
            ("key-saved" | "key-gone" | "added", Err(err)) => {
                // Without the status number: it means nothing here.
                let text = err.rsplit_once(" (").map_or(err.as_str(), |(text, _)| text);
                let text = text.chars().next().map(|first| first.to_uppercase().collect::<String>() + &text[first.len_utf8()..]).unwrap_or_default();
                self.keys.said.insert(kind, (false, format!("{text}.")));
            }
            ("key-gone", Ok(body)) => {
                let still = body["stillSet"].as_bool() == Some(true);
                self.keys.said.insert(kind, (!still, if still { "Removed here. It is also set as an environment variable on this computer, and that one still works.".into() } else { "Key removed from this computer.".into() }));
                self.load_keys();
                self.send_cmd(Cmd::Models);
            }
            ("added", Ok(body)) => {
                let models = body["synced"].as_u64().unwrap_or(0);
                self.keys.said.insert(kind, if models > 0 { (true, format!("Connected. {models} models are ready to pick.")) } else { (false, "Connected, but it offers no models yet. Is it running, with a model installed?".into()) });
                self.load_keys();
                self.send_cmd(Cmd::Models);
            }
            ("doctor", Ok(body)) => {
                let row = |row: &Value| (row["name"].as_str().unwrap_or("").to_string(), row["ok"].as_bool().unwrap_or(false), row["detail"].as_str().unwrap_or("").to_string());
                self.keys.checks = Some(body["checks"].as_array().into_iter().flatten().map(row).collect());
            }
            ("doctor", Err(err)) => {
                self.keys.checks = None;
                self.toast(format!("The check did not finish: {err}"), Tone::Danger);
            }
            ("keys-read", Ok(body)) => {
                self.keys.reading = false;
                let rows: Vec<&Value> = body["results"].as_array().into_iter().flatten().collect();
                for row in &rows {
                    let kind = row["kind"].as_str().unwrap_or("");
                    if let Some(problem) = row["syncError"].as_str() {
                        self.keys.said.insert(kind.to_string(), (false, problem.chars().take(240).collect()));
                    } else {
                        self.keys.said.remove(kind);
                    }
                }
                let bad = rows.iter().filter(|row| row["syncError"].is_string()).count();
                match (rows.len(), bad) {
                    (0, _) => self.toast("There are no keys in the file.", Tone::Info),
                    (all, 0) => self.toast(format!("Read {all} {} from the file", if all == 1 { "key" } else { "keys" }), Tone::Ok),
                    (_, bad) => self.toast(format!("{bad} {} did not work. See the notes beside the providers.", if bad == 1 { "key" } else { "keys" }), Tone::Danger),
                }
                self.load_keys();
                self.send_cmd(Cmd::Models);
            }
            ("keys-read", Err(err)) => {
                self.keys.reading = false;
                self.toast(format!("The key file was not read: {err}"), Tone::Danger);
            }
            ("sync", Ok(body)) => {
                self.syncing = false;
                let failed: Vec<&str> = body["results"].as_array().into_iter().flatten().filter(|row| !row["error"].is_null()).filter_map(|row| row["provider"].as_str()).collect();
                if failed.is_empty() {
                    self.toast("Models are up to date", Tone::Ok);
                } else {
                    let names: Vec<String> = failed.into_iter().map(models_view::provider_name).collect();
                    self.toast(format!("No new list from {}. Check the key in Settings.", names.join(", ")), Tone::Danger);
                }
                self.load_keys();
                self.send_cmd(Cmd::Models);
            }
            ("sync", Err(err)) => {
                self.syncing = false;
                self.toast(format!("The models were not refreshed: {err}"), Tone::Danger);
            }
            ("templates", Ok(body)) => self.crew.templates = body.as_array().cloned().unwrap_or_default(),
            ("cost", Ok(body)) => {
                if let Some(id) = body["id"].as_str() {
                    self.crew.costs.insert(id.to_string(), (body["costUsd"].as_f64().unwrap_or(0.), body["tokens"].as_f64().unwrap_or(0.)));
                }
            }
            ("renamed", Err(err)) => {
                self.toast(format!("The name was not saved: {err}"), Tone::Danger);
                self.send_cmd(Cmd::Sessions);
            }
            // Extras: the page works without them.
            _ => {}
        }
    }

    /// Takes over what is written in the key file.
    fn read_key_file(&mut self) {
        if !std::mem::replace(&mut self.keys.reading, true) {
            self.send_cmd(Cmd::Side { method: "POST", path: "/v1/keys/reload".into(), body: json!({}), what: "keys-read".into() });
        }
    }

    pub(crate) fn sync_models(&mut self) {
        if !std::mem::replace(&mut self.syncing, true) {
            self.send_cmd(Cmd::Side { method: "POST", path: "/v1/models/sync".into(), body: json!({}), what: "sync".into() });
        }
    }

    pub(crate) fn keys_section(&self, t: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let mut list = div().flex().flex_col();
        if self.keys.protected && self.keys.plain > 0 {
            let many = self.keys.plain > 1;
            list = list.child(
                widgets::glass(t)
                    .my(px(10.))
                    .p(px(14.))
                    .flex()
                    .items_center()
                    .gap(px(12.))
                    .child(div().flex_1().min_w_0().child(format!("{} {} still in a plain text file", self.keys.plain, if many { "keys are" } else { "key is" })).child(div().text_size(px(12.)).text_color(t.muted).child("Any program you run can read it. The app can check the keys, keep them encrypted and empty the lines in the file.")))
                    .child(primary(t, "protect-keys", if self.keys.reading { "Working" } else { "Encrypt them" }, !self.keys.reading).on_click(cx.listener(|this, _, _, cx| {
                        this.read_key_file();
                        cx.notify();
                    }))),
            );
        }
        let Some(rows) = &self.keys.list else {
            return self.load_state(t, "keys", "Loading providers.", cx);
        };
        for row in rows {
            list = list.child(self.provider_card(t, row, cx));
        }
        div()
            .flex()
            .flex_col()
            .child(list)
            .child(self.setting_row(
                t,
                "Models on this computer",
                "LM Studio and Ollama need no key.",
                ghost(t, "go-local", "Local models").on_click(cx.listener(|this, _, _, cx| {
                    this.section = "local";
                    cx.notify();
                })),
            ))
            .child(self.setting_row(
                t,
                "Where keys are kept",
                &if self.keys.protected {
                    format!("Encrypted by Windows for your account, never in the project. You can also write one in {}: \"Read it again\" takes it over and empties the line.", self.keys.file)
                } else {
                    format!("{} on this computer. It is a plain file in your own user folder, never in the project, so other programs you run can read it too.", self.keys.file)
                },
                div()
                    .flex()
                    .flex_none()
                    .gap(px(6.))
                    .child(ghost(t, "open-keys", "Open folder").on_click(cx.listener(|this, _, _, cx| {
                        this.send_cmd(Cmd::OpenKeys);
                        cx.notify();
                    })))
                    .child(ghost(t, "read-keys", if self.keys.reading { "Reading" } else { "Read it again" }).tooltip(tip(t, "After you changed the file by hand")).on_click(cx.listener(|this, _, _, cx| {
                        this.read_key_file();
                        cx.notify();
                    }))),
            ))
            .child(self.setting_row(
                t,
                "Refresh models",
                "Asks every provider you use for its current models and prices. This also happens by itself every few hours.",
                ghost(t, "sync-models", if self.syncing { "Refreshing" } else { "Refresh now" }).on_click(cx.listener(|this, _, _, cx| {
                    this.sync_models();
                    cx.notify();
                })),
            ))
            .into_any_element()
    }

    fn provider_card(&self, t: &Theme, row: &Provider, cx: &mut Context<Self>) -> AnyElement {
        let kind = row.kind.clone();
        let busy = self.keys.busy.contains(&kind);
        let typing = self.keys.open.as_ref() == Some(&kind);
        let small = |id: String, text: &'static str| ghost(t, SharedString::from(id), text).px(px(10.)).py(px(4.)).text_size(px(12.));
        let found = row.from_env && !row.added;
        let ready = !found && (row.has_key || (!row.needs_key && row.added));
        let state = if busy {
            "Checking the key and loading models".to_string()
        } else if found {
            "Found a key in this computer's environment variables. Not used yet".into()
        } else if ready {
            format!("{}{} model{}", if row.from_env { "Uses the key from your environment variables. " } else if row.has_key { "Key saved. " } else { "Runs on this computer. " }, row.models, if row.models == 1 { "" } else { "s" })
        } else if row.needs_key {
            "No key yet".into()
        } else {
            "Runs on this computer, no key needed".into()
        };
        let mut buttons = div().flex().flex_none().gap(px(6.));
        if !row.link.is_empty() && !ready && !found {
            let link = row.link.clone();
            buttons = buttons.child(small(format!("key-link-{kind}"), if row.needs_key { "Get a key" } else { "Get it" }).tooltip(tip(t, row.link.clone())).on_click(move |_, _, cx| cx.open_url(&link)));
        }
        if !busy && !row.added && (found || !row.needs_key) {
            let kind = kind.clone();
            buttons = buttons.child(small(format!("key-add-{kind}"), if found { "Use it" } else { "Connect" }).on_click(cx.listener(move |this, _, _, cx| {
                if this.keys.busy.insert(kind.clone()) {
                    this.send_cmd(Cmd::Side { method: "POST", path: "/v1/providers".into(), body: json!({ "kind": kind }), what: format!("added {kind}") });
                }
                cx.notify();
            })));
        }
        if row.has_key && !row.from_env && !busy {
            let kind = kind.clone();
            buttons = buttons.child(small(format!("key-remove-{kind}"), "Remove").text_color(t.danger).on_click(cx.listener(move |this, _, _, cx| {
                if this.keys.busy.insert(kind.clone()) {
                    this.send_cmd(Cmd::Side { method: "DELETE", path: format!("/v1/providers/{kind}/key"), body: Value::Null, what: format!("key-gone {kind}") });
                }
                cx.notify();
            })));
        }
        if row.needs_key && !busy {
            let kind = kind.clone();
            buttons = buttons.child(small(format!("key-edit-{kind}"), if typing { "Cancel" } else if row.has_key { "Replace key" } else { "Add key" }).on_click(cx.listener(move |this, _, window, cx| {
                this.keys.field.update(cx, |input, cx| drop(input.take_text(window, cx)));
                if this.keys.open.as_ref() == Some(&kind) {
                    this.keys.open = None;
                } else {
                    this.keys.open = Some(kind.clone());
                    window.focus(&this.keys.field.focus_handle(cx), cx);
                }
                cx.notify();
            })));
        }
        div()
            .flex()
            .flex_col()
            .gap(px(8.))
            .py(px(12.))
            .border_b_1()
            .border_color(alpha(t.line, 0.6))
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(12.))
                    .child(div().size(px(8.)).flex_none().rounded_full().border_1().border_color(if ready { t.ok } else { t.muted }).when(ready, |el| el.bg(t.ok)))
                    .child(div().flex_1().min_w_0().child(div().child(Some(models_view::provider_name(&row.kind)).filter(|name| *name != row.kind).unwrap_or_else(|| row.name.clone()))).child(div().text_size(px(12.)).text_color(t.muted).child(state)))
                    .child(buttons),
            )
            .when(typing, |el| {
                let filled = !self.keys.field.read(cx).text().trim().is_empty();
                el.child(
                    div()
                        .pl(px(20.))
                        .flex()
                        .items_center()
                        .gap(px(8.))
                        .child(div().flex_1().rounded(px(widgets::R_SMALL)).border_1().border_color(t.accent).overflow_hidden().child(self.keys.field.clone()))
                        .child(primary(t, "key-save", "Save and check", filled).on_click(cx.listener(|this, _, window, cx| {
                            this.save_key(window, cx);
                            cx.notify();
                        }))),
                )
                .when(row.hint.ends_with('…'), |el| el.child(div().pl(px(20.)).text_size(px(12.)).text_color(t.muted).child(format!("It usually starts with {}", row.hint.trim_end_matches('…')))))
            })
            .when_some(self.keys.plans.get(&row.kind).filter(|_| ready).cloned(), |el, (id, on)| {
                let (name, about) = if row.kind == "nvidia" {
                    ("I have free access", "NVIDIA lists no prices, so the app refuses its models until you say this. At most 40 requests a minute.")
                } else {
                    ("I pay for this plan", "Its models then count as covered. Leave \"Use balance\" off at OpenCode: with it on, they charge you after the limit, and this app cannot see that.")
                };
                el.child(
                    div()
                        .pl(px(20.))
                        .flex()
                        .items_center()
                        .gap(px(12.))
                        .child(div().flex_1().min_w_0().child(div().text_size(px(13.)).child(name)).child(div().text_size(px(12.)).text_color(t.muted).child(about)))
                        .child(toggle(t, SharedString::from(format!("plan-{}", row.kind)), name, on).on_click(cx.listener(move |this, _, _, cx| {
                            this.send_cmd(Cmd::Side { method: "PUT", path: format!("/v1/providers/{id}"), body: json!({ "plan": !on }), what: "plan-set".into() });
                            cx.notify();
                        }))),
                )
            })
            .when_some(self.keys.said.get(&row.kind), |el, (ok, text)| el.child(control(t, SharedString::from(format!("key-said-{}", row.kind)), text.clone()).cursor_default().role(gpui::Role::Status).pl(px(20.)).text_size(px(12.)).text_color(if *ok { t.ok } else { t.danger }).child(text.clone())))
            .into_any_element()
    }
}

#[cfg(test)]
mod tests {
    use super::{read_providers, verdict};
    use serde_json::json;

    #[test]
    fn reads_the_catalog_and_says_what_a_key_does() {
        let rows = read_providers(&json!([
            { "kind": "nvidia", "name": "NVIDIA NIM", "docsUrl": "https://build.nvidia.com", "keyHint": "nvapi-…", "needsKey": true, "hasKey": true, "configured": true, "modelCount": 12 },
            { "kind": "echo", "name": "echo" },
            { "kind": "odd", "docsUrl": "file:///c:/x.exe" },
        ]));
        assert_eq!(rows.iter().map(|row| row.kind.as_str()).collect::<Vec<_>>(), ["nvidia", "odd"]);
        assert!(rows[0].has_key && rows[0].models == 12);
        assert_eq!(rows[1].link, "", "only web pages are opened");
        let said = |key: &str, models: u64| verdict(&json!({ "test": { "ok": true, "key": key }, "synced": models }));
        assert_eq!(said("accepted", 3), (true, "The key works. 3 models are ready to pick.".into()));
        assert!(said("unknown", 3).1.contains("only checks the key when you send"), "a public list is no proof");
        assert!(!said("unknown", 0).0);
    }
}
