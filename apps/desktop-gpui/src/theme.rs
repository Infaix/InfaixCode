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
            logo_tile: rgb(0x080707),
        },
    }
}

/// Same hue, scaled alpha. Used for fades instead of whole-element opacity.
pub fn alpha(color: Rgba, factor: f32) -> Rgba {
    Rgba { a: color.a * factor.clamp(0.0, 1.0), ..color }
}
