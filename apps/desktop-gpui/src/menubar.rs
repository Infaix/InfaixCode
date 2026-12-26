//! The bar at the top (File, Edit, Selection, View, Go, Run, Terminal, Help), its menus, and the status bar below.
//! A menu entry runs the same action as its shortcut, on whatever had the keyboard before the menu opened.
use super::*;
use crate::docks::{Dock, View};
use gpui::Action;

use widgets::control;

/// Things the window does that need no action type of their own.
#[derive(Clone, PartialEq, Debug)]
pub enum What {
    NewFile,
    OpenFolder,
    SaveAll,
    CloseAll,
    Show(View),
    Dock(Dock),
    ResetLayout,
    Split,
    GoLine,
    Problem(bool),
    /// Types into a new terminal.
    Task(String),
    /// One of the project's scripts: builds and tests list their errors, the rest runs in a terminal.
    Script(String),
    Commit,
    Push,
    Pull,
    Sync,
    Fetch,
    SignIn,
    NewTerminal,
    CloseTerminal,
    Settings(&'static str),
    Suggestions,
    CheckUpdate,
    Keys,
    Link(&'static str),
    TextSize(i8),
    /// Goes to the agent's next or previous change in the open file.
    Change(isize),
    /// Keeps or undoes the change on screen.
    Settle(bool),
    NewCopy,
    Menu,
}

#[derive(Clone, PartialEq, Action)]
#[action(namespace = shell, no_json)]
pub struct Do(pub What);

pub(crate) struct Item {
    pub label: String,
    pub keys: &'static str,
    /// None draws a line between groups.
    pub action: Option<Box<dyn Action>>,
    pub on: Option<bool>,
}

fn item(label: impl Into<String>, keys: &'static str, action: impl Action) -> Item {
    Item { label: label.into(), keys, action: Some(Box::new(action)), on: None }
}

fn check(label: &str, keys: &'static str, on: bool, action: impl Action) -> Item {
    Item { on: Some(on), ..item(label, keys, action) }
}

fn gap() -> Item {
    Item { label: String::new(), keys: "", action: None, on: None }
}

/// One line of a menu.
pub(crate) fn row(t: &Theme, id: impl Into<gpui::ElementId>, label: impl Into<SharedString>, keys: &'static str) -> gpui::Stateful<gpui::Div> {
    let label = label.into();
    let hover = alpha(t.accent, 0.22);
    div()
        .id(id)
        .role(gpui::Role::MenuItem)
        .aria_label(label.clone())
        .h(px(26.))
        .flex_none()
        .px(px(10.))
        .flex()
        .items_center()
        .gap(px(24.))
        .rounded(px(widgets::R_SMALL))
        .text_size(px(13.))
        .cursor_pointer()
        .hover(move |style| style.bg(hover))
        .child(div().flex_1().child(label))
        .when(!keys.is_empty(), |el| el.child(div().text_size(px(12.)).text_color(t.muted).child(widgets::shortcut(keys))))
}

/// A floating list at a point. A click anywhere else closes it.
pub(crate) fn popup(t: &Theme, at: gpui::Point<gpui::Pixels>, rows: Vec<gpui::Stateful<gpui::Div>>, close: impl Fn(&MouseDownEvent, &mut Window, &mut App) + 'static) -> AnyElement {
    gpui::deferred(
        gpui::anchored().position(at).snap_to_window().child(
            div()
                .id("popup")
                .role(gpui::Role::Menu)
                .occlude()
                .min_w(px(200.))
                .p(px(4.))
                .rounded(px(widgets::R_CARD))
                .bg(t.panel_2)
                .border_1()
                .border_color(t.line)
                .shadow_lg()
                .flex()
                .flex_col()
                .children(rows)
                .on_mouse_down_out(close),
        ),
    )
    .with_priority(3)
    .into_any_element()
}

impl Shell {
    pub(crate) fn menus(&self) -> Vec<(&'static str, Vec<Item>)> {
        let show = |view: View, keys| check(view.name(), keys, self.shows(view), Do(What::Show(view)));
        let mut run: Vec<Item> = Vec::new();
        for (kind, label) in [("build", "Build"), ("run", "Run"), ("test", "Run tests")] {
            if let Some(command) = self.usual_task(kind) {
                run.push(item(label, "", Do(What::Script(command))));
            }
        }
        if !run.is_empty() {
            run.push(gap());
        }
        run.extend(self.studio.tasks.iter().take(18).map(|task| item(if task.missing.is_empty() { task.name.clone() } else { format!("{} (not installed)", task.name) }, "", Do(What::Script(task.command.clone())))));
        if run.is_empty() {
            run.push(item("No scripts found. Open a terminal", "", Do(What::NewTerminal)));
        }
        run.extend([gap(), item("Stop the agent's turn", "Ctrl+.", StopTurn)]);
        vec![
            (
                "File",
                vec![
                    item("New file", "", Do(What::NewFile)),
                    item("Open file by name", "Ctrl+P", QuickOpen),
                    item("Open folder in a new window", "", Do(What::OpenFolder)),
                    gap(),
                    item("Save", "Ctrl+S", SaveFile),
                    item("Save all", "Ctrl+Alt+S", Do(What::SaveAll)),
                    check("Save automatically", "", self.prefs.auto_save, Do(What::Settings("files"))),
                    gap(),
                    item("Close file", "Ctrl+W", CloseFile),
                    item("Close all files", "", Do(What::CloseAll)),
                    gap(),
                    item("Settings", "Ctrl+,", ShowSettings),
                    item("Quit", "Ctrl+Q", Quit),
                ],
            ),
            (
                "Edit",
                vec![
                    item("Undo", "Ctrl+Z", editor::Undo),
                    item("Redo", "Ctrl+Shift+Z", editor::Redo),
                    gap(),
                    item("Cut", "Ctrl+X", input::Cut),
                    item("Copy", "Ctrl+C", input::Copy),
                    item("Paste", "Ctrl+V", input::Paste),
                    gap(),
                    item("Find in file", "Ctrl+F", editor::Find),
                    item("Find and replace in all files", "Ctrl+Shift+F", Do(What::Show(View::Search))),
                    gap(),
                    item("Comment or uncomment lines", "Ctrl+/", editor::Comment),
                    item("Rename symbol", "F2", editor::RenameSymbol),
                    item("Format file", "Shift+Alt+F", editor::FormatFile),
                    item("Edit with the agent", "Ctrl+I", editor::EditWithAgent),
                    check("Suggest code while typing", "", self.prefs.suggest, Do(What::Suggestions)),
                ],
            ),
            (
                "Selection",
                vec![
                    item("Select all", "Ctrl+A", input::SelectAll),
                    item("Select line", "", editor::SelectLine),
                    gap(),
                    item("Add cursor above", "Ctrl+Alt+Up", editor::CaretAbove),
                    item("Add cursor below", "Ctrl+Alt+Down", editor::CaretBelow),
                    item("Add next match", "Ctrl+D", editor::AddNextMatch),
                    item("Select every match", "Ctrl+Shift+L", editor::SelectMatches),
                    gap(),
                    item("Duplicate line", "Shift+Alt+Down", editor::DuplicateLines),
                    item("Delete line", "Ctrl+Shift+K", editor::DeleteLines),
                    item("Join lines", "", editor::JoinLines),
                    item("Sort lines", "", editor::SortLines),
                    item("Upper case", "", editor::UpperCase),
                    item("Lower case", "", editor::LowerCase),
                    gap(),
                    item("Add selection to the message", "", AddSelection),
                ],
            ),
            (
                "View",
                vec![
                    item("All commands", "Ctrl+K", ToggleCommands),
                    gap(),
                    show(View::Files, "Ctrl+Shift+E"),
                    show(View::Search, "Ctrl+Shift+F"),
                    show(View::Git, "Ctrl+Shift+G"),
                    show(View::Extensions, "Ctrl+Shift+X"),
                    show(View::Outline, "Ctrl+Shift+O"),
                    show(View::Agent, "Ctrl+L"),
                    show(View::Terminal, "Ctrl+J"),
                    show(View::Activity, "Ctrl+Shift+A"),
                    show(View::Problems, ""),
                    gap(),
                    check("Left panel", "Ctrl+B", self.prefs.rail_open, Do(What::Dock(Dock::Left))),
                    check("Right panel", "Ctrl+Alt+B", self.prefs.agent_open, Do(What::Dock(Dock::Right))),
                    check("Bottom panel", "", self.prefs.term_open, Do(What::Dock(Dock::Bottom))),
                    check("Split the editor", "Ctrl+\\", self.studio.right.is_some(), Do(What::Split)),
                    item("Reset the layout", "", Do(What::ResetLayout)),
                    gap(),
                    item("Fold", "Ctrl+Shift+[", editor::Fold),
                    item("Unfold", "Ctrl+Shift+]", editor::Unfold),
                    item("Fold all", "", editor::FoldAll),
                    item("Unfold all", "", editor::UnfoldAll),
                    gap(),
                    item("Bigger code", "Ctrl+=", Do(What::TextSize(1))),
                    item("Smaller code", "Ctrl+-", Do(What::TextSize(-1))),
                    item(self.skin.switch_label(), "Ctrl+T", ToggleTheme),
                ],
            ),
            (
                "Go",
                vec![
                    item("Back", "Alt+Left", GoBack),
                    gap(),
                    item("Go to file", "Ctrl+P", QuickOpen),
                    item("Go to line", "Ctrl+G", Do(What::GoLine)),
                    item("Go to definition", "F12", editor::GoToDefinition),
                    item("Find all references", "Shift+F12", editor::FindReferences),
                    item("Go to matching bracket", "Ctrl+Shift+\\", editor::GoToBracket),
                    item("Outline of this file", "Ctrl+Shift+O", Do(What::Show(View::Outline))),
                    gap(),
                    item("Next problem", "F8", Do(What::Problem(true))),
                    item("Previous problem", "Shift+F8", Do(What::Problem(false))),
                    item("Next agent change", "Alt+J", Do(What::Change(1))),
                    item("Previous agent change", "Alt+K", Do(What::Change(-1))),
                    gap(),
                    item("Next file", "Ctrl+Tab", NextFile),
                    item("Previous file", "Ctrl+Shift+Tab", PreviousFile),
                    gap(),
                    item("Editor", "Ctrl+1", ShowDev),
                    item("Chat", "Ctrl+2", ShowChat),
                    item("Cowork", "Ctrl+3", ShowCowork),
                    item("Map", "Ctrl+4", ShowMap),
                    item("Marketplace", "Ctrl+5", ShowMarket),
                ],
            ),
            ("Run", run),
            (
                "Terminal",
                vec![
                    item("Show or hide the terminal", "Ctrl+J", ToggleTerminal),
                    item("New agent in a copy", "", Do(What::NewCopy)),
                    gap(),
                    item("New terminal", "Ctrl+Shift+J", Do(What::NewTerminal)),
                    item("Close this terminal", "", Do(What::CloseTerminal)),
                    gap(),
                    item("Commit", "", Do(What::Commit)),
                    item("Sync with GitHub", "", Do(What::Sync)),
                    item("Push", "", Do(What::Push)),
                    item("Pull", "", Do(What::Pull)),
                    item("Fetch", "", Do(What::Fetch)),
                    item("Sign in to GitHub", "", Do(What::SignIn)),
                ],
            ),
            (
                "Help",
                vec![
                    item("Keyboard shortcuts", "", Do(What::Settings("keys"))),
                    item("Check for updates", "", Do(What::CheckUpdate)),
                    item("API keys", "", Do(What::Keys)),
                    gap(),
                    item("InfaixCode on GitHub", "", Do(What::Link("https://github.com/Infaix/InfaixCode"))),
                    item("Report a problem", "", Do(What::Link("https://github.com/Infaix/InfaixCode/issues"))),
                    item("About", "", Do(What::Settings("about"))),
                ],
            ),
        ]
    }

    pub(crate) fn open_bar(&mut self, at: Option<usize>, window: &mut Window, cx: &mut Context<Self>) {
        if self.studio.menu.is_none() && at.is_some() {
            self.studio.before_menu = window.focused(cx).filter(|focus| *focus != self.studio.bar);
        }
        self.studio.menu = at;
        self.studio.menu_pick = 0;
        match at {
            Some(_) => window.focus(&self.studio.bar.clone(), cx),
            None => {
                if let Some(focus) = self.studio.before_menu.take() {
                    window.focus(&focus, cx);
                }
            }
        }
        cx.notify();
    }

    pub(crate) fn run_item(&mut self, action: Box<dyn Action>, window: &mut Window, cx: &mut Context<Self>) {
        self.open_bar(None, window, cx);
        let name = action.name();
        // Editor commands work on the open file even when the keyboard was elsewhere, such as in the message box.
        let own_field = matches!(name, "input::Cut" | "input::Copy" | "input::Paste" | "input::SelectAll");
        if name.starts_with("editor::") || (own_field && window.focused(cx).is_none()) {
            self.set_tab(Tab::Dev);
            self.focus_main(window, cx);
        }
        // After this frame, when the focus has moved.
        cx.defer_in(window, move |_, window, cx| window.dispatch_action(action, cx));
    }

    fn bar_key(&mut self, event: &gpui::KeyDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        let Some(open) = self.studio.menu else { return };
        let menus = self.menus();
        let live: Vec<usize> = menus[open].1.iter().enumerate().filter(|(_, item)| item.action.is_some()).map(|(at, _)| at).collect();
        let spot = live.iter().position(|at| *at == self.studio.menu_pick).unwrap_or(0);
        match event.keystroke.key.as_str() {
            "left" => self.open_bar(Some((open + menus.len() - 1) % menus.len()), window, cx),
            "right" => self.open_bar(Some((open + 1) % menus.len()), window, cx),
            "down" => self.studio.menu_pick = live[(spot + 1) % live.len()],
            "up" => self.studio.menu_pick = live[(spot + live.len() - 1) % live.len()],
            "escape" | "tab" => self.open_bar(None, window, cx),
            "enter" | "space" => {
                if let Some(action) = menus.into_iter().nth(open).and_then(|(_, items)| items.into_iter().nth(live[spot])).and_then(|item| item.action) {
                    self.run_item(action, window, cx);
                }
            }
            _ => return,
        }
        cx.stop_propagation();
        cx.notify();
    }

    /// The menu names, and the open menu below its name.
    pub(crate) fn menu_bar(&self, t: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let hover = t.panel;
        let names = self.menus().into_iter().enumerate().map(|(at, (name, items))| {
            let open = self.studio.menu == Some(at);
            let list = open.then(|| {
                let rows = items.into_iter().enumerate().map(|(index, item)| {
                    let Some(action) = item.action else {
                        return div().id(("gap", index)).h(px(1.)).flex_none().my(px(4.)).mx(px(6.)).bg(t.line);
                    };
                    let run = std::cell::RefCell::new(Some(action));
                    let label = match item.on {
                        Some(on) => format!("{}  {}", if on { "✓" } else { "\u{2003}" }, item.label),
                        None => item.label,
                    };
                    row(t, ("item", index), label, item.keys)
                        .when(index == self.studio.menu_pick, |el| el.bg(alpha(t.accent, 0.14)))
                        .on_click(cx.listener(move |this, _, window, cx| {
                            if let Some(action) = run.take() {
                                this.run_item(action, window, cx);
                            }
                        }))
                });
                let rows: Vec<_> = rows.collect();
                gpui::deferred(
                    gpui::anchored().snap_to_window().child(
                        div()
                            .id("menu")
                            .role(gpui::Role::Menu)
                            .aria_label(name)
                            .occlude()
                            .mt(px(30.))
                            .min_w(px(270.))
                            .max_h(px(700.))
                            .overflow_y_scroll()
                            .p(px(4.))
                            .rounded(px(widgets::R_CARD))
                            .bg(t.panel_2)
                            .border_1()
                            .border_color(t.line)
                            .shadow_lg()
                            .flex()
                            .flex_col()
                            .children(rows)
                            .on_mouse_down_out(cx.listener(|this, event: &MouseDownEvent, window, cx| {
                                // The names above open and close their own menu.
                                if event.position.y > px(BAR_H) || event.position.x > px(420.) {
                                    this.open_bar(None, window, cx);
                                }
                            })),
                    ),
                )
                .with_priority(3)
            });
            div()
                .flex()
                .flex_col()
                .child(
                    div()
                        .id(name)
                        .role(gpui::Role::MenuItem)
                        .aria_label(name)
                        .aria_expanded(open)
                        .px(px(7.))
                        .py(px(4.))
                        .rounded(px(widgets::R_SMALL))
                        .text_size(px(13.))
                        .cursor_pointer()
                        .when(open, |el| el.bg(t.panel_2))
                        .hover(move |style| style.bg(hover))
                        .child(name)
                        // Moving along the bar with a menu open switches menus, as everywhere.
                        .on_hover(cx.listener(move |this, over: &bool, window, cx| {
                            if *over && this.studio.menu.is_some_and(|open| open != at) {
                                this.open_bar(Some(at), window, cx);
                            }
                        }))
                        .on_mouse_down(MouseButton::Left, |_, window, cx| {
                            cx.stop_propagation();
                            window.prevent_default();
                        })
                        // A click, not a press, so screen readers and other tools can open it too.
                        .on_click(cx.listener(move |this, _, window, cx| {
                            this.open_bar(if this.studio.menu == Some(at) { None } else { Some(at) }, window, cx);
                        })),
                )
                .children(list)
        });
        let names: Vec<_> = names.collect();
        div()
            .id("menubar")
            .role(gpui::Role::MenuBar)
            .track_focus(&self.studio.bar)
            .key_context("MenuBar")
            .on_key_down(cx.listener(Self::bar_key))
            .flex()
            .flex_none()
            .children(names)
            .into_any_element()
    }

    pub(crate) fn perform(&mut self, what: &What, window: &mut Window, cx: &mut Context<Self>) {
        match what.clone() {
            What::Menu => {
                let next = if self.studio.menu.is_some() { None } else { Some(0) };
                self.open_bar(next, window, cx);
            }
            What::NewFile => {
                self.show_view(View::Files, window, cx);
                self.space.naming = true;
                self.studio.folder = false;
                window.focus(&self.new_file_input.focus_handle(cx), cx);
            }
            What::OpenFolder => {
                let asked = cx.prompt_for_paths(gpui::PathPromptOptions { files: false, directories: true, multiple: false, prompt: Some("Open".into()) });
                cx.spawn_in(window, async move |this, cx| {
                    let Ok(Ok(Some(paths))) = asked.await else { return };
                    let Some(path) = paths.into_iter().next() else { return };
                    // Each folder gets its own window and process, so two projects never share state.
                    let started = std::env::current_exe().and_then(|exe| std::process::Command::new(exe).current_dir(&path).spawn());
                    if let Err(err) = started {
                        let _ = this.update(cx, |this, cx| {
                            this.toast(format!("The folder did not open: {err}"), Tone::Danger);
                            cx.notify();
                        });
                    }
                })
                .detach();
            }
            What::SaveAll => {
                for editor in self.space.tabs.clone() {
                    if editor.read(cx).dirty() {
                        self.save(&editor, false, cx);
                    }
                }
            }
            What::CloseAll => self.close_all(cx),
            What::Show(view) => self.toggle_view(view, window, cx),
            What::Dock(dock) => self.toggle_dock(dock),
            What::ResetLayout => {
                let usual = Prefs::default();
                self.prefs.places = usual.places;
                (self.prefs.rail_w, self.prefs.agent_w, self.prefs.term_h) = (usual.rail_w, usual.agent_w, usual.term_h);
                (self.prefs.rail_open, self.prefs.agent_open, self.prefs.term_open) = (true, true, true);
                self.set_tab(Tab::Dev);
                self.save_prefs();
            }
            What::Split => self.split(cx),
            What::GoLine => {
                if !self.quick_open {
                    self.open_quick(window, cx);
                }
                self.quick_input.update(cx, |input, cx| input.set_text(":", cx));
            }
            What::Problem(next) => self.step_problem(next, window, cx),
            What::Script(command) => self.run_command(command, window, cx),
            What::Task(command) => {
                self.show_view(View::Terminal, window, cx);
                self.space.terminals.push(UserTerminal::start(&self.project_root));
                self.space.term = self.space.terminals.len() - 1;
                self.studio.last_task = Some(command.clone());
                self.space.typed = Some((command, Instant::now()));
            }
            What::Commit => self.commit(false, false, cx),
            What::Push => self.git("push", json!({})),
            What::Pull => self.git("pull", json!({ "how": "ff" })),
            What::Sync => self.git("sync", json!({ "how": "ff" })),
            What::Fetch => self.git("fetch", json!({})),
            What::SignIn => {
                self.perform(&What::Task("gh auth login --web --git-protocol https".into()), window, cx);
                self.toast("Finish signing in with the browser page GitHub opens, then press Check again.", Tone::Info);
                self.studio.github = None;
            }
            What::NewTerminal => {
                self.space.terminals.push(UserTerminal::start(&self.project_root));
                self.space.term = self.space.terminals.len() - 1;
                self.show_view(View::Terminal, window, cx);
            }
            What::CloseTerminal => {
                if self.space.term < self.space.terminals.len() {
                    self.space.terminals.remove(self.space.term);
                    self.space.term = self.space.term.saturating_sub(1);
                }
                if self.space.terminals.is_empty() {
                    self.set_open(self.prefs.places.dock_of(View::Terminal), false);
                    self.focus_main(window, cx);
                }
            }
            What::Settings(section) => {
                self.section = section;
                self.set_tab(Tab::Settings);
            }
            What::Suggestions => {
                self.prefs.suggest = !self.prefs.suggest;
                self.save_prefs();
                if self.prefs.suggest {
                    let model = if self.prefs.suggest_model.is_empty() { "your chat model".to_string() } else { self.prefs.suggest_model.clone() };
                    self.toast(format!("On. The code around your cursor goes to {model} when you pause typing. Change this in Settings, Suggestions."), Tone::Info);
                }
            }
            What::CheckUpdate => {
                self.check_update();
                self.section = "about";
                self.set_tab(Tab::Settings);
            }
            What::Keys => {
                self.section = "apikeys";
                self.set_tab(Tab::Settings);
            }
            What::Link(url) => cx.open_url(url),
            What::Change(by) => self.step_change(by, window, cx),
            What::Settle(keep) => self.settle_change(keep, window, cx),
            What::NewCopy => self.new_copy(),
            What::TextSize(by) => {
                self.prefs.code_size = self.prefs.code_size.saturating_add_signed(by);
                self.save_prefs();
                self.apply_editor(cx);
            }
        }
        cx.notify();
    }

    fn step_problem(&mut self, next: bool, window: &mut Window, cx: &mut Context<Self>) {
        let all: Vec<(String, usize)> = self.all_problems().iter().flat_map(|(path, list)| list.iter().map(|problem| (path.clone(), problem.from.0))).collect();
        if all.is_empty() {
            self.toast("No problems reported.", Tone::Info);
            return;
        }
        let here = self.editor().map(|editor| (editor.read(cx).path.clone(), editor.read(cx).place().0 - 1)).unwrap_or_default();
        let found = if next { all.iter().find(|place| **place > here).or(all.first()) } else { all.iter().rev().find(|place| **place < here).or(all.last()) };
        if let Some((path, line)) = found.cloned() {
            self.open_file_at(path, Some(line + 1), cx);
            self.set_tab(Tab::Dev);
            self.focus_main(window, cx);
        }
    }

    /// One quiet line at the bottom: where you are, what Git says, what runs, and what it cost.
    pub(crate) fn status_bar(&self, t: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let hover = t.panel_2;
        let cell = |id: &'static str, text: String, hint: &str| {
            control(t, id, text.clone()).h_full().px(px(7.)).flex().flex_none().items_center().border_1().border_color(alpha(t.line, 0.)).hover(move |style| style.bg(hover)).tooltip(tip(t, hint.to_string())).child(text)
        };
        let dot = match self.engine {
            Engine::Ready => t.ok,
            Engine::Starting => t.muted,
            Engine::Failed(_) => t.danger,
        };
        let (status, _) = decode(&self.status, self.status_at, self.reduced);
        let git = self.studio.status.as_ref().filter(|status| status["repo"].as_bool() == Some(true));
        let sync = git.map(|git| {
            let (ahead, behind) = (git["ahead"].as_u64().unwrap_or(0), git["behind"].as_u64().unwrap_or(0));
            let mut text = studio::s(git, "branch").to_string();
            if self.studio.busy.is_some() {
                text += "  working";
            } else if ahead + behind > 0 {
                text += &format!("  {behind} down, {ahead} up");
            }
            text
        });
        let found = self.all_problems();
        let errors: usize = found.values().flatten().filter(|problem| problem.error).count();
        let warnings: usize = found.values().map(Vec::len).sum::<usize>() - errors;
        let editor = self.editor().filter(|_| self.tab == Tab::Dev).map(|editor| editor.read(cx));
        let place = editor.map(|editor| {
            let (line, col) = editor.place();
            let many = editor.buffer.carets().len();
            let picked = editor.buffer.selection().len();
            let tail = if many > 1 { format!("  {many} cursors") } else if picked > 0 { format!("  {picked} selected") } else { String::new() };
            (format!("Line {line}, column {col}{tail}"), editor.lang.name)
        });
        let ghost = if !self.prefs.suggest {
            "Suggestions off".to_string()
        } else if self.studio.thinking {
            "Suggesting".into()
        } else {
            "Suggestions on".into()
        };
        div()
            .id("status")
            .role(gpui::Role::Status)
            .h(px(24.))
            .flex_none()
            .flex()
            .items_center()
            .bg(t.bg_soft)
            .border_t_1()
            .border_color(t.line)
            .text_size(px(12.))
            .text_color(t.muted)
            .child(div().pl(px(12.)).pr(px(6.)).flex().flex_none().items_center().gap(px(6.)).max_w(px(260.)).child(div().size(px(7.)).flex_none().rounded_full().bg(dot)).child(div().truncate().child(status)))
            .children(sync.map(|text| cell("status-git", text, "Branch and sync. Opens Git").on_click(cx.listener(|this, _, window, cx| this.show_view(View::Git, window, cx)))))
            .child(cell("status-problems", format!("{errors} errors, {warnings} warnings"), "Problems from language servers and the last build").on_click(cx.listener(|this, _, window, cx| this.show_view(View::Problems, window, cx))))
            .child(div().flex_1())
            .children(place.map(|(place, lang)| {
                div()
                    .h_full()
                    .flex()
                    .flex_none()
                    .child(cell("status-place", place, "Go to line. Ctrl+G").on_click(cx.listener(|this, _, window, cx| this.perform(&What::GoLine, window, cx))))
                    .child(div().px(px(7.)).flex().items_center().child(lang))
            }))
            .child(cell("status-suggest", ghost, &self.studio.quiet.clone().unwrap_or_else(|| "Turn code suggestions on or off".into())).on_click(cx.listener(|this, _, window, cx| this.perform(&What::Suggestions, window, cx))))
            .child(
                div()
                    .px(px(10.))
                    .flex()
                    .flex_none()
                    .items_center()
                    .gap(px(5.))
                    .child("Today")
                    .child(odometer_view(t, self.today_tokens.value(self.reduced)))
                    .child("tokens")
                    .child(div().font_family(MONO).text_color(t.text).child(steps::money(self.today_cost.value(self.reduced)))),
            )
            .into_any_element()
    }
}
