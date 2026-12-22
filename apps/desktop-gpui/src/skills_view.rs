//! Skills sheet: the Infaix skills built into the engine (Infaix/Skills), plus the user's own.
//! Search, filter by source, check up to four to pin them to every message until removed.
use super::*;
use widgets::{checkbox, control, radio};

pub const PAGE: usize = 8;
pub const MAX_PINNED: usize = 4;

impl Shell {
    pub(crate) fn open_skills(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.skills_open = !self.skills_open;
        self.quick_open = false;
        if self.skills_open {
            if self.skills.is_none() && matches!(self.engine, Engine::Ready) {
                self.send_cmd(Cmd::Skills { root: self.project_root.clone() });
            }
            window.focus(&self.skill_query.focus_handle(cx), cx);
        } else {
            window.focus(&self.composer.focus_handle(cx), cx);
        }
    }

    fn filtered_skills(&self, query: &str) -> Vec<&SkillRow> {
        let q = query.trim().to_lowercase();
        self.skills
            .iter()
            .flatten()
            .filter(|row| match self.skill_source {
                Some("mine") => row.source == "user" || row.source == "project",
                Some(source) => row.source == source,
                None => true,
            })
            .filter(|row| q.is_empty() || row.name.to_lowercase().contains(&q) || row.description.to_lowercase().contains(&q))
            .collect()
    }

