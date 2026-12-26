//! The top of the window: one bar with the mark, the menus, the search box and the window's own buttons.
//! Windows draws nothing here itself; a Mac puts its three buttons at the left end.
use super::*;
use gpui::{ClickEvent, WindowControlArea};
use widgets::control;

pub(crate) const BAR_H: f32 = 40.;
/// Room for the Mac's own buttons.
const MAC_BUTTONS: f32 = 76.;

impl Shell {
    /// Empty bar: drags the window, and a double click makes it fill the screen.
    fn grip(&self, id: &'static str) -> gpui::Stateful<gpui::Div> {
        div().id(id).h_full().window_control_area(WindowControlArea::Drag).when(cfg!(target_os = "macos"), |el| {
            el.on_click(|event, window, _| {
                if event.click_count() == 2 {
                    window.titlebar_double_click();
                }
            })
        })
    }

    /// Minimise, fill the screen, close. A click is handled by Windows, so snapping and its layouts work as usual.
    fn window_buttons(&self, t: &Theme, window: &Window, cx: &mut Context<Self>) -> AnyElement {
        let full = window.is_maximized();
        let button = |id: &'static str, name: &'static str, glyph: &'static str, area: WindowControlArea| {
            let close = area == WindowControlArea::Close;
            let (hover, text) = if close { (gpui::rgb(0xc42b1c), gpui::rgb(0xffffff)) } else { (t.panel_2, t.text) };
            div()
                .id(id)
                .role(gpui::Role::Button)
                .aria_label(name)
                .w(px(46.))
                .h_full()
                .flex()
                .items_center()
                .justify_center()
                .occlude()
                .window_control_area(area)
                .font_family("Segoe MDL2 Assets")
                .text_size(px(10.))
                .text_color(t.muted)
                .hover(move |style| style.bg(hover).text_color(text))
                .child(glyph)
                // Screen readers and other tools press it without a mouse.
                .on_click(cx.listener(move |this, event: &ClickEvent, window, cx| {
                    if matches!(event, ClickEvent::Mouse(_)) {
                        return;
                    }
                    match area {
                        WindowControlArea::Min => window.minimize_window(),
                        WindowControlArea::Max => window.zoom_window(),
                        _ if this.may_quit(cx) => cx.quit(),
                        _ => {}
                    }
                }))
        };
        div()
            .h_full()
            .flex_none()
            .flex()
            .child(button("win-min", "Minimise", "\u{e921}", WindowControlArea::Min))
            .child(button("win-max", if full { "Restore" } else { "Maximise" }, if full { "\u{e923}" } else { "\u{e922}" }, WindowControlArea::Max))
            .child(button("win-close", "Close", "\u{e8bb}", WindowControlArea::Close))
            .into_any_element()
    }

    /// Three small drawings of the window, each with one edge filled: show or hide that panel.
    fn layout_buttons(&self, t: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let mut layout = div().flex().flex_none().gap(px(2.));
        for (dock, on) in [(Dock::Left, self.prefs.rail_open), (Dock::Bottom, self.prefs.term_open), (Dock::Right, self.prefs.agent_open)] {
            let (hover, fill) = (t.panel_2, if on { t.accent } else { t.line });
            let part = div().bg(fill).map(|el| if dock == Dock::Bottom { el.w_full().h(px(4.)) } else { el.w(px(4.)).h_full() });
            layout = layout.child(
                control(t, SharedString::from(format!("layout-{}", dock.name())), format!("{} panel", dock.name()))
                    .aria_toggled(if on { gpui::Toggled::True } else { gpui::Toggled::False })
                    .size(px(28.))
                    .rounded(px(widgets::R_SMALL))
                    .border_1()
                    .border_color(alpha(t.line, 0.))
                    .flex()
                    .items_center()
                    .justify_center()
                    .hover(move |style| style.bg(hover))
                    .tooltip(tip(t, format!("Show or hide the {} panel", dock.name().to_lowercase())))
                    .child(div().w(px(16.)).h(px(13.)).rounded(px(4.)).border_1().border_color(t.muted).flex().map(|el| match dock {
                        Dock::Left => el,
                        Dock::Right => el.justify_end(),
                        Dock::Bottom => el.items_end(),
                    }).child(part))
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.toggle_dock(dock);
                        cx.notify();
                    })),
            );
        }
        layout.into_any_element()
    }

    pub(crate) fn title_bar(&self, t: &Theme, window: &Window, cx: &mut Context<Self>) -> AnyElement {
        let folder = std::path::Path::new(&self.project_root).file_name().map(|name| name.to_string_lossy().into_owned()).unwrap_or_else(|| "InfaixCode".into());
        let mac = cfg!(target_os = "macos") && !window.is_fullscreen();
        div()
            .h(px(BAR_H))
            .flex_none()
            .flex()
            .items_center()
            .bg(t.bg_soft)
            .border_b_1()
            .border_color(t.line)
            .child(self.grip("grip-logo").pl(px(if mac { MAC_BUTTONS } else { 14. })).pr(px(10.)).flex_none().flex().items_center().child(img(self.logo(t, true)).h(px(30.)).w(px(14.))))
            .child(self.menu_bar(t, cx))
            .child(self.grip("grip-left").flex_1().min_w(px(12.)))
            .child(
                // The middle of the bar finds anything: files, commands, chats.
                control(t, "commands", "Search files, commands and chats")
                    .flex_shrink(1.)
                    .min_w(px(120.))
                    .w(px(360.))
                    .h(px(26.))
                    .px(px(10.))
                    .flex()
                    .items_center()
                    .gap(px(8.))
                    .rounded(px(widgets::R_SMALL))
                    .border_1()
                    .border_color(t.line)
                    .bg(t.panel)
                    .text_size(px(12.))
                    .text_color(t.muted)
                    .child(div().flex_1().truncate().child(folder))
                    .child(div().flex_none().child(widgets::shortcut("Ctrl+K")))
                    .on_click(cx.listener(|this, _, window, cx| {
                        this.open_menu(window, cx);
                        cx.notify();
                    })),
            )
            .child(self.grip("grip-right").flex_1().min_w(px(12.)))
            .child(
                div()
                    .flex_none()
                    .flex()
                    .items_center()
                    .gap(px(10.))
                    .pr(px(10.))
                    .when(self.tab == Tab::Dev, |el| el.child(self.layout_buttons(t, cx)))
                    .children(self.update_chip(t, cx))
                    .child(
                        control(t, "profile", "Profile and settings")
                            .tooltip(tip(t, "Profile and settings. Ctrl+,"))
                            .rounded_full()
                            .border_1()
                            .border_color(if self.tab == Tab::Settings { t.accent } else { alpha(t.line, 0.0) })
                            .child(avatar(t, self.prefs.initials(), 26.0, self.tab == Tab::Settings))
                            .on_click(cx.listener(|this, _, _, cx| {
                                this.set_tab(if this.tab == Tab::Settings { Tab::Dev } else { Tab::Settings });
                                cx.notify();
                            })),
                    ),
            )
            .when(cfg!(windows), |el| el.child(self.window_buttons(t, window, cx)))
            .into_any_element()
    }
}
