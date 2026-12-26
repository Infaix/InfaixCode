//! Where the parts of the Dev tab sit. Every part is a tab in the left, right or bottom dock. Drag a tab to another
//! dock or right-click it to move it; drag the edges to resize. The places are kept in the settings.
use super::*;
use crate::workspace::Pane;
use serde::{Deserialize, Serialize};
use widgets::control;

#[derive(Clone, Copy, PartialEq, Eq, Debug, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum View {
    Files,
    Search,
    Git,
    Extensions,
    Outline,
    Agent,
    Terminal,
    Activity,
    Problems,
}

pub const VIEWS: [View; 9] = [View::Files, View::Search, View::Git, View::Extensions, View::Outline, View::Agent, View::Terminal, View::Activity, View::Problems];

impl View {
    pub fn name(self) -> &'static str {
        match self {
            View::Files => "Files",
            View::Search => "Search",
            View::Git => "Git",
            View::Extensions => "Extensions",
            View::Outline => "Outline",
            View::Agent => "Agent",
            View::Terminal => "Terminal",
            View::Activity => "Activity",
            View::Problems => "Problems",
        }
    }

    pub fn about(self) -> &'static str {
        match self {
            View::Files => "Files in this folder",
            View::Search => "Search and replace in all files. Ctrl+Shift+F",
            View::Git => "Changes, commits and branches. Ctrl+Shift+G",
            View::Extensions => "Themes, snippets and agent tools. Ctrl+Shift+X",
            View::Outline => "Functions and types in this file. Ctrl+Shift+O",
            View::Agent => "Talk to the agent. Ctrl+L",
            View::Terminal => "Your own terminal. Ctrl+J",
            View::Activity => "What the agent did, step by step",
            View::Problems => "Errors and warnings from language servers",
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug, Hash)]
pub enum Dock {
    Left,
    Right,
    Bottom,
}

pub const DOCKS: [Dock; 3] = [Dock::Left, Dock::Right, Dock::Bottom];

impl Dock {
    pub fn name(self) -> &'static str {
        match self {
            Dock::Left => "Left",
            Dock::Right => "Right",
            Dock::Bottom => "Bottom",
        }
    }
}

/// Which views each dock holds, in order, and the one in front.
#[derive(Clone, Serialize, Deserialize, PartialEq, Debug)]
#[serde(default)]
pub struct Places {
    pub left: Vec<View>,
    pub right: Vec<View>,
    pub bottom: Vec<View>,
    pub front: Vec<View>,
}

impl Default for Places {
    fn default() -> Self {
        Self {
            left: vec![View::Files, View::Search, View::Git, View::Extensions, View::Outline],
            right: vec![View::Agent],
            bottom: vec![View::Terminal, View::Activity, View::Problems],
            front: vec![View::Files, View::Agent, View::Terminal],
        }
    }
}

impl Places {
    pub fn of(&self, dock: Dock) -> &Vec<View> {
        match dock {
            Dock::Left => &self.left,
            Dock::Right => &self.right,
            Dock::Bottom => &self.bottom,
        }
    }

    fn of_mut(&mut self, dock: Dock) -> &mut Vec<View> {
        match dock {
            Dock::Left => &mut self.left,
            Dock::Right => &mut self.right,
            Dock::Bottom => &mut self.bottom,
        }
    }

    pub fn dock_of(&self, view: View) -> Dock {
        DOCKS.into_iter().find(|dock| self.of(*dock).contains(&view)).unwrap_or(Dock::Left)
    }

    pub fn front_of(&self, dock: Dock) -> Option<View> {
        let views = self.of(dock);
        views.iter().copied().find(|view| self.front.contains(view)).or(views.first().copied())
    }

    pub fn bring(&mut self, view: View) {
        let mates = self.of(self.dock_of(view)).clone();
        self.front.retain(|other| !mates.contains(other));
        self.front.push(view);
    }

    /// Puts a view into a dock, before another view or at the end.
    pub fn place(&mut self, view: View, dock: Dock, before: Option<View>) {
        if before == Some(view) {
            return;
        }
        for other in DOCKS {
            self.of_mut(other).retain(|known| *known != view);
        }
        self.front.retain(|known| *known != view);
        let list = self.of_mut(dock);
        let at = before.and_then(|before| list.iter().position(|known| *known == before)).unwrap_or(list.len());
        list.insert(at, view);
        self.bring(view);
    }

