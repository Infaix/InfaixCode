//! What the agent remembers for a folder, and the background commands of a chat. The engine answers with JSON; this file
//! reads it, turns it into list rows and command words, and never trusts a field to be there. Every text from the engine
//! goes through `clean`, because a note can hold control characters. tui.rs queues the calls and shows the results.
use crate::http::Client;
use crate::models::encode;
use crate::picker::Row;
use crate::tui::clean;
use serde_json::{json, Value};

/// Caps on what is read, so a large or damaged answer cannot fill the screen or the memory.
const MAX_NOTES: usize = 100;
const MAX_WAITING: usize = 20;
const MAX_DRAFTS: usize = 10;
const MAX_JOBS: usize = 30;
const MAX_TEXT: usize = 400;

/// The line shown when the agent proposes something new. Quiet on purpose: it does not open anything.
pub const WANTS_MEMORY: &str = "The agent wants to remember something. See it with /memory";
pub const NO_MEMORY: &str = "Nothing is remembered for this folder yet. /memory add <text> saves a note, and the agent may suggest some.";
pub const NO_JOBS: &str = "No background commands run in this chat. The agent starts one when it needs a server or a watcher running.";
pub const MEMORY_USAGE: &str = "usage: /memory, or /memory add <text>. Pick a row to change it.";
pub const JOBS_USAGE: &str = "usage: /jobs, or /jobs stop <id>. Pick a running command to stop it.";

/// One item of the engine's lists: a saved note, a proposed note, or a skill that waits for a yes.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Item {
    pub id: String,
    pub text: String,
    /// What the list shows after the text: a skill's description, or who suggested it.
    pub about: String,
    /// Everything the agent will follow once you say yes: the whole note, or the whole text of a skill.
    pub full: String,
    /// The id of the saved note that this one takes the place of.
    pub replaces: String,
    /// A skill of this name is there already, and a yes writes over it.
    pub renews: bool,
}

/// What `GET /v1/learn` holds for one folder.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Memory {
    pub kept: Vec<Item>,
    pub waiting: Vec<Item>,
    pub drafts: Vec<Item>,
}

/// One background command of a chat, as `GET /v1/sessions/<id>/jobs` lists it.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Job {
    pub id: String,
    pub command: String,
    pub running: bool,
    /// How it ended, such as "exit 0", when it did not run any more.
    pub exit: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum MemoryCmd {
    List,
    Add(String),
    /// A proposed note: keep it or not.
    Decide(String),
    /// A proposed skill: save it or not.
    Draft(String),
    Forget(String),
    Usage,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum JobsCmd {
    List,
    Stop(String),
    Usage,
}

/// Reads the answer of `GET /v1/learn`. A missing or wrong field gives an empty list, never an error.
pub fn read_memory(value: &Value) -> Memory {
    Memory {
        kept: items(&value["kept"], MAX_NOTES, &["text"], "", |_| String::new()),
        waiting: items(&value["waiting"], MAX_WAITING, &["text"], "", |_| "The agent suggests this. Your answer decides.".into()),
        drafts: items(&value["drafts"], MAX_DRAFTS, &["name"], "description", |_| "A skill the agent wrote. Your answer decides.".into()),
    }
}

/// Keeps the rows that have an id and the text they need. `text_key` names the field that becomes the text.
fn items(value: &Value, max: usize, text_keys: &[&str], about_key: &str, default_about: impl Fn(&Value) -> String) -> Vec<Item> {
    let Some(rows) = value.as_array() else { return Vec::new() };
    rows.iter()
        .filter_map(|row| {
            let id = row["id"].as_str().filter(|id| valid_id(id))?;
            let text = text_keys.iter().find_map(|key| row[*key].as_str()).map(|text| clean(text.trim())).unwrap_or_default();
            if text.trim().is_empty() {
                return None;
            }
            let about = match row[about_key].as_str() {
                Some(about) if !about_key.is_empty() => clean(about.trim()),
                _ => default_about(row),
            };
            let body = row["body"].as_str().map(|body| body.lines().map(clean).collect::<Vec<_>>().join("\n"));
            Some(Item { id: id.to_string(), full: body.unwrap_or_else(|| text.clone()), text: clip(&text), about: clip(&about), renews: row["replaces"] == true, replaces: row["replaces"].as_str().filter(|id| valid_id(id)).unwrap_or("").to_string() })
        })
        .take(max)
        .collect()
}

/// Reads the answer of `GET /v1/sessions/<id>/jobs`.
pub fn read_jobs(value: &Value) -> Vec<Job> {
    let Some(rows) = value["jobs"].as_array() else { return Vec::new() };
    rows.iter()
        .filter_map(|row| {
            let id = row["id"].as_str().filter(|id| valid_id(id))?;
            Some(Job {
                id: id.to_string(),
                command: clip(&clean(row["command"].as_str().unwrap_or("").trim())),
                running: row["running"].as_bool().unwrap_or(false),
                exit: clean(row["exit"].as_str().unwrap_or("")),
            })
        })
        .take(MAX_JOBS)
        .collect()
}

/// Cuts a text to what a row can show, on a character boundary.
fn clip(text: &str) -> String {
    text.chars().take(MAX_TEXT).collect()
}

/// Ids are short and plain: letters, digits, dashes and underscores. Anything else is refused before it is sent.
pub fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 64 && id.chars().all(|ch| ch.is_ascii_alphanumeric() || ch == '-' || ch == '_')
}

