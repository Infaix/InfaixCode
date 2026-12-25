//! The agent's steps in plain words, and several in a row as one line.
use super::*;

/// What a tool does: while it runs, when done, and what several of them are called.
const WORDS: [(&[&str], &str, &str, &str); 11] = [
    (&["read"], "Reading", "Read", "read"),
    (&["write"], "Writing", "Wrote", "wrote"),
    (&["edit", "multi_edit", "notebook_edit"], "Editing", "Edited", "edited"),
    (&["ls"], "Listing", "Listed", "listed"),
    (&["glob"], "Looking for files", "Looked for files", "searched"),
    (&["grep"], "Searching for", "Searched for", "searched"),
    (&["bash", "background_command"], "Running", "Ran", "ran"),
    (&["web_fetch"], "Reading the page", "Read the page", "read"),
    (&["web_search"], "Searching the web for", "Searched the web for", "searched"),
    (&["task"], "Asking a subagent to", "Asked a subagent to", "asked"),
    (&["todo_write"], "Updating the plan", "Updated the plan", "planned"),
];

fn words(tool: &str) -> Option<&'static (&'static [&'static str], &'static str, &'static str, &'static str)> {
    WORDS.iter().find(|(names, ..)| names.contains(&tool))
}

/// "Read" and "src/main.rs". A tool from elsewhere keeps its name.
pub(crate) fn say(title: &str, ok: Option<bool>) -> (String, String) {
    let (tool, target) = title.split_once("  ").unwrap_or((title, ""));
    match words(tool) {
        Some((_, now, done, _)) => ((if ok.is_none() { *now } else { *done }).to_string(), target.to_string()),
        None => (format!("{} {tool}", if ok.is_none() { "Using" } else { "Used" }), target.to_string()),
    }
}

/// "Read 3 files, ran 1 command"
pub(crate) fn sum_up(lines: &[Line]) -> String {
    let mut groups: Vec<(&str, usize)> = Vec::new();
    for line in lines {
        let tool = line.title.split_once("  ").map_or(line.title.as_str(), |(tool, _)| tool);
        let kind = words(tool).map_or("used", |(_, _, _, kind)| kind);
        match groups.iter_mut().find(|(known, _)| *known == kind) {
            Some((_, count)) => *count += 1,
            None => groups.push((kind, 1)),
        }
    }
    let parts = groups.into_iter().map(|(kind, count)| {
        let many = |one: &str, more: &str| format!("{kind} {count} {}", if count == 1 { one } else { more });
        match kind {
            "read" | "wrote" | "edited" => many("file", "files"),
            "listed" => many("folder", "folders"),
            "ran" => many("command", "commands"),
            "searched" => if count == 1 { "searched once".into() } else { format!("searched {count} times") },
            "asked" => many("subagent", "subagents"),
            "planned" => "updated the plan".into(),
            _ => many("other tool", "other tools"),
        }
    });
    let text = parts.collect::<Vec<_>>().join(", ");
    text.chars().next().map(|first| first.to_uppercase().collect::<String>() + &text[first.len_utf8()..]).unwrap_or_default()
}

/// Where rows of finished steps begin and end. Steps still going on, and single ones, stand by themselves.
pub(crate) fn runs(lines: &[Line], busy: bool) -> Vec<std::ops::Range<usize>> {
    let mut out = Vec::new();
    let mut at = 0;
    while at < lines.len() {
        let end = lines[at..].iter().position(|line| line.who != Who::Tool || line.ok.is_none()).map_or(lines.len(), |n| at + n);
        if end - at > 1 && !(busy && end == lines.len()) {
            out.push(at..end);
        }
        at = end.max(at) + 1;
    }
    out
}

/// The question above a request, in the words of what it does.
pub(crate) fn ask_title(tool: &str) -> String {
    match tool {
        "bash" | "background_command" => "Run this command?".into(),
        "write" | "edit" | "multi_edit" | "notebook_edit" => "Change this file?".into(),
        "web_fetch" => "Open this web page?".into(),
        "web_search" => "Search the web for this?".into(),
        "read" | "ls" | "glob" | "grep" => "Let the agent read this?".into(),
        other => format!("Let the agent use {other}?"),
    }
}

/// Enough digits to be true, and no more: a cost too small to show is not nothing.
pub(crate) fn money(dollars: f64) -> String {
    match dollars {
        d if d <= 0. => "$0.00".into(),
        d if d < 0.01 => "under $0.01".into(),
        d => format!("${d:.2}"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn step(title: &str, ok: Option<bool>) -> Line {
        Line { id: 0, who: Who::Tool, text: String::new(), title: title.into(), call: String::new(), ok, blocks: None }
    }
    fn answer() -> Line {
        Line { who: Who::Agent, ..step("", None) }
    }

    #[test]
    fn steps_read_like_sentences() {
        assert_eq!(say("read  src/a.rs", Some(true)), ("Read".into(), "src/a.rs".into()));
        assert_eq!(say("bash  npm test", None), ("Running".into(), "npm test".into()));
        assert_eq!(say("mcp_play_click  #ok", Some(true)).0, "Used mcp_play_click");
        assert_eq!(sum_up(&[step("read  a", Some(true)), step("read  b", Some(true)), step("bash  x", Some(false))]), "Read 2 files, ran 1 command");
        assert_eq!(sum_up(&[step("grep  a", Some(true)), step("glob  b", Some(true))]), "Searched 2 times");
    }

    #[test]
    fn only_finished_steps_fold_together() {
        let lines = [step("read  a", Some(true)), step("read  b", Some(true)), answer(), step("ls", Some(true)), answer(), step("ls", Some(true)), step("ls", Some(true)), step("bash  x", None)];
        assert_eq!(runs(&lines, true), [0..2, 5..7]);
        assert!(runs(&lines[..2], true).is_empty(), "the row at the end is still growing");
        assert_eq!(runs(&lines[..2], false), [0..2]);
        assert!(runs(&[], false).is_empty());
    }

    #[test]
    fn small_costs_are_not_shown_as_nothing() {
        assert_eq!([money(0.), money(0.004), money(1.239)], ["$0.00", "under $0.01", "$1.24"]);
    }
}
