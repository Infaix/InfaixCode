//! Dev tab, Cursor-inspired: files and the agent's changes on the left, the editor (or a review diff)
//! in the middle with a breadcrumb, the agent beside it with the open file as context, the user's
//! terminal below. Ctrl+P opens a file by name, Ctrl+L jumps to the agent box.
use super::*;
use diff::{Op, diff_lines};
use widgets::{control, toggle};

const QUICK_LIMIT: usize = 12;

/// Subsequence match: every typed character appears in order. Shorter paths rank first.
fn fuzzy(path: &str, query: &str) -> bool {
    let mut chars = path.chars().map(|c| c.to_ascii_lowercase());
    query.chars().filter(|c| !c.is_whitespace()).all(|q| chars.any(|c| c == q.to_ascii_lowercase()))
}

impl Shell {
    pub(crate) fn open_quick(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.quick_open = !self.quick_open;
        self.skills_open = false;
        if self.quick_open {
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
        let query = self.quick_input.read(cx).text().trim().to_string();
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

    pub(crate) fn quick_first(&self, cx: &App) -> Option<(String, String)> {
        self.quick_matches(cx).into_iter().next()
    }

    fn open_file(&mut self, path: String) {
        self.diff_of = None;
        self.send_cmd(Cmd::File { root: self.project_root.clone(), path });
    }

    pub(crate) fn quick_open_sheet(&self, t: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let rows = self.quick_matches(cx);
        let mut list = div().flex().flex_col();
        if self.files.is_none() {
            list = list.child(div().p(px(14.)).text_color(t.muted).child("Loading files."));
        } else if rows.is_empty() {
            list = list.child(div().p(px(14.)).text_color(t.muted).child("No file matches that name."));
        }
        for (path, name) in rows {
            let open = path.clone();
            let hover = t.panel_2;
            list = list.child(
                control(t, SharedString::from(format!("quick-{path}")), format!("Open {path}"))
                    .px(px(14.))
                    .py(px(6.))
                    .flex()
                    .gap(px(10.))
                    .hover(move |style| style.bg(hover))
                    .child(div().child(name))
                    .child(div().flex_1().truncate().font_family(MONO).text_size(px(12.)).text_color(t.muted).child(path))
                    .on_click(cx.listener(move |this, _, window, cx| {
                        this.quick_open = false;
                        this.set_tab(Tab::Dev);
                        this.open_file(open.clone());
                        window.focus(&this.composer.focus_handle(cx), cx);
                        cx.notify();
                    })),
            );
        }
        div()
            .absolute()
            .top_0()
            .left_0()
            .size_full()
            .bg(alpha(t.bg, 0.6))
            .flex()
            .justify_center()
            .pt(px(64.))
            .child(
                div()
                    .id("quick-open")
                    .occlude()
                    .role(gpui::Role::Dialog)
                    .aria_label("Open file")
                    .w(px(560.))
                    .max_h(px(460.))
                    .flex()
                    .flex_col()
                    .rounded(px(4.))
                    .bg(t.panel)
                    .border_1()
                    .border_color(t.line)
                    .shadow_lg()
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
                            .child("Searches the whole project. Enter opens the top match, Esc closes.")
                            .child(ghost(t, "quick-close", "Close").on_click(cx.listener(|this, _, window, cx| {
                                this.quick_open = false;
                                window.focus(&this.composer.focus_handle(cx), cx);
                                cx.notify();
                            }))),
                    ),
            )
            .into_any_element()
    }

    fn breadcrumb(&self, t: &Theme) -> AnyElement {
        let mut row = div().flex().items_center().gap(px(6.)).font_family(MONO).text_size(px(12.)).text_color(t.muted);
        let (path, what) = match &self.diff_of {
            Some(path) => (path.clone(), Some("review")),
            None => (self.editor_path.clone(), None),
        };
        if path.is_empty() {
            return row.child("No file open. Ctrl+P finds one by name.").into_any_element();
        }
        let root_name = std::path::Path::new(&self.project_root)
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default();
        let parts: Vec<&str> = path.split(['/', '\\']).filter(|p| !p.is_empty()).collect();
        row = row.child(div().child(root_name));
        for (i, part) in parts.iter().enumerate() {
            let last = i + 1 == parts.len();
            row = row.child(div().child("/")).child(div().when(last, |el| el.text_color(t.text)).child(part.to_string()));
        }
        if let Some(what) = what {
            row = row.child(tag(t, what, t.accent));
        }
        row.into_any_element()
    }

    fn changes_list(&self, t: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let mut col = div().flex().flex_col();
        match (&self.session, &self.changes) {
            (None, _) => return col.child(div().px(px(14.)).text_size(px(12.)).text_color(t.muted).child("No session yet.")).into_any_element(),
            (Some(_), None) => return col.child(div().px(px(14.)).text_size(px(12.)).text_color(t.muted).child("Loading changes.")).into_any_element(),
            (Some(_), Some(rows)) if rows.is_empty() => {
                return col
                    .child(div().px(px(14.)).text_size(px(12.)).text_color(t.muted).child("The agent has not changed any files in this session."))
                    .into_any_element();
            }
            _ => {}
        }
        for row in self.changes.iter().flatten() {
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
            return div().p(px(16.)).text_color(t.muted).child("This change is no longer listed.").into_any_element();
        };
        let _ = row;
        let mut list = div().id("diff").flex_1().min_h_0().overflow_y_scroll().flex().flex_col().font_family(MONO).text_size(px(13.));
        let cached = self.diff_ops.as_ref().filter(|(p, _)| p == path).and_then(|(_, ops)| ops.as_ref());
        match cached {
            None => list = list.child(div().p(px(16.)).text_color(t.muted).child("This file is too large to review here. Open it instead.")),
            Some(ops) => {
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
                    .child(div().flex_1().text_size(px(12.)).text_color(t.muted).child("Changes since the session started. Rewind from the CLI with /rewind."))
                    .child(ghost(t, "diff-open", "Open file").on_click(cx.listener(move |this, _, _, cx| {
                        this.open_file(open.clone());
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

    pub(crate) fn dev_view(&self, t: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let files: AnyElement = match &self.files {
            None => div().px(px(14.)).text_color(t.muted).child("Loading files.").into_any_element(),
            Some(rows) => {
                let mut list = div().flex().flex_col();
                if !self.file_dir.is_empty() {
                    let up = self.file_dir.rsplit_once('/').map(|(parent, _)| parent.to_string()).unwrap_or_default();
                    let hover = t.panel;
                    list = list.child(
                        control(t, "file-up", "Up one folder")
                            .px(px(14.))
                            .py(px(4.))
                            .text_size(px(13.))
                            .text_color(t.accent)
                            .hover(move |style| style.bg(hover))
                            .child(format!("..  {}", self.file_dir))
                            .on_click(cx.listener(move |this, _, _, cx| {
                                this.send_cmd(Cmd::Files { root: this.project_root.clone(), dir: up.clone() });
                                cx.notify();
                            })),
                    );
                }
                if rows.is_empty() {
                    list = list.child(div().px(px(14.)).text_color(t.muted).child("This folder is empty."));
                }
                for (path, name, is_dir) in rows {
                    let open = path.clone();
                    let is_dir = *is_dir;
                    let active = self.editor_path == *path && self.diff_of.is_none();
                    let hover = t.panel;
                    list = list.child(
                        control(t, SharedString::from(format!("file-{path}")), format!("{} {path}", if is_dir { "Open folder" } else { "Open" }))
                            .px(px(14.))
                            .py(px(4.))
                            .flex()
                            .gap(px(6.))
                            .text_size(px(13.))
                            .text_color(if active || is_dir { t.text } else { t.muted })
                            .when(active, |el| el.bg(t.panel))
                            .hover(move |style| style.bg(hover))
                            .child(div().flex_1().truncate().child(name.clone()))
                            .when(is_dir, |el| el.child(div().text_color(t.muted).child("/")))
                            .on_click(cx.listener(move |this, _, _, cx| {
                                if is_dir {
                                    this.send_cmd(Cmd::Files { root: this.project_root.clone(), dir: open.clone() });
                                } else {
                                    this.open_file(open.clone());
                                }
                                cx.notify();
                            })),
                    );
                }
                list.into_any_element()
            }
        };
        let line_count = self.editor.len_lines().min(5000);
        let editor: AnyElement = if self.diff_of.is_some() {
            self.diff_pane(t, cx)
        } else if self.editor_path.is_empty() {
            div()
                .flex_1()
                .flex()
                .flex_col()
                .items_center()
                .justify_center()
                .gap(px(6.))
                .text_color(t.muted)
                .child("Open a file from the list, or press Ctrl+P.")
                .child(div().text_size(px(12.)).child("The agent sees the open file when you send from this tab."))
                .into_any_element()
        } else {
            let gutter = t.muted;
            uniform_list(
                "editor",
                line_count,
                cx.processor(move |this, range: std::ops::Range<usize>, _, _| {
                    range
                        .map(|ix| {
                            let text = this.editor.line(ix).to_string();
                            div()
                                .id(ix)
                                .flex()
                                .font_family(MONO)
                                .text_size(px(13.))
                                .child(div().w(px(52.)).pr(px(12.)).flex().justify_end().text_color(gutter).child(format!("{}", ix + 1)))
                                .child(div().child(text.trim_end_matches(['\n', '\r']).to_string()))
                        })
                        .collect::<Vec<_>>()
                }),
            )
            .track_scroll(&self.editor_scroll)
            .flex_1()
            .into_any_element()
        };
        let change_count = self.changes.as_ref().map(Vec::len).unwrap_or(0);
        let term_lines = self.terminal.snapshot();
        let tail: Vec<String> = term_lines.iter().rev().take(9).rev().cloned().collect();
        let include = self.prefs.include_open_file;
        div()
            .size_full()
            .flex()
            .flex_col()
            .child(
                div()
                    .flex_1()
                    .min_h_0()
                    .flex()
                    .child(
                        div()
                            .id("dev-rail")
                            .w(px(250.))
                            .flex_none()
                            .flex()
                            .flex_col()
                            .bg(t.bg_soft)
                            .border_r_1()
                            .border_color(t.line)
                            .overflow_y_scroll()
                            .child(
                                div()
                                    .flex()
                                    .items_center()
                                    .justify_between()
                                    .px(px(14.))
                                    .py(px(10.))
                                    .child(label(t, "Changes"))
                                    .child(div().font_family(MONO).text_size(px(12.)).text_color(t.muted).child(format!("{change_count}"))),
                            )
                            .child(self.changes_list(t, cx))
                            .child(
                                div()
                                    .flex()
                                    .items_center()
                                    .justify_between()
                                    .px(px(14.))
                                    .pt(px(16.))
                                    .pb(px(8.))
                                    .child(label(t, "Files"))
                                    .child(ghost(t, "quick", "Ctrl+P").tooltip(tip(t, "Open a file by name")).on_click(cx.listener(|this, _, window, cx| {
                                        this.open_quick(window, cx);
                                        cx.notify();
                                    }))),
                            )
                            .child(files),
                    )
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .flex()
                            .flex_col()
                            .bg(t.code)
                            .child(div().px(px(14.)).py(px(10.)).border_b_1().border_color(t.line).child(self.breadcrumb(t)))
                            .child(div().flex_1().min_h_0().flex().flex_col().py(px(8.)).child(editor)),
                    )
                    .child(
                        div()
                            .w(px(380.))
                            .flex_none()
                            .flex()
                            .flex_col()
                            .border_l_1()
                            .border_color(t.line)
                            .child(
                                div()
                                    .flex()
                                    .items_center()
                                    .gap(px(8.))
                                    .px(px(14.))
                                    .pt(px(12.))
                                    .child(div().flex_1().child(label(t, "Agent")))
                                    .child(div().text_size(px(12.)).text_color(t.muted).child("Send open file"))
                                    .child(toggle(t, "include-file", "Send the open file with each message", include).on_click(cx.listener(|this, _, _, cx| {
                                        this.prefs.include_open_file = !this.prefs.include_open_file;
                                        this.save_prefs();
                                        cx.notify();
                                    }))),
                            )
                            .child(self.transcript(t, true))
                            .children(self.approval_bar(t, cx))
                            .child(self.composer_row(t, cx)),
                    ),
            )
            .child(
                div()
                    .h(px(200.))
                    .flex_none()
                    .flex()
                    .flex_col()
                    .bg(t.code)
                    .border_t_1()
                    .border_color(t.line)
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap(px(10.))
                            .px(px(14.))
                            .py(px(8.))
                            .child(label(t, "Terminal"))
                            .child(div().text_size(px(12.)).text_color(t.muted).child("Yours. The agent never types here.")),
                    )
                    .child(
                        div()
                            .flex_1()
                            .min_h_0()
                            .px(px(14.))
                            .font_family(MONO)
                            .text_size(px(12.))
                            .flex()
                            .flex_col()
                            .children(tail.into_iter().map(|line| div().child(line))),
                    )
                    .child(
                        div()
                            .flex()
                            .gap(px(8.))
                            .px(px(14.))
                            .py(px(8.))
                            .child(div().flex_1().rounded(px(3.)).border_1().border_color(t.line).overflow_hidden().child(self.term_input.clone()))
                            .child(ghost(t, "term-run", "Run").on_click(cx.listener(|this, _, window, cx| {
                                this.run_terminal(window, cx);
                                cx.notify();
                            }))),
                    ),
            )
            .into_any_element()
    }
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
}