/// The rows of `/memory`. Each row says what choosing it does: a command the chat then runs.
pub fn memory_rows(memory: &Memory) -> Vec<Row> {
    let row = |value: String, label: &str, about: &str, group: &str| Row { value, label: label.into(), about: about.into(), group: group.into(), ..Default::default() };
    let mut rows: Vec<Row> = Vec::new();
    rows.extend(memory.waiting.iter().map(|item| row(format!("/memory decide {}", item.id), &item.text, &item.about, "Waiting for your answer")));
    rows.extend(memory.drafts.iter().map(|item| row(format!("/memory draft {}", item.id), &item.text, &item.about, "Waiting for your answer")));
    rows.extend(memory.kept.iter().map(|item| row(format!("/memory forget {}", item.id), &item.text, "Choose to forget it", "Remembered")));
    rows
}

/// The rows of `/jobs`. A running command stops when it is chosen; a finished one only shows how it ended.
pub fn job_rows(jobs: &[Job]) -> Vec<Row> {
    jobs.iter()
        .map(|job| {
            if job.running {
                Row { value: format!("/jobs stop {}", job.id), label: job.command.clone(), about: "running. Choose to stop it".into(), group: "Running".into(), ..Default::default() }
            } else {
                let exit = if job.exit.is_empty() { "ended".to_string() } else { format!("ended: {}", job.exit) };
                Row { value: String::new(), label: job.command.clone(), about: exit, group: "Finished".into(), ..Default::default() }
            }
        })
        .collect()
}

/// True when a suggestion id is in `now` but was not in `before`. The line about it shows once.
pub fn any_new(now: &[String], before: &[String]) -> bool {
    now.iter().any(|id| !before.contains(id))
}

/// The ids of everything that waits for an answer, notes and skills alike.
pub fn waiting_ids(memory: &Memory) -> Vec<String> {
    memory.waiting.iter().chain(memory.drafts.iter()).map(|item| item.id.clone()).collect()
}

/// Reads what `/memory` after the words means. Words the command does not know are a usage line.
pub fn parse_memory(rest: &str) -> MemoryCmd {
    let rest = rest.trim();
    if rest.is_empty() {
        return MemoryCmd::List;
    }
    let (word, tail) = rest.split_once(char::is_whitespace).unwrap_or((rest, ""));
    let tail = tail.trim();
    match word {
        "add" if !tail.is_empty() => MemoryCmd::Add(tail.to_string()),
        "decide" if valid_id(tail) => MemoryCmd::Decide(tail.to_string()),
        "draft" if valid_id(tail) => MemoryCmd::Draft(tail.to_string()),
        "forget" if valid_id(tail) => MemoryCmd::Forget(tail.to_string()),
        _ => MemoryCmd::Usage,
    }
}