    /// A settings file from another version or edited by hand still gives every view exactly one place.
    pub fn repair(&mut self) {
        let mut seen = HashSet::new();
        for dock in DOCKS {
            self.of_mut(dock).retain(|view| seen.insert(*view));
        }
        let usual = Places::default();
        for view in VIEWS {
            if !seen.contains(&view) {
                self.of_mut(usual.dock_of(view)).push(view);
            }
        }
        let front: Vec<View> = DOCKS.into_iter().filter_map(|dock| self.front_of(dock)).collect();
        self.front = front;
    }
}

/// What a dragged tab looks like under the pointer.
struct Carried(View, Theme);

impl Render for Carried {
    fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        div().px(px(10.)).py(px(5.)).rounded(px(widgets::R_SMALL)).bg(self.1.panel_2).border_1().border_color(self.1.accent).text_size(px(12.)).font_family(UI).text_color(self.1.text).child(self.0.name())
    }
}

impl Shell {
    fn is_open(&self, dock: Dock) -> bool {
        match dock {
            Dock::Left => self.prefs.rail_open,
            Dock::Right => self.prefs.agent_open,
            Dock::Bottom => self.prefs.term_open,
        }
    }

    pub(crate) fn set_open(&mut self, dock: Dock, open: bool) {
        match dock {
            Dock::Left => self.prefs.rail_open = open,
            Dock::Right => self.prefs.agent_open = open,
            Dock::Bottom => self.prefs.term_open = open,
        }
        self.save_prefs();
    }

    pub(crate) fn toggle_dock(&mut self, dock: Dock) {
        self.set_tab(Tab::Dev);
        self.set_open(dock, !self.is_open(dock));
    }

    pub(crate) fn shows(&self, view: View) -> bool {
        let dock = self.prefs.places.dock_of(view);
        self.tab == Tab::Dev && self.is_open(dock) && self.prefs.places.front_of(dock) == Some(view)
    }

    /// Brings a view to the front, opens its dock and gives it the keyboard.
    pub(crate) fn show_view(&mut self, view: View, window: &mut Window, cx: &mut Context<Self>) {
        self.set_tab(Tab::Dev);
        self.prefs.places.bring(view);
        self.set_open(self.prefs.places.dock_of(view), true);
        self.view_shown(view, cx);
        match view {
            View::Agent => window.focus(&self.composer.focus_handle(cx), cx),
            View::Terminal => window.focus(&self.space.term_focus.clone(), cx),
            View::Search => window.focus(&self.studio.query.focus_handle(cx), cx),
            View::Git => window.focus(&self.studio.message.focus_handle(cx), cx),
            View::Extensions => window.focus(&self.studio.ext_query.focus_handle(cx), cx),
            _ => {}
        }
        cx.notify();
    }

    fn view_shown(&mut self, view: View, cx: &mut Context<Self>) {
        match view {
            View::Activity => self.activity.stale = true,
            View::Git => self.git_changed(),
            View::Extensions if self.studio.ext_found.is_none() => {
                self.load_installed();
                self.load_shelf(cx);
            }
            _ => {}
        }
    }

    /// Hides a view that is in front, shows it otherwise.
    pub(crate) fn toggle_view(&mut self, view: View, window: &mut Window, cx: &mut Context<Self>) {
        if self.shows(view) {
            self.set_open(self.prefs.places.dock_of(view), false);
            self.focus_main(window, cx);
            cx.notify();
        } else {
            self.show_view(view, window, cx);
        }
    }

    pub(crate) fn move_view(&mut self, view: View, dock: Dock, before: Option<View>, cx: &mut Context<Self>) {
        self.prefs.places.place(view, dock, before);
        self.set_open(dock, true);
        self.studio.moving = None;
        cx.notify();
    }

