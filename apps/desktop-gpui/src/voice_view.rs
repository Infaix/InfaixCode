//! Voice input on screen: the recording panel, and the settings page with the models, your words and dictation everywhere.
use super::*;
use local_view::gigabytes;
use widgets::{control, progress_bar, radio, toggle};
use words::Swap;

#[derive(Clone, Default, PartialEq, Debug)]
pub(crate) struct SpeechModel {
    pub id: String,
    pub name: String,
    pub about: String,
    pub languages: String,
    pub wrong: f64,
    pub size: u64,
    pub path: String,
    /// Downloaded by this app, so this app may delete it.
    pub mine: bool,
    /// How far a download is, and why it failed.
    pub job: Option<(u64, u64, String)>,
}

#[derive(Default, Debug)]
pub(crate) struct SpeechList {
    pub engine: String,
    /// What the engine still costs to download.
    pub engine_size: u64,
    pub works: bool,
    pub models: Vec<SpeechModel>,
}

pub(crate) struct VoicePage {
    pub list: Option<SpeechList>,
    pub asked: Option<Instant>,
    pub microphones: Option<Vec<String>>,
    /// Where the model last ran, such as "Vulkan0".
    pub place: String,
    pub word: Entity<TextInput>,
    pub heard: Entity<TextInput>,
    pub write: Entity<TextInput>,
    pub problem: Option<String>,
}

impl VoicePage {
    pub fn new(cx: &mut Context<Shell>) -> Self {
        Self {
            list: None,
            asked: None,
            microphones: None,
            place: String::new(),
            word: cx.new(|cx| TextInput::new("A name or word, e.g. Infaix", cx)),
            heard: cx.new(|cx| TextInput::new("When it hears, e.g. cohort", cx)),
            write: cx.new(|cx| TextInput::new("write, e.g. Cowork", cx)),
            problem: None,
        }
    }
}

pub(crate) fn read_list(body: &Value) -> SpeechList {
    let text = |row: &Value, key: &str| row[key].as_str().unwrap_or("").to_string();
    SpeechList {
        engine: text(&body["engine"], "path"),
        engine_size: body["engine"]["size"].as_u64().unwrap_or(0),
        works: body["engine"]["works"].as_bool() == Some(true),
        models: body["models"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|row| SpeechModel {
                id: text(row, "id"),
                name: text(row, "name"),
                about: text(row, "about"),
                languages: text(row, "languages"),
                wrong: row["wrong"].as_f64().unwrap_or(0.),
                size: row["size"].as_u64().unwrap_or(0),
                path: text(row, "path"),
                mine: row["mine"].as_bool() == Some(true),
                job: row["job"].is_object().then(|| (row["job"]["done"].as_u64().unwrap_or(0), row["job"]["total"].as_u64().unwrap_or(0), text(&row["job"], "error"))),
            })
            .collect(),
    }
}

/// The model in use: your choice while it is there, else the first one there is.
pub(crate) fn chosen<'a>(list: &'a SpeechList, choice: &str) -> Option<&'a SpeechModel> {
    if choice == voice::WINDOWS || list.engine.is_empty() {
        return None;
    }
    let mut there = list.models.iter().filter(|model| !model.path.is_empty());
    there.clone().find(|model| model.id == choice).or_else(|| there.next())
}

