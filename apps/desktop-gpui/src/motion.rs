//! Time-based motion helpers. Every animation reads `Instant`s, so the shell only
//! requests frames while something is moving. Reduced motion makes every duration zero.
use std::time::Instant;

pub fn progress(start: Instant, ms: u64, reduced: bool) -> f32 {
    if reduced || ms == 0 {
        return 1.0;
    }
    (start.elapsed().as_secs_f32() * 1000.0 / ms as f32).clamp(0.0, 1.0)
}

pub fn ease_out(t: f32) -> f32 {
    1.0 - (1.0 - t).powi(3)
}

pub fn ease_in_out(t: f32) -> f32 {
    if t < 0.5 { 4.0 * t * t * t } else { 1.0 - (-2.0 * t + 2.0).powi(3) / 2.0 }
}

pub fn lerp(a: f32, b: f32, t: f32) -> f32 {
    a + (b - a) * t
}

/// A value that eases from where it was to a new target.
#[derive(Clone, Copy, Debug)]
pub struct Tween {
    from: f64,
    to: f64,
    start: Instant,
    ms: u64,
}

impl Tween {
    pub fn new(value: f64, ms: u64) -> Self {
        Self { from: value, to: value, start: Instant::now(), ms }
    }

    pub fn value(&self, reduced: bool) -> f64 {
        let t = ease_out(progress(self.start, self.ms, reduced)) as f64;
        self.from + (self.to - self.from) * t
    }

    pub fn set(&mut self, target: f64, reduced: bool) {
        if (target - self.to).abs() < f64::EPSILON {
            return;
        }
        self.from = self.value(reduced);
        self.to = target;
        self.start = Instant::now();
    }

    /// Moves there at once, for a value that follows the pointer.
    pub fn jump(&mut self, value: f64) {
        self.from = value;
        self.to = value;
        self.start = Instant::now();
    }

    pub fn target(&self) -> f64 {
        self.to
    }

    pub fn active(&self, reduced: bool) -> bool {
        progress(self.start, self.ms, reduced) < 1.0
    }
}

const GLYPHS: &[char] = &['#', '%', '&', '*', '+', '=', '<', '>', '/', '\\', '0', '1', '?', '~', ':'];

/// Text decode: each character resolves left to right after a short scramble.
/// Returns the text to draw and whether it is still resolving.
pub fn decode(text: &str, start: Instant, reduced: bool) -> (String, bool) {
    if reduced {
        return (text.to_string(), false);
    }
    let elapsed = start.elapsed().as_millis() as usize;
    let mut out = String::with_capacity(text.len());
    let mut active = false;
    for (index, ch) in text.chars().enumerate() {
        let reveal = 60 + index * 16;
        if ch.is_whitespace() || elapsed >= reveal {
            out.push(ch);
        } else {
            active = true;
            out.push(GLYPHS[(index * 7 + elapsed / 40) % GLYPHS.len()]);
        }
    }
    (out, active)
}

/// Odometer: one rolling position per digit, most significant first.
/// The ones place rolls with the value; higher places only roll while the place
/// below passes 9 to 0, like a mechanical counter.
pub fn odometer(value: f64, min_digits: usize) -> Vec<f32> {
    let value = value.max(0.0);
    let digits = ((value.floor() as u64).to_string().len()).max(min_digits);
    let mut out = Vec::with_capacity(digits);
    for place in (0..digits).rev() {
        let scale = 10f64.powi(place as i32);
        let whole = ((value / scale).floor() % 10.0) as f32;
        let roll = if place == 0 {
            (value.fract()) as f32
        } else {
            let below = ((value / (scale / 10.0)) % 10.0) as f32;
            (below - 9.0).max(0.0)
        };
        out.push(whole + roll);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn odometer_rolls_only_on_carry() {
        let digits = odometer(129.5, 1);
        assert_eq!(digits.len(), 3);
        assert!((digits[2] - 9.5).abs() < 1e-4);
        assert!((digits[1] - 2.5).abs() < 1e-4);
        assert!((digits[0] - 1.0).abs() < 1e-4);
        assert_eq!(odometer(7.0, 4).len(), 4);
    }

    #[test]
    fn decode_settles_to_the_text() {
        let (text, active) = decode("ready", Instant::now(), true);
        assert_eq!(text, "ready");
        assert!(!active);
    }

    #[test]
    fn tween_reaches_target_with_reduced_motion() {
        let mut tween = Tween::new(0.0, 300);
        tween.set(42.0, true);
        assert_eq!(tween.value(true), 42.0);
        assert!(!tween.active(true));
    }
}
