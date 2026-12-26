//! Model picker: one search box over every synced model. The gate keeps the list fresh by itself.
use super::*;
use chats::PickFor;
use widgets::{control, toggle};

const SHEET: (f32, f32) = (900., 560.);
const PROVIDERS: f32 = 200.;
const ROW_H: f32 = 46.;
/// Two entries of the left column that are not providers.
const FAVOURITES: &str = "favourites";
const RECENT: &str = "recent";
const KEEP_RECENT: usize = 6;
/// How long a provider waits while the pointer looks like it is only crossing it.
pub(crate) const AIM_WAIT: Duration = Duration::from_millis(280);

/// The name people know a provider by.
pub(crate) fn provider_name(kind: &str) -> String {
    match kind {
        "nvidia" => "NVIDIA",
        "openrouter" => "OpenRouter",
        "opencode-go" => "OpenCode Go",
        "ollama" => "Ollama",
        "lmstudio" => "LM Studio",
        "deepseek" => "DeepSeek",
        "openai" => "OpenAI",
        "experiential" => "Experiential Labs",
        "echo" => "Offline test",
        "agent" => "Other agents",
        order_view::AUTO => "Your order",
        other => other,
    }
    .to_string()
}

/// A line of the list: a heading, or a model by its place in the full list.
#[derive(Clone, Copy, PartialEq, Debug)]
enum Entry {
    Head(&'static str),
    Model(usize),
}

/// Favourites first in the order you gave them, then the free ones, then the rest.
fn arrange(found: &[usize], routes: &[&str], favourites: &[String], free: impl Fn(usize) -> bool) -> Vec<Entry> {
    let pick = |wanted: &[String]| -> Vec<usize> { wanted.iter().filter_map(|route| found.iter().copied().find(|i| routes[*i] == route)).collect() };
    let first = pick(favourites);
    let (second, rest): (Vec<usize>, Vec<usize>) = found.iter().copied().filter(|i| !first.contains(i)).partition(|i| free(*i));
    let mut out = Vec::new();
    for (head, part) in [("Favourites", first), ("Free", second), ("All models", rest)] {
        if !part.is_empty() {
            out.push(Entry::Head(head));
            out.extend(part.into_iter().map(Entry::Model));
        }
    }
    out
}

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
        _ if row.route.starts_with("agent/") => "its own plan".into(),
        (Some(input), Some(output)) => format!("${:.2} in, ${:.2} out per 1M", input * 1e6, output * 1e6),
        _ => "price unknown".into(),
    }
}

/// A line of the dropdown: favourites, free ones, then every provider under its own name.
#[derive(Clone, PartialEq, Debug)]
enum Choice {
    Head(String),
    /// A place in the order of Automatic, shown under it.
    Step(usize),
    Model(usize),
}

fn by_provider(entries: Vec<Entry>, provider: impl Fn(usize) -> String) -> Vec<Choice> {
    let (mut out, mut rest, mut in_rest) = (Vec::new(), Vec::new(), false);
    for entry in entries {
        match entry {
            Entry::Head("All models") => in_rest = true,
            Entry::Head(name) => out.push(Choice::Head(name.into())),
            Entry::Model(i) if in_rest => rest.push((provider(i), i)),
            Entry::Model(i) => out.push(Choice::Model(i)),
        }
    }
    rest.sort_by_key(|(name, _)| (name == "Offline test", name.to_lowercase()));
    let mut last = String::new();
    for (name, i) in rest {
        if name != last {
            out.push(Choice::Head(name.clone()));
            last = name;
        }
        out.push(Choice::Model(i));
    }
    out
}

impl Shell {
    // ---------- the dropdown over the message box ----------

    pub(crate) fn toggle_model_drop(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let open = !self.model_drop;
        self.close_sheets();
        if !open {
            return window.focus(&self.composer.focus_handle(cx), cx);
        }
        (self.model_drop, self.provider, self.picking) = (true, None, PickFor::Chat);
        if matches!(self.engine, Engine::Ready) {
            self.send_cmd(Cmd::Models);
            self.load_order(); // who is resting changes by the minute
        }
        self.model_query.update(cx, |input, cx| input.set_text("", cx));
        window.focus(&self.model_query.focus_handle(cx), cx);
        // Opens on the model in use.
        self.pick = self.drop_start(cx);
        self.drop_follow(cx);
    }