/// Bars for the loudness, and the words so far in a quiet line. The oldest fade.
pub(crate) fn recording(t: &Theme, heard: &Heard, state: VoiceState, title: &str, pulse: f32) -> AnyElement {
    let missing = voice::BARS.saturating_sub(heard.levels.len());
    let bars = std::iter::repeat_n(0., missing).chain(heard.levels.iter().copied()).map(|level: f32| {
        // Speech is quiet on this scale, so the lower half gets most of the height.
        div().w(px(3.)).h(px(3. + 25. * level.sqrt())).rounded_full().bg(if level > 0.02 { t.accent } else { t.edge() })
    });
    let words: Vec<(String, bool)> = heard.text.split_whitespace().map(|word| (word.to_string(), false)).chain(heard.part.split_whitespace().map(|word| (word.to_string(), true))).collect();
    let count = words.len();
    let shown = words.into_iter().enumerate().skip(count.saturating_sub(40)).map(|(at, (word, open))| {
        let age = (count - at) as f32 / 40.;
        div().text_color(theme::mixed(t.text, t.muted, (age * 1.4).min(1.))).when(open, |el| el.italic()).child(word)
    });
    let (now, hint) = match state {
        VoiceState::Listening => ("Recording", "Speak now. Your words show up here."),
        VoiceState::Finishing => ("Finishing", "Working out the last words."),
        _ => ("Starting", "Getting the microphone ready."),
    };
    div()
        .id("recording")
        .role(gpui::Role::Status)
        .aria_label(if heard.text.is_empty() { now.to_string() } else { heard.text.clone() })
        .mx(px(8.))
        .mt(px(8.))
        .p(px(10.))
        .rounded(px(widgets::R_SMALL))
        .bg(alpha(t.accent, 0.08))
        .flex()
        .flex_col()
        .gap(px(8.))
        .child(
            div()
                .flex()
                .items_center()
                .gap(px(10.))
                .child(div().size(px(8.)).flex_none().rounded_full().bg(alpha(if state == VoiceState::Finishing { t.accent } else { t.danger }, pulse)))
                .child(div().h(px(28.)).flex_1().min_w_0().overflow_hidden().flex().items_center().gap(px(2.)).children(bars))
                .child(div().flex_none().text_size(px(12.)).text_color(t.muted).child(format!("{now}, {title}"))),
        )
        .child(if count == 0 {
            div().text_size(px(13.)).text_color(t.muted).child(hint)
        } else {
            div().max_h(px(88.)).overflow_hidden().flex().flex_wrap().gap_x(px(4.)).text_size(px(13.)).children(shown)
        })
        .into_any_element()
}

impl Shell {
    pub(crate) fn voice_title(&self) -> String {
        voice::Source::from(&self.prefs).map(|source| source.title().to_string()).unwrap_or_default()
    }

    pub(crate) fn load_voice(&mut self) {
        self.voice_page.asked = Some(Instant::now());
        self.send_cmd(Cmd::Side { method: "GET", path: "/v1/voice".into(), body: Value::Null, what: "voice".into() });
    }

    /// Once at the start, and every second while a model downloads.
    pub(crate) fn tick_voice(&mut self) {
        let busy = self.voice_page.list.as_ref().is_some_and(|list| list.models.iter().any(|model| model.job.as_ref().is_some_and(|(.., error)| error.is_empty())));
        let due = self.voice_page.asked.is_none_or(|at| busy && at.elapsed() > Duration::from_secs(1));
        if due && matches!(self.engine, Engine::Ready) {
            self.load_voice();
        }
    }

    pub(crate) fn voice_answer(&mut self, what: &str, answer: Result<Value, String>) {
        let body = match answer {
            Ok(body) => body,
            Err(err) => {
                // An older engine has no such page. The Windows recognizer still works.
                if what != "voice" {
                    self.voice_page.problem = Some(err);
                }
                return;
            }
        };
        self.voice_page.problem = None;
        let list = read_list(&body);
        let before: Vec<String> = self.voice_page.list.iter().flat_map(|old| old.models.iter().filter(|model| model.job.is_some()).map(|model| model.id.clone())).collect();
        if let Some(ready) = list.models.iter().find(|model| before.contains(&model.id) && model.job.is_none() && !model.path.is_empty() && !list.engine.is_empty()) {
            self.prefs.voice_model = ready.id.clone();
            self.toast(format!("{} is ready and in use for voice input.", ready.name), Tone::Ok);
        }
        self.voice_page.list = Some(list);
        self.settle_voice();
    }

