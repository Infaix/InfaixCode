//! A list that opens over the screen: models, effort, mode, skills, sessions, updates and questions. Letters narrow it,
//! arrows move, Enter picks, and a click works where the terminal reports the mouse. This file only holds what is
//! chosen; tui.rs draws it and does what was picked.
use crate::text;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Kind {
    Sessions,
    Models,
    Effort,
    Mode,
    Skills,
    /// The row's value is a slash command.
    Command,
    /// Asks before something that cannot be taken back.
    Confirm,
}

#[derive(Clone, Default, Debug)]
pub struct Row {
    pub value: String,
    pub label: String,
    pub about: String,
    /// Heading above the first row of a group. Empty for lists without groups.
    pub group: String,
    /// The one in use, or pinned.
    pub on: bool,
    pub star: bool,
}

pub struct Picker {
    pub kind: Kind,
    pub title: String,
    pub rows: Vec<Row>,
    pub filter: String,
    /// Which of the shown rows is chosen.
    pub at: usize,
}

/// What a line of the drawn list is.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Entry {
    Head(usize),
    Row(usize),
}

impl Picker {
    /// Starts on the row in use.
    pub fn new(kind: Kind, title: impl Into<String>, rows: Vec<Row>) -> Self {
        let at = if kind == Kind::Skills { 0 } else { rows.iter().position(|row| row.on).unwrap_or(0) };
        Self { kind, title: title.into(), rows, filter: String::new(), at }
    }

    /// The rows that fit what was typed, best first. Without a filter they keep their order.
    pub fn shown(&self) -> Vec<usize> {
        if self.filter.trim().is_empty() {
            return (0..self.rows.len()).collect();
        }
        let mut found: Vec<(u8, usize)> = self.rows.iter().enumerate().filter_map(|(at, row)| Some((text::fit(&row.label, &format!("{} {}", row.about, row.group), &self.filter)?, at))).collect();
        found.sort_by_key(|(fits, _)| *fits);
        found.into_iter().map(|(_, at)| at).collect()
    }

    pub fn chosen(&self) -> Option<&Row> {
        self.shown().get(self.at).map(|&at| &self.rows[at])
    }

    pub fn step(&mut self, by: isize) {
        let last = self.shown().len().saturating_sub(1);
        self.at = self.at.saturating_add_signed(by).min(last);
    }

    pub fn typed(&mut self, ch: char) {
        // A question keeps its safe answer in front: narrowing it would move the other one there.
        if self.kind == Kind::Confirm {
            return;
        }
        self.filter.push(ch);
        self.at = 0;
    }

    /// False when there was nothing to take back.
    pub fn untyped(&mut self) -> bool {
        self.at = 0;
        self.filter.pop().is_some()
    }

    /// Rows with their headings, and the window of `fits` lines that holds the chosen one.
    pub fn window(&self, fits: usize) -> Vec<(Entry, usize)> {
        let shown = self.shown();
        let grouped = self.filter.trim().is_empty();
        let mut lines = Vec::new();
        let mut group = "";
        let mut chosen = 0;
        for (nth, &at) in shown.iter().enumerate() {
            if grouped && self.rows[at].group != group {
                group = &self.rows[at].group;
                lines.push((Entry::Head(at), nth));
            }
            if nth == self.at {
                chosen = lines.len();
            }
            lines.push((Entry::Row(at), nth));
        }
        let start = (chosen + 1).saturating_sub(fits);
        // The heading of the first group stays in sight at the top.
        lines.into_iter().skip(start).take(fits).collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row(label: &str, group: &str, on: bool) -> Row {
        Row { value: label.into(), label: label.into(), group: group.into(), on, ..Default::default() }
    }

    #[test]
    fn opens_on_the_one_in_use_and_narrows() {
        let mut picker = Picker::new(Kind::Models, "", vec![row("a/one", "Favourites", false), row("b/two", "Free", true), row("b/twenty", "Free", false)]);
        assert_eq!(picker.chosen().unwrap().label, "b/two");
        picker.step(5);
        assert_eq!(picker.chosen().unwrap().label, "b/twenty");
        picker.step(-9);
        assert_eq!(picker.chosen().unwrap().label, "a/one");
        "tw".chars().for_each(|ch| picker.typed(ch));
        assert_eq!(picker.shown(), [1, 2]);
        "zz".chars().for_each(|ch| picker.typed(ch));
        assert!(picker.chosen().is_none());
        picker.step(1);
        assert!(picker.untyped() && picker.untyped());
        assert_eq!(picker.shown().len(), 2);
    }

    #[test]
    fn the_window_always_holds_the_chosen_row() {
        let rows: Vec<Row> = (0..40).map(|n| row(&format!("m{n}"), if n < 20 { "One" } else { "Two" }, false)).collect();
        let mut picker = Picker::new(Kind::Models, "", rows);
        for fits in [1, 2, 7, 60] {
            for at in [0, 1, 19, 20, 39] {
                picker.at = at;
                let window = picker.window(fits);
                assert!(window.len() <= fits);
                assert!(window.contains(&(Entry::Row(at), at)), "{fits} {at}");
            }
        }
        picker.at = 0;
        assert_eq!(picker.window(3), [(Entry::Head(0), 0), (Entry::Row(0), 0), (Entry::Row(1), 1)]);
        assert!(picker.window(0).is_empty());
    }
}
