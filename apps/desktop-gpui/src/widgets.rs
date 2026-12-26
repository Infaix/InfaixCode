//! Small controls shared by the tabs and the settings page. Each one is a focusable element:
//! Tab reaches it, Enter or Space clicks it (GPUI's keyboard click), and the focus ring shows
//! only for keyboard focus. Callers attach the behaviour with `.on_click`.
use crate::theme::{Theme, alpha, mixed};
use gpui::{
    AnyView, App, Background, Context, Div, ElementId, FontWeight, Render, Role, SharedString, Stateful, Toggled, Window, div,
    linear_color_stop, linear_gradient, prelude::*, px, rgb,
};

pub const MONO: &str = if cfg!(target_os = "macos") {
    "Menlo"
} else if cfg!(windows) {
    "Consolas"
} else {
    "DejaVu Sans Mono"
};
/// "mod-s" is Ctrl+S, or Cmd+S on a Mac.
pub fn bind<A: gpui::Action>(keys: &str, action: A, context: Option<&'static str>) -> gpui::KeyBinding {
    // GPUI keeps the text for good. There is one per shortcut, made once at start.
    gpui::KeyBinding::new(modded(keys).leak(), action, context)
}

pub fn modded(keys: &str) -> String {
    keys.replace("mod-", if cfg!(target_os = "macos") { "cmd-" } else { "ctrl-" })
}

/// Shortcut names as this system writes them: "Ctrl+K" reads "Cmd+K" on a Mac. Space and Tab keep Ctrl there too,
/// because the Mac uses Cmd with them itself.
pub fn shortcut(text: &str) -> String {
    shortcut_for(text, cfg!(target_os = "macos"))
}

fn shortcut_for(text: &str, mac: bool) -> String {
    if !mac {
        return text.to_string();
    }
    let mut out = text.replace("Alt+Left", "Cmd+Option+Left").replace("Ctrl+", "Cmd+").replace("Alt+", "Option+");
    for key in ["Space", "Tab", "Shift+Tab"] {
        out = out.replace(&format!("Cmd+{key}"), &format!("Ctrl+{key}"));
    }
    out
}

/// Corners: buttons and fields, then cards and pop-ups.
pub const R_SMALL: f32 = 8.;
pub const R_CARD: f32 = 12.;

/// The glass look: a solid ground that is lit from above. Solid, so what is behind never makes text hard to read.
pub fn sheen(t: &Theme) -> Background {
    let light = t.bg.r > 0.5;
    let (top, bottom) = if light { (rgb(0xffffff), mixed(t.panel, t.bg_soft, 0.7)) } else { (mixed(t.panel, t.text, 0.07), mixed(t.panel, t.text, 0.02)) };
    linear_gradient(180., linear_color_stop(top, 0.), linear_color_stop(bottom, 1.))
}

/// A card made of it.
pub fn glass(t: &Theme) -> Div {
    div().rounded(px(R_CARD)).border_1().border_color(mixed(t.line, t.text, 0.08)).bg(sheen(t)).shadow_sm()
}

/// Glass for what floats over the page: menus, lists, sheets and notes. Light falls on its upper rim. When the glass look
/// is on, a trace of the page shows through; so little that words on it stay as easy to read (theme.rs tests that).
pub fn lens(t: &Theme) -> Background {
    let light = t.bg.r > 0.5;
    let clear = if t.bg.a < 1. { LENS } else { 1. };
    let (top, bottom) = if light { (rgb(0xffffff), mixed(t.panel, t.bg_soft, 0.5)) } else { (mixed(t.panel_2, t.text, 0.06), t.panel_2) };
    linear_gradient(180., linear_color_stop(alpha(top, 1.), 0.), linear_color_stop(alpha(bottom, clear), 1.))
}

/// How solid the lower edge of floating glass is.
pub const LENS: f32 = 0.93;

/// Its edge, a little brighter than other lines.
pub fn rim(t: &Theme) -> gpui::Rgba {
    mixed(t.line, t.text, 0.16)
}

pub const DISPLAY: &str = "Space Grotesk";
pub const UI: &str = "Inter";

/// Base for anything clickable: pointer, keyboard focus, visible focus ring, accessible name.
pub fn control(t: &Theme, id: impl Into<ElementId>, name: impl Into<SharedString>) -> Stateful<Div> {
    let ring = t.accent;
    div()
        .id(id)
        .focusable()
        .tab_stop(true)
        .role(Role::Button)
        .aria_label(name)
        .cursor_pointer()
        .focus_visible(move |style| style.border_color(ring).shadow_none())
}

