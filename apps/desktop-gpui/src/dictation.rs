//! Dictation in every program: this program again, started with `--dictation` and no main window. It waits for a
//! shortcut, shows a small bar while you speak, and types the words into the program you are in.
use crate::prefs::{self, Prefs};
use std::path::PathBuf;

pub const HERE: bool = cfg!(windows);

/// The shortcuts to choose from: what it is called, the modifiers and the key, as Windows numbers them.
pub const KEYS: [(&str, u32, u16); 5] = [("Ctrl+Shift+Space", 6, 0x20), ("Ctrl+Alt+D", 3, 0x44), ("Ctrl+Alt+V", 3, 0x56), ("F9", 0, 0x78), ("Pause", 0, 0x13)];

fn run_file(name: &str) -> Option<PathBuf> {
    Some(prefs::file()?.parent()?.join("run").join(name))
}

/// What went wrong with the shortcut the last time, if anything.
pub fn trouble() -> Option<String> {
    std::fs::read_to_string(run_file("dictation.trouble")?).ok().filter(|text| !text.is_empty())
}

/// What the running one was started with. When that changes it is started again.
fn wanted(prefs: &Prefs) -> String {
    let program = std::env::current_exe().ok();
    let built = program.as_ref().and_then(|file| file.metadata().ok()?.modified().ok()?.duration_since(std::time::UNIX_EPOCH).ok()).map_or(0, |time| time.as_secs());
    serde_json::json!([
        program, built, prefs.dictation_keys, prefs.voice_engine, prefs.voice_path, prefs.voice_speech, prefs.microphone, prefs.voice_words, prefs.voice_swaps, prefs.voice_fillers, prefs.voice_processor, prefs.theme, prefs.light
    ])
    .to_string()
}

#[cfg(not(windows))]
pub fn follow(_: &Prefs) -> Result<(), String> {
    Ok(())
}

#[cfg(windows)]
pub use here::{follow, run};

#[cfg(windows)]
mod here {
    use super::*;
    use crate::voice::{Heard, Source, Voice, VoiceMsg};
    use crate::{VoiceState, voice_view, words};
    use gpui::{App, AppContext, Bounds, ClipboardItem, Context, IntoElement, ParentElement, QuitMode, Render, Styled, Window, WindowBounds, WindowHandle, WindowKind, WindowOptions, div, point, px, size};
    use std::fs::{File, OpenOptions};
    use std::os::windows::process::CommandExt;
    use std::process::Command;
    use std::sync::mpsc::{Receiver, Sender, channel};
    use std::time::{Duration, Instant};
    use windows_sys::Win32::System::Threading::GetCurrentThreadId;
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{GetAsyncKeyState, INPUT, INPUT_0, INPUT_KEYBOARD, KEYBDINPUT, KEYEVENTF_KEYUP, KEYEVENTF_UNICODE, MOD_NOREPEAT, RegisterHotKey, SendInput, UnregisterHotKey};
    use windows_sys::Win32::UI::WindowsAndMessaging::{GetForegroundWindow, GetMessageW, MSG, PostThreadMessageW, WM_APP, WM_HOTKEY};

    const NO_WINDOW: u32 = 0x0800_0000;
    const RUN: &str = r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run";
    const NAME: &str = "InfaixCodeDictation";

    fn lock() -> Option<File> {
        let path = run_file("dictation.lock")?;
        let _ = std::fs::create_dir_all(path.parent()?);
        let file = OpenOptions::new().create(true).truncate(false).write(true).open(path).ok()?;
        file.try_lock().is_ok().then_some(file)
    }

    /// Starts, restarts or ends dictation, so that it fits the settings.
    pub fn follow(prefs: &Prefs) -> Result<(), String> {
        start_with_windows(prefs.dictation && prefs.dictation_start)?;
        let on = prefs.dictation && matches!(Source::from(prefs), Some(Source::Model { .. }));
        let (Some(info), Some(stop)) = (run_file("dictation.json"), run_file("dictation.stop")) else { return Ok(()) };
        let wanted = wanted(prefs);
        let running = lock().is_none();
        if running && on && std::fs::read_to_string(&info).is_ok_and(|text| text.contains(&serde_json::json!(wanted).to_string())) {
            return Ok(());
        }
        if running {
            std::fs::write(&stop, "").map_err(|err| err.to_string())?;
        }
        if on {
            let program = std::env::current_exe().map_err(|err| err.to_string())?;
            let mut command = Command::new(program);
            for name in crate::term::PRIVATE_ENV {
                command.env_remove(name);
            }
            command.arg("--dictation").creation_flags(NO_WINDOW).spawn().map_err(|err| format!("Dictation did not start: {err}"))?;
        }
        Ok(())
    }

