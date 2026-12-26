//! Command menu (Ctrl+K): one search box over actions, sessions, and the engine's commands, each with its shortcut.
use super::*;
use crate::models_view::matches;
use widgets::control;

const LIMIT: usize = 40;

#[derive(Clone)]
pub(crate) enum Act {
    Show(Tab),
    NewSession,
    Theme,
    Motion,
    Activity,
    Voice,
    Skills,
    FindFile,
    Models,
    Stop,
    Back,
    Session(String),
    Command(String),
    Run(String),
}

pub(crate) struct Entry {
    kind: &'static str,
    label: String,
    note: String,
    keys: &'static str,
    pub(crate) act: Act,
}

/// A keyboard shortcut, drawn as a key cap.
pub(crate) fn key_hint(t: &Theme, keys: &'static str) -> gpui::Div {
    div()
        .flex_none()
        .px(px(6.))
        .py(px(1.))
        .rounded(px(widgets::R_SMALL))
        .border_1()
        .border_color(t.edge())
        .bg(t.bg_soft)
        .font_family(MONO)
        .text_size(px(12.))
        .text_color(t.muted)
        .child(widgets::shortcut(keys))
}

impl Shell {
    pub(crate) fn open_menu(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let open = !self.palette;
        self.close_sheets();
        self.palette = open;
        self.pick = 0;
        if open {
            self.sheet_opened();
            self.menu_query.update(cx, |input, cx| input.set_text("", cx));
            window.focus(&self.menu_query.focus_handle(cx), cx);
        } else {
            window.focus(&self.composer.focus_handle(cx), cx);
        }
    }

    pub(crate) fn menu_entries(&self, cx: &App) -> Vec<Entry> {
        let action = |label: &str, keys, act| Entry { kind: "Action", label: label.into(), note: String::new(), keys, act };
        let mut all = vec![
            action("New session", "Ctrl+Shift+N", Act::NewSession),
            action("Choose model", "Ctrl+Shift+M", Act::Models),
            action("Find file", "Ctrl+P", Act::FindFile),
            action("Choose skills", "Ctrl+/", Act::Skills),
            action("Go to the editor", "Ctrl+1", Act::Show(Tab::Dev)),
            action("Go to Chat", "Ctrl+2", Act::Show(Tab::Chat)),
            action("Go to Cowork", "Ctrl+3", Act::Show(Tab::Cowork)),
            action("Go to the map", "Ctrl+4", Act::Show(Tab::Map)),
            action("Go to the Marketplace", "Ctrl+5", Act::Show(Tab::Market)),
            action("Go to Stats", "Ctrl+6", Act::Show(Tab::Stats)),
            action("Show activity", "Ctrl+Shift+A", Act::Activity),
            action("Open settings", "Ctrl+,", Act::Show(Tab::Settings)),
            action(self.skin.switch_label(), "Ctrl+T", Act::Theme),
            action(if self.reduced { "Turn motion on" } else { "Reduce motion" }, "Ctrl+M", Act::Motion),
        ];
        {
            all.push(action(if self.voice.listening() { "Stop voice input" } else { "Start voice input" }, "Ctrl+Space", Act::Voice));
        }
        if self.busy() {
            all.insert(0, action("Stop this turn", "Ctrl+.", Act::Stop));
        }
        if let Some((place, _)) = self.back.last() {
            all.push(action(&format!("Back to {}", place.name()), "Alt+Left", Act::Back));
        }
        // Everything in the menus at the top, so one box finds it all.
        let known: HashSet<String> = all.iter().map(|entry| entry.label.to_lowercase()).collect();
        for (menu, items) in self.menus() {
            for item in items {
                if item.action.is_some() && !known.contains(&item.label.to_lowercase()) {
                    all.push(Entry { kind: menu, act: Act::Run(format!("{menu}/{}", item.label)), label: item.label, note: String::new(), keys: item.keys });
                }
            }
        }
        for (id, title) in self.sessions.iter().flatten().filter(|(id, _)| !self.gone(id)) {
            all.push(Entry { kind: "Session", label: if title.trim().is_empty() { id.clone() } else { title.clone() }, note: String::new(), keys: "", act: Act::Session(id.clone()) });
        }
        for (name, note) in &self.commands {
            all.push(Entry { kind: "Command", label: name.clone(), note: note.clone(), keys: "", act: Act::Command(name.clone()) });
        }
        let query = self.menu_query.read(cx).text().to_string();
        all.retain(|entry| matches(&format!("{} {} {}", entry.label, entry.note, entry.kind), &query));
        // An exact name first, then names that match, then entries where only the description does.
        let exact = query.trim().trim_start_matches('/').to_lowercase();
        all.sort_by_key(|entry| (entry.label.trim_start_matches('/').to_lowercase() != exact, !matches(&entry.label, &query)));
        all.truncate(LIMIT);
        all
    }