/// Reads what `/jobs` after the words means.
pub fn parse_jobs(rest: &str) -> JobsCmd {
    let rest = rest.trim();
    if rest.is_empty() {
        return JobsCmd::List;
    }
    match rest.split_once(char::is_whitespace) {
        Some(("stop", id)) if valid_id(id.trim()) => JobsCmd::Stop(id.trim().to_string()),
        _ => JobsCmd::Usage,
    }
}

/// All of a suggestion, shown above the question about it. Nobody can say yes to what they have not seen.
pub fn suggestion_text(memory: &Memory, id: &str, skill: bool) -> Option<String> {
    let item = if skill { &memory.drafts } else { &memory.waiting }.iter().find(|item| item.id == id)?;
    let mut text = if skill { format!("The skill {}: {}\n\n{}", item.text, item.about, item.full) } else { format!("The agent wants to remember:\n\n{}", item.full) };
    if let Some(old) = memory.kept.iter().find(|old| !item.replaces.is_empty() && old.id == item.replaces) {
        text += &format!("\n\nIt takes the place of this note:\n\n{}", old.full);
    }
    if item.renews {
        text += "\n\nYou have a skill of this name already. Saving this one replaces it.";
    }
    Some(text)
}

/// The question for a proposed note or skill: the rows that answer it. The first one is "Not now".
pub fn suggestion_rows(item: &Item, skill: bool) -> Vec<Row> {
    let (keep, drop) = if skill { ("save-skill", "drop-skill") } else { ("keep", "refuse") };
    let row = |value: String, label: &str, about: &str| Row { value, label: label.into(), about: about.into(), ..Default::default() };
    vec![
        row(String::new(), "Not now", "Nothing changes"),
        row(format!("memory {keep} {}", item.id), if skill { "Save the skill" } else { "Keep it" }, "The agent uses it from now on"),
        row(format!("memory {drop} {}", item.id), if skill { "Do not save it" } else { "Do not keep it" }, "The agent will not suggest it again"),
    ]
}

/// Engine calls behind the commands. Each one returns the lines to show; errors are cleaned here too.
pub fn fetch_memory(client: &Client, root: &str) -> Result<Memory, String> {
    client.get(&format!("/v1/learn?root={}", encode(root))).map(|value| read_memory(&value))
}

pub fn fetch_jobs(client: &Client, session: &str) -> Result<Vec<Job>, String> {
    client.get(&format!("/v1/sessions/{}/jobs", encode(session))).map(|value| read_jobs(&value))
}

/// Saves a note the user wrote. The engine checks the text and says why it refuses one.
pub fn add_note(client: &Client, root: &str, text: &str) -> Result<Vec<String>, String> {
    client.post("/v1/learn/note", json!({ "root": root, "text": text })).map(|_| vec!["Saved the note. /memory lists it.".to_string()])
}

/// Answers a proposed note or skill, or forgets a saved note. `verb` is what the confirm row named.
pub fn decide(client: &Client, root: &str, verb: &str, id: &str) -> Result<Vec<String>, String> {
    let (path, body, said) = match verb {
        "keep" => ("/v1/learn/decide", json!({ "root": root, "id": id, "keep": true }), "Kept. The agent uses it from now on."),
        "refuse" => ("/v1/learn/decide", json!({ "root": root, "id": id, "keep": false }), "Noted. The agent will not suggest it again."),
        "forget" => ("/v1/learn/forget", json!({ "root": root, "id": id }), "Forgot the note."),
        "save-skill" => ("/v1/learn/draft", json!({ "id": id, "keep": true }), "Saved the skill. /skills lists it."),
        "drop-skill" => ("/v1/learn/draft", json!({ "id": id, "keep": false }), "Dropped the skill. It is not suggested again."),
        _ => return Err("Nothing was changed: unknown answer".into()),
    };
    client.post(path, body).map(|_| vec![said.to_string()])
}

