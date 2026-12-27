//! What the Dev tab knows besides the open files: Git, search, extensions, language servers and suggestions.
//! Requests run beside each other, so a slow answer from a model never holds up saving a file.
use super::*;
use crate::diff::Op;
use crate::docks::View;
use crate::editor::{Editor, Mark, MarkKind, Problem, Snippet, Tell};
use crate::lsp::{Hub, Told, server_of};

use std::ops::Range;

/// What a request was for, so its answer finds its place.
#[derive(Clone, Debug)]
pub enum Tag {
    Status,
    Usage,
    /// For which period, day and tool.
    Stats(String),
    /// A price or a tool was changed: the numbers are new.
    StatsChanged,
    Copies,
    Log,
    Branches,
    GitHub,
    Commit(String),
    Sides { title: String, path: String },
    Lines(u64),
    Message,
    /// A Git action. The name shows while it runs.
    Git(&'static str),
    Search,
    /// Something that changed files, and may be undone.
    Files,
    Tasks,
    Build,
    /// Asks how a build is doing. Missing one answer is no reason to forget it.
    BuildState,
    Map,
    Installed,
    Packs,
    PackLook,
    /// Something was installed, switched or removed: what to say when it worked.
    Pack(&'static str),
    PacksChecked,
    Always,
    Found,
    Languages,
    ToolsFound,
    Extension,
    Theme(String),
    Snippets(String),
    Ghost { editor: u64, edits: u64 },
    Rewrite { no: u64, editor: u64, edits: u64, range: Range<usize> },
}

/// Two versions of a file on screen.
pub(crate) struct Sides {
    pub title: String,
    pub path: String,
    pub ops: Option<Vec<(Op, String)>>,
    pub note: Option<String>,
}

#[derive(Clone, Copy, PartialEq)]
pub(crate) enum Shelf {
    /// Skills and commands from GitHub.
    Skills,
    Themes,
    Snippets,
    Tools,
    Installed,
}

pub(crate) struct Studio {
    // Git
    pub status: Option<Value>,
    pub git_error: Option<String>,
    pub log: Vec<Value>,
    pub log_more: bool,
    pub log_limit: usize,
    pub branches: Option<Value>,
    pub branches_open: bool,
    pub github: Option<Value>,
    pub commit: Option<(String, Value)>,
    pub busy: Option<&'static str>,
    pub message: Entity<TextInput>,
    pub branch: Entity<TextInput>,
    pub writing: bool,
    /// Asks before something that is hard to take back: the question, the action and its body.
    pub confirm: Option<(String, &'static str, Value)>,
    pub sides: Option<Sides>,
    git_stale: bool,
    // Search
    pub query: Entity<TextInput>,
    pub swap: Entity<TextInput>,
    pub only: Entity<TextInput>,
    pub regex: bool,
    pub exact: bool,
    pub word: bool,
    pub found: Option<Value>,
    pub searching: bool,
    pub search_error: Option<String>,
    // Extensions
    pub shelf: Shelf,
    pub ext_query: Entity<TextInput>,
    pub repos: crate::market_view::Search,
    pub ext_found: Option<Value>,
    pub ext_error: Option<String>,
    pub ext_busy: Option<String>,
    pub installed: Option<Vec<Value>>,
    /// Extensions from GitHub that are installed.
    pub packs: Option<Vec<Value>>,
    /// The repository that is being looked at, and what is in it or why that is not known.
    pub look: Option<(String, Option<Result<Value, String>>)>,
    pub checking: bool,
    /// Skills that go with every message.
    pub always: Vec<String>,
    snippets: HashMap<String, Vec<Snippet>>,
    // Language servers and suggestions
    pub hub: Hub,
    pub problems: std::collections::BTreeMap<String, Vec<Problem>>,
    synced: HashMap<u64, u64>,
    seen: HashMap<u64, (u64, Instant)>,
    asked: (u64, u64),
    pub thinking: bool,
    /// Why there are no suggestions right now, once.
    pub quiet: Option<String>,
    pub ask: Entity<TextInput>,
    pub asking: Option<(u64, Range<usize>)>,
    /// Counts the questions, so that a late answer is not taken for the current one.
    pub rewrite_no: u64,
    pub rewriting: bool,
    /// The place of the name that gets a new one.
    pub naming: Option<(u64, usize)>,
    /// The agent's changes, per open file.
    pub reviews: HashMap<String, crate::agent_edits::Review>,
    pub copies: Vec<Value>,
    pub mention_found: Vec<String>,
    pub mention_sent: String,
    pub mention_pick: usize,
    /// Escape closed the list for what is typed now.
    pub no_mentions: bool,
    // Window
    pub tasks: Vec<crate::build_view::Task>,
    /// The file they were asked for.
    pub tasks_for: String,
    /// What running each kind of file needs.
    pub tools: Option<Vec<Value>>,
    /// A Markdown file is shown formatted.
    pub preview: bool,
    pub build: Option<crate::build_view::Build>,
    pub build_open: bool,
    pub last_task: Option<String>,
    pub menu: Option<usize>,
    pub menu_pick: usize,
    pub bar: FocusHandle,
    pub before_menu: Option<FocusHandle>,
    pub moving: Option<(View, gpui::Point<gpui::Pixels>)>,
    /// A file in the second editor, and whether that one has the keyboard.
    pub right: Option<u64>,
    pub on_right: bool,
    pub renaming: Option<String>,
    pub rename: Entity<TextInput>,
    pub picked_file: Option<(String, bool, gpui::Point<gpui::Pixels>)>,
    pub folder: bool,
    pub setting_query: Entity<TextInput>,
}

impl Studio {
    pub fn new(root: String, cx: &mut Context<Shell>) -> Self {
        let mut field = |hint: &str| cx.new(|cx| TextInput::new(hint, cx));
        let (branch, query, swap, only) = (field("New branch name"), field("Search in all files"), field("Replace with"), field("Only in, such as src, *.ts"));
        let (ext_query, ask, rename, setting_query) = (field("Search, or paste a GitHub address"), field("What should change here?"), field("New name"), field("Search settings"));
        Self {
            status: None,
            git_error: None,
            log: Vec::new(),
            log_more: false,
            log_limit: 60,
            branches: None,
            branches_open: false,
            github: None,
            commit: None,
            busy: None,
            message: cx.new(|cx| TextInput::multiline("Commit message", 5, cx)),
            branch,
            writing: false,
            confirm: None,
            sides: None,
            git_stale: false,
            query,
            swap,
            only,
            regex: false,
            exact: false,
            word: false,
            found: None,
            searching: false,
            search_error: None,
            shelf: Shelf::Skills,
            ext_query,
            repos: Default::default(),
            ext_found: None,
            ext_error: None,
            ext_busy: None,
            installed: None,
            packs: None,
            look: None,
            checking: false,
            always: Vec::new(),
            snippets: HashMap::new(),
            hub: Hub::new(root),
            problems: Default::default(),
            synced: HashMap::new(),
            seen: HashMap::new(),
            asked: (0, 0),
            thinking: false,
            quiet: None,
            ask,
            asking: None,
            rewrite_no: 0,
            rewriting: false,
            naming: None,
            reviews: HashMap::new(),
            copies: Vec::new(),
            mention_found: Vec::new(),
            mention_sent: String::new(),
            mention_pick: 0,
            no_mentions: false,
            tasks: Vec::new(),
            tasks_for: String::new(),
            tools: None,
            preview: false,
            build: None,
            build_open: false,
            last_task: None,
            menu: None,
            menu_pick: 0,
            bar: cx.focus_handle(),
            before_menu: None,
            moving: None,
            right: None,
            on_right: false,
            renaming: None,
            rename,
            picked_file: None,
            folder: false,
            setting_query,
        }
    }

    pub fn fields(&self) -> [&Entity<TextInput>; 9] {
        [&self.message, &self.branch, &self.query, &self.swap, &self.only, &self.ext_query, &self.ask, &self.rename, &self.setting_query]
    }
}

/// A value for a web address.
pub(crate) fn part(text: &str) -> String {
    text.bytes().map(|b| if b.is_ascii_alphanumeric() || b"-_.~".contains(&b) { (b as char).to_string() } else { format!("%{b:02X}") }).collect()
}

pub(crate) fn s<'a>(value: &'a Value, key: &str) -> &'a str {
    value[key].as_str().unwrap_or("")
}

/// Named definitions in a file: (line from 0, depth, text). A plain reading of the lines, so it works for every language.
pub(crate) fn outline(text: impl Iterator<Item = String>) -> Vec<(usize, usize, String)> {
    const WORDS: [&str; 17] = ["fn", "struct", "enum", "trait", "impl", "mod", "class", "interface", "type", "function", "def", "func", "namespace", "module", "union", "macro_rules!", "record"];
    const BEFORE: [&str; 13] = ["pub", "async", "export", "default", "const", "unsafe", "static", "abstract", "public", "private", "protected", "final", "declare"];
    text.enumerate()
        .filter_map(|(line, text)| {
            let lead = text.chars().take_while(|c| c.is_whitespace()).map(|c| if c == '\t' { 4 } else { 1 }).sum::<usize>();
            let trimmed = text.trim();
            if let Some(title) = trimmed.strip_prefix('#').filter(|rest| lead == 0 && rest.starts_with(['#', ' ']) && !rest.starts_with("#[")) {
                let more = title.chars().take_while(|c| *c == '#').count();
                return Some((line, more, title.trim_start_matches('#').trim().to_string())).filter(|(_, _, title)| !title.is_empty());
            }
            let mut words = trimmed.split_whitespace().skip_while(|word| BEFORE.contains(word) || word.starts_with("pub("));
            let first = words.next()?;
            let first = first.split(['<', '(']).next()?;
            if !WORDS.contains(&first) || (words.next().is_none() && first != "impl") {
                return None;
            }
            let name = trimmed.split(['{', ';']).next().unwrap_or(trimmed).trim_end_matches([':', ' ', '=']);
            Some((line, lead / 4, name.chars().take(90).collect()))
        })
        .take(3000)
        .collect()
}

impl Shell {
    // ---------- asking ----------

