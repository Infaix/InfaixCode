//! Dev tab, Cursor-inspired: files and the agent's changes on the left, the editor (or a review diff)
//! in the middle with a breadcrumb, the agent beside it with the open file as context, the user's
//! terminal below. Ctrl+P opens a file by name, Ctrl+L jumps to the agent box.
use super::*;
use crate::workspace::Pane;
use diff::{Op, diff_lines};
use widgets::{control, toggle};

const QUICK_LIMIT: usize = 12;

/// Subsequence match: every typed character appears in order. Shorter paths rank first.
pub(crate) fn fuzzy(path: &str, query: &str) -> bool {
    let mut chars = path.chars().map(|c| c.to_ascii_lowercase());
    query.chars().filter(|c| !c.is_whitespace()).all(|q| chars.any(|c| c == q.to_ascii_lowercase()))
}

/// Agent tabs beside the buttons. Every other agent is in the list of past ones.
const TABS: usize = 3;

impl Shell {
    pub(crate) fn open_quick(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let open = !self.quick_open;
        self.close_sheets();
        self.quick_open = open;
        self.pick = 0;
        if self.quick_open {
            self.sheet_opened();
            if self.files.is_none() && matches!(self.engine, Engine::Ready) {
                self.send_cmd(Cmd::Files { root: self.project_root.clone(), dir: String::new() });
            }
            self.quick_results.clear();
            self.quick_sent.clear();
            self.quick_input.update(cx, |input, cx| input.set_text("", cx));
            window.focus(&self.quick_input.focus_handle(cx), cx);
        } else {
            window.focus(&self.composer.focus_handle(cx), cx);
        }
    }

    /// Empty box: files in the folder on screen. Typed: the engine's search of the whole project,
    /// narrowed locally by the in-order letter match so the list never lags a keystroke.
    fn quick_matches(&self, cx: &App) -> Vec<(String, String)> {
        let query = split_line(self.quick_input.read(cx).text().trim()).0.to_string();
        let name = |path: &str| path.rsplit(['/', '\\']).next().unwrap_or(path).to_string();
        let mut rows: Vec<(String, String)> = if query.is_empty() {
            self.files.iter().flatten().filter(|(_, _, dir)| !dir).map(|(path, n, _)| (path.clone(), n.clone())).collect()
        } else {
            let mut seen = std::collections::HashSet::new();
            self.quick_results
                .iter()
                .chain(self.files.iter().flatten().filter(|(_, _, dir)| !dir).map(|(path, _, _)| path))
                .filter(|path| fuzzy(path, &query) && seen.insert((*path).clone()))
                .map(|path| (path.clone(), name(path)))
                .collect()
        };
        rows.sort_by_key(|(path, _)| path.len());
        rows.truncate(QUICK_LIMIT);
        rows
    }

    /// Opens the review pane for one changed file; the diff is computed here once, not while painting.
    pub(crate) fn review(&mut self, path: String) {
        if let Some(row) = self.changes.iter().flatten().find(|row| row.path == path) {
            let ops = diff_lines(row.before.as_deref().unwrap_or(""), row.after.as_deref().unwrap_or(""));
            self.diff_ops = Some((path.clone(), ops));
        }
        self.diff_of = Some(path);
    }

    pub(crate) fn quick_pick(&self, cx: &App) -> Option<(String, String)> {
        self.quick_matches(cx).into_iter().nth(self.pick)
    }

    pub(crate) fn quick_len(&self, cx: &App) -> usize {
        self.quick_matches(cx).len()
    }

