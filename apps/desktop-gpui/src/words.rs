//! Corrects what speech models get wrong: your own words, what you told the app to replace, and filler sounds.
use serde::{Deserialize, Serialize};

#[derive(Clone, Serialize, Deserialize, PartialEq, Debug, Default)]
pub struct Swap {
    pub heard: String,
    pub write: String,
}

/// Names that are said as one or more plain words. Only an exact match counts, spaces and capitals aside.
const NAMES: [&str; 30] = [
    "InfaixCode", "GitHub", "GitLab", "OpenRouter", "OpenCode", "OpenAI", "ChatGPT", "DeepSeek", "NVIDIA", "Ollama", "LM Studio", "VS Code", "JavaScript", "TypeScript", "PowerShell", "PostgreSQL", "SQLite", "MongoDB", "Kubernetes", "Node.js",
    "Next.js", "JSON", "YAML", "HTML", "CSS", "API", "UI", "UX", "CLI", "npm",
];

fn bare(word: &str) -> String {
    word.chars().filter(|c| c.is_alphanumeric()).flat_map(char::to_lowercase).collect()
}

/// The signs before and after a word: `(word),` gives "(" and "),".
fn edges(word: &str) -> (&str, &str) {
    let from = word.find(char::is_alphanumeric).unwrap_or(word.len());
    let to = word.char_indices().rev().find(|(_, c)| c.is_alphanumeric()).map_or(from, |(at, c)| at + c.len_utf8());
    (&word[..from], &word[to..])
}

/// One letter wrong, missing or too many.
fn close(a: &str, b: &str) -> bool {
    let (a, b): (Vec<char>, Vec<char>) = (a.chars().collect(), b.chars().collect());
    if a.len().abs_diff(b.len()) > 1 {
        return false;
    }
    let same = a.iter().zip(&b).take_while(|(x, y)| x == y).count();
    let tail = |skip_a: usize, skip_b: usize| a[(same + skip_a).min(a.len())..] == b[(same + skip_b).min(b.len())..];
    a == b || tail(1, 1) && a.len() == b.len() || tail(1, 0) && a.len() > b.len() || tail(0, 1) && b.len() > a.len()
}

/// Your words inside an address or a path: "main.infix.com" becomes "main.infaix.com", small letters stay small.
fn inside(word: &str, own: &[String]) -> String {
    if !word.trim_matches(|c: char| !c.is_alphanumeric()).contains(['.', '/', '@', '_', '-']) {
        return word.to_string();
    }
    word.split_inclusive(|c: char| !c.is_alphanumeric())
        .map(|part| {
            let (letters, sign) = part.split_at(edges(part).1.as_ptr() as usize - part.as_ptr() as usize);
            let here = bare(letters);
            match own.iter().find(|name| here.len() >= 5 && bare(name).len() >= 6 && close(&bare(name), &here)) {
                Some(name) if letters.starts_with(char::is_lowercase) => name.to_lowercase() + sign,
                Some(name) => name.clone() + sign,
                None => part.to_string(),
            }
        })
        .collect()
}