    fn ide(&mut self, method: &'static str, path: String, body: Value, tag: Tag) {
        self.send_cmd(Cmd::Ide { method, path, body, tag });
    }

    pub(crate) fn ide_get(&mut self, path: &str, query: &[(&str, &str)], tag: Tag) {
        let root = part(&self.project_root);
        let more: String = query.iter().map(|(key, value)| format!("&{key}={}", part(value))).collect();
        self.ide("GET", format!("/v1/{path}?root={root}{more}"), Value::Null, tag);
    }

    pub(crate) fn ide_post(&mut self, path: &str, mut body: Value, tag: Tag) {
        body["root"] = self.project_root.clone().into();
        self.ide("POST", format!("/v1/{path}"), body, tag);
    }

    pub(crate) fn git_changed(&mut self) {
        self.studio.git_stale = true;
    }

    /// Everything the Git views show, read again.
    pub(crate) fn load_git(&mut self) {
        self.studio.git_stale = false;
        if self.trusted != Some(true) {
            self.studio.status = None;
            return;
        }
        self.ide_get("git/status", &[], Tag::Status);
    }

    fn load_git_rest(&mut self) {
        let limit = self.studio.log_limit.to_string();
        self.ide_get("git/log", &[("limit", &limit), ("all", "1")], Tag::Log);
        self.ide_get("git/branches", &[], Tag::Branches);
        if self.studio.github.is_none() {
            self.ide_get("git/github", &[], Tag::GitHub);
        }
        self.load_marks();
        self.load_copies();
    }

