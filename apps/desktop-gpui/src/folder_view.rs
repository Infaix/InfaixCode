//! Opening a folder: the system's own picker, a check that says in plain words why one cannot be opened, and the last ones.
use super::*;
use std::path::Path;

pub(crate) const MOST_RECENT: usize = 8;

/// Why this folder cannot be opened, or nothing when it can.
pub(crate) fn trouble(path: &Path) -> Option<String> {
    let name = path.display();
    let about = match std::fs::metadata(path) {
        Ok(about) => about,
        Err(err) => {
            return Some(match err.kind() {
                std::io::ErrorKind::NotFound => format!("{name} is not there any more. It may have been moved, or its drive is not connected."),
                std::io::ErrorKind::PermissionDenied => format!("You are not allowed to open {name}. Ask its owner, or pick a folder of your own."),
                _ => format!("{name} cannot be opened: {err}"),
            });
        }
    };
    if !about.is_dir() {
        return Some(format!("{name} is a file. Pick the folder it is in."));
    }
    match std::fs::read_dir(path) {
        Err(err) if err.kind() == std::io::ErrorKind::PermissionDenied => Some(format!("You are not allowed to see what is in {name}. Ask its owner, or pick a folder of your own.")),
        Err(err) => Some(format!("{name} cannot be read: {err}")),
        Ok(_) if holds_keys(path) => Some(format!("{name} holds your keys or app data, so it does not open as a project.")),
        Ok(_) => None,
    }
}

/// The folders where keys and app data live. The engine refuses them too.
fn holds_keys(path: &Path) -> bool {
    let real = |path: &Path| path.canonicalize().unwrap_or_else(|_| path.to_path_buf());
    let home = std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME")).map(std::path::PathBuf::from);
    let data = prefs::file().and_then(|file| file.parent().map(Path::to_path_buf));
    let here = real(path);
    data.into_iter().chain(home.into_iter().flat_map(|home| [home.join("InfaixCode"), home.join("InfaixCode-release")])).any(|folder| here.starts_with(real(&folder)))
}

/// The newest first, each once.
pub(crate) fn remember(recent: &mut Vec<String>, folder: &str) {
    recent.retain(|known| !known.eq_ignore_ascii_case(folder));
    recent.insert(0, folder.to_string());
    recent.truncate(MOST_RECENT);
}

impl Shell {
    pub(crate) fn pick_folder(&mut self, new_window: bool, window: &mut Window, cx: &mut Context<Self>) {
        let asked = cx.prompt_for_paths(gpui::PathPromptOptions { files: false, directories: true, multiple: false, prompt: Some("Open".into()) });
        cx.spawn_in(window, async move |this, cx| {
            let answer = asked.await;
            let _ = this.update_in(cx, |this, _, cx| {
                match answer {
                    Ok(Ok(Some(paths))) => {
                        if let Some(path) = paths.first() {
                            this.open_folder(path, new_window, cx);
                        }
                    }
                    Ok(Ok(None)) => {}
                    Ok(Err(err)) => this.toast(format!("The folder picker did not open: {err}"), Tone::Danger),
                    Err(_) => {}
                }
                cx.notify();
            });
        })
        .detach();
    }

    /// Each folder has a process of its own, so two projects never share state. Unless you want both, this window
    /// closes when the new one is on its way. It stays when it has unsaved files or an agent at work.
    pub(crate) fn open_folder(&mut self, path: &Path, new_window: bool, cx: &mut Context<Self>) {
        if let Some(why) = trouble(path) {
            self.prefs.recent_folders.retain(|known| Path::new(known) != path);
            self.save_prefs();
            return self.toast(why, Tone::Danger);
        }
        if !new_window && Path::new(&self.project_root) == path {
            return self.toast("This folder is open already.", Tone::Info);
        }
        let started = std::env::current_exe().and_then(|exe| std::process::Command::new(exe).arg("--folder").arg(path).current_dir(path).spawn());
        if let Err(err) = started {
            return self.toast(format!("The folder did not open: {err}"), Tone::Danger);
        }
        if new_window {
            return;
        }
        let unsaved = self.space.tabs.iter().any(|editor| editor.read(cx).dirty());
        if unsaved || !self.running.is_empty() || self.space.terminals.iter().any(|terminal| !terminal.ended()) {
            let why = if unsaved { "files here are not saved" } else if !self.running.is_empty() { "an agent is still working here" } else { "a terminal is open here" };
            return self.toast(format!("Opened in a new window. This one stays, because {why}."), Tone::Info);
        }
        cx.quit();
    }

    pub(crate) fn folder_buttons(&self, t: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let recent: Vec<String> = self.prefs.recent_folders.iter().filter(|known| Path::new(known) != Path::new(&self.project_root)).take(4).cloned().collect();
        div()
            .pt(px(14.))
            .flex()
            .flex_col()
            .items_center()
            .gap(px(8.))
            .child(primary(t, "open-folder", "Open folder", true).on_click(cx.listener(|this, _, window, cx| this.pick_folder(false, window, cx))))
            .children(recent.into_iter().map(|path| {
                let name = Path::new(&path).file_name().map_or(path.clone(), |name| name.to_string_lossy().into_owned());
                let go = path.clone();
                ghost(t, SharedString::from(format!("recent-{path}")), name).px(px(10.)).py(px(3.)).text_size(px(12.)).tooltip(tip(t, path)).on_click(cx.listener(move |this, _, _, cx| {
                    this.open_folder(Path::new(&go), false, cx);
                    cx.notify();
                }))
            }))
            .into_any_element()
    }
}

#[cfg(test)]
mod tests {
    use super::{MOST_RECENT, remember, trouble};

    #[test]
    fn says_why_a_folder_does_not_open() {
        let dir = std::env::temp_dir().join(format!("infaix-folder-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("a.txt"), "x").unwrap();
        assert_eq!(trouble(&dir), None);
        assert!(trouble(&dir.join("a.txt")).unwrap().contains("is a file"));
        assert!(trouble(&dir.join("gone")).unwrap().contains("not there any more"));
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn keeps_the_last_folders() {
        let mut recent = Vec::new();
        (0..12).for_each(|at| remember(&mut recent, &format!("C:/p{at}")));
        remember(&mut recent, "c:/P9");
        assert_eq!((recent.len(), recent[0].as_str(), recent[1].as_str()), (MOST_RECENT, "c:/P9", "C:/p11"));
    }
}
