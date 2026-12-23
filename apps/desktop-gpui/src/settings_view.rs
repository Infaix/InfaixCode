//! Profile and settings page. Sections fold like an accordion; every control saves at once.
use super::*;
use prefs::{TEXT_MAX, TEXT_MIN};
use voice::LANGS;
use widgets::{control, radio, step_button, toggle};

const VERSION: &str = env!("CARGO_PKG_VERSION");

const SECTIONS: [(&str, &str, &str); 9] = [
    ("profile", "Profile", "How you appear in the app"),
    ("appearance", "Appearance", "Theme, motion and text size"),
    ("voice", "Voice input", "Offline dictation into the message box"),
    ("missions", "Cowork missions", "Defaults for the mission loop"),
    ("skills", "Skills", "Infaix skills pinned to your messages"),
    ("tools", "Tools", "Let agents use a browser and other tool servers"),
    ("models", "Models", "The model new messages use"),
    ("spend", "Keys and spend", "Provider keys and today's usage"),
    ("about", "Updates and about", "Get the latest version, and where things live"),
];

impl Shell {
    fn setting_row(&self, t: &Theme, name: &str, hint: &str, control: impl IntoElement) -> gpui::Div {
        div()
            .flex()
            .items_center()
            .gap(px(16.))
            .py(px(10.))
            .border_b_1()
            .border_color(alpha(t.line, 0.6))
            .child(
                div()
                    .flex_1()
                    .flex()
                    .flex_col()
                    .gap(px(2.))
                    .child(div().child(name.to_string()))
                    .when(!hint.is_empty(), |el| el.child(div().text_size(px(12.)).text_color(t.muted).child(hint.to_string()))),
            )
            .child(control)
    }

