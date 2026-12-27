//! The Stats page: tokens per day and period, by tool, provider and model, what they would cost, skills, achievements
//! and the pet. The engine does the counting; numbers that are guesses say so.
use super::*;
use studio::{Shelf, Tag, s};
use widgets::{glass, radio, tag, toggle};

#[derive(Clone, Copy, PartialEq, Debug)]
pub(crate) enum Page {
    Usage,
    Skills,
    Achievements,
    Pet,
    Tools,
}

const PAGES: [(Page, &str); 5] = [(Page::Usage, "Usage"), (Page::Skills, "Skills"), (Page::Achievements, "Achievements"), (Page::Pet, "Pet"), (Page::Tools, "What is counted")];
const PERIODS: [(&str, &str); 4] = [("today", "Today"), ("week", "This week"), ("month", "This month"), ("all", "All time")];
const PER_PAGE: usize = 12;

pub(crate) struct Stats {
    pub page: Page,
    report: Option<Value>,
    pub error: Option<String>,
    period: &'static str,
    day: Option<String>,
    source: String,
    all_models: bool,
    as_list: bool,
    only_used: bool,
    skill_page: usize,
    asked: Instant,
    waiting: bool,
    /// The model that gets a price from you: provider and name.
    pricing: Option<(String, String)>,
    pub query: Entity<TextInput>,
    pub price_in: Entity<TextInput>,
    pub price_out: Entity<TextInput>,
}

impl Stats {
    pub fn new(mut field: impl FnMut(&str) -> Entity<TextInput>) -> Self {
        Self {
            page: Page::Usage,
            report: None,
            error: None,
            period: "week",
            day: None,
            source: String::new(),
            all_models: false,
            as_list: false,
            only_used: true,
            skill_page: 0,
            asked: Instant::now(),
            waiting: false,
            pricing: None,
            query: field("Search skills"),
            price_in: field("Input, e.g. 3"),
            price_out: field("Output, e.g. 15"),
        }
    }
}

// ---- numbers and days ----

/// 3.2B, 45.1M, 820K, 312.
pub(crate) fn short(n: f64) -> String {
    let (size, sign) = match n {
        n if n >= 999_500_000. => (1e9, "B"),
        n if n >= 999_500. => (1e6, "M"),
        n if n >= 1000. => (1e3, "K"),
        _ => return format!("{n:.0}"),
    };
    let n = n / size;
    if n < 10. { format!("{n:.2}{sign}") } else if n < 100. { format!("{n:.1}{sign}") } else { format!("{n:.0}{sign}") }
}

fn dollars(amount: f64) -> String {
    if amount >= 1000. { format!("${}", activity::thousands(amount.round() as u64)) } else { steps::money(amount) }
}

/// Days since 1970 and back, after Howard Hinnant's public "days_from_civil".
pub(crate) fn number_of(day: &str) -> Option<i64> {
    let mut parts = day.split('-').map(|part| part.parse::<i64>());
    let (y, m, d) = (parts.next()?.ok()?, parts.next()?.ok()?, parts.next()?.ok()?);
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1;
    Some(era * 146_097 + yoe * 365 + yoe / 4 - yoe / 100 + doy - 719_468)
}

fn day_of(number: i64) -> (i64, i64, i64) {
    let z = number + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    (yoe + era * 400 + i64::from(m <= 2), m, doy - (153 * mp + 2) / 5 + 1)
}

fn name_of(number: i64) -> String {
    let (y, m, d) = day_of(number);
    format!("{y}-{m:02}-{d:02}")
}

const MONTHS: [&str; 12] = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const WEEKDAYS: [&str; 7] = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

fn weekday(number: i64) -> usize {
    (number + 3).rem_euclid(7) as usize
}

/// "Sat 26 Dec 2026".
fn spoken(day: &str) -> String {
    let Some(number) = number_of(day) else { return day.to_string() };
    let (y, m, d) = day_of(number);
    format!("{} {d} {} {y}", WEEKDAYS[weekday(number)], MONTHS[m as usize - 1])
}

/// Four steps, each holding a quarter of the days with use, so one huge day does not make the others look empty.
fn steps_of(mut tokens: Vec<f64>) -> [f64; 3] {
    tokens.retain(|n| *n > 0.);
    tokens.sort_by(f64::total_cmp);
    [1, 2, 3].map(|part| tokens.get(tokens.len() * part / 4).copied().unwrap_or(f64::MAX))
}

fn mix(a: gpui::Rgba, b: gpui::Rgba, part: f32) -> gpui::Rgba {
    let one = |a: f32, b: f32| a + (b - a) * part;
    gpui::Rgba { r: one(a.r, b.r), g: one(a.g, b.g), b: one(a.b, b.b), a: 1. }
}

fn shade(t: &Theme, tokens: f64, steps: &[f64; 3]) -> gpui::Rgba {
    if tokens <= 0. {
        return t.panel_2;
    }
    let level = steps.iter().filter(|step| tokens >= **step).count();
    mix(t.panel_2, t.accent, [0.3, 0.52, 0.76, 1.][level])
}

/// The four kinds of tokens. Checked for colour blindness and contrast on both grounds; each has its name and number beside it.
fn kinds(t: &Theme) -> [(&'static str, &'static str, gpui::Rgba); 4] {
    let colors = if t.bg.r < 0.5 { [0x9146ff, 0xc98500, 0x199e70, 0x3987e5] } else { [0x6d2ee0, 0xeda100, 0x1baf7a, 0x2a78d6] }.map(gpui::rgb);
    [("input", "New input", colors[0]), ("cached", "Read from cache", colors[1]), ("written", "Written to cache", colors[2]), ("output", "Output, with thinking", colors[3])]
}

fn n(row: &Value, key: &str) -> f64 {
    row[key].as_f64().unwrap_or(0.)
}

