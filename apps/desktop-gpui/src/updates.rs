//! The update button. The work is done by apps/updater, a separate program, so it can stop the engine and replace this app.
//! Sessions, settings, keys and spend records are in the InfaixCode home and are not part of an update.
use super::*;
use crate::discovery::{find_repo_root, installed, node};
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
    /// The installer waits for this app to close, and opens the new one.
    Installing,
    Failed(String),
}

/// What the updater said beside the state.
#[derive(Clone, Default, PartialEq, Debug)]
struct Facts {
    current: String,
    latest: String,
    /// Why there is nothing newer, when that needs saying.
    reason: String,
    /// How much of the download is there, 0 to 1.
    part: Option<f32>,
}

impl Facts {
    fn hear(&mut self, line: &str) {
        let Ok(data) = serde_json::from_str::<Value>(line) else { return };
        let detail = worker_text(&data, "detail");
        self.part = detail.rsplit(' ').next().and_then(|word| word.strip_suffix('%')).and_then(|number| number.parse::<f32>().ok()).filter(|number| number.is_finite()).map(|number| (number / 100.).clamp(0., 1.));
        if let Some(result) = data.get("result").filter(|result| result.get("current").is_some()) {
            (self.current, self.reason) = (worker_text(result, "current"), worker_text(result, "reason"));
            // After an install the source folder already says the new version is the current one.
            self.latest = worker_text(result, "latest");
        }
    }

    /// "Installed 1.0.0. Available 1.0.1."
    fn versions(&self, state: &Update) -> String {
        let current = if self.current.is_empty() { env!("CARGO_PKG_VERSION") } else { &self.current };
        match state {
            Update::Available(_) if !self.latest.is_empty() => format!("Installed {current}. Available {}.", self.latest),
            Update::Working(_) | Update::Ready | Update::Restarting | Update::Installing if !self.latest.is_empty() => format!("Getting {}.", self.latest),
            _ => format!("Installed {current}."),
        }
    }
}

pub(crate) struct Updates {
    pub state: Update,
    facts: Facts,
    program: Option<PathBuf>,
    lines: Option<Receiver<(Update, Facts)>>,
    /// The engine started before its code was last changed.
    pub old_engine: bool,
    stopping: Option<Receiver<Result<String, String>>>,
}

impl Updates {
    pub fn new() -> Self {
        // Read now: once the new version is in place, this path is the new program.
        Self { state: Update::Unknown, facts: Facts::default(), program: std::env::current_exe().ok(), lines: None, old_engine: false, stopping: None }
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
            let installer = result.get("installer").and_then(Value::as_bool) == Some(true);
            return Some(if installer { Update::Installing } else { Update::Restarting });
        }
        let titles = result.get("commits").and_then(Value::as_array).into_iter().flatten().map(|row| worker_text(row, "title")).collect::<Vec<_>>();
        if result.get("failed").and_then(Value::as_bool) == Some(true) {
            return Some(Update::Failed(worker_text(result, "reason")));
        }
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
        "verify" => detail,
        "stop" => "Stopping the engine".into(),
        "backup" => "Backing up your data".into(),
        _ => return None,
    };
    Some(Update::Working(step))
}

fn worker_text(row: &Value, key: &str) -> String {
    row.get(key).and_then(Value::as_str).unwrap_or("").to_string()
}

fn updater(args: &[&str]) -> Result<Command, String> {
    let repo = find_repo_root().ok_or("the InfaixCode folder was not found")?;
    let mut program = Command::new(node());
    program.arg("apps/updater/src/main.ts").args(args).current_dir(repo).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null());
    #[cfg(windows)]
    std::os::windows::process::CommandExt::creation_flags(&mut program, 0x0800_0000); // no console window
    Ok(program)
}

/// What the Windows installer left beside the app folder.
pub(crate) fn uninstaller() -> Option<PathBuf> {
    let file = installed()?.parent()?.join("uninstall.exe");
    file.is_file().then_some(file)
}

