//! Profile and app preferences, kept in one JSON file next to the user's other InfaixCode data.
//! Nothing here is secret: keys stay with the gate.
use serde::{Deserialize, Serialize};
use std::path::PathBuf;

#[derive(Clone, Serialize, Deserialize, PartialEq, Debug)]
#[serde(default)]
pub struct Prefs {
    pub name: String,
    pub light: bool,
    pub reduced: bool,
    /// Base text size in px; the stepper keeps it between 12 and 18.
    pub text_size: u8,
    pub voice_lang: String,
    pub mission_rounds: u8,
    /// Skills pinned to every new message until removed.
    pub skills: Vec<String>,
    pub default_model: String,
    pub include_open_file: bool,
    /// What the agent may do without asking: "default", "accept-edits" or "plan".
    pub mode: String,
    pub rail_open: bool,
    pub agent_open: bool,
    pub term_open: bool,
    pub rail_w: f32,
    pub agent_w: f32,
    pub term_h: f32,
}

impl Default for Prefs {
    fn default() -> Self {
        Self {
            name: String::new(),
            light: false,
            reduced: false,
            text_size: 14,
            voice_lang: "en-US".into(),
            mission_rounds: 8,
            skills: Vec::new(),
            default_model: String::new(),
            include_open_file: true,
            mode: "default".into(),
            rail_open: true,
            agent_open: true,
            term_open: true,
            rail_w: 240.,
            agent_w: 390.,
            term_h: 210.,
        }
    }
}

/// Permission modes: the engine's name, the label, and what it means.
pub const MODES: [(&str, &str, &str); 3] = [
    ("default", "Ask first", "Edits and commands wait for your OK"),
    ("accept-edits", "Auto edit", "Edits files in this folder without asking. Commands still ask"),
    ("plan", "Plan", "Reads and plans. Changes nothing"),
];

pub const TEXT_MIN: u8 = 12;
pub const TEXT_MAX: u8 = 18;
pub const ROUNDS_MIN: u8 = 1;
pub const ROUNDS_MAX: u8 = 50;

fn file() -> Option<PathBuf> {
    if let Ok(dir) = std::env::var("INFAIX_HOME") {
        return Some(PathBuf::from(dir).join("desktop.json"));
    }
    let home = std::env::var("USERPROFILE").or_else(|_| std::env::var("HOME")).ok()?;
    Some(PathBuf::from(home).join(".infaix").join("desktop.json"))
}

impl Prefs {
    /// Loads the file. A file that does not parse is kept as desktop.json.bad (and reported) before defaults
    /// are used, so the next save never destroys it.
    pub fn load() -> (Self, Option<String>) {
        let Some(path) = file() else { return (Self::default(), None) };
        let Ok(text) = std::fs::read_to_string(&path) else { return (Self::default(), None) };
        match serde_json::from_str::<Prefs>(&text) {
            Ok(mut prefs) => {
                prefs.clamp();
                (prefs, None)
            }
            Err(err) => {
                let bad = path.with_extension("json.bad");
                let _ = std::fs::copy(&path, &bad);
                (Self::default(), Some(format!("Settings file could not be read ({err}); a copy was kept at {}", bad.display())))
            }
        }
    }

    pub fn save(&self) -> Result<(), String> {
        let path = file().ok_or("no home folder to save settings in")?;
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir).map_err(|err| err.to_string())?;
        }
        let text = serde_json::to_string_pretty(self).map_err(|err| err.to_string())?;
        let tmp = path.with_extension("json.tmp");
        std::fs::write(&tmp, text).map_err(|err| err.to_string())?;
        std::fs::rename(&tmp, &path).map_err(|err| err.to_string())
    }

    pub fn clamp(&mut self) {
        self.text_size = self.text_size.clamp(TEXT_MIN, TEXT_MAX);
        self.mission_rounds = self.mission_rounds.clamp(ROUNDS_MIN, ROUNDS_MAX);
        self.name = self.name.chars().take(60).collect();
        self.skills.truncate(4);
        if !MODES.iter().any(|(mode, _, _)| *mode == self.mode) {
            self.mode = "default".into();
        }
        let fit = |size: f32, low: f32, high: f32| if size.is_finite() { size.clamp(low, high) } else { low };
        self.rail_w = fit(self.rail_w, 170., 480.);
        self.agent_w = fit(self.agent_w, 300., 720.);
        self.term_h = fit(self.term_h, 90., 600.);
    }

    /// Up to two initials for the profile avatar; "?" until a name is set (no invented portrait).
    pub fn initials(&self) -> String {
        let letters: String = self.name.split_whitespace().filter_map(|word| word.chars().next()).take(2).collect();
        if letters.is_empty() { "?".into() } else { letters.to_uppercase() }
    }
}

#[cfg(test)]
mod tests {
    use super::Prefs;

    #[test]
    fn initials_and_clamps() {
        let mut p = Prefs { name: "ada lovelace king".into(), text_size: 40, mission_rounds: 0, ..Prefs::default() };
        p.clamp();
        assert_eq!(p.initials(), "AL");
        assert_eq!((p.text_size, p.mission_rounds), (18, 1));
        assert_eq!(Prefs::default().initials(), "?");
        let parsed: Prefs = serde_json::from_str(r#"{"name":"x"}"#).unwrap();
        assert_eq!(parsed.text_size, 14);
    }
}
