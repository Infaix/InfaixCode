//! A small companion in the strip on the left, off until you want one. It shows what your agents do: it works while
//! they work, asks when they ask, and sleeps when nothing happens. It uses no tokens, knows nothing else and sends nothing.
use super::*;
use gpui::svg;

/// Its name in the settings, its name on screen, and its body in a box of 24 by 24.
pub(crate) const PETS: [(&str, &str, &str); 3] = [
    ("ember", "Ember", r#"<path d="M12 1.6c1 3.4 6.8 6 6.8 12.2A6.8 6.8 0 0 1 12 21a6.8 6.8 0 0 1-6.8-7.2c0-3 1.7-4.7 3-6.6.5 1 .9 1.7 1.7 2.2C9.600 6.600 10.400 3.800 12 1.600Z"/>"#),
    ("moss", "Moss", r#"<path d="M12 5.200c5 0 8.200 4.200 8.200 9.200 0 4.200-3 6.600-8.200 6.600s-8.200-2.400-8.200-6.600c0-5 3.200-9.200 8.200-9.200Z"/><path d="M11.300 6V2.600c1.800-1.600 4-1.200 5 0-.8 1.600-2.400 2.200-3.600 1.900V6Z"/>"#),
    ("byte", "Byte", r#"<path d="M6.400 6h11.200A2.900 2.900 0 0 1 20.500 8.900v8.200a2.900 2.900 0 0 1-2.900 2.900H6.400a2.900 2.900 0 0 1-2.900-2.900V8.900A2.900 2.900 0 0 1 6.400 6Z"/><path d="M7.200 2.600h1.600V6.400H7.200zM15.200 2.600h1.600V6.400h-1.600z"/>"#),
];

#[derive(Clone, Copy, PartialEq, Debug)]
pub(crate) enum Mood {
    Working,
    Asking,
    Happy,
    Resting,
    Asleep,
}

const HAPPY: Duration = Duration::from_secs(6);
const SLEEP: Duration = Duration::from_secs(600);

impl Mood {
    pub fn of(asking: bool, working: bool, done: Option<Instant>, idle: Duration) -> Self {
        if asking {
            Mood::Asking
        } else if working {
            Mood::Working
        } else if done.is_some_and(|at| at.elapsed() < HAPPY) {
            Mood::Happy
        } else if idle > SLEEP {
            Mood::Asleep
        } else {
            Mood::Resting
        }
    }

    pub fn words(self) -> &'static str {
        match self {
            Mood::Working => "is working, because an agent is",
            Mood::Asking => "is waiting: an agent has a question for you",
            Mood::Happy => "is happy, because a job was finished",
            Mood::Resting => "is resting",
            Mood::Asleep => "is asleep. No agent has worked for ten minutes",
        }
    }

    fn face(self) -> &'static str {
        match self {
            Mood::Working => r#"<circle cx="9.300" cy="14" r="1.200"/><circle cx="14.700" cy="14" r="1.200"/><path d="M10.600 17h2.800" stroke="black" stroke-width="1.200" stroke-linecap="round"/>"#,
            Mood::Asking => r#"<circle cx="9.300" cy="13.600" r="1.500"/><circle cx="14.700" cy="13.600" r="1.500"/><circle cx="12" cy="17.200" r="1"/>"#,
            Mood::Happy => r#"<path d="M8 14.200q1.300-1.800 2.600 0M13.400 14.200q1.300-1.800 2.600 0M10 16.600q2 2 4 0" fill="none" stroke="black" stroke-width="1.200" stroke-linecap="round"/>"#,
            Mood::Resting => r#"<circle cx="9.300" cy="14" r="1.200"/><circle cx="14.700" cy="14" r="1.200"/><path d="M10.600 16.800q1.400 1 2.800 0" fill="none" stroke="black" stroke-width="1.100" stroke-linecap="round"/>"#,
            Mood::Asleep => r#"<path d="M8 14.200h2.600M13.400 14.200H16" stroke="black" stroke-width="1.200" stroke-linecap="round"/>"#,
        }
    }
}

/// Up and down, as a part of its height. Only for a mood that has a reason to move.
fn hop(mood: Mood, seconds: f32) -> f32 {
    match mood {
        Mood::Working => ((seconds * std::f32::consts::TAU / 1.4).sin() * 0.5 + 0.5) * 0.06,
        Mood::Happy => (seconds * std::f32::consts::TAU / 0.7).sin().abs() * 0.14,
        _ => 0.,
    }
}

pub(crate) fn draw(t: &Theme, id: &str, mood: Mood, side: f32, seconds: f32) -> gpui::Div {
    let body = PETS.iter().find(|(known, ..)| *known == id).unwrap_or(&PETS[0]).2;
    let layer = |inside: &str, color: gpui::Rgba| {
        let picture = format!(r#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="black">{inside}</svg>"#);
        svg().data(picture.as_bytes()).size(px(side)).absolute().left_0().top_0().text_color(color)
    };
    let ink = if mood == Mood::Asleep { alpha(t.accent, 0.55) } else { t.accent };
    div().w(px(side)).h(px(side * 1.16)).flex_none().relative().child(div().absolute().left_0().top(px(side * (0.14 - hop(mood, seconds)))).size(px(side)).child(layer(body, ink)).child(layer(mood.face(), t.bg)))
}

impl Shell {
    pub(crate) fn mood(&self) -> Mood {
        Mood::of(self.approval.is_some() || self.question.is_some(), !self.running.is_empty() || self.starting, self.last_done, self.last_busy.elapsed())
    }

    /// Notices when agents start and end. True when the pet has to be drawn again.
    pub(crate) fn tick_pet(&mut self) -> bool {
        if !self.running.is_empty() || self.starting {
            self.last_busy = Instant::now();
        }
        if !self.prefs.pet {
            return false;
        }
        let mood = self.mood();
        let moves = !self.reduced && matches!(mood, Mood::Working | Mood::Happy) && self.pet_drawn.1.elapsed() > Duration::from_millis(66);
        if moves || mood != self.pet_drawn.0 {
            self.pet_drawn = (mood, Instant::now());
            return true;
        }
        false
    }

    pub(crate) fn pet_name(&self) -> &'static str {
        PETS.iter().find(|(id, ..)| *id == self.prefs.pet_kind).unwrap_or(&PETS[0]).1
    }

    /// At the bottom of the strip on the left.
    pub(crate) fn pet_corner(&self, t: &Theme, cx: &mut Context<Self>) -> Option<AnyElement> {
        if !self.prefs.pet {
            return None;
        }
        let mood = self.mood();
        let said = format!("{} {}.", self.pet_name(), mood.words());
        let seconds = if self.reduced { 0. } else { self.clock.elapsed().as_secs_f32() };
        Some(
            widgets::control(t, "pet", said.clone())
                .w_full()
                .py(px(6.))
                .flex()
                .justify_center()
                .rounded(px(widgets::R_CARD))
                .tooltip(tip(t, format!("{said} Press for its settings")))
                .child(draw(t, &self.prefs.pet_kind, mood, 40., seconds))
                .on_click(cx.listener(|this, _, _, cx| {
                    this.show_stats(stats_view::Page::Pet);
                    cx.notify();
                }))
                .into_any_element(),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn follows_the_agents() {
        let long = Duration::from_secs(3600);
        assert_eq!(Mood::of(true, true, None, long), Mood::Asking);
        assert_eq!(Mood::of(false, true, None, long), Mood::Working);
        assert_eq!(Mood::of(false, false, Some(Instant::now()), long), Mood::Happy);
        assert_eq!(Mood::of(false, false, None, Duration::ZERO), Mood::Resting);
        assert_eq!(Mood::of(false, false, None, long), Mood::Asleep);
        assert_eq!(hop(Mood::Asleep, 3.), 0.);
    }
}
