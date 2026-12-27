//! "/" in the message box: the app's own commands, the engine's commands, and skills, found while you type.
//! Up and Down choose, Tab fills in, Enter runs. A command that takes a value lists its values next.
use super::*;
use models_view::provider_name;
use widgets::control;

/// Name, the value it takes ("" for none), and what it does.
const OWN: [(&str, &str, &str); 33] = [
    ("new", "", "Start a new chat"),
    ("model", "name", "Choose the model that answers"),
    ("effort", "level", "How long the model thinks before it answers"),
    ("mode", "ask, auto-edit or plan", "What the agent may do without asking"),
    ("compact", "", "Summarise older messages to make room"),
    ("stop", "", "Stop the agent's turn"),
    ("run", "script", "Run one of this project's scripts"),
    ("build", "", "Build this project"),
    ("test", "", "Run this project's tests"),
    ("review", "", "Ask the agent to review your uncommitted changes"),
    ("goal", "what to reach", "Set up a goal loop in Cowork"),
    ("compare", "model", "Ask another model the same thing, side by side"),
    ("open", "chat", "Go to another chat"),
    ("rename", "title", "Give this chat another name"),
    ("rewind", "", "See every step, and go back to one of your messages"),
    ("remember", "fact", "Keep a note about this project for later chats"),
    ("memory", "", "Read and change what agents remember here"),
    ("skill", "name", "Pin or unpin a skill for every message"),
    ("copy", "", "Start an agent in its own copy of the project"),
    ("diff", "", "Show what changed since the last commit"),
    ("commit", "", "Commit what is staged, with the message in the Git panel"),
    ("sync", "", "Pull and push"),
    ("terminal", "", "Open a new terminal"),
    ("map", "", "Show how the files refer to each other"),
    ("stats", "", "Show how many tokens your agents used"),
    ("theme", "dark, light or system", "Change the theme"),
    ("usage", "", "Tokens and cost"),
    ("local", "", "Connect LM Studio or Ollama, and download models"),
    ("keys", "", "Add or change API keys"),
    ("settings", "page", "Open a page of the settings"),
    ("update", "", "Look for a newer InfaixCode"),
    ("shortcuts", "", "Every keyboard shortcut"),
    ("help", "", "Every action, session and command"),
];
const SHOWN: usize = 8;

#[derive(Default)]
pub(crate) struct State {
    pick: usize,
    /// The arrows chose the row, so Enter means it.
    walked: bool,
    /// Escape closed the list for this text.
    closed: bool,
    seen: String,
}

#[derive(Clone, PartialEq, Debug)]
pub(crate) struct Row {
    /// What goes into the message box.
    fill: String,
    shown: String,
    about: String,
    kind: &'static str,
    /// Complete: Enter runs it.
    ready: bool,
    /// Found by its explanation only, or nothing was typed yet.
    guess: bool,
}

impl Row {
    #[cfg(test)]
    pub(crate) fn fill(&self) -> &str {
        &self.fill
    }
}

/// How well a name fits what was typed, lowest first. None when it does not.
pub(crate) fn fit(name: &str, about: &str, typed: &str) -> Option<u8> {
    let (name, typed) = (name.to_lowercase(), typed.trim().to_lowercase());
    if typed.is_empty() || name == typed {
        return Some(0);
    }
    if name.starts_with(&typed) {
        return Some(1);
    }
    if name.split([':', '-', '_', '/', ' ', '.']).any(|part| part.starts_with(&typed)) {
        return Some(2);
    }
    if name.contains(&typed) {
        return Some(3);
    }
    // Letters in order, as in "cmit" for "commit". The first letter has to be right, or everything matches.
    let mut letters = name.chars();
    if typed.len() > 1 && name.chars().next() == typed.chars().next() && typed.chars().all(|c| letters.any(|n| n == c)) {
        return Some(4);
    }
    let about = about.to_lowercase();
    (typed.len() > 2 && typed.split_whitespace().all(|word| about.contains(word) || name.contains(word))).then_some(5)
}

/// The word after "/" and what follows it, if this can be a command at all. "/usr/bin is missing" is not one.
pub(crate) fn parts(text: &str) -> Option<(&str, Option<&str>)> {
    let rest = text.strip_prefix('/').filter(|rest| !rest.trim_end().contains('\n'))?;
    let (word, after) = match rest.split_once(char::is_whitespace) {
        Some((word, after)) => (word, Some(after)),
        None => (rest, None),
    };
    word.chars().all(|c| c.is_alphanumeric() || matches!(c, '-' | ':' | '_' | '.')).then_some((word, after))
}