    pub(crate) fn more_log(&mut self) {
        self.studio.log_limit = (self.studio.log_limit + 100).min(1000);
        self.load_git_rest();
    }

    pub(crate) fn check_github(&mut self) {
        self.ide_get("git/github", &[], Tag::GitHub);
    }

    pub(crate) fn load_marks(&mut self) {
        self.studio.seen.values_mut().for_each(|seen| seen.0 = u64::MAX);
    }

    pub(crate) fn git(&mut self, op: &'static str, body: Value) {
        if self.studio.busy.is_some() {
            self.toast("Git is still working on the last step.", Tone::Info);
            return;
        }
        self.studio.busy = Some(op);
        self.studio.git_error = None;
        self.ide_post(&format!("git/{op}"), body, Tag::Git(op));
    }

    pub(crate) fn commit(&mut self, push: bool, amend: bool, cx: &App) {
        let message = self.studio.message.read(cx).text().trim().to_string();
        if message.is_empty() && !amend {
            self.toast("Write a commit message first.", Tone::Info);
            return;
        }
        // Like other editors: with nothing staged, everything that changed goes in.
        let none = self.studio.status.as_ref().is_none_or(|status| status["staged"].as_array().is_none_or(Vec::is_empty));
        self.git("commit", json!({ "message": message, "all": none && !amend, "push": push, "amend": amend }));
    }

    pub(crate) fn write_message(&mut self) {
        self.studio.writing = true;
        let model = self.suggest_model();
        self.ide_post("git/message", json!({ "model": model }), Tag::Message);
    }

    pub(crate) fn show_sides(&mut self, path: &str, title: String, more: &[(&str, &str)]) {
        let query: Vec<(&str, &str)> = [("path", path)].into_iter().chain(more.iter().copied()).collect();
        self.ide_get("git/sides", &query, Tag::Sides { title, path: path.to_string() });
    }

    pub(crate) fn show_commit(&mut self, hash: String) {
        if self.studio.commit.as_ref().is_some_and(|(open, _)| *open == hash) {
            self.studio.commit = None;
        } else {
            self.ide_get("git/commit", &[("id", &hash)], Tag::Commit(hash.clone()));
        }
    }

    /// Paths from Git count from the top of the repository, the editor's from the open folder.
    pub(crate) fn from_repo(&self, path: &str) -> Option<String> {
        let prefix = self.studio.status.as_ref().map(|status| s(status, "prefix").trim_end_matches('/').to_string()).unwrap_or_default();
        if prefix.is_empty() { Some(path.to_string()) } else { path.strip_prefix(&format!("{prefix}/")).map(str::to_string) }
    }

    fn search_body(&self, cx: &App) -> Value {
        let studio = &self.studio;
        json!({ "query": studio.query.read(cx).text().to_string(), "include": studio.only.read(cx).text().to_string(), "regex": studio.regex, "exact": studio.exact, "word": studio.word })
    }

    pub(crate) fn search(&mut self, cx: &App) {
        let body = self.search_body(cx);
        self.studio.search_error = None;
        if s(&body, "query").is_empty() {
            self.studio.found = None;
            return;
        }
        self.studio.searching = true;
        self.ide_post("search", body, Tag::Search);
    }

    pub(crate) fn replace_found(&mut self, cx: &App) {
        let mut body = self.search_body(cx);
        let files: Vec<Value> = self.studio.found.as_ref().and_then(|found| found["hits"].as_array()).into_iter().flatten().map(|hit| hit["path"].clone()).collect();
        if self.space.tabs.iter().any(|tab| tab.read(cx).dirty()) {
            self.toast("Save your open files first, so replacing does not clash with them.", Tone::Danger);
            return;
        }
        body["files"] = files.into();
        body["with"] = self.studio.swap.read(cx).text().to_string().into();
        self.ide_post("replace", body, Tag::Files);
    }

    pub(crate) fn file_action(&mut self, what: &'static str, body: Value) {
        self.ide_post(&format!("file/{what}"), body, Tag::Files);
    }

    pub(crate) fn load_shelf(&mut self, cx: &App) {
        let query = self.studio.ext_query.read(cx).text().to_string();
        // An address or owner/name goes straight to that repository.
        if self.studio.shelf == Shelf::Skills && query.contains('/') {
            return self.look_at_repo(query.trim().to_string());
        }
        self.studio.ext_found = None;
        self.studio.ext_error = None;
        match self.studio.shelf {
            Shelf::Themes => self.ide_get("extensions/search", &[("q", &query), ("category", "Themes")], Tag::Found),
            Shelf::Snippets => self.ide_get("extensions/search", &[("q", &query), ("category", "Snippets")], Tag::Found),
            Shelf::Skills => {
                let repos = &self.studio.repos;
                let (kind, language, sort, page) = (repos.kind, repos.language, repos.sort, repos.page.max(1).to_string());
                let (fresh, licensed) = (if repos.fresh { "1" } else { "" }, if repos.licensed { "1" } else { "" });
                self.ide_get("packs/search", &[("q", &query), ("kind", kind), ("language", language), ("sort", sort), ("fresh", fresh), ("licensed", licensed), ("page", &page)], Tag::Found)
            }
            Shelf::Tools => {
                // The tools listed as installed come from the engine's tool list, which may not have been read yet.
                self.reload("tools");
                self.ide_get("extensions/tools", &[("q", &query)], Tag::ToolsFound);
            }
            Shelf::Installed => self.load_installed(),
        }
    }

    pub(crate) fn load_installed(&mut self) {
        self.ide_get("extensions", &[], Tag::Installed);
        self.ide_get("packs", &[], Tag::Packs);
        self.ide("GET", "/v1/settings".into(), Value::Null, Tag::Always);
    }

