//! The update button. The work is done by apps/updater, a separate program, so it can stop the engine and replace this app.
//! Sessions, settings, keys and spend records are in the InfaixCode home and are not part of an update.
use super::*;
use crate::discovery::{find_repo_root, node};
use std::io::{BufRead, BufReader};
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::mpsc::channel;

#[derive(Clone, PartialEq, Debug)]
pub(crate) enum Update {
    Unknown,
    Checking,
    Current,
    Available(Vec<String>),
    /// An update exists or may exist, but something has to be settled first.
    Blocked(String),
    /// What is happening right now.
    Working(String),
    Ready,
    Restarting,
    Failed(String),
}

pub(crate) struct Updates {
    pub state: Update,
    program: Option<PathBuf>,
    lines: Option<Receiver<Update>>,
}

impl Updates {
    pub fn new() -> Self {
        // Read now: once the new version is in place, this path is the new program.
        Self { state: Update::Unknown, program: std::env::current_exe().ok(), lines: None }
    }
}

/// One line of the updater's output.
fn read_line(line: &str, last: &Update) -> Option<Update> {
    let data: Value = serde_json::from_str(line).ok()?;
    if let Some(err) = data.get("error").and_then(Value::as_str) {
        return Some(Update::Failed(err.to_string()));
    }
    if let Some(result) = data.get("result") {
        if result.get("backup").is_some() {
            return Some(Update::Restarting);
        }
        let titles = result.get("commits").and_then(Value::as_array).into_iter().flatten().map(|row| worker_text(row, "title")).collect::<Vec<_>>();
        return Some(match result.get("state").and_then(Value::as_str) {
            Some("available") => Update::Available(titles),
            Some("blocked") => Update::Blocked(worker_text(result, "reason")),
            _ if matches!(last, Update::Working(_)) && !titles.is_empty() => Update::Ready,
            _ => Update::Current,
        });
    }
    let detail = worker_text(&data, "detail");
    let step = match data.get("step").and_then(Value::as_str)? {
        "check" => "Looking for a new version".into(),
        "download" => format!("Getting {detail}"),
        "build" => detail,
        "undo" => "Going back to the version you had".into(),
        "stop" => "Stopping the engine".into(),
        "backup" => "Backing up your data".into(),
        _ => return None,
    };
    Some(Update::Working(step))
}

fn worker_text(row: &Value, key: &str) -> String {
    row.get(key).and_then(Value::as_str).unwrap_or("").to_string()
}

fn run(command: &'static str) -> Receiver<Update> {
    let (tx, rx) = channel();
    std::thread::spawn(move || {
        let start = || -> Result<(), String> {
            let repo = find_repo_root().ok_or("the InfaixCode folder was not found")?;
            let mut program = Command::new(node());
            program.args(["apps/updater/src/main.ts", command]).current_dir(repo).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null());
            #[cfg(windows)]
            std::os::windows::process::CommandExt::creation_flags(&mut program, 0x0800_0000); // no console window
            let mut child = program.spawn().map_err(|err| format!("the updater did not start: {err}"))?;
            let mut last = Update::Unknown;
            for line in BufReader::new(child.stdout.take().ok_or("the updater gave no output")?).lines().map_while(Result::ok) {
                if let Some(next) = read_line(&line, &last) {
                    last = next.clone();
                    let _ = tx.send(next);
                }
            }
            let _ = child.wait();
            if matches!(last, Update::Unknown | Update::Working(_)) { Err("the updater stopped before it was done".into()) } else { Ok(()) }
        };
        if let Err(err) = start() {
            let _ = tx.send(Update::Failed(err));
        }
    });
    rx
}

impl Shell {
    pub(crate) fn check_update(&mut self) {
        if !matches!(self.updates.state, Update::Checking | Update::Working(_) | Update::Ready | Update::Restarting) {
            self.updates.state = Update::Checking;
            self.updates.lines = Some(run("check"));
        }
    }

    pub(crate) fn install_update(&mut self) {
        if matches!(self.updates.state, Update::Available(_)) {
            self.updates.state = Update::Working("Starting".into());
            self.updates.lines = Some(run("apply"));
        }
    }

    /// Stops the engine, backs up your data and starts the new version.
    pub(crate) fn restart_updated(&mut self, cx: &mut Context<Self>) {
        if self.updates.state != Update::Ready {
            return;
        }
        if !self.running.is_empty() {
            self.toast("An agent is still working. Stop it or let it finish, then restart.", Tone::Info);
            return;
        }
        if self.may_quit(cx) {
            self.updates.state = Update::Working("Stopping the engine".into());
            self.updates.lines = Some(run("finish"));
        }
    }

    pub(crate) fn drain_updates(&mut self, cx: &mut Context<Self>) -> bool {
        let news: Vec<Update> = self.updates.lines.iter().flat_map(|lines| lines.try_iter()).collect();
        let Some(last) = news.into_iter().last() else { return false };
        if let Update::Failed(err) = &last {
            self.toast(format!("Update: {err}"), Tone::Danger);
        }
        if last == Update::Restarting {
            let started = self.updates.program.as_ref().map(|program| Command::new(program).current_dir(&self.project_root).spawn());
            match started {
                Some(Ok(_)) => cx.quit(),
                _ => self.toast("The new version is ready. Close InfaixCode and open it again.", Tone::Info),
            }
        }
        self.updates.state = last;
        true
    }

