//! Model picker: one search box over every synced model. The gate keeps the list fresh by itself.
use super::*;
use widgets::{control, toggle};

const LIMIT: usize = 60;
const SHEET: (f32, f32) = (860., 520.);
const PROVIDERS: f32 = 190.;
/// How long a provider waits while the pointer looks like it is only crossing it.
pub(crate) const AIM_WAIT: Duration = Duration::from_millis(280);

/// Safe triangle: true while the pointer moves from `last` to `now` inside the triangle between `last` and the near
/// edge of the pane on the right. Then the rows it crosses on the way must not switch that pane.
fn heading_to_pane(last: (f32, f32), now: (f32, f32), edge_x: f32, top: f32, bottom: f32) -> bool {
    let (dx, dy) = (now.0 - last.0, now.1 - last.1);
    if dx <= 0. || last.0 >= edge_x {
        return false;
    }
    let y_at_edge = last.1 + dy / dx * (edge_x - last.0);
    (top..=bottom).contains(&y_at_edge)
}

/// Every typed word has to appear somewhere in the name, in any order.
pub(crate) fn matches(route: &str, query: &str) -> bool {
    let route = route.to_lowercase();
    query.to_lowercase().split_whitespace().all(|word| route.contains(word))
}

fn size_text(tokens: u64) -> String {
    if tokens >= 1_000_000 {
        format!("{:.1}M context", tokens as f64 / 1e6).replace(".0M", "M")
    } else {
        format!("{}k context", (tokens as f64 / 1000.).round())
    }
}

fn price_text(row: &ModelRow) -> String {
    match (row.price_in, row.price_out) {
        _ if row.free => "free".into(),
        (Some(input), Some(output)) => format!("${:.2} in, ${:.2} out per 1M", input * 1e6, output * 1e6),
        _ => "price unknown".into(),
    }
}

impl Shell {
    pub(crate) fn open_models(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let open = !self.model_open;
        self.close_sheets();
        self.model_open = open;
        self.pick = 0;
        self.provider = None;
        if self.model_open {
            self.sheet_opened();
            if matches!(self.engine, Engine::Ready) {
                self.send_cmd(Cmd::Models); // picks up anything the automatic sync added
            }
            self.model_query.update(cx, |input, cx| input.set_text("", cx));
            window.focus(&self.model_query.focus_handle(cx), cx);
        } else {
            window.focus(&self.composer.focus_handle(cx), cx);
        }
    }

    pub(crate) fn model_matches(&self, cx: &App) -> Vec<usize> {
        let query = self.model_query.read(cx).text().to_string();
        self.models.iter().enumerate().filter(|(_, row)| {
            (!self.model_free || row.free) && self.provider.as_deref().is_none_or(|p| provider_of(row) == p) && matches(&row.route, &query)
        }).map(|(i, _)| i).collect()
    }

    fn aim_provider(&mut self, provider: Option<String>, at: (f32, f32), window: &Window, cx: &mut Context<Self>) {
        let last = self.aim_last.replace(at).unwrap_or(at);
        if provider == self.provider {
            self.aim_wait = None;
            return;
        }
        let edge = (f32::from(window.viewport_size().width) - SHEET.0) / 2. + PROVIDERS;
        if heading_to_pane(last, at, edge, 64., 64. + SHEET.1) {
            if self.aim_wait.as_ref().is_none_or(|(waiting, _)| *waiting != provider) {
                self.aim_wait = Some((provider, Instant::now()));
            }
        } else {
            self.provider = provider;
            self.pick = 0;
            self.aim_wait = None;
        }
        cx.notify();
    }