/// How stopping the engine went, from the updater's last line.
fn read_stop(output: &str) -> Result<String, String> {
    let last: Value = output.lines().last().and_then(|line| serde_json::from_str(line).ok()).unwrap_or(Value::Null);
    match (last["result"].as_str(), last["error"].as_str()) {
        (Some(result), _) => Ok(result.to_string()),
        (None, Some(err)) => Err(err.to_string()),
        _ => Err("the updater stopped before it was done".into()),
    }
}

fn run(command: &'static str, mut facts: Facts) -> Receiver<(Update, Facts)> {
    let (tx, rx) = channel();
    let mut after = facts.clone();
    std::thread::spawn(move || {
        let mut start = || -> Result<(), String> {
            let mut child = updater(&[command])?.spawn().map_err(|err| format!("the updater did not start: {err}"))?;
            let mut last = Update::Unknown;
            for line in BufReader::new(child.stdout.take().ok_or("the updater gave no output")?).lines().map_while(Result::ok) {
                facts.hear(&line);
                if let Some(next) = read_line(&line, &last) {
                    last = next.clone();
                    let _ = tx.send((next, facts.clone()));
                }
            }
            let _ = child.wait();
            if matches!(last, Update::Unknown | Update::Working(_)) { Err("the updater stopped before it was done".into()) } else { Ok(()) }
        };
        if let Err(err) = start() {
            after.part = None;
            let _ = tx.send((Update::Failed(err), after));
        }
    });
    rx
}

impl Shell {
    pub(crate) fn check_update(&mut self) {
        if !matches!(self.updates.state, Update::Checking | Update::Working(_) | Update::Ready | Update::Restarting | Update::Installing) {
            self.updates.state = Update::Checking;
            self.updates.lines = Some(run("check", self.updates.facts.clone()));
        }
    }

    pub(crate) fn install_update(&mut self) {
        if matches!(self.updates.state, Update::Available(_)) {
            self.updates.state = Update::Working("Starting".into());
            self.updates.lines = Some(run("apply", self.updates.facts.clone()));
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
            self.updates.lines = Some(run("finish", self.updates.facts.clone()));
        }
    }

    /// Closes the app and lets the uninstaller do the rest. It stops the engine and never touches your data.
    pub(crate) fn uninstall(&mut self, cx: &mut Context<Self>) {
        if matches!(self.updates.state, Update::Working(_) | Update::Restarting | Update::Installing) {
            self.toast("An update is under way. Let it finish first.", Tone::Info);
            return;
        }
        if !self.running.is_empty() {
            self.toast("An agent is still working. Stop it or let it finish first.", Tone::Info);
            return;
        }
        let Some(program) = uninstaller() else { return };
        if self.may_quit(cx) {
            // Not from our own folder: Windows would keep that one.
            match Command::new(program).arg("/YES").current_dir(std::env::temp_dir()).spawn() {
                Ok(_) => cx.quit(),
                Err(err) => self.toast(format!("The uninstaller did not start: {err}"), Tone::Danger),
            }
        }
    }

    /// Stops the engine and gate, then starts them from the code on disk. The app stays open.
    pub(crate) fn stop_old_engine(&mut self, force: bool) {
        if self.updates.stopping.is_some() {
            return;
        }
        if !self.running.is_empty() {
            self.toast("An agent is still working. Stop it or let it finish, then restart the engine.", Tone::Info);
            return;
        }
        let (tx, rx) = channel();
        std::thread::spawn(move || {
            let args: &[&str] = if force { &["stop", "--force"] } else { &["stop"] };
            let done = updater(args)
                .and_then(|mut program| program.output().map_err(|err| format!("the updater did not start: {err}")))
                .and_then(|output| read_stop(&String::from_utf8_lossy(&output.stdout)));
            let _ = tx.send(done);
        });
        self.updates.stopping = Some(rx);
    }

