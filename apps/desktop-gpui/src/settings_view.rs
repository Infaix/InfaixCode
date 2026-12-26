//! Profile and settings page. Sections fold like an accordion; every control saves at once.
use super::*;
use prefs::{TEXT_MAX, TEXT_MIN};
use voice::LANGS;
use widgets::{control, radio, step_button, toggle};

const VERSION: &str = env!("CARGO_PKG_VERSION");

/// Key, name, what it is for, and more words the search finds it by.
pub(crate) const SECTIONS: [(&str, &str, &str, &str); 21] = [
    ("profile", "Profile", "How you appear in the app", "name avatar initials"),
    ("apikeys", "API keys", "Connect the services your models come from", "provider nvidia openrouter openai deepseek opencode token paste account"),
    ("local", "Local models", "Free models that run on this computer", "ollama lm studio lmstudio gguf hugging face download offline iteracoder"),
    ("agents", "Other agents", "Claude Code, Codex, OpenCode and others in this app", "claude codex opencode gemini cursor copilot antigravity hermes acp login plan"),
    ("models", "Models", "Your default and your favourites", "provider default star automatic order compact summarise context"),
    ("appearance", "Appearance", "Theme, motion and text size", "dark light system colour color font"),
    ("editor", "Editor", "How code looks and behaves", "font tab indent spaces line numbers minimap brackets guides language server"),
    ("files", "Files", "Saving and tidying", "auto save trim whitespace newline"),
    ("suggest", "Suggestions", "Grey code ahead of your cursor", "inline completion autocomplete ghost ai model tab ollama"),
    ("layout", "Layout", "Where the panels sit", "dock panel left right bottom move"),
    ("extensions", "Extensions", "Themes and snippets you added", "plugin vscode open vsx"),
    ("keys", "Keyboard shortcuts", "Every shortcut in one list", "keybinding hotkey"),
    ("voice", "Voice input", "Offline dictation into the message box", "speech microphone language"),
    ("missions", "Cowork missions", "Defaults for the mission loop", "rounds goal"),
    ("skills", "Skills", "Infaix skills pinned to your messages", "ecc"),
    ("memory", "Memory", "What agents remember about this project, and skills they wrote", "notes learn remember skill"),
    ("tools", "Tools", "Let agents use a browser and other tool servers", "mcp playwright"),
    ("sandbox", "Sandbox and checks", "What agents may do by themselves", "box isolate safe permission commands language server errors tidy undo"),
    ("trust", "Trust and Git", "What this folder may do", "github permission source control"),
    ("spend", "Spending", "Today's usage and the last weeks", "cost budget tokens"),
    ("about", "Updates and about", "Get the latest version, uninstall, and where things live", "version settings file json remove"),
];

impl Shell {
    /// A switch that flips one preference.
    fn switch_row(&self, t: &Theme, name: &'static str, hint: &'static str, on: bool, flip: fn(&mut Prefs), cx: &mut Context<Self>) -> gpui::Div {
        self.setting_row(t, name, hint, toggle(t, name, name, on).on_click(cx.listener(move |this, _, _, cx| {
            flip(&mut this.prefs);
            this.save_prefs();
            this.apply_editor(cx);
            this.load_marks();
            cx.notify();
        })))
    }