    /// The highlighted row to begin with: the model in use, or the best match once you type.
    pub(crate) fn drop_start(&self, cx: &App) -> usize {
        let searching = !self.model_query.read(cx).text().trim().is_empty();
        self.drop_models(cx).iter().position(|i| !searching && *i == self.model_idx).unwrap_or(0)
    }

    fn drop_choices(&self, cx: &App) -> Vec<Choice> {
        let mut choices = by_provider(self.model_entries(cx), |i| provider_name(provider_of(&self.models[i])));
        if self.model_query.read(cx).text().trim().is_empty() && matches!(choices.first(), Some(Choice::Model(i)) if self.models[*i].route == order_view::AUTO) {
            choices.splice(1..1, (0..self.order.steps.len()).map(Choice::Step));
        }
        choices
    }

    pub(crate) fn drop_models(&self, cx: &App) -> Vec<usize> {
        self.drop_choices(cx).into_iter().filter_map(|choice| if let Choice::Model(i) = choice { Some(i) } else { None }).collect()
    }

    pub(crate) fn drop_follow(&self, cx: &App) {
        let row = self.drop_choices(cx).iter().enumerate().filter(|(_, choice)| matches!(choice, Choice::Model(_))).nth(self.pick).map(|(at, _)| at);
        self.model_scroll.scroll_to_item(row.unwrap_or(0), gpui::ScrollStrategy::Center);
    }

    pub(crate) fn drop_choose(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(index) = self.drop_models(cx).get(self.pick).copied() {
            self.choose_model(index, window, cx);
        }
    }

    pub(crate) fn model_dropdown(&self, t: &Theme, cx: &mut Context<Self>) -> AnyElement {
        const LINE: f32 = 32.;
        let choices = self.drop_choices(cx);
        let (theme, picked) = (*t, self.drop_models(cx).get(self.pick).copied());
        let high = (choices.len() as f32 * LINE).clamp(LINE * 2., 340.);
        let list = if self.models.is_empty() {
            div().p(px(12.)).child(self.load_state(t, "models", "Loading models.", cx)).into_any_element()
        } else if choices.is_empty() {
            div().p(px(12.)).text_size(px(12.)).text_color(t.muted).child("No model matches. Try fewer words, or turn off Free only.").into_any_element()
        } else {
            gpui::uniform_list(
                "model-drop-list",
                choices.len(),
                cx.processor(move |this, range: std::ops::Range<usize>, _, cx| {
                    range
                        .filter_map(|at| choices.get(at))
                        .map(|choice| match choice {
                            Choice::Head(name) => div().h(px(LINE)).px(px(12.)).pb(px(4.)).flex().items_end().text_size(px(12.)).text_color(theme.muted).child(name.clone()).into_any_element(),
                            Choice::Model(index) if *index < this.models.len() => this.drop_row(&theme, *index, Some(*index) == picked, LINE, cx),
                            Choice::Step(at) => match this.order.steps.get(*at) {
                                Some(step) => div()
                                    .w_full()
                                    .h(px(LINE - 4.))
                                    .mb(px(4.))
                                    .pl(px(34.))
                                    .pr(px(12.))
                                    .flex()
                                    .items_center()
                                    .gap(px(8.))
                                    .text_size(px(12.))
                                    .text_color(theme.muted)
                                    .child(div().flex_none().child(format!("{}", at + 1)))
                                    .child(div().flex_1().min_w_0().truncate().child(this.model_name(&step.route)))
                                    .child(div().flex_none().child(if step.resting.is_empty() { provider_name(step.route.split('/').next().unwrap_or("")) } else { step.resting.clone() }))
                                    .into_any_element(),
                                None => div().h(px(LINE)).into_any_element(),
                            },
                            Choice::Model(_) => div().h(px(LINE)).into_any_element(),
                        })
                        .collect::<Vec<_>>()
                }),
            )
            .track_scroll(&self.model_scroll)
            .h(px(high))
            .into_any_element()
        };
        let foot = |id: &'static str, text: &'static str| ghost(t, id, text).px(px(8.)).py(px(3.)).text_size(px(12.));
        gpui::deferred(
            gpui::anchored().anchor(gpui::Anchor::BottomLeft).offset(point(px(0.), px(-4.))).snap_to_window_with_margin(px(8.)).child(
                div()
                    .id("model-drop")
                    .role(gpui::Role::Dialog)
                    .aria_label("Choose a model")
                    .occlude()
                    .w(px(340.))
                    .rounded(px(widgets::R_CARD))
                    .border_1()
                    .border_color(widgets::rim(&t))
                    .bg(widgets::lens(&t))
                    .shadow_lg()
                    .flex()
                    .flex_col()
                    .on_mouse_down_out(cx.listener(|this, _, window, cx| {
                        this.model_drop = false;
                        // The button below would open it again on the same click.
                        this.drop_closed = Some(Instant::now());
                        window.focus(&this.composer.focus_handle(cx), cx);
                        cx.notify();
                    }))
                    .child(div().p(px(8.)).border_b_1().border_color(t.line).child(div().rounded(px(widgets::R_SMALL)).border_1().border_color(t.line).overflow_hidden().child(self.model_query.clone())))
                    .child(list)
                    .child(
                        div()
                            .p(px(8.))
                            .border_t_1()
                            .border_color(t.line)
                            .flex()
                            .items_center()
                            .gap(px(6.))
                            .child(foot("drop-all", "Compare prices").tooltip(tip(t, "Every model with its price and size. Ctrl+Shift+M")).on_click(cx.listener(|this, _, window, cx| {
                                this.open_models(window, cx);
                                cx.notify();
                            })))
                            .child(foot("drop-key", "Add an API key").on_click(cx.listener(|this, _, _, cx| {
                                this.close_sheets();
                                this.section = "apikeys";
                                this.set_tab(Tab::Settings);
                                cx.notify();
                            })))
                            .child(div().flex_1())
                            .child(div().text_size(px(12.)).text_color(t.muted).child("Free only"))
                            .child(toggle(t, "drop-free", "Show free models only", self.model_free).on_click(cx.listener(|this, _, _, cx| {
                                this.model_free = !this.model_free;
                                this.pick = 0;
                                cx.notify();
                            }))),
                    ),
            ),
        )
        .with_priority(3)
        .into_any_element()
    }