/// Stops a background command of the chat and returns what the engine says.
pub fn stop_job(client: &Client, session: &str, id: &str) -> Result<Vec<String>, String> {
    let answer = client.post(&format!("/v1/sessions/{}/jobs/{}/stop", encode(session), encode(id)), json!({}))?;
    let output = clean(answer["output"].as_str().unwrap_or("Stopped"));
    Ok(vec![output])
}

#[cfg(test)]
mod tests {
    use super::*;

    fn learn() -> Value {
        json!({
            "kept": [{"id": "n1", "text": "Tests run with npm test", "at": "2026-12-26T10:00:00Z"}],
            "waiting": [{"id": "n2", "text": "Use pnpm here", "at": "2026-12-26T11:00:00Z", "replaces": "n1"}],
            "drafts": [{"id": "01JZ", "name": "release-notes", "description": "Writes release notes from commits", "body": "long body"}],
            "used": 30,
            "limit": 3000
        })
    }

    #[test]
    fn reads_every_list_of_the_answer() {
        let memory = read_memory(&learn());
        assert_eq!(memory.kept, [Item { id: "n1".into(), text: "Tests run with npm test".into(), full: "Tests run with npm test".into(), ..Default::default() }]);
        assert_eq!(memory.waiting[0].id, "n2");
        assert_eq!(memory.waiting[0].about, "The agent suggests this. Your answer decides.");
        assert_eq!(memory.drafts, [Item { id: "01JZ".into(), text: "release-notes".into(), about: "Writes release notes from commits".into(), full: "long body".into(), ..Default::default() }]);
    }

    #[test]
    fn missing_or_wrong_fields_give_empty_lists() {
        assert_eq!(read_memory(&Value::Null), Memory::default());
        assert_eq!(read_memory(&json!({"kept": "nope", "waiting": 3, "drafts": {}})), Memory::default());
        let memory = read_memory(&json!({
            "kept": [{"text": "no id"}, {"id": "n3"}, {"id": "bad id!", "text": "x"}, {"id": "n4", "text": "  "}, 7, {"id": "n5", "text": 9}],
            "waiting": [{"id": "n6", "text": "kept"}],
            "drafts": [{"id": "d1", "name": "tidy"}]
        }));
        assert!(memory.kept.is_empty());
        assert_eq!(memory.waiting, [Item { id: "n6".into(), text: "kept".into(), about: "The agent suggests this. Your answer decides.".into(), full: "kept".into(), ..Default::default() }]);
        assert_eq!(memory.drafts[0].about, "A skill the agent wrote. Your answer decides.", "a skill without a description still shows");
    }

    #[test]
    fn caps_the_number_and_size_of_what_is_read() {
        let rows: Vec<Value> = (0..500).map(|n| json!({"id": format!("n{n}"), "text": "x".repeat(900)})).collect();
        let memory = read_memory(&json!({ "kept": rows }));
        assert_eq!(memory.kept.len(), MAX_NOTES);
        assert_eq!(memory.kept[0].text.chars().count(), MAX_TEXT);
    }

    #[test]
    fn control_characters_from_the_engine_are_cleaned() {
        let memory = read_memory(&json!({ "kept": [{"id": "n1", "text": "fine\u{1b}[2J\u{7}\nnext"}] }));
        assert_eq!(memory.kept[0].text, "fine [2J  next");
        let jobs = read_jobs(&json!({"jobs": [{"id": "cmd_1", "command": "npm run\u{1b}]0;x\u{7} dev", "running": true}]}));
        assert!(!jobs[0].command.chars().any(|ch| ch.is_control()));
    }

    #[test]
    fn reads_jobs_with_missing_fields() {
        assert!(read_jobs(&json!({})).is_empty());
        let jobs = read_jobs(&json!({"jobs": [{"id": "cmd_1", "command": "npm run dev", "running": true}, {"id": "cmd_2"}, {"command": "no id"}]}));
        assert_eq!(jobs, [Job { id: "cmd_1".into(), command: "npm run dev".into(), running: true, exit: String::new() }, Job { id: "cmd_2".into(), command: String::new(), running: false, exit: String::new() }]);
    }