pub fn ghost(t: &Theme, id: impl Into<ElementId>, text: impl Into<SharedString>) -> Stateful<Div> {
    let text = text.into();
    let hover = t.panel_2;
    let press = t.line;
    control(t, id, text.clone())
        .px(px(10.))
        .py(px(5.))
        .rounded(px(R_SMALL))
        .border_1()
        .border_color(t.edge())
        .bg(sheen(t))
        .text_size(px(13.))
        .text_color(t.text)
        .hover(move |style| style.bg(hover))
        .active(move |style| style.bg(press))
        .child(text)
}

pub fn primary(t: &Theme, id: impl Into<ElementId>, text: impl Into<SharedString>, enabled: bool) -> Stateful<Div> {
    let text = text.into();
    let fill = t.fill;
    let edge = t.on_fill;
    control(t, id, text.clone())
        .px(px(14.))
        .py(px(7.))
        .rounded(px(R_SMALL))
        .border_1()
        .border_color(if enabled { fill } else { t.line })
        // Darker below, never lighter above: the white words keep their contrast.
        .bg(if enabled { linear_gradient(180., linear_color_stop(t.fill, 0.), linear_color_stop(mixed(t.fill, rgb(0x000000), 0.16), 1.)) } else { t.panel_2.into() })
        .text_color(if enabled { t.on_fill } else { t.muted })
        .text_size(px(13.))
        .font_weight(FontWeight::SEMIBOLD)
        .focus_visible(move |style| style.border_color(edge))
        .when(enabled, move |el| el.hover(move |style| style.bg(alpha(fill, 0.85))))
        .when(!enabled, |el| el.cursor_not_allowed())
        .child(text)
}

/// Switch: knob slides, track fills. `label` is the setting's name for assistive tech.
pub fn toggle(t: &Theme, id: impl Into<ElementId>, label: impl Into<SharedString>, on: bool) -> Stateful<Div> {
    // Hit slop: the switch is 36 x 20, the area that takes the click is 48 x 32.
    control(t, id, label)
        .role(Role::Switch)
        .aria_toggled(if on { Toggled::True } else { Toggled::False })
        .flex_none()
        .px(px(5.))
        .py(px(5.))
        .mx(px(-6.))
        .my(px(-6.))
        .rounded_full()
        .border_1()
        .border_color(alpha(t.line, 0.0))
        .child(
            div()
                .w(px(36.))
                .h(px(20.))
                .rounded_full()
                .border_1()
                .border_color(if on { t.fill } else { t.line })
                .bg(if on { t.fill } else { t.panel_2 })
                .flex()
                .items_center()
                .px(px(2.))
                .when(on, |el| el.justify_end())
                .child(div().size(px(14.)).rounded_full().bg(if on { t.on_fill } else { t.muted })),
        )
}

pub fn checkbox(t: &Theme, id: impl Into<ElementId>, label: impl Into<SharedString>, checked: bool) -> Stateful<Div> {
    control(t, id, label)
        .role(Role::CheckBox)
        .aria_toggled(if checked { Toggled::True } else { Toggled::False })
        .size(px(16.))
        .flex_none()
        // Square enough not to be taken for a radio button.
        .rounded(px(4.))
        .border_1()
        .border_color(if checked { t.fill } else { t.muted })
        .bg(if checked { t.fill } else { alpha(t.panel, 0.0) })
        .flex()
        .items_center()
        .justify_center()
        .text_size(px(12.))
        .font_weight(FontWeight::BOLD)
        .text_color(t.on_fill)
        .when(checked, |el| el.child("✓"))
}

/// Radio row: the circle and its label are one control, so the whole row is the hit target.
pub fn radio(t: &Theme, id: impl Into<ElementId>, label: impl Into<SharedString>, selected: bool) -> Stateful<Div> {
    let label = label.into();
    let hover = t.panel_2;
    control(t, id, label.clone())
        .role(Role::RadioButton)
        .aria_toggled(if selected { Toggled::True } else { Toggled::False })
        .flex()
        .items_center()
        .gap(px(8.))
        .px(px(8.))
        .py(px(5.))
        .rounded(px(R_SMALL))
        .border_1()
        .border_color(alpha(t.line, 0.0))
        .hover(move |style| style.bg(hover))
        .child(
            div()
                .size(px(16.))
                .rounded_full()
                .border_1()
                .border_color(if selected { t.fill } else { t.muted })
                .flex()
                .items_center()
                .justify_center()
                .when(selected, |el| el.child(div().size(px(8.)).rounded_full().bg(t.fill))),
        )
        .child(div().text_size(px(13.)).child(label))
}

