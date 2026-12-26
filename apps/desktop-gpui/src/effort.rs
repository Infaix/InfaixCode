//! How long a model thinks before it answers. The levels come from the model's own provider, so a model that
//! reports none has no control here.
use super::*;
use widgets::control;

pub(crate) fn name(level: &str) -> String {
    match level {
        "none" => "Off".into(),
        "xhigh" => "Extra high".into(),
        "on" => "On".into(),
        other => other.chars().next().map(|first| first.to_uppercase().collect::<String>() + &other[first.len_utf8()..]).unwrap_or_default(),
    }
}

pub(crate) fn about(level: &str) -> &'static str {
    match level {
        "none" => "Answers at once",
        "minimal" => "Hardly thinks. Quickest and cheapest",
        "low" => "A short look first. For small changes",
        "medium" => "For everyday work",
        "high" => "Thinks longer. For bugs and design",
        "xhigh" => "Thinks much longer",
        "max" => "As long as it can. Slowest and uses the most",
        "on" => "Thinks before it answers",
        _ => "",
    }
}

impl Shell {
    fn effort_row(&self) -> Option<&ModelRow> {
        self.models.get(self.model_idx).filter(|row| !row.efforts.is_empty())
    }

    pub(crate) fn efforts(&self) -> &[String] {
        self.effort_row().map_or(&[], |row| &row.efforts)
    }

    /// None goes back to what the model does by itself.
    pub(crate) fn set_effort(&mut self, level: Option<String>) {
        let Some(row) = self.models.get_mut(self.model_idx) else { return };
        let before = std::mem::replace(&mut row.effort, level.clone());
        let route = row.route.clone();
        self.effort_undo = Some((route.clone(), before));
        self.send_cmd(Cmd::Side { method: "PUT", path: "/v1/models/effort".into(), body: json!({ "model": route, "level": level }), what: "effort".into() });
    }

    /// The engine said no: show again what is really set.
    pub(crate) fn effort_answer(&mut self, answer: Result<Value, String>) {
        let undo = self.effort_undo.take();
        let Err(err) = answer else { return };
        if let Some((route, before)) = undo && let Some(row) = self.models.iter_mut().find(|row| row.route == route) {
            row.effort = before;
        }
        self.toast(format!("The effort level was not changed: {err}"), Tone::Danger);
    }

    pub(crate) fn effort_button(&self, t: &Theme, compact: bool, cx: &mut Context<Self>) -> Option<AnyElement> {
        let row = self.effort_row()?;
        let now = row.effort.as_ref().or(row.effort_default.as_ref()).map_or("Auto".to_string(), |level| name(level));
        Some(
            ghost(t, "effort", format!("{now}  ▾"))
                .aria_label(format!("Effort: {now}. Choose how long the model thinks"))
                .aria_expanded(self.effort_open)
                .flex_none()
                .when(compact, |el| el.px(px(8.)).text_size(px(12.)))
                .tooltip(tip(t, "Effort: how long the model thinks before it answers"))
                .on_click(cx.listener(|this, _, _, cx| {
                    this.effort_open = !this.effort_open;
                    cx.notify();
                }))
                .into_any_element(),
        )
    }

    /// The levels side by side, above the buttons of the message box.
    pub(crate) fn effort_choices(&self, t: &Theme, cx: &mut Context<Self>) -> Option<AnyElement> {
        let row = self.effort_row().filter(|_| self.effort_open)?;
        let chosen = row.effort.clone();
        let own = row.effort_default.as_ref().map_or("Auto".to_string(), |level| format!("Auto ({})", name(level)));
        let choice = |level: Option<String>, text: String, hint: &'static str| {
            let on = chosen == level;
            let hover = t.panel_2;
            control(t, SharedString::from(format!("effort-{}", level.as_deref().unwrap_or("auto"))), text.clone())
                .role(gpui::Role::RadioButton)
                .aria_selected(on)
                .px(px(10.))
                .py(px(4.))
                .rounded(px(widgets::R_SMALL))
                .border_1()
                .border_color(if on { t.accent } else { t.edge() })
                .when(on, |el| el.bg(alpha(t.accent, 0.18)))
                .hover(move |style| style.bg(hover))
                .text_size(px(12.))
                .tooltip(tip(t, hint))
                .child(text)
                .on_click(cx.listener(move |this, _, window, cx| {
                    this.set_effort(level.clone());
                    this.effort_open = false;
                    window.focus(&this.composer.focus_handle(cx), cx);
                    cx.notify();
                }))
        };
        Some(
            div()
                .id("effort-levels")
                .role(gpui::Role::RadioGroup)
                .aria_label("Effort")
                .flex()
                .flex_wrap()
                .items_center()
                .gap(px(6.))
                .px(px(10.))
                .pb(px(8.))
                .child(div().pr(px(4.)).text_size(px(12.)).text_color(t.muted).child("Effort"))
                .child(choice(None, own, "What the model does by itself"))
                .children(row.efforts.iter().map(|level| choice(Some(level.clone()), name(level), about(level))))
                .into_any_element(),
        )
    }
}