    /// Writes down where the model in use is, so dictation finds it without the engine.
    fn settle_voice(&mut self) {
        let Some(list) = &self.voice_page.list else { return };
        let (engine, path, title) = chosen(list, &self.prefs.voice_model).map(|model| (list.engine.clone(), model.path.clone(), model.name.clone())).unwrap_or_default();
        if (&self.prefs.voice_engine, &self.prefs.voice_path, &self.prefs.voice_title) != (&engine, &path, &title) {
            (self.prefs.voice_engine, self.prefs.voice_path, self.prefs.voice_title) = (engine, path, title);
        }
        self.voice_changed();
    }

    /// After every change on this page: saved, and the dictation that runs beside the app learns of it.
    fn voice_changed(&mut self) {
        self.save_prefs();
        if let Err(err) = dictation::follow(&self.prefs) {
            self.voice_page.problem = Some(err);
        }
    }

    fn voice_do(&mut self, path: &'static str, id: &str) {
        self.voice_page.problem = None;
        self.send_cmd(Cmd::Side { method: "POST", path: format!("/v1/voice/{path}"), body: json!({ "id": id }), what: "voice-done".into() });
    }

    fn speech_row(&self, t: &Theme, list: &SpeechList, model: &SpeechModel, cx: &mut Context<Self>) -> AnyElement {
        let small = |id: String, text: String| ghost(t, SharedString::from(id), text).flex_none().px(px(10.)).py(px(4.)).text_size(px(12.));
        let active = chosen(list, &self.prefs.voice_model).is_some_and(|one| one.id == model.id);
        let (id, there) = (model.id.clone(), !model.path.is_empty());
        let about = match &model.job {
            Some((_, _, error)) if !error.is_empty() => format!("Not downloaded: {error}."),
            Some((done, total, _)) if *done > 0 => format!("{} of {}", gigabytes(*done), gigabytes(*total)),
            Some(_) => "Starting the download".into(),
            None => format!("{} {}. About {} wrong words in 100 in the usual English test.{}", model.about, model.languages, model.wrong, if there && !model.mine { " Found on this computer, another program downloaded it." } else { "" }),
        };
        let ask = |what: &'static str, id: String| cx.listener(move |this: &mut Self, _: &gpui::ClickEvent, _, cx| {
            this.voice_do(what, &id);
            cx.notify();
        });
        let mut side = div().flex().flex_none().items_center().gap(px(8.));
        side = match &model.job {
            Some((done, total, error)) if error.is_empty() => side.child(div().w(px(110.)).child(progress_bar(t, *done as f32 / (*total).max(1) as f32, t.accent))).child(small(format!("speech-stop-{id}"), "Stop".into()).on_click(ask("stop", id.clone()))),
            Some(_) => side.child(small(format!("speech-again-{id}"), "Try again".into()).on_click(ask("install", id.clone()))),
            None if there && list.engine.is_empty() => side.child(small(format!("speech-engine-{id}"), format!("Set up, {}", gigabytes(list.engine_size))).on_click(ask("install", id.clone()))),
            None if there => {
                let pick = id.clone();
                side.when(model.mine && !active, |el| el.child(small(format!("speech-delete-{id}"), "Delete".into()).text_color(t.danger).on_click(ask("remove", id.clone())))).child(radio(t, SharedString::from(format!("speech-{id}")), if active { "In use" } else { "Use" }, active).on_click(cx.listener(move |this, _, _, cx| {
                    this.prefs.voice_model = pick.clone();
                    this.settle_voice();
                    cx.notify();
                })))
            }
            None => side.child(small(format!("speech-get-{id}"), format!("Download {}", gigabytes(model.size + list.engine_size))).on_click(ask("install", id.clone()))),
        };
        self.setting_row(t, &model.name, &about, side).into_any_element()
    }

    pub(crate) fn voice_section(&self, t: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let head = |text: &'static str| div().pt(px(20.)).pb(px(4.)).font_weight(FontWeight::SEMIBOLD).child(text);
        let field = |input: &Entity<TextInput>| div().flex_1().min_w_0().rounded(px(widgets::R_SMALL)).border_1().border_color(t.line).overflow_hidden().child(input.clone());
        let prefs = &self.prefs;
        let on_windows = prefs.voice_model == voice::WINDOWS || prefs.voice_path.is_empty();
        let hearing = self.heard.whole();
        let busy = self.voice_state != VoiceState::Off;
        let mut body = div().flex().flex_col().when_some(self.voice_page.problem.clone(), |el, text| el.child(control(t, "voice-problem", text.clone()).cursor_default().role(gpui::Role::Status).py(px(8.)).text_size(px(12.)).text_color(t.danger).child(text)));

        // ---- models
        body = body.child(head("Speech model")).child(div().pb(px(4.)).text_size(px(12.)).text_color(t.muted).child("Turns your voice into text on this computer. Nothing you say is sent anywhere. The models come from huggingface.co and the engine, transcribe.cpp, from github.com."));
        body = match &self.voice_page.list {
            Some(list) if list.works => body.children(list.models.iter().map(|model| self.speech_row(t, list, model, cx)).collect::<Vec<_>>()),
            Some(_) => body.child(div().py(px(8.)).text_color(t.muted).child("There is no speech engine for this kind of computer yet.")),
            None => body.child(widgets::skeleton(t, 3)),
        };
        if voice::HERE {
            body = body.child(self.setting_row(
                t,
                "Basic Windows recognizer",
                "Comes with Windows, so there is nothing to download. It gets many words wrong: on real recordings most of them.",
                radio(t, "speech-windows", if on_windows { "In use" } else { "Use" }, on_windows).on_click(cx.listener(|this, _, _, cx| {
                    this.prefs.voice_model = voice::WINDOWS.into();
                    this.settle_voice();
                    cx.notify();
                })),
            ));
        }
        let place = match self.voice_page.place.as_str() {
            "" => String::new(),
            place if place.starts_with("CPU") => " It last ran on the processor.".into(),
            _ => " It last ran on the graphics card.".into(),
        };
        body = body.child(self.setting_row(
            t,
            "Try it",
            &if !hearing.is_empty() { hearing } else if self.voice_last.is_empty() { format!("In use: {}.{place} What you say goes into the message box when you stop.", self.voice_title()) } else { format!("Last heard: {}", self.voice_last) },
            ghost(t, "voice-test", match self.voice_state { VoiceState::Off => "Start listening", VoiceState::Finishing => "Finishing", _ => "Stop listening" }).flex_none().on_click(cx.listener(|this, _, _, cx| {
                this.toggle_voice(cx);
                cx.notify();
            })),
        ));

        // ---- how it listens
        body = body.child(head("Listening"));
        if on_windows {
            body = body.child(self.setting_row(t, "Language", "The recognizers that are installed with Windows.", div().flex().gap(px(4.)).children(LANGS.map(|(code, name)| {
                radio(t, SharedString::from(format!("lang-{code}")), name, prefs.voice_lang == code).on_click(cx.listener(move |this, _, _, cx| {
                    this.prefs.voice_lang = code.to_string();
                    this.voice_changed();
                    cx.notify();
                }))
            }))));
        } else {
            let mics = self.voice_page.microphones.clone();
            let known = mics.is_some();
            let mut names = vec![String::new()];
            names.extend(mics.unwrap_or_default());
            if !names.contains(&prefs.microphone) {
                names.push(prefs.microphone.clone());
            }
            body = body
                .child(self.setting_row(t, "Microphone", if known { "" } else { "The one your system uses, unless you choose another." }, div().flex().flex_wrap().justify_end().gap(px(4.)).children(names.into_iter().map(|name| {
                    let pick = name.clone();
                    radio(t, SharedString::from(format!("mic-{name}")), if name.is_empty() { "System default".to_string() } else { name.clone() }, prefs.microphone == name).on_click(cx.listener(move |this, _, _, cx| {
                        this.prefs.microphone = pick.clone();
                        this.voice_changed();
                        cx.notify();
                    }))
                })).when(!known, |el| el.child(ghost(t, "find-mics", "Show all").on_click(cx.listener(|this, _, _, cx| {
                    this.voice.find_microphones();
                    cx.notify();
                }))))))
                .child(self.setting_row(t, "Spoken language", "For Whisper models. Parakeet always finds it out by itself.", div().flex().flex_wrap().justify_end().max_w(px(420.)).gap(px(4.)).children(voice::SPEECH.map(|(code, name)| {
                    radio(t, SharedString::from(format!("speech-lang-{code}")), name, prefs.voice_speech == code).on_click(cx.listener(move |this, _, _, cx| {
                        this.prefs.voice_speech = code.to_string();
                        this.voice_changed();
                        cx.notify();
                    }))
                }))))
                .child(self.setting_row(t, "Processor only", "Slower, for graphics drivers that make trouble.", toggle(t, "voice-processor", "Use the processor only", prefs.voice_processor).on_click(cx.listener(|this, _, _, cx| {
                    this.prefs.voice_processor ^= true;
                    this.voice_changed();
                    cx.notify();
                }))));
        }

        // ---- corrections
        let chip = |id: String, text: String| ghost(t, SharedString::from(id), format!("{text}  ×")).aria_label(format!("Remove {text}")).px(px(10.)).py(px(3.)).text_size(px(12.));
        body = body
            .child(head("Your words"))
            .child(div().pb(px(6.)).text_size(px(12.)).text_color(t.muted).child("Names and terms you use. They are written your way, also when one letter was heard wrong. Common coding names such as GitHub and TypeScript are known already."))
            .child(div().flex().items_center().gap(px(8.)).child(field(&self.voice_page.word)).child(ghost(t, "add-word", "Add").flex_none().on_click(cx.listener(|this, _, _, cx| {
                this.add_voice_word(cx);
                cx.notify();
            }))))
            .child(div().py(px(8.)).flex().flex_wrap().gap(px(6.)).children(prefs.voice_words.iter().enumerate().map(|(at, word)| {
                chip(format!("word-{at}"), word.clone()).on_click(cx.listener(move |this, _, _, cx| {
                    this.prefs.voice_words.remove(at);
                    this.voice_changed();
                    cx.notify();
                }))
            })))
            .child(head("Corrections"))
            .child(div().pb(px(6.)).text_size(px(12.)).text_color(t.muted).child("For what it keeps getting wrong. Leave the second box empty to drop the words."))
            .child(div().flex().items_center().gap(px(8.)).child(field(&self.voice_page.heard)).child(field(&self.voice_page.write)).child(ghost(t, "add-swap", "Add").flex_none().on_click(cx.listener(|this, _, _, cx| {
                this.add_voice_swap(cx);
                cx.notify();
            }))))
            .child(div().py(px(8.)).flex().flex_wrap().gap(px(6.)).children(prefs.voice_swaps.iter().enumerate().map(|(at, swap)| {
                let text = if swap.write.is_empty() { format!("{} is dropped", swap.heard) } else { format!("{} is written {}", swap.heard, swap.write) };
                chip(format!("swap-{at}"), text).on_click(cx.listener(move |this, _, _, cx| {
                    this.prefs.voice_swaps.remove(at);
                    this.voice_changed();
                    cx.notify();
                }))
            })))
            .child(self.setting_row(t, "Leave out filler sounds", "Drops \"um\" and \"uh\".", toggle(t, "voice-fillers", "Leave out filler sounds", prefs.voice_fillers).on_click(cx.listener(|this, _, _, cx| {
                this.prefs.voice_fillers ^= true;
                this.voice_changed();
                cx.notify();
            }))));

        // ---- everywhere
        body = body.child(head("In every program"));
        if dictation::HERE {
            let can = !on_windows;
            body = body.child(self.setting_row(
                t,
                "Dictate anywhere",
                if can { "Press the shortcut in any program, speak, and press it again: the text is typed where your cursor is. Or hold it while you speak. It keeps working when this window is closed, and Esc cancels." } else { "Needs one of the speech models above." },
                toggle(t, "dictation", "Dictate anywhere", prefs.dictation && can).on_click(cx.listener(move |this, _, _, cx| {
                    if can {
                        this.prefs.dictation ^= true;
                        this.voice_page.problem = None;
                        this.voice_changed();
                    }
                    cx.notify();
                })),
            ));
            if prefs.dictation && can {
                body = body
                    .child(self.setting_row(t, "Shortcut", &dictation::trouble().unwrap_or_else(|| "No other program can use the same one.".into()), div().flex().flex_wrap().justify_end().gap(px(4.)).children(dictation::KEYS.map(|(keys, ..)| {
                        radio(t, SharedString::from(format!("keys-{keys}")), keys, prefs.dictation_keys == keys).on_click(cx.listener(move |this, _, _, cx| {
                            this.prefs.dictation_keys = keys.into();
                            this.voice_changed();
                            cx.notify();
                        }))
                    }))))
                    .child(self.setting_row(t, "Start with Windows", "Dictation is there after you sign in, also before you open InfaixCode.", toggle(t, "dictation-start", "Start dictation with Windows", prefs.dictation_start).on_click(cx.listener(|this, _, _, cx| {
                        this.prefs.dictation_start ^= true;
                        this.voice_changed();
                        cx.notify();
                    }))));
            }
        } else {
            body = body.child(div().py(px(8.)).text_size(px(12.)).text_color(t.muted).child("Dictation in other programs is there on Windows only so far."));
        }
        body.when(busy, |el| el.pb(px(20.))).into_any_element()
    }

    pub(crate) fn add_voice_word(&mut self, cx: &mut Context<Self>) {
        let word: String = self.voice_page.word.read(cx).text().trim().chars().take(60).collect();
        if !word.is_empty() && !self.prefs.voice_words.contains(&word) && self.prefs.voice_words.len() < 200 {
            self.prefs.voice_words.push(word);
            self.voice_changed();
        }
        self.voice_page.word.update(cx, |input, cx| input.set_text("", cx));
    }

    pub(crate) fn add_voice_swap(&mut self, cx: &mut Context<Self>) {
        let read = |input: &Entity<TextInput>| input.read(cx).text().trim().chars().take(120).collect::<String>();
        let swap = Swap { heard: read(&self.voice_page.heard), write: read(&self.voice_page.write) };
        if !swap.heard.chars().any(char::is_alphanumeric) || self.prefs.voice_swaps.len() >= 200 {
            return;
        }
        self.prefs.voice_swaps.retain(|known| !known.heard.eq_ignore_ascii_case(&swap.heard));
        self.prefs.voice_swaps.push(swap);
        self.voice_changed();
        for input in [&self.voice_page.heard, &self.voice_page.write] {
            input.update(cx, |input, cx| input.set_text("", cx));
        }
    }

    pub(crate) fn corrected(&self, text: &str) -> String {
        words::correct(text, &self.prefs.voice_words, &self.prefs.voice_swaps, self.prefs.voice_fillers)
    }
}

#[cfg(test)]
mod tests {
    use super::{chosen, read_list};
    use serde_json::json;

    #[test]
    fn uses_your_choice_while_it_is_there() {
        let row = |id: &str, path: &str| json!({ "id": id, "name": id, "path": path });
        let list = read_list(&json!({ "engine": { "path": "e", "works": true }, "models": [row("a", ""), row("b", "/b"), row("c", "/c")] }));
        let id = |choice: &str| chosen(&list, choice).map(|model| model.id.clone());
        assert_eq!((id(""), id("c"), id("a"), id("windows")), (Some("b".into()), Some("c".into()), Some("b".into()), None));
        let none = read_list(&json!({ "engine": { "path": "", "works": true }, "models": [row("b", "/b")] }));
        assert_eq!(chosen(&none, "b"), None, "a model without the engine cannot run");
    }
}