fn kind_of(row: &Value, key: &str) -> f64 {
    n(row, key) + if key == "written" { n(row, "writtenLong") } else { 0. }
}

fn quiet(t: &Theme) -> gpui::Div {
    div().text_size(px(12.)).text_color(t.muted)
}

fn head(text: &'static str) -> gpui::Div {
    div().font_weight(FontWeight::SEMIBOLD).child(text)
}

fn small(t: &Theme, id: impl Into<gpui::ElementId>, text: impl Into<SharedString>) -> gpui::Stateful<gpui::Div> {
    ghost(t, id, text).px(px(8.)).py(px(3.)).text_size(px(12.))
}

/// Unpriced and estimated parts, in words. Empty when all is known.
fn doubts(sum: &Value) -> String {
    let mut all = Vec::new();
    if n(sum, "unpriced") > 0. {
        all.push(format!("{} tokens have no known price and are not in it.", short(n(sum, "unpriced"))));
    }
    if n(sum, "estimated") > 0. {
        all.push(format!("{} tokens are estimated, because the provider sent no count.", short(n(sum, "estimated"))));
    }
    all.join(" ")
}

fn pressed<A: Fn(&mut Shell) + 'static>(cx: &mut Context<Shell>, act: A) -> impl Fn(&gpui::ClickEvent, &mut Window, &mut App) + 'static + use<A> {
    let shell = cx.entity().downgrade();
    move |_, _, cx| {
        let _ = shell.update(cx, |this, cx| {
            act(this);
            cx.notify();
        });
    }
}

impl Shell {
    pub(crate) fn show_stats(&mut self, page: Page) {
        self.stats.page = page;
        self.set_tab(Tab::Stats);
    }

    pub(crate) fn load_stats(&mut self) {
        let (period, day, source) = (self.stats.period, self.stats.day.clone().unwrap_or_default(), self.stats.source.clone());
        self.stats.asked = Instant::now();
        self.stats.waiting = true;
        self.ide_get("stats", &[("period", period), ("day", &day), ("source", &source)], Tag::Stats(self.stats_of()));
        if self.skills.is_none() && matches!(self.engine, Engine::Ready) {
            self.send_cmd(Cmd::Skills { root: self.project_root.clone() });
        }
    }

    fn stats_of(&self) -> String {
        format!("{:?}", (&self.stats.period, &self.stats.day, &self.stats.source))
    }

    /// An answer to what was on screen before is late and says nothing about what is there now.
    pub(crate) fn stats_answer(&mut self, of: &str, body: Value) {
        if of != self.stats_of() {
            return;
        }
        self.stats.waiting = false;
        self.stats.error = None;
        self.stats.report = Some(body);
    }

    pub(crate) fn stats_failed(&mut self, of: &str, err: String) {
        if of != self.stats_of() {
            return;
        }
        self.stats.waiting = false;
        self.stats.error = Some(err);
    }

    /// Asks again while other tools are read, and now and then while the page is open.
    pub(crate) fn tick_stats(&mut self) {
        // An answer that never comes must not stop the page for good.
        let waiting = self.stats.waiting && self.stats.asked.elapsed() < Duration::from_secs(30);
        if self.tab != Tab::Stats || waiting || !matches!(self.engine, Engine::Ready) {
            return;
        }
        let busy = self.stats.report.as_ref().is_some_and(|report| !report["reading"].is_null() || report["skillsDone"].as_bool() == Some(false) || report["prices"]["loading"].as_bool() == Some(true));
        if self.stats.asked.elapsed() > Duration::from_millis(if busy { 900 } else { 60_000 }) && self.stats.error.is_none() {
            self.load_stats();
        }
    }

    fn change_stats(&mut self, path: &str, body: Value) {
        self.ide_post(&format!("stats/{path}"), body, Tag::StatsChanged);
    }

    pub(crate) fn save_price(&mut self, cx: &mut Context<Self>) {
        let Some((provider, model)) = self.stats.pricing.clone() else { return };
        let read = |input: &Entity<TextInput>| input.read(cx).text().trim().replace(',', ".").trim_start_matches('$').to_string();
        let (input, output) = (read(&self.stats.price_in), read(&self.stats.price_out));
        if input.parse::<f64>().is_err() || output.parse::<f64>().is_err() {
            return self.toast("Give both prices as numbers, in dollars for a million tokens.", Tone::Danger);
        }
        self.change_stats("price", json!({ "provider": provider, "model": model, "price": { "input": input, "output": output } }));
        self.stats.pricing = None;
    }

    pub(crate) fn stats_view(&self, t: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let stats = &self.stats;
        let mut pages = div().id("stats-pages").role(gpui::Role::RadioGroup).aria_label("Part of Stats").flex().flex_wrap().gap(px(2.));
        for (page, name) in PAGES {
            pages = pages.child(radio(t, name, name, stats.page == page).px(px(5.)).on_click(cx.listener(move |this, _, _, cx| {
                this.stats.page = page;
                cx.notify();
            })));
        }
        let body: AnyElement = match (&stats.report, &stats.error) {
            (_, Some(err)) if stats.page != Page::Pet => div()
                .flex()
                .flex_col()
                .gap(px(8.))
                .child(div().text_color(t.danger).child(format!("Stats did not load: {err}")))
                .child(div().flex().child(ghost(t, "stats-retry", "Try again").on_click(cx.listener(|this, _, _, cx| {
                    this.stats.error = None;
                    this.load_stats();
                    cx.notify();
                }))))
                .into_any_element(),
            (None, _) if stats.page != Page::Pet => widgets::skeleton(t, 8).into_any_element(),
            (report, _) => {
                let report = report.as_ref().unwrap_or(&Value::Null);
                match stats.page {
                    Page::Usage => self.usage_page(t, report, cx),
                    Page::Skills => self.skills_page(t, report, cx),
                    Page::Achievements => self.achievements_page(t, report, cx),
                    Page::Pet => self.pet_page(t, cx),
                    Page::Tools => self.tools_page(t, report, cx),
                }
            }
        };
        div()
            .id("stats")
            .flex_1()
            .h_full()
            .min_w_0()
            .overflow_y_scroll()
            .child(
                div().flex().justify_center().child(
                    div()
                        .w_full()
                        .max_w(px(1040.))
                        .px(px(24.))
                        .py(px(22.))
                        .flex()
                        .flex_col()
                        .gap(px(16.))
                        .child(
                            div()
                                .flex()
                                .flex_col()
                                .gap(px(4.))
                                .child(div().id("stats-title").role(gpui::Role::Heading).font_family(DISPLAY).text_size(px(24.)).font_weight(FontWeight::SEMIBOLD).child("Stats"))
                                .child(div().text_color(t.muted).child("How many tokens your agents use, and on what. Counted on this computer, and it stays here.")),
                        )
                        .child(pages)
                        .child(body),
                ),
            )
            .into_any_element()
    }

