//! Cowork: the mission loop. A goal keeps running agent turns (engine `missions.ts`) until the check
//! passes, the rounds run out, or the same result repeats; the board shows the Lead's todos.
use super::*;
use widgets::{progress_bar, step_button, toggle};

const ROUNDS_MIN: u8 = prefs::ROUNDS_MIN;
const ROUNDS_MAX: u8 = prefs::ROUNDS_MAX;

fn status_color(t: &Theme, status: &str) -> gpui::Rgba {
    match status {
        "done" => t.ok,
        "running" | "waiting" => t.accent,
        "stuck" | "failed" | "paused" | "exhausted" => t.danger,
        _ => t.muted,
    }
}

fn status_text(status: &str) -> &'static str {
    match status {
        "running" => "running",
        "waiting" => "waiting",
        "done" => "done",
        "stuck" => "stuck",
        "exhausted" => "out of rounds",
        "paused" => "paused",
        "stopped" => "stopped",
        "failed" => "failed",
        _ => "unknown",
    }
}

impl Shell {
    fn mission_card(&self, t: &Theme, m: &MissionRow, cx: &mut Context<Self>) -> AnyElement {
        let color = status_color(t, &m.status);
        let active = matches!(m.status.as_str(), "running" | "waiting");
        let resumable = matches!(m.status.as_str(), "stuck" | "exhausted" | "paused" | "stopped" | "failed");
        let fraction = if m.max_rounds == 0 { 0.0 } else { m.round as f32 / m.max_rounds as f32 };
        let (stop_id, resume_id, open_session) = (m.id.clone(), m.id.clone(), m.session.clone());
        let mine = self.session.as_deref() == Some(m.session.as_str());
        div()
            .flex()
            .flex_col()
            .gap(px(6.))
            .p(px(10.))
            .rounded(px(widgets::R_CARD))
            .bg(if mine { t.panel } else { t.bg_soft })
            .border_1()
            .border_color(if mine { alpha(t.accent, 0.6) } else { t.line })
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(8.))
                    .child(tag(t, status_text(&m.status), color))
                    .child(div().flex_1().truncate().text_size(px(13.)).child(m.goal.clone()))
                    .child(div().font_family(MONO).text_size(px(12.)).text_color(t.muted).child(format!("{}/{}", m.round, m.max_rounds))),
            )
            .child(progress_bar(t, fraction, color))
            .when(!m.reason.is_empty(), |el| el.child(div().text_size(px(12.)).text_color(t.muted).line_clamp(2).child(m.reason.clone())))
            .when(!m.check.is_empty(), |el| {
                el.child(div().font_family(MONO).text_size(px(12.)).text_color(t.muted).truncate().child(format!("check: {}", m.check)))
            })
            .child(
                div()
                    .flex()
                    .gap(px(6.))
                    .when(!mine, |el| {
                        el.child(ghost(t, SharedString::from(format!("m-open-{}", m.id)), "Follow").on_click(cx.listener(move |this, _, _, cx| {
                            this.open_session(open_session.clone());
                            cx.notify();
                        })))
                    })
                    .when(active, |el| {
                        el.child(ghost(t, SharedString::from(format!("m-stop-{}", m.id)), "Stop loop").on_click(cx.listener(move |this, _, _, cx| {
                            this.send_cmd(Cmd::MissionStop { id: stop_id.clone() });
                            cx.notify();
                        })))
                    })
                    .when(resumable, |el| {
                        el.child(
                            ghost(t, SharedString::from(format!("m-resume-{}", m.id)), "Give 4 more rounds")
                                .tooltip(tip(t, "Resume the loop where it stopped, with four more rounds"))
                                .on_click(cx.listener(move |this, _, _, cx| {
                                    this.send_cmd(Cmd::MissionResume { id: resume_id.clone() });
                                    cx.notify();
                                })),
                        )
                    }),
            )
            .into_any_element()
    }

    fn mission_setup(&self, t: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let ready = matches!(self.engine, Engine::Ready);
        let trusted = self.trusted == Some(true);
        let rounds = self.rounds;
        div()
            .flex()
            .flex_col()
            .gap(px(10.))
            .px(px(20.))
            .py(px(12.))
            .border_b_1()
            .border_color(t.line)
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(10.))
                    .child(div().w(px(110.)).text_size(px(12.)).text_color(t.muted).child("Done when"))
                    .child(div().flex_1().rounded(px(widgets::R_SMALL)).border_1().border_color(t.line).overflow_hidden().child(self.check_input.clone()))
                    .child(div().text_size(px(12.)).text_color(t.muted).child("Trust folder"))
                    .child(
                        toggle(t, "trust", "Trust this folder so check commands can run", trusted)
                            .tooltip(tip(t, "A check is a shell command run in this folder. Only turn this on for folders you own."))
                            .on_click(cx.listener(move |this, _, _, cx| {
                                this.send_cmd(Cmd::Trust { session: this.session.clone(), root: this.project_root.clone(), trusted: !trusted });
                                cx.notify();
                            })),
                    ),
            )
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(10.))
                    .child(div().w(px(110.)).text_size(px(12.)).text_color(t.muted).child("Rounds at most"))
                    .child(
                        step_button(t, "rounds-minus", "Fewer rounds", "-", rounds > ROUNDS_MIN).on_click(cx.listener(|this, _, _, cx| {
                            this.rounds = this.rounds.saturating_sub(1).max(ROUNDS_MIN);
                            cx.notify();
                        })),
                    )
                    .child(div().w(px(28.)).flex().justify_center().font_family(MONO).child(format!("{rounds}")))
                    .child(
                        step_button(t, "rounds-plus", "More rounds", "+", rounds < ROUNDS_MAX).on_click(cx.listener(|this, _, _, cx| {
                            this.rounds = (this.rounds + 1).min(ROUNDS_MAX);
                            cx.notify();
                        })),
                    )
                    .child(div().flex_1().text_size(px(12.)).text_color(t.muted).child(
                        "Each round is one agent turn. Without a check, the agent ends the loop by saying the goal is met.",
                    ))
                    .child(ghost(t, "add-card", "Add card").on_click(cx.listener(|this, _, window, cx| {
                        this.add_card(window, cx);
                        cx.notify();
                    })))
                    .child(primary(t, "mission", "Start loop", ready).on_click(cx.listener(|this, _, window, cx| {
                        this.start_mission(window, cx);
                        cx.notify();
                    }))),
            )
            .into_any_element()
    }

    pub(crate) fn cowork_view(&self, t: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let page = match self.crew.place {
            flow_view::Place::Flows => Some(self.team_view(t, cx)),
            flow_view::Place::Room => Some(self.room_view(t, cx)),
            flow_view::Place::Loop => None,
        };
        if let Some(page) = page {
            return div().size_full().flex().flex_col().child(self.cowork_switch(t, cx)).child(div().flex_1().min_h_0().child(page)).into_any_element();
        }
        let mut missions = div().id("missions").flex().flex_col().gap(px(8.)).px(px(14.)).pb(px(10.)).max_h(px(320.)).overflow_y_scroll();
        if self.missions.is_empty() {
            missions = missions.child(div().text_size(px(12.)).text_color(t.muted).child(match self.engine {
                Engine::Ready => "No missions yet. Type a goal below and press Start loop.",
                _ => "Missions load when the engine is ready.",
            }));
        }
        for m in self.missions.iter().take(12) {
            missions = missions.child(self.mission_card(t, m, cx));
        }
        let view = div()
            .size_full()
            .flex()
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .flex()
                    .flex_col()
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap(px(18.))
                            .px(px(20.))
                            .py(px(14.))
                            .border_b_1()
                            .border_color(t.line)
                            .child(self.team(t, cx))
                            .child(
                                div()
                                    .flex_1()
                                    .flex()
                                    .flex_col()
                                    .gap(px(2.))
                                    .child(div().font_family(DISPLAY).text_size(px(18.)).font_weight(FontWeight::SEMIBOLD).child("Mission loop"))
                                    .child(div().text_size(px(12.)).text_color(t.muted).child(
                                        "It keeps working the goal, round after round, until the check passes.",
                                    )),
                            ),
                    )
                    .child(self.mission_setup(t, cx))
                    .child(
                        div()
                            .flex_1()
                            .min_h_0()
                            .flex()
                            .gap(px(12.))
                            .p(px(16.))
                            .child(self.board_column(t, Col::Queued, cx))
                            .child(self.board_column(t, Col::Working, cx))
                            .child(self.board_column(t, Col::Done, cx)),
                    )
                    .child(self.composer_row(t, cx)),
            )
            .child(
                div()
                    .w(px(380.))
                    .flex_none()
                    .flex()
                    .flex_col()
                    .border_l_1()
                    .border_color(t.line)
                    .child(div().px(px(14.)).pt(px(12.)).pb(px(8.)).child(label(t, "Missions")))
                    .child(missions)
                    .child(div().px(px(14.)).pt(px(6.)).border_t_1().border_color(t.line).child(label(t, "Lead")))
                    .child(self.transcript(t, true, cx))
                    .children(self.approval_bar(t, cx)),
            );
        div().size_full().flex().flex_col().child(self.cowork_switch(t, cx)).child(div().flex_1().min_h_0().child(view)).into_any_element()
    }
}