    pub(crate) fn quick_open_sheet(&self, t: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let rows = self.quick_matches(cx);
        let mut list = div().flex().flex_col();
        if self.files.is_none() {
            list = list.child(div().p(px(14.)).child(self.load_state(t, "files", "Loading files.", cx)));
        } else if rows.is_empty() {
            list = list.child(div().p(px(14.)).text_color(t.muted).child("No file matches that name."));
        }
        for (at, (path, name)) in rows.into_iter().enumerate() {
            let open = path.clone();
            let hover = t.panel_2;
            list = list.child(
                control(t, SharedString::from(format!("quick-{path}")), format!("Open {path}"))
                    .px(px(14.))
                    .py(px(6.))
                    .flex()
                    .gap(px(10.))
                    .when(at == self.pick, |el| el.bg(hover))
                    .hover(move |style| style.bg(hover))
                    .child(div().child(name))
                    .child(div().flex_1().truncate().font_family(MONO).text_size(px(12.)).text_color(t.muted).child(path))
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.quick_open = false;
                        this.set_tab(Tab::Dev);
                        this.open_quick_pick(open.clone(), cx);
                        cx.notify();
                    })),
            );
        }
        let sheet = div()
                    .id("quick-open")
                    .role(gpui::Role::Dialog)
                    .aria_label("Open file")
                    .w(px(560.))
                    .max_h(px(460.))
                    .child(
                        div()
                            .p(px(10.))
                            .border_b_1()
                            .border_color(t.line)
                            .child(div().rounded(px(3.)).border_1().border_color(t.accent).overflow_hidden().child(self.quick_input.clone())),
                    )
                    .child(div().id("quick-list").flex_1().overflow_y_scroll().child(list))
                    .child(
                        div()
                            .px(px(14.))
                            .py(px(6.))
                            .text_size(px(11.))
                            .text_color(t.muted)
                            .flex()
                            .items_center()
                            .justify_between()
                            .child("Searches the whole project. Add :42 to open at a line. Enter opens, Esc closes.")
                            .child(ghost(t, "quick-close", "Close").on_click(cx.listener(|this, _, window, cx| {
                                this.quick_open = false;
                                window.focus(&this.composer.focus_handle(cx), cx);
                                cx.notify();
                            }))),
                    );
        self.backdrop(t, sheet, cx)
    }

    fn changes_list(&self, t: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let mut col = div().flex().flex_col();
        match (&self.session, &self.changes) {
            (None, _) => return col.child(div().px(px(14.)).text_size(px(12.)).text_color(t.muted).child("No session yet.")).into_any_element(),
            (Some(_), None) => return col.child(div().px(px(14.)).child(self.load_state(t, "changes", "Loading changes.", cx))).into_any_element(),
            (Some(_), Some(_)) if self.open_changes().is_empty() => {
                return col
                    .child(div().px(px(14.)).text_size(px(12.)).text_color(t.muted).child("The agent has not changed any files in this session."))
                    .into_any_element();
            }
            _ => {}
        }
        for row in self.open_changes() {
            let counts = row.counts;
            let name = std::path::Path::new(&row.path).file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or(row.path.clone());
            let path = row.path.clone();
            let active = self.diff_of.as_deref() == Some(row.path.as_str());
            let kind = match (&row.before, &row.after) {
                (None, Some(_)) => "new",
                (Some(_), None) => "deleted",
                _ => "edited",
            };
            let hover = t.panel;
            col = col.child(
                control(t, SharedString::from(format!("change-{}", row.path)), format!("Review changes to {name}"))
                    .px(px(14.))
                    .py(px(4.))
                    .flex()
                    .items_center()
                    .gap(px(8.))
                    .when(active, |el| el.bg(t.panel))
                    .hover(move |style| style.bg(hover))
                    .child(div().flex_1().truncate().text_size(px(13.)).child(name))
                    .child(div().font_family(MONO).text_size(px(11.)).text_color(t.muted).child(kind))
                    .when_some(counts, |el, (add, del)| {
                        el.child(div().font_family(MONO).text_size(px(11.)).text_color(t.ok).child(format!("+{add}")))
                            .child(div().font_family(MONO).text_size(px(11.)).text_color(t.danger).child(format!("-{del}")))
                    })
                    .when(counts.is_none(), |el| el.child(div().font_family(MONO).text_size(px(11.)).text_color(t.muted).child("large")))
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.review(path.clone());
                        cx.notify();
                    })),
            );
        }
        col.into_any_element()
    }

    fn diff_pane(&self, t: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let Some(path) = &self.diff_of else { return div().into_any_element() };
        let Some(row) = self.changes.iter().flatten().find(|row| &row.path == path) else {
            return div()
                .p(px(16.))
                .flex()
                .flex_col()
                .items_start()
                .gap(px(10.))
                .text_color(t.muted)
                .child("This change is no longer listed.")
                .child(ghost(t, "diff-gone", "Close review").on_click(cx.listener(|this, _, _, cx| {
                    this.diff_of = None;
                    cx.notify();
                })))
                .into_any_element();
        };
        let can_undo = row.before.is_some() && row.after.is_some();
        let (keep, undo) = (path.clone(), path.clone());
        let mut list = div().id("diff").flex_1().min_h_0().overflow_y_scroll().flex().flex_col().font_family(MONO).text_size(px(13.));
        let cached = self.diff_ops.as_ref().filter(|(p, _)| p == path).and_then(|(_, ops)| ops.as_ref());
        match cached {
            None => list = list.child(div().p(px(16.)).text_color(t.muted).child("This file is too large to review here. Open it instead.")),
            Some(ops) => {
                if ops.len() > 4000 {
                    list = list.child(div().px(px(14.)).py(px(4.)).text_color(t.danger).child(format!("Showing the first 4000 of {} lines. Open the file to see the rest.", ops.len())));
                }
                for (op, line) in ops.iter().take(4000) {
                    let op = *op;
                    let (mark, color, bg) = match op {
                        Op::Same => (" ", t.muted, alpha(t.code, 0.0)),
                        Op::Add => ("+", t.text, alpha(t.ok, 0.12)),
                        Op::Del => ("-", t.text, alpha(t.danger, 0.12)),
                    };
                    list = list.child(
                        div()
                            .flex()
                            .bg(bg)
                            .text_color(color)
                            .child(div().w(px(28.)).flex_none().pl(px(10.)).text_color(if op == Op::Same { t.muted } else { color }).child(mark))
                            .child(div().child(line.clone())),
                    );
                }
            }
        }
        let open = path.clone();
        div()
            .flex_1()
            .min_h_0()
            .flex()
            .flex_col()
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(8.))
                    .px(px(14.))
                    .py(px(6.))
                    .child(div().flex_1().text_size(px(12.)).text_color(t.muted).child(if can_undo { "Everything the agent changed in this file in this session." } else { "The agent created or deleted this file. /rewind in the message box undoes that." }))
                    .child(primary(t, "diff-keep", "Keep", true).on_click(cx.listener(move |this, _, _, cx| {
                        this.keep_change(&keep);
                        cx.notify();
                    })))
                    .when(can_undo, |el| {
                        el.child(ghost(t, "diff-undo", "Undo in this file").text_color(t.danger).tooltip(tip(t, "Puts the old text back, if nobody changed the file since")).on_click(cx.listener(move |this, _, _, cx| {
                            this.undo_change(&undo);
                            cx.notify();
                        })))
                    })
                    .child(ghost(t, "diff-open", "Open file").on_click(cx.listener(move |this, _, _, cx| {
                        this.open_file(open.clone(), cx);
                        cx.notify();
                    })))
                    .child(ghost(t, "diff-close", "Close review").on_click(cx.listener(|this, _, _, cx| {
                        this.diff_of = None;
                        cx.notify();
                    }))),
            )
            .child(list)
            .into_any_element()
    }

    /// Opens what was picked by name. "name:42" also goes to that line.
    pub(crate) fn open_quick_pick(&mut self, path: String, cx: &mut Context<Self>) {
        let line = split_line(self.quick_input.read(cx).text().trim()).1;
        self.open_file_at(path, line, cx);
    }

    pub(crate) fn step_file(&mut self, by: isize, window: &mut Window, cx: &mut Context<Self>) {
        let count = self.space.tabs.len();
        if count > 0 {
            let now = if self.studio.on_right { self.space.right_at } else { self.space.active };
            self.front((now as isize + by).rem_euclid(count as isize) as usize, cx);
            self.diff_of = None;
            self.picture = None;
            self.set_tab(Tab::Dev);
            self.focus_main(window, cx);
        }
        cx.notify();
    }

    /// Keyboard to the editor when one is open, otherwise to the message box.
    pub(crate) fn focus_main(&self, window: &mut Window, cx: &mut Context<Self>) {
        match self.editor().filter(|_| self.tab == Tab::Dev && self.diff_of.is_none()) {
            Some(editor) => window.focus(&editor.focus_handle(cx), cx),
            None => window.focus(&self.composer.focus_handle(cx), cx),
        }
    }

    pub(crate) fn toggle_terminal(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.toggle_view(crate::docks::View::Terminal, window, cx);
    }

    // ---------- files ----------

    fn tree_view(&self, t: &Theme, cx: &mut Context<Self>) -> AnyElement {
        if self.files.is_none() {
            return div().px(px(14.)).child(self.load_state(t, "files", "Loading files.", cx)).into_any_element();
        }
        let rows = self.tree_rows();
        if rows.is_empty() {
            return div().px(px(14.)).text_size(px(12.)).text_color(t.muted).child("This folder is empty. Press New file to add one.").into_any_element();
        }
        let current = if self.diff_of.is_none() { self.editor_path(cx) } else { String::new() };
        let mut list = div().flex().flex_col().pb(px(12.));
        for (depth, path, name, is_dir) in rows {
            let open = is_dir && self.space.open_dirs.contains(&path);
            let active = path == current;
            let hover = t.panel;
            let label = match (is_dir, open) {
                (true, true) => format!("Close folder {path}"),
                (true, false) => format!("Open folder {path}"),
                _ => format!("Open {path}"),
            };
            list = list.child(
                control(t, SharedString::from(format!("file-{path}")), label)
                    .pl(px(12. + depth as f32 * 12.))
                    .pr(px(10.))
                    .h(px(24.))
                    .flex_none()
                    .flex()
                    .items_center()
                    .gap(px(4.))
                    .border_1()
                    .border_color(alpha(t.accent, 0.))
                    .text_size(px(13.))
                    .text_color(if active || is_dir { t.text } else { t.muted })
                    .when(active, |el| el.bg(t.panel_2))
                    .hover(move |style| style.bg(hover))
                    .child(div().w(px(12.)).flex_none().when(is_dir, |el| el.child(chevron(t, open))))
                    .child(div().flex_1().truncate().child(name))
                    .on_mouse_down(MouseButton::Right, {
                        let path = path.clone();
                        cx.listener(move |this, event: &MouseDownEvent, _, cx| {
                            this.studio.picked_file = Some((path.clone(), is_dir, event.position));
                            cx.notify();
                        })
                    })
                    .on_click(cx.listener(move |this, _, _, cx| {
                        if is_dir {
                            this.toggle_dir(path.clone());
                        } else {
                            this.open_file(path.clone(), cx);
                        }
                        cx.notify();
                    })),
            );
        }
        list.into_any_element()
    }

    pub(crate) fn rail(&self, t: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let root = std::path::Path::new(&self.project_root).file_name().map(|name| name.to_string_lossy().into_owned()).unwrap_or_else(|| "Files".into());
        let small = |id: &'static str, text: &'static str| ghost(t, id, text).px(px(6.)).py(px(2.)).text_size(px(12.));
        div()
            .size_full()
            .flex()
            .flex_col()
            .bg(t.bg_soft)
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(6.))
                    .px(px(14.))
                    .py(px(8.))
                    .child(div().flex_1().truncate().font_weight(FontWeight::SEMIBOLD).text_size(px(13.)).child(root))
                    .child(small("new-folder", "Folder").tooltip(tip(t, "New folder")).on_click(cx.listener(|this, _, window, cx| {
                        this.studio.folder = true;
                        this.space.naming = true;
                        window.focus(&this.new_file_input.focus_handle(cx), cx);
                        cx.notify();
                    })))
                    .child(small("new-file", "New file").on_click(cx.listener(|this, _, window, cx| {
                        this.studio.folder = false;
                        this.space.naming = !this.space.naming;
                        let to = if this.space.naming { this.new_file_input.focus_handle(cx) } else { this.composer.focus_handle(cx) };
                        window.focus(&to, cx);
                        cx.notify();
                    })))
                    .child(small("reload-files", "Reload").tooltip(tip(t, "Read the folder again")).on_click(cx.listener(|this, _, _, cx| {
                        this.reload_tree();
                        cx.notify();
                    }))),
            )
            .when(self.space.naming, |el| {
                el.child(
                    div()
                        .px(px(12.))
                        .pb(px(8.))
                        .flex()
                        .flex_col()
                        .gap(px(4.))
                        .child(div().rounded(px(3.)).border_1().border_color(t.accent).overflow_hidden().child(self.new_file_input.clone()))
                        .child(div().text_size(px(11.)).text_color(t.muted).child(if self.studio.folder { "Enter creates the folder." } else { "Enter creates the file. Folders in the path are made too." })),
                )
            })
            .children(self.rename_bar(t, cx))
            .child(div().id("tree").flex_1().min_h_0().overflow_y_scroll().child(self.tree_view(t, cx)))
            .into_any_element()
    }

    // ---------- editor ----------

    pub(crate) fn tab_strip(&self, t: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let mut strip = div().id("tabs").role(gpui::Role::TabList).flex_1().min_w_0().h_full().flex().overflow_x_scroll();
        for (at, tab) in self.space.tabs.iter().enumerate() {
            let tab = tab.read(cx);
            let (id, path, dirty) = (tab.id, tab.path.clone(), tab.dirty());
            let name = path.rsplit('/').next().unwrap_or(&path).to_string();
            let twin = self.space.tabs.iter().filter(|other| other.read(cx).path.rsplit('/').next() == Some(name.as_str())).count() > 1;
            let folder = path.rsplit('/').nth(1).unwrap_or("").to_string();
            let showing = self.studio.right == Some(id) || at == self.space.active;
            let active = showing && self.diff_of.is_none() && self.picture.is_none() && self.studio.sides.is_none();
            let hover = t.panel;
            strip = strip.child(
                control(t, SharedString::from(format!("tab-{id}")), format!("{path}{}", if dirty { ", not saved" } else { "" }))
                    .role(gpui::Role::Tab)
                    .aria_selected(active)
                    .h_full()
                    .flex_none()
                    .flex()
                    .items_center()
                    .gap(px(8.))
                    .pl(px(12.))
                    .pr(px(6.))
                    .border_r_1()
                    .border_color(t.line)
                    .text_size(px(13.))
                    .text_color(if active { t.text } else { t.muted })
                    .when(active, |el| el.bg(t.code).border_t_2().border_color(t.accent))
                    .hover(move |style| style.bg(hover))
                    .tooltip(tip(t, &path))
                    .child(name)
                    .when(twin, |el| el.child(div().text_size(px(11.)).text_color(t.muted).child(folder)))
                    .child(
                        control(t, SharedString::from(format!("tab-close-{id}")), format!("Close {path}"))
                            .size(px(18.))
                            .rounded(px(3.))
                            .flex()
                            .items_center()
                            .justify_center()
                            .hover(move |style| style.bg(hover))
                            // A dot instead of the cross says there are edits to save.
                            .child(if dirty { div().size(px(7.)).rounded_full().bg(t.accent).into_any_element() } else { div().text_color(t.muted).child("×").into_any_element() })
                            .on_click(cx.listener(move |this, _, _, cx| {
                                cx.stop_propagation();
                                this.close_tab(at, cx);
                                cx.notify();
                            })),
                    )
                    .on_mouse_down(MouseButton::Middle, cx.listener(move |this, _, _, cx| {
                        this.close_tab(at, cx);
                        cx.notify();
                    }))
                    .on_click(cx.listener(move |this, _, window, cx| {
                        this.front(at, cx);
                        this.diff_of = None;
                        this.picture = None;
                        this.focus_main(window, cx);
                        cx.notify();
                    })),
            );
        }
        let other = self.studio.sides.as_ref().map(|sides| (sides.title.clone(), "compare")).or(self.diff_of.as_ref().map(|path| (path.clone(), "review"))).or(self.picture.as_ref().map(|picture| (picture.path.clone(), "picture")));
        if let Some((path, what)) = other {
            strip = strip.child(
                div()
                    .h_full()
                    .flex_none()
                    .flex()
                    .items_center()
                    .gap(px(8.))
                    .px(px(12.))
                    .bg(t.code)
                    .border_t_2()
                    .border_color(t.accent)
                    .text_size(px(13.))
                    .child(path.rsplit(['/', '\\']).next().unwrap_or("").to_string())
                    .child(tag(t, what, t.accent)),
            );
        }
        div()
            .h(px(36.))
            .flex_none()
            .flex()
            .items_center()
            .bg(t.bg_soft)
            .border_b_1()
            .border_color(t.line)
            .child(strip)
            .child(
                ghost(t, "split", if self.studio.right.is_some() { "One editor" } else { "Split" }).flex_none().mx(px(8.)).px(px(8.)).py(px(3.)).text_size(px(12.)).tooltip(tip(t, "Two files side by side. Ctrl+\\")).on_click(cx.listener(|this, _, _, cx| {
                    this.split(cx);
                    cx.notify();
                })),
            )
            .into_any_element()
    }

    fn banner(&self, _: &Theme, text: String, color: gpui::Rgba) -> gpui::Div {
        div().flex().flex_wrap().items_center().gap(px(8.)).px(px(14.)).py(px(7.)).bg(alpha(color, 0.12)).border_b_1().border_color(alpha(color, 0.5)).text_size(px(13.)).child(div().flex_1().min_w(px(180.)).child(text))
    }

    pub(crate) fn editor_area(&self, t: &Theme, shown: Option<Entity<editor::Editor>>, cx: &mut Context<Self>) -> AnyElement {
        let area = div().flex_1().min_h_0().flex().flex_col().bg(t.code);
        if self.diff_of.is_some() {
            return area.child(self.diff_pane(t, cx)).into_any_element();
        }
        if let Some(picture) = &self.picture {
            return area.child(self.picture_pane(t, picture)).into_any_element();
        }
        if self.studio.sides.is_some() {
            return area.child(self.sides_pane(t, cx)).into_any_element();
        }
        let Some(editor) = shown else {
            let key = |keys: &'static str, what: &'static str| {
                div().flex().gap(px(14.)).child(div().w(px(110.)).flex().justify_end().font_family(MONO).text_color(t.text).child(widgets::shortcut(keys))).child(div().w(px(190.)).child(what))
            };
            return area
                .items_center()
                .justify_center()
                .gap(px(8.))
                .text_size(px(13.))
                .text_color(t.muted)
                .child(img(self.logo(t, false)).h(px(80.)).w(px(37.)).mb(px(12.)))
                .child(key("Ctrl+P", "Open a file by name"))
                .child(key("Ctrl+L", "Ask the agent"))
                .child(key("Ctrl+J", "Terminal"))
                .child(key("Ctrl+K", "All actions"))
                .child(key("Ctrl+Shift+F", "Search in all files"))
                .child(key("Ctrl+Shift+G", "Git"))
                .into_any_element();
        };
        let state = editor.read(cx);
        let id = state.id;
        let picked = state.buffer.selection().len();
        let path = state.path.clone();
        let crumbs: Vec<String> = state.path.split('/').map(str::to_string).collect();
        let last = crumbs.len();
        area.child(
            div().px(px(14.)).h(px(26.)).flex_none().flex().items_center().gap(px(6.)).font_family(MONO).text_size(px(12.)).text_color(t.muted).overflow_hidden().children(
                crumbs.into_iter().enumerate().map(|(at, part)| {
                    div().flex_none().flex().gap(px(6.)).when(at > 0, |el| el.child("/")).child(div().when(at + 1 == last, |el| el.text_color(t.text)).child(part))
                }),
            )
            .child(div().flex_1())
            .when(picked > 0, |el| {
                el.child(control(t, SharedString::from(format!("ask-selection-{id}")), "Add the selection to the message").flex_none().text_color(t.accent).child("Add to message").tooltip(tip(t, "Puts the selected code into the message box")).on_click(cx.listener(|this, _, window, cx| {
                    this.add_selection(window, cx);
                    cx.notify();
                })))
            }),
        )
        .when_some(state.read_only.clone(), |el, why| el.child(self.banner(t, why, t.muted)))
        .when(state.newer.is_some(), |el| {
            el.child(
                self.banner(t, "This file changed on disk, and you have edits here that are not saved.".into(), t.danger)
                    .child(ghost(t, "take-disk", "Use the file on disk").tooltip(tip(t, "Drops your unsaved edits")).on_click(cx.listener(|this, _, _, cx| {
                        this.settle_newer(true, cx);
                        cx.notify();
                    })))
                    .child(ghost(t, "keep-mine", "Save mine over it").on_click(cx.listener(|this, _, _, cx| {
                        this.settle_newer(false, cx);
                        cx.notify();
                    }))),
            )
        })
        .children(self.rewrite_bar(t, id, cx))
        .child(div().flex_1().min_h_0().child(editor.clone()))
        .children(self.change_bar(t, &path, cx))
        .into_any_element()
    }

    // ---------- agent bar ----------

    /// The logo that stands out on this ground.
    pub(crate) fn logo(&self, t: &Theme, small: bool) -> Arc<Image> {
        let light = t.bg.r + t.bg.g + t.bg.b > 1.5;
        self.logos[usize::from(light) + 2 * usize::from(small)].clone()
    }

    /// One tab per agent: the one on screen, those still working, then the latest ones.
    fn agent_tabs(&self) -> Vec<(String, String)> {
        let mut rows: Vec<&(String, String)> = self.sessions.iter().flatten().filter(|(id, _)| !self.gone(id)).collect();
        rows.sort_by_key(|(id, _)| (!self.running.contains(id), self.session.as_ref() != Some(id)));
        let mut rows: Vec<(String, String)> = rows.into_iter().take(TABS).cloned().collect();
        if let Some(id) = self.session.clone().filter(|id| !rows.iter().any(|(row, _)| row == id)) {
            let title = self.sessions.iter().flatten().find(|(row, _)| *row == id).map(|(_, title)| title.clone()).unwrap_or_else(|| "This agent".into());
            rows.insert(0, (id, title));
            rows.truncate(TABS);
        }
        rows
    }

    /// The project's own test command, if it has one.
    fn test_task(&self) -> Option<String> {
        let tasks = &self.studio.tasks;
        let named = |wanted: fn(&str) -> bool| tasks.iter().find(|(name, _)| wanted(name)).map(|(_, command)| command.clone());
        named(|name| name.split_whitespace().last() == Some("test")).or_else(|| named(|name| name.contains("test")))
    }

    pub(crate) fn agent_bar(&self, t: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let mut tabs = div().flex_1().min_w_0().flex().gap(px(2.));
        for (id, title) in self.agent_tabs() {
            let active = self.session.as_ref() == Some(&id);
            let working = self.running.contains(&id);
            let title = if title.trim().is_empty() { "New agent".to_string() } else { title };
            let hover = t.panel;
            tabs = tabs.child(
                control(t, SharedString::from(format!("agent-{id}")), format!("Agent: {title}{}", if working { ", working" } else { "" }))
                    .flex_1()
                    .min_w_0()
                    .max_w(px(150.))
                    .px(px(8.))
                    .h(px(35.))
                    .flex()
                    .items_center()
                    .gap(px(6.))
                    .border_b_2()
                    .border_color(alpha(t.accent, if active { 1. } else { 0. }))
                    .text_size(px(12.))
                    .text_color(if active { t.text } else { t.muted })
                    .hover(move |style| style.bg(hover))
                    .when(working, |el| el.child(div().size(px(6.)).flex_none().rounded_full().bg(t.accent)))
                    .child(div().flex_1().min_w_0().truncate().child(title.clone()))
                    .child({
                        let gone = id.clone();
                        let (hover, bright) = (t.panel_2, t.text);
                        control(t, SharedString::from(format!("agent-x-{id}")), format!("Delete agent {title}"))
                            .flex_none()
                            .size(px(20.))
                            .flex()
                            .items_center()
                            .justify_center()
                            .rounded(px(3.))
                            .text_color(t.muted)
                            .hover(move |style| style.bg(hover).text_color(bright))
                            .tooltip(tip(t, "Delete this agent and its chat. You can undo it for a moment"))
                            .child("×")
                            .on_click(cx.listener(move |this, _, _, cx| {
                                cx.stop_propagation();
                                this.delete_chats(vec![gone.clone()]);
                                cx.notify();
                            }))
                    })
                    .tooltip(tip(t, &title))
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.chats.open = false;
                        this.open_session(id.clone());
                        cx.notify();
                    })),
            );
        }
        let mut modes = div().flex().rounded(px(3.)).border_1().border_color(t.line).overflow_hidden();
        for (mode, name, what) in prefs::MODES {
            let on = self.prefs.mode == mode;
            let hover = t.panel;
            modes = modes.child(
                control(t, mode, format!("{name}: {what}"))
                    .role(gpui::Role::RadioButton)
                    .aria_toggled(if on { gpui::Toggled::True } else { gpui::Toggled::False })
                    .px(px(8.))
                    .py(px(3.))
                    .border_1()
                    .border_color(alpha(t.accent, 0.))
                    .text_size(px(12.))
                    .text_color(if on { t.text } else { t.muted })
                    .when(on, |el| el.bg(t.panel_2).font_weight(FontWeight::SEMIBOLD))
                    .hover(move |style| style.bg(hover))
                    .tooltip(tip(t, what))
                    .child(name)
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.prefs.mode = mode.into();
                        this.save_prefs();
                        cx.notify();
                    })),
            );
        }
        let include = self.prefs.include_open_file;
        let waiting = self.open_changes().len();
        div()
            .size_full()
            .flex()
            .flex_col()
            .bg(t.bg)
            .child(
                div().h(px(36.)).flex_none().flex().items_center().pr(px(8.)).bg(t.bg_soft).border_b_1().border_color(t.line).child(tabs).child(
                    ghost(t, "past-agents", "Past").mr(px(4.)).px(px(8.)).py(px(3.)).text_size(px(12.)).when(self.chats.open, |el| el.border_color(t.accent)).tooltip(tip(t, "Every past agent: open, pin or delete it")).on_click(cx.listener(|this, _, _, cx| {
                        this.chats.open = !this.chats.open;
                        cx.notify();
                    })),
                )
                .child(
                    ghost(t, "new-agent", "New").px(px(8.)).py(px(3.)).text_size(px(12.)).tooltip(tip(t, "Start another agent. The others keep working. Ctrl+Shift+N")).on_click(cx.listener(|this, _, window, cx| {
                        this.chats.open = false;
                        this.new_session(window, cx);
                        cx.notify();
                    })),
                ),
            )
            .child(
                div()
                    .flex()
                    .flex_wrap()
                    .items_center()
                    .gap(px(10.))
                    .px(px(12.))
                    .py(px(7.))
                    .border_b_1()
                    .border_color(t.line)
                    .child(modes)
                    .child(
                    ghost(t, "new-copy", "In a copy").px(px(8.)).py(px(3.)).text_size(px(12.)).tooltip(tip(t, "Start an agent in its own copy of this project. Several can work at once, and you decide what comes in")).on_click(cx.listener(|this, _, _, cx| {
                        this.new_copy();
                        cx.notify();
                    })),
                    )
                    .child(div().flex_1())
                    .when_some(self.context, |el, (used, limit)| {
                        let part = (used / limit.max(1.)).clamp(0., 1.) as f32;
                        let color = if part > 0.85 { t.danger } else { t.accent };
                        el.child(
                            div()
                                .id("context")
                                .flex()
                                .items_center()
                                .gap(px(6.))
                                .text_size(px(12.))
                                .text_color(t.muted)
                                .tooltip(tip(t, &format!("This conversation uses {used:.0} of {limit:.0} tokens. Older parts are summarised before it fills up.")))
                                .child(div().w(px(46.)).child(widgets::progress_bar(t, part, color)))
                                .child(format!("{:.0}%", part * 100.)),
                        )
                    }),
            )
            .child(if self.chats.open { self.past_agents(t, cx) } else { self.transcript(t, true, cx) })
            .children(self.approval_bar(t, cx))
            .children(self.copy_bar(t, cx))
            .when(waiting > 0 && self.session.is_some(), |el| {
                el.child(
                    div()
                        .mx(px(10.))
                        .rounded(px(4.))
                        .border_1()
                        .border_color(t.line)
                        .bg(t.bg_soft)
                        .py(px(4.))
                        .child(
                            div()
                                .flex()
                                .items_center()
                                .px(px(14.))
                                .pb(px(2.))
                                .text_size(px(12.))
                                .text_color(t.muted)
                                .child(div().flex_1().child(format!("{waiting} {} changed", if waiting == 1 { "file" } else { "files" })))
                                .when_some(self.test_task(), |el, task| {
                                    el.child(control(t, "run-tests", "Run the tests").mr(px(14.)).text_color(t.accent).tooltip(tip(t, format!("Runs in a new terminal: {task}"))).child("Run tests").on_click(cx.listener(move |this, _, window, cx| this.perform(&menubar::What::Task(task.clone()), window, cx))))
                                })
                                .child(control(t, "to-commit", "Go on to commit").mr(px(14.)).text_color(t.accent).tooltip(tip(t, "Opens Git, where you commit and push")).child("Commit").on_click(cx.listener(|this, _, window, cx| this.show_view(View::Git, window, cx))))
                                .child(control(t, "keep-all", "Keep all changes").text_color(t.accent).child("Keep all").on_click(cx.listener(|this, _, _, cx| {
                                    for path in this.open_changes().into_iter().map(|row| row.path.clone()).collect::<Vec<_>>() {
                                        this.keep_change(&path);
                                    }
                                    cx.notify();
                                }))),
                        )
                        .child(div().id("changes").max_h(px(150.)).overflow_y_scroll().child(self.changes_list(t, cx))),
                )
            })
            .child(
                div()
                    .flex()
                    .items_center()
                    .justify_between()
                    .px(px(14.))
                    .pt(px(6.))
                    .text_size(px(12.))
                    .text_color(t.muted)
                    .child("Tell the agent which file is open")
                    .child(toggle(t, "include-file", "Tell the agent which file is open", include).on_click(cx.listener(|this, _, _, cx| {
                        this.prefs.include_open_file = !this.prefs.include_open_file;
                        this.save_prefs();
                        cx.notify();
                    }))),
            )
            .child(self.composer_row(t, cx))
            .into_any_element()
    }

    // ---------- terminal ----------

    pub(crate) fn terminal_pane(&self, t: &Theme, window: &Window, cx: &mut Context<Self>) -> AnyElement {
        let focus = self.space.term_focus.clone();
        let focused = focus.is_focused(window);
        let ended = self.space.terminal().is_some_and(UserTerminal::ended);
        let error = self.space.terminal().and_then(|term| term.error.clone());
        let rows = self.space.terminal().map(|term| term.rows(t, focused)).unwrap_or_default();
        let this = cx.entity();
        let small = |id: &'static str, text: &'static str| ghost(t, id, text).px(px(8.)).py(px(2.)).text_size(px(12.));
        div()
            .size_full()
            .flex()
            .flex_col()
            .bg(t.code)
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(10.))
                    .px(px(14.))
                    .py(px(5.))
                    .child(div().id("terms").role(gpui::Role::TabList).flex_1().min_w_0().flex().gap(px(2.)).overflow_x_scroll().children((0..self.space.terminals.len()).map(|at| {
                        let on = at == self.space.term;
                        control(t, ("term", at), format!("Terminal {}", at + 1)).role(gpui::Role::Tab).aria_selected(on).flex_none().px(px(8.)).py(px(2.)).rounded(px(3.)).text_size(px(12.)).text_color(if on { t.text } else { t.muted }).when(on, |el| el.bg(t.panel_2)).tooltip(tip(t, "Yours. The agent never types here")).child(format!("{}", at + 1)).on_click(cx.listener(move |this, _, window, cx| {
                            this.space.term = at;
                            window.focus(&this.space.term_focus.clone(), cx);
                            cx.notify();
                        }))
                    })))
                    .when_some(self.studio.last_task.clone(), |el, task| {
                        el.child(small("term-again", "Run again").tooltip(tip(t, format!("Runs once more in a new terminal: {task}"))).on_click(cx.listener(move |this, _, window, cx| this.perform(&menubar::What::Task(task.clone()), window, cx))))
                    })
                    .child(small("term-ask", "Ask the agent").tooltip(tip(t, "Puts the last lines on screen into the message box, for you to read and send")).on_click(cx.listener(|this, _, window, cx| {
                        let text = this.space.terminal().map(UserTerminal::text).unwrap_or_default();
                        let lines: Vec<&str> = text.lines().map(str::trim_end).filter(|line| !line.is_empty()).collect();
                        if lines.is_empty() {
                            this.toast("The terminal is empty.", Tone::Info);
                        } else {
                            let words = format!("This is what my terminal says. What does it mean, and what should I do?\n```\n{}\n```", agent_edits::quoted(&lines[lines.len().saturating_sub(40)..].join("\n")));
                            this.tell_agent(&words, window, cx);
                        }
                        cx.notify();
                    })))
                    .child(small("term-copy", "Copy output").on_click(cx.listener(|this, _, _, cx| {
                        if let Some(term) = this.space.terminal() {
                            cx.write_to_clipboard(gpui::ClipboardItem::new_string(term.text()));
                            this.toast("Copied", Tone::Ok);
                        }
                        cx.notify();
                    })))
                    .child(small("term-restart", "New terminal").on_click(cx.listener(|this, _, window, cx| this.perform(&menubar::What::NewTerminal, window, cx))))
                    .child(small("term-close", "Close").on_click(cx.listener(|this, _, window, cx| this.perform(&menubar::What::CloseTerminal, window, cx)))),
            )
            .when_some(error, |el, err| el.child(self.banner(t, format!("The terminal did not start: {err}"), t.danger)))
            .when(ended, |el| el.child(self.banner(t, "This terminal has ended. Press New terminal to start another.".into(), t.muted)))
            .child(
                div()
                    .id("terminal")
                    .key_context("Terminal")
                    .track_focus(&focus)
                    .role(gpui::Role::Terminal)
                    .aria_label("Your terminal")
                    .flex_1()
                    .min_h_0()
                    .relative()
                    .overflow_hidden()
                    .mx(px(14.))
                    .mb(px(6.))
                    .cursor_text()
                    .font_family(MONO)
                    .text_size(px(13.))
                    .line_height(px(17.))
                    .whitespace_nowrap()
                    .child(
                        canvas(
                            move |bounds, window, cx| {
                                let style = window.text_style();
                                let font = window.text_system().resolve_font(&style.font());
                                let wide = window.text_system().ch_advance(font, px(13.)).unwrap_or(px(7.2));
                                let (rows, cols) = ((bounds.size.height / px(17.)) as u16, (bounds.size.width / wide) as u16);
                                this.update(cx, |this, _| {
                                    if let Some(term) = this.space.terminals.get_mut(this.space.term) {
                                        term.resize(rows, cols);
                                    }
                                });
                            },
                            |_, _, _, _| {},
                        )
                        .absolute()
                        .size_full(),
                    )
                    .children(rows.into_iter().map(|(text, marks)| div().h(px(17.)).child(gpui::StyledText::new(text).with_highlights(marks))))
                    .on_mouse_down(MouseButton::Left, cx.listener(|this, _, window, cx| window.focus(&this.space.term_focus.clone(), cx)))
                    .on_scroll(cx.listener(|this, event: &gpui::ScrollEvent, _, cx| {
                        let rows = (f32::from(event.delta.pixel_delta(px(17.)).y) / 17.).round() as i32;
                        if let Some(term) = this.space.terminal() {
                            term.scroll(rows);
                        }
                        cx.notify();
                    }))
                    .on_key_down(cx.listener(|this, event: &gpui::KeyDownEvent, _, cx| {
                        let key = &event.keystroke;
                        let paste = key.key == "v" && (key.modifiers.control || key.modifiers.platform) && !key.modifiers.alt;
                        let Some(term) = this.space.terminal() else { return };
                        if paste {
                            if let Some(text) = cx.read_from_clipboard().and_then(|item| item.text()) {
                                term.paste(&text);
                            }
                            cx.stop_propagation();
                        } else if term.key(key) {
                            cx.stop_propagation();
                        }
                    })),
            )
            .into_any_element()
    }

    // ---------- layout ----------

    /// The line between two panes. Dragging it changes the size, a double click puts the usual size back.
    pub(crate) fn divider(&self, t: &Theme, pane: Pane, cx: &mut Context<Self>) -> AnyElement {
        let upright = pane != Pane::Terminal;
        let hover = t.accent;
        let active = self.space.resizing.is_some_and(|(held, _, _)| held == pane);
        div()
            .id(match pane {
                Pane::Rail => "size-files",
                Pane::Agent => "size-agent",
                Pane::Terminal => "size-terminal",
            })
            .relative()
            .flex_none()
            .bg(if active { t.accent } else { t.line })
            .when(upright, |el| el.w(px(1.)).h_full())
            .when(!upright, |el| el.h(px(1.)).w_full())
            .child(
                // Wider than it looks, so it is easy to catch.
                div()
                    .id("grip")
                    .absolute()
                    .occlude()
                    .when(upright, |el| el.left(px(-3.)).w(px(7.)).h_full().cursor_col_resize())
                    .when(!upright, |el| el.top(px(-3.)).h(px(7.)).w_full().cursor_row_resize())
                    .hover(move |style| style.bg(alpha(hover, 0.35)))
                    .on_mouse_down(MouseButton::Left, cx.listener(move |this, event: &MouseDownEvent, _, cx| {
                        let usual = Prefs::default();
                        if event.click_count == 2 {
                            match pane {
                                Pane::Rail => this.prefs.rail_w = usual.rail_w,
                                Pane::Agent => this.prefs.agent_w = usual.agent_w,
                                Pane::Terminal => this.prefs.term_h = usual.term_h,
                            }
                            this.save_prefs();
                        } else {
                            let (at, size) = match pane {
                                Pane::Rail => (event.position.x, this.prefs.rail_w),
                                Pane::Agent => (event.position.x, this.prefs.agent_w),
                                Pane::Terminal => (event.position.y, this.prefs.term_h),
                            };
                            this.space.resizing = Some((pane, f32::from(at), size));
                        }
                        cx.stop_propagation();
                        cx.notify();
                    })),
            )
            .into_any_element()
    }

    pub(crate) fn close_dialog(&self, t: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let Some(ask) = &self.space.ask else { return div().into_any_element() };
        let names: Vec<String> = self.space.tabs.iter().map(|tab| tab.read(cx)).filter(|tab| ask.ids.contains(&tab.id)).map(|tab| tab.path.clone()).collect();
        let title = match names.as_slice() {
            [one] => format!("Save your edits to {}?", one.rsplit('/').next().unwrap_or(one)),
            many => format!("Save your edits to {} files?", many.len()),
        };
        let quit = ask.quit;
        let sheet = div()
            .id("close-dialog")
            .role(gpui::Role::AlertDialog)
            .aria_label(title.clone())
            .w(px(440.))
            .p(px(18.))
            .gap(px(12.))
            .child(div().font_family(DISPLAY).text_size(px(18.)).font_weight(FontWeight::SEMIBOLD).child(title))
            .child(div().flex().flex_col().font_family(MONO).text_size(px(12.)).text_color(t.muted).children(names.iter().take(8).cloned().map(|name| div().truncate().child(name))))
            .child(div().text_size(px(13.)).text_color(t.muted).child("Without saving, these edits are gone."))
            .child(
                div()
                    .flex()
                    .justify_end()
                    .gap(px(8.))
                    .child(ghost(t, "close-cancel", "Cancel").on_click(cx.listener(|this, _, window, cx| {
                        this.space.ask = None;
                        this.focus_main(window, cx);
                        cx.notify();
                    })))
                    .child(ghost(t, "close-drop", "Do not save").text_color(t.danger).on_click(cx.listener(|this, _, _, cx| {
                        this.answer_close(false, cx);
                        cx.notify();
                    })))
                    .child(primary(t, "close-save", if quit { "Save and quit" } else { "Save" }, true).on_click(cx.listener(|this, _, _, cx| {
                        this.answer_close(true, cx);
                        cx.notify();
                    }))),
            );
        self.backdrop(t, sheet, cx)
    }
}