    /// Other tools are only counted after you said so.
    fn ask_card(&self, t: &Theme, report: &Value, cx: &mut Context<Self>) -> Option<AnyElement> {
        if report["asked"].as_bool() != Some(false) {
            return None;
        }
        let found: Vec<&str> = report["sources"].as_array().into_iter().flatten().filter(|row| s(row, "state") == "off").map(|row| s(row, "name")).collect();
        if found.is_empty() {
            return None;
        }
        Some(
            glass(t)
                .p(px(16.))
                .flex()
                .flex_col()
                .gap(px(8.))
                .child(head("Count your other tools too?"))
                .child(quiet(t).child(format!("Found on this computer: {}. InfaixCode would read token counts, model names, skill names and times from their records. It keeps nothing you or a model wrote, and sends nothing anywhere.", found.join(", "))))
                .child(div().flex().gap(px(8.)).child(primary(t, "count-all", "Count them", true).on_click(pressed(cx, |this| this.change_stats("source", json!({ "id": "all", "on": true }))))).child(ghost(t, "count-own", "Only InfaixCode").on_click(pressed(cx, |this| this.change_stats("source", json!({ "id": "all", "on": false }))))))
                .into_any_element(),
        )
    }

    fn usage_page(&self, t: &Theme, report: &Value, cx: &mut Context<Self>) -> AnyElement {
        let stats = &self.stats;
        let sum = &report["chosen"];
        let tokens = n(sum, "tokens");
        // ---- one row of filters over everything below
        let mut periods = div().id("stats-period").role(gpui::Role::RadioGroup).aria_label("Period").flex().flex_wrap().gap(px(2.));
        for (id, name) in PERIODS {
            periods = periods.child(radio(t, id, name, stats.day.is_none() && stats.period == id).px(px(5.)).on_click(cx.listener(move |this, _, _, cx| {
                (this.stats.period, this.stats.day) = (id, None);
                this.load_stats();
                cx.notify();
            })));
        }
        let counted: Vec<(String, String)> = report["sources"].as_array().into_iter().flatten().filter(|row| s(row, "state") == "on").map(|row| (s(row, "id").to_string(), s(row, "name").to_string())).collect();
        let mut tools = div().id("stats-source").role(gpui::Role::RadioGroup).aria_label("Tool").flex().flex_wrap().gap(px(2.));
        if counted.len() > 1 {
            for (id, name) in std::iter::once((String::new(), "All tools".to_string())).chain(counted) {
                let on = stats.source == id;
                tools = tools.child(radio(t, SharedString::from(format!("source-{id}")), name, on).px(px(5.)).on_click(cx.listener(move |this, _, _, cx| {
                    this.stats.source = id.clone();
                    this.load_stats();
                    cx.notify();
                })));
            }
        }
        // ---- the headline
        let before = stats.day.is_none().then(|| n(&report["earlier"], stats.period)).filter(|before| *before > 0.);
        let trend = before.map(|before| {
            let change = (tokens - before) / before * 100.;
            let than = match stats.period {
                "today" => "yesterday",
                "week" => "last week",
                _ => "last month",
            };
            if change.abs() < 1. { format!("As much as {than} at this point") } else if change >= 1000. { format!("Over ten times {than} at this point") } else { format!("{:.0}% {} than {than} at this point", change.abs(), if change > 0. { "more" } else { "less" }) }
        });
        let title = stats.day.as_ref().map(|day| spoken(day)).unwrap_or_else(|| PERIODS.iter().find(|(id, _)| *id == stats.period).map_or("", |(_, name)| name).to_string());
        let unsure = doubts(sum);
        let headline = div()
            .flex()
            .flex_wrap()
            .items_end()
            .gap(px(28.))
            .child(
                div()
                    .id("stats-total")
                    .tooltip(tip(t, format!("{} tokens in {} requests", activity::thousands(tokens as u64), activity::thousands(n(sum, "requests") as u64))))
                    .flex()
                    .flex_col()
                    .child(quiet(t).child(title))
                    .child(div().flex().items_end().gap(px(8.)).child(div().font_family(DISPLAY).text_size(px(44.)).line_height(px(50.)).font_weight(FontWeight::SEMIBOLD).child(short(tokens))).child(div().pb(px(8.)).text_color(t.muted).child("tokens"))),
            )
            .child(
                div()
                    .flex()
                    .flex_col()
                    .child(quiet(t).child("At API prices, estimated"))
                    .child(div().font_family(DISPLAY).text_size(px(26.)).line_height(px(38.)).font_weight(FontWeight::SEMIBOLD).child(if tokens > 0. && n(sum, "unpriced") >= tokens { "No price known".into() } else { dollars(n(sum, "costUsd")) })),
            )
            .children(trend.map(|text| quiet(t).pb(px(8.)).child(text)));
        let mut page = div()
            .flex()
            .flex_col()
            .gap(px(18.))
            .children(self.ask_card(t, report, cx))
            .child(div().flex().flex_col().gap(px(2.)).child(periods).child(tools))
            .child(headline);
        if let Some(reading) = report["reading"].as_object() {
            let name = report["sources"].as_array().into_iter().flatten().find(|row| s(row, "id") == reading["source"].as_str().unwrap_or("")).map_or("other tools", |row| s(row, "name")).to_string();
            let (done, total) = (reading["done"].as_f64().unwrap_or(0.), reading["total"].as_f64().unwrap_or(0.));
            page = page.child(div().flex().items_center().gap(px(10.)).child(quiet(t).flex_none().child(format!("Reading {name}. The numbers still grow."))).child(div().w(px(180.)).child(widgets::progress_bar(t, if total > 0. { (done / total) as f32 } else { 0. }, t.accent))));
        }
        page = page.child(quiet(t).child(format!("Not what you paid: a plan or a free model has its own price. {unsure}")));
        if tokens > 0. {
            page = page.child(self.kinds_bar(t, sum));
        }
        page.child(self.days_view(t, report, cx)).child(self.models_table(t, report, cx)).child(self.price_line(t, report, cx)).into_any_element()
    }