    pub(crate) fn extension(&mut self, what: &'static str, id: &str, enabled: bool) {
        self.studio.ext_busy = Some(id.to_string());
        self.ide_post(&format!("extensions/{what}"), json!({ "id": id, "enabled": enabled }), Tag::Extension);
    }

    /// Shows what a repository would add, before anything is installed.
    pub(crate) fn look_at_repo(&mut self, repo: String) {
        self.ide_get("packs/look", &[("repo", &repo)], Tag::PackLook);
        self.studio.look = Some((repo, None));
    }

    pub(crate) fn pack(&mut self, what: &'static str, id: &str, body: Value, said: &'static str) {
        self.studio.ext_busy = Some(id.to_string());
        self.ide_post(&format!("packs/{what}"), body, Tag::Pack(said));
    }

    pub(crate) fn set_always(&mut self, id: &str, on: bool) {
        self.studio.always.retain(|known| known != id);
        if on {
            self.studio.always.push(id.to_string());
        }
        self.ide("PUT", "/v1/settings".into(), json!({ "alwaysSkills": self.studio.always }), Tag::Always);
    }

    pub(crate) fn load_usage(&mut self) {
        self.ide("GET", "/v1/usage/report".into(), Value::Null, Tag::Usage);
    }

    pub(crate) fn load_tasks(&mut self) {
        let file = self.studio.tasks_for.clone();
        self.ide_get("tasks", &[("file", &file)], Tag::Tasks);
    }

    /// What can be run depends on the file in front.
    pub(crate) fn follow_file(&mut self, cx: &App) {
        let path = self.editor_path(cx);
        if path != self.studio.tasks_for {
            self.studio.tasks_for = path;
            self.load_tasks();
        }
    }

    pub(crate) fn load_theme(&mut self, id: String) {
        self.ide_get("extensions/theme", &[("id", &id)], Tag::Theme(id.clone()));
    }

    fn suggest_model(&self) -> String {
        if self.prefs.suggest_model.is_empty() { self.selected_model().unwrap_or_default() } else { self.prefs.suggest_model.clone() }
    }

    // ---------- answers ----------