    fn drop_row(&self, t: &Theme, index: usize, picked: bool, high: f32, cx: &mut Context<Self>) -> AnyElement {
        let row = &self.models[index];
        let (hover, bright) = (t.panel_2, t.accent);
        let current = index == self.model_idx;
        if row.route == order_view::AUTO {
            let empty = self.order.steps.is_empty();
            return control(t, "drop-auto", if empty { "Automatic. Set up your order first" } else { "Use Automatic: your order of models" })
                .h(px(high))
                .w_full()
                .px(px(12.))
                .border_1()
                .border_color(alpha(t.line, 0.))
                .flex()
                .items_center()
                .gap(px(8.))
                .text_size(px(13.))
                .when(picked, |el| el.bg(hover))
                .hover(move |style| style.bg(hover))
                .child(div().w(px(10.)).flex_none().text_color(t.accent).child(if current { "✓" } else { "" }))
                .child(div().flex_none().when(current, |el| el.text_color(t.accent)).child("Automatic"))
                .child(div().flex_1().min_w_0().truncate().flex().justify_end().text_size(px(12.)).text_color(t.muted).child(if empty { "Set up your order" } else { "carries on at a limit" }))
                .on_click(cx.listener(move |this, _, window, cx| {
                    this.choose_model(index, window, cx);
                    cx.notify();
                }))
                .into_any_element();
        }
        let loved = self.prefs.favourites.contains(&row.route);
        let route = row.route.clone();
        control(t, SharedString::from(format!("drop-{index}")), format!("Use {} from {}{}", row.label, provider_name(provider_of(row)), if current { ", in use" } else { "" }))
            .h(px(high))
            .w_full()
            .pl(px(12.))
            .pr(px(4.))
            .border_1()
            .border_color(alpha(t.line, 0.))
            .flex()
            .items_center()
            .gap(px(8.))
            .text_size(px(13.))
            .when(picked, |el| el.bg(hover))
            .hover(move |style| style.bg(hover))
            .tooltip(tip(t, format!("{}, {}", provider_name(provider_of(row)), price_text(row))))
            .child(div().w(px(10.)).flex_none().text_color(t.accent).child(if current { "✓" } else { "" }))
            .child(div().flex_1().min_w_0().truncate().when(current, |el| el.text_color(t.accent)).child(row.label.clone()))
            .when(row.free, |el| el.child(div().flex_none().text_size(px(12.)).text_color(t.ok).child("free")))
            .when_some(row.context, |el, tokens| el.child(div().flex_none().text_size(px(12.)).text_color(t.muted).child(size_text(tokens).replace(" context", ""))))
            .child(
                control(t, SharedString::from(format!("drop-star-{index}")), format!("{} {}", if loved { "Remove from favourites:" } else { "Add to favourites:" }, row.label))
                    .aria_toggled(if loved { gpui::Toggled::True } else { gpui::Toggled::False })
                    .flex_none()
                    .size(px(26.))
                    .flex()
                    .items_center()
                    .justify_center()
                    .rounded(px(widgets::R_SMALL))
                    .border_1()
                    .border_color(alpha(t.line, 0.))
                    .text_color(if loved { t.accent } else { t.muted })
                    .hover(move |style| style.text_color(bright))
                    .child(if loved { "★" } else { "☆" })
                    .on_click(cx.listener(move |this, _, _, cx| {
                        cx.stop_propagation();
                        this.toggle_favourite(route.clone());
                        cx.notify();
                    })),
            )
            .on_click(cx.listener(move |this, _, window, cx| {
                this.choose_model(index, window, cx);
                cx.notify();
            }))
            .into_any_element()
    }