    fn drain_stop(&mut self) -> bool {
        let Some(answer) = self.updates.stopping.as_ref().and_then(|rx| rx.try_recv().ok()) else { return false };
        self.updates.stopping = None;
        match answer.as_deref() {
            Ok("stopped") => {
                self.updates.old_engine = false;
                self.restart_engine();
            }
            Ok("old") => self.studio.confirm = Some(("Restart the engine?".into(), "old-engine", Value::Null)),
            Ok("working") => self.toast("An agent or a check is still working. Let it finish, then restart the engine.", Tone::Info),
            Ok(_) => self.toast("The engine did not agree to stop. Nothing was changed.", Tone::Danger),
            Err(err) => self.toast(format!("The engine was not restarted: {err}"), Tone::Danger),
        }
        true
    }

    pub(crate) fn drain_updates(&mut self, cx: &mut Context<Self>) -> bool {
        self.drain_stop() | self.drain_update_lines(cx)
    }

    fn drain_update_lines(&mut self, cx: &mut Context<Self>) -> bool {
        let news: Vec<(Update, Facts)> = self.updates.lines.iter().flat_map(|lines| lines.try_iter()).collect();
        let Some((last, facts)) = news.into_iter().last() else { return false };
        self.updates.facts = facts;
        if let Update::Failed(err) = &last {
            self.toast(format!("Update: {err}"), Tone::Danger);
        }
        if last == Update::Installing {
            cx.quit();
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
        let installing = matches!(self.updates.state, Update::Working(_) | Update::Ready | Update::Restarting | Update::Installing);
        if self.updates.stopping.is_some() {
            return Some(div().text_size(px(12.)).text_color(t.muted).child("Restarting the engine").into_any_element());
        }
        // An update that is under way restarts the engine itself.
        if self.updates.old_engine && !installing {
            return Some(
                ghost(t, "old-engine", "Restart engine")
                    .border_color(t.accent)
                    .text_color(t.accent)
                    .tooltip(tip(t, "The engine belongs to another version or copy of InfaixCode. Your chats and settings stay."))
                    .on_click(cx.listener(|this, _, _, cx| {
                        this.stop_old_engine(false);
                        cx.notify();
                    }))
                    .into_any_element(),
            );
        }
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

    pub(crate) fn uninstall_setting(&self, t: &Theme, cx: &mut Context<Self>) -> AnyElement {
        if uninstaller().is_none() {
            let place = find_repo_root().map(|root| root.display().to_string()).unwrap_or_default();
            return self.setting_row(t, "Uninstall", &format!("This copy was not installed: it runs from {place}. To remove it, close InfaixCode and delete that folder."), div()).into_any_element();
        }
        let button = ghost(t, "uninstall", "Uninstall").text_color(t.danger).on_click(cx.listener(|this, _, _, cx| {
            this.studio.confirm = Some(("Uninstall InfaixCode?".into(), "uninstall", Value::Null));
            cx.notify();
        }));
        self.setting_row(t, "Uninstall", "Removes the programs and shortcuts from this computer. Your chats, settings and keys stay.", button).into_any_element()
    }

    pub(crate) fn update_setting(&self, t: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let state = &self.updates.state;
        let release = installed().is_some();
        let (text, color) = match state {
            Update::Unknown if release => ("Looks for a new release on GitHub.".to_string(), t.muted),
            Update::Unknown => ("Compares this copy with the InfaixCode repository on GitHub.".to_string(), t.muted),
            Update::Checking => ("Looking for a new version.".into(), t.muted),
            Update::Current if !self.updates.facts.reason.is_empty() => (self.updates.facts.reason.clone(), t.muted),
            Update::Current => ("You have the latest version.".into(), t.ok),
            Update::Available(_) if release => ("A new version is ready to download.".into(), t.text),
            Update::Available(titles) => (format!("{} new {} on GitHub.", titles.len(), if titles.len() == 1 { "change" } else { "changes" }), t.text),
            Update::Blocked(why) => (why.clone(), t.danger),
            Update::Working(step) if release => (format!("{step}. You can keep working."), t.muted),
            Update::Working(step) => (format!("{step}. The first build of a new version takes a few minutes; you can keep working."), t.muted),
            Update::Ready if release => ("The new version is downloaded and checked. Restart to install it.".into(), t.ok),
            Update::Ready => ("The new version is built. Restart to use it.".into(), t.ok),
            Update::Restarting | Update::Installing => ("Restarting.".into(), t.muted),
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
            Update::Checking | Update::Working(_) | Update::Restarting | Update::Installing => primary(t, "update-busy", "Please wait", false),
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
                            .child(div().text_size(px(12.)).text_color(t.text).child(self.updates.facts.versions(state)))
                            .child(div().id("update-state").role(gpui::Role::Status).text_size(px(12.)).text_color(color).child(text))
                            .child(div().text_size(px(12.)).text_color(t.muted).child("Chats, settings, keys, model choices and skills are kept. A backup is made first.")),
                    )
                    .child(button),
            )
            .children(self.updates.facts.part.filter(|_| matches!(state, Update::Working(_))).map(|part| widgets::progress_bar(t, part, t.accent)))
            .children(titles.iter().take(8).map(|title| div().pl(px(12.)).text_size(px(12.)).text_color(t.muted).truncate().child(title.clone())))
            .into_any_element()
    }
}

#[cfg(test)]
mod tests {
    use super::{Facts, Update, read_line, read_stop};