    /// One bar of the four kinds, each with its name and number.
    fn kinds_bar(&self, t: &Theme, sum: &Value) -> AnyElement {
        let all = n(sum, "tokens").max(1.);
        let parts = kinds(t).map(|(key, name, color)| (name, kind_of(sum, key), color));
        div()
            .flex()
            .flex_col()
            .gap(px(8.))
            .child(div().flex().gap(px(2.)).h(px(12.)).children(parts.iter().enumerate().filter(|(_, (_, count, _))| *count > 0.).map(|(at, (name, count, color))| {
                // A tiny part still shows, or its colour would have no place in the bar.
                div().id(SharedString::from(format!("kind-{at}"))).h_full().min_w(px(3.)).flex_basis(px(0.)).flex_grow((*count / all) as f32).rounded(px(3.)).bg(*color).tooltip(tip(t, format!("{name}: {} tokens, {:.1}%", activity::thousands(*count as u64), count / all * 100.)))
            })))
            .child(div().flex().flex_wrap().gap(px(18.)).children(parts.map(|(name, count, color)| {
                div().flex().items_center().gap(px(6.)).text_size(px(12.)).child(div().size(px(9.)).rounded(px(2.)).bg(color)).child(div().text_color(t.muted).child(name)).child(div().font_family(MONO).child(short(count)))
            })))
            .into_any_element()
    }

    /// The last year as a calendar, or the last days as a list. A press on a day shows only that day.
    fn days_view(&self, t: &Theme, report: &Value, cx: &mut Context<Self>) -> AnyElement {
        let days: HashMap<&str, &Value> = report["days"].as_array().into_iter().flatten().map(|row| (s(row, "day"), row)).collect();
        let Some(today) = number_of(s(report, "today")) else { return div().into_any_element() };
        let chosen = self.stats.day.clone();
        let pick = |day: String, cx: &mut Context<Self>| {
            pressed(cx, move |this| {
                this.stats.day = if this.stats.day.as_ref() == Some(&day) { None } else { Some(day.clone()) };
                this.load_stats();
            })
        };
        let at = chosen.as_deref().and_then(number_of).unwrap_or(today);
        let walk = |id: &'static str, text: &'static str, to: i64, cx: &mut Context<Self>| {
            let day = name_of(to.min(today));
            small(t, id, text).on_click(cx.listener(move |this, _, _, cx| {
                this.stats.day = Some(day.clone());
                this.load_stats();
                cx.notify();
            }))
        };
        let tools = div()
            .flex()
            .flex_wrap()
            .items_center()
            .gap(px(6.))
            .child(div().flex_1().child(head("Days")))
            .child(walk("day-back", "Day before", at - 1, cx))
            .when(at < today, |el| el.child(walk("day-next", "Day after", at + 1, cx)))
            .when(chosen.is_some(), |el| {
                el.child(small(t, "day-none", "Whole period").on_click(cx.listener(|this, _, _, cx| {
                    this.stats.day = None;
                    this.load_stats();
                    cx.notify();
                })))
            })
            .child(small(t, "days-list", if self.stats.as_list { "Show as calendar" } else { "Show as list" }).on_click(cx.listener(|this, _, _, cx| {
                this.stats.as_list = !this.stats.as_list;
                cx.notify();
            })));
        if self.stats.as_list {
            let mut rows: Vec<&Value> = days.values().copied().collect();
            rows.sort_by(|a, b| s(b, "day").cmp(s(a, "day")));
            let most = rows.iter().take(60).map(|row| n(row, "tokens")).fold(1., f64::max);
            return div()
                .flex()
                .flex_col()
                .gap(px(6.))
                .child(tools)
                .when(rows.is_empty(), |el| el.child(quiet(t).child("Nothing counted yet.")))
                .children(rows.into_iter().take(60).map(|row| {
                    let day = s(row, "day").to_string();
                    widgets::control(t, SharedString::from(format!("list-{day}")), format!("Show {}", spoken(&day)))
                        .px(px(4.))
                        .py(px(3.))
                        .rounded(px(6.))
                        .when(chosen.as_ref() == Some(&day), |el| el.bg(t.panel_2))
                        .flex()
                        .items_center()
                        .gap(px(12.))
                        .text_size(px(12.))
                        .child(div().w(px(130.)).flex_none().child(spoken(&day)))
                        .child(div().flex_1().child(widgets::progress_bar(t, (n(row, "tokens") / most) as f32, t.accent)))
                        .child(div().w(px(90.)).flex_none().flex().justify_end().font_family(MONO).child(short(n(row, "tokens"))))
                        .child(div().w(px(80.)).flex_none().flex().justify_end().font_family(MONO).text_color(t.muted).child(dollars(n(row, "costUsd"))))
                        .on_click(pick(day, cx))
                }))
                .into_any_element();
        }
        // 53 weeks, the current one last. Weeks start on Monday.
        let first = today - weekday(today) as i64 - 52 * 7;
        let steps = steps_of((first..=today).filter_map(|day| days.get(name_of(day).as_str()).map(|row| n(row, "tokens"))).collect());
        let mut weeks = div().flex().gap(px(3.));
        let mut months = div().flex().gap(px(3.)).h(px(16.));
        for week in 0..53 {
            let start = first + week * 7;
            let (_, month, date) = day_of(start);
            // The name stands over the first full week of a month.
            months = months.child(div().w(px(14.)).flex_none().text_size(px(11.)).text_color(t.muted).whitespace_nowrap().when(date <= 7 && week < 52, |el| el.child(MONTHS[month as usize - 1])));
            weeks = weeks.child(div().flex().flex_col().gap(px(3.)).children((0..7).map(|day| {
                let number = start + day;
                let cell = div().id(SharedString::from(format!("day-{number}"))).size(px(14.)).rounded(px(3.));
                if number > today {
                    return cell;
                }
                let name = name_of(number);
                let row = days.get(name.as_str());
                let tokens = row.map_or(0., |row| n(row, "tokens"));
                let said = if tokens > 0. { format!("{}: {} tokens, {}", spoken(&name), activity::thousands(tokens as u64), dollars(row.map_or(0., |row| n(row, "costUsd")))) } else { format!("{}: nothing", spoken(&name)) };
                cell.bg(shade(t, tokens, &steps)).border_1().border_color(if chosen.as_ref() == Some(&name) { t.text } else { alpha(t.line, 0.) }).cursor_pointer().tooltip(tip(t, said)).on_click(pick(name, cx))
            })));
        }
        let names = div().w(px(30.)).flex_none().pt(px(16.)).flex().flex_col().gap(px(3.)).text_size(px(11.)).text_color(t.muted).children((0..7).map(|day| div().h(px(14.)).line_height(px(14.)).when(day % 2 == 0, |el| el.child(WEEKDAYS[day]))));
        div()
            .flex()
            .flex_col()
            .gap(px(8.))
            .child(tools)
            // In a narrow window the oldest weeks make room, never this one.
            .child(div().w_full().flex().child(names).child(div().flex_1().min_w_0().max_w(px(53. * 17.)).overflow_hidden().flex().justify_end().child(div().flex_none().flex().flex_col().child(months).child(weeks))))
            .child(quiet(t).flex().items_center().gap(px(5.)).child("Less").children([0., 1., 2., 3., 4.].map(|level: f64| div().size(px(11.)).rounded(px(3.)).bg(shade(t, level, &[2., 3., 4.])))).child("More. Press a day to see only that one."))
            .into_any_element()
    }