    /// One entry under the user's own start programs. Written only when it has to change.
    fn start_with_windows(on: bool) -> Result<(), String> {
        let reg = |args: &[&str]| Command::new("reg.exe").args(args).creation_flags(NO_WINDOW).output();
        let program = std::env::current_exe().map_err(|err| err.to_string())?;
        let line = format!("\"{}\" --dictation", program.display());
        let now = reg(&["query", RUN, "/v", NAME]).ok().filter(|out| out.status.success()).map(|out| String::from_utf8_lossy(&out.stdout).to_string());
        let done = match (on, now) {
            (true, Some(text)) if text.contains(&line) => return Ok(()),
            (true, _) => reg(&["add", RUN, "/v", NAME, "/t", "REG_SZ", "/d", &line, "/f"]),
            (false, Some(text)) if text.to_lowercase().contains(&line.to_lowercase()) => reg(&["delete", RUN, "/v", NAME, "/f"]),
            // None, or the entry of another copy of InfaixCode.
            (false, _) => return Ok(()),
        };
        if done.is_ok_and(|out| out.status.success()) { Ok(()) } else { Err("Windows did not change what starts with it.".into()) }
    }

    enum Press {
        Down,
        /// Let go after this long.
        Up(Duration),
        Escape,
    }

    const LISTEN_ESCAPE: u32 = WM_APP + 1;

    /// Waits for the shortcut on a thread of its own. Escape is taken only while a recording runs.
    fn wait_for_keys(modifiers: u32, key: u16, to: Sender<Press>) -> Result<u32, String> {
        let (ready, answer) = channel();
        std::thread::spawn(move || unsafe {
            if RegisterHotKey(std::ptr::null_mut(), 1, modifiers | MOD_NOREPEAT, key as u32) == 0 {
                let _ = ready.send(None);
                return;
            }
            let _ = ready.send(Some(GetCurrentThreadId()));
            let mut message: MSG = std::mem::zeroed();
            while GetMessageW(&mut message, std::ptr::null_mut(), 0, 0) > 0 {
                match message.message {
                    LISTEN_ESCAPE if message.wParam == 1 => drop(RegisterHotKey(std::ptr::null_mut(), 2, MOD_NOREPEAT, 0x1B)),
                    LISTEN_ESCAPE => drop(UnregisterHotKey(std::ptr::null_mut(), 2)),
                    WM_HOTKEY if message.wParam == 2 => drop(to.send(Press::Escape)),
                    WM_HOTKEY => {
                        let since = Instant::now();
                        let _ = to.send(Press::Down);
                        while GetAsyncKeyState(key as i32) < 0 {
                            std::thread::sleep(Duration::from_millis(15));
                        }
                        let _ = to.send(Press::Up(since.elapsed()));
                    }
                    _ => {}
                }
            }
        });
        answer.recv().ok().flatten().ok_or_else(|| "Another program uses this shortcut. Choose a different one.".to_string())
    }

