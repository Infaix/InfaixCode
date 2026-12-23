//! What is open in the Dev tab: editor tabs, saving, the unsaved-changes guard, the folder tree and pane sizes.
use super::*;
use crate::editor::{Edited, Editor, Opened};


const MAX_TABS: usize = 30;

/// Tabs with unsaved edits someone asked to close, and whether the whole app closes after.
pub(crate) struct CloseAsk {
    pub ids: Vec<u64>,
    pub quit: bool,
}

#[derive(Clone, Copy, PartialEq)]
pub(crate) enum Pane {
    Rail,
    Agent,
    Terminal,
}

pub(crate) struct Workspace {
    pub tabs: Vec<Entity<Editor>>,
    pub active: usize,
    pub ask: Option<CloseAsk>,
    /// Folder contents by path; "" is the project folder.
    pub tree: HashMap<String, Vec<(String, String, bool)>>,
    pub open_dirs: HashSet<String>,
    /// Pane being dragged, with the pointer position and size at the start.
    pub resizing: Option<(Pane, f32, f32)>,
    pub naming: bool,
    /// Line to show once the file that is loading arrives.
    pub line: Option<(String, usize)>,
    /// Changes you accepted: path and the text you accepted.
    pub kept: HashMap<String, Option<String>>,
    pub terminal: Option<UserTerminal>,
    pub term_focus: FocusHandle,
    jobs: Sender<syntax::Job>,
    coloured: Receiver<syntax::Coloured>,
}

impl Workspace {
    pub fn new(cx: &mut Context<Shell>) -> Self {
        let (jobs, coloured) = syntax::start();
        Self {
            tabs: Vec::new(),
            active: 0,
            ask: None,
            tree: HashMap::new(),
            open_dirs: HashSet::new(),
            resizing: None,
            naming: false,
            line: None,
            kept: HashMap::new(),
            terminal: None,
            term_focus: cx.focus_handle().tab_stop(true),
            jobs,
            coloured,
        }
    }
}

impl Shell {
    pub(crate) fn editor(&self) -> Option<&Entity<Editor>> {
        self.space.tabs.get(self.space.active)
    }

    pub(crate) fn editor_path(&self, cx: &App) -> String {
        self.editor().map(|editor| editor.read(cx).path.clone()).unwrap_or_default()
    }

    fn tab_of(&self, path: &str, cx: &App) -> Option<usize> {
        self.space.tabs.iter().position(|tab| tab.read(cx).path == path)
    }

    fn by_id(&self, id: u64, cx: &App) -> Option<Entity<Editor>> {
        self.space.tabs.iter().find(|tab| tab.read(cx).id == id).cloned()
    }

    fn input_colors(&self) -> InputColors {
        let t = self.t();
        InputColors { bg: t.panel, text: t.text, placeholder: t.muted, caret: t.accent, selection: alpha(t.accent, 0.3) }
    }

    pub(crate) fn open_file(&mut self, path: String, cx: &mut Context<Self>) {
        self.open_file_at(path, None, cx);
    }

    pub(crate) fn open_file_at(&mut self, path: String, line: Option<usize>, cx: &mut Context<Self>) {
        // The agent's change list names files by their full path; the editor uses paths inside the project.
        let path = self.inside(&path);
        self.diff_of = None;
        self.picture = None;
        if image_view::is_picture(&path) {
            self.send_cmd(Cmd::Image { root: self.project_root.clone(), path });
            return;
        }
        if let Some(at) = self.tab_of(&path, cx) {
            self.space.active = at;
            if let Some(line) = line {
                self.space.tabs[at].update(cx, |editor, cx| editor.go_to_line(line, cx));
            }
            return;
        }
        self.space.line = line.map(|line| (path.clone(), line));
        self.send_cmd(Cmd::File { root: self.project_root.clone(), path });
    }

    fn inside(&self, path: &str) -> String {
        let path = path.replace('\\', "/");
        let root = format!("{}/", self.project_root.replace('\\', "/").trim_end_matches('/'));
        match path.get(..root.len()) {
            Some(start) if start == root || (cfg!(windows) && start.eq_ignore_ascii_case(&root)) => path[root.len()..].to_string(),
            _ => path,
        }
    }

