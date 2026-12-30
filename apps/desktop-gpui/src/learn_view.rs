//! What the agent may learn, and commands it left running. It only proposes: notes and skills wait here for your answer.
use super::*;
use widgets::progress_bar;

#[derive(Clone, Default, PartialEq, Debug)]
pub(crate) struct Note {
    pub id: String,
    pub text: String,
    /// The note this one takes the place of.
    pub replaces: String,
}

#[derive(Clone, Default, PartialEq, Debug)]
pub(crate) struct Draft {
    pub id: String,
    pub name: String,
    pub description: String,
    pub body: String,
    pub replaces: bool,
}

#[derive(Clone, Default, PartialEq, Debug)]
pub(crate) struct Notes {
    pub kept: Vec<Note>,
    pub waiting: Vec<Note>,
    pub drafts: Vec<Draft>,
    pub used: u64,
    pub limit: u64,
}

/// A command that goes on in the background of a chat.
#[derive(Clone, Default, PartialEq, Debug)]
pub(crate) struct Running {
    pub id: String,
    pub command: String,
}

pub(crate) struct Learn {
    pub notes: Option<Notes>,
    pub jobs: Vec<Running>,
    /// The chat whose job went well enough to offer writing it down.
    pub offer: Option<String>,
    pub input: Entity<TextInput>,
    /// The kept note being changed in the field.
    pub editing: Option<String>,
    /// The draft shown in full.
    pub open: Option<String>,
    /// Chat and folder that `jobs` and `notes` belong to.
    seen: (Option<String>, String),
}

impl Learn {
    pub fn new(cx: &mut Context<Shell>) -> Self {
        let input = cx.new(|cx| TextInput::new("One fact, such as: tests need the local server running", cx));
        cx.observe(&input, |_, _, cx| cx.notify()).detach();
        Self { notes: None, jobs: Vec::new(), offer: None, input, editing: None, open: None, seen: (None, String::new()) }
    }
}

pub(crate) fn read_notes(body: &Value) -> Notes {
    let text = |row: &Value, key: &str| row[key].as_str().unwrap_or("").to_string();
    let rows = |key: &str| body[key].as_array().cloned().unwrap_or_default();
    let notes = |key: &str| rows(key).iter().map(|row| Note { id: text(row, "id"), text: text(row, "text"), replaces: text(row, "replaces") }).collect();
    Notes {
        kept: notes("kept"),
        waiting: notes("waiting"),
        drafts: rows("drafts")
            .iter()
            .map(|row| Draft { id: text(row, "id"), name: text(row, "name"), description: text(row, "description"), body: text(row, "body"), replaces: row["replaces"].as_bool().unwrap_or(false) })
            .collect(),
        used: body["used"].as_u64().unwrap_or(0),
        limit: body["limit"].as_u64().unwrap_or(0),
    }
}

/// Only what still runs: the agent hears about the rest by itself.
pub(crate) fn read_running(body: &Value) -> Vec<Running> {
    let row = |row: &Value| row["running"].as_bool().unwrap_or(false).then(|| Running { id: row["id"].as_str().unwrap_or("").into(), command: row["command"].as_str().unwrap_or("").into() });
    body["jobs"].as_array().into_iter().flatten().filter_map(row).collect()
}

impl Shell {
    pub(crate) fn load_notes(&mut self) {
        let path = format!("/v1/learn?root={}", worker::encode(&self.project_root));
        self.send_cmd(Cmd::Side { method: "GET", path, body: Value::Null, what: "learn".into() });
    }

    pub(crate) fn learn(&mut self, action: &str, mut body: Value) {
        body["root"] = json!(self.project_root);
        self.send_cmd(Cmd::Side { method: "POST", path: format!("/v1/learn/{action}"), body, what: "learn-done".into() });
    }