    pub(crate) fn run_act(&mut self, act: Act, window: &mut Window, cx: &mut Context<Self>) {
        self.close_sheets();
        window.focus(&self.composer.focus_handle(cx), cx);
        match act {
            Act::Show(tab) => self.set_tab(tab),
            Act::NewSession => self.new_session(window, cx),
            Act::Theme => self.toggle_theme(cx),
            Act::Activity => self.show_activity(window, cx),
            Act::Motion => self.reduced = !self.reduced,
            Act::Voice => self.toggle_voice(cx),
            Act::Skills => self.open_skills(window, cx),
            Act::FindFile => self.open_quick(window, cx),
            Act::Models => self.open_models(window, cx),
            Act::Stop => self.stop_turn(),
            Act::Back => self.go_back(),
            Act::Session(id) => {
                self.set_tab(Tab::Chat);
                self.open_session(id);
            }
            Act::Run(path) => {
                let found = self.menus().into_iter().flat_map(|(menu, items)| items.into_iter().map(move |item| (format!("{menu}/{}", item.label), item.action))).find(|(name, _)| *name == path);
                if let Some((_, Some(action))) = found {
                    self.run_item(action, window, cx);
                }
            }
            // Commands take words after them, so the box gets the name and you press Enter.
            Act::Command(name) => {
                if self.tab == Tab::Settings {
                    self.set_tab(Tab::Chat);
                }
                self.composer.update(cx, |input, cx| input.set_text(&format!("{name} "), cx));
            }
        }
    }

    pub(crate) fn menu_sheet(&self, t: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let entries = self.menu_entries(cx);
        let mut list = div().flex().flex_col();
        if entries.is_empty() {
            list = list.child(div().p(px(14.)).text_color(t.muted).child("Nothing matches. Try fewer words."));
        }
        let mut kind = "";
        for (at, entry) in entries.into_iter().enumerate() {
            if entry.kind != kind {
                kind = entry.kind;
                list = list.child(div().px(px(14.)).pt(px(10.)).pb(px(4.)).child(label(t, kind)));
            }
            let hover = t.panel_2;
            let act = entry.act;
            list = list.child(
                control(t, SharedString::from(format!("menu-{at}")), entry.label.clone())
                    .px(px(14.))
                    .py(px(6.))
                    .border_1()
                    .border_color(alpha(t.line, 0.0))
                    .flex()
                    .items_center()
                    .gap(px(10.))
                    .when(at == self.pick, |el| el.bg(hover))
                    .hover(move |style| style.bg(hover))
                    .child(div().flex_none().max_w(px(300.)).truncate().child(entry.label))
                    .child(div().flex_1().min_w_0().truncate().text_size(px(12.)).text_color(t.muted).child(entry.note))
                    .when(!entry.keys.is_empty(), |el| el.child(key_hint(t, entry.keys)))
                    .on_click(cx.listener(move |this, _, window, cx| {
                        this.run_act(act.clone(), window, cx);
                        cx.notify();
                    })),
            );
        }
        let sheet = div()
            .id("menu-sheet")
            .role(gpui::Role::Dialog)
            .aria_label("Commands")
            .w(px(600.))
            .max_h(px(480.))
            .child(
                div().px(px(10.)).pb(px(10.)).border_b_1().border_color(t.line).child(
                    div().rounded(px(widgets::R_SMALL)).border_1().border_color(t.accent).overflow_hidden().child(self.menu_query.clone()),
                ),
            )
            .child(div().id("menu-list").flex_1().min_h_0().overflow_y_scroll().pb(px(6.)).child(list));
        self.backdrop(t, sheet, cx)
    }
}
