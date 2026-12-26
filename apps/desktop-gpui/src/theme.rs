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
    // Syntax colours. Each reaches 4.5:1 on `code`.
    pub syn_comment: Rgba,
    pub syn_keyword: Rgba,
    pub syn_string: Rgba,
    pub syn_number: Rgba,
    pub syn_function: Rgba,
    pub syn_type: Rgba,
    pub syn_property: Rgba,
}

impl Theme {
    /// The edge of something you can press: easier to see than a line that only divides.
    pub fn edge(&self) -> Rgba {
        // As much as 3:1 needs, and no more.
        let part = if self.bg.r < 0.5 { 0.5 } else { 0.6 };
        let mix = |a: f32, b: f32| a + (b - a) * part;
        Rgba { r: mix(self.line.r, self.muted.r), g: mix(self.line.g, self.muted.g), b: mix(self.line.b, self.muted.b), a: 1. }
    }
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
            syn_comment: rgb(0x9b96a5),
            syn_keyword: rgb(0xb36bff),
            syn_string: rgb(0x7ee2b0),
            syn_number: rgb(0xe3b56b),
            syn_function: rgb(0x8fb4ff),
            syn_type: rgb(0xdca8f0),
            syn_property: rgb(0x9cc4cf),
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
            ok: rgb(0x166b3c),
            danger: rgb(0xb42318),
            code: rgb(0xfbfaff),
            syn_comment: rgb(0x5c566a),
            syn_keyword: rgb(0x6d2ee0),
            syn_string: rgb(0x1b7a45),
            syn_number: rgb(0x8a5300),
            syn_function: rgb(0x2257c4),
            syn_type: rgb(0x9a3aa8),
            syn_property: rgb(0x2b6675),
        },
    }
}

/// Colours of an installed theme, as the engine worked them out. None when any is missing.
pub fn from_palette(value: &serde_json::Value) -> Option<(Theme, bool)> {
    let get = |key: &str| {
        let text = value.get(key)?.as_str()?.strip_prefix('#')?;
        (text.len() == 6).then(|| u32::from_str_radix(text, 16).ok().map(rgb)).flatten()
    };
    let theme = Theme {
        bg: get("bg")?,
        bg_soft: get("bgSoft")?,
        panel: get("panel")?,
        panel_2: get("panel2")?,
        line: get("line")?,
        text: get("text")?,
        muted: get("muted")?,
        accent: get("accent")?,
        fill: get("fill")?,
        on_fill: get("onFill")?,
        ok: get("ok")?,
        danger: get("danger")?,
        code: get("code")?,
        syn_comment: get("synComment")?,
        syn_keyword: get("synKeyword")?,
        syn_string: get("synString")?,
        syn_number: get("synNumber")?,
        syn_function: get("synFunction")?,
        syn_type: get("synType")?,
        syn_property: get("synProperty")?,
    };
    Some((theme, value.get("dark")?.as_bool()?))
}

/// How much of the desktop shines through the app's ground, when the window is see-through.
const GLASS: f32 = 0.9;

/// The same colours with a ground you can see through a little. Text sits on it in places, so it stays dark (or light) enough.
pub fn see_through(t: Theme) -> Theme {
    Theme { bg: alpha(t.bg, GLASS), bg_soft: alpha(t.bg_soft, GLASS), ..t }
}

/// `part` of the way from one colour to the other.
pub fn mixed(from: Rgba, to: Rgba, part: f32) -> Rgba {
    let mix = |a: f32, b: f32| a + (b - a) * part;
    Rgba { r: mix(from.r, to.r), g: mix(from.g, to.g), b: mix(from.b, to.b), a: from.a }
}

/// Same hue, scaled alpha. Used for fades instead of whole-element opacity.
pub fn alpha(color: Rgba, factor: f32) -> Rgba {
    Rgba { a: color.a * factor.clamp(0.0, 1.0), ..color }
}

#[cfg(test)]
mod tests {
    use super::{GLASS, Skin, mixed, theme};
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
                for (ground, back) in [("code", t.code), ("bg", t.bg), ("bg_soft", t.bg_soft), ("panel", t.panel), ("panel_2", t.panel_2)] {
                    assert!(contrast(front, back) >= 4.5, "{name} on {ground} in {skin:?}: {:.2}", contrast(front, back));
                }
            }
            for back in [t.bg, t.panel] {
                assert!(contrast(t.edge(), back) >= 3., "edges in {skin:?}: {:.2}", contrast(t.edge(), back));
            }
            assert!(contrast(t.on_fill, t.fill) >= 4.5, "button in {skin:?}: {:.2}", contrast(t.on_fill, t.fill));
            // Menus and lists over a page of plain text colour, which is the hardest ground they can get.
            let page = mixed(t.text, t.panel_2, crate::widgets::LENS);
            for (name, front) in [("text", t.text), ("muted", t.muted), ("accent", t.accent), ("danger", t.danger)] {
                assert!(contrast(front, page) >= if name == "text" { 7. } else { 4. }, "{name} on a menu in {skin:?}: {:.2}", contrast(front, page));
            }
            // The lit top of a card, and a see-through window over a white or a black desktop.
            let behind = [0x000000, 0xffffff].map(gpui::rgb);
            let grounds = [mixed(t.panel, t.text, 0.07)].into_iter().chain([t.bg, t.bg_soft].into_iter().flat_map(|ground| behind.map(|back| mixed(back, ground, GLASS))));
            for back in grounds.filter(|_| skin == Skin::Hermes).chain(behind.map(|back| mixed(back, theme(Skin::Sky).bg, GLASS)).into_iter().filter(|_| skin == Skin::Sky)) {
                for (name, front) in [("text", t.text), ("muted", t.muted), ("accent", t.accent)] {
                    assert!(contrast(front, back) >= 4.5, "{name} on glass in {skin:?}: {:.2}", contrast(front, back));
                }
            }
        }
    }
}