/// "main.rs:42" is a name and a line.
pub(crate) fn split_line(query: &str) -> (&str, Option<usize>) {
    match query.rsplit_once(':') {
        Some((name, line)) if !line.is_empty() && line.chars().all(|c| c.is_ascii_digit()) => (name, line.parse().ok()),
        _ => (query.trim_end_matches(':'), None),
    }
}

/// Points right when closed, down when open.
fn chevron(t: &Theme, open: bool) -> AnyElement {
    let color = t.muted;
    canvas(
        |_, _, _| {},
        move |bounds, _, window, _| {
            let (c, r) = (bounds.center(), px(3.));
            let mut path = PathBuilder::stroke(px(1.4));
            if open {
                path.move_to(point(c.x - r, c.y - r * 0.5));
                path.line_to(point(c.x, c.y + r * 0.6));
                path.line_to(point(c.x + r, c.y - r * 0.5));
            } else {
                path.move_to(point(c.x - r * 0.5, c.y - r));
                path.line_to(point(c.x + r * 0.6, c.y));
                path.line_to(point(c.x - r * 0.5, c.y + r));
            }
            if let Ok(path) = path.build() {
                window.paint_path(path, color);
            }
        },
    )
    .size(px(12.))
    .into_any_element()
}

#[cfg(test)]
mod tests {
    use super::fuzzy;

    #[test]
    fn fuzzy_matches_in_order() {
        assert!(fuzzy("apps/engine/src/server.ts", "srvts"));
        assert!(fuzzy("README.md", "readme"));
        assert!(!fuzzy("main.rs", "nim"));
        assert!(fuzzy("anything", ""));
    }

    #[test]
    fn a_line_number_follows_the_name() {
        assert_eq!(super::split_line("main.rs:42"), ("main.rs", Some(42)));
        assert_eq!(super::split_line("main.rs:"), ("main.rs", None));
        assert_eq!(super::split_line("a:b"), ("a:b", None));
    }
}