/// One stepper button (minus or plus). The value sits between two of these.
pub fn step_button(t: &Theme, id: impl Into<ElementId>, label: &'static str, glyph: &'static str, enabled: bool) -> Stateful<Div> {
    let hover = t.panel_2;
    control(t, id, label)
        .size(px(26.))
        .flex_none()
        .rounded(px(R_SMALL))
        .border_1()
        .border_color(t.line)
        .flex()
        .items_center()
        .justify_center()
        .text_color(if enabled { t.text } else { t.muted })
        .when(enabled, move |el| el.hover(move |style| style.bg(hover)))
        .when(!enabled, |el| el.cursor_not_allowed())
        .child(glyph)
}

/// Grey rows in the shape of the list that is on its way. They hold the space, so nothing jumps when it arrives.
pub fn skeleton(t: &Theme, rows: usize) -> Div {
    div().w_full().flex().flex_col().gap(px(14.)).py(px(6.)).children((0..rows).map(|i| {
        let width = [0.82, 0.64, 0.74, 0.55][i % 4];
        div().h(px(12.)).w(gpui::relative(width)).rounded(px(R_SMALL)).bg(t.panel_2)
    }))
}

pub fn progress_bar(t: &Theme, fraction: f32, color: gpui::Rgba) -> Div {
    div()
        .h(px(4.))
        .w_full()
        .rounded_full()
        .bg(t.panel_2)
        .overflow_hidden()
        .child(div().h_full().w(gpui::relative(fraction.clamp(0.0, 1.0))).rounded_full().bg(color))
}

/// Status or category label. Real states only (mission status, skill source), never decoration.
pub fn tag(t: &Theme, text: impl Into<SharedString>, color: gpui::Rgba) -> Div {
    div()
        .px(px(6.))
        .py(px(1.))
        .rounded(px(4.))
        .border_1()
        .border_color(alpha(color, 0.5))
        .text_size(px(12.))
        .text_color(color)
        .font_family(MONO)
        .child(text.into())
        .bg(alpha(t.panel, 0.0))
}

/// Initials avatar: stands for a role or the profile name, never an invented face.
pub fn avatar(t: &Theme, initials: impl Into<SharedString>, side: f32, accent: bool) -> Div {
    div()
        .size(px(side))
        .flex_none()
        .rounded_full()
        .border_1()
        .border_color(if accent { t.accent } else { t.line })
        .bg(t.panel_2)
        .flex()
        .items_center()
        .justify_center()
        .text_size(px(side * 0.38))
        .font_family(DISPLAY)
        .font_weight(FontWeight::SEMIBOLD)
        .text_color(if accent { t.accent } else { t.text })
        .child(initials.into())
}

pub struct Tip {
    text: SharedString,
    t: Theme,
}

impl Render for Tip {
    fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        div()
            .px(px(8.))
            .py(px(4.))
            .rounded(px(R_SMALL))
            .bg(self.t.panel_2)
            .border_1()
            .border_color(self.t.line)
            .shadow_md()
            .text_size(px(12.))
            .font_family(UI)
            .text_color(self.t.text)
            .child(self.text.clone())
    }
}

/// Tooltip builder for `.tooltip(...)`: one line saying what a control does and its shortcut.
pub fn tip(t: &Theme, text: impl Into<SharedString>) -> impl Fn(&mut Window, &mut App) -> AnyView + 'static {
    let text: SharedString = shortcut(&text.into()).into();
    let t = *t;
    move |_, cx| cx.new(|_| Tip { text: text.clone(), t }).into()
}

#[cfg(test)]
mod tests {
    use super::shortcut_for;

    #[test]
    fn shortcuts_use_the_words_of_each_system() {
        for (text, mac) in [("Find it. Ctrl+Shift+M", "Find it. Cmd+Shift+M"), ("Ctrl+Space", "Ctrl+Space"), ("Alt+Left", "Cmd+Option+Left"), ("Ctrl+Alt+B", "Cmd+Option+B")] {
            assert_eq!(shortcut_for(text, true), mac);
            assert_eq!(shortcut_for(text, false), text);
        }
    }
}