fn sorted(mut rows: Vec<(u8, u8, Row)>) -> Vec<Row> {
    // Stable: rows that fit equally well keep the order they were given in.
    rows.sort_by_key(|(fits, rank, _)| (*fits, *rank));
    rows.into_iter().map(|(_, _, row)| row).collect()
}

impl Shell {
    /// The rows under what is typed now.
    pub(crate) fn slash_rows(&self, cx: &App) -> Vec<Row> {
        if self.slash.closed || self.tab == Tab::Settings {
            return Vec::new();
        }
        let text = self.composer.read(cx).text().to_string();
        if text.contains('\n') {
            return Vec::new();
        }
        match parts(&text) {
            Some((word, None)) => self.slash_names(word),
            Some((word, Some(typed))) => self.slash_values(word, typed),
            None => Vec::new(),
        }
    }

    fn slash_names(&self, typed: &str) -> Vec<Row> {
        let mut rows = Vec::new();
        let mut taken: HashSet<&str> = HashSet::new();
        for (name, value, about) in OWN {
            if (name == "effort" && self.efforts().is_empty()) || (name == "stop" && !self.busy()) {
                continue;
            }
            taken.insert(name);
            if let Some(fits) = fit(name, about, typed) {
                let shown = if value.is_empty() { format!("/{name}") } else { format!("/{name} <{value}>") };
                rows.push((fits, 0, Row { fill: format!("/{name}"), shown, about: about.into(), kind: "", ready: value.is_empty(), guess: fits > 4 || typed.is_empty() }));
            }
        }
        for (name, about) in &self.commands {
            let bare = name.trim_start_matches('/');
            if let Some(fits) = fit(bare, about, typed).filter(|_| taken.insert(bare)) {
                rows.push((fits, 1, Row { fill: format!("/{bare}"), shown: format!("/{bare}"), about: about.clone(), kind: "command", ready: false, guess: false }));
            }
        }
        for skill in self.skills.iter().flatten() {
            if let Some(fits) = fit(&skill.id, &skill.description, typed).filter(|_| taken.insert(&skill.id)) {
                rows.push((fits, 2, Row { fill: format!("/{}", skill.id), shown: format!("/{}", skill.id), about: skill.description.clone(), kind: "skill", ready: false, guess: false }));
            }
        }
        sorted(rows)
    }

    /// What can follow a command, as value and explanation.
    fn slash_values(&self, name: &str, typed: &str) -> Vec<Row> {
        let mut options: Vec<(String, String)> = Vec::new();
        match name {
            "model" | "compare" => {
                let top = self.top_models();
                let rest = (0..self.models.len()).filter(|i| !top.contains(i));
                for i in top.iter().copied().chain(rest) {
                    let row = &self.models[i];
                    let provider = provider_name(models_view::provider_of(row));
                    let now = if i == self.model_idx { ", in use" } else { "" };
                    options.push((row.route.clone(), format!("{provider}{}{now}", if row.free { ", free" } else { "" })));
                }
            }
            "effort" => options.extend(self.efforts().iter().map(|level| (level.clone(), effort::about(level).to_string()))),
            "mode" => options.extend(prefs::MODES.iter().map(|(id, _, about)| (mode_word(id).to_string(), about.to_string()))),
            "run" => options.extend(self.studio.tasks.iter().map(|task| (task.name.clone(), if !task.missing.is_empty() { task.missing.clone() } else if task.name == task.command { String::new() } else { task.command.clone() }))),
            "open" => options.extend(self.sessions.iter().flatten().filter(|(id, title)| !self.gone(id) && !title.trim().is_empty()).map(|(_, title)| (title.clone(), String::new()))),
            "skill" => options.extend(self.skills.iter().flatten().map(|skill| (skill.id.clone(), if self.pinned.contains(&skill.id) { format!("Pinned. {}", skill.description) } else { skill.description.clone() }))),
            "theme" => options.extend([("dark", ""), ("light", ""), ("system", "Follows your computer")].map(|(a, b)| (a.to_string(), b.to_string()))),
            "settings" => options.extend(settings_view::SECTIONS.iter().map(|(id, _, about, _)| (id.to_string(), about.to_string()))),
            _ => return Vec::new(),
        }
        let row = |(value, about): (String, String)| (fit(&value, &about, typed), value, about);
        sorted(options.into_iter().map(row).filter_map(|(fits, value, about)| Some((fits?, 0, Row { fill: format!("/{name} {value}"), shown: value, about, kind: "", ready: true, guess: fits? > 4 || typed.trim().is_empty() }))).collect())
    }