    pub(crate) fn skills_sheet(&self, t: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let query = self.skill_query.read(cx).text().to_string();
        let rows = self.filtered_skills(&query);
        let pages = rows.len().div_ceil(PAGE).max(1);
        let page = self.skill_page.min(pages - 1);
        let body: AnyElement = match &self.skills {
            None => div().p(px(16.)).text_color(t.muted).child(match self.engine {
                Engine::Ready => "Loading skills.",
                _ => "Skills load when the engine is ready.",
            }).into_any_element(),
            Some(_) if rows.is_empty() => div()
                .p(px(16.))
                .text_color(t.muted)
                .child("No skills match. Clear the search or pick another source.")
                .into_any_element(),
            Some(_) => {
                let mut list = div().flex().flex_col();
                for row in rows.iter().skip(page * PAGE).take(PAGE) {
                    let checked = self.pinned.contains(&row.id);
                    let full = self.pinned.len() >= MAX_PINNED && !checked;
                    let id = row.id.clone();
                    let source_color = if row.source == "official" { t.accent } else { t.muted };
                    list = list.child(
                        div()
                            .flex()
                            .items_start()
                            .gap(px(10.))
                            .px(px(16.))
                            .py(px(9.))
                            .border_b_1()
                            .border_color(t.line)
                            .when(full, |el| el.opacity(0.55))
                            .child(
                                div().pt(px(2.)).child(
                                    checkbox(t, SharedString::from(format!("skill-{}", row.id)), format!("Pin skill {}", row.name), checked)
                                        .on_click(cx.listener(move |this, _, _, cx| {
                                            if let Some(i) = this.pinned.iter().position(|p| p == &id) {
                                                this.pinned.remove(i);
                                            } else if this.pinned.len() < MAX_PINNED {
                                                this.pinned.push(id.clone());
                                            } else {
                                                this.toast("Four skills at most. Remove one first.", Tone::Info);
                                            }
                                            cx.notify();
                                        })),
                                ),
                            )
                            .child(
                                div()
                                    .flex_1()
                                    .min_w_0()
                                    .flex()
                                    .flex_col()
                                    .gap(px(2.))
                                    .child(
                                        div()
                                            .flex()
                                            .items_center()
                                            .gap(px(8.))
                                            .child(div().font_weight(FontWeight::SEMIBOLD).child(row.name.clone()))
                                            .child(tag(t, row.source.clone(), source_color)),
                                    )
                                    .child(div().text_size(px(12.)).text_color(t.muted).line_clamp(2).child(row.description.clone())),
                            ),
                    );
                }
                list.into_any_element()
            }
        };
        let source = |id: &'static str, label: &'static str, value: Option<&'static str>, cx: &mut Context<Self>| {
            radio(t, id, label, self.skill_source == value).on_click(cx.listener(move |this, _, _, cx| {
                this.skill_source = value;
                this.skill_page = 0;
                cx.notify();
            }))
        };
        let total = self.skills.as_ref().map(Vec::len).unwrap_or(0);
        div()
            .absolute()
            .top_0()
            .left_0()
            .size_full()
            .bg(alpha(t.bg, 0.72))
            .flex()
            .items_start()
            .justify_center()
            .pt(px(72.))
            .child(
                div()
                    .id("skills-sheet")
                    .occlude()
                    .role(gpui::Role::Dialog)
                    .aria_label("Skills")
                    .w(px(640.))
                    .max_h(px(620.))
                    .flex()
                    .flex_col()
                    .rounded(px(4.))
                    .bg(t.panel)
                    .border_1()
                    .border_color(t.line)
                    .shadow_lg()
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .justify_between()
                            .px(px(16.))
                            .pt(px(14.))
                            .child(
                                div()
                                    .flex()
                                    .flex_col()
                                    .child(div().font_family(DISPLAY).text_size(px(18.)).font_weight(FontWeight::SEMIBOLD).child("Skills"))
                                    .child(div().text_size(px(12.)).text_color(t.muted).child(format!(
                                        "{total} available. Pinned skills go with every message, {} of {MAX_PINNED} used.",
                                        self.pinned.len()
                                    ))),
                            )
                            .child(primary(t, "skills-done", "Done", true).on_click(cx.listener(|this, _, window, cx| {
                                this.skills_open = false;
                                window.focus(&this.composer.focus_handle(cx), cx);
                                cx.notify();
                            }))),
                    )
                    .child(
                        div()
                            .px(px(16.))
                            .pt(px(12.))
                            .child(div().rounded(px(3.)).border_1().border_color(t.line).overflow_hidden().child(self.skill_query.clone())),
                    )
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap(px(2.))
                            .px(px(10.))
                            .py(px(8.))
                            .border_b_1()
                            .border_color(t.line)
                            .child(source("src-all", "All", None, cx))
                            .child(source("src-official", "Infaix", Some("official"), cx))
                            .child(source("src-third", "Third party", Some("third-party"), cx))
                            .child(source("src-mine", "Mine", Some("mine"), cx)),
                    )
                    .child(div().id("skills-list").flex_1().min_h_0().overflow_y_scroll().child(body))
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .justify_between()
                            .px(px(16.))
                            .py(px(10.))
                            .child(div().text_size(px(12.)).text_color(t.muted).child(format!("Page {} of {pages}", page + 1)))
                            .child(
                                div()
                                    .flex()
                                    .gap(px(6.))
                                    .child(
                                        control(t, "skills-prev", "Previous page")
                                            .px(px(10.))
                                            .py(px(4.))
                                            .rounded(px(3.))
                                            .border_1()
                                            .border_color(t.line)
                                            .text_color(if page == 0 { t.muted } else { t.text })
                                            .when(page == 0, |el| el.cursor_not_allowed())
                                            .child("Previous")
                                            .on_click(cx.listener(|this, _, _, cx| {
                                                this.skill_page = this.skill_page.saturating_sub(1);
                                                cx.notify();
                                            })),
                                    )
                                    .child(
                                        control(t, "skills-next", "Next page")
                                            .px(px(10.))
                                            .py(px(4.))
                                            .rounded(px(3.))
                                            .border_1()
                                            .border_color(t.line)
                                            .text_color(if page + 1 >= pages { t.muted } else { t.text })
                                            .when(page + 1 >= pages, |el| el.cursor_not_allowed())
                                            .child("Next")
                                            .on_click(cx.listener(move |this, _, _, cx| {
                                                if this.skill_page + 1 < pages {
                                                    this.skill_page += 1;
                                                }
                                                cx.notify();
                                            })),
                                    ),
                            ),
                    ),
            )
            .into_any_element()
    }
}
