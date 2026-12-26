//! What the agent did to your files, change by change inside the editor (the idea is Void's), agents that work in a
//! copy of the project, and "@" in the message box to point the agent at something.

use super::*;
use crate::diff::{Op, diff_lines};
use crate::dev_extra::fuzzy;
use crate::studio::{Tag, s};
use serde_json::json;
use std::ops::Range;

/// One change: the lines it has now, and the lines that were there before.
#[derive(Clone, Debug, PartialEq)]
pub struct Hunk {
    pub now: Range<usize>,
    pub before: Range<usize>,
    pub gone: Vec<String>,
}

/// None when the file is too long to compare here.
pub fn hunks(before: &str, now: &str) -> Option<Vec<Hunk>> {
    let mut out: Vec<Hunk> = Vec::new();
    let (mut old, mut new) = (0, 0);
    let mut open = false;
    for (op, line) in diff_lines(before, now)? {
        if op == Op::Same {
            (old, new, open) = (old + 1, new + 1, false);
            continue;
        }
        if !open {
            out.push(Hunk { now: new..new, before: old..old, gone: Vec::new() });
            open = true;
        }
        let Some(last) = out.last_mut() else { continue };
        if op == Op::Add {
            new += 1;
            last.now.end = new;
        } else {
            old += 1;
            last.before.end = old;
            last.gone.push(line);
        }
    }
    Some(out)
}

/// `before` with one change taken over, so it no longer counts as a change.
fn accept(before: &str, now: &str, hunk: &Hunk) -> String {
    let taken: Vec<&str> = now.lines().skip(hunk.now.start).take(hunk.now.len()).collect();
    let mut lines: Vec<&str> = before.lines().collect();
    lines.splice(hunk.before.clone(), taken);
    let mut text = lines.join("\n");
    if now.ends_with('\n') && !text.is_empty() {
        text.push('\n');
    }
    text
}

/// The agent's changes in one open file.
pub(crate) struct Review {
    /// The agent's version this belongs to. A newer one starts over.
    after: String,
    /// The file before the agent, plus every change you kept.
    base: String,
    pub hunks: Vec<Hunk>,
    pub at: usize,
    /// The edit of the editor that `hunks` was counted for.
    edits: Option<u64>,
}

/// The words after "@" that stand for something other than a file.
const THINGS: [(&str, &str); 4] = [
    ("problems", "Errors and warnings from the language servers"),
    ("changes", "Which files differ from the last commit"),
    ("selection", "The code you have selected"),
    ("terminal", "What the terminal shows"),
];

/// The "@..." being typed at the end of the message.
pub(crate) fn mention_of(text: &str) -> Option<&str> {
    let word = text.rsplit(char::is_whitespace).next()?;
    word.strip_prefix('@').filter(|rest| rest.len() < 120)
}

impl Shell {
    // ---------- changes in the editor ----------

    /// The changed file on screen, when the agent on screen changed it in this project.
    fn change_of(&self, path: &str) -> Option<&ChangeRow> {
        self.open_changes().into_iter().find(|row| self.inside(&row.path) == path)
    }