    #[test]
    fn knows_both_versions_and_how_far_the_download_is() {
        let mut facts = Facts::default();
        assert_eq!(facts.versions(&Update::Unknown), concat!("Installed ", env!("CARGO_PKG_VERSION"), "."));
        facts.hear(r#"{"result":{"state":"available","current":"1.0.0","latest":"1.0.1","commits":[]}}"#);
        assert_eq!(facts.versions(&Update::Available(Vec::new())), "Installed 1.0.0. Available 1.0.1.");
        facts.hear(r#"{"step":"download","detail":"version 1.0.1, 45%"}"#);
        assert_eq!((facts.part, facts.versions(&Update::Working(String::new())).as_str()), (Some(0.45), "Getting 1.0.1."));
        facts.hear(r#"{"step":"verify","detail":"Checking the download"}"#);
        assert_eq!(facts.part, None);
    }

    #[test]
    fn reads_how_stopping_the_engine_went() {
        assert_eq!(read_stop("{\"step\":\"stop\"}\n{\"result\":\"old\"}\n"), Ok("old".into()));
        assert_eq!(read_stop("{\"error\":\"busy\"}"), Err("busy".into()));
        assert!(read_stop("").is_err());
    }

    #[test]
    fn reads_what_the_updater_prints() {
        let start = Update::Unknown;
        let found = r#"{"result":{"state":"available","commits":[{"id":"1","title":"Better editor"}]}}"#;
        assert_eq!(read_line(found, &start), Some(Update::Available(vec!["Better editor".into()])));
        assert_eq!(read_line(r#"{"result":{"state":"blocked","reason":"why","commits":[]}}"#, &start), Some(Update::Blocked("why".into())));
        assert_eq!(read_line(r#"{"result":{"state":"blocked","failed":true,"reason":"why","commits":[]}}"#, &start), Some(Update::Failed("why".into())));
        assert_eq!(read_line(r#"{"result":{"state":"current","commits":[]}}"#, &start), Some(Update::Current));
        let building = read_line(r#"{"step":"build","detail":"Building the desktop app"}"#, &start).unwrap();
        assert_eq!(building, Update::Working("Building the desktop app".into()));
        assert_eq!(read_line(r#"{"result":{"state":"current","commits":[{"id":"1","title":"x"}]}}"#, &building), Some(Update::Ready));
        assert_eq!(read_line(r#"{"result":{"backup":"x"}}"#, &building), Some(Update::Restarting));
        assert_eq!(read_line(r#"{"result":{"backup":"x","installer":true}}"#, &building), Some(Update::Installing));
        assert_eq!(read_line(r#"{"error":"no"}"#, &building), Some(Update::Failed("no".into())));
        assert_eq!(read_line("noise", &start), None);
    }
}