    #[test]
    fn list_texts_say_what_choosing_does() {
        let rows = memory_rows(&read_memory(&learn()));
        assert_eq!(rows.len(), 3);
        assert_eq!((rows[0].value.as_str(), rows[0].group.as_str()), ("/memory decide n2", "Waiting for your answer"));
        assert_eq!(rows[1].value, "/memory draft 01JZ");
        assert_eq!((rows[2].value.as_str(), rows[2].group.as_str()), ("/memory forget n1", "Remembered"));
        assert!(memory_rows(&Memory::default()).is_empty());

        let jobs = job_rows(&[
            Job { id: "cmd_1".into(), command: "npm run dev".into(), running: true, exit: String::new() },
            Job { id: "cmd_2".into(), command: "npm test".into(), running: false, exit: "exit 1".into() },
        ]);
        assert_eq!((jobs[0].value.as_str(), jobs[0].group.as_str()), ("/jobs stop cmd_1", "Running"));
        assert_eq!(jobs[0].about, "running. Choose to stop it");
        assert_eq!(jobs[1].value, "", "a finished command has nothing to choose");
        assert_eq!(jobs[1].about, "ended: exit 1");
        assert!(NO_MEMORY.contains("/memory add"), "the empty list says what to do");
        assert!(NO_JOBS.contains("background"));
    }

    #[test]
    fn suggestion_question_has_a_safe_first_answer() {
        let item = Item { id: "n2".into(), text: "Use pnpm".into(), ..Default::default() };
        let rows = suggestion_rows(&item, false);
        assert_eq!(rows[0].label, "Not now");
        assert_eq!(rows[0].value, "");
        assert_eq!(rows[1].value, "memory keep n2");
        assert_eq!(rows[2].value, "memory refuse n2");
        assert_eq!(suggestion_rows(&item, true)[1].value, "memory save-skill n2");
    }

    #[test]
    fn new_suggestions_are_the_ones_not_seen_before() {
        let before = vec!["n2".to_string()];
        assert!(!any_new(&before, &before));
        assert!(any_new(&["n2".to_string(), "n3".to_string()], &before));
        assert!(!any_new(&[], &before));
        assert_eq!(waiting_ids(&read_memory(&learn())), ["n2", "01JZ"]);
    }

    #[test]
    fn parses_memory_commands() {
        assert_eq!(parse_memory(""), MemoryCmd::List);
        assert_eq!(parse_memory("  "), MemoryCmd::List);
        assert_eq!(parse_memory("add use pnpm here"), MemoryCmd::Add("use pnpm here".into()));
        assert_eq!(parse_memory("add"), MemoryCmd::Usage);
        assert_eq!(parse_memory("add   "), MemoryCmd::Usage);
        assert_eq!(parse_memory("decide n2"), MemoryCmd::Decide("n2".into()));
        assert_eq!(parse_memory("draft 01JZ"), MemoryCmd::Draft("01JZ".into()));
        assert_eq!(parse_memory("forget n1"), MemoryCmd::Forget("n1".into()));
        assert_eq!(parse_memory("forget"), MemoryCmd::Usage);
        assert_eq!(parse_memory("forget ../../x"), MemoryCmd::Usage);
        assert_eq!(parse_memory("delete n1"), MemoryCmd::Usage);
    }

    #[test]
    fn parses_jobs_commands() {
        assert_eq!(parse_jobs(""), JobsCmd::List);
        assert_eq!(parse_jobs("stop cmd_3"), JobsCmd::Stop("cmd_3".into()));
        assert_eq!(parse_jobs("stop"), JobsCmd::Usage);
        assert_eq!(parse_jobs("stop a b"), JobsCmd::Usage);
        assert_eq!(parse_jobs("kill cmd_3"), JobsCmd::Usage);
    }

    #[test]
    fn ids_are_plain_and_short() {
        assert!(valid_id("n12") && valid_id("cmd_3") && valid_id("01JZ-x"));
        assert!(!valid_id("") && !valid_id("a b") && !valid_id("a/b") && !valid_id(&"x".repeat(65)));
    }
}