    /// Keeps the marks of the open file up to date. Returns true when something on screen changed.
    pub(crate) fn follow_review(&mut self, cx: &mut Context<Self>) -> bool {
        let Some(editor) = self.editor().cloned() else { return false };
        let (path, edits) = (editor.read(cx).path.clone(), editor.read(cx).edits());
        let Some(row) = self.change_of(&path).cloned() else {
            let had = self.studio.reviews.remove(&path).is_some();
            if !editor.read(cx).agent_lines.is_empty() || !editor.read(cx).agent_gone.is_empty() {
                editor.update(cx, |editor, cx| {
                    editor.agent_lines.clear();
                    editor.agent_gone.clear();
                    cx.notify();
                });
            }
            return had;
        };
        let after = row.after.clone().unwrap_or_default();
        let review = self.studio.reviews.entry(path).or_insert_with(|| Review { after: after.clone(), base: row.before.clone().unwrap_or_default(), hunks: Vec::new(), at: 0, edits: None });
        if review.after != after {
            *review = Review { after, base: row.before.clone().unwrap_or_default(), hunks: Vec::new(), at: 0, edits: None };
        }
        if review.edits == Some(edits) {
            return false;
        }
        review.edits = Some(edits);
        let text = editor.read(cx).buffer.rope.to_string();
        review.hunks = hunks(&review.base, &text).unwrap_or_default();
        review.at = review.at.min(review.hunks.len().saturating_sub(1));
        let lines = review.hunks.iter().filter(|hunk| !hunk.now.is_empty()).map(|hunk| hunk.now.clone()).collect();
        let gone = review.hunks.iter().filter(|hunk| hunk.now.is_empty()).map(|hunk| hunk.now.start).collect();
        editor.update(cx, |editor, cx| {
            editor.agent_lines = lines;
            editor.agent_gone = gone;
            cx.notify();
        });
        true
    }

    pub(crate) fn step_change(&mut self, by: isize, window: &mut Window, cx: &mut Context<Self>) {
        let Some(editor) = self.editor().cloned() else { return };
        let path = editor.read(cx).path.clone();
        let Some(review) = self.studio.reviews.get_mut(&path).filter(|review| !review.hunks.is_empty()) else {
            self.toast("No agent changes left to look at in this file.", Tone::Info);
            return;
        };
        review.at = (review.at as isize + by).rem_euclid(review.hunks.len() as isize) as usize;
        let line = review.hunks[review.at].now.start + 1;
        editor.update(cx, |editor, cx| editor.go_to_line(line, cx));
        self.focus_main(window, cx);
    }

    pub(crate) fn settle_change(&mut self, keep: bool, window: &mut Window, cx: &mut Context<Self>) {
        let Some(editor) = self.editor().cloned() else { return };
        let path = editor.read(cx).path.clone();
        self.follow_review(cx);
        let Some(row) = self.change_of(&path).map(|row| row.path.clone()) else { return };
        let Some(review) = self.studio.reviews.get_mut(&path) else { return };
        let Some(hunk) = review.hunks.get(review.at).cloned() else { return };
        if keep {
            let text = editor.read(cx).buffer.rope.to_string();
            review.base = accept(&review.base, &text, &hunk);
            review.edits = None;
        } else {
            // Your own edits that are not saved yet stay unsaved.
            let mine = editor.read(cx).dirty();
            editor.update(cx, |editor, cx| editor.swap_lines(hunk.now.clone(), &hunk.gone, cx));
            if !mine {
                self.save(&editor, true, cx);
            }
        }
        self.follow_review(cx);
        if self.studio.reviews.get(&path).is_some_and(|review| review.hunks.is_empty()) {
            self.keep_change(&row);
            self.follow_review(cx);
            self.next_changed_file(window, cx);
        } else {
            self.step_change(0, window, cx);
        }
    }

    fn next_changed_file(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let here = self.editor_path(cx);
        let Some(next) = self.open_changes().into_iter().filter(|row| row.after.is_some()).map(|row| self.inside(&row.path)).find(|path| *path != here) else { return };
        self.open_file(next, cx);
        self.focus_main(window, cx);
    }