    pub(crate) fn ide_answer(&mut self, tag: Tag, answer: Result<Value, String>, window: &mut Window, cx: &mut Context<Self>) {
        let body = match answer {
            Ok(body) => body,
            Err(err) => return self.ide_failed(tag, err),
        };
        match tag {
            Tag::Status => {
                self.studio.git_error = None;
                let repo = body["repo"].as_bool().unwrap_or(false);
                self.studio.status = Some(body);
                if repo {
                    self.load_git_rest();
                }
            }
            Tag::Usage => self.usage_report = Some(body),
            Tag::Stats(of) => self.stats_answer(&of, body),
            Tag::StatsChanged => self.load_stats(),
            Tag::Copies => self.studio.copies = body["copies"].as_array().cloned().unwrap_or_default(),
            Tag::Log => {
                self.studio.log_more = body["more"].as_bool().unwrap_or(false);
                self.studio.log = body["commits"].as_array().cloned().unwrap_or_default();
            }
            Tag::Branches => self.studio.branches = Some(body),
            Tag::GitHub => self.studio.github = Some(body),
            Tag::Commit(hash) => self.studio.commit = Some((hash, body)),
            Tag::Sides { title, path } => {
                let note = body["note"].as_str().map(str::to_string);
                let ops = note.is_none().then(|| crate::diff::diff_lines(s(&body, "before"), s(&body, "after"))).flatten();
                self.diff_of = None;
                self.picture = None;
                self.studio.sides = Some(Sides { title, path, ops, note });
                self.set_tab(Tab::Dev);
            }
            Tag::Lines(id) => {
                let marks = body["marks"].as_array().into_iter().flatten().filter_map(|row| {
                    let kind = match s(row, "kind") {
                        "added" => MarkKind::Added,
                        "changed" => MarkKind::Changed,
                        _ => MarkKind::Removed,
                    };
                    Some(Mark { kind, from: row["from"].as_u64()? as usize, to: row["to"].as_u64()? as usize })
                });
                let marks: Vec<Mark> = marks.collect();
                if let Some(editor) = self.by_id(id, cx) {
                    editor.update(cx, |editor, cx| {
                        editor.marks = marks;
                        cx.notify();
                    });
                }
            }
            Tag::Message => {
                self.studio.writing = false;
                self.studio.message.update(cx, |input, cx| input.set_text(s(&body, "message"), cx));
            }
            Tag::Git(op) => {
                self.studio.busy = None;
                if op == "commit" {
                    self.studio.message.update(cx, |input, cx| input.set_text("", cx));
                }
                if op == "undo-commit" {
                    self.studio.message.update(cx, |input, cx| input.set_text(s(&body, "message"), cx));
                }
                if op == "branch" {
                    self.studio.branch.update(cx, |input, cx| input.set_text("", cx));
                }
                if op == "publish" || op == "push" {
                    self.studio.github = None;
                }
                self.studio.sides = None;
                if op == "copy" {
                    // The new agent, ready for its first message.
                    self.open_session(s(&body, "session").to_string());
                    self.send_cmd(Cmd::Sessions);
                    self.load_git();
                    self.toast("This agent works in its own copy. Your files stay as they are until you bring its changes in.", Tone::Ok);
                    return;
                }
                if op == "copy-discard" {
                    self.new_session(window, cx);
                    self.send_cmd(Cmd::Sessions);
                }
                match body["undo"].as_str() {
                    Some(id) => self.toast_undo(s(&body, "done").to_string(), Undo::Files(id.to_string())),
                    None => self.toast(s(&body, "done").to_string(), Tone::Ok),
                }
                if let Some(warning) = body["warning"].as_str() {
                    self.toast(warning.to_string(), Tone::Danger);
                }
                self.load_git();
                // Switching, pulling or discarding changes files under the open tabs.
                self.check_files(cx);
                self.reload_tree();
            }
            Tag::Search => {
                self.studio.searching = false;
                self.studio.found = Some(body);
            }
            Tag::Files => {
                if let Some(id) = body["undo"].as_str() {
                    self.toast_undo(s(&body, "done").to_string(), Undo::Files(id.to_string()));
                } else if let Some(back) = body["restored"].as_array() {
                    let left = body["skipped"].as_array().map_or(0, Vec::len);
                    let tail = if left > 0 { format!(". {left} changed since and were left alone") } else { String::new() };
                    self.toast(format!("Restored {} files{tail}", back.len()), if left > 0 { Tone::Danger } else { Tone::Ok });
                }
                self.check_files(cx);
                self.reload_tree();
                self.git_changed();
                if self.studio.found.as_ref().is_some_and(|found| found["places"].as_bool() == Some(true)) {
                    self.studio.found = None;
                } else if self.studio.found.is_some() {
                    self.search(cx);
                }
            }
            Tag::Map => self.map_answer(body, cx),
            Tag::Tasks => self.studio.tasks = crate::build_view::read_tasks(&body),
            Tag::Build | Tag::BuildState => self.build_answer(&body),
            Tag::Installed => {
                self.studio.installed = body["extensions"].as_array().cloned();
                self.studio.snippets.clear();
                self.load_marks();
            }
            Tag::Found | Tag::ToolsFound => self.studio.ext_found = Some(body),
            Tag::Languages => self.studio.tools = body["tools"].as_array().cloned(),
            Tag::Packs => self.studio.packs = body["packs"].as_array().cloned(),
            Tag::PackLook => {
                if let Some((_, answer)) = &mut self.studio.look {
                    *answer = Some(Ok(body));
                }
            }
            Tag::Pack(said) => {
                self.studio.ext_busy = None;
                self.studio.look = None;
                self.toast(said, Tone::Ok);
                self.load_installed();
                // New skills and commands show up in the "/" list at once.
                self.send_cmd(Cmd::Skills { root: self.project_root.clone() });
                self.send_cmd(Cmd::Commands { root: self.project_root.clone() });
            }
            Tag::PacksChecked => {
                self.studio.checking = false;
                let failed = body["failed"].as_array().map_or(0, Vec::len);
                self.studio.packs = body["packs"].as_array().cloned();
                let fresh = self.studio.packs.iter().flatten().filter(|pack| crate::market_view::newer(pack)).count();
                match (failed, fresh) {
                    (0, 0) => self.toast("Everything from GitHub is up to date", Tone::Ok),
                    (0, fresh) => self.toast(format!("{fresh} {} a newer version", if fresh == 1 { "extension has" } else { "extensions have" }), Tone::Info),
                    (failed, _) => self.toast(format!("{failed} could not be checked. GitHub may be busy: try again later."), Tone::Danger),
                }
            }
            Tag::Always => self.studio.always = body["alwaysSkills"].as_array().into_iter().flatten().filter_map(Value::as_str).map(str::to_string).collect(),
            Tag::Extension => {
                self.studio.ext_busy = None;
                self.load_installed();
                if self.studio.shelf == Shelf::Tools {
                    self.toast("Added to Settings, Tools. It is off until you turn it on there.", Tone::Ok);
                    self.reload("tools");
                }
            }
            Tag::Theme(id) => match theme::from_palette(&body) {
                Some((colours, dark)) => {
                    self.custom = Some(colours);
                    self.skin = if dark { Skin::Hermes } else { Skin::Sky };
                    self.prefs.theme = id;
                    self.save_prefs();
                    self.apply_skin(cx);
                }
                None => self.toast("That theme has colours this app cannot read.", Tone::Danger),
            },
            Tag::Snippets(lang) => {
                let list = body["snippets"].as_array().into_iter().flatten().map(|row| Snippet {
                    prefix: s(row, "prefix").into(),
                    body: s(row, "body").into(),
                    about: if s(row, "about").is_empty() { s(row, "name").into() } else { s(row, "about").into() },
                });
                let list: Vec<Snippet> = list.collect();
                for tab in &self.space.tabs {
                    if tab.read(cx).lang.name == lang {
                        tab.update(cx, |editor, _| editor.snippets = list.clone());
                    }
                }
                self.studio.snippets.insert(lang, list);
            }
            Tag::Ghost { editor, edits } => {
                self.studio.thinking = false;
                self.studio.quiet = body["skipped"].as_str().map(str::to_string);
                if let Some(editor) = self.by_id(editor, cx) {
                    editor.update(cx, |editor, cx| editor.show_ghost(edits, s(&body, "text").to_string(), cx));
                }
            }
            Tag::Rewrite { no, editor, edits, range } => {
                // An answer to an earlier question, or to one that you cancelled.
                if no != self.studio.rewrite_no {
                    return;
                }
                self.studio.rewriting = false;
                if self.studio.asking.as_ref() != Some(&(editor, range.clone())) {
                    return;
                }
                self.studio.asking = None;
                let Some(editor) = self.by_id(editor, cx) else { return };
                if editor.read(cx).edits() != edits {
                    self.toast("You changed the file meanwhile, so the agent's version was not put in.", Tone::Info);
                    return;
                }
                editor.update(cx, |editor, cx| editor.propose(range, s(&body, "text"), cx));
                window.focus(&editor.focus_handle(cx), cx);
            }
        }
    }

