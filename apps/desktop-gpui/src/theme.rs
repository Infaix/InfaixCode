//! Skins for the native shell. The dark skin is the Infaix brand palette (infaix.com globals.css);
//! the light skin keeps the same purple family. DESIGN.md lists both.
use gpui::{Rgba, rgb};

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Skin {
    Hermes,
    Sky,
}

impl Skin {
    pub fn other(self) -> Self {
        match self {
            Skin::Hermes => Skin::Sky,
            Skin::Sky => Skin::Hermes,
        }
    }

    /// Button copy names the action the button performs.
    pub fn switch_label(self) -> &'static str {
        match self {
            Skin::Hermes => "Light theme",
            Skin::Sky => "Dark theme",
        }
    }
}

#[derive(Clone, Copy)]
pub struct Theme {
    pub bg: Rgba,
    pub bg_soft: Rgba,
    pub panel: Rgba,
    pub panel_2: Rgba,
    pub line: Rgba,
    pub text: Rgba,
    pub muted: Rgba,
    pub accent: Rgba,
    pub fill: Rgba,
    pub on_fill: Rgba,
    pub ok: Rgba,
    pub danger: Rgba,
    pub code: Rgba,
    // Syntax colours that no other token covers. Each reaches 4.5:1 on `code`.
    pub syn_number: Rgba,
    pub syn_function: Rgba,
    pub syn_type: Rgba,
    pub syn_property: Rgba,
    /// Logo tile. The official mark sits on near-black and is never recolored.
    pub logo_tile: Rgba,
}

pub fn theme(skin: Skin) -> Theme {
    match skin {
        // Infaix brand ground, from Infaix/infaix src/app/globals.css (:root).
        Skin::Hermes => Theme {
            bg: rgb(0x08070c),      // --void
            bg_soft: rgb(0x0c0b12), // between void and surface, for rails
            panel: rgb(0x111019),   // --surface
            panel_2: rgb(0x191721), // --surface2
            line: rgb(0x302a3d),    // --border
            text: rgb(0xf0edf5),    // --text
            muted: rgb(0x9b96a5),   // --muted, 6.9:1 on void
            accent: rgb(0xb36bff),  // --highlight: links, focus, active tab
            fill: rgb(0x9146ff),    // --purple: the one primary action, white text 4.7:1
            on_fill: rgb(0xffffff),
            ok: rgb(0x7ee2b0),      // --success
            danger: rgb(0xe09999),  // --error
            code: rgb(0x0b0a10),
            syn_number: rgb(0xe3b56b),
            syn_function: rgb(0x8fb4ff),
            syn_type: rgb(0xdca8f0),
            syn_property: rgb(0x9cc4cf),
            logo_tile: rgb(0x080707),
        },
        // Light counterpart for the wipe: same purple family on a pale violet ground.
        Skin::Sky => Theme {
            bg: rgb(0xf6f4fa),
            bg_soft: rgb(0xefecf5),
            panel: rgb(0xffffff),
            panel_2: rgb(0xe9e4f2),
            line: rgb(0xd6cfe2),
            text: rgb(0x16131d),
            muted: rgb(0x5c566a),
            accent: rgb(0x6d2ee0),
            fill: rgb(0x6d2ee0),
            on_fill: rgb(0xffffff),
            ok: rgb(0x1b7a45),
            danger: rgb(0xb42318),
            code: rgb(0xfbfaff),
            syn_number: rgb(0x8a5300),
            syn_function: rgb(0x2257c4),
            syn_type: rgb(0x9a3aa8),
            syn_property: rgb(0x2b6675),
            logo_tile: rgb(0x080707),
        },
    }
}

/// Same hue, scaled alpha. Used for fades instead of whole-element opacity.
pub fn alpha(color: Rgba, factor: f32) -> Rgba {
    Rgba { a: color.a * factor.clamp(0.0, 1.0), ..color }
}

#[cfg(test)]
mod tests {
    use super::{Skin, theme};
    use gpui::Rgba;

    fn contrast(a: Rgba, b: Rgba) -> f32 {
        let light = |c: Rgba| {
            let part = |v: f32| if v <= 0.04045 { v / 12.92 } else { ((v + 0.055) / 1.055).powf(2.4) };
            0.2126 * part(c.r) + 0.7152 * part(c.g) + 0.0722 * part(c.b)
        };
        let (a, b) = (light(a), light(b));
        (a.max(b) + 0.05) / (a.min(b) + 0.05)
    }

    #[test]
    fn text_is_readable_in_both_themes() {
        for skin in [Skin::Hermes, Skin::Sky] {
            let t = theme(skin);
            for (name, front) in [
                ("text", t.text), ("muted", t.muted), ("accent", t.accent), ("ok", t.ok), ("danger", t.danger),
                ("number", t.syn_number), ("function", t.syn_function), ("type", t.syn_type), ("property", t.syn_property),
            ] {
                for (ground, back) in [("code", t.code), ("bg", t.bg), ("bg_soft", t.bg_soft), ("panel", t.panel)] {
                    assert!(contrast(front, back) >= 4.5, "{name} on {ground} in {skin:?}: {:.2}", contrast(front, back));
                }
            }
            assert!(contrast(t.on_fill, t.fill) >= 4.5, "button in {skin:?}: {:.2}", contrast(t.on_fill, t.fill));
        }
    }
}