    pub(crate) fn follow_slash(&mut self, cx: &App) {
        let text = self.composer.read(cx).text().to_string();
        if text == self.slash.seen {
            return;
        }
        // Skills are many, so they are read the first time somebody types "/".
        if text.starts_with('/') && self.skills.is_none() && !self.slash.seen.starts_with('/') && matches!(self.engine, Engine::Ready) {
            self.send_cmd(Cmd::Skills { root: self.project_root.clone() });
        }
        self.slash = State { seen: text, ..State::default() };
    }

    /// The row the list shows as picked. The list can shrink while it is open, so the pick is kept inside it, as it is drawn.
    fn picked_row(&self, cx: &App) -> Option<Row> {
        let rows = self.slash_rows(cx);
        let at = self.slash.pick.min(rows.len().checked_sub(1)?);
        rows.into_iter().nth(at)
    }

    pub(crate) fn walk_slash(&mut self, by: isize, cx: &mut Context<Self>) -> bool {
        let count = self.slash_rows(cx).len() as isize;
        if count > 0 {
            let at = self.slash.pick.min(count as usize - 1) as isize;
            self.slash.pick = (at + by).rem_euclid(count) as usize;
            self.slash.walked = true;
            cx.notify();
        }
        count > 0
    }

    pub(crate) fn close_slash(&mut self, cx: &mut Context<Self>) -> bool {
        let open = !self.slash_rows(cx).is_empty();
        self.slash.closed |= open;
        open
    }

    /// Tab: puts the row into the box without running it.
    pub(crate) fn fill_slash(&mut self, cx: &mut Context<Self>) -> bool {
        let Some(row) = self.picked_row(cx) else { return false };
        let text = if row.ready { row.fill } else { format!("{} ", row.fill) };
        self.composer.update(cx, |input, cx| input.set_text(&text, cx));
        cx.notify();
        true
    }