    fn models_table(&self, t: &Theme, report: &Value, cx: &mut Context<Self>) -> AnyElement {
        let rows: Vec<Value> = report["models"].as_array().cloned().unwrap_or_default();
        if rows.is_empty() {
            return quiet(t).child("Nothing was used in this time.").into_any_element();
        }
        let all: f64 = rows.iter().map(|row| n(row, "tokens")).sum::<f64>().max(1.);
        // ---- providers, the largest first
        let mut makers: Vec<(String, f64, f64)> = Vec::new();
        for row in &rows {
            match makers.iter_mut().find(|(name, ..)| name == s(row, "provider")) {
                Some(maker) => (maker.1, maker.2) = (maker.1 + n(row, "tokens"), maker.2 + n(row, "costUsd")),
                None => makers.push((s(row, "provider").to_string(), n(row, "tokens"), n(row, "costUsd"))),
            }
        }
        makers.sort_by(|a, b| b.1.total_cmp(&a.1));
        let share = |tokens: f64| if tokens / all < 0.001 { "under 0.1%".to_string() } else { format!("{:.1}%", tokens / all * 100.) };
        let number = |width: f32, text: String| div().w(px(width)).flex_none().flex().justify_end().font_family(MONO).child(text);
        let line = || div().flex().items_center().gap(px(10.)).py(px(5.)).border_b_1().border_color(alpha(t.line, 0.5)).text_size(px(12.));
        let mut out = div().flex().flex_col().gap(px(4.)).child(head("By provider"));
        for (name, tokens, cost) in &makers {
            out = out.child(line().child(div().w(px(150.)).flex_none().truncate().child(name.clone())).child(div().flex_1().child(widgets::progress_bar(t, (tokens / all) as f32, t.accent))).child(number(80., share(*tokens))).child(number(80., short(*tokens))).child(number(80., dollars(*cost))));
        }
        let title = |width: f32, text: &'static str| div().w(px(width)).flex_none().flex().justify_end().child(text);
        out = out.child(div().pt(px(14.)).child(head("By model"))).child(line().text_color(t.muted).child(div().flex_1().child("Model")).child(title(70., "Tokens")).child(title(70., "New input")).child(title(70., "Cached")).child(title(70., "Output")).child(title(120., "API price")));
        let shown = if self.stats.all_models { rows.len() } else { 10 };
        for row in rows.iter().take(shown) {
            let (provider, model) = (s(row, "provider").to_string(), s(row, "model").to_string());
            let from = s(row, "priceFrom");
            let cost = match from {
                "none" => "Set a price".to_string(),
                "free" => "Free".into(),
                _ => dollars(n(row, "costUsd")),
            };
            let price = &row["price"];
            let hint = match from {
                "none" => "No price is known for this model. Press to give one".to_string(),
                "free" => "A free model, or one that runs on this computer. Press to give a price".into(),
                _ => format!("${} in and ${} out for a million tokens, {}. Press to change", n(price, "input"), n(price, "output"), if from == "yours" { "your price" } else { "from the public list" }),
            };
            let mine = (provider.clone(), model.clone());
            let open = self.stats.pricing.as_ref() == Some(&mine);
            out = out.child(
                line()
                    .child(div().flex_1().min_w_0().flex().flex_col().child(div().truncate().child(model)).child(div().text_size(px(11.)).text_color(t.muted).child(format!("{provider}, {}", share(n(row, "tokens"))))))
                    .child(number(70., short(n(row, "tokens"))))
                    .child(number(70., short(n(row, "input") + kind_of(row, "written"))))
                    .child(number(70., short(n(row, "cached"))))
                    .child(number(70., short(n(row, "output"))))
                    .child(div().w(px(120.)).flex_none().flex().justify_end().child(small(t, SharedString::from(format!("price-{}-{}", mine.0, mine.1)), cost).tooltip(tip(t, hint)).on_click(cx.listener(move |this, _, window, cx| {
                        this.stats.pricing = if this.stats.pricing.as_ref() == Some(&mine) { None } else { Some(mine.clone()) };
                        for input in [&this.stats.price_in, &this.stats.price_out] {
                            input.update(cx, |input, cx| input.set_text("", cx));
                        }
                        window.focus(&this.stats.price_in.focus_handle(cx), cx);
                        cx.notify();
                    })))),
            );
            if open {
                let field = |input: &Entity<TextInput>| div().w(px(150.)).rounded(px(widgets::R_SMALL)).border_1().border_color(t.edge()).overflow_hidden().child(input.clone());
                out = out.child(
                    div()
                        .py(px(6.))
                        .flex()
                        .flex_wrap()
                        .items_center()
                        .justify_end()
                        .gap(px(8.))
                        .child(quiet(t).child("Dollars for a million tokens"))
                        .child(field(&self.stats.price_in))
                        .child(field(&self.stats.price_out))
                        .child(small(t, "price-save", "Save price").on_click(cx.listener(|this, _, _, cx| {
                            this.save_price(cx);
                            cx.notify();
                        })))
                        .when(from == "yours", |el| {
                            el.child(small(t, "price-drop", "Use the public list").on_click(cx.listener(|this, _, _, cx| {
                                if let Some((provider, model)) = this.stats.pricing.take() {
                                    this.change_stats("price", json!({ "provider": provider, "model": model, "price": null }));
                                }
                                cx.notify();
                            })))
                        }),
                );
            }
        }
        out.when(rows.len() > 10, |el| {
            el.child(div().pt(px(6.)).flex().child(small(t, "models-all", if self.stats.all_models { "Show fewer".to_string() } else { format!("Show all {}", rows.len()) }).on_click(cx.listener(|this, _, _, cx| {
                this.stats.all_models = !this.stats.all_models;
                cx.notify();
            }))))
        })
        .child(quiet(t).pt(px(4.)).child("New input includes text written to a cache."))
        .into_any_element()
    }