    fn ide_failed(&mut self, tag: Tag, err: String) {
        match tag {
            Tag::Map => {
                self.map.loading = false;
                if self.map.ready {
                    self.toast(err, Tone::Danger);
                } else {
                    self.load_errors.insert("map", err);
                }
            }
            Tag::Stats(of) => self.stats_failed(&of, err),
            Tag::Build => {
                self.studio.build = None;
                self.toast(format!("That did not run: {err}"), Tone::Danger);
            }
            Tag::Status | Tag::Log | Tag::Branches | Tag::GitHub => self.studio.git_error = Some(err),
            // These run by themselves. A folder without Git or an old theme is no reason to interrupt.
            Tag::BuildState | Tag::Lines(_) | Tag::Snippets(_) | Tag::Tasks | Tag::Usage | Tag::Copies => {}
            Tag::Search => {
                self.studio.searching = false;
                self.studio.search_error = Some(err);
            }
            Tag::Found | Tag::ToolsFound | Tag::Installed => self.studio.ext_error = Some(err),
            Tag::Ghost { .. } => {
                self.studio.thinking = false;
                self.studio.quiet = Some(err);
            }
            Tag::Git(_) => {
                self.studio.busy = None;
                self.studio.git_error = Some(err);
                self.git_changed();
            }
            Tag::Message => {
                self.studio.writing = false;
                self.toast(err, Tone::Danger);
            }
            Tag::Rewrite { no, .. } if no != self.studio.rewrite_no => {}
            Tag::Rewrite { .. } => {
                self.studio.rewriting = false;
                self.toast(err, Tone::Danger);
            }
            Tag::PackLook => {
                if let Some((_, answer)) = &mut self.studio.look {
                    *answer = Some(Err(err));
                }
            }
            Tag::PacksChecked => {
                self.studio.checking = false;
                self.toast(err, Tone::Danger);
            }
            Tag::Always => {
                self.toast(format!("The setting was not saved: {err}"), Tone::Danger);
                self.load_installed();
            }
            Tag::Extension | Tag::Pack(_) => {
                self.studio.ext_busy = None;
                self.toast(err, Tone::Danger);
            }
            _ => self.toast(err, Tone::Danger),
        }
    }

    // ---------- the editor asks ----------

    pub(crate) fn editor_told(&mut self, editor: &Entity<Editor>, tell: &Tell, window: &mut Window, cx: &mut Context<Self>) {
        let (id, path, lang, edits) = {
            let state = editor.read(cx);
            (state.id, state.path.clone(), state.lang.name, state.edits())
        };
        match *tell {
            Tell::Edited => {}
            Tell::Focused => self.studio.on_right = self.studio.right == Some(id),
            Tell::Choices => {
                self.sync_server(editor, cx);
                let at = editor.read(cx).server_place(editor.read(cx).buffer.cursor());
                self.studio.hub.choices(lang, &path, at, id, edits);
            }
            Tell::Hover(at) => {
                let at = editor.read(cx).server_place(at);
                self.studio.hub.hover(lang, &path, at, id);
            }
            Tell::Definition(at) => {
                self.sync_server(editor, cx);
                let place = editor.read(cx).server_place(at);
                if !self.studio.hub.definition(lang, &path, place) {
                    self.explain_server(lang);
                }
            }
            Tell::References(at) => {
                self.sync_server(editor, cx);
                let place = editor.read(cx).server_place(at);
                if !self.studio.hub.references(lang, &path, place) {
                    self.explain_server(lang);
                }
            }
            Tell::Rename(at) => {
                self.sync_server(editor, cx);
                let word = editor.read(cx).buffer.word_at(at);
                if server_of(lang).is_none_or(|(name, _)| !self.studio.hub.running().contains(&name)) {
                    self.explain_server(lang);
                } else if !word.is_empty() {
                    let name = editor.read(cx).buffer.rope.slice(word).to_string();
                    self.studio.asking = None;
                    self.studio.naming = Some((id, at));
                    self.studio.ask.update(cx, |input, cx| input.set_text(&name, cx));
                    window.focus(&self.studio.ask.focus_handle(cx), cx);
                }
            }
            Tell::Format => {
                self.sync_server(editor, cx);
                let tab = self.prefs.tab_size as usize;
                let spaces = !editor.read(cx).buffer.unit().contains('\t');
                if !self.studio.hub.format(lang, &path, tab, spaces, id, edits) {
                    self.explain_server(lang);
                }
            }
            Tell::Rewrite => {
                let range = {
                    let buffer = &editor.read(cx).buffer;
                    if buffer.selection().is_empty() {
                        let line = buffer.place(buffer.cursor()).0;
                        buffer.at(line, 0)..buffer.at(line, usize::MAX)
                    } else {
                        buffer.selection()
                    }
                };
                self.studio.naming = None;
                self.studio.asking = Some((id, range));
                // What was asked before does not hold this one up.
                self.studio.rewriting = false;
                self.studio.rewrite_no += 1;
                self.studio.ask.update(cx, |input, cx| input.set_text("", cx));
                window.focus(&self.studio.ask.focus_handle(cx), cx);
            }
        }
        cx.notify();
    }

    /// Says why a language feature did nothing, and what would help.
    fn explain_server(&mut self, lang: &str) {
        let text = match server_of(lang) {
            None => format!("There is no language server for {lang} here yet."),
            Some(_) if !self.prefs.servers => "Language servers are off. Turn them on in Settings, Editor.".into(),
            Some(_) if self.trusted != Some(true) => "Trust this folder first. Language servers read and build its code.".into(),
            Some((name, _)) => match self.studio.hub.given_up.get(name) {
                Some(why) => format!("The {lang} language server is {why}. To install it: {}", lsp::hint(name)),
                None => format!("The {lang} language server is still starting, or does not do this."),
            },
        };
        self.toast(text, Tone::Info);
    }