    fn view_body(&mut self, view: View, t: &Theme, window: &Window, cx: &mut Context<Self>) -> AnyElement {
        match view {
            View::Files => self.rail(t, cx),
            View::Search => self.search_view(t, cx),
            View::Git => self.git_view(t, cx),
            View::Extensions => self.extensions_view(t, cx),
            View::Outline => self.outline_view(t, cx),
            View::Agent => self.agent_bar(t, cx),
            View::Terminal => {
                if self.space.terminals.is_empty() {
                    self.space.terminals.push(UserTerminal::start(&self.project_root));
                }
                self.terminal_pane(t, window, cx)
            }
            View::Activity => {
                self.refresh_activity();
                self.activity_pane(t, cx)
            }
            View::Problems => self.problems_view(t, cx),
        }
    }

    fn view_badge(&self, view: View) -> Option<usize> {
        let count = match view {
            View::Git => ["staged", "changes", "conflicts"].iter().map(|key| self.studio.status.as_ref().and_then(|status| status[*key].as_array()).map_or(0, Vec::len)).sum(),
            View::Problems => self.all_problems().values().map(Vec::len).sum(),
            _ => 0,
        };
        (count > 0).then_some(count)
    }

    pub(crate) fn dock(&mut self, dock: Dock, t: &Theme, window: &Window, cx: &mut Context<Self>) -> AnyElement {
        let views = self.prefs.places.of(dock).clone();
        let front = self.prefs.places.front_of(dock);
        let mut tabs = div().id("dock-tabs").role(gpui::Role::TabList).h(px(34.)).flex_none().flex().items_center().px(px(4.)).border_b_1().border_color(t.line).overflow_x_scroll();
        let (hover, drop, theme) = (t.panel, t.accent, *t);
        for view in views {
            let on = front == Some(view);
            tabs = tabs.child(
                control(t, view.name(), view.name())
                    .role(gpui::Role::Tab)
                    .aria_selected(on)
                    .h_full()
                    .flex_none()
                    .flex()
                    .items_center()
                    .gap(px(5.))
                    .px(px(7.))
                    .border_b_2()
                    .border_color(alpha(t.accent, if on { 1. } else { 0. }))
                    .text_size(px(12.))
                    .text_color(if on { t.text } else { t.muted })
                    .hover(move |style| style.bg(hover))
                    .tooltip(tip(t, format!("{}. Drag it to another edge to move it.", view.about())))
                    .child(view.name())
                    .children(self.view_badge(view).map(|count| div().px(px(4.)).rounded(px(widgets::R_SMALL)).bg(t.panel_2).text_size(px(11.)).text_color(t.text).child(if count > 99 { "99+".to_string() } else { count.to_string() })))
                    .on_drag(view, move |view, _, _, cx| cx.new(|_| Carried(*view, theme)))
                    .drag_over::<View>(move |style, _, _, _| style.bg(alpha(drop, 0.25)))
                    .on_drop(cx.listener(move |this, dragged: &View, _, cx| {
                        cx.stop_propagation();
                        this.move_view(*dragged, dock, Some(view), cx);
                    }))
                    .on_mouse_down(MouseButton::Right, cx.listener(move |this, event: &MouseDownEvent, _, cx| {
                        this.studio.moving = Some((view, event.position));
                        cx.notify();
                    }))
                    .on_click(cx.listener(move |this, _, window, cx| this.show_view(view, window, cx))),
            );
        }
        let body = match front {
            Some(view) => self.view_body(view, t, window, cx),
            None => div().p(px(14.)).text_size(px(12.)).text_color(t.muted).child("Nothing here. Drag a tab to this place, or reset the layout in the View menu.").into_any_element(),
        };
        div()
            .id(dock.name())
            .map(|el| match dock {
                Dock::Left => el.w(px(self.prefs.rail_w)).h_full(),
                Dock::Right => el.w(px(self.prefs.agent_w)).h_full(),
                Dock::Bottom => el.h(px(self.prefs.term_h)).w_full(),
            })
            .flex_none()
            .flex()
            .flex_col()
            .overflow_hidden()
            .bg(t.bg_soft)
            .drag_over::<View>(move |style, _, _, _| style.bg(alpha(drop, 0.08)))
            .on_drop(cx.listener(move |this, view: &View, _, cx| this.move_view(*view, dock, None, cx)))
            .child(tabs)
            .child(div().flex_1().min_h_0().child(body))
            .into_any_element()
    }

