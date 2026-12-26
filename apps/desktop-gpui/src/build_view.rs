//! Build, run and test from the editor. The engine starts the project's own tools and reads the errors they print;
//! here they join the errors from the language servers.
use super::*;
use editor::Problem;
use studio::{Tag, s};

#[derive(Clone, PartialEq, Debug, Default)]
pub(crate) struct Task {
    pub name: String,
    pub command: String,
    /// The same for the terminal you type in.
    pub terminal: String,
    pub kind: String,
    /// What to install first. Empty when all is there.
    pub missing: String,
}

pub(crate) struct Build {
    pub command: String,
    pub running: bool,
    pub exit: Option<i64>,
    pub output: String,
    pub problems: Vec<(String, Problem)>,
    pub asked: Instant,
}

pub(crate) fn read_tasks(body: &Value) -> Vec<Task> {
    let task = |row: &Value| Task {
        name: s(row, "name").into(),
        command: s(row, "command").into(),
        terminal: Some(s(row, "terminal")).filter(|text| !text.is_empty()).unwrap_or(s(row, "command")).into(),
        kind: s(row, "kind").into(),
        missing: if s(row, "missing").is_empty() { String::new() } else { format!("{} is not installed. {}", s(row, "needs"), s(row, "missing")) },
    };
    body["tasks"].as_array().into_iter().flatten().map(task).collect()
}

pub(crate) fn read_build(body: &Value) -> Option<Build> {
    let row = body["build"].as_object().map(|_| &body["build"])?;
    let problem = |row: &Value| {
        let at = (row["line"].as_u64().unwrap_or(1).max(1) as usize - 1, row["column"].as_u64().unwrap_or(1).max(1) as usize - 1);
        (s(row, "file").to_string(), Problem { from: at, to: at, error: s(row, "severity") != "warning", text: s(row, "text").into(), source: "build".into() })
    };
    Some(Build {
        command: s(row, "command").into(),
        running: row["running"].as_bool().unwrap_or(false),
        exit: row["exit"].as_i64(),
        output: s(row, "output").into(),
        problems: row["problems"].as_array().into_iter().flatten().map(problem).collect(),
        asked: Instant::now(),
    })
}

impl Shell {
    /// From the language servers and the last build. The same error from both shows once.
    pub(crate) fn all_problems(&self) -> std::collections::BTreeMap<String, Vec<Problem>> {
        let mut all = self.studio.problems.clone();
        for (path, problem) in self.studio.build.iter().flat_map(|build| &build.problems) {
            let rows = all.entry(path.clone()).or_default();
            if !rows.iter().any(|row| row.from.0 == problem.from.0 && (row.source != "build" || row.text == problem.text)) {
                rows.push(problem.clone());
            }
        }
        all.values_mut().for_each(|rows| rows.sort_by_key(|row| row.from));
        all
    }

    /// The first task of a kind. The engine lists the usual one first.
    pub(crate) fn usual_task(&self, kind: &str) -> Option<String> {
        self.studio.tasks.iter().find(|task| task.kind == kind).map(|task| task.command.clone())
    }

    pub(crate) fn no_task(&self, kind: &str) -> String {
        if self.trusted != Some(true) {
            "Trust this folder first. Its scripts run on your computer.".into()
        } else {
            format!("Nothing here says how to {kind} this project. Open a terminal, or ask the agent to set it up.")
        }
    }

    /// Builds and tests run beside your work and list their errors. Anything else goes to a terminal, where you can type.
    pub(crate) fn run_command(&mut self, command: String, window: &mut Window, cx: &mut Context<Self>) {
        let Some(task) = self.studio.tasks.iter().find(|task| task.command == command).cloned() else {
            return self.toast("This project has no such script any more.", Tone::Info);
        };
        if !task.missing.is_empty() {
            return self.toast(task.missing, Tone::Danger);
        }
        if !matches!(task.kind.as_str(), "build" | "test") {
            return self.perform(&What::Task(task.terminal), window, cx);
        }
        // Compilers read the files on disk.
        self.perform(&What::SaveAll, window, cx);
        let file = self.editor().map(|editor| editor.read(cx).path.clone()).unwrap_or_default();
        self.studio.build = Some(Build { command: task.command.clone(), running: true, exit: None, output: String::new(), problems: Vec::new(), asked: Instant::now() });
        self.ide_post("build", json!({ "command": task.command, "file": file }), Tag::Build);
        self.show_view(View::Problems, window, cx);
    }

    pub(crate) fn load_build(&mut self) {
        self.ide_get("build", &[], Tag::BuildState);
    }