    pub(crate) fn send_rewrite(&mut self, cx: &mut Context<Self>) {
        let Some((id, range)) = self.studio.asking.clone() else { return };
        let ask = self.studio.ask.read(cx).text().trim().to_string();
        let Some(editor) = self.by_id(id, cx).filter(|_| !ask.is_empty() && !self.studio.rewriting) else { return };
        let (edits, range, body) = {
            let state = editor.read(cx);
            let rope = &state.buffer.rope;
            // The text can be shorter than when this was asked.
            let end = range.end.min(rope.len_chars());
            let range = range.start.min(end)..end;
            let cut = |range: Range<usize>| rope.slice(range).to_string();
            let body = json!({
                "path": state.path, "language": state.lang.name, "ask": ask, "code": cut(range.clone()), "model": self.selected_model(),
                "before": cut(range.start.saturating_sub(4000)..range.start), "after": cut(range.end..(range.end + 2000).min(rope.len_chars())),
            });
            (state.edits(), range, body)
        };
        self.studio.asking = Some((id, range.clone()));
        self.studio.rewriting = true;
        self.studio.rewrite_no += 1;
        self.ide_post("rewrite", body, Tag::Rewrite { no: self.studio.rewrite_no, editor: id, edits, range });
    }

    /// Asks the language server for the new name everywhere. Files are saved first: the change is made on disk.
    pub(crate) fn send_rename(&mut self, cx: &mut Context<Self>) {
        let Some((id, at)) = self.studio.naming else { return };
        let name = self.studio.ask.read(cx).text().trim().to_string();
        let Some(editor) = self.by_id(id, cx).filter(|_| !name.is_empty()) else { return };
        let open: Vec<Entity<Editor>> = self.space.tabs.iter().filter(|tab| tab.read(cx).dirty()).cloned().collect();
        if !open.is_empty() {
            for tab in open {
                self.save(&tab, true, cx);
            }
            self.toast("Your open files are being saved first. Press Rename again.", Tone::Info);
            return;
        }
        self.sync_server(&editor, cx);
        let (lang, path, place) = (editor.read(cx).lang.name, editor.read(cx).path.clone(), editor.read(cx).server_place(at));
        self.studio.naming = None;
        if !self.studio.hub.rename(lang, &path, place, &name) {
            self.explain_server(lang);
        }
    }

    /// Lists places in the Search panel, like results of a search.
    fn show_places(&mut self, list: Vec<(String, usize)>, window: &mut Window, cx: &mut Context<Self>) {
        let mut files: std::collections::BTreeMap<String, Vec<usize>> = Default::default();
        for (path, line) in list {
            files.entry(self.inside(&path)).or_default().push(line);
        }
        files.retain(|path, _| !path.contains(':') && !path.starts_with('/'));
        let mut count = 0;
        let hits: Vec<Value> = files
            .into_iter()
            .take(200)
            .map(|(path, mut lines)| {
                lines.sort_unstable();
                lines.dedup();
                count += lines.len();
                let open = self.tab_of(&path, cx).map(|at| self.space.tabs[at].read(cx).buffer.rope.to_string());
                let text = open.or_else(|| std::fs::read_to_string(format!("{}/{path}", self.project_root)).ok()).unwrap_or_default();
                let rows: Vec<&str> = text.lines().collect();
                json!({ "path": path, "lines": lines.iter().map(|line| json!({ "line": line + 1, "text": rows.get(*line).copied().unwrap_or("").chars().take(300).collect::<String>(), "marks": [] })).collect::<Vec<_>>() })
            })
            .collect();
        self.studio.search_error = None;
        self.studio.found = Some(json!({ "hits": hits, "count": count, "cut": false, "places": true }));
        self.show_view(crate::docks::View::Search, window, cx);
    }

    fn sync_server(&mut self, editor: &Entity<Editor>, cx: &App) {
        let state = editor.read(cx);
        if !self.prefs.servers || self.trusted != Some(true) || server_of(state.lang.name).is_none() || self.studio.synced.get(&state.id) == Some(&state.edits()) {
            return;
        }
        self.studio.synced.insert(state.id, state.edits());
        self.studio.hub.sync(state.lang.name, &state.path, state.edits() + 1, state.buffer.rope.to_string());
    }

    pub(crate) fn editor_closed(&mut self, id: u64, lang: &str, path: &str) {
        self.studio.hub.close(lang, path);
        self.studio.synced.remove(&id);
        self.studio.seen.remove(&id);
        self.studio.problems.remove(path);
        if self.studio.right == Some(id) {
            self.studio.right = None;
            self.studio.on_right = false;
        }
        if self.studio.asking.as_ref().is_some_and(|(asked, _)| *asked == id) {
            self.studio.asking = None;
        }
        self.studio.naming = self.studio.naming.filter(|(asked, _)| *asked != id);
    }

    pub(crate) fn editor_saved(&mut self, lang: &str, path: &str) {
        self.studio.hub.saved(lang, path);
        self.git_changed();
    }

    // ---------- each frame ----------