    fn number_row(&self, t: &Theme, name: &'static str, hint: &'static str, value: u8, range: (u8, u8), set: fn(&mut Prefs, u8), cx: &mut Context<Self>) -> gpui::Div {
        let step = |id: &'static str, label: &'static str, glyph: &'static str, to: u8, able: bool, cx: &mut Context<Self>| {
            step_button(t, SharedString::from(format!("{name}-{id}")), label, glyph, able).on_click(cx.listener(move |this, _, _, cx| {
                set(&mut this.prefs, to);
                this.save_prefs();
                this.apply_editor(cx);
                cx.notify();
            }))
        };
        self.setting_row(
            t,
            name,
            hint,
            div()
                .flex()
                .items_center()
                .gap(px(6.))
                .child(step("less", "Less", "-", value.saturating_sub(1), value > range.0, cx))
                .child(div().w(px(44.)).flex().justify_center().font_family(MONO).child(value.to_string()))
                .child(step("more", "More", "+", value + 1, value < range.1, cx)),
        )
    }

    fn keys_setting(&self, t: &Theme) -> AnyElement {
        const MORE: [(&str, &str); 11] = [
            ("Take the grey suggestion", "Tab"),
            ("Take its next word", "Ctrl+Right"),
            ("Show suggestions", "Ctrl+Space"),
            ("Explain the code at the cursor", "Ctrl+Shift+Space"),
            ("Add a cursor with the mouse", "Alt+Click"),
            ("Go to a definition with the mouse", "Ctrl+Click"),
            ("Allow what the agent asks", "Ctrl+Y"),
            ("Refuse what the agent asks", "Ctrl+N"),
            ("Open the menu bar", "F10"),
            ("Choose model", "Ctrl+Shift+M"),
            ("New session", "Ctrl+Shift+N"),
        ];
        let line = |name: String, keys: &'static str| div().flex().items_center().py(px(4.)).text_size(px(13.)).child(div().flex_1().child(name)).child(menu_view::key_hint(t, keys));
        let mut out = div().flex().flex_col();
        for (menu, items) in self.menus() {
            let rows: Vec<_> = items.into_iter().filter(|item| !item.keys.is_empty()).collect();
            if !rows.is_empty() {
                out = out.child(div().pt(px(12.)).pb(px(2.)).font_weight(FontWeight::SEMIBOLD).text_size(px(13.)).child(menu)).children(rows.into_iter().map(|item| line(item.label, item.keys)));
            }
        }
        out.child(div().pt(px(12.)).pb(px(2.)).font_weight(FontWeight::SEMIBOLD).text_size(px(13.)).child("More")).children(MORE.into_iter().map(|(name, keys)| line(name.into(), keys))).into_any_element()
    }

    /// The last 30 days, by day and by model. Bars compare rows of one list with each other.
    fn usage_view(&self, t: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let out = div().flex().flex_col().gap(px(3.)).child(div().pt(px(14.)).pb(px(4.)).flex().items_center().child(div().flex_1().font_weight(FontWeight::SEMIBOLD).child("Last 30 days")).child(ghost(t, "usage-load", if self.usage_report.is_some() { "Refresh" } else { "Show" }).on_click(cx.listener(|this, _, _, _| this.load_usage()))));
        let Some(report) = &self.usage_report else { return out.into_any_element() };
        let rows = |key: &str| report[key].as_array().cloned().unwrap_or_default();
        let (days, models) = (rows("days"), rows("models"));
        if days.is_empty() {
            return out.child(div().text_size(px(13.)).text_color(t.muted).child("Nothing used in the last 30 days.")).into_any_element();
        }
        // Free models cost nothing, so their days are compared by tokens.
        let paid = days.iter().any(|row| row["costUsd"].as_f64().unwrap_or(0.) > 0.);
        let size = |row: &Value| if paid { row["costUsd"].as_f64().unwrap_or(0.) } else { row["tokens"].as_f64().unwrap_or(0.) };
        let list = |rows: &[Value], name: fn(&Value) -> String| {
            let most = rows.iter().map(size).fold(0f64, f64::max).max(f64::MIN_POSITIVE);
            div().flex().flex_col().gap(px(4.)).children(rows.iter().map(|row| {
                div()
                    .flex()
                    .items_center()
                    .gap(px(10.))
                    .text_size(px(12.))
                    .child(div().w(px(220.)).flex_none().truncate().child(name(row)))
                    .child(div().flex_1().child(widgets::progress_bar(t, (size(row) / most) as f32, t.accent)))
                    .child(div().w(px(110.)).flex_none().flex().justify_end().text_color(t.muted).child(format!("{} tokens", activity::thousands(row["tokens"].as_f64().unwrap_or(0.) as u64))))
                    .child(div().w(px(76.)).flex_none().flex().justify_end().font_family(MONO).child(steps::money(row["costUsd"].as_f64().unwrap_or(0.))))
            }))
        };
        out.child(list(&days, |row| studio::s(row, "day").to_string()))
            .child(div().pt(px(14.)).pb(px(4.)).font_weight(FontWeight::SEMIBOLD).child("By model"))
            .child(list(&models, |row| format!("{}/{}", studio::s(row, "provider"), studio::s(row, "model"))))
            .child(div().pt(px(6.)).text_size(px(12.)).text_color(t.muted).child("Days are in UTC, like the daily limit."))
            .into_any_element()
    }

    /// Short model answers can come from any model in the list. The hint says where the code goes.
    fn suggest_setting(&self, t: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let chosen = self.prefs.suggest_model.clone();
        let fits = |route: &str| {
            let name = route.to_lowercase();
            ["coder", "codestral", "starcoder", "deepseek", "fim", "codegemma", "granite"].iter().any(|word| name.contains(word)) || name.starts_with("ollama/")
        };
        let row = |route: String, label: String, free: bool, cx: &mut Context<Self>| {
            radio(t, SharedString::from(format!("suggest-{route}")), if free { format!("{label} (free)") } else { label }, chosen == route).on_click(cx.listener(move |this, _, _, cx| {
                this.prefs.suggest_model = route.clone();
                this.save_prefs();
                cx.notify();
            }))
        };
        let list: Vec<(String, String, bool)> = self.models.iter().filter(|model| fits(&model.route)).take(40).map(|model| (model.route.clone(), model.route.clone(), model.free)).collect();
        let mut models = div().id("suggest-models").role(gpui::Role::RadioGroup).aria_label("Model for suggestions").max_h(px(260.)).overflow_y_scroll().flex().flex_col();
        models = models.child(row(String::new(), "The model you chat with".into(), false, cx));
        for (route, label, free) in list {
            models = models.child(row(route, label, free, cx));
        }
        div()
            .flex()
            .flex_col()
            .child(self.switch_row(t, "Suggest code while typing", "Sends the code around your cursor to the model below each time you pause. Up to $0.25 a day, inside your daily limit.", self.prefs.suggest, |p| p.suggest = !p.suggest, cx))
            .child(self.setting_row(t, "Model", "Small coding models answer fastest. Models under ollama/ run on this computer, so your code stays here and costs nothing.", div()))
            .child(models)
            .child(div().py(px(8.)).text_size(px(12.)).text_color(t.muted).child("For a local one, download Qwen2.5 Coder 1.5B under Local models. It needs Ollama. Files named like keys or .env are never sent."))
            .children(self.studio.quiet.clone().map(|why| div().py(px(4.)).text_size(px(12.)).text_color(t.muted).child(format!("Last answer: {why}"))))
            .into_any_element()
    }

    fn more_settings(&self, t: &Theme, key: &str, cx: &mut Context<Self>) -> AnyElement {
        let p = &self.prefs;
        let list = div().flex().flex_col();
        match key {
            "editor" => list
                .child(self.number_row(t, "Code size", "Text size in the editor, in pixels.", p.code_size, (prefs::CODE_MIN, prefs::CODE_MAX), |p, to| p.code_size = to, cx))
                .child(self.number_row(t, "Tab width", "For new files. A file that is already indented keeps its own style.", p.tab_size, (1, 8), |p, to| p.tab_size = to, cx))
                .child(self.switch_row(t, "Indent with spaces", "Off uses tab characters in new files.", p.spaces, |p| p.spaces = !p.spaces, cx))
                .child(self.switch_row(t, "Line numbers", "", p.line_numbers, |p| p.line_numbers = !p.line_numbers, cx))
                .child(self.switch_row(t, "Indent guides", "Thin lines that show which block a line belongs to.", p.guides, |p| p.guides = !p.guides, cx))
                .child(self.switch_row(t, "Mark the current line", "", p.current_line, |p| p.current_line = !p.current_line, cx))
                .child(self.switch_row(t, "Overview on the right", "A small picture of the whole file. Click it to jump.", p.minimap, |p| p.minimap = !p.minimap, cx))
                .child(self.switch_row(t, "Show spaces", "A dot for every space and tab.", p.blanks, |p| p.blanks = !p.blanks, cx))
                .child(self.switch_row(t, "Close brackets and quotes", "Typing ( adds ) and wraps a selection.", p.close_pairs, |p| p.close_pairs = !p.close_pairs, cx))
                .child(self.switch_row(t, "Suggest words from the file", "A list while you type. Snippets show either way.", p.word_choices, |p| p.word_choices = !p.word_choices, cx))
                .child(self.switch_row(t, "Language servers", "Errors, definitions and formatting from programs you installed, such as rust-analyzer. Only in folders you trust.", p.servers, |p| p.servers = !p.servers, cx))
                .into_any_element(),
            "files" => list
                .child(self.switch_row(t, "Save automatically", "About a second after you stop typing.", p.auto_save, |p| p.auto_save = !p.auto_save, cx))
                .child(self.switch_row(t, "Remove spaces at line ends", "When you save yourself. Automatic saves leave the text alone.", p.trim_on_save, |p| p.trim_on_save = !p.trim_on_save, cx))
                .child(self.switch_row(t, "End files with a line break", "When you save yourself.", p.last_break, |p| p.last_break = !p.last_break, cx))
                .into_any_element(),
            "layout" => {
                let mut list = list;
                for view in docks::VIEWS {
                    let here = p.places.dock_of(view);
                    let mut choices = div().flex().gap(px(4.));
                    for dock in docks::DOCKS {
                        choices = choices.child(radio(t, SharedString::from(format!("{}-{}", view.name(), dock.name())), dock.name(), here == dock).on_click(cx.listener(move |this, _, _, cx| {
                            if this.prefs.places.dock_of(view) != dock {
                                this.move_view(view, dock, None, cx);
                            }
                        })));
                    }
                    list = list.child(self.setting_row(t, view.name(), view.about(), choices));
                }
                list.child(self.setting_row(t, "Start over", "Puts every panel back where it was at first.", ghost(t, "layout-reset", "Reset the layout").on_click(cx.listener(|this, _, window, cx| {
                    this.perform(&What::ResetLayout, window, cx);
                    this.set_tab(Tab::Settings);
                }))))
                .into_any_element()
            }
            "extensions" => {
                let count = self.studio.installed.as_ref().map_or(0, Vec::len);
                list.child(self.setting_row(t, "Installed", "Themes and snippets come from Open VSX, the open registry for VS Code extensions. Code inside an extension never runs here.", div().font_family(MONO).child(count.to_string())))
                    .child(div().py(px(10.)).flex().child(primary(t, "open-extensions", "Open the Marketplace", true).on_click(cx.listener(|this, _, _, cx| {
                        this.show_market(studio::Shelf::Skills, cx);
                        cx.notify();
                    }))))
                    .into_any_element()
            }
            "trust" => {
                let trusted = self.trusted == Some(true);
                list.child(self.setting_row(t, "Trust this folder", "Lets Git, language servers and check commands run here. A project can bring programs of its own, so trust only what you know.", toggle(t, "trust-folder", "Trust this folder", trusted).on_click(cx.listener(move |this, _, _, cx| {
                    this.send_cmd(Cmd::Trust { session: this.session.clone(), root: this.project_root.clone(), trusted: !trusted });
                    cx.notify();
                }))))
                .child(self.setting_row(t, "GitHub", "Sign in, publish and see pull requests in the Git panel.", ghost(t, "open-git", "Open Git").on_click(cx.listener(|this, _, window, cx| this.show_view(View::Git, window, cx)))))
                .into_any_element()
            }
            "suggest" => self.suggest_setting(t, cx),
            _ => self.keys_setting(t),
        }
    }

    pub(crate) fn setting_row(&self, t: &Theme, name: &str, hint: &str, control: impl IntoElement) -> gpui::Div {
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
                    .min_w_0()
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
            "editor" | "files" | "layout" | "extensions" | "trust" | "suggest" | "keys" => self.more_settings(t, key, cx),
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
                                .child(div().w(px(240.)).rounded(px(widgets::R_SMALL)).border_1().border_color(t.line).overflow_hidden().child(self.name_input.clone()))
                                .child(primary(t, "save-name", "Save name", changed).on_click(cx.listener(|this, _, _, cx| {
                                    this.save_name(cx);
                                    cx.notify();
                                }))),
                        ),
                    )
                    .into_any_element()
            }
            "appearance" => {
                let size = self.prefs.text_size;
                div()
                    .flex()
                    .flex_col()
                    .child({
                        let mut choices = div().flex().flex_wrap().justify_end().gap(px(4.)).max_w(px(420.));
                        let fixed = [("system", "Match the system"), ("dark", "Dark"), ("light", "Light")].into_iter().map(|(id, name)| (id.to_string(), name.to_string()));
                        let added = self.studio.installed.iter().flatten().filter(|row| row["enabled"].as_bool() != Some(false)).flat_map(|row| row["themes"].as_array().into_iter().flatten()).map(|theme| (studio::s(theme, "id").to_string(), studio::s(theme, "label").to_string()));
                        for (id, name) in fixed.chain(added.take(30)) {
                            choices = choices.child(radio(t, SharedString::from(format!("theme-{id}")), name, self.prefs.theme == id).on_click(cx.listener(move |this, _, window, cx| {
                                this.use_theme(&id, window, cx);
                                cx.notify();
                            })));
                        }
                        self.setting_row(t, "Theme", "Dark is the Infaix brand ground. Light keeps the same purple. More themes are under Extensions.", choices)
                    })
                    .child(self.setting_row(
                        t,
                        "Glass window",
                        "The edges of the window let a little of your desktop shine through. Themes you installed stay solid.",
                        toggle(t, "glass", "Glass window", self.prefs.glass).on_click(cx.listener(|this, _, window, cx| {
                            this.prefs.glass = !this.prefs.glass;
                            window.set_background_appearance(background(this.prefs.glass));
                            this.save_prefs();
                            cx.notify();
                        })),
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
                let hearing = self.heard.whole();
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
                        if !hearing.is_empty() { "Hearing this. It goes into the message box when you stop:" } else if self.voice_last.is_empty() { "What you say goes into the message box when you stop." } else { "Last phrase heard:" },
                        ghost(t, "voice-test", if listening { "Stop listening" } else { "Start listening" }).on_click(cx.listener(|this, _, _, cx| {
                            this.toggle_voice(cx);
                            cx.notify();
                        })),
                    ))
                    .when(!self.voice_last.is_empty() || !hearing.is_empty(), |el| {
                        el.child(div().py(px(8.)).font_family(MONO).text_size(px(12.)).text_color(t.text).child(if hearing.is_empty() { self.voice_last.clone() } else { hearing.clone() }))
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
                let name = |route: &String| self.models.iter().find(|row| row.route == *route).map(|row| row.label.clone()).unwrap_or_else(|| route.clone());
                let current = if self.prefs.default_model.is_empty() { "None chosen".to_string() } else { name(&self.prefs.default_model) };
                let mut stars = div().flex().flex_col();
                for (at, route) in self.prefs.favourites.iter().enumerate() {
                    let (top, gone) = (route.clone(), route.clone());
                    stars = stars.child(self.setting_row(
                        t,
                        &name(route),
                        &models_view::provider_name(route.split('/').next().unwrap_or("")),
                        div()
                            .flex()
                            .gap(px(6.))
                            .when(at > 0, |el| {
                                el.child(ghost(t, SharedString::from(format!("fav-top-{at}")), "Move to top").on_click(cx.listener(move |this, _, _, cx| {
                                    this.favourite_first(&top);
                                    cx.notify();
                                })))
                            })
                            .child(ghost(t, SharedString::from(format!("fav-gone-{at}")), "Remove").on_click(cx.listener(move |this, _, _, cx| {
                                this.toggle_favourite(gone.clone());
                                cx.notify();
                            }))),
                    ));
                }
                div()
                    .flex()
                    .flex_col()
                    .child(self.setting_row(
                        t,
                        "Default model",
                        "The one the app starts with. The button below the message box changes it for what you send next.",
                        div().flex().items_center().gap(px(10.)).child(div().text_size(px(13.)).child(current)).child(ghost(t, "default-model", "Choose").on_click(cx.listener(|this, _, window, cx| {
                            this.open_models_for(chats::PickFor::Default, window, cx);
                            cx.notify();
                        }))),
                    ))
                    .child(self.compact_setting(t, cx))
                    .child(self.order_section(t, cx))
                    .child(div().pt(px(18.)).pb(px(4.)).font_weight(FontWeight::SEMIBOLD).child("Favourites"))
                    .when(self.prefs.favourites.is_empty(), |el| el.child(div().text_size(px(13.)).text_color(t.muted).child("None yet. Press the star beside a model in the model list, and it stays on top there.")))
                    .child(stars)
                    .into_any_element()
            }
            "apikeys" => self.keys_section(t, cx),
            "local" => self.local_section(t, cx),
            "agents" => self.agents_section(t, cx),
            "sandbox" => self.sandbox_section(t, cx),
            "memory" => self.memory_section(t, cx),
            "spend" => div()
                .flex()
                .flex_col()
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
                        .child(div().font_family(MONO).child(steps::money(self.today_cost.value(self.reduced)))),
                ))
                .child(self.usage_view(t, cx))
                .into_any_element(),
            _ => div()
                .flex()
                .flex_col()
                .child(self.update_setting(t, cx))
                .child(self.setup_check(t, cx))
                .child(self.setting_row(t, "InfaixCode desktop", &format!("Version {VERSION}. Built with GPUI on the local engine."), div().child(img(self.logo(t, false)).h(px(44.)).w(px(20.4)))))
                .child(self.setting_row(t, "Engine", &if self.port == 0 { "Not connected".to_string() } else { format!("Running on 127.0.0.1:{}", self.port) }, div()))
                .child(self.setting_row(t, "This folder", &self.project_root, div()))
                .child(self.setting_row(t, "Fonts", "Space Grotesk and Inter, both under the SIL Open Font License.", div()))
                .child(self.uninstall_setting(t, cx))
                .into_any_element(),
        }
    }

    pub(crate) fn save_name(&mut self, cx: &mut Context<Self>) {
        let name = self.name_input.read(cx).text().trim().to_string();
        self.prefs.name = name;
        self.save_prefs();
        self.toast("Name saved", Tone::Ok);
    }

    /// Which sections match what is typed in the search box. Every word has to occur.
    fn found_sections(query: &str) -> Vec<&'static str> {
        let words: Vec<String> = query.to_lowercase().split_whitespace().map(str::to_string).collect();
        let hit = |(_, name, hint, more): &(&str, &str, &str, &str)| {
            let text = format!("{name} {hint} {more}").to_lowercase();
            words.iter().all(|word| text.contains(word.as_str()))
        };
        SECTIONS.iter().filter(|row| hit(row)).map(|row| row.0).collect()
    }

    pub(crate) fn settings_view(&self, t: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let query = self.studio.setting_query.read(cx).text().trim().to_string();
        let found = Self::found_sections(&query);
        let mut nav = div().id("settings-nav").w(px(230.)).h_full().flex_none().overflow_y_scroll().flex().flex_col().gap(px(1.)).p(px(12.)).bg(t.bg_soft).border_r_1().border_color(t.line);
        nav = nav
            .child(div().px(px(8.)).pb(px(8.)).font_family(DISPLAY).text_size(px(18.)).font_weight(FontWeight::SEMIBOLD).child("Settings"))
            .child(div().mb(px(8.)).flex_none().rounded(px(widgets::R_SMALL)).border_1().border_color(t.line).overflow_hidden().child(self.studio.setting_query.clone()));
        for (key, name, _, _) in SECTIONS.into_iter().filter(|row| found.contains(&row.0)) {
            let open = query.is_empty() && self.section == key;
            let hover = t.panel;
            nav = nav.child(
                control(t, SharedString::from(format!("nav-{key}")), format!("Open {name}"))
                    .role(gpui::Role::Tab)
                    .aria_selected(open)
                    .flex_none()
                    .px(px(8.))
                    .py(px(5.))
                    .rounded(px(widgets::R_SMALL))
                    .border_1()
                    .border_color(alpha(t.line, 0.))
                    .text_size(px(13.))
                    .text_color(if open { t.text } else { t.muted })
                    .when(open, |el| el.bg(t.panel_2))
                    .hover(move |style| style.bg(hover))
                    .child(name)
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.section = key;
                        this.studio.setting_query.update(cx, |input, cx| input.set_text("", cx));
                        cx.notify();
                    })),
            );
        }
        let mut body = div().id("settings").flex_1().min_w_0().h_full().overflow_y_scroll().px(px(36.)).py(px(24.)).flex().flex_col().gap(px(28.));
        let shown: Vec<&str> = if query.is_empty() { vec![self.section] } else { found };
        if shown.is_empty() {
            body = body.child(div().text_color(t.muted).child("No setting matches that. Try another word."));
        }
        for (key, name, hint, _) in SECTIONS.into_iter().filter(|row| shown.contains(&row.0)) {
            body = body.child(
                div()
                    .max_w(px(820.))
                    .flex_none()
                    .flex()
                    .flex_col()
                    .child(div().font_family(DISPLAY).text_size(px(22.)).font_weight(FontWeight::SEMIBOLD).child(name))
                    .child(div().pb(px(10.)).text_size(px(13.)).text_color(t.muted).child(hint))
                    .child(self.section_body(t, key, cx)),
            );
        }
        div().size_full().flex().child(nav).child(body).into_any_element()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn search_finds_settings_by_other_words() {
        assert_eq!(Shell::found_sections("dark"), ["appearance"]);
        assert_eq!(Shell::found_sections("autocomplete model"), ["suggest"]);
        assert_eq!(Shell::found_sections("").len(), SECTIONS.len());
        assert!(Shell::found_sections("zzz").is_empty());
    }
}