    fn price_line(&self, t: &Theme, report: &Value, cx: &mut Context<Self>) -> AnyElement {
        let prices = &report["prices"];
        let at = s(prices, "at").get(..10).unwrap_or("").to_string();
        let text = match (at.is_empty(), s(prices, "error")) {
            _ if prices["loading"].as_bool() == Some(true) => "Getting the price list.".to_string(),
            (true, "") => "No price list yet.".into(),
            (true, err) => format!("No price list yet: {err}"),
            (false, "") => format!("Prices: {}, from {}.", s(prices, "name"), spoken(&at)),
            (false, err) => format!("Prices: {}, from {}. A newer one did not load: {err}", s(prices, "name"), spoken(&at)),
        };
        div()
            .flex()
            .flex_wrap()
            .items_center()
            .gap(px(8.))
            .child(quiet(t).child(format!("{text} It leaves out discounts, and higher prices for very long requests.")))
            .child(small(t, "prices-again", "Refresh").on_click(cx.listener(|this, _, _, cx| {
                this.change_stats("refresh", json!({}));
                cx.notify();
            })))
            .into_any_element()
    }

    fn skills_page(&self, t: &Theme, report: &Value, cx: &mut Context<Self>) -> AnyElement {
        let query = self.stats.query.read(cx).text().trim().to_lowercase();
        let fits = |name: &str, about: &str| query.is_empty() || name.to_lowercase().contains(&query) || about.to_lowercase().contains(&query);
        let used: Vec<&Value> = report["skills"].as_array().into_iter().flatten().collect();
        let installed = self.skills.as_deref().unwrap_or(&[]);
        let known = |id: &str| installed.iter().find(|row| row.id == id || row.name == id);
        // Name, where it is from, what it is for, and its uses.
        let mut rows: Vec<(String, String, String, Option<&Value>)> = Vec::new();
        if self.stats.only_used {
            for row in &used {
                let here = known(s(row, "name")).filter(|_| s(row, "source") == "infaixcode");
                let place = if s(row, "source") == "infaixcode" { here.map_or("not installed now".to_string(), |skill| skill.source.clone()) } else { "Claude Code".into() };
                rows.push((here.map_or(s(row, "name").to_string(), |skill| skill.name.clone()), place, here.map(|skill| skill.description.clone()).unwrap_or_default(), Some(row)));
            }
        } else {
            for skill in installed {
                rows.push((skill.name.clone(), skill.source.clone(), skill.description.clone(), used.iter().copied().find(|row| s(row, "source") == "infaixcode" && (s(row, "name") == skill.id || s(row, "name") == skill.name))));
            }
        }
        rows.retain(|(name, _, about, _)| fits(name, about));
        let pages = rows.len().div_ceil(PER_PAGE).max(1);
        let page = self.stats.skill_page.min(pages - 1);
        let which = |id: &'static str, name: String, only: bool, cx: &mut Context<Self>| {
            radio(t, id, name, self.stats.only_used == only).px(px(5.)).on_click(cx.listener(move |this, _, _, cx| {
                (this.stats.only_used, this.stats.skill_page) = (only, 0);
                cx.notify();
            }))
        };
        let mut list = div().flex().flex_col();
        for (at, (name, place, about, row)) in rows.iter().enumerate().skip(page * PER_PAGE).take(PER_PAGE) {
            let uses = row.map_or("Not used yet".to_string(), |row| {
                let count = n(row, "uses") as u64;
                format!("Used {} {}, last on {}", activity::thousands(count), if count == 1 { "time" } else { "times" }, spoken(s(row, "last").get(..10).unwrap_or("")))
            });
            let mut chats = div().flex().flex_wrap().gap(px(6.));
            for (k, chat) in row.and_then(|row| row["chats"].as_array()).into_iter().flatten().enumerate() {
                let (id, title) = (s(chat, "id").to_string(), s(chat, "title"));
                if title.is_empty() {
                    continue;
                }
                chats = chats.child(small(t, SharedString::from(format!("skill-chat-{at}-{k}")), title.chars().take(40).collect::<String>()).tooltip(tip(t, "Opens this chat")).on_click(cx.listener(move |this, _, _, cx| {
                    this.set_tab(Tab::Chat);
                    this.open_session(id.clone());
                    cx.notify();
                })));
            }
            list = list.child(
                div()
                    .py(px(10.))
                    .border_b_1()
                    .border_color(alpha(t.line, 0.6))
                    .flex()
                    .flex_col()
                    .gap(px(4.))
                    .child(div().flex().items_center().gap(px(8.)).child(div().font_weight(FontWeight::SEMIBOLD).child(name.clone())).child(tag(t, place.clone(), t.muted)).child(div().flex_1()).child(quiet(t).child(uses)))
                    .when(!about.is_empty(), |el| el.child(quiet(t).line_clamp(2).child(about.clone())))
                    .child(chats),
            );
        }
        let turn = |id: &'static str, text: &'static str, to: usize, cx: &mut Context<Self>| {
            small(t, id, text).on_click(cx.listener(move |this, _, _, cx| {
                this.stats.skill_page = to;
                cx.notify();
            }))
        };
        div()
            .flex()
            .flex_col()
            .gap(px(12.))
            .child(
                div()
                    .flex()
                    .flex_wrap()
                    .items_center()
                    .gap(px(6.))
                    .child(which("skills-used", format!("Used ({})", used.len()), true, cx))
                    .child(which("skills-all", format!("Installed ({})", installed.len()), false, cx))
                    .child(div().flex_1())
                    .child(small(t, "skills-pin", "Pin skills to your messages").on_click(cx.listener(|this, _, window, cx| {
                        this.open_skills(window, cx);
                        cx.notify();
                    })))
                    .child(small(t, "skills-find", "Find more on GitHub").on_click(cx.listener(|this, _, _, cx| {
                        this.show_market(Shelf::Skills, cx);
                        cx.notify();
                    }))),
            )
            .child(div().rounded(px(widgets::R_SMALL)).border_1().border_color(t.line).overflow_hidden().child(self.stats.query.clone()))
            .child(quiet(t).child("A use is a skill you pinned to a message, or one the agent loaded by itself. Skills that are always on are not counted. Claude Code is the only other tool that writes down its skills."))
            .when(rows.is_empty(), |el| el.child(div().text_color(t.muted).child(if !query.is_empty() { "No skill matches that search." } else if self.stats.only_used { "No skill was used yet. Look under Installed for what your agents can use." } else { "Skills are loading." })))
            .child(list)
            .when(pages > 1, |el| el.child(div().flex().items_center().gap(px(8.)).when(page > 0, |el| el.child(turn("skills-back", "Previous", page - 1, cx))).child(quiet(t).child(format!("Page {} of {pages}", page + 1))).when(page + 1 < pages, |el| el.child(turn("skills-next", "Next", page + 1, cx)))))
            .into_any_element()
    }

    fn achievements_page(&self, t: &Theme, report: &Value, cx: &mut Context<Self>) -> AnyElement {
        let on = self.prefs.achievements;
        let switch = self.setting_row(t, "Show achievements", "For looking back. None of them counts tokens, money or days in a row, so there is nothing to keep up.", toggle(t, "achievements-on", "Show achievements", on).on_click(cx.listener(|this, _, _, cx| {
            this.prefs.achievements ^= true;
            this.save_prefs();
            cx.notify();
        })));
        let mut cards = div().flex().flex_wrap().gap(px(12.));
        for row in report["achievements"].as_array().into_iter().flatten().filter(|_| on) {
            let value = n(row, "value");
            let levels: Vec<f64> = row["levels"].as_array().into_iter().flatten().filter_map(Value::as_f64).collect();
            let reached = levels.iter().filter(|level| value >= **level).count();
            let next = levels.get(reached).copied();
            let unit = s(row, "unit");
            let have = if unit == "percent" { format!("{value:.0}%") } else { format!("{} {unit}", activity::thousands(value as u64)) };
            let goal = next.map_or("All levels reached".to_string(), |next| if unit == "percent" { format!("Next at {next:.0}%") } else { format!("Next at {}", activity::thousands(next as u64)) });
            cards = cards.child(
                glass(t)
                    .w(px(310.))
                    .p(px(14.))
                    .flex()
                    .flex_col()
                    .gap(px(6.))
                    .child(div().flex().items_center().gap(px(8.)).child(div().flex_1().font_weight(FontWeight::SEMIBOLD).child(s(row, "name").to_string())).child(tag(t, if reached == 0 { "Not yet".to_string() } else { format!("Level {reached} of {}", levels.len()) }, if reached == 0 { t.muted } else { t.accent })))
                    .child(quiet(t).child(s(row, "about").to_string()))
                    .child(div().pt(px(4.)).child(widgets::progress_bar(t, next.map_or(1., |next| (value / next) as f32), if next.is_none() { t.ok } else { t.accent })))
                    .child(div().flex().text_size(px(12.)).child(div().flex_1().child(have)).child(div().text_color(t.muted).child(goal))),
            );
        }
        div().flex().flex_col().gap(px(14.)).child(switch).child(cards).into_any_element()
    }

    fn pet_page(&self, t: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let on = self.prefs.pet;
        let seconds = if self.reduced { 0. } else { self.clock.elapsed().as_secs_f32() };
        let mut kinds = div().id("pet-kind").role(gpui::Role::RadioGroup).aria_label("Which pet").flex().gap(px(12.));
        for (id, name, _) in pet::PETS {
            let chosen = self.pet_name() == name;
            kinds = kinds.child(
                glass(t)
                    .w(px(120.))
                    .p(px(12.))
                    .flex()
                    .flex_col()
                    .items_center()
                    .gap(px(6.))
                    .child(pet::draw(t, id, if chosen { self.mood() } else { pet::Mood::Resting }, 56., if chosen { seconds } else { 0. }))
                    .child(radio(t, id, name, chosen).on_click(cx.listener(move |this, _, _, cx| {
                        this.prefs.pet_kind = id.into();
                        this.prefs.pet = true;
                        this.save_prefs();
                        cx.notify();
                    }))),
            );
        }
        let moods = [pet::Mood::Working, pet::Mood::Asking, pet::Mood::Happy, pet::Mood::Resting, pet::Mood::Asleep];
        div()
            .flex()
            .flex_col()
            .gap(px(16.))
            .child(self.setting_row(t, "Show a pet", "A small companion at the bottom left. It shows what your agents do, so you see it from any part of the app. It uses no tokens, reads nothing you write and sends nothing.", toggle(t, "pet-on", "Show a pet", on).on_click(cx.listener(|this, _, _, cx| {
                this.prefs.pet ^= true;
                this.save_prefs();
                cx.notify();
            }))))
            .child(kinds)
            .child(head("What it means"))
            .child(div().flex().flex_col().gap(px(8.)).children(moods.map(|mood| div().flex().items_center().gap(px(12.)).child(pet::draw(t, &self.prefs.pet_kind, mood, 30., 0.)).child(div().text_size(px(13.)).child(format!("It {}.", mood.words()))))))
            .child(quiet(t).child("With Reduce motion on, it stands still."))
            .into_any_element()
    }

    fn tools_page(&self, t: &Theme, report: &Value, cx: &mut Context<Self>) -> AnyElement {
        let mut out = div().flex().flex_col().child(quiet(t).pb(px(8.)).child("InfaixCode reads only token counts, model names, skill names and times from other tools, and keeps them on this computer. Switching a tool off deletes what was read. Its own records are never changed."));
        for row in report["sources"].as_array().into_iter().flatten() {
            let (id, name, state) = (s(row, "id").to_string(), s(row, "name").to_string(), s(row, "state"));
            let note = match state {
                "missing" => "Not found on this computer.".to_string(),
                "on" if id != "infaixcode" => format!("{} {} tokens so far.", s(row, "note"), short(n(row, "tokens"))),
                _ => s(row, "note").to_string(),
            };
            let control = match state {
                "on" | "off" if id != "infaixcode" => {
                    let on = state == "on";
                    toggle(t, SharedString::from(format!("count-{id}")), format!("Count {name}"), on)
                        .on_click(cx.listener(move |this, _, _, cx| {
                            this.change_stats("source", json!({ "id": id, "on": !on }));
                            cx.notify();
                        }))
                        .into_any_element()
                }
                "missing" => quiet(t).child("Not here").into_any_element(),
                "unsupported" => tag(t, "Cannot be counted", t.muted).into_any_element(),
                "failed" => tag(t, "Not available", t.danger).into_any_element(),
                _ => tag(t, "Always counted", t.ok).into_any_element(),
            };
            out = out.child(self.setting_row(t, &name, &note, control));
        }
        out.child(quiet(t).pt(px(10.)).child("Every request is counted once, also when a tool writes it down several times or copies a chat. An agent such as Claude Code that works inside InfaixCode writes its own records, so it is counted there and not twice.")).into_any_element()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn days_and_weekdays_are_right() {
        assert_eq!((number_of("1970-01-01"), number_of("2000-03-01")), (Some(0), Some(11_017)));
        for day in ["2024-02-29", "2026-12-26", "2027-01-01", "1999-12-31"] {
            assert_eq!(name_of(number_of(day).unwrap()), day);
        }
        assert_eq!((spoken("2026-12-26"), spoken("soon")), ("Sat 26 Dec 2026".into(), "soon".into()));
        assert_eq!(number_of("2026-12"), None);
    }

    #[test]
    fn numbers_stay_short() {
        assert_eq!(["0", "312", "1.25K", "82.0K", "820K", "1.00M", "45.1M", "3.18B"].map(String::from), [0., 312., 1250., 82_000., 820_000., 999_999., 45_100_000., 3_180_000_000.].map(short));
        assert_eq!((dollars(0.), dollars(12.5), dollars(1812.4)), ("$0.00".into(), "$12.50".into(), "$1,812".into()));
    }

    #[test]
    fn shades_spread_the_days_and_doubts_are_said() {
        let steps = steps_of(vec![0., 1., 2., 3., 4., 1e9]);
        assert_eq!(steps, [2., 3., 4.]);
        assert_eq!(steps_of(vec![]), [f64::MAX; 3]);
        assert_eq!(doubts(&json!({ "tokens": 5 })), "");
        assert!(doubts(&json!({ "unpriced": 2000, "estimated": 10 })).contains("2.00K tokens have no known price"));
    }
}