    /// The bar under the code while the agent's changes wait for you.
    pub(crate) fn change_bar(&self, t: &Theme, path: &str, cx: &mut Context<Self>) -> Option<AnyElement> {
        let review = self.studio.reviews.get(path).filter(|review| !review.hunks.is_empty())?;
        let hunk = review.hunks.get(review.at)?;
        let row = self.change_of(path)?.path.clone();
        let (keep_row, undo_row) = (row.clone(), row);
        let more = self.open_changes().len() > 1;
        let gone = hunk.gone.iter().take(6).map(|line| div().truncate().child(line.clone()));
        let hidden = hunk.gone.len().saturating_sub(6);
        Some(
            div()
                .flex_none()
                .border_t_1()
                .border_color(t.line)
                .bg(t.panel)
                .text_size(px(12.))
                .when(!hunk.gone.is_empty(), |el| {
                    el.child(
                        div()
                            .px(px(14.))
                            .pt(px(6.))
                            .font_family(MONO)
                            .text_color(t.danger)
                            .child(div().font_family(UI).text_color(t.muted).child("Removed here:"))
                            .children(gone)
                            .when(hidden > 0, |el| el.child(div().font_family(UI).text_color(t.muted).child(format!("and {hidden} more lines")))),
                    )
                })
                .child(
                    div()
                        .px(px(14.))
                        .py(px(6.))
                        .flex()
                        .flex_wrap()
                        .items_center()
                        .gap(px(6.))
                        .child(div().id("change-count").role(gpui::Role::Status).mr(px(6.)).child(format!("Agent change {} of {}", review.at + 1, review.hunks.len())))
                        .child(div().mr(px(6.)).text_color(t.ok).child(format!("+{}", hunk.now.len())))
                        .child(div().mr(px(6.)).text_color(t.danger).child(format!("-{}", hunk.gone.len())))
                        .child(primary(t, "change-keep", "Keep", true).px(px(10.)).py(px(3.)).text_size(px(12.)).tooltip(tip(t, "Keep this change. Alt+Enter")).on_click(cx.listener(|this, _, window, cx| this.settle_change(true, window, cx))))
                        .child(panels::small(t, "change-undo", "Undo").tooltip(tip(t, "Put the lines before the agent back. Shift+Alt+Enter")).on_click(cx.listener(|this, _, window, cx| this.settle_change(false, window, cx))))
                        .child(panels::small(t, "change-previous", "Previous").tooltip(tip(t, "Alt+K")).on_click(cx.listener(|this, _, window, cx| this.step_change(-1, window, cx))))
                        .child(panels::small(t, "change-next", "Next").tooltip(tip(t, "Alt+J")).on_click(cx.listener(|this, _, window, cx| this.step_change(1, window, cx))))
                        .child(div().flex_1())
                        .child(panels::small(t, "file-undo", "Undo file").on_click(cx.listener(move |this, _, _, cx| {
                            this.undo_change(&undo_row);
                            cx.notify();
                        })))
                        .child(panels::small(t, "file-keep", "Keep file").on_click(cx.listener(move |this, _, window, cx| {
                            this.keep_change(&keep_row);
                            this.next_changed_file(window, cx);
                            cx.notify();
                        })))
                        .when(more, |el| {
                            el.child(panels::small(t, "file-next", "Next file").on_click(cx.listener(|this, _, window, cx| {
                                this.next_changed_file(window, cx);
                                cx.notify();
                            })))
                        }),
                )
                .into_any_element(),
        )
    }

    // ---------- agents in a copy ----------

    pub(crate) fn load_copies(&mut self) {
        if self.trusted == Some(true) && self.studio.status.as_ref().is_some_and(|status| status["repo"].as_bool() == Some(true)) {
            self.ide_get("git/copies", &[], Tag::Copies);
        }
    }

    /// The copy the agent on screen works in.
    pub(crate) fn copy_here(&self) -> Option<&serde_json::Value> {
        let id = self.session.as_ref()?;
        self.studio.copies.iter().find(|copy| s(copy, "session") == id)
    }

    /// "Your own copy" for the next agent, or why that does not work here.
    pub(crate) fn new_copy(&mut self) {
        if self.trusted != Some(true) {
            self.toast("Trust this folder first. A copy is made with Git, and a repository can run its own programs.", Tone::Info);
        } else if self.studio.status.as_ref().is_none_or(|status| status["repo"].as_bool() != Some(true)) {
            self.toast("An agent gets a copy through Git, and this folder is not a Git repository yet. The Git panel can make it one.", Tone::Info);
        } else {
            self.git("copy", json!({}));
        }
    }