    /// Enter. True when the message box held a command and nothing is left to send.
    pub(crate) fn enter_slash(&mut self, window: &mut Window, cx: &mut Context<Self>) -> bool {
        let mut text = self.composer.read(cx).text().trim().to_string();
        if let Some(row) = self.picked_row(cx) {
            if !row.ready || (row.guess && !self.slash.walked) {
                return self.fill_slash(cx);
            }
            text = row.fill;
        }
        let Some((word, rest)) = parts(&text) else { return false };
        let rest = rest.unwrap_or("").trim().to_string();
        // "/build the login page" is a wish, not the command: a command that takes nothing stands alone.
        if !OWN.iter().any(|(name, value, _)| *name == word && (rest.is_empty() || !value.is_empty())) {
            let known = self.commands.iter().any(|(name, _)| name.trim_start_matches('/') == word) || self.is_skill(word);
            if !known && !word.is_empty() && !text.contains(char::is_whitespace) && word.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | ':' | '_')) {
                self.toast(format!("There is no command /{word}. Type / to see them all."), Tone::Info);
                return true;
            }
            return false; // the engine's own, a skill, or plain words
        }
        let word = word.to_string();
        self.composer.update(cx, |input, cx| input.set_text("", cx));
        if let Err(why) = self.run_slash(&word, &rest, window, cx) {
            self.composer.update(cx, |input, cx| input.set_text(&text, cx));
            self.toast(why, Tone::Info);
        }
        cx.notify();
        true
    }

    pub(crate) fn is_skill(&self, word: &str) -> bool {
        self.skills.iter().flatten().any(|skill| skill.id == word)
    }

    /// "/name do this" with a skill's name: the words, and the skill for this message only.
    pub(crate) fn skill_in(&self, text: &str) -> Option<(String, String)> {
        let (word, rest) = parts(text)?;
        let rest = rest.unwrap_or("").trim();
        (self.is_skill(word) && !self.commands.iter().any(|(name, _)| name.trim_start_matches('/') == word)).then(|| {
            let say = if rest.is_empty() { format!("Use the skill {word} on what we are working on.") } else { rest.to_string() };
            (word.to_string(), say)
        })
    }

    fn run_slash(&mut self, name: &str, value: &str, window: &mut Window, cx: &mut Context<Self>) -> Result<(), String> {
        let need = |what: &str| if value.is_empty() { Err(format!("Add {what} after /{name}.")) } else { Ok(()) };
        match name {
            "new" => self.new_session(window, cx),
            "model" | "compare" => {
                if value.is_empty() {
                    self.open_models_for(if name == "model" { chats::PickFor::Chat } else { chats::PickFor::Compare }, window, cx);
                    return Ok(());
                }
                let at = self.models.iter().position(|row| row.route == value || row.label == value).ok_or("No model has that name. Type a part of it to see the ones that fit.")?;
                self.picking = if name == "model" { chats::PickFor::Chat } else { chats::PickFor::Compare };
                self.choose_model(at, window, cx);
            }
            "effort" => {
                need("a level")?;
                let level = self.efforts().iter().find(|level| *level == value).cloned().ok_or("This model does not have that level.")?;
                self.set_effort(Some(level));
            }
            "mode" => {
                need("ask, auto-edit or plan")?;
                let (id, label, _) = prefs::MODES.iter().find(|(id, ..)| mode_word(id) == value || *id == value).ok_or("Modes are ask, auto-edit and plan.")?;
                self.set_mode(id);
                self.toast(format!("Mode: {label}"), Tone::Ok);
            }
            "compact" => self.compact_now(),
            "stop" => self.stop_turn(),
            "run" => {
                need("a script")?;
                let command = self.studio.tasks.iter().find(|task| task.name == value).map(|task| task.command.clone()).ok_or("This project has no script with that name.")?;
                self.run_command(command, window, cx);
            }
            "build" | "test" => {
                let command = self.usual_task(name).ok_or_else(|| self.no_task(name))?;
                self.run_command(command, window, cx);
            }
            "review" => self.tell_agent(panels::REVIEW, window, cx),
            "goal" => {
                self.composer.update(cx, |input, cx| input.set_text(value, cx));
                self.crew.place = flow_view::Place::Loop;
                self.set_tab(Tab::Cowork);
                window.focus(&self.composer.focus_handle(cx), cx);
            }
            "open" => {
                need("a part of the chat's title")?;
                let id = self.sessions.iter().flatten().find(|(_, title)| title == value).map(|(id, _)| id.clone()).ok_or("No chat has that title.")?;
                self.open_session(id);
            }
            "rename" => {
                need("the new title")?;
                let id = self.session.clone().ok_or("Send a message first, then the chat can be renamed.")?;
                self.rename_chat(id, value.to_string());
            }
            "rewind" => self.show_activity(window, cx),
            "remember" => {
                need("the fact")?;
                self.learn("note", json!({ "text": value }));
                self.toast("Agents will know this in every chat of this project.", Tone::Ok);
            }
            "skill" => {
                need("a skill")?;
                if !self.is_skill(value) {
                    return Err("No skill has that name.".into());
                }
                self.pin_skill(value);
            }
            "copy" => self.new_copy(),
            "diff" => self.show_view(View::Git, window, cx),
            "commit" => self.perform(&What::Commit, window, cx),
            "sync" => self.perform(&What::Sync, window, cx),
            "terminal" => self.perform(&What::NewTerminal, window, cx),
            "map" => self.set_tab(Tab::Map),
            "stats" => self.set_tab(Tab::Stats),
            "theme" => {
                need("dark, light or system")?;
                if !["dark", "light", "system"].contains(&value) {
                    return Err("Themes are dark, light and system. Others are under Settings, Appearance.".into());
                }
                self.use_theme(value, window, cx);
            }
            "settings" => {
                let page = settings_view::SECTIONS.iter().find(|(id, ..)| *id == value).map_or("profile", |(id, ..)| *id);
                self.perform(&What::Settings(page), window, cx);
            }
            "memory" | "local" => self.perform(&What::Settings(if name == "local" { "local" } else { "memory" }), window, cx),
            "usage" => self.perform(&What::Settings("spend"), window, cx),
            "shortcuts" => self.perform(&What::Settings("keys"), window, cx),
            "keys" => self.perform(&What::Keys, window, cx),
            "update" => self.perform(&What::CheckUpdate, window, cx),
            _ => self.open_menu(window, cx),
        }
        Ok(())
    }

    pub(crate) fn slash_list(&self, t: &Theme, cx: &mut Context<Self>) -> Option<AnyElement> {
        let rows = self.slash_rows(cx);
        if rows.is_empty() {
            return None;
        }
        let count = rows.len();
        let pick = self.slash.pick.min(count - 1);
        let from = (pick + 1).saturating_sub(SHOWN);
        let hover = t.panel_2;
        let keys = |key: &'static str, does: &'static str| div().flex().items_center().gap(px(5.)).child(menu_view::key_hint(t, key)).child(does);
        Some(
            div()
                .id("slash")
                .role(gpui::Role::ListBox)
                .aria_label("Commands")
                .border_b_1()
                .border_color(t.line)
                .p(px(4.))
                .children(rows.into_iter().enumerate().skip(from).take(SHOWN).map(|(at, row)| {
                    let on = at == pick;
                    control(t, SharedString::from(format!("slash-{at}")), format!("{}. {}", row.shown, row.about))
                        .role(gpui::Role::ListBoxOption)
                        .aria_selected(on)
                        .h(px(28.))
                        .px(px(8.))
                        .border_1()
                        .border_color(alpha(t.line, 0.))
                        .flex()
                        .items_center()
                        .gap(px(10.))
                        .rounded(px(widgets::R_SMALL))
                        .text_size(px(13.))
                        .when(on, |el| el.bg(alpha(t.accent, 0.18)))
                        .hover(move |style| style.bg(hover))
                        .child(div().flex_none().max_w(px(320.)).truncate().child(row.shown))
                        .child(div().flex_1().min_w_0().truncate().text_size(px(12.)).text_color(t.muted).child(row.about))
                        .when(!row.kind.is_empty(), |el| el.child(div().flex_none().text_size(px(12.)).text_color(t.muted).child(row.kind)))
                        .on_click(cx.listener(move |this, _, window, cx| {
                            (this.slash.pick, this.slash.walked) = (at, true);
                            this.enter_slash(window, cx);
                            window.focus(&this.composer.focus_handle(cx), cx);
                            cx.notify();
                        }))
                }))
                .child(
                    div()
                        .px(px(8.))
                        .pt(px(4.))
                        .flex()
                        .items_center()
                        .gap(px(12.))
                        .text_size(px(12.))
                        .text_color(t.muted)
                        .child(div().flex_1().child(format!("{} of {count}", pick + 1)))
                        .child(keys("Tab", "fill in"))
                        .child(keys("Enter", "choose")),
                )
                .into_any_element(),
        )
    }
}