    // ---------- the full list ----------

    pub(crate) fn open_models(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.open_models_for(PickFor::Chat, window, cx);
    }

    pub(crate) fn open_models_for(&mut self, what: PickFor, window: &mut Window, cx: &mut Context<Self>) {
        let open = !self.model_open;
        self.close_sheets();
        self.model_open = open;
        self.pick = 0;
        self.provider = None;
        self.picking = what;
        self.model_scroll.scroll_to_item(0, gpui::ScrollStrategy::Top);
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

    fn model_entries(&self, cx: &App) -> Vec<Entry> {
        let query = self.model_query.read(cx).text().to_string();
        let routes: Vec<&str> = self.models.iter().map(|row| row.route.as_str()).collect();
        let found: Vec<usize> = self
            .models
            .iter()
            .enumerate()
            .filter(|(_, row)| {
                if row.route == order_view::AUTO {
                    return false;
                }
                let place = match self.provider.as_deref() {
                    None => true,
                    Some(FAVOURITES) => self.prefs.favourites.contains(&row.route),
                    Some(RECENT) => self.prefs.recent_models.contains(&row.route),
                    Some(provider) => provider_of(row) == provider,
                };
                (!self.model_free || row.free) && place && matches(&format!("{} {}", provider_name(provider_of(row)), row.route), &query)
            })
            .map(|(i, _)| i)
            .collect();
        let mut entries = arrange(&found, &routes, &self.prefs.favourites, |i| self.models[i].free);
        // Automatic stands above everything, where it makes sense at all.
        let fits = self.provider.is_none() && !matches!(self.picking, PickFor::Compare | PickFor::Order) && matches("automatic your order", &query);
        if let Some(at) = self.models.iter().position(|row| fits && row.route == order_view::AUTO) {
            entries.insert(0, Entry::Model(at));
        }
        entries
    }

    /// The models on the list from top to bottom.
    pub(crate) fn model_matches(&self, cx: &App) -> Vec<usize> {
        self.model_entries(cx).into_iter().filter_map(|entry| if let Entry::Model(i) = entry { Some(i) } else { None }).collect()
    }

    /// Keeps the highlighted row in view while the arrow keys move it.
    pub(crate) fn follow_pick(&self, cx: &App) {
        let row = self.model_entries(cx).iter().enumerate().filter(|(_, entry)| matches!(entry, Entry::Model(_))).nth(self.pick).map(|(at, _)| at);
        if let Some(row) = row {
            self.model_scroll.scroll_to_item(row, gpui::ScrollStrategy::Center);
        }
    }

    /// The short list the Chat page turns through: favourites, recent ones, and the one in use.
    pub(crate) fn top_models(&self) -> Vec<usize> {
        let mut top: Vec<usize> = self.prefs.favourites.iter().chain(&self.prefs.recent_models).filter_map(|route| self.models.iter().position(|row| row.route == *route)).collect();
        if self.model_idx < self.models.len() {
            top.push(self.model_idx);
        }
        let mut seen = HashSet::new();
        top.retain(|i| seen.insert(*i));
        top
    }

    pub(crate) fn used_model(&mut self, route: &str) {
        if route == order_view::AUTO {
            return;
        }
        let recent = &mut self.prefs.recent_models;
        if recent.first().is_some_and(|first| first == route) {
            return;
        }
        recent.retain(|other| other != route);
        recent.insert(0, route.to_string());
        recent.truncate(KEEP_RECENT);
        self.save_prefs();
    }

    /// The list the engine keeps for this app and the command line.
    pub(crate) fn take_mine(&mut self, mine: &Value) {
        // Before this app has added its own, the shared list must not replace them.
        if !self.prefs.models_shared {
            return;
        }
        let list = |key: &str| mine[key].as_array().map(|rows| rows.iter().filter_map(Value::as_str).map(str::to_string).collect::<Vec<_>>());
        let (Some(favourites), Some(recent)) = (list("favourites"), list("recent")) else { return };
        if (&favourites, &recent) == (&self.prefs.favourites, &self.prefs.recent_models) {
            return;
        }
        (self.prefs.favourites, self.prefs.recent_models) = (favourites, recent);
        self.save_prefs();
        self.settle_carousel(true);
    }

    fn share_mine(&mut self, change: &str, route: &str) {
        self.send_cmd(Cmd::Side { method: "POST", path: "/v1/models/mine".into(), body: json!({ change: route }), what: "mine-kept".into() });
    }

    pub(crate) fn toggle_favourite(&mut self, route: String) {
        let list = &mut self.prefs.favourites;
        let known = list.iter().position(|other| *other == route);
        match known {
            Some(at) => drop(list.remove(at)),
            None => list.push(route.clone()),
        }
        self.share_mine(if known.is_some() { "remove" } else { "add" }, &route);
        self.save_prefs();
        self.settle_carousel(true);
    }

    pub(crate) fn favourite_first(&mut self, route: &str) {
        let list = &mut self.prefs.favourites;
        if let Some(at) = list.iter().position(|other| other == route) {
            let route = list.remove(at);
            list.insert(0, route);
        }
        self.share_mine("first", route);
        self.save_prefs();
        self.settle_carousel(true);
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
        for row in self.models.iter().filter(|row| row.route != order_view::AUTO && (!self.model_free || row.free)) {
            match counts.iter_mut().find(|(name, _)| name == provider_of(row)) {
                Some((_, count)) => *count += 1,
                None => counts.push((provider_of(row).to_string(), 1)),
            }
        }
        counts.sort_by_key(|(name, _)| (name == "echo", provider_name(name).to_lowercase()));
        let total = counts.iter().map(|(_, count)| count).sum();
        let known = |routes: &[String]| self.models.iter().filter(|row| (!self.model_free || row.free) && routes.contains(&row.route)).count();
        let own = [(FAVOURITES, known(&self.prefs.favourites)), (RECENT, known(&self.prefs.recent_models))];
        let rows = std::iter::once((None, total))
            .chain(own.into_iter().filter(|(_, count)| *count > 0).map(|(name, count)| (Some(name.to_string()), count)))
            .chain(counts.into_iter().map(|(name, count)| (Some(name), count)));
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
                let name = match provider.as_deref() {
                    None => "All models".to_string(),
                    Some(FAVOURITES) => "Favourites".into(),
                    Some(RECENT) => "Recent".into(),
                    Some(kind) => provider_name(kind),
                };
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
            .child(
                div().px(px(8.)).pt(px(10.)).flex().flex_col().gap(px(6.)).child(ghost(t, "add-provider", "Add an API key").text_size(px(12.)).tooltip(tip(t, "Opens Settings, API keys")).on_click(cx.listener(|this, _, _, cx| {
                    this.close_sheets();
                    this.section = "apikeys";
                    this.set_tab(Tab::Settings);
                    cx.notify();
                })))
                .child(ghost(t, "refresh-models", if self.syncing { "Refreshing" } else { "Refresh list" }).text_size(px(12.)).on_click(cx.listener(|this, _, _, cx| {
                    this.sync_models();
                    cx.notify();
                }))),
            )
            .into_any_element()
    }

    pub(crate) fn choose_model(&mut self, index: usize, window: &mut Window, cx: &mut Context<Self>) {
        let Some(route) = self.models.get(index).map(|row| row.route.clone()) else { return };
        (self.model_open, self.model_drop) = (false, false);
        if route == order_view::AUTO && self.order.steps.is_empty() {
            self.picking = PickFor::Chat;
            self.section = "models";
            self.set_tab(Tab::Settings);
            return;
        }
        match std::mem::take(&mut self.picking) {
            PickFor::Chat => {
                self.chats.rivals.retain(|rival| rival.route != route);
                self.select_model(index);
            }
            PickFor::Compare => self.add_rival(route),
            PickFor::Default => {
                self.prefs.default_model = route;
                self.save_prefs();
                self.select_model(index);
                return;
            }
            PickFor::Order => return self.try_for_order(route),
            PickFor::Mate(id) => {
                self.set_mate_model(&id, route);
                return;
            }
        }
        window.focus(&self.composer.focus_handle(cx), cx);
    }

    fn model_row(&self, t: &Theme, index: usize, picked: bool, cx: &mut Context<Self>) -> AnyElement {
        let row = &self.models[index];
        let (hover, bright) = (t.panel_2, t.accent);
        let current = index == self.model_idx;
        let loved = self.prefs.favourites.contains(&row.route);
        let route = row.route.clone();
        control(t, SharedString::from(format!("model-row-{index}")), format!("Use {} from {}", row.label, provider_name(provider_of(row))))
            .h(px(ROW_H))
            .w_full()
            .pl(px(6.))
            .pr(px(14.))
            .border_1()
            .border_color(alpha(t.line, 0.0))
            .flex()
            .items_center()
            .gap(px(8.))
            .when(picked, |el| el.bg(hover))
            .hover(move |style| style.bg(hover))
            .child(
                control(t, SharedString::from(format!("star-{index}")), format!("{} {}", if loved { "Remove from favourites:" } else { "Add to favourites:" }, row.label))
                    .aria_toggled(if loved { gpui::Toggled::True } else { gpui::Toggled::False })
                    .flex_none()
                    .size(px(30.))
                    .flex()
                    .items_center()
                    .justify_center()
                    .rounded(px(widgets::R_SMALL))
                    .border_1()
                    .border_color(alpha(t.line, 0.))
                    .text_size(px(16.))
                    .text_color(if loved { t.accent } else { t.muted })
                    .hover(move |style| style.text_color(bright))
                    .child(if loved { "★" } else { "☆" })
                    .on_click(cx.listener(move |this, _, _, cx| {
                        cx.stop_propagation();
                        this.toggle_favourite(route.clone());
                        cx.notify();
                    })),
            )
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .flex()
                    .flex_col()
                    .child(div().truncate().text_size(px(13.)).when(current, |el| el.text_color(t.accent)).child(row.label.clone()))
                    .child(div().truncate().text_size(px(12.)).text_color(t.muted).child(provider_name(provider_of(row)))),
            )
            .when(current, |el| el.child(div().flex_none().text_size(px(12.)).text_color(t.accent).child("in use")))
            .when_some(row.context, |el, tokens| el.child(div().flex_none().text_size(px(12.)).text_color(t.muted).child(size_text(tokens))))
            .child(div().flex_none().w(px(170.)).flex().justify_end().text_size(px(12.)).text_color(if row.free { t.ok } else { t.muted }).child(price_text(row)))
            .on_click(cx.listener(move |this, _, window, cx| {
                this.choose_model(index, window, cx);
                cx.notify();
            }))
            .into_any_element()
    }