    pub(crate) fn copy_bar(&self, t: &Theme, cx: &mut Context<Self>) -> Option<AnyElement> {
        let copy = self.copy_here()?;
        let files: Vec<String> = copy["files"].as_array().into_iter().flatten().filter_map(|file| file.as_str().map(str::to_string)).collect();
        let id = s(copy, "session").to_string();
        let (bring, back, gone) = (id.clone(), id.clone(), id);
        let idle = self.studio.busy.is_none() && !self.busy();
        let about = match files.len() {
            0 if copy["canUndo"].as_bool() == Some(true) => "This agent works in its own copy. Everything it changed is in your project.".to_string(),
            0 => "This agent works in its own copy. Nothing changed there yet.".into(),
            1 => "This agent works in its own copy. 1 file changed there.".into(),
            n => format!("This agent works in its own copy. {n} files changed there."),
        };
        let lost = if files.is_empty() { "Delete this agent's copy?".to_string() } else { format!("Delete this agent's copy? Its changes in {} files that you have not brought in are lost.", files.len()) };
        Some(
            div()
                .mx(px(10.))
                .p(px(10.))
                .rounded(px(widgets::R_CARD))
                .border_1()
                .border_color(t.line)
                .bg(t.bg_soft)
                .flex()
                .flex_col()
                .gap(px(6.))
                .text_size(px(12.))
                .child(about)
                .children((!files.is_empty()).then(|| {
                    let more = files.len().saturating_sub(5);
                    div().font_family(MONO).text_color(t.muted).children(files.iter().take(5).map(|file| div().truncate().child(file.clone()))).when(more > 0, |el| el.child(format!("and {more} more")))
                }))
                .child(
                    div()
                        .flex()
                        .flex_wrap()
                        .gap(px(6.))
                        .when(!files.is_empty(), |el| {
                            el.child(primary(t, "copy-bring", "Bring into the project", idle).on_click(cx.listener(move |this, _, _, cx| {
                                this.git("copy-bring", json!({ "session": bring }));
                                cx.notify();
                            })))
                        })
                        .when(copy["canUndo"].as_bool() == Some(true), |el| {
                            el.child(ghost(t, "copy-undo", "Take out again").tooltip(tip(t, "Undoes the last time you brought changes in")).on_click(cx.listener(move |this, _, _, cx| {
                                this.git("copy-undo", json!({ "session": back }));
                                cx.notify();
                            })))
                        })
                        .child(ghost(t, "copy-discard", "Delete copy").text_color(t.danger).on_click(cx.listener(move |this, _, _, cx| {
                            this.studio.confirm = Some((lost.clone(), "copy-discard", json!({ "session": gone })));
                            cx.notify();
                        }))),
                )
                .into_any_element(),
        )
    }

    // ---------- "@" in the message box ----------

    pub(crate) fn mentions(&self, cx: &App) -> Vec<(String, String)> {
        if self.tab == Tab::Cowork || self.studio.no_mentions {
            return Vec::new();
        }
        let text = self.composer.read(cx).text();
        let Some(query) = mention_of(&text) else { return Vec::new() };
        let mut rows: Vec<(String, String)> = THINGS.iter().filter(|(name, _)| name.starts_with(&query.to_lowercase())).map(|(name, about)| (name.to_string(), about.to_string())).collect();
        if rows.iter().any(|(name, _)| name == query) {
            // Typed in full: nothing left to pick.
            return Vec::new();
        }
        let local = self.files.iter().flatten().filter(|(_, _, dir)| !dir).map(|(path, _, _)| path);
        let mut seen = HashSet::new();
        for path in self.studio.mention_found.iter().chain(local) {
            if path == query {
                return Vec::new();
            }
            if rows.len() < 8 && fuzzy(path, query) && seen.insert(path) {
                rows.push((path.clone(), String::new()));
            }
        }
        rows
    }