pub fn correct(text: &str, own: &[String], swaps: &[Swap], fillers: bool) -> String {
    let words: Vec<&str> = text.split_whitespace().collect();
    let swaps: Vec<(Vec<String>, &str)> = swaps.iter().map(|swap| (swap.heard.split_whitespace().map(bare).filter(|word| !word.is_empty()).collect::<Vec<_>>(), swap.write.trim())).filter(|(heard, _)| !heard.is_empty()).collect();
    let mut out: Vec<String> = Vec::new();
    let mut at = 0;
    'words: while at < words.len() {
        let mut put = |count: usize, write: &str| {
            let (before, after) = (edges(words[at]).0, edges(words[at + count - 1]).1);
            if !write.is_empty() {
                out.push(format!("{before}{write}{after}"));
            } else if let Some(last) = out.last_mut() {
                // Removed: the full stop after it still ends the sentence.
                if after.starts_with(['.', '?', '!']) && !last.ends_with(['.', '?', '!', ',']) {
                    last.push_str(after);
                }
            }
        };
        // What you asked for comes first, the longest match before the shorter ones.
        for count in (1..=6.min(words.len() - at)).rev() {
            let here: Vec<String> = words[at..at + count].iter().map(|word| bare(word)).collect();
            if let Some((_, write)) = swaps.iter().find(|(heard, _)| *heard == here) {
                put(count, write);
                at += count;
                continue 'words;
            }
        }
        for count in (1..=3.min(words.len() - at)).rev() {
            // "open. Router" is the end of a sentence, not a name.
            if words[at..at + count - 1].iter().any(|word| word.ends_with(['.', '?', '!', ','])) {
                continue;
            }
            let here: String = words[at..at + count].iter().map(|word| bare(word)).collect();
            let known = |name: &&str| bare(name) == here;
            // One letter off is enough for your own words, when they are long enough not to be another word.
            let mine = own.iter().map(String::as_str).find(known).or_else(|| own.iter().map(String::as_str).find(|name| count == 1 && here.len() >= 5 && bare(name).len() >= 6 && close(&bare(name), &here)));
            if let Some(name) = mine.or_else(|| NAMES.iter().copied().find(known)).filter(|_| !here.is_empty()) {
                put(count, name);
                at += count;
                continue 'words;
            }
        }
        if fillers && matches!(bare(words[at]).as_str(), "um" | "uh" | "uhm" | "umm" | "uhh" | "erm" | "hmm" | "äh" | "ähm" | "euh") {
            put(1, "");
        } else {
            out.push(inside(words[at], own));
        }
        at += 1;
    }
    let mut text = out.join(" ");
    // A sentence that lost its first word gets a new capital.
    if words.first().is_some_and(|word| word.starts_with(char::is_uppercase)) && !out.is_empty() && fillers && !text.starts_with(words[0]) && !own.iter().map(String::as_str).chain(NAMES).chain(swaps.iter().map(|(_, write)| *write)).any(|name| !name.is_empty() && text.starts_with(name)) {
        let first = text.chars().next().unwrap();
        text = first.to_uppercase().collect::<String>() + &text[first.len_utf8()..];
    }
    text
}

#[cfg(test)]
mod tests {
    use super::{Swap, close, correct};

    #[test]
    fn puts_right_what_models_get_wrong() {
        let own = ["Infaix".to_string(), "Cowork".into()];
        let swaps = [Swap { heard: "cohort".into(), write: "Cowork".into() }, Swap { heard: "slash login".into(), write: "/login".into() }];
        let fix = |text: &str| correct(text, &own, &swaps, true);
        assert_eq!(fix("Hook it up to Infix, then the open router models."), "Hook it up to Infaix, then the OpenRouter models.");
        assert_eq!(fix("Inside the chat and cohort. So"), "Inside the chat and Cowork. So");
        assert_eq!(fix("Open slash login, please"), "Open /login, please");
        assert_eq!(fix("Um, so we uh need the Nvidia (git hub) list"), "So we need the NVIDIA (GitHub) list");
        assert_eq!(fix("Leave it open. Router next"), "Leave it open. Router next", "two sentences are no name");
        assert_eq!(fix("the index of a prefix"), "the index of a prefix");
        assert_eq!(fix("Go to main.infix.com, or github.com/infix/x."), "Go to main.infaix.com, or github.com/infaix/x.");
        assert_eq!(fix("a well-known sign-up"), "a well-known sign-up");
        assert_eq!(correct("um yes", &[], &[], false), "um yes");
        assert_eq!(fix("   "), "");
    }

    #[test]
    fn one_letter_off_is_close() {
        for (a, b, near) in [("infix", "infaix", true), ("infaix", "infaix", true), ("infaux", "infaix", true), ("infaixx", "infaix", true), ("prefix", "infaix", false), ("affix", "infaix", false)] {
            assert_eq!(close(a, b), near, "{a} {b}");
        }
    }
}