    /// Another chat or folder is open: fetch what belongs to it.
    pub(crate) fn tick_learn(&mut self) {
        if !matches!(self.engine, Engine::Ready) {
            return;
        }
        if self.learn.seen.1 != self.project_root {
            self.learn.seen.1 = self.project_root.clone();
            self.learn.notes = None;
            self.learn.editing = None;
            self.load_notes();
        }
        if self.learn.seen.0 != self.session {
            self.learn.seen.0 = self.session.clone();
            self.learn.jobs.clear();
            if let Some(session) = self.session.clone() {
                self.send_cmd(Cmd::Side { method: "GET", path: format!("/v1/sessions/{session}/jobs"), body: Value::Null, what: format!("learn-jobs {session}") });
            }
        }
    }

    pub(crate) fn learn_event(&mut self, kind: &str, event: &Value) {
        let session = event["sessionId"].as_str();
        match kind {
            "learn.updated" => {
                self.load_notes();
                // The agent can have written a skill too: "/" has to show it.
                self.reload("skills");
            }
            "jobs.updated" if session.is_some() && session == self.session.as_deref() => self.learn.jobs = read_running(&event["payload"]),
            "skill.offer" => self.learn.offer = session.map(str::to_string),
            _ => {}
        }
    }

    pub(crate) fn learn_answer(&mut self, what: &str, about: &str, answer: Result<Value, String>) {
        match (what, answer) {
            ("learn", Ok(body)) => {
                self.load_errors.remove("notes");
                self.learn.notes = Some(read_notes(&body));
            }
            ("learn", Err(err)) => {
                self.load_errors.insert("notes", err);
            }
            ("learn-jobs", Ok(body)) if self.session.as_deref() == Some(about) => self.learn.jobs = read_running(&body),
            ("learn-draft", Err(err)) => {
                self.running.remove(about);
                // Back on offer: with another model it may well work.
                self.learn.offer = Some(about.to_string());
                self.toast(format!("The skill was not written: {err}"), Tone::Danger);
            }
            // Saved skills are read after the engine has answered, or the new one is missing from the list.
            ("learn-done", Ok(_)) => self.send_cmd(Cmd::Skills { root: self.project_root.clone() }),
            ("learn-done", Err(err)) => self.toast(err, Tone::Danger),
            _ => {}
        }
    }

    fn save_note(&mut self, cx: &mut Context<Self>) {
        let text = self.learn.input.read(cx).text().trim().to_string();
        if text.is_empty() {
            return;
        }
        let id = self.learn.editing.take();
        self.learn("note", match id {
            Some(id) => json!({ "text": text, "id": id }),
            None => json!({ "text": text }),
        });
        self.learn.input.update(cx, |input, cx| input.set_text("", cx));
    }

    /// Asks the agent of this chat to write the job down. This is a normal turn and counts as one.
    fn draft_skill(&mut self) {
        let Some(session) = self.learn.offer.take() else { return };
        if self.busy() {
            self.learn.offer = Some(session);
            return;
        }
        self.running.insert(session.clone());
        let body = json!({ "model": self.selected_model() });
        self.send_cmd(Cmd::Side { method: "POST", path: format!("/v1/sessions/{session}/draft-skill"), body, what: format!("learn-draft {session}") });
    }

    /// Above the message box: what the agent wants to keep, and what it left running. Permission and questions come first.
    /// How much room the rows of `learn_bar` take, so that pop-ups stay clear of their buttons.
    pub(crate) fn learn_height(&self) -> f32 {
        if self.approval.is_some() || self.question.is_some() {
            return 0.0;
        }
        let notes = self.learn.notes.as_ref().map_or(0, |notes| usize::from(!notes.waiting.is_empty()) + usize::from(!notes.drafts.is_empty()));
        let offer = usize::from(self.learn.offer.is_some() && self.learn.offer == self.session && !self.busy());
        ((notes + offer + self.learn.jobs.len()) as f32 * 63.0).min(228.0)
    }