    pub(crate) fn drain_studio(&mut self, window: &mut Window, cx: &mut Context<Self>) -> bool {
        let told = self.studio.hub.drain();
        let mut changed = !told.is_empty();
        for one in told {
            self.server_told(one, window, cx);
        }
        if !matches!(self.engine, Engine::Ready) {
            return changed;
        }
        if self.studio.git_stale {
            self.load_git();
        }
        if self.tab != Tab::Dev {
            return changed;
        }
        for editor in self.space.tabs.clone() {
            let (id, edits, dirty, lang, path) = {
                let state = editor.read(cx);
                (state.id, state.edits(), state.dirty(), state.lang.name, state.path.clone())
            };
            let seen = self.studio.seen.get(&id).copied();
            if seen.is_none() || seen.is_some_and(|(known, _)| known == u64::MAX) {
                // Just opened, or Git moved on.
                self.studio.seen.insert(id, (edits, Instant::now()));
                if self.trusted == Some(true) {
                    self.ide_get("git/lines", &[("path", &path)], Tag::Lines(id));
                }
                match self.studio.snippets.get(lang).cloned() {
                    Some(list) => editor.update(cx, |editor, _| editor.snippets = list),
                    None => {
                        self.studio.snippets.insert(lang.to_string(), Vec::new());
                        self.ide("GET", format!("/v1/extensions/snippets?language={}", part(lang)), Value::Null, Tag::Snippets(lang.to_string()));
                    }
                }
                self.sync_server(&editor, cx);
                continue;
            }
            let Some((known, since)) = seen else { continue };
            if known != edits {
                self.studio.seen.insert(id, (edits, Instant::now()));
                continue;
            }
            let still = since.elapsed();
            if still > Duration::from_millis(300) {
                self.sync_server(&editor, cx);
            }
            if self.prefs.auto_save && dirty && still > Duration::from_millis(1200) && editor.read(cx).saving.is_none() && editor.read(cx).newer.is_none() && editor.read(cx).read_only.is_none() {
                // Counts as seen again, so a save that fails is not tried thirty times a second.
                self.studio.seen.insert(id, (edits, Instant::now() + Duration::from_secs(20)));
                self.save(&editor, true, cx);
                changed = true;
            }
        }
        if let Some(editor) = self.editor().cloned() {
            editor.update(cx, |editor, cx| editor.rested(cx));
            changed |= self.follow_review(cx);
            self.ask_ghost(&editor, window, cx);
        }
        changed
    }

    fn ask_ghost(&mut self, editor: &Entity<Editor>, window: &Window, cx: &mut Context<Self>) {
        let state = editor.read(cx);
        let now = (state.id, state.edits());
        let still = self.studio.seen.get(&state.id).is_some_and(|(_, since)| since.elapsed() > Duration::from_millis(280));
        // Edit 0 is the file as it opened: suggestions start with your typing.
        if !self.prefs.suggest || self.studio.thinking || self.studio.asked == now || now.1 == 0 || !still || !editor.focus_handle(cx).is_focused(window) {
            return;
        }
        self.studio.asked = now;
        let Some((before, after)) = state.wants_ghost() else { return };
        let body = json!({ "path": state.path, "language": state.lang.name, "before": before, "after": after, "model": self.suggest_model() });
        self.studio.thinking = true;
        self.ide_post("complete", body, Tag::Ghost { editor: now.0, edits: now.1 });
    }

    fn server_told(&mut self, told: Told, window: &mut Window, cx: &mut Context<Self>) {
        match told {
            Told::Problems { path, list } => {
                let path = self.inside(&path);
                if let Some(at) = self.tab_of(&path, cx) {
                    self.space.tabs[at].update(cx, |editor, cx| {
                        editor.problems = list.clone();
                        cx.notify();
                    });
                }
                if list.is_empty() {
                    self.studio.problems.remove(&path);
                } else {
                    self.studio.problems.insert(path, list);
                }
            }
            Told::Choices { editor, edits, list } => {
                if let Some(editor) = self.by_id(editor, cx) {
                    editor.update(cx, |editor, cx| editor.add_choices(edits, list, cx));
                }
            }
            Told::Hover { editor, line, text } => {
                if let Some(editor) = self.by_id(editor, cx) {
                    editor.update(cx, |editor, cx| editor.show_note(line, text, cx));
                }
            }
            Told::Place { path, line } => {
                let inside = self.inside(&path);
                if inside.contains(':') || inside.starts_with('/') {
                    self.toast(format!("It is defined outside this folder, in {path}"), Tone::Info);
                } else {
                    self.open_file_at(inside, Some(line + 1), cx);
                    self.focus_main(window, cx);
                }
            }
            Told::NoPlace => self.toast("The language server knows no definition for this.", Tone::Info),
            Told::References(list) if list.is_empty() => self.toast("The language server knows no other use of this.", Tone::Info),
            Told::References(list) => self.show_places(list, window, cx),
            Told::Rename(files) => {
                let files: Vec<Value> = files.into_iter().filter(|(_, edits)| !edits.is_empty()).map(|(path, edits)| json!({ "path": self.inside(&path), "edits": edits })).collect();
                if files.is_empty() {
                    self.toast("The language server cannot rename this.", Tone::Info);
                } else {
                    self.ide_post("file/edits", json!({ "files": files, "done": "Renamed" }), Tag::Files);
                }
            }
            Told::Edits { editor, edits, list } => {
                let Some(editor) = self.by_id(editor, cx) else { return };
                if editor.read(cx).edits() == edits && !list.is_empty() {
                    editor.update(cx, |editor, cx| editor.server_edits(list, cx));
                }
            }
            Told::Stopped { server } => self.toast(format!("The {server} language server stopped. Reopen the folder to start it again."), Tone::Danger),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{outline, part};

    #[test]
    fn finds_definitions_in_several_languages() {
        let text = "pub(crate) fn a(x: u8) {\n    let f = 1;\n    async fn b() {}\nexport default class C extends D {\n  def e(self):\n# Title\n#[test]\n// fn no\ntype F = {\nimpl X for Y {\nfunction\n";
        let found: Vec<(usize, usize, String)> = outline(text.lines().map(str::to_string));
        let names: Vec<&str> = found.iter().map(|(_, _, name)| name.as_str()).collect();
        assert_eq!(names, ["pub(crate) fn a(x: u8)", "async fn b()", "export default class C extends D", "def e(self)", "Title", "type F", "impl X for Y"]);
        assert_eq!((found[1].0, found[1].1), (2, 1));
        assert_eq!(part("a b/é&"), "a%20b%2F%C3%A9%26");
    }
}