    fn section_body(&self, t: &Theme, key: &str, cx: &mut Context<Self>) -> AnyElement {
        match key {
            "profile" => {
                let typed = self.name_input.read(cx).text().to_string();
                let changed = typed.trim() != self.prefs.name;
                div()
                    .flex()
                    .flex_col()
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap(px(14.))
                            .py(px(10.))
                            .child(avatar(t, self.prefs.initials(), 56.0, true))
                            .child(
                                div()
                                    .flex()
                                    .flex_col()
                                    .gap(px(2.))
                                    .child(div().font_family(DISPLAY).text_size(px(18.)).child(if self.prefs.name.is_empty() {
                                        "No name set".to_string()
                                    } else {
                                        self.prefs.name.clone()
                                    }))
                                    .child(div().text_size(px(12.)).text_color(t.muted).child("Initials only. InfaixCode stores no photo and sends your name nowhere.")),
                            ),
                    )
                    .child(
                        self.setting_row(
                            t,
                            "Display name",
                            "Saved on this computer in your InfaixCode folder.",
                            div()
                                .flex()
                                .gap(px(8.))
                                .child(div().w(px(240.)).rounded(px(3.)).border_1().border_color(t.line).overflow_hidden().child(self.name_input.clone()))
                                .child(primary(t, "save-name", "Save name", changed).on_click(cx.listener(|this, _, _, cx| {
                                    this.save_name(cx);
                                    cx.notify();
                                }))),
                        ),
                    )
                    .into_any_element()
            }
            "appearance" => {
                let light = self.skin == Skin::Sky;
                let size = self.prefs.text_size;
                div()
                    .flex()
                    .flex_col()
                    .child(self.setting_row(
                        t,
                        "Theme",
                        "Dark is the Infaix brand ground. Light keeps the same purple.",
                        div()
                            .flex()
                            .gap(px(4.))
                            .child(radio(t, "theme-dark", "Dark", !light).on_click(cx.listener(move |this, _, _, cx| {
                                if this.skin != Skin::Hermes {
                                    this.toggle_theme(cx);
                                }
                                cx.notify();
                            })))
                            .child(radio(t, "theme-light", "Light", light).on_click(cx.listener(move |this, _, _, cx| {
                                if this.skin != Skin::Sky {
                                    this.toggle_theme(cx);
                                }
                                cx.notify();
                            }))),
                    ))
                    .child(self.setting_row(
                        t,
                        "Reduce motion",
                        "Stops the wipe, carousel, odometer and other animations.",
                        toggle(t, "reduce-motion", "Reduce motion", self.reduced).on_click(cx.listener(|this, _, _, cx| {
                            this.reduced = !this.reduced;
                            this.prefs.reduced = this.reduced;
                            this.save_prefs();
                            cx.notify();
                        })),
                    ))
                    .child(self.setting_row(
                        t,
                        "Text size",
                        "Base size for messages and lists.",
                        div()
                            .flex()
                            .items_center()
                            .gap(px(6.))
                            .child(step_button(t, "text-minus", "Smaller text", "-", size > TEXT_MIN).on_click(cx.listener(|this, _, _, cx| {
                                this.prefs.text_size = this.prefs.text_size.saturating_sub(1);
                                this.save_prefs();
                                cx.notify();
                            })))
                            .child(div().w(px(44.)).flex().justify_center().font_family(MONO).child(format!("{size} px")))
                            .child(step_button(t, "text-plus", "Larger text", "+", size < TEXT_MAX).on_click(cx.listener(|this, _, _, cx| {
                                this.prefs.text_size += 1;
                                this.save_prefs();
                                cx.notify();
                            }))),
                    ))
                    .into_any_element()
            }
            "voice" if !voice::HERE => self
                .setting_row(t, "Dictation", "Click the message box, then press the dictation key on your keyboard. You set it up in System Settings, under Keyboard.", div())
                .into_any_element(),
            "voice" => {
                let mut langs = div().flex().gap(px(4.));
                for (code, name) in LANGS {
                    let selected = self.prefs.voice_lang == code;
                    langs = langs.child(radio(t, SharedString::from(format!("lang-{code}")), name, selected).on_click(cx.listener(move |this, _, _, cx| {
                        this.prefs.voice_lang = code.to_string();
                        this.save_prefs();
                        if this.voice.listening() {
                            this.voice.stop();
                            this.voice.start(code);
                        }
                        cx.notify();
                    })));
                }
                let listening = self.voice.listening();
                div()
                    .flex()
                    .flex_col()
                    .child(self.setting_row(t, "Language", "Uses the speech recognizers installed with Windows. Nothing is uploaded.", langs))
                    .child(self.setting_row(
                        t,
                        "Try it",
                        if self.voice_last.is_empty() { "Phrases you say go into the message box." } else { "Last phrase heard:" },
                        ghost(t, "voice-test", if listening { "Stop listening" } else { "Start listening" }).on_click(cx.listener(|this, _, _, cx| {
                            this.toggle_voice();
                            cx.notify();
                        })),
                    ))
                    .when(!self.voice_last.is_empty(), |el| {
                        el.child(div().py(px(8.)).font_family(MONO).text_size(px(12.)).text_color(t.text).child(self.voice_last.clone()))
                    })
                    .into_any_element()
            }
            "missions" => {
                let rounds = self.prefs.mission_rounds;
                div()
                    .flex()
                    .flex_col()
                    .child(self.setting_row(
                        t,
                        "Default rounds",
                        "How many agent turns a new mission may take before it stops and asks you.",
                        div()
                            .flex()
                            .items_center()
                            .gap(px(6.))
                            .child(step_button(t, "def-rounds-minus", "Fewer rounds", "-", rounds > prefs::ROUNDS_MIN).on_click(cx.listener(|this, _, _, cx| {
                                this.prefs.mission_rounds = this.prefs.mission_rounds.saturating_sub(1);
                                this.save_prefs();
                                this.rounds = this.prefs.mission_rounds;
                                cx.notify();
                            })))
                            .child(div().w(px(28.)).flex().justify_center().font_family(MONO).child(format!("{rounds}")))
                            .child(step_button(t, "def-rounds-plus", "More rounds", "+", rounds < prefs::ROUNDS_MAX).on_click(cx.listener(|this, _, _, cx| {
                                this.prefs.mission_rounds += 1;
                                this.save_prefs();
                                this.rounds = this.prefs.mission_rounds;
                                cx.notify();
                            }))),
                    ))
                    .child(self.setting_row(
                        t,
                        "When a loop stops",
                        "Done, stuck (same result three times), out of rounds, or paused after three failed turns in a row.",
                        div(),
                    ))
                    .into_any_element()
            }
            "tools" => self.servers_setting(t, cx),
            "skills" => {
                let names: HashMap<&str, &str> = self.skills.iter().flatten().map(|row| (row.id.as_str(), row.name.as_str())).collect();
                let pinned = if self.pinned.is_empty() {
                    "None pinned".to_string()
                } else {
                    self.pinned.iter().map(|id| names.get(id.as_str()).copied().unwrap_or(id)).collect::<Vec<_>>().join(", ")
                };
                let saved = self.prefs.skills == self.pinned;
                div()
                    .flex()
                    .flex_col()
                    .child(self.setting_row(
                        t,
                        "Pinned now",
                        &pinned,
                        ghost(t, "settings-skills", "Choose skills").on_click(cx.listener(|this, _, window, cx| {
                            this.open_skills(window, cx);
                            cx.notify();
                        })),
                    ))
                    .child(match self.ecc {
                        None => self.setting_row(t, "ECC subagents and commands", "Loading.", div()),
                        Some(on) => self.setting_row(
                            t,
                            "ECC subagents and commands",
                            "The agent may hand work to reviewers and planners. Each one uses your model and counts towards your spending caps. Adds /ecc: commands.",
                            widgets::toggle(t, "ecc", "ECC subagents and commands", on).on_click(cx.listener(move |this, _, _, cx| {
                                this.ecc = Some(!on);
                                this.send_cmd(Cmd::EngineSettings { ecc: Some(!on) });
                                this.send_cmd(Cmd::Commands { root: this.project_root.clone() });
                                cx.notify();
                            })),
                        ),
                    })
                    .child(self.setting_row(
                        t,
                        "Keep these for new sessions",
                        "Saves the pinned list so it is there next time the app opens.",
                        primary(t, "save-skills", if saved { "Saved" } else { "Save as default" }, !saved).on_click(cx.listener(|this, _, _, cx| {
                            this.prefs.skills = this.pinned.clone();
                            this.save_prefs();
                            this.toast("Pinned skills saved as the default", Tone::Ok);
                            cx.notify();
                        })),
                    ))
                    .child(div().py(px(8.)).text_size(px(12.)).text_color(t.muted).child(
                        "Built-in skills come from github.com/Infaix/Skills and github.com/affaan-m/ECC (both MIT). Add your own as folders with a SKILL.md under ~/.infaix/skills.",
                    ))
                    .into_any_element()
            }
            "models" => {
                let current = self.models.get(self.model_idx).map(|row| row.label.clone()).unwrap_or_else(|| "No models loaded".into());
                let mut menu = div().flex().flex_col();
                if self.model_menu {
                    menu = menu.child(
                        div()
                            .id("model-menu")
                            .role(gpui::Role::ListBox)
                            .mt(px(6.))
                            .max_h(px(240.))
                            .overflow_y_scroll()
                            .rounded(px(4.))
                            .border_1()
                            .border_color(t.line)
                            .bg(t.panel_2)
                            .children(self.models.iter().enumerate().map(|(i, row)| {
                                let hover = t.panel;
                                control(t, SharedString::from(format!("pick-model-{i}")), format!("Use {}", row.label))
                                    .role(gpui::Role::ListBoxOption)
                                    .px(px(10.))
                                    .py(px(6.))
                                    .flex()
                                    .gap(px(8.))
                                    .hover(move |style| style.bg(hover))
                                    .when(i == self.model_idx, |el| el.text_color(t.accent))
                                    .child(div().flex_1().truncate().child(row.label.clone()))
                                    .child(div().font_family(MONO).text_size(px(11.)).text_color(t.muted).child(row.route.clone()))
                                    .when(row.free, |el| el.child(div().text_size(px(11.)).text_color(t.ok).child("free")))
                                    .on_click(cx.listener(move |this, _, _, cx| {
                                        this.select_model(i);
                                        this.model_menu = false;
                                        if let Some(row) = this.models.get(i) {
                                            this.prefs.default_model = row.route.clone();
                                        }
                                        this.save_prefs();
                                        cx.notify();
                                    }))
                            })),
                    );
                }
                div()
                    .flex()
                    .flex_col()
                    .child(self.setting_row(
                        t,
                        "Default model",
                        "New messages and missions use it. The Chat carousel changes it too.",
                        ghost(t, "model-dropdown", format!("{current}  {}", if self.model_menu { "▴" } else { "▾" })).on_click(cx.listener(|this, _, _, cx| {
                            this.model_menu = !this.model_menu;
                            cx.notify();
                        })),
                    ))
                    .child(menu)
                    .into_any_element()
            }
            "spend" => div()
                .flex()
                .flex_col()
                .child(self.setting_row(
                    t,
                    "Provider keys",
                    "Keys live in your keys folder and are read only by the gate. Paste a key there, then reload.",
                    ghost(t, "open-keys", "Open keys folder").on_click(cx.listener(|this, _, _, cx| {
                        this.send_cmd(Cmd::OpenKeys);
                        cx.notify();
                    })),
                ))
                .child(self.setting_row(
                    t,
                    "Used today",
                    "From the gate's own records. Grants are capped at $50 and 30 days.",
                    div()
                        .flex()
                        .items_center()
                        .gap(px(8.))
                        .child(odometer_view(t, self.today_tokens.value(self.reduced)))
                        .child(div().text_size(px(12.)).text_color(t.muted).child("tokens"))
                        .child(div().font_family(MONO).child(format!("${:.4}", self.today_cost.value(self.reduced)))),
                ))
                .into_any_element(),
            _ => div()
                .flex()
                .flex_col()
                .child(self.update_setting(t, cx))
                .child(self.setting_row(t, "InfaixCode desktop", &format!("Version {VERSION}. Built with GPUI on the local engine."), div().child(img(self.logo.clone()).w(px(12.)).h(px(30.)))))
                .child(self.setting_row(t, "Engine", &if self.port == 0 { "Not connected".to_string() } else { format!("Running on 127.0.0.1:{}", self.port) }, div()))
                .child(self.setting_row(t, "This folder", &self.project_root, div()))
                .child(self.setting_row(t, "Fonts", "Space Grotesk and Inter, both under the SIL Open Font License.", div()))
                .into_any_element(),
        }
    }

    pub(crate) fn save_name(&mut self, cx: &mut Context<Self>) {
        let name = self.name_input.read(cx).text().trim().to_string();
        self.prefs.name = name;
        self.save_prefs();
        self.toast("Name saved", Tone::Ok);
    }

    pub(crate) fn settings_view(&self, t: &Theme, cx: &mut Context<Self>) -> AnyElement {
        // Left: section list for scanning and jumping. Right: the sections as an accordion.
        let mut nav = div().w(px(220.)).flex_none().flex().flex_col().gap(px(2.)).p(px(12.)).bg(t.bg_soft).border_r_1().border_color(t.line);
        nav = nav.child(div().px(px(8.)).pb(px(8.)).font_family(DISPLAY).text_size(px(18.)).font_weight(FontWeight::SEMIBOLD).child("Settings"));
        for (key, name, _) in SECTIONS {
            let open = self.sections.contains(key);
            let hover = t.panel;
            nav = nav.child(
                control(t, SharedString::from(format!("nav-{key}")), format!("Open {name}"))
                    .px(px(8.))
                    .py(px(6.))
                    .rounded(px(3.))
                    .text_color(if open { t.text } else { t.muted })
                    .when(open, |el| el.bg(t.panel))
                    .hover(move |style| style.bg(hover))
                    .child(name)
                    .on_click(cx.listener(move |this, _, _, cx| {
                        // Jumping from the list shows that one section at the top; the headers below still fold.
                        this.sections.clear();
                        this.sections.insert(key);
                        cx.notify();
                    })),
            );
        }
        let mut body = div().id("settings").flex_1().min_w_0().overflow_y_scroll().px(px(32.)).py(px(20.)).flex().flex_col().gap(px(10.));
        body = body.child(
            div()
                .flex()
                .items_center()
                .gap(px(6.))
                .text_size(px(12.))
                .text_color(t.muted)
                .child(
                    control(t, "crumb-home", "Back to Chat")
                        .hover(|style| style.underline())
                        .child("InfaixCode")
                        .on_click(cx.listener(|this, _, _, cx| {
                            this.set_tab(Tab::Chat);
                            cx.notify();
                        })),
                )
                .child("/")
                .child(div().text_color(t.text).child("Settings")),
        );
        for (key, name, hint) in SECTIONS {
            let open = self.sections.contains(key);
            body = body.child(
                div()
                    .max_w(px(820.))
                    .rounded(px(4.))
                    .border_1()
                    .border_color(t.line)
                    .bg(t.panel)
                    .child(
                        control(t, SharedString::from(format!("sec-{key}")), format!("{} {name}", if open { "Collapse" } else { "Expand" }))
                            .aria_expanded(open)
                            .px(px(16.))
                            .py(px(12.))
                            .flex()
                            .items_center()
                            .gap(px(12.))
                            .child(div().w(px(14.)).text_size(px(16.)).text_color(t.accent).child(if open { "−" } else { "+" }))
                            .child(
                                div()
                                    .flex_1()
                                    .flex()
                                    .flex_col()
                                    .child(div().font_family(DISPLAY).text_size(px(15.)).font_weight(FontWeight::SEMIBOLD).child(name))
                                    .child(div().text_size(px(12.)).text_color(t.muted).child(hint)),
                            )
                            .on_click(cx.listener(move |this, _, _, cx| {
                                if !this.sections.remove(key) {
                                    this.sections.insert(key);
                                }
                                cx.notify();
                            })),
                    )
                    .when(open, |el| el.child(div().px(px(16.)).pb(px(8.)).border_t_1().border_color(t.line).child(self.section_body(t, key, cx)))),
            );
        }
        div().size_full().flex().child(nav).child(body).into_any_element()
    }
}