    pub(crate) fn file_opened(&mut self, file: Opened, window: &mut Window, cx: &mut Context<Self>) {
        let at = match self.tab_of(&file.path, cx) {
            Some(at) => at,
            None => {
                if self.space.tabs.len() >= MAX_TABS
                    && let Some(idle) = self.space.tabs.iter().position(|tab| !tab.read(cx).dirty())
                {
                    self.space.tabs.remove(idle);
                }
                let (id, t, colors, jobs) = (self.id(), self.t(), self.input_colors(), self.space.jobs.clone());
                let editor = cx.new(|cx| Editor::new(id, file, t, colors, jobs, cx));
                cx.subscribe(&editor, |_, _, _: &Edited, cx| cx.notify()).detach();
                self.space.tabs.push(editor);
                self.space.tabs.len() - 1
            }
        };
        self.space.active = at;
        self.diff_of = None;
        self.picture = None;
        let editor = self.space.tabs[at].clone();
        if let Some((path, line)) = self.space.line.take()
            && editor.read(cx).path == path
        {
            editor.update(cx, |editor, cx| editor.go_to_line(line, cx));
        }
        if self.tab == Tab::Dev {
            window.focus(&editor.focus_handle(cx), cx);
        }
    }

    // ---------- saving ----------

    pub(crate) fn save_active(&mut self, cx: &mut Context<Self>) {
        if let Some(editor) = self.editor().cloned() {
            self.save(&editor, cx);
        }
    }

    fn save(&mut self, editor: &Entity<Editor>, cx: &mut Context<Self>) {
        let (read_only, newer, busy) = {
            let editor = editor.read(cx);
            (editor.read_only.clone(), editor.newer.is_some(), editor.saving.is_some())
        };
        if let Some(why) = read_only {
            self.toast(why, Tone::Danger);
        } else if newer {
            self.toast("This file changed on disk. Choose which version to keep first.", Tone::Danger);
        } else if !busy {
            let cmd = editor.update(cx, |editor, _| {
                let at = editor.buffer.version();
                editor.saving = Some(at);
                Cmd::Save { root: String::new(), editor: editor.id, at, path: editor.path.clone(), text: editor.buffer.to_disk(), version: Some(editor.version.clone()) }
            });
            if let Cmd::Save { editor, at, path, text, version, .. } = cmd {
                self.send_cmd(Cmd::Save { root: self.project_root.clone(), editor, at, path, text, version });
            }
        }
    }

    pub(crate) fn saved(&mut self, id: u64, at: u64, version: String, cx: &mut Context<Self>) {
        let Some(editor) = self.by_id(id, cx) else { return };
        let close = editor.update(cx, |editor, cx| {
            editor.version = version;
            editor.saving = None;
            editor.buffer.mark_saved(at);
            cx.notify();
            std::mem::take(&mut editor.close_after) && !editor.dirty()
        });
        if close {
            self.drop_tab(id, cx);
            self.quit_when_clean(cx);
        }
        self.reload("changes");
    }

    pub(crate) fn save_failed(&mut self, id: u64, err: String, cx: &mut Context<Self>) {
        let Some(editor) = self.by_id(id, cx) else { return };
        let path = editor.update(cx, |editor, _| {
            editor.saving = None;
            editor.close_after = false;
            editor.path.clone()
        });
        self.space.ask = None;
        self.quitting = false;
        self.toast(format!("{path} was not saved: {err}"), Tone::Danger);
        self.check_files(cx);
    }

    /// Asks the engine which open files changed on disk, for example because the agent edited them.
    pub(crate) fn check_files(&mut self, cx: &App) {
        let files: Vec<(String, String)> = self.space.tabs.iter().map(|tab| tab.read(cx)).filter(|tab| tab.saving.is_none()).map(|tab| (tab.path.clone(), tab.version.clone())).collect();
        if !files.is_empty() && matches!(self.engine, Engine::Ready) {
            self.send_cmd(Cmd::CheckFiles { root: self.project_root.clone(), files });
        }
    }