    /// The message box changed: look for files that fit what is typed after "@".
    pub(crate) fn follow_mention(&mut self, cx: &App) {
        self.studio.no_mentions = false;
        let text = self.composer.read(cx).text();
        let query = mention_of(&text).unwrap_or("").to_string();
        if query != self.studio.mention_sent {
            self.studio.mention_pick = 0;
            self.studio.mention_sent = query.clone();
            if query.is_empty() {
                self.studio.mention_found.clear();
            } else {
                self.send_cmd(Cmd::Mentions { root: self.project_root.clone(), query });
            }
        }
    }

    pub(crate) fn take_mention(&mut self, at: usize, window: &mut Window, cx: &mut Context<Self>) -> bool {
        let Some((name, _)) = self.mentions(cx).into_iter().nth(at) else { return false };
        let text = self.composer.read(cx).text().to_string();
        let keep = text.len() - mention_of(&text).map_or(0, str::len);
        self.composer.update(cx, |input, cx| input.set_text(&format!("{}{name} ", &text[..keep]), cx));
        window.focus(&self.composer.focus_handle(cx), cx);
        cx.notify();
        true
    }

    pub(crate) fn walk_mentions(&mut self, by: isize, cx: &mut Context<Self>) {
        let count = self.mentions(cx).len() as isize;
        if count > 0 {
            self.studio.mention_pick = (self.studio.mention_pick as isize + by).rem_euclid(count) as usize;
            cx.stop_propagation();
            cx.notify();
        }
    }

    pub(crate) fn mention_list(&self, t: &Theme, cx: &mut Context<Self>) -> Option<AnyElement> {
        let rows = self.mentions(cx);
        if rows.is_empty() {
            return None;
        }
        let hover = t.panel_2;
        Some(
            div()
                .id("mentions")
                .role(gpui::Role::ListBox)
                .aria_label("What to point the agent at")
                .border_b_1()
                .border_color(t.line)
                .p(px(4.))
                .children(rows.into_iter().enumerate().map(|(at, (name, about))| {
                    let on = at == self.studio.mention_pick;
                    div()
                        .id(("mention", at))
                        .role(gpui::Role::ListBoxOption)
                        .aria_selected(on)
                        .h(px(26.))
                        .px(px(8.))
                        .flex()
                        .items_center()
                        .gap(px(10.))
                        .rounded(px(widgets::R_SMALL))
                        .text_size(px(12.))
                        .cursor_pointer()
                        .when(on, |el| el.bg(alpha(t.accent, 0.18)))
                        .hover(move |style| style.bg(hover))
                        .child(div().flex_none().max_w_full().truncate().font_family(MONO).child(format!("@{name}")))
                        .child(div().flex_1().min_w_0().truncate().text_color(t.muted).child(about))
                        .on_click(cx.listener(move |this, _, window, cx| {
                            this.take_mention(at, window, cx);
                        }))
                }))
                .into_any_element(),
        )
    }

