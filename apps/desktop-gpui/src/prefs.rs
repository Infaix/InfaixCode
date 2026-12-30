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
    /// For the recognizer that comes with Windows.
    pub voice_lang: String,
    /// The chosen speech model: an id from the engine's list, "windows", or empty for the first one there is.
    pub voice_model: String,
    // Where it is and what it is called, so that dictation works while the engine does not run.
    pub voice_engine: String,
    pub voice_path: String,
    pub voice_title: String,
    /// The spoken language for models that want to know, or "auto".
    pub voice_speech: String,
    pub microphone: String,
    pub voice_words: Vec<String>,
    pub voice_swaps: Vec<crate::words::Swap>,
    /// Leaves out "um" and "uh".
    pub voice_fillers: bool,
    /// Works on the processor alone, for graphics drivers that make trouble.
    pub voice_processor: bool,
    /// Dictation in every program.
    pub dictation: bool,
    pub dictation_keys: String,
    /// Starts when you sign in to Windows.
    pub dictation_start: bool,
    pub mission_rounds: u8,
    /// Skills pinned to every new message until removed.
    pub skills: Vec<String>,
    pub default_model: String,
    /// Routes in the order they are shown.
    pub favourites: Vec<String>,
    pub recent_models: Vec<String>,
    /// The two lists above went to the engine, which shares them with the command line.
    pub models_shared: bool,
    pub pinned_chats: Vec<String>,
    /// Chats taken off the list that the engine still has to delete.
    pub deleting: Vec<String>,
    pub include_open_file: bool,
    /// What the agent may do without asking: "default", "accept-edits" or "plan".
    pub mode: String,
    pub rail_open: bool,
    pub agent_open: bool,
    pub term_open: bool,
    pub rail_w: f32,
    pub agent_w: f32,
    pub term_h: f32,
    pub places: crate::docks::Places,
    pub map: crate::map_view::MapPrefs,
    /// "dark", "light", "system", or the id of an installed theme. Empty in files from before there was a choice.
    pub theme: String,
    /// The window lets a little of the desktop shine through.
    pub glass: bool,
    // Editor
    pub code_size: u8,
    pub tab_size: u8,
    pub spaces: bool,
    pub line_numbers: bool,
    pub guides: bool,
    pub close_pairs: bool,
    pub minimap: bool,
    pub current_line: bool,
    pub word_choices: bool,
    pub blanks: bool,
    pub servers: bool,
    // Files
    pub auto_save: bool,
    pub trim_on_save: bool,
    pub last_break: bool,
    /// Where the app opens when it was started from a shortcut.
    pub last_folder: String,
    pub recent_folders: Vec<String>,
    pub achievements: bool,
    pub pet: bool,
    pub pet_kind: String,
    // Code suggestions
    pub suggest: bool,
    pub suggest_model: String,
}

impl Default for Prefs {
    fn default() -> Self {
        Self {
            name: String::new(),
            light: false,
            reduced: false,
            text_size: 14,
            voice_lang: "en-US".into(),
            voice_model: String::new(),
            voice_engine: String::new(),
            voice_path: String::new(),
            voice_title: String::new(),
            voice_speech: "auto".into(),
            microphone: String::new(),
            voice_words: vec!["Infaix".into(), "Cowork".into()],
            voice_swaps: Vec::new(),
            voice_fillers: true,
            voice_processor: false,
            dictation: false,
            dictation_keys: crate::dictation::KEYS[0].0.into(),
            dictation_start: false,
            mission_rounds: 8,
            skills: Vec::new(),
            default_model: String::new(),
            favourites: Vec::new(),
            recent_models: Vec::new(),
            models_shared: false,
            pinned_chats: Vec::new(),
            deleting: Vec::new(),
            include_open_file: true,
            mode: "default".into(),
            rail_open: true,
            agent_open: true,
            term_open: true,
            rail_w: 290.,
            agent_w: 390.,
            term_h: 210.,
            places: Default::default(),
            map: Default::default(),
            theme: String::new(),
            glass: true,
            code_size: 13,
            tab_size: 4,
            spaces: true,
            line_numbers: true,
            guides: true,
            close_pairs: true,
            minimap: true,
            current_line: true,
            word_choices: true,
            blanks: false,
            servers: true,
            auto_save: false,
            trim_on_save: false,
            last_break: false,
            last_folder: String::new(),
            recent_folders: Vec::new(),
            achievements: true,
            pet: false,
            pet_kind: crate::pet::PETS[0].0.into(),
            suggest: false,
            suggest_model: String::new(),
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
pub const CODE_MIN: u8 = 9;
pub const CODE_MAX: u8 = 28;
pub const ROUNDS_MIN: u8 = 1;
pub const ROUNDS_MAX: u8 = 50;

pub fn file() -> Option<PathBuf> {
    // The tests save settings too. They must not touch those of the person who runs them.
    if cfg!(test) {
        return Some(std::env::temp_dir().join(format!("infaix-prefs-{}", std::process::id())).join("desktop.json"));
    }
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
        let Some(path) = file() else { return ({ let mut p = Self::default(); p.clamp(); p }, None) };
        let text = match std::fs::read_to_string(&path) {
            Ok(text) => text,
            Err(err) => {
                let mut fresh = Self::default();
                fresh.clamp();
                // No file yet is normal. One that is there but unreadable must not be written over without a copy.
                let said = (err.kind() != std::io::ErrorKind::NotFound).then(|| {
                    let bad = path.with_extension("json.bad");
                    let _ = std::fs::copy(&path, &bad);
                    format!("Settings file could not be read ({err}); a copy was kept at {}", bad.display())
                });
                return (fresh, said);
            }
        };
        let text = text.trim_start_matches('\u{feff}');
        match serde_json::from_str::<Prefs>(text) {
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
        self.places.repair();
        self.code_size = self.code_size.clamp(CODE_MIN, CODE_MAX);
        self.tab_size = self.tab_size.clamp(1, 8);
        if self.theme.is_empty() {
            self.theme = if self.light { "light" } else { "dark" }.into();
        }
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
        // A settings file from before themes keeps the look it had.
        let mut old: Prefs = serde_json::from_str(r#"{"light":true,"code_size":99}"#).unwrap();
        old.clamp();
        assert_eq!((old.theme.as_str(), old.code_size), ("light", 28));
    }
}