    pub(crate) fn files_changed(&mut self, files: Vec<Opened>, cx: &mut Context<Self>) {
        for file in files {
            let Some(at) = self.tab_of(&file.path, cx) else { continue };
            self.space.tabs[at].update(cx, |editor, cx| {
                if editor.version == file.version || editor.saving.is_some() {
                    return;
                }
                if editor.dirty() {
                    editor.newer = Some((file.text, file.version));
                    cx.notify();
                } else {
                    editor.reload(&file.text, file.version, cx);
                }
            });
        }
    }

    /// The file has a newer version on disk and unsaved edits here: you pick one.
    pub(crate) fn settle_newer(&mut self, take_disk: bool, cx: &mut Context<Self>) {
        let Some(editor) = self.editor().cloned() else { return };
        editor.update(cx, |editor, cx| {
            let Some((text, version)) = editor.newer.take() else { return };
            if take_disk {
                editor.reload(&text, version, cx);
            } else {
                // Saving now replaces the version on disk that was shown to be there.
                editor.version = version;
                cx.notify();
            }
        });
        if !take_disk {
            self.save(&editor, cx);
        }
    }

    // ---------- closing ----------

    pub(crate) fn close_tab(&mut self, at: usize, cx: &mut Context<Self>) {
        let Some(editor) = self.space.tabs.get(at) else { return };
        let (id, dirty) = (editor.read(cx).id, editor.read(cx).dirty());
        if dirty {
            self.space.active = at;
            self.space.ask = Some(CloseAsk { ids: vec![id], quit: false });
        } else {
            self.drop_tab(id, cx);
        }
    }

    fn drop_tab(&mut self, id: u64, cx: &App) {
        let Some(at) = self.space.tabs.iter().position(|tab| tab.read(cx).id == id) else { return };
        self.space.tabs.remove(at);
        if self.space.active > at || self.space.active >= self.space.tabs.len() {
            self.space.active = self.space.active.saturating_sub(1);
        }
    }

    fn dirty_ids(&self, cx: &App) -> Vec<u64> {
        self.space.tabs.iter().map(|tab| tab.read(cx)).filter(|tab| tab.dirty()).map(|tab| tab.id).collect()
    }

    /// True when the app may close now. Otherwise the question is on screen.
    pub(crate) fn may_quit(&mut self, cx: &mut Context<Self>) -> bool {
        let ids = self.dirty_ids(cx);
        if ids.is_empty() {
            return true;
        }
        self.set_tab(Tab::Dev);
        self.space.ask = Some(CloseAsk { ids, quit: true });
        cx.notify();
        false
    }

    fn quit_when_clean(&mut self, cx: &mut Context<Self>) {
        if self.quitting && self.dirty_ids(cx).is_empty() {
            cx.quit();
        }
    }

    pub(crate) fn answer_close(&mut self, save: bool, cx: &mut Context<Self>) {
        let Some(ask) = self.space.ask.take() else { return };
        self.quitting = ask.quit;
        for id in ask.ids {
            let Some(editor) = self.by_id(id, cx) else { continue };
            if save {
                editor.update(cx, |editor, _| editor.close_after = true);
                self.save(&editor, cx);
                // A save that could not start leaves the tab open, and the app with it.
                if editor.read(cx).saving.is_none() {
                    editor.update(cx, |editor, _| editor.close_after = false);
                    self.quitting = false;
                }
            } else {
                self.drop_tab(id, cx);
            }
        }
        self.quit_when_clean(cx);
    }

    // ---------- tree ----------

    pub(crate) fn toggle_dir(&mut self, dir: String) {
        if !self.space.open_dirs.remove(&dir) {
            if !self.space.tree.contains_key(&dir) {
                self.send_cmd(Cmd::Files { root: self.project_root.clone(), dir: dir.clone() });
            }
            self.space.open_dirs.insert(dir);
        }
    }

    pub(crate) fn reload_tree(&mut self) {
        self.reload("files");
        for dir in self.space.open_dirs.clone() {
            self.send_cmd(Cmd::Files { root: self.project_root.clone(), dir });
        }
    }