    pub(crate) fn learn_bar(&self, t: &Theme, cx: &mut Context<Self>) -> Option<AnyElement> {
        if self.approval.is_some() || self.question.is_some() {
            return None;
        }
        let row = |text: String, more: String| {
            div()
                .flex()
                .items_center()
                .gap(px(10.))
                .px(px(12.))
                .py(px(7.))
                .rounded(px(widgets::R_CARD))
                .bg(t.panel_2)
                .border_1()
                .border_color(t.line)
                .text_size(px(13.))
                .child(div().flex_1().min_w_0().flex().flex_col().gap(px(1.)).child(div().text_size(px(12.)).text_color(t.muted).child(more)).child(text))
        };
        let small = |id: SharedString, text: &'static str| ghost(t, id, text).flex_none().px(px(9.)).py(px(4.)).text_size(px(12.));
        let mut rows: Vec<gpui::Div> = Vec::new();
        if let Some(notes) = &self.learn.notes {
            if let Some(note) = notes.waiting.first() {
                let (yes, no) = (note.id.clone(), note.id.clone());
                let old = notes.kept.iter().find(|kept| kept.id == note.replaces).map(|kept| format!(" In place of: {}", kept.text)).unwrap_or_default();
                let count = if notes.waiting.len() > 1 { format!(" ({} more after this)", notes.waiting.len() - 1) } else { String::new() };
                rows.push(
                    row(note.text.clone(), format!("Remember this for later chats in this project?{count}{old}"))
                        .child(small("note-yes".into(), "Remember").text_color(t.accent).on_click(cx.listener(move |this, _, _, cx| {
                            this.learn("decide", json!({ "id": yes, "keep": true }));
                            cx.notify();
                        })))
                        .child(small("note-no".into(), "No").on_click(cx.listener(move |this, _, _, cx| {
                            this.learn("decide", json!({ "id": no, "keep": false }));
                            cx.notify();
                        }))),
                );
            }
            if let Some(draft) = notes.drafts.first() {
                let id = draft.id.clone();
                rows.push(row(draft.description.clone(), format!("The agent wrote a skill: {}", draft.name)).child(small("draft-read".into(), "Read and decide").text_color(t.accent).on_click(cx.listener(move |this, _, _, cx| {
                    this.learn.open = Some(id.clone());
                    this.section = "memory";
                    this.show_tab(Tab::Settings);
                    cx.notify();
                }))));
            }
        }
        if self.learn.offer.is_some() && self.learn.offer == self.session && !self.busy() {
            rows.push(
                row("The agent can write down how it did this, for the next job like it. You read it before it is saved.".into(), "That went well".into())
                    .child(small("offer-yes".into(), "Save as a skill").text_color(t.accent).tooltip(tip(t, "Uses your model once, like a message")).on_click(cx.listener(|this, _, _, cx| {
                        this.draft_skill();
                        cx.notify();
                    })))
                    .child(small("offer-no".into(), "No thanks").on_click(cx.listener(|this, _, _, cx| {
                        this.learn.offer = None;
                        cx.notify();
                    }))),
            );
        }
        for job in &self.learn.jobs {
            let id = job.id.clone();
            rows.push(
                row(job.command.chars().take(160).collect(), "Running in the background".into()).child(
                    small(SharedString::from(format!("stop-{}", job.id)), "Stop").aria_label(format!("Stop {}", job.command)).on_click(cx.listener(move |this, _, _, cx| {
                        if let Some(session) = this.session.clone() {
                            this.send_cmd(Cmd::Side { method: "POST", path: format!("/v1/sessions/{session}/jobs/{id}/stop"), body: json!({}), what: "learn-done".into() });
                        }
                        cx.notify();
                    })),
                ),
            );
        }
        (!rows.is_empty()).then(|| div().id("learn").flex_none().flex().flex_col().gap(px(6.)).mx(px(16.)).mb(px(8.)).max_h(px(220.)).overflow_y_scroll().children(rows).into_any_element())
    }