    /// Fetches the output while a build runs.
    pub(crate) fn tick_build(&mut self) {
        if let Some(build) = self.studio.build.as_mut().filter(|build| build.running && build.asked.elapsed() > Duration::from_millis(1500)) {
            build.asked = Instant::now();
            self.load_build();
        }
    }

    pub(crate) fn build_answer(&mut self, body: &Value) {
        let was = self.studio.build.as_ref().is_some_and(|build| build.running);
        self.studio.build = read_build(body);
        let Some(build) = self.studio.build.as_ref().filter(|build| was && !build.running) else { return };
        let errors = build.problems.iter().filter(|(_, problem)| problem.error).count();
        match (build.exit, errors) {
            (Some(0), _) => self.toast("Finished without errors", Tone::Ok),
            (_, 0) => self.toast("It failed. The output is under Problems.", Tone::Danger),
            (_, 1) => self.toast("It failed with 1 error", Tone::Danger),
            (_, n) => self.toast(format!("It failed with {n} errors"), Tone::Danger),
        }
    }

    pub(crate) fn build_card(&self, t: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let small = |id: &'static str, text: &'static str| ghost(t, id, text).px(px(8.)).py(px(2.)).text_size(px(12.));
        let mut row = div().px(px(12.)).py(px(6.)).flex().flex_wrap().items_center().gap(px(6.)).text_size(px(12.));
        if let Some(build) = &self.studio.build {
            let (text, color) = match (build.running, build.exit) {
                (true, _) => ("Running", t.accent),
                (_, Some(0)) => ("Passed", t.ok),
                (_, None) => ("Stopped", t.muted),
                _ => ("Failed", t.danger),
            };
            row = row.child(div().flex_none().text_color(color).child(text)).child(div().flex_1().min_w_0().truncate().font_family(MONO).child(build.command.clone()));
            if build.running {
                row = row.child(small("build-stop", "Stop").on_click(cx.listener(|this, _, _, cx| {
                    this.ide_post("build/stop", json!({}), Tag::Build);
                    cx.notify();
                })));
            } else {
                let again = build.command.clone();
                row = row.child(small("build-again", "Run again").on_click(cx.listener(move |this, _, window, cx| {
                    this.run_command(again.clone(), window, cx);
                    cx.notify();
                })));
                if build.exit.is_some_and(|exit| exit != 0) {
                    let words = format!("`{}` failed:\n```\n{}\n```\nFind out why, and fix it.", build.command, activity::last_part(&build.output));
                    row = row.child(small("build-fix", "Ask to fix it").tooltip(tip(t, "Puts the end of the output into the message box")).on_click(cx.listener(move |this, _, window, cx| this.tell_agent(&words, window, cx))));
                }
            }
            if !build.output.trim().is_empty() {
                row = row.child(small("build-output", if self.studio.build_open { "Hide output" } else { "Show output" }).on_click(cx.listener(|this, _, _, cx| {
                    this.studio.build_open = !this.studio.build_open;
                    cx.notify();
                })));
            }
        } else {
            for (id, kind, text) in [("build-now", "build", "Build"), ("test-now", "test", "Run tests")] {
                if let Some(command) = self.usual_task(kind) {
                    row = row.child(small(id, text).tooltip(tip(t, command.clone())).on_click(cx.listener(move |this, _, window, cx| {
                        this.run_command(command.clone(), window, cx);
                        cx.notify();
                    })));
                }
            }
        }
        let shown = self.studio.build.as_ref().filter(|build| self.studio.build_open && !build.output.trim().is_empty());
        div()
            .flex_none()
            .child(row)
            .children(shown.map(|build| {
                div().id("build-text").mx(px(12.)).mb(px(8.)).max_h(px(260.)).overflow_y_scroll().p(px(10.)).rounded(px(widgets::R_CARD)).bg(t.code).border_1().border_color(t.line).font_family(MONO).text_size(px(12.)).child(build.output.clone())
            }))
            .into_any_element()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_build_becomes_problems_in_files() {
        let body = json!({ "build": { "command": "tsc", "running": false, "exit": 2, "output": "x", "problems": [{ "file": "src/a.ts", "line": 3, "column": 5, "severity": "error", "text": "no" }] } });
        let build = read_build(&body).unwrap();
        assert_eq!((build.exit, build.problems[0].0.as_str(), build.problems[0].1.from), (Some(2), "src/a.ts", (2, 4)));
        assert!(read_build(&json!({ "build": null })).is_none());
        let tasks = read_tasks(&json!({ "tasks": [{ "name": "go build", "command": "go build", "kind": "build", "needs": "go", "missing": "Install Go." }] }));
        assert_eq!((tasks[0].terminal.as_str(), tasks[0].missing.as_str()), ("go build", "go is not installed. Install Go."));
    }
}