    /// Every row the tree shows, top to bottom: (depth, path, name, is folder).
    pub(crate) fn tree_rows(&self) -> Vec<(usize, String, String, bool)> {
        fn walk(space: &Workspace, dir: &str, depth: usize, out: &mut Vec<(usize, String, String, bool)>) {
            for (path, name, is_dir) in space.tree.get(dir).into_iter().flatten() {
                out.push((depth, path.clone(), name.clone(), *is_dir));
                if *is_dir && space.open_dirs.contains(path) && depth < 30 {
                    walk(space, path, depth + 1, out);
                }
            }
        }
        let mut out = Vec::new();
        walk(&self.space, "", 0, &mut out);
        out
    }

    pub(crate) fn create_file(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let path = self.new_file_input.update(cx, |input, cx| input.take_text(window, cx)).trim().replace('\\', "/");
        self.space.naming = false;
        if !path.is_empty() {
            self.send_cmd(Cmd::Create { root: self.project_root.clone(), path });
        }
    }

    // ---------- agent ----------

    /// Puts the selected lines into the message box, named by file and line.
    pub(crate) fn add_selection(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(editor) = self.editor() else { return };
        let editor = editor.read(cx);
        let range = editor.buffer.selection();
        if range.is_empty() {
            self.toast("Select some code first.", Tone::Info);
            return;
        }
        let (from, to) = (editor.buffer.place(range.start).0 + 1, editor.buffer.place(range.end).0 + 1);
        let quote = format!("{}:{from}-{to}\n```\n{}\n```\n", editor.path, editor.buffer.selected_text().trim_end_matches('\n'));
        self.composer.update(cx, |input, cx| {
            let text = input.text().to_string();
            let gap = if text.is_empty() || text.ends_with('\n') { "" } else { "\n" };
            input.set_text(&format!("{text}{gap}{quote}"), cx);
        });
        window.focus(&self.composer.focus_handle(cx), cx);
    }

    /// Changes you have not accepted yet.
    pub(crate) fn open_changes(&self) -> Vec<&ChangeRow> {
        self.changes.iter().flatten().filter(|row| self.space.kept.get(&row.path) != Some(&row.after)).collect()
    }

    pub(crate) fn keep_change(&mut self, path: &str) {
        if let Some(row) = self.changes.iter().flatten().find(|row| row.path == path) {
            self.space.kept.insert(row.path.clone(), row.after.clone());
        }
        self.diff_of = None;
    }

    pub(crate) fn undo_change(&mut self, path: &str) {
        let Some(row) = self.changes.iter().flatten().find(|row| row.path == path) else { return };
        if let (Some(before), Some(after)) = (row.before.clone(), row.after.clone()) {
            self.send_cmd(Cmd::Revert { root: self.project_root.clone(), path: self.inside(path), before, after });
        }
    }

    // ---------- each frame ----------

    pub(crate) fn drain_workspace(&mut self, cx: &mut Context<Self>) -> bool {
        let done: Vec<syntax::Coloured> = self.space.coloured.try_iter().collect();
        for found in done {
            if let Some(editor) = self.by_id(found.editor, cx) {
                editor.update(cx, |editor, cx| editor.coloured(found.version, found.lines, cx));
            }
        }
        self.tab == Tab::Dev && self.space.terminal.as_ref().is_some_and(UserTerminal::take_fresh)
    }

    pub(crate) fn restyle_editors(&mut self, cx: &mut Context<Self>) {
        let (t, colors) = (self.t(), self.input_colors());
        for editor in self.space.tabs.clone() {
            editor.update(cx, |editor, cx| editor.restyle(t, colors, cx));
        }
    }

    pub(crate) fn drag_pane(&mut self, event: &MouseMoveEvent, cx: &mut Context<Self>) {
        let Some((pane, from, size)) = self.space.resizing else { return };
        if event.pressed_button != Some(MouseButton::Left) {
            self.end_drag();
            return;
        }
        let (x, y) = (f32::from(event.position.x), f32::from(event.position.y));
        match pane {
            Pane::Rail => self.prefs.rail_w = (size + x - from).clamp(170., 480.),
            Pane::Agent => self.prefs.agent_w = (size - x + from).clamp(300., 720.),
            Pane::Terminal => self.prefs.term_h = (size - y + from).clamp(90., 600.),
        }
        cx.notify();
    }

    pub(crate) fn end_drag(&mut self) {
        if self.space.resizing.take().is_some() {
            self.save_prefs();
        }
    }
}