    pub(crate) fn memory_section(&self, t: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let hint = |text: String| div().text_size(px(12.)).text_color(t.muted).child(text);
        let Some(notes) = &self.learn.notes else {
            return match self.load_errors.get("notes") {
                Some(err) => div()
                    .flex()
                    .flex_col()
                    .items_start()
                    .gap(px(10.))
                    .child(div().text_color(t.danger).child(format!("Your notes did not load: {err}")))
                    .child(ghost(t, "notes-again", "Try again").on_click(cx.listener(|this, _, _, cx| {
                        this.load_errors.remove("notes");
                        this.load_notes();
                        cx.notify();
                    })))
                    .into_any_element(),
                None => widgets::skeleton(t, 4).into_any_element(),
            };
        };
        let folder = std::path::Path::new(&self.project_root).file_name().map(|name| name.to_string_lossy().into_owned()).unwrap_or_else(|| self.project_root.clone());
        let mut page = div().flex().flex_col();
        for draft in &notes.drafts {
            let open = self.learn.open.as_deref() == Some(draft.id.as_str());
            let (id, yes, no) = (draft.id.clone(), draft.id.clone(), draft.id.clone());
            page = page.child(
                div()
                    .mb(px(12.))
                    .p(px(12.))
                    .rounded(px(widgets::R_CARD))
                    .border_1()
                    .border_color(t.line)
                    .flex()
                    .flex_col()
                    .gap(px(10.))
                    .child(div().font_weight(FontWeight::SEMIBOLD).child(format!("New skill: {}", draft.name)))
                    .child(div().text_size(px(13.)).child(draft.description.clone()))
                    .when(draft.replaces, |el| el.child(hint("This replaces a skill the agent wrote before. The old one is kept as SKILL.previous.md.".into())))
                    .when(open, |el| {
                        el.child(div().id("draft-body").max_h(px(360.)).overflow_y_scroll().p(px(10.)).bg(t.panel_2).rounded(px(widgets::R_SMALL)).font_family(MONO).text_size(px(12.)).child(draft.body.clone()))
                    })
                    .child(
                        div()
                            .flex()
                            .gap(px(8.))
                            // Saving needs the text on screen first: agents will follow it later.
                            .child(primary(t, SharedString::from(format!("draft-yes-{id}")), "Save skill", open).on_click(cx.listener(move |this, _, _, cx| {
                                // The list is read once the engine has written the skill, in learn_answer.
                                if this.learn.open.as_deref() == Some(yes.as_str()) {
                                    this.learn("draft", json!({ "id": yes, "keep": true }));
                                }
                                cx.notify();
                            })))
                            .child(ghost(t, SharedString::from(format!("draft-open-{id}")), if open { "Close" } else { "Read it" }).on_click(cx.listener(move |this, _, _, cx| {
                                this.learn.open = if this.learn.open.as_deref() == Some(id.as_str()) { None } else { Some(id.clone()) };
                                cx.notify();
                            })))
                            .child(ghost(t, SharedString::from(format!("draft-no-{no}")), "Delete it").on_click(cx.listener(move |this, _, _, cx| {
                                this.learn("draft", json!({ "id": no, "keep": false }));
                                cx.notify();
                            }))),
                    ),
            );
        }
        for note in &notes.waiting {
            let (yes, no) = (note.id.clone(), note.id.clone());
            let old = notes.kept.iter().find(|kept| kept.id == note.replaces).map(|kept| format!("The agent proposes this in place of: {}", kept.text)).unwrap_or_else(|| "The agent proposes this. It is not used yet.".into());
            page = page.child(self.setting_row(
                t,
                &note.text,
                &old,
                div()
                    .flex()
                    .flex_none()
                    .gap(px(8.))
                    .child(ghost(t, SharedString::from(format!("wait-yes-{yes}")), "Remember").text_color(t.accent).on_click(cx.listener(move |this, _, _, cx| {
                        this.learn("decide", json!({ "id": yes, "keep": true }));
                        cx.notify();
                    })))
                    .child(ghost(t, SharedString::from(format!("wait-no-{no}")), "No").on_click(cx.listener(move |this, _, _, cx| {
                        this.learn("decide", json!({ "id": no, "keep": false }));
                        cx.notify();
                    }))),
            ));
        }
        page = page.child(div().mt(px(8.)).mb(px(4.)).font_weight(FontWeight::SEMIBOLD).child(format!("Remembered about {folder}")));
        page = page.child(hint("Agents get these notes with every message in this project. They are saved on this computer, outside the project folder, and sent to the model you use.".into()));
        if notes.kept.is_empty() {
            page = page.child(div().py(px(12.)).text_color(t.muted).child("Nothing yet. An agent may propose a note while it works, or write one below."));
        }
        for note in &notes.kept {
            let (change, text, forget) = (note.id.clone(), note.text.clone(), note.id.clone());
            page = page.child(self.setting_row(
                t,
                &note.text,
                "",
                div()
                    .flex()
                    .flex_none()
                    .gap(px(8.))
                    .child(ghost(t, SharedString::from(format!("note-change-{change}")), "Change").aria_label(format!("Change: {text}")).on_click(cx.listener(move |this, _, window, cx| {
                        this.learn.editing = Some(change.clone());
                        this.learn.input.update(cx, |input, cx| input.set_text(&text, cx));
                        let field = this.learn.input.read(cx).focus_handle(cx);
                        window.focus(&field, cx);
                        cx.notify();
                    })))
                    .child(ghost(t, SharedString::from(format!("note-forget-{forget}")), "Forget").on_click(cx.listener(move |this, _, _, cx| {
                        this.learn("forget", json!({ "id": forget }));
                        cx.notify();
                    }))),
            ));
        }
        let changing = self.learn.editing.is_some();
        let typed = !self.learn.input.read(cx).text().trim().is_empty();
        page.child(
            div()
                .mt(px(14.))
                .flex()
                .items_center()
                .gap(px(8.))
                .on_action(cx.listener(|this, _: &Submit, _, cx| {
                    this.save_note(cx);
                    cx.notify();
                }))
                .child(div().flex_1().min_w_0().rounded(px(widgets::R_SMALL)).border_1().border_color(t.line).overflow_hidden().child(self.learn.input.clone()))
                .child(primary(t, "note-save", if changing { "Save change" } else { "Remember" }, typed).on_click(cx.listener(|this, _, _, cx| {
                    this.save_note(cx);
                    cx.notify();
                })))
                .when(changing, |el| {
                    el.child(ghost(t, "note-cancel", "Cancel").on_click(cx.listener(|this, _, _, cx| {
                        this.learn.editing = None;
                        this.learn.input.update(cx, |input, cx| input.set_text("", cx));
                        cx.notify();
                    })))
                }),
        )
        .child(
            div()
                .mt(px(12.))
                .flex()
                .items_center()
                .gap(px(10.))
                .child(div().w(px(120.)).child(progress_bar(t, notes.used as f32 / notes.limit.max(1) as f32, t.accent)))
                .child(hint(format!("{} of {} characters used", notes.used, notes.limit))),
        )
        .into_any_element()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_notes_drafts_and_running_commands() {
        let notes = read_notes(&json!({ "kept": [{ "id": "n1", "text": "a" }], "waiting": [{ "id": "n2", "text": "b", "replaces": "n1" }], "drafts": [{ "id": "d", "name": "ship", "description": "x", "body": "y", "replaces": true }], "used": 1, "limit": 3000 }));
        assert_eq!(notes.waiting[0].replaces, "n1");
        assert!(notes.drafts[0].replaces);
        assert_eq!((notes.kept.len(), notes.used, notes.limit), (1, 1, 3000));
        assert_eq!(read_notes(&Value::Null), Notes::default());
        let jobs = read_running(&json!({ "jobs": [{ "id": "cmd_1", "command": "npm run dev", "running": true }, { "id": "cmd_2", "command": "x", "running": false }] }));
        assert_eq!(jobs, vec![Running { id: "cmd_1".into(), command: "npm run dev".into() }]);
    }
}