    fn provider_column(&self, t: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let mut counts: Vec<(String, usize)> = Vec::new();
        for row in self.models.iter().filter(|row| !self.model_free || row.free) {
            match counts.iter_mut().find(|(name, _)| name == provider_of(row)) {
                Some((_, count)) => *count += 1,
                None => counts.push((provider_of(row).to_string(), 1)),
            }
        }
        let total = counts.iter().map(|(_, count)| count).sum();
        let rows = std::iter::once((None, total)).chain(counts.into_iter().map(|(name, count)| (Some(name), count)));
        div()
            .id("providers")
            .w(px(PROVIDERS))
            .flex_none()
            .py(px(6.))
            .border_r_1()
            .border_color(t.line)
            .overflow_y_scroll()
            .on_hover(cx.listener(|this, inside: &bool, _, cx| {
                if !inside {
                    // Reached the list on the right: whatever was only crossed stays unselected.
                    this.aim_wait = None;
                    this.aim_last = None;
                    cx.notify();
                }
            }))
            .children(rows.map(|(provider, count)| {
                let active = provider == self.provider;
                let name = provider.clone().unwrap_or_else(|| "All providers".into());
                let (hovered, clicked) = (provider.clone(), provider);
                control(t, SharedString::from(format!("provider-{name}")), format!("Show models from {name}"))
                    .px(px(14.))
                    .py(px(7.))
                    .border_1()
                    .border_color(alpha(t.line, 0.0))
                    .flex()
                    .items_center()
                    .gap(px(8.))
                    .when(active, |el| el.bg(t.panel_2).text_color(t.accent))
                    .child(div().flex_1().truncate().child(name))
                    .child(div().text_size(px(12.)).text_color(t.muted).child(format!("{count}")))
                    .on_mouse_move(cx.listener(move |this, event: &MouseMoveEvent, window, cx| {
                        let at = (f32::from(event.position.x), f32::from(event.position.y));
                        this.aim_provider(hovered.clone(), at, window, cx);
                    }))
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.provider = clicked.clone();
                        this.pick = 0;
                        this.aim_wait = None;
                        cx.notify();
                    }))
            }))
            .into_any_element()
    }

    pub(crate) fn choose_model(&mut self, index: usize, window: &mut Window, cx: &mut Context<Self>) {
        self.select_model(index);
        self.model_open = false;
        window.focus(&self.composer.focus_handle(cx), cx);
    }

    pub(crate) fn models_sheet(&self, t: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let found = self.model_matches(cx);
        let total = found.len();
        let mut list = div().flex().flex_col();
        if self.models.is_empty() {
            list = list.child(div().p(px(14.)).child(self.load_state(t, "models", "Loading models.", cx)));
        } else if found.is_empty() {
            list = list.child(div().p(px(14.)).text_color(t.muted).child("No model matches. Try fewer words, or turn off Free only."));
        }
        let pick = self.pick.min(total.min(LIMIT).saturating_sub(1));
        for (at, index) in found.into_iter().take(LIMIT).enumerate() {
            let row = &self.models[index];
            let hover = t.panel_2;
            let current = index == self.model_idx;
            list = list.child(
                control(t, SharedString::from(format!("model-row-{index}")), format!("Use {}", row.route))
                    .px(px(14.))
                    .py(px(7.))
                    .border_1()
                    .border_color(alpha(t.line, 0.0))
                    .flex()
                    .items_center()
                    .gap(px(12.))
                    .when(at == pick, |el| el.bg(hover))
                    .hover(move |style| style.bg(hover))
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .flex()
                            .flex_col()
                            .child(div().truncate().when(current, |el| el.text_color(t.accent)).child(row.label.clone()))
                            .child(div().truncate().font_family(MONO).text_size(px(11.)).text_color(t.muted).child(row.route.clone())),
                    )
                    .when_some(row.context, |el, tokens| el.child(div().flex_none().text_size(px(12.)).text_color(t.muted).child(size_text(tokens))))
                    .child(div().flex_none().w(px(170.)).flex().justify_end().text_size(px(12.)).text_color(if row.free { t.ok } else { t.muted }).child(price_text(row)))
                    .on_click(cx.listener(move |this, _, window, cx| {
                        this.choose_model(index, window, cx);
                        cx.notify();
                    })),
            );
        }
        let free = self.model_free;
        let sheet = div()
                    .id("model-sheet")
                    .role(gpui::Role::Dialog)
                    .aria_label("Choose a model")
                    .w(px(SHEET.0))
                    .h(px(SHEET.1))
                    .child(
                        div()
                            .px(px(10.))
                            .pb(px(10.))
                            .border_b_1()
                            .border_color(t.line)
                            .flex()
                            .items_center()
                            .gap(px(12.))
                            .child(div().flex_1().rounded(px(3.)).border_1().border_color(t.accent).overflow_hidden().child(self.model_query.clone()))
                            .child(div().text_size(px(12.)).text_color(t.muted).child("Free only"))
                            .child(toggle(t, "free-only", "Show free models only", free).on_click(cx.listener(|this, _, _, cx| {
                                this.model_free = !this.model_free;
                                this.pick = 0;
                                cx.notify();
                            }))),
                    )
                    .child(
                        div()
                            .flex_1()
                            .min_h_0()
                            .flex()
                            .child(self.provider_column(t, cx))
                            .child(div().id("model-list").flex_1().min_w_0().overflow_y_scroll().child(list)),
                    )
                    .child(
                        div()
                            .px(px(14.))
                            .py(px(6.))
                            .border_t_1()
                            .border_color(t.line)
                            .text_size(px(12.))
                            .text_color(t.muted)
                            .flex()
                            .items_center()
                            .justify_between()
                            .child(if total > LIMIT { format!("First {LIMIT} of {total}. Type to narrow it down.") } else { format!("{total} models. Up and Down to move, Enter to choose.") })
                            .child(ghost(t, "models-close", "Close").on_click(cx.listener(|this, _, window, cx| {
                                this.model_open = false;
                                window.focus(&this.composer.focus_handle(cx), cx);
                                cx.notify();
                            }))),
                    );
        self.backdrop(t, sheet, cx)
    }
}

fn provider_of(row: &ModelRow) -> &str {
    row.route.split('/').next().unwrap_or("")
}

#[cfg(test)]
mod tests {
    use super::{heading_to_pane, matches, size_text};

    #[test]
    fn moving_towards_the_pane_does_not_count_as_choosing() {
        let to_pane = |last, now| heading_to_pane(last, now, 200., 0., 500.);
        assert!(to_pane((100., 100.), (110., 115.)), "diagonally down and right");
        assert!(!to_pane((100., 100.), (100., 130.)), "straight down the list");
        assert!(!to_pane((100., 100.), (90., 120.)), "away from the pane");
        assert!(!to_pane((100., 100.), (101., 140.)), "so steep that it misses the pane");
    }


    #[test]
    fn finds_models_by_any_words_and_names_sizes() {
        assert!(matches("openrouter/deepseek/deepseek-chat", "deepseek router"));
        assert!(!matches("openrouter/deepseek/deepseek-chat", "deepseek r1"));
        assert_eq!(size_text(128_000), "128k context");
        assert_eq!(size_text(1_000_000), "1M context");
    }
}