    pub(crate) fn dev_view(&mut self, t: &Theme, window: &Window, cx: &mut Context<Self>) -> AnyElement {
        // In a narrow window the left dock gives way first, so the editor keeps a usable width.
        let wide = f32::from(window.viewport_size().width);
        let right = self.prefs.agent_open;
        let left = self.prefs.rail_open && wide - if right { self.prefs.agent_w } else { 0. } - self.prefs.rail_w > 360.;
        let carrying = cx.has_active_drag();
        // While a tab is in the air, closed docks show where it can go.
        let slot = |dock: Dock, t: &Theme, cx: &mut Context<Self>| {
            let drop = t.accent;
            div()
                .id(SharedString::from(format!("slot-{}", dock.name())))
                .flex_none()
                .map(|el| if dock == Dock::Bottom { el.h(px(56.)).w_full() } else { el.w(px(56.)).h_full() })
                .flex()
                .items_center()
                .justify_center()
                .bg(alpha(t.accent, 0.08))
                .border_1()
                .border_color(alpha(t.accent, 0.5))
                .text_size(px(12.))
                .text_color(t.muted)
                .drag_over::<View>(move |style, _, _, _| style.bg(alpha(drop, 0.25)))
                .on_drop(cx.listener(move |this, view: &View, _, cx| this.move_view(*view, dock, None, cx)))
                .child(dock.name())
        };
        let bottom = self.prefs.term_open;
        div()
            .size_full()
            .flex()
            .when(!left && carrying, |el| el.child(slot(Dock::Left, t, cx)))
            .when(left, |el| el.child(self.dock(Dock::Left, t, window, cx)).child(self.divider(t, Pane::Rail, cx)))
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .flex()
                    .flex_col()
                    .child(self.tab_strip(t, cx))
                    .child(self.editors(t, cx))
                    .when(!bottom && carrying, |el| el.child(slot(Dock::Bottom, t, cx)))
                    .when(bottom, |el| el.child(self.divider(t, Pane::Terminal, cx)).child(self.dock(Dock::Bottom, t, window, cx))),
            )
            .when(right, |el| el.child(self.divider(t, Pane::Agent, cx)).child(self.dock(Dock::Right, t, window, cx)))
            .when(!right && carrying, |el| el.child(slot(Dock::Right, t, cx)))
            .into_any_element()
    }

    /// The small menu of a right-clicked tab.
    pub(crate) fn move_menu(&self, t: &Theme, cx: &mut Context<Self>) -> Option<AnyElement> {
        let (view, at) = self.studio.moving?;
        let here = self.prefs.places.dock_of(view);
        let rows = DOCKS.into_iter().filter(|dock| *dock != here).map(|dock| {
            menubar::row(t, SharedString::from(format!("move-{}", dock.name())), format!("Move {} to the {}", view.name(), dock.name().to_lowercase()), "").on_click(cx.listener(move |this, _, _, cx| this.move_view(view, dock, None, cx)))
        });
        let rows: Vec<_> = rows.collect();
        Some(menubar::popup(t, at, rows, cx.listener(|this, _: &MouseDownEvent, _, cx| {
            this.studio.moving = None;
            cx.notify();
        })))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_view_always_has_one_place() {
        let mut places = Places::default();
        places.place(View::Agent, Dock::Left, Some(View::Search));
        assert_eq!(places.left[..3], [View::Files, View::Agent, View::Search]);
        assert!(places.right.is_empty() && places.front_of(Dock::Right).is_none());
        assert_eq!(places.front_of(Dock::Left), Some(View::Agent));
        places.place(View::Agent, Dock::Left, Some(View::Agent));
        assert_eq!(places.left.iter().filter(|view| **view == View::Agent).count(), 1);
        places.bring(View::Git);
        assert_eq!(places.front_of(Dock::Left), Some(View::Git));
        assert_eq!(places.front_of(Dock::Bottom), Some(View::Terminal));

        let mut odd: Places = serde_json::from_str(r#"{"left":["git","git"],"right":["git"],"bottom":[]}"#).unwrap();
        odd.repair();
        let mut all: Vec<View> = DOCKS.iter().flat_map(|dock| odd.of(*dock).clone()).collect();
        assert_eq!(all.len(), VIEWS.len());
        all.dedup();
        assert_eq!(all.len(), VIEWS.len());
        assert_eq!(odd.left[0], View::Git);
    }
}
