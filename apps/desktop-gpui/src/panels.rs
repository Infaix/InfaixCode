//! The Git, Search, Extensions, Outline and Problems views, and the second editor.
use super::*;
use crate::activity::thousands;
use crate::diff::Op;

use crate::menubar::What;
use crate::studio::{Shelf, outline, s};
use widgets::{control, glass, toggle};

/// A registry tool is there when a listed tool server runs the same command with the same arguments. The engine's add checks it the same way.
pub(crate) fn tool_is_listed(listed: &[Value], row: &Value) -> bool {
    let command = row["command"].as_str().unwrap_or("");
    !command.is_empty() && listed.iter().any(|server| server["command"].as_str() == Some(command) && server["args"] == row["args"])
}

fn note(t: &Theme, text: impl Into<SharedString>) -> gpui::Div {
    div().px(px(12.)).py(px(8.)).text_size(px(12.)).text_color(t.muted).child(text.into())
}

fn field(t: &Theme, input: &Entity<TextInput>) -> gpui::Div {
    div().rounded(px(widgets::R_SMALL)).border_1().border_color(t.line).overflow_hidden().child(input.clone())
}

pub(crate) fn small(t: &Theme, id: impl Into<gpui::ElementId>, text: impl Into<SharedString>) -> gpui::Stateful<gpui::Div> {
    ghost(t, id, text).px(px(7.)).py(px(2.)).text_size(px(12.))
}

fn heading(t: &Theme, text: String) -> gpui::Div {
    div().px(px(12.)).pt(px(10.)).pb(px(4.)).flex().flex_wrap().items_center().gap(px(6.)).text_size(px(12.)).font_weight(FontWeight::SEMIBOLD).child(div().flex_1().child(text)).text_color(t.text)
}

fn scroller(id: &'static str) -> gpui::Stateful<gpui::Div> {
    div().id(id).size_full().overflow_y_scroll().flex().flex_col()
}

pub(crate) const REVIEW: &str = "Review my changes that are not committed yet. Look for bugs, missing tests and risky parts, with file and line. Do not change any files.";

impl Shell {
    // ---------- Git ----------

    pub(crate) fn git_view(&self, t: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let studio = &self.studio;
        let body = scroller("git").pb(px(16.));
        if self.trusted.is_none() {
            return body.child(note(t, "Asking the engine about this folder.")).into_any_element();
        }
        if self.trusted != Some(true) {
            return body
                .child(note(t, "Git can run programs that a project brings along, so it only works in folders you trust."))
                .child(div().px(px(12.)).child(primary(t, "git-trust", "Trust this folder", true).on_click(cx.listener(|this, _, _, cx| {
                    this.send_cmd(Cmd::Trust { session: this.session.clone(), root: this.project_root.clone(), trusted: true });
                    cx.notify();
                }))))
                .into_any_element();
        }
        let error = studio.git_error.clone().map(|err| {
            div().mx(px(12.)).my(px(8.)).p(px(8.)).rounded(px(widgets::R_SMALL)).border_1().border_color(alpha(t.danger, 0.6)).text_size(px(12.)).flex().flex_col().gap(px(6.)).child(div().text_color(t.text).child(err.clone())).child(
                div()
                    .flex()
                    .gap(px(6.))
                    .when(err.contains("both have new commits"), |el| {
                        el.child(small(t, "git-merge", "Merge them").on_click(cx.listener(|this, _, _, _| this.git("sync", json!({ "how": "merge" })))))
                            .child(small(t, "git-rebase", "Put mine on top").on_click(cx.listener(|this, _, _, _| this.git("sync", json!({ "how": "rebase" })))))
                    })
                    .child(small(t, "git-retry", "Check again").on_click(cx.listener(|this, _, _, _| {
                        this.studio.git_error = None;
                        this.load_git();
                    }))),
            )
        });
        let Some(status) = &studio.status else {
            return body.children(error).when(studio.git_error.is_none(), |el| el.child(div().p(px(12.)).child(widgets::skeleton(t, 5)))).into_any_element();
        };
        if status["repo"].as_bool() != Some(true) {
            return body
                .children(error)
                .child(note(t, "This folder is not a Git repository yet. Making it one lets you save versions of your work and publish them."))
                .child(div().px(px(12.)).child(primary(t, "git-init", "Create a repository", studio.busy.is_none()).on_click(cx.listener(|this, _, _, _| this.git("init", json!({}))))))
                .into_any_element();
        }
        let (ahead, behind) = (status["ahead"].as_u64().unwrap_or(0), status["behind"].as_u64().unwrap_or(0));
        let rows = |key: &str| status[key].as_array().cloned().unwrap_or_default();
        let (staged, changes, conflicts) = (rows("staged"), rows("changes"), rows("conflicts"));
        let upstream = !s(status, "upstream").is_empty();
        let published = status["remotes"].as_array().is_some_and(|remotes| !remotes.is_empty());
        let idle = studio.busy.is_none();
        let count = staged.len() + changes.len() + conflicts.len();

        let head = div()
            .px(px(12.))
            .pt(px(8.))
            .flex()
            .items_center()
            .gap(px(6.))
            .child(small(t, "git-branch", format!("Branch: {}", s(status, "branch"))).max_w(px(180.)).overflow_hidden().tooltip(tip(t, "Switch, create, merge or delete branches")).on_click(cx.listener(|this, _, _, cx| {
                this.studio.branches_open = !this.studio.branches_open;
                cx.notify();
            })))
            // Said in the row that is always there, so nothing below moves.
            .child(div().flex_1().min_w_0().truncate().text_size(px(12.)).text_color(t.muted).children(studio.busy.map(|op| format!("Working: {}", op.replace('-', " ")))))
            .child(small(t, "git-refresh", "Refresh").on_click(cx.listener(|this, _, _, _| this.load_git())));

        let sync = if !published {
            None
        } else if ahead + behind > 0 || !upstream {
            let label = if !upstream { "Publish this branch".to_string() } else { format!("Sync: {behind} to pull, {ahead} to push") };
            Some(ghost(t, "git-sync", label).on_click(cx.listener(move |this, _, _, _| if upstream { this.git("sync", json!({ "how": "ff" })) } else { this.git("push", json!({})) })))
        } else {
            None
        };
        let commit = div()
            .px(px(12.))
            .py(px(8.))
            .flex()
            .flex_col()
            .gap(px(6.))
            .child(field(t, &studio.message))
            .child(
                div()
                    .flex()
                    .flex_wrap()
                    .gap(px(6.))
                    .child(primary(t, "git-commit", if staged.is_empty() && count > 0 { "Commit all" } else { "Commit" }, idle && count > 0).on_click(cx.listener(|this, _, _, cx| this.commit(false, false, cx))))
                    .when(published, |el| el.child(ghost(t, "git-commit-push", "Commit and push").on_click(cx.listener(|this, _, _, cx| this.commit(true, false, cx)))))
                    .child(ghost(t, "git-write", if studio.writing { "Writing" } else { "Write message" }).tooltip(tip(t, "The agent's model reads your changes and drafts the message")).on_click(cx.listener(|this, _, _, cx| {
                        if !this.studio.writing {
                            this.write_message();
                        }
                        cx.notify();
                    })))
                    .when(count > 0, |el| {
                        el.child(ghost(t, "git-review", "Ask for a review").tooltip(tip(t, "Puts a request into the agent's message box")).on_click(cx.listener(|this, _, window, cx| {
                            this.tell_agent(REVIEW, window, cx)
                        })))
                    }),
            )
            .children(sync);

        let stuck = status["busy"].as_str().map(|what| {
            div().px(px(12.)).py(px(6.)).flex().flex_col().gap(px(6.)).text_size(px(12.)).child(format!("A {what} is in progress. Fix the conflicts below, stage them, then commit.")).child(small(t, "git-abort", format!("Call off the {what}")).text_color(t.danger).on_click(cx.listener(|this, _, _, _| this.git("abort", json!({})))))
        });
        let mut out = body.child(head).children(error).children(stuck);
        if studio.branches_open {
            out = out.child(self.branches_view(t, cx));
        }
        out = out.child(commit);
        if count == 0 {
            out = out.child(note(t, "Nothing changed since the last commit."));
        }
        for (name, key, list) in [("Conflicts", "conflicts", conflicts), ("Staged", "staged", staged), ("Changes", "changes", changes)] {
            if !list.is_empty() {
                out = out.child(self.change_rows(t, name, key, &list, cx));
            }
        }
        out.child(self.github_view(t, published, cx)).child(self.history_view(t, cx)).into_any_element()
    }