    /// What the agent gets on top of your words for each "@" in them.
    pub(crate) fn mentioned(&self, text: &str, cx: &App) -> String {
        let mut out = String::new();
        let names: Vec<&str> = text.split_whitespace().filter_map(|word| word.strip_prefix('@')).map(|word| word.trim_end_matches([',', '.', ';', ':', ')', '?', '!'])).collect();
        let mut add = |title: &str, body: String| {
            let body: String = if body.trim().is_empty() { "(nothing)".into() } else { body.chars().take(12_000).collect() };
            out.push_str(&format!("\n\n[{title}]\n{body}"));
        };
        if names.contains(&"problems") {
            let found = self.all_problems();
            let rows = found.iter().flat_map(|(path, list)| list.iter().map(move |problem| format!("{path}:{}: {}: {}", problem.from.0 + 1, if problem.error { "error" } else { "warning" }, problem.text)));
            add("Problems from the language servers and the last build", rows.take(200).collect::<Vec<_>>().join("\n"));
        }
        if names.contains(&"changes") {
            let rows = |key: &str| self.studio.status.iter().flat_map(|status| status[key].as_array().into_iter().flatten()).map(|row| format!("{}: {}", s(row, "state"), s(row, "path"))).collect::<Vec<_>>();
            add("Files that differ from the last commit", [rows("staged"), rows("changes"), rows("conflicts")].concat().join("\n"));
        }
        if names.contains(&"selection") {
            let picked = self.editor().map(|editor| editor.read(cx)).filter(|editor| !editor.buffer.selection().is_empty());
            add("Selected code", picked.map(|editor| format!("{} line {}:\n{}", editor.path, editor.buffer.place(editor.buffer.selection().start).0 + 1, editor.buffer.selected_text())).unwrap_or_default());
        }
        if names.contains(&"terminal") {
            add("The terminal", self.space.terminal().map(|terminal| terminal.text()).unwrap_or_default().trim_end().to_string());
        }
        if names.iter().any(|name| name.contains(['/', '.'])) {
            out.push_str("\n\n(Names after @ are files in this project. Read them first.)");
        }
        out
    }
}

/// Text from a program or a file, for the message box: its "@terminal" and the like attach nothing.
pub(crate) fn quoted(text: &str) -> String {
    let mut out = text.to_string();
    // Again until nothing changes: taking one "@" out of "@@terminal" leaves another.
    while let Some((name, _)) = THINGS.iter().find(|(name, _)| out.contains(&format!("@{name}"))) {
        out = out.replace(&format!("@{name}"), name);
    }
    out
}

/// The same for a message that somebody else wrote and that goes back into the box: it starts no command either.
pub(crate) fn harmless(text: &str) -> String {
    let text = quoted(text.trim());
    if text.starts_with('/') { format!("My answer: {text}") } else { text }
}

#[cfg(test)]
mod tests {
    #[test]
    fn an_offered_answer_comes_back_without_powers() {
        assert_eq!(super::harmless(" /run @terminal"), "My answer: /run terminal");
        assert_eq!(super::harmless("Use Postgres"), "Use Postgres");
    }

    #[test]
    fn quoted_text_attaches_nothing() {
        assert_eq!(super::quoted("see @@terminal and @problems, mail a@b.c"), "see terminal and problems, mail a@b.c");
    }

    use super::{accept, hunks, mention_of};

    #[test]
    fn finds_and_accepts_changes_one_by_one() {
        let (before, now) = ("a\nb\nc\nd\ne\n", "a\nB\nB2\nc\ne\nf\n");
        let found = hunks(before, now).unwrap();
        assert_eq!(found.iter().map(|h| (h.now.clone(), h.before.clone(), h.gone.join(","))).collect::<Vec<_>>(), [(1..3, 1..2, "b".into()), (4..4, 3..4, "d".into()), (5..6, 5..5, String::new())]);
        // Each one kept leaves the others, whatever the order.
        for order in [[0, 0, 0], [2, 1, 0], [1, 1, 0]] {
            let mut base = before.to_string();
            for (left, at) in [3, 2, 1].into_iter().zip(order) {
                let open = hunks(&base, now).unwrap();
                assert_eq!(open.len(), left);
                base = accept(&base, now, &open[at]);
            }
            assert_eq!(base, now);
        }
        assert_eq!(hunks("", "x\ny").unwrap()[0].now, 0..2);
        assert_eq!(accept("", "x\ny", &hunks("", "x\ny").unwrap()[0]), "x\ny");
        assert!(hunks("same\n", "same\n").unwrap().is_empty());
    }

    #[test]
    fn sees_what_is_typed_after_the_sign() {
        assert_eq!(mention_of("look at @src/ma"), Some("src/ma"));
        assert_eq!(mention_of("@"), Some(""));
        assert_eq!(mention_of("mail a@b.c"), None);
        assert_eq!(mention_of("@src/main.rs "), None);
    }
}