fn mode_word(id: &str) -> &str {
    match id {
        "default" => "ask",
        "accept-edits" => "auto-edit",
        other => other,
    }
}

#[cfg(test)]
mod tests {
    use super::{OWN, fit, parts};

    #[test]
    fn the_closest_name_comes_first() {
        let best = |typed: &str| {
            let mut found: Vec<_> = OWN.iter().filter_map(|(name, _, about)| Some((fit(name, about, typed)?, *name))).collect();
            found.sort_by_key(|(fits, _)| *fits);
            found.first().map(|(_, name)| *name)
        };
        assert_eq!(best("mo"), Some("model"));
        assert_eq!(best("eff"), Some("effort"));
        assert_eq!(best("cmit"), Some("commit"));
        assert_eq!(best("cost"), Some("usage"));
        assert_eq!(best("zzz"), None);
        assert!(fit("ecc:code-review", "", "review") < fit("preview", "", "review"));
    }

    #[test]
    fn a_path_or_a_sentence_is_no_command() {
        assert_eq!(parts("/model"), Some(("model", None)));
        assert_eq!(parts("/model gpt x"), Some(("model", Some("gpt x"))));
        assert_eq!(parts("/usr/bin is missing"), None);
        assert_eq!(parts("see /model"), None);
        assert_eq!(parts("/new\nplease fix this"), None);
    }

    #[test]
    fn names_are_used_once() {
        let mut names: Vec<_> = OWN.iter().map(|(name, ..)| name).collect();
        names.sort();
        names.dedup();
        assert_eq!(names.len(), OWN.len());
    }
}