    /// Types the text into the program in front, as if from a keyboard. False when Windows did not allow it.
    fn type_text(text: &str) -> bool {
        // Keys of the shortcut that are still down would turn letters into commands.
        let from = Instant::now();
        while from.elapsed() < Duration::from_secs(1) && [0x10, 0x11, 0x12, 0x5B, 0x5C].iter().any(|key| unsafe { GetAsyncKeyState(*key) } < 0) {
            std::thread::sleep(Duration::from_millis(10));
        }
        let units: Vec<u16> = text.encode_utf16().collect();
        units.chunks(40).all(|part| {
            let keys: Vec<INPUT> = part
                .iter()
                .flat_map(|unit| {
                    [0, KEYEVENTF_KEYUP].map(|up| INPUT { r#type: INPUT_KEYBOARD, Anonymous: INPUT_0 { ki: KEYBDINPUT { wVk: 0, wScan: *unit, dwFlags: KEYEVENTF_UNICODE | up, time: 0, dwExtraInfo: 0 } } })
                })
                .collect();
            let sent = unsafe { SendInput(keys.len() as u32, keys.as_ptr(), size_of::<INPUT>() as i32) };
            std::thread::sleep(Duration::from_millis(4));
            sent as usize == keys.len()
        })
    }

    struct Dictation {
        prefs: Prefs,
        source: Source,
        voice: Voice,
        state: VoiceState,
        heard: Heard,
        keys: Receiver<Press>,
        thread: u32,
        /// The window that was in front when it began. The words go there and nowhere else.
        front: isize,
        /// Began with the press that is still held.
        fresh: bool,
        note: Option<(String, Instant)>,
        window: Option<WindowHandle<Bar>>,
        opening: bool,
        looked: Instant,
        _lock: File,
    }

    struct Bar(gpui::Entity<Dictation>);

    impl Render for Bar {
        fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
            let now = self.0.read(cx);
            let light = if now.prefs.theme.is_empty() { now.prefs.light } else { now.prefs.theme == "light" };
            let t = &crate::theme::theme(if light { crate::Skin::Sky } else { crate::Skin::Hermes });
            div().size_full().font_family("Inter").text_color(t.text).bg(t.panel).rounded(px(12.)).border_1().border_color(t.edge()).overflow_hidden().pb(px(8.)).child(match &now.note {
                Some((note, _)) => div().p(px(16.)).text_size(px(14.)).child(note.clone()).into_any_element(),
                None => voice_view::recording(t, &now.heard, now.state, "Esc cancels", 1.),
            })
        }
    }

    impl Dictation {
        fn show(&mut self, me: &gpui::Entity<Dictation>, cx: &mut App) {
            if self.window.is_some() || std::mem::replace(&mut self.opening, true) {
                return;
            }
            let bar = size(px(520.), px(150.));
            let screen = cx.primary_display().map(|display| display.bounds()).unwrap_or(Bounds { origin: point(px(0.), px(0.)), size: size(px(1280.), px(720.)) });
            let origin = point(screen.origin.x + (screen.size.width - bar.width) / 2., screen.origin.y + screen.size.height - bar.height - px(90.));
            let me = me.clone();
            let bar = {
                let me = me.clone();
                cx.open_window(
                    WindowOptions { window_bounds: Some(WindowBounds::Windowed(Bounds { origin, size: bar })), titlebar: None, focus: false, show: true, kind: WindowKind::PopUp, is_movable: false, is_resizable: false, is_minimizable: false, ..Default::default() },
                    |_, cx| cx.new(|_| Bar(me)),
                )
            };
            cx.spawn(async move |cx| {
                let window = bar.await.ok();
                cx.update(|cx| me.update(cx, |this, _| (this.window, this.opening) = (window, false)));
            })
            .detach();
        }

        fn hide(&mut self, cx: &mut App) {
            if let Some(window) = self.window.take() {
                let _ = window.update(cx, |_, window, _| window.remove_window());
            }
        }

        fn escape(&self, on: bool) {
            unsafe { PostThreadMessageW(self.thread, LISTEN_ESCAPE, on as usize, 0) };
        }

        fn begin(&mut self) {
            self.heard = Heard::default();
            self.note = None;
            self.state = VoiceState::Starting;
            self.front = unsafe { GetForegroundWindow() } as isize;
            self.voice.start(&self.source);
            self.escape(true);
        }

        fn over(&mut self, note: Option<String>) {
            self.state = VoiceState::Off;
            self.escape(false);
            self.note = note.map(|text| (text, Instant::now()));
        }

        /// One look at everything that can have happened. True when the bar has to be drawn again.
        fn tick(&mut self, cx: &mut App) -> bool {
            let mut changed = false;
            while let Ok(press) = self.keys.try_recv() {
                changed = true;
                match press {
                    Press::Down if self.state == VoiceState::Off => {
                        self.begin();
                        self.fresh = true;
                    }
                    Press::Down => {
                        self.voice.stop();
                        self.fresh = false;
                    }
                    // Held while speaking: letting go ends it. A short press leaves it on until the next one.
                    Press::Up(held) if self.fresh && held > Duration::from_millis(450) => {
                        self.voice.stop();
                        self.fresh = false;
                    }
                    Press::Up(_) => self.fresh = false,
                    Press::Escape => {
                        self.voice.cancel();
                        self.over(None);
                    }
                }
            }
            for msg in self.voice.drain() {
                changed = true;
                match msg {
                    VoiceMsg::Listening => self.state = VoiceState::Listening,
                    VoiceMsg::Level(level) => self.heard.level(level),
                    VoiceMsg::Part(text) => self.heard.part = text,
                    VoiceMsg::Text(text) => self.heard.phrase(&text),
                    VoiceMsg::Finishing => self.state = VoiceState::Finishing,
                    VoiceMsg::Place(_) | VoiceMsg::Microphones(_) => {}
                    VoiceMsg::Error(err) => self.over(Some(format!("Dictation stopped: {err}"))),
                    VoiceMsg::Done(text) => {
                        let said = text.unwrap_or_else(|| self.heard.whole());
                        // One line, so nothing here can press Enter for you.
                        let said: String = words::correct(&said, &self.prefs.voice_words, &self.prefs.voice_swaps, self.prefs.voice_fillers).chars().filter(|c| !c.is_control()).collect();
                        self.over(None);
                        if said.is_empty() {
                            self.over(Some("Nothing was heard.".into()));
                        } else if unsafe { GetForegroundWindow() } as isize != self.front {
                            cx.write_to_clipboard(ClipboardItem::new_string(said));
                            self.over(Some("You went to another window. The words are on the clipboard: paste them with Ctrl+V.".into()));
                        } else if !type_text(&format!("{said} ")) {
                            cx.write_to_clipboard(ClipboardItem::new_string(said));
                            self.over(Some("Windows did not let this be typed here. It is on the clipboard: paste it with Ctrl+V.".into()));
                        }
                    }
                }
            }
            if self.note.as_ref().is_some_and(|(_, at)| at.elapsed() > Duration::from_secs(4)) {
                self.note = None;
                changed = true;
            }
            changed
        }
    }

    pub fn run() {
        let Some(stop) = run_file("dictation.stop") else { return };
        // The one before may still be on its way out.
        let mut lock_file = lock();
        for _ in 0..300 {
            if lock_file.is_some() {
                break;
            }
            std::thread::sleep(Duration::from_millis(100));
            lock_file = lock();
        }
        let Some(lock_file) = lock_file else { return };
        let _ = std::fs::remove_file(&stop);
        let (prefs, _) = Prefs::load();
        // Switched off while this one waited.
        if !prefs.dictation {
            return;
        }
        let Some(source @ Source::Model { .. }) = Source::from(&prefs) else { return };
        let info = serde_json::json!({ "pid": std::process::id(), "exe": std::env::current_exe().ok(), "for": wanted(&prefs) });
        let _ = run_file("dictation.json").map(|file| std::fs::write(file, info.to_string()));
        let (name, modifiers, key) = *KEYS.iter().find(|(name, ..)| *name == prefs.dictation_keys).unwrap_or(&KEYS[0]);
        let (send, keys) = channel();
        let said = wait_for_keys(modifiers, key, send);
        let _ = run_file("dictation.trouble").map(|file| std::fs::write(file, said.as_ref().err().map(|err| format!("{name}: {err}")).unwrap_or_default()));
        let Ok(thread) = said else { return };
        gpui_platform::application().with_quit_mode(QuitMode::Explicit).run(move |cx: &mut App| {
            let _ = cx.text_system().add_fonts(vec![std::borrow::Cow::Borrowed(crate::INTER_TTF)]);
            let me = cx.new(|_| Dictation { prefs, source, voice: Voice::new(), state: VoiceState::Off, heard: Heard::default(), keys, thread, front: 0, fresh: false, note: None, window: None, opening: false, looked: Instant::now(), _lock: lock_file });
            cx.spawn(async move |cx| {
                loop {
                    let resting = cx.update(|cx| {
                        let handle = me.clone();
                        me.update(cx, |this, cx| {
                            let changed = this.tick(cx);
                            let wanted = this.state != VoiceState::Off || this.note.is_some();
                            if wanted {
                                this.show(&handle, cx);
                            } else {
                                this.hide(cx);
                            }
                            if changed && let Some(window) = this.window {
                                let _ = window.update(cx, |_, _, cx| cx.notify());
                            }
                            if this.looked.elapsed() > Duration::from_millis(500) {
                                this.looked = Instant::now();
                                if stop.exists() && this.state == VoiceState::Off {
                                    let _ = std::fs::remove_file(&stop);
                                    this.voice.cancel();
                                    cx.quit();
                                }
                            }
                            !wanted
                        })
                    });
                    cx.background_executor().timer(Duration::from_millis(if resting { 60 } else { 33 })).await;
                }
            })
            .detach();
        });
    }
}