    fn change_rows(&self, t: &Theme, name: &str, key: &'static str, list: &[Value], cx: &mut Context<Self>) -> AnyElement {
        const SHOWN: usize = 300;
        let all: Vec<Value> = list.iter().map(|row| row["path"].clone()).collect();
        let staged = key == "staged";
        let (every, drop) = (all.clone(), all.clone());
        let mut out = div().flex().flex_col().child(
            heading(t, format!("{name} ({})", list.len()))
                .child(small(t, SharedString::from(format!("all-{key}")), if staged { "Unstage all" } else { "Stage all" }).on_click(cx.listener(move |this, _, _, _| this.git(if staged { "unstage" } else { "stage" }, json!({ "files": every })))))
                .when(key == "changes", |el| {
                    el.child(small(t, "drop-all", "Discard all").text_color(t.danger).on_click(cx.listener(move |this, _, _, cx| {
                        this.studio.confirm = Some((format!("Discard your changes in {} files?", drop.len()), "discard", json!({ "files": drop })));
                        cx.notify();
                    })))
                }),
        );
        for row in list.iter().take(SHOWN) {
            let path = s(row, "path").to_string();
            let state = s(row, "state").to_string();
            let from = s(row, "from").to_string();
            let (mark, color) = match state.as_str() {
                "added" | "untracked" => ("New", t.ok),
                "deleted" => ("Gone", t.danger),
                "conflict" => ("Clash", t.danger),
                "renamed" => ("Moved", t.syn_function),
                _ => ("Edit", t.syn_number),
            };
            let (folder, file) = path.rsplit_once('/').unwrap_or(("", &path));
            let hover = t.panel;
            let (see, act, gone, edit) = (path.clone(), path.clone(), path.clone(), self.from_repo(&path));
            // Over the end of the row and only while you point at it or reach it with Tab, so the name has the whole width.
            let act_button = |id: String, text: &'static str, name: String| {
                small(t, SharedString::from(id), text).aria_label(name).py(px(0.)).bg(t.panel_2).opacity(0.).group_hover("change", |style| style.opacity(1.)).focus(|style| style.opacity(1.))
            };
            let title = if staged { format!("{file}, staged") } else { file.to_string() };
            out = out.child(
                control(t, SharedString::from(format!("{key}-{path}")), format!("Compare {path}, {state}"))
                    .group("change")
                    .relative()
                    .min_h(px(26.))
                    .pl(px(12.))
                    .pr(px(8.))
                    .flex()
                    .items_center()
                    .gap(px(6.))
                    .border_1()
                    .border_color(alpha(t.accent, 0.))
                    .text_size(px(13.))
                    .hover(move |style| style.bg(hover))
                    .tooltip(tip(t, path.clone()))
                    .child(div().flex_1().min_w_0().flex().gap(px(6.)).child(div().flex_none().max_w_full().truncate().child(file.to_string())).child(div().truncate().text_size(px(12.)).text_color(t.muted).child(folder.to_string())))
                    .child(div().w(px(38.)).flex_none().text_size(px(12.)).text_color(color).child(mark))
                    .child(div().absolute().right(px(48.)).top_0().bottom_0().flex().items_center().gap(px(4.)).child(act_button(format!("act-{key}-{path}"), if staged { "Unstage" } else { "Stage" }, format!("{} {path}", if staged { "Unstage" } else { "Stage" })).on_click(cx.listener(move |this, _, _, cx| {
                        cx.stop_propagation();
                        this.git(if staged { "unstage" } else { "stage" }, json!({ "files": [act] }));
                    })))
                    .when(key == "changes", |el| {
                        el.child(act_button(format!("drop-{path}"), "Discard", format!("Discard your changes in {path}")).text_color(t.danger).on_click(cx.listener(move |this, _, _, cx| {
                            cx.stop_propagation();
                            // One file is copied away first and comes back with Undo, so there is no question to answer.
                            this.git("discard", json!({ "files": [gone] }));
                        })))
                    }))
                    .on_click(cx.listener(move |this, event: &gpui::ClickEvent, _, cx| {
                        if event.click_count() > 1 {
                            if let Some(path) = edit.clone() {
                                this.open_file(path, cx);
                            }
                        } else {
                            let mut more = vec![("staged", if staged { "1" } else { "0" })];
                            if !from.is_empty() {
                                more.push(("from", from.as_str()));
                            }
                            this.show_sides(&see, title.clone(), &more);
                        }
                        cx.notify();
                    })),
            );
        }
        if list.len() > SHOWN {
            out = out.child(note(t, format!("And {} more.", list.len() - SHOWN)));
        }
        out.into_any_element()
    }

    fn branches_view(&self, t: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let studio = &self.studio;
        let mut out = div().mx(px(12.)).mt(px(8.)).p(px(8.)).rounded(px(widgets::R_SMALL)).border_1().border_color(t.line).bg(t.panel).flex().flex_col().gap(px(4.));
        out = out.child(
            div()
                .flex()
                .gap(px(6.))
                .on_action(cx.listener(|this, _: &Submit, _, cx| this.new_branch(cx)))
                .child(field(t, &studio.branch).flex_1())
                .child(small(t, "branch-new", "Create").on_click(cx.listener(|this, _, _, cx| this.new_branch(cx)))),
        );
        let Some(all) = &studio.branches else { return out.child(widgets::skeleton(t, 3)).into_any_element() };
        let current = s(all, "current").to_string();
        for row in all["local"].as_array().into_iter().flatten().take(60) {
            let name = s(row, "name").to_string();
            let here = name == current;
            let (go, merge, gone) = (name.clone(), name.clone(), name.clone());
            out = out.child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(6.))
                    .text_size(px(13.))
                    .child(div().flex_1().min_w_0().truncate().text_color(if here { t.accent } else { t.text }).child(name.clone()))
                    .when(here, |el| el.child(div().text_size(px(12.)).text_color(t.muted).child("you are here")))
                    .when(!here, |el| {
                        el.child(small(t, SharedString::from(format!("go-{name}")), "Switch").on_click(cx.listener(move |this, _, _, _| this.git("switch", json!({ "branch": go })))))
                            .child(small(t, SharedString::from(format!("merge-{name}")), "Merge").tooltip(tip(t, "Brings its commits into your branch")).on_click(cx.listener(move |this, _, _, _| this.git("merge", json!({ "branch": merge })))))
                            .child(small(t, SharedString::from(format!("del-{name}")), "Delete").text_color(t.danger).on_click(cx.listener(move |this, _, _, cx| {
                                this.studio.confirm = Some((format!("Delete the branch {gone}? Git refuses if its commits are nowhere else."), "delete-branch", json!({ "branch": gone })));
                                cx.notify();
                            })))
                    }),
            );
        }
        let remote: Vec<String> = all["remote"].as_array().into_iter().flatten().filter_map(Value::as_str).map(str::to_string).take(60).collect();
        if !remote.is_empty() {
            out = out.child(div().pt(px(4.)).text_size(px(12.)).text_color(t.muted).child("On the remote"));
        }
        for name in remote {
            let go = name.clone();
            out = out.child(div().flex().items_center().text_size(px(13.)).child(div().flex_1().truncate().text_color(t.muted).child(name.clone())).child(small(t, SharedString::from(format!("rem-{name}")), "Switch").on_click(cx.listener(move |this, _, _, _| this.git("switch", json!({ "branch": go }))))));
        }
        let stashes: Vec<Value> = all["stashes"].as_array().cloned().unwrap_or_default();
        out = out.child(
            div().pt(px(4.)).flex().items_center().child(div().flex_1().text_size(px(12.)).text_color(t.muted).child("Put aside (stash)")).child(small(t, "stash", "Put changes aside").on_click(cx.listener(|this, _, _, _| this.git("stash", json!({}))))),
        );
        for row in stashes {
            let id = s(&row, "id").to_string();
            out = out.child(div().flex().items_center().gap(px(6.)).text_size(px(12.)).child(div().flex_1().truncate().child(s(&row, "label").to_string())).child(small(t, SharedString::from(id.clone()), "Bring back").on_click(cx.listener(move |this, _, _, _| this.git("stash-pop", json!({ "id": id }))))));
        }
        out.into_any_element()
    }

    fn new_branch(&mut self, cx: &mut Context<Self>) {
        let name = self.studio.branch.read(cx).text().trim().to_string();
        if name.is_empty() {
            self.toast("Type a name for the branch first.", Tone::Info);
        } else {
            self.git("branch", json!({ "branch": name }));
        }
        cx.notify();
    }

    fn github_view(&self, t: &Theme, published: bool, cx: &mut Context<Self>) -> AnyElement {
        let out = div().flex().flex_col().child(heading(t, "GitHub".into()).child(small(t, "hub-check", "Check again").on_click(cx.listener(|this, _, _, _| this.check_github()))));
        let Some(hub) = &self.studio.github else { return out.child(note(t, "Checking your GitHub sign-in.")).into_any_element() };
        if hub["installed"].as_bool() != Some(true) {
            return out
                .child(note(t, "Signing in and publishing use GitHub's own program, gh, which is not installed. Pushing and pulling work without it."))
                .child(div().px(px(12.)).child(ghost(t, "hub-get", "Get gh from cli.github.com").on_click(cx.listener(|_, _, _, cx| cx.open_url("https://cli.github.com")))))
                .into_any_element();
        }
        if hub["signedIn"].as_bool() != Some(true) {
            return out
                .child(note(t, "Not signed in. The terminal opens GitHub's own sign-in. InfaixCode never sees your password."))
                .child(div().px(px(12.)).child(ghost(t, "hub-sign", "Sign in to GitHub").on_click(cx.listener(|this, _, window, cx| this.perform(&What::SignIn, window, cx)))))
                .into_any_element();
        }
        let mut out = out.child(note(t, format!("Signed in as {}", s(hub, "account"))));
        if !published {
            let name = std::path::Path::new(&self.project_root).file_name().map(|name| name.to_string_lossy().replace(' ', "-")).unwrap_or_default();
            let publish = |public: bool| (format!("Publish this folder to GitHub as a {} repository named {name}?", if public { "public" } else { "private" }), "publish", json!({ "name": name, "public": public }));
            let (private, public) = (publish(false), publish(true));
            out = out.child(
                div()
                    .px(px(12.))
                    .flex()
                    .flex_wrap()
                    .gap(px(6.))
                    .child(ghost(t, "hub-private", "Publish as private").on_click(cx.listener(move |this, _, _, cx| {
                        this.studio.confirm = Some(private.clone());
                        cx.notify();
                    })))
                    .child(ghost(t, "hub-public", "Publish as public").on_click(cx.listener(move |this, _, _, cx| {
                        this.studio.confirm = Some(public.clone());
                        cx.notify();
                    }))),
            );
        }
        for pull in hub["pulls"].as_array().into_iter().flatten().take(20) {
            let url = s(pull, "url").to_string();
            let hover = t.panel;
            out = out.child(
                control(t, SharedString::from(url.clone()), format!("Open pull request {} in your browser", s(pull, "title")))
                    .px(px(12.))
                    .py(px(4.))
                    .flex()
                    .gap(px(6.))
                    .border_1()
                    .border_color(alpha(t.accent, 0.))
                    .text_size(px(12.))
                    .hover(move |style| style.bg(hover))
                    .child(div().text_color(t.muted).child(format!("#{}", pull["number"])))
                    .child(div().flex_1().truncate().child(s(pull, "title").to_string()))
                    .when(pull["draft"].as_bool() == Some(true), |el| el.child(tag(t, "draft", t.muted)))
                    .on_click(cx.listener(move |_, _, _, cx| {
                        if url.starts_with("https://") {
                            cx.open_url(&url);
                        }
                    })),
            );
        }
        out.into_any_element()
    }

    /// Commits as a drawn graph: each line of work keeps its column.
    fn history_view(&self, t: &Theme, cx: &mut Context<Self>) -> AnyElement {
        const ROW: f32 = 30.;
        const COL: f32 = 12.;
        let mut out = div().flex().flex_col().child(heading(t, "History".into()).child(small(t, "undo-commit", "Undo last commit").tooltip(tip(t, "Keeps its changes staged. Only for commits you have not pushed")).on_click(cx.listener(|this, _, _, _| this.git("undo-commit", json!({}))))));
        if self.studio.log.is_empty() {
            return out.child(note(t, "No commits yet.")).into_any_element();
        }
        let widest = self.studio.log.iter().flat_map(|row| row["lines"].as_array().into_iter().flatten()).filter_map(|line| line[0].as_u64().max(line[1].as_u64())).max().unwrap_or(0).min(9) as f32;
        let colours = [t.accent, t.ok, t.syn_number, t.syn_function, t.danger, t.syn_type];
        for row in &self.studio.log {
            let hash = s(row, "hash").to_string();
            let lane = row["lane"].as_u64().unwrap_or(0) as usize;
            let lines: Vec<(usize, usize)> = row["lines"].as_array().into_iter().flatten().filter_map(|line| Some((line[0].as_u64()? as usize, line[1].as_u64()? as usize))).collect();
            let open = self.studio.commit.as_ref().filter(|(known, _)| *known == hash).map(|(_, body)| body.clone());
            let refs: Vec<String> = row["refs"].as_array().into_iter().flatten().filter_map(Value::as_str).map(str::to_string).collect();
            let hover = t.panel;
            let pick = hash.clone();
            let drawing = canvas(
                |_, _, _| {},
                move |bounds, _, window, _| {
                    let x = |lane: usize| bounds.left() + px(COL * lane.min(9) as f32 + 8.);
                    for (from, to) in &lines {
                        let mut path = gpui::PathBuilder::stroke(px(1.5));
                        path.move_to(point(x(*from), bounds.top()));
                        path.line_to(point(x(*to), bounds.bottom()));
                        if let Ok(path) = path.build() {
                            window.paint_path(path, colours[*to % colours.len()]);
                        }
                    }
                    let dot = gpui::Bounds::centered_at(point(x(lane), bounds.center().y), size(px(8.), px(8.)));
                    window.paint_quad(gpui::fill(dot, colours[lane % colours.len()]).corner_radii(px(4.)));
                },
            )
            .w(px(COL * (widest + 1.) + 8.))
            .h(px(ROW))
            .flex_none();
            out = out.child(
                control(t, SharedString::from(format!("commit-{hash}")), format!("Commit {}, by {}", s(row, "subject"), s(row, "author")))
                    .aria_expanded(open.is_some())
                    .h(px(ROW))
                    .pr(px(8.))
                    .flex()
                    .items_center()
                    .gap(px(6.))
                    .border_1()
                    .border_color(alpha(t.accent, 0.))
                    .text_size(px(12.))
                    .hover(move |style| style.bg(hover))
                    .tooltip(tip(t, format!("{}, {}, {}", hash.get(..8).unwrap_or(&hash), s(row, "author"), s(row, "when"))))
                    .child(drawing)
                    .children(refs.into_iter().take(2).map(|name| div().flex_none().max_w(px(110.)).truncate().child(tag(t, name, t.accent))))
                    .child(div().flex_1().min_w_0().truncate().child(s(row, "subject").to_string()))
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.show_commit(pick.clone());
                        cx.notify();
                    })),
            );
            if let Some(body) = open {
                let mut files = div().pl(px(28.)).pr(px(8.)).pb(px(8.)).flex().flex_col().gap(px(2.)).text_size(px(12.)).child(div().text_color(t.muted).child(s(&body, "message").to_string()));
                for file in body["files"].as_array().into_iter().flatten().take(200) {
                    let path = s(file, "path").to_string();
                    let (hash, from) = (hash.clone(), s(file, "from").to_string());
                    files = files.child(control(t, SharedString::from(format!("{hash}-{path}")), format!("Compare {path}")).border_1().border_color(alpha(t.accent, 0.)).truncate().hover(|style| style.underline()).child(path.clone()).on_click(cx.listener(move |this, _, _, _| {
                        let mut more = vec![("commit", hash.as_str())];
                        if !from.is_empty() {
                            more.push(("from", from.as_str()));
                        }
                        this.show_sides(&path, format!("{} at {}", path.rsplit('/').next().unwrap_or(&path), hash.get(..8).unwrap_or(&hash)), &more);
                    })));
                }
                out = out.child(files);
            }
        }
        out.when(self.studio.log_more, |el| el.child(div().p(px(12.)).child(ghost(t, "log-more", "Show older commits").on_click(cx.listener(|this, _, _, _| this.more_log()))))).into_any_element()
    }

    /// Two versions of a file, line by line.
    pub(crate) fn sides_pane(&self, t: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let Some(sides) = &self.studio.sides else { return div().into_any_element() };
        let mut list = div().id("sides").flex_1().min_h_0().overflow_scroll().flex().flex_col().font_family(MONO).text_size(px(13.));
        if let Some(text) = &sides.note {
            list = list.child(note(t, text.clone()));
        }
        match &sides.ops {
            None if sides.note.is_none() => list = list.child(note(t, "This file is too large to compare here.")),
            None => {}
            Some(ops) if ops.iter().all(|(op, _)| *op == Op::Same) => list = list.child(note(t, "The text is the same in both versions.")),
            Some(ops) => {
                let (mut old, mut new) = (0, 0);
                for (op, line) in ops.iter().take(5000) {
                    let (left, right, mark, bg) = match op {
                        Op::Same => (true, true, " ", alpha(t.code, 0.)),
                        Op::Add => (false, true, "+", alpha(t.ok, 0.14)),
                        Op::Del => (true, false, "-", alpha(t.danger, 0.14)),
                    };
                    old += usize::from(left);
                    new += usize::from(right);
                    let number = |on: bool, n: usize| div().w(px(44.)).flex_none().pr(px(6.)).flex().justify_end().text_color(t.muted).child(if on { n.to_string() } else { String::new() });
                    list = list.child(div().flex().flex_none().bg(bg).child(number(left, old)).child(number(right, new)).child(div().w(px(18.)).flex_none().text_color(t.muted).child(mark)).child(div().whitespace_nowrap().text_color(if *op == Op::Same { t.muted } else { t.text }).child(line.replace('\t', "    "))));
                }
                if ops.len() > 5000 {
                    list = list.child(note(t, format!("Showing the first 5000 of {} lines.", ops.len())));
                }
            }
        }
        let open = self.from_repo(&sides.path);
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
                    .child(div().flex_1().truncate().text_size(px(13.)).child(sides.title.clone()))
                    .children(open.map(|path| ghost(t, "sides-open", "Open file").on_click(cx.listener(move |this, _, _, cx| {
                        this.studio.sides = None;
                        this.open_file(path.clone(), cx);
                        cx.notify();
                    }))))
                    .child(ghost(t, "sides-close", "Close").on_click(cx.listener(|this, _, _, cx| {
                        this.studio.sides = None;
                        cx.notify();
                    }))),
            )
            .child(list)
            .into_any_element()
    }

    /// The question before something that is hard to take back.
    pub(crate) fn confirm_view(&self, t: &Theme, cx: &mut Context<Self>) -> Option<AnyElement> {
        let (text, op, _) = self.studio.confirm.as_ref()?;
        let (verb, more) = match *op {
            "discard" => ("Discard", "A copy is kept, and Undo brings it back."),
            "delete-branch" => ("Delete branch", ""),
            "old-engine" => ("Restart anyway", "It is too old to say whether an agent is working. One that is gets cut off. Your chats and settings stay."),
            "uninstall" => ("Uninstall", "The app closes and its programs and shortcuts are removed. Your chats, settings and keys stay in the folders .infaix and InfaixCode of your user folder."),
            "publish" => ("Publish", "This uploads every commit of this folder to your GitHub account."),
            _ => ("Go ahead", ""),
        };
        let sheet = div()
            .id("confirm")
            .role(gpui::Role::AlertDialog)
            .aria_label(text.clone())
            .w(px(440.))
            .p(px(18.))
            .gap(px(12.))
            .child(div().font_family(DISPLAY).text_size(px(18.)).font_weight(FontWeight::SEMIBOLD).child(text.clone()))
            .when(!more.is_empty(), |el| el.child(div().text_size(px(13.)).text_color(t.muted).child(more)))
            .child(
                div()
                    .flex()
                    .justify_end()
                    .gap(px(8.))
                    .child(ghost(t, "confirm-no", "Cancel").on_click(cx.listener(|this, _, _, cx| {
                        this.studio.confirm = None;
                        cx.notify();
                    })))
                    .child(primary(t, "confirm-yes", verb, true).on_click(cx.listener(|this, _, _, cx| {
                        if let Some((_, op, body)) = this.studio.confirm.take() {
                            match op {
                                "old-engine" => this.stop_old_engine(true),
                                "uninstall" => this.uninstall(cx),
                                _ => this.git(op, body),
                            }
                        }
                        cx.notify();
                    }))),
            );
        Some(self.backdrop(t, sheet, cx))
    }

    // ---------- search ----------

    pub(crate) fn search_view(&self, t: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let studio = &self.studio;
        let option = |id: &'static str, name: &'static str, on: bool| widgets::checkbox(t, id, name, on);
        let labelled = |boxed: gpui::Stateful<gpui::Div>, name: &'static str| div().flex().items_center().gap(px(5.)).text_size(px(12.)).child(boxed).child(name);
        let top = div()
            .p(px(12.))
            .flex_none()
            .flex()
            .flex_col()
            .gap(px(6.))
            .on_action(cx.listener(|this, _: &Submit, _, cx| {
                this.search(cx);
                cx.notify();
            }))
            .child(field(t, &studio.query))
            .child(field(t, &studio.swap))
            .child(field(t, &studio.only))
            .child(
                div()
                    .flex()
                    .flex_wrap()
                    .gap(px(12.))
                    .child(labelled(option("search-exact", "Match case", studio.exact).on_click(cx.listener(|this, _, _, cx| {
                        this.studio.exact = !this.studio.exact;
                        this.search(cx);
                        cx.notify();
                    })), "Match case"))
                    .child(labelled(option("search-word", "Whole word", studio.word).on_click(cx.listener(|this, _, _, cx| {
                        this.studio.word = !this.studio.word;
                        this.search(cx);
                        cx.notify();
                    })), "Whole word"))
                    .child(labelled(option("search-regex", "Pattern", studio.regex).on_click(cx.listener(|this, _, _, cx| {
                        this.studio.regex = !this.studio.regex;
                        this.search(cx);
                        cx.notify();
                    })), "Pattern")),
            )
            .child(
                div()
                    .flex()
                    .gap(px(6.))
                    .child(primary(t, "search-go", if studio.searching { "Searching" } else { "Search" }, !studio.searching).on_click(cx.listener(|this, _, _, cx| {
                        this.search(cx);
                        cx.notify();
                    })))
                    .when(studio.found.as_ref().is_some_and(|found| found["count"].as_u64().unwrap_or(0) > 0 && found["places"].as_bool() != Some(true)) && !studio.regex, |el| {
                        el.child(ghost(t, "search-swap", "Replace all").tooltip(tip(t, "Changes every result below. Undo brings the files back")).on_click(cx.listener(|this, _, _, cx| {
                            this.replace_found(cx);
                            cx.notify();
                        })))
                    }),
            );
        let mut list = scroller("results");
        if let Some(err) = &studio.search_error {
            list = list.child(note(t, err.clone()).text_color(t.danger));
        } else if let Some(found) = &studio.found {
            let hits = found["hits"].as_array().cloned().unwrap_or_default();
            let count = found["count"].as_u64().unwrap_or(0);
            list = list.child(note(t, match count {
                0 => "Nothing found.".to_string(),
                _ => format!("{count} results in {} files{}", hits.len(), if found["cut"].as_bool() == Some(true) { ". There are more; narrow the search to see them" } else { "" }),
            }));
            if let Some(more) = found["note"].as_str() {
                list = list.child(note(t, more.to_string()));
            }
            for hit in hits {
                let path = s(&hit, "path").to_string();
                list = list.child(div().px(px(12.)).pt(px(6.)).text_size(px(12.)).font_weight(FontWeight::SEMIBOLD).truncate().child(path.clone()));
                for line in hit["lines"].as_array().into_iter().flatten() {
                    let number = line["line"].as_u64().unwrap_or(1) as usize;
                    let raw = s(line, "text");
                    let cut = raw.len() - raw.trim_start().len();
                    let text = raw[cut..].to_string();
                    // Marks count UTF-16 units of the untrimmed line.
                    let byte = |unit: u64| {
                        let mut seen = 0;
                        raw.char_indices().find(|(_, c)| { let here = seen >= unit; seen += c.len_utf16() as u64; here }).map_or(raw.len(), |(at, _)| at).saturating_sub(cut).min(text.len())
                    };
                    let mut marks: Vec<(std::ops::Range<usize>, gpui::HighlightStyle)> = Vec::new();
                    for mark in line["marks"].as_array().into_iter().flatten() {
                        let range = byte(mark[0].as_u64().unwrap_or(0))..byte(mark[1].as_u64().unwrap_or(0));
                        if !range.is_empty() && marks.last().is_none_or(|(last, _)| last.end <= range.start) {
                            marks.push((range, gpui::HighlightStyle { background_color: Some(alpha(t.accent, 0.35).into()), ..Default::default() }));
                        }
                    }
                    let open = path.clone();
                    let hover = t.panel;
                    list = list.child(
                        control(t, SharedString::from(format!("hit-{path}-{number}")), format!("Open {path} at line {number}"))
                            .pl(px(20.))
                            .pr(px(8.))
                            .h(px(22.))
                            .flex_none()
                            .flex()
                            .items_center()
                            .gap(px(8.))
                            .border_1()
                            .border_color(alpha(t.accent, 0.))
                            .font_family(MONO)
                            .text_size(px(12.))
                            .hover(move |style| style.bg(hover))
                            .child(div().w(px(34.)).flex_none().text_color(t.muted).child(number.to_string()))
                            .child(div().flex_1().min_w_0().overflow_hidden().whitespace_nowrap().child(gpui::StyledText::new(text).with_highlights(marks)))
                            .on_click(cx.listener(move |this, _, window, cx| {
                                this.open_file_at(open.clone(), Some(number), cx);
                                this.focus_main(window, cx);
                                cx.notify();
                            })),
                    );
                }
            }
        } else {
            list = list.child(note(t, "Searches the files in this folder. Files that .gitignore leaves out are skipped."));
        }
        div().size_full().flex().flex_col().child(top).child(div().flex_1().min_h_0().child(list)).into_any_element()
    }

    // ---------- extensions ----------

    pub(crate) fn extensions_view(&self, t: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let studio = &self.studio;
        let mut shelves = div().id("shelves").flex().flex_wrap().gap(px(2.)).role(gpui::Role::RadioGroup).aria_label("Kind of extension");
        for (shelf, name) in [(Shelf::Skills, "GitHub"), (Shelf::Themes, "Themes"), (Shelf::Snippets, "Snippets"), (Shelf::Tools, "Agent tools"), (Shelf::Installed, "Installed")] {
            shelves = shelves.child(widgets::radio(t, name, name, studio.shelf == shelf).px(px(5.)).on_click(cx.listener(move |this, _, _, cx| {
                this.studio.shelf = shelf;
                this.load_shelf(cx);
                cx.notify();
            })));
        }
        let wide = self.tab == Tab::Market;
        let about = match studio.shelf {
            Shelf::Skills => "Skills and coding tools on GitHub. Search, or paste the address of a repository. Nothing is downloaded or run until you say so.",
            Shelf::Themes => "Colour themes made for VS Code, from Open VSX.",
            Shelf::Snippets => "Short words that grow into code, from Open VSX.",
            Shelf::Tools => "Tool servers (MCP) your agents can use, from the public registry. Each one is a program from someone else and starts switched off.",
            Shelf::Installed => "What you added, and what is always on. Code inside an extension never runs.",
        };
        let top = div()
            .p(px(12.))
            .flex_none()
            .flex()
            .flex_col()
            .gap(px(6.))
            .on_action(cx.listener(|this, _: &Submit, _, cx| {
                this.studio.repos.page = 1;
                this.load_shelf(cx);
                cx.notify();
            }))
            .child(shelves)
            .when(studio.shelf != Shelf::Installed, |el| el.child(field(t, &studio.ext_query)))
            .when(studio.shelf == Shelf::Skills, |el| el.child(self.repo_filters(t, cx)))
            .child(div().text_size(px(12.)).text_color(t.muted).child(about));
        let mut list = scroller("extensions").px(px(12.)).gap(px(10.)).pb(px(16.)).when(wide, |el| el.flex_row().flex_wrap().items_start().content_start());
        // Two beside each other where there is room.
        let sized = |card: gpui::Div| if wide { card.w(gpui::relative(0.49)) } else { card.w_full() };
        if let Some(err) = &studio.ext_error {
            list = list.child(div().text_size(px(12.)).text_color(t.danger).child(err.clone())).child(div().child(small(t, "ext-retry", "Try again").on_click(cx.listener(|this, _, _, cx| {
                this.load_shelf(cx);
                cx.notify();
            }))));
        } else if studio.shelf == Shelf::Installed {
            list = list.child(self.always_rows(t, cx));
            if studio.packs.as_ref().is_some_and(|packs| !packs.is_empty()) {
                list = list.child(div().w_full().flex().child(small(t, "packs-check", if studio.checking { "Asking GitHub" } else { "Check for newer versions" }).on_click(cx.listener(|this, _, _, cx| {
                    this.check_packs();
                    cx.notify();
                }))));
            }
            for pack in studio.packs.iter().flatten() {
                list = list.child(sized(self.pack_card(t, pack, cx)));
            }
            match &studio.installed {
                None => list = list.child(widgets::skeleton(t, 4)),
                Some(rows) if rows.is_empty() && studio.packs.as_ref().is_none_or(Vec::is_empty) => list = list.child(note(t, "Nothing else installed yet. Pick Skills or Themes above.")),
                Some(rows) => {
                    for row in rows {
                        list = list.child(sized(self.installed_card(t, row, cx)));
                    }
                }
            }
        } else {
            let key = match studio.shelf {
                Shelf::Tools => "servers",
                Shelf::Skills => "packs",
                _ => "extensions",
            };
            match studio.ext_found.as_ref().map(|found| found[key].as_array().cloned().unwrap_or_default()) {
                None => list = list.child(widgets::skeleton(t, 6)),
                Some(rows) if rows.is_empty() => list = list.child(note(t, "Nothing matches that search. Try fewer words or filters.")).when(studio.shelf == Shelf::Skills, |el| el.child(self.repo_pages(t, cx))),
                Some(rows) => {
                    for row in &rows {
                        list = list.child(sized(if studio.shelf == Shelf::Skills { self.repo_card(t, row, cx) } else { self.found_card(t, row, cx) }));
                    }
                    if studio.shelf == Shelf::Skills {
                        list = list.child(self.repo_pages(t, cx));
                    }
                }
            }
        }
        div().size_full().flex().flex_col().child(top).child(div().flex_1().min_h_0().child(list)).into_any_element()
    }

    fn found_card(&self, t: &Theme, row: &Value, cx: &mut Context<Self>) -> gpui::Div {
        let tool = self.studio.shelf == Shelf::Tools;
        let id = s(row, "id").to_string();
        let working = self.studio.ext_busy.as_deref() == Some(&id);
        // Tool servers are listed by the engine's tool list, not by the extensions list.
        let there = if tool {
            tool_is_listed(self.servers.as_deref().unwrap_or_default(), row)
        } else {
            row["installed"].as_bool() == Some(true) || self.studio.installed.iter().flatten().any(|known| s(known, "id").eq_ignore_ascii_case(&id))
        };
        let facts = if tool {
            format!("{} {}", s(row, "command"), row["args"].as_array().into_iter().flatten().filter_map(Value::as_str).collect::<Vec<_>>().join(" "))
        } else {
            format!("{}, version {}, {} downloads{}", s(row, "publisher"), s(row, "version"), thousands(row["downloads"].as_u64().unwrap_or(0)), if row["verified"].as_bool() == Some(true) { ", verified publisher" } else { "" })
        };
        let blocked = row["blocked"].as_str().map(str::to_string);
        let add = id.clone();
        glass(t)
            .p(px(14.))
            .flex()
            .flex_col()
            .gap(px(3.))
            .child(div().font_weight(FontWeight::SEMIBOLD).text_size(px(13.)).child(s(row, "title").to_string()))
            .child(div().text_size(px(12.)).text_color(t.muted).child(s(row, "about").chars().take(220).collect::<String>()))
            .child(div().font_family(MONO).text_size(px(12.)).text_color(t.muted).child(facts))
            .child(match blocked {
                Some(why) => div().text_size(px(12.)).text_color(t.muted).child(why),
                None => div().flex().pt(px(3.)).child(small(t, SharedString::from(format!("add-{id}")), if working { "Adding" } else if there { "Installed" } else if tool { "Add, switched off" } else { "Install" }).when(there || working, |el| el.text_color(t.muted).cursor_not_allowed()).on_click(cx.listener(move |this, _, _, cx| {
                    if !there && this.studio.ext_busy.is_none() {
                        this.extension(if tool { "tools" } else { "install" }, &add, true);
                    }
                    cx.notify();
                }))),
            })
    }

    fn installed_card(&self, t: &Theme, row: &Value, cx: &mut Context<Self>) -> gpui::Div {
        let id = s(row, "id").to_string();
        let on = row["enabled"].as_bool() != Some(false);
        let themes = row["themes"].as_array().cloned().unwrap_or_default();
        let snippets = row["snippets"].as_array().map_or(0, Vec::len);
        let unused: Vec<&str> = row["unused"].as_array().into_iter().flatten().filter_map(Value::as_str).collect();
        let (flip, gone) = (id.clone(), id.clone());
        glass(t)
            .p(px(14.))
            .flex()
            .flex_col()
            .gap(px(4.))
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(8.))
                    .child(div().flex_1().min_w_0().truncate().font_weight(FontWeight::SEMIBOLD).text_size(px(13.)).child(s(row, "title").to_string()))
                    .child(toggle(t, SharedString::from(format!("on-{id}")), format!("Use {}", s(row, "title")), on).on_click(cx.listener(move |this, _, _, cx| {
                        this.extension("enable", &flip, !on);
                        cx.notify();
                    }))),
            )
            .child(div().text_size(px(12.)).text_color(t.muted).child(format!("Version {}, licence {}{}", s(row, "version"), if s(row, "license").is_empty() { "not stated" } else { s(row, "license") }, if snippets > 0 { ", has snippets" } else { "" })))
            .children(themes.iter().filter(|_| on).map(|theme| {
                let id = s(theme, "id").to_string();
                let used = self.prefs.theme == id;
                div().flex().items_center().gap(px(6.)).text_size(px(12.)).child(div().flex_1().truncate().child(s(theme, "label").to_string())).child(small(t, SharedString::from(id.clone()), if used { "In use" } else { "Use" }).when(used, |el| el.text_color(t.accent)).on_click(cx.listener(move |this, _, _, cx| {
                    this.load_theme(id.clone());
                    cx.notify();
                })))
            }))
            .when(!unused.is_empty(), |el| el.child(div().text_size(px(12.)).text_color(t.muted).child(format!("Not used here: {}", unused.join(", ")))))
            .child(div().flex().child(small(t, SharedString::from(format!("rm-{id}")), "Remove").text_color(t.danger).on_click(cx.listener(move |this, _, _, cx| {
                this.extension("remove", &gone, false);
                cx.notify();
            }))))
    }

    // ---------- outline, problems ----------

    pub(crate) fn outline_view(&self, t: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let Some(editor) = self.editor() else { return note(t, "Open a file to see its functions and types.").into_any_element() };
        let state = editor.read(cx);
        let here = state.place().0 - 1;
        let found = outline((0..state.buffer.lines().min(20_000)).map(|line| state.buffer.line(line)));
        if found.is_empty() {
            return note(t, "Nothing to list in this file.").into_any_element();
        }
        let now = found.iter().rposition(|(line, _, _)| *line <= here);
        let hover = t.panel;
        let mut list = scroller("outline").py(px(6.));
        for (at, (line, depth, name)) in found.into_iter().enumerate() {
            list = list.child(
                control(t, ("symbol", line), format!("Go to {name}"))
                    .pl(px(12. + depth.min(6) as f32 * 12.))
                    .pr(px(8.))
                    .h(px(23.))
                    .flex_none()
                    .flex()
                    .items_center()
                    .border_1()
                    .border_color(alpha(t.accent, 0.))
                    .font_family(MONO)
                    .text_size(px(12.))
                    .text_color(if now == Some(at) { t.text } else { t.muted })
                    .when(now == Some(at), |el| el.bg(t.panel_2))
                    .hover(move |style| style.bg(hover))
                    .child(div().truncate().child(name))
                    .on_click(cx.listener(move |this, _, window, cx| {
                        if let Some(editor) = this.editor().cloned() {
                            editor.update(cx, |editor, cx| editor.go_to_line(line + 1, cx));
                            this.focus_main(window, cx);
                        }
                    })),
            );
        }
        list.into_any_element()
    }

    pub(crate) fn problems_view(&self, t: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let mut list = scroller("problems").py(px(6.)).child(self.build_card(t, cx));
        let running = self.studio.hub.running();
        let found = self.all_problems();
        if found.is_empty() {
            let missing: Vec<String> = self.studio.hub.given_up.iter().map(|(name, why)| format!("The {name} language server is {why}. To install it: {}", lsp::hint(name))).collect();
            let text = if !self.prefs.servers {
                "Language servers are off. Turn them on in Settings, Editor.".to_string()
            } else if self.trusted != Some(true) {
                "Trust this folder to check its code. Language servers read and build it.".into()
            } else if running.is_empty() {
                "No language server is running. One starts when you open a Rust, TypeScript, JavaScript, Python, Go or C file, if it is installed.".into()
            } else {
                format!("No problems in the files you opened. Checked by: {}", running.join(", "))
            };
            list = list.child(note(t, text)).children(missing.into_iter().map(|text| note(t, text)));
            return list.into_any_element();
        }
        let hover = t.panel;
        let total: usize = found.values().map(Vec::len).sum();
        list = list.child(div().px(px(12.)).pb(px(4.)).flex().items_center().gap(px(8.)).text_size(px(12.)).child(div().flex_1().text_color(t.muted).child(format!("{total} {}", if total == 1 { "problem" } else { "problems" }))).child(
            small(t, "problems-fix", "Ask the agent to fix them").tooltip(tip(t, "Puts the list into the message box")).on_click(cx.listener(|this, _, window, cx| this.put_in_box("Fix these: @problems ", window, cx))),
        ));
        for (path, problems) in &found {
            list = list.child(div().px(px(12.)).pt(px(6.)).text_size(px(12.)).font_weight(FontWeight::SEMIBOLD).child(path.clone()));
            for (at, problem) in problems.iter().enumerate().take(200) {
                let (open, line) = (path.clone(), problem.from.0 + 1);
                let words = format!("Fix this in {path}, line {line}: {}", problem.text);
                list = list.child(div().flex().items_center().pr(px(12.)).child(
                    control(t, SharedString::from(format!("problem-{path}-{at}")), format!("{} at line {line}: {}", if problem.error { "Error" } else { "Warning" }, problem.text))
                        .flex_1()
                        .min_w_0()
                        .px(px(20.))
                        .py(px(2.))
                        .flex()
                        .gap(px(8.))
                        .border_1()
                        .border_color(alpha(t.accent, 0.))
                        .text_size(px(12.))
                        .hover(move |style| style.bg(hover))
                        .child(div().w(px(56.)).flex_none().text_color(if problem.error { t.danger } else { t.syn_number }).child(if problem.error { "Error" } else { "Warning" }))
                        .child(div().w(px(56.)).flex_none().text_color(t.muted).child(format!("line {line}")))
                        .child(div().flex_1().min_w_0().child(problem.text.lines().next().unwrap_or("").to_string()))
                        .on_click(cx.listener(move |this, _, window, cx| {
                            this.open_file_at(open.clone(), Some(line), cx);
                            this.focus_main(window, cx);
                            cx.notify();
                        })),
                ).child(small(t, SharedString::from(format!("fix-{path}-{at}")), "Fix").aria_label(format!("Ask the agent to fix line {line} of {path}")).on_click(cx.listener(move |this, _, window, cx| this.tell_agent(&words, window, cx)))));
            }
        }
        list.into_any_element()
    }

    // ---------- editors side by side ----------

    pub(crate) fn split(&mut self, cx: &mut Context<Self>) {
        self.set_tab(Tab::Dev);
        if self.studio.right.take().is_some() {
            self.studio.on_right = false;
            return;
        }
        let other = (0..self.space.tabs.len()).rev().find(|at| *at != self.space.active);
        match other {
            Some(at) => {
                self.studio.right = Some(self.space.tabs[at].read(cx).id);
                self.space.right_at = at;
                self.studio.on_right = true;
            }
            None => self.toast("Open a second file first. Then both show side by side.", Tone::Info),
        }
    }

    pub(crate) fn editors(&self, t: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let left = self.space.tabs.get(self.space.active).cloned();
        let right = self.studio.right.and_then(|id| self.by_id(id, cx)).filter(|right| left.as_ref() != Some(right));
        let single = self.diff_of.is_some() || self.picture.is_some() || self.studio.sides.is_some();
        let Some(right) = right.filter(|_| !single) else { return self.editor_area(t, left, cx) };
        div()
            .flex_1()
            .min_h_0()
            .flex()
            .child(div().flex_1().min_w_0().flex().flex_col().child(self.editor_area(t, left, cx)))
            .child(div().w(px(1.)).h_full().flex_none().bg(t.line))
            .child(div().flex_1().min_w_0().flex().flex_col().child(self.editor_area(t, Some(right), cx)))
            .into_any_element()
    }

    /// The line above the code while you ask for a change, and Keep or Undo once it is in.
    pub(crate) fn rewrite_bar(&self, t: &Theme, id: u64, cx: &mut Context<Self>) -> Option<AnyElement> {
        let bar = div().px(px(14.)).py(px(8.)).flex().items_center().gap(px(8.)).bg(t.panel).border_b_1().border_color(t.accent).text_size(px(13.));
        if self.studio.naming.is_some_and(|(asked, _)| asked == id) {
            return Some(
                bar.on_action(cx.listener(|this, _: &Submit, _, cx| {
                    this.send_rename(cx);
                    cx.notify();
                }))
                .child("New name")
                .child(field(t, &self.studio.ask).flex_1())
                .child(primary(t, "name-go", "Rename", true).tooltip(tip(t, "In every file the language server knows. Undo brings the files back")).on_click(cx.listener(|this, _, _, cx| {
                    this.send_rename(cx);
                    cx.notify();
                })))
                .child(ghost(t, "name-stop", "Cancel").on_click(cx.listener(|this, _, window, cx| {
                    this.studio.naming = None;
                    this.focus_main(window, cx);
                    cx.notify();
                })))
                .into_any_element(),
            );
        }
        if self.studio.asking.as_ref().is_some_and(|(asked, _)| *asked == id) {
            let working = self.studio.rewriting;
            return Some(
                bar.on_action(cx.listener(|this, _: &Submit, _, cx| {
                    this.send_rewrite(cx);
                    cx.notify();
                }))
                .child(field(t, &self.studio.ask).flex_1())
                .child(primary(t, "ask-go", if working { "Working" } else { "Change it" }, !working).on_click(cx.listener(|this, _, _, cx| {
                    this.send_rewrite(cx);
                    cx.notify();
                })))
                .child(ghost(t, "ask-stop", "Cancel").on_click(cx.listener(|this, _, window, cx| {
                    this.studio.asking = None;
                    this.studio.rewriting = false;
                    this.focus_main(window, cx);
                    cx.notify();
                })))
                .into_any_element(),
            );
        }
        let editor = self.by_id(id, cx)?;
        editor.read(cx).proposal.as_ref()?;
        let (keep, undo) = (editor.clone(), editor);
        Some(
            bar.child(div().flex_1().child("The agent's version is marked in green."))
                .child(primary(t, "keep-it", "Keep", true).on_click(cx.listener(move |_, _, _, cx| keep.update(cx, |editor, cx| editor.settle_proposal(true, cx)))))
                .child(ghost(t, "undo-it", "Undo").on_click(cx.listener(move |_, _, _, cx| undo.update(cx, |editor, cx| editor.settle_proposal(false, cx)))))
                .into_any_element(),
        )
    }

    // ---------- file actions ----------

    /// The small menu of a right-clicked file or folder.
    pub(crate) fn file_menu(&self, t: &Theme, cx: &mut Context<Self>) -> Option<AnyElement> {
        let (path, is_dir, at) = self.studio.picked_file.clone()?;
        let full = format!("{}/{path}", self.project_root.trim_end_matches(['/', '\\']));
        let (name, gone, copy, history) = (path.clone(), path.clone(), path.clone(), path.clone());
        let done = |this: &mut Self, cx: &mut Context<Self>| {
            this.studio.picked_file = None;
            cx.notify();
        };
        let mut rows = vec![
            menubar::row(t, "file-rename", "Rename or move", "").on_click(cx.listener(move |this, _, window, cx| {
                this.studio.rename.update(cx, |input, cx| input.set_text(&name, cx));
                this.studio.renaming = Some(name.clone());
                window.focus(&this.studio.rename.focus_handle(cx), cx);
                done(this, cx);
            })),
            menubar::row(t, "file-copy", "Copy path", "").on_click(cx.listener(move |this, _, _, cx| {
                cx.write_to_clipboard(gpui::ClipboardItem::new_string(copy.clone()));
                done(this, cx);
            })),
            menubar::row(t, "file-show", if cfg!(target_os = "macos") { "Show in Finder" } else { "Show in the file manager" }, "").on_click(cx.listener(move |this, _, _, cx| {
                cx.reveal_path(std::path::Path::new(&full));
                done(this, cx);
            })),
            menubar::row(t, "file-delete", "Delete", "").text_color(t.danger).on_click(cx.listener(move |this, _, _, cx| {
                this.file_action("delete", json!({ "path": gone }));
                done(this, cx);
            })),
        ];
        if !is_dir {
            let on_map = path.clone();
            rows.insert(2, menubar::row(t, "file-map", "Show in the map", "").on_click(cx.listener(move |this, _, _, cx| {
                this.show_in_map(&on_map, cx);
                done(this, cx);
            })));
            rows.insert(2, menubar::row(t, "file-compare", "Compare with the last commit", "").on_click(cx.listener(move |this, _, _, cx| {
                let prefix = this.studio.status.as_ref().map(|status| s(status, "prefix").to_string()).unwrap_or_default();
                this.show_sides(&format!("{prefix}{history}"), history.clone(), &[("head", "1")]);
                done(this, cx);
            })));
        }
        Some(menubar::popup(t, at, rows, cx.listener(|this, _: &MouseDownEvent, _, cx| {
            this.studio.picked_file = None;
            cx.notify();
        })))
    }

    pub(crate) fn rename_bar(&self, t: &Theme, cx: &mut Context<Self>) -> Option<AnyElement> {
        let old = self.studio.renaming.clone()?;
        let go = move |this: &mut Self, window: &mut Window, cx: &mut Context<Self>| {
            let to = this.studio.rename.read(cx).text().trim().to_string();
            if !to.is_empty() && to != old {
                if this.space.tabs.iter().any(|tab| tab.read(cx).dirty() && (tab.read(cx).path == old || tab.read(cx).path.starts_with(&format!("{old}/")))) {
                    this.toast("Save that file first, then rename it.", Tone::Danger);
                    return;
                }
                this.close_under(&old, cx);
                this.file_action("move", json!({ "from": old, "to": to }));
            }
            this.studio.renaming = None;
            this.focus_main(window, cx);
            cx.notify();
        };
        let again = go.clone();
        Some(
            div()
                .px(px(12.))
                .pb(px(8.))
                .flex()
                .flex_col()
                .gap(px(4.))
                .on_action(cx.listener(move |this, _: &Submit, window, cx| go(this, window, cx)))
                .child(field(t, &self.studio.rename))
                .child(div().flex().gap(px(6.)).child(small(t, "rename-go", "Rename").on_click(cx.listener(move |this, _, window, cx| again(this, window, cx)))).child(small(t, "rename-stop", "Cancel").on_click(cx.listener(|this, _, _, cx| {
                    this.studio.renaming = None;
                    cx.notify();
                }))))
                .into_any_element(),
        )
    }
}