    /// Only there when it has something to do.
    pub(crate) fn update_chip(&self, t: &Theme, cx: &mut Context<Self>) -> Option<AnyElement> {
        Some(match &self.updates.state {
            Update::Available(titles) => ghost(t, "update", "Update")
                .border_color(t.accent)
                .text_color(t.accent)
                .tooltip(tip(t, &format!("{} new {}. Your sessions, settings and keys stay.", titles.len(), if titles.len() == 1 { "change" } else { "changes" })))
                .on_click(cx.listener(|this, _, _, cx| {
                    this.install_update();
                    cx.notify();
                }))
                .into_any_element(),
            Update::Working(step) => div().max_w(px(220.)).truncate().text_size(px(12.)).text_color(t.muted).child(format!("Updating: {step}")).into_any_element(),
            Update::Ready => primary(t, "update-restart", "Restart to finish", true)
                .on_click(cx.listener(|this, _, _, cx| {
                    this.restart_updated(cx);
                    cx.notify();
                }))
                .into_any_element(),
            _ => return None,
        })
    }

    pub(crate) fn update_setting(&self, t: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let state = &self.updates.state;
        let (text, color) = match state {
            Update::Unknown => ("Compares this copy with the InfaixCode repository on GitHub.".to_string(), t.muted),
            Update::Checking => ("Looking for a new version.".into(), t.muted),
            Update::Current => ("You have the latest version.".into(), t.ok),
            Update::Available(titles) => (format!("{} new {} on GitHub.", titles.len(), if titles.len() == 1 { "change" } else { "changes" }), t.text),
            Update::Blocked(why) => (why.clone(), t.danger),
            Update::Working(step) => (format!("{step}. The first build of a new version takes a few minutes; you can keep working."), t.muted),
            Update::Ready => ("The new version is built. Restart to use it.".into(), t.ok),
            Update::Restarting => ("Restarting.".into(), t.muted),
            Update::Failed(err) => (err.clone(), t.danger),
        };
        let titles = match state {
            Update::Available(titles) => titles.as_slice(),
            _ => &[],
        };
        let button = match state {
            Update::Available(_) => primary(t, "update-now", "Update now", true).on_click(cx.listener(|this, _, _, cx| {
                this.install_update();
                cx.notify();
            })),
            Update::Ready => primary(t, "update-restart-now", "Restart to finish", true).on_click(cx.listener(|this, _, _, cx| {
                this.restart_updated(cx);
                cx.notify();
            })),
            Update::Checking | Update::Working(_) | Update::Restarting => primary(t, "update-busy", "Please wait", false),
            _ => ghost(t, "update-check", "Check for updates").on_click(cx.listener(|this, _, _, cx| {
                this.check_update();
                cx.notify();
            })),
        };
        div()
            .flex()
            .flex_col()
            .gap(px(8.))
            .py(px(10.))
            .border_b_1()
            .border_color(alpha(t.line, 0.6))
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(16.))
                    .child(
                        div()
                            .flex_1()
                            .flex()
                            .flex_col()
                            .gap(px(2.))
                            .child("Updates")
                            .child(div().id("update-state").role(gpui::Role::Status).text_size(px(12.)).text_color(color).child(text))
                            .child(div().text_size(px(12.)).text_color(t.muted).child("Sessions, settings, keys and spend records are kept. A backup is made first.")),
                    )
                    .child(button),
            )
            .children(titles.iter().take(8).map(|title| div().pl(px(12.)).text_size(px(12.)).text_color(t.muted).truncate().child(title.clone())))
            .into_any_element()
    }
}

#[cfg(test)]
mod tests {
    use super::{Update, read_line};

    #[test]
    fn reads_what_the_updater_prints() {
        let start = Update::Unknown;
        let found = r#"{"result":{"state":"available","commits":[{"id":"1","title":"Better editor"}]}}"#;
        assert_eq!(read_line(found, &start), Some(Update::Available(vec!["Better editor".into()])));
        assert_eq!(read_line(r#"{"result":{"state":"blocked","reason":"why","commits":[]}}"#, &start), Some(Update::Blocked("why".into())));
        assert_eq!(read_line(r#"{"result":{"state":"current","commits":[]}}"#, &start), Some(Update::Current));
        let building = read_line(r#"{"step":"build","detail":"Building the desktop app"}"#, &start).unwrap();
        assert_eq!(building, Update::Working("Building the desktop app".into()));
        assert_eq!(read_line(r#"{"result":{"state":"current","commits":[{"id":"1","title":"x"}]}}"#, &building), Some(Update::Ready));
        assert_eq!(read_line(r#"{"result":{"backup":"x"}}"#, &building), Some(Update::Restarting));
        assert_eq!(read_line(r#"{"error":"no"}"#, &building), Some(Update::Failed("no".into())));
        assert_eq!(read_line("noise", &start), None);
    }
}