    pub(crate) fn models_sheet(&self, t: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let entries = self.model_entries(cx);
        let total = entries.iter().filter(|entry| matches!(entry, Entry::Model(_))).count();
        let list = if self.models.is_empty() {
            div().p(px(14.)).child(self.load_state(t, "models", "Loading models.", cx)).into_any_element()
        } else if total == 0 {
            div().p(px(14.)).text_color(t.muted).child(if self.provider.as_deref() == Some(FAVOURITES) { "No favourites here. Press the star beside a model." } else { "No model matches. Try fewer words, or turn off Free only." }).into_any_element()
        } else {
            let (theme, picked) = (*t, self.model_matches(cx).get(self.pick.min(total - 1)).copied());
            gpui::uniform_list(
                "model-list",
                entries.len(),
                cx.processor(move |this, range: std::ops::Range<usize>, _, cx| {
                    // Only the rows on screen are built, so hundreds of models cost nothing.
                    range
                        .filter_map(|at| entries.get(at))
                        .map(|entry| match *entry {
                            Entry::Head(name) => div().h(px(ROW_H)).px(px(14.)).pb(px(6.)).flex().items_end().text_size(px(12.)).text_color(theme.muted).child(name).into_any_element(),
                            Entry::Model(index) if index < this.models.len() => this.model_row(&theme, index, Some(index) == picked, cx),
                            Entry::Model(_) => div().h(px(ROW_H)).into_any_element(),
                        })
                        .collect::<Vec<_>>()
                }),
            )
            .track_scroll(&self.model_scroll)
            .size_full()
            .into_any_element()
        };
        let free = self.model_free;
        let title = match &self.picking {
            PickFor::Order => "Add a model to your order".into(),
            PickFor::Chat => "Choose a model",
            PickFor::Compare => "Choose a model to compare with",
            PickFor::Default => "Choose the model new chats start with",
            PickFor::Mate(_) => "Choose this teammate's model",
        };
        let sheet = div()
            .id("model-sheet")
            .role(gpui::Role::Dialog)
            .aria_label(title)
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
                    .child(div().px(px(4.)).font_weight(FontWeight::SEMIBOLD).child(title))
                    .child(div().flex_1().rounded(px(widgets::R_SMALL)).border_1().border_color(t.accent).overflow_hidden().child(self.model_query.clone()))
                    .child(div().text_size(px(12.)).text_color(t.muted).child("Free only"))
                    .child(toggle(t, "free-only", "Show free models only", free).on_click(cx.listener(|this, _, _, cx| {
                        this.model_free = !this.model_free;
                        this.pick = 0;
                        cx.notify();
                    }))),
            )
            .child(div().flex_1().min_h_0().flex().child(self.provider_column(t, cx)).child(div().flex_1().min_w_0().h_full().child(list)))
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
                    .child(format!("{total} models. Up and Down to move, Enter to choose, the star keeps one on top."))
                    .child(ghost(t, "models-close", "Close").on_click(cx.listener(|this, _, window, cx| {
                        this.model_open = false;
                        window.focus(&this.composer.focus_handle(cx), cx);
                        cx.notify();
                    }))),
            );
        self.backdrop(t, sheet, cx)
    }
}

pub(crate) fn provider_of(row: &ModelRow) -> &str {
    row.route.split('/').next().unwrap_or("")
}

#[cfg(test)]
mod tests {
    use super::{Entry, arrange, heading_to_pane, matches, size_text};

    #[test]
    fn favourites_come_first_and_nothing_shows_twice() {
        let routes = ["a", "b", "c", "d"];
        let own = |list: &[&str]| list.iter().map(|route| route.to_string()).collect::<Vec<_>>();
        let rows = arrange(&[0, 1, 2, 3], &routes, &own(&["d", "gone", "b"]), |i| i < 2);
        assert_eq!(rows, [Entry::Head("Favourites"), Entry::Model(3), Entry::Model(1), Entry::Head("Free"), Entry::Model(0), Entry::Head("All models"), Entry::Model(2)]);
        assert_eq!(arrange(&[2], &routes, &own(&["d"]), |_| false), [Entry::Head("All models"), Entry::Model(2)], "a search leaves out what does not match");
    }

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
