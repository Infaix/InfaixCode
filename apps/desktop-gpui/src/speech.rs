//! The speech helper: this program again, started with `--voice-helper` and no window. It loads a speech engine
//! (transcribe.cpp, MIT) and a model, listens, and writes what it hears as lines of JSON. A separate process, so a
//! crash in the engine or a graphics driver never takes the app with it. Sound stays in memory and never leaves it.
use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use serde_json::{Value, json};
use std::collections::VecDeque;
use std::ffi::{CStr, CString, c_char, c_int, c_void};
use std::io::{BufRead, Write};
use std::path::Path;
use std::sync::mpsc::{Receiver, RecvTimeoutError, Sender, channel};
use std::time::{Duration, Instant};

pub const RATE: usize = 16_000;
/// The engine this was written for. Another one may lay out its structures differently.
const ENGINE: &str = "0.6.";
/// Speech is worked on in pieces: a new one starts at a pause this long.
const PAUSE: usize = RATE * 7 / 10;
/// Without a pause, a piece ends here.
const LONGEST: usize = RATE * 24;
/// Up to this long, everything is heard once more in one go when you stop. That gives the best sentences.
const ONE_GO: usize = RATE * 90;
/// Recording ends by itself after this.
const MOST: usize = RATE * 60 * 20;

// ---------- the engine ----------

#[repr(C)]
struct LoadParams {
    size: u64,
    backend: c_int,
    device: *mut c_void,
    no_mmap: bool,
    metadata_only: bool,
}

#[repr(C)]
struct RunParams {
    size: u64,
    task: c_int,
    timestamps: c_int,
    pnc: c_int,
    itn: c_int,
    diarize: c_int,
    language: *const c_char,
    target: *const c_char,
    keep_tags: bool,
    family: *const c_void,
    drafts: i32,
    words: *const *const c_char,
    words_len: i32,
    prompt: *const c_char,
    prefix: *const c_char,
    style: c_int,
}

type LogFn = extern "C" fn(c_int, *const c_char, *mut c_void);
extern "C" fn quiet(_: c_int, _: *const c_char, _: *mut c_void) {}

struct Api {
    run_init: unsafe extern "C" fn(*mut RunParams),
    run: unsafe extern "C" fn(*mut c_void, *const f32, c_int, *const RunParams) -> c_int,
    text: unsafe extern "C" fn(*const c_void) -> *const c_char,
    why: unsafe extern "C" fn(c_int) -> *const c_char,
    supports: unsafe extern "C" fn(*const c_void, c_int) -> bool,
    free_session: unsafe extern "C" fn(*mut c_void),
    free_model: unsafe extern "C" fn(*mut c_void),
}

pub struct Engine {
    api: Api,
    model: *mut c_void,
    session: *mut c_void,
    /// Where it runs, such as "Vulkan0" or "CPU".
    pub place: String,
    knows_words: bool,
    // Last, so it goes after everything that came from it.
    _library: libloading::Library,
}

const UNSUPPORTED_LANGUAGE: c_int = 10;
const VOCABULARY: c_int = 7;

fn say(text: *const c_char) -> String {
    if text.is_null() { String::new() } else { unsafe { CStr::from_ptr(text) }.to_string_lossy().into_owned() }
}

impl Engine {
    pub fn load(folder: &Path, model: &Path, processor_only: bool) -> Result<Engine, String> {
        let file = folder.join(if cfg!(windows) { "transcribe.dll" } else if cfg!(target_os = "macos") { "libtranscribe.dylib" } else { "libtranscribe.so" });
        let path = |path: &Path| CString::new(path.to_string_lossy().as_bytes()).map_err(|_| "the path has a zero in it".to_string());
        unsafe {
            // Its own libraries are next to it, and nowhere else are they looked for.
            #[cfg(windows)]
            let library: libloading::Library = libloading::os::windows::Library::load_with_flags(&file, libloading::os::windows::LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR | libloading::os::windows::LOAD_LIBRARY_SEARCH_SYSTEM32).map_err(|err| format!("the speech engine did not load: {err}"))?.into();
            #[cfg(not(windows))]
            let library = libloading::Library::new(&file).map_err(|err| format!("the speech engine did not load: {err}"))?;
            macro_rules! get {
                ($name:literal, $kind:ty) => {
                    *library.get::<$kind>(concat!($name, "\0").as_bytes()).map_err(|_| concat!("the speech engine has no ", $name).to_string())?
                };
            }
            let version = say(get!("transcribe_version", unsafe extern "C" fn() -> *const c_char)());
            let size = get!("transcribe_abi_struct_size", unsafe extern "C" fn(c_int) -> usize);
            if !version.starts_with(ENGINE) || size(0) != size_of::<LoadParams>() || size(2) != size_of::<RunParams>() {
                return Err(format!("this speech engine is version {version}, and the app needs {ENGINE}x"));
            }
            get!("transcribe_log_set", unsafe extern "C" fn(LogFn, *mut c_void))(quiet, std::ptr::null_mut());
            let api = Api {
                run_init: get!("transcribe_run_params_init", unsafe extern "C" fn(*mut RunParams)),
                run: get!("transcribe_run", unsafe extern "C" fn(*mut c_void, *const f32, c_int, *const RunParams) -> c_int),
                text: get!("transcribe_full_text", unsafe extern "C" fn(*const c_void) -> *const c_char),
                why: get!("transcribe_status_string", unsafe extern "C" fn(c_int) -> *const c_char),
                supports: get!("transcribe_model_supports", unsafe extern "C" fn(*const c_void, c_int) -> bool),
                free_session: get!("transcribe_session_free", unsafe extern "C" fn(*mut c_void)),
                free_model: get!("transcribe_model_free", unsafe extern "C" fn(*mut c_void)),
            };
            let status = get!("transcribe_init_backends", unsafe extern "C" fn(*const c_char) -> c_int)(path(folder)?.as_ptr());
            if status != 0 {
                return Err(format!("the speech engine did not start: {}", say((api.why)(status))));
            }
            let mut params: LoadParams = std::mem::zeroed();
            get!("transcribe_model_load_params_init", unsafe extern "C" fn(*mut LoadParams))(&mut params);
            params.backend = processor_only as c_int;
            let (mut loaded, mut session) = (std::ptr::null_mut(), std::ptr::null_mut());
            let status = get!("transcribe_model_load_file", unsafe extern "C" fn(*const c_char, *const LoadParams, *mut *mut c_void) -> c_int)(path(model)?.as_ptr(), &params, &mut loaded);
            if status != 0 {
                return Err(format!("the speech model did not load: {}", say((api.why)(status))));
            }
            let status = get!("transcribe_session_init", unsafe extern "C" fn(*mut c_void, *const c_void, *mut *mut c_void) -> c_int)(loaded, std::ptr::null(), &mut session);
            if status != 0 {
                (api.free_model)(loaded);
                return Err(format!("the speech model did not start: {}", say((api.why)(status))));
            }
            let place = say(get!("transcribe_model_backend", unsafe extern "C" fn(*const c_void) -> *const c_char)(loaded));
            let knows_words = (api.supports)(loaded, VOCABULARY);
            Ok(Engine { api, model: loaded, session, place, knows_words, _library: library })
        }
    }

    pub fn hear(&mut self, sound: &[f32], language: Option<&str>, words: &[String]) -> Result<String, String> {
        let language = language.and_then(|code| CString::new(code).ok());
        let words: Vec<CString> = words.iter().filter(|_| self.knows_words).filter_map(|word| CString::new(word.as_str()).ok()).collect();
        let list: Vec<*const c_char> = words.iter().map(|word| word.as_ptr()).collect();
        unsafe {
            let mut params: RunParams = std::mem::zeroed();
            (self.api.run_init)(&mut params);
            params.language = language.as_ref().map_or(std::ptr::null(), |code| code.as_ptr());
            if !list.is_empty() {
                (params.words, params.words_len) = (list.as_ptr(), list.len() as i32);
            }
            let mut status = (self.api.run)(self.session, sound.as_ptr(), sound.len() as c_int, &params);
            if status == UNSUPPORTED_LANGUAGE {
                // This model works the language out by itself, or not at all.
                params.language = std::ptr::null();
                status = (self.api.run)(self.session, sound.as_ptr(), sound.len() as c_int, &params);
            }
            if status != 0 {
                return Err(say((self.api.why)(status)));
            }
            Ok(say((self.api.text)(self.session)).split_whitespace().collect::<Vec<_>>().join(" "))
        }
    }
}

impl Drop for Engine {
    fn drop(&mut self) {
        unsafe {
            (self.api.free_session)(self.session);
            (self.api.free_model)(self.model);
        }
    }
}

// ---------- the sound ----------

/// From the microphone's rate to the one the models know, with a filter so that nothing above it folds back.
pub struct Resampler {
    step: f64,
    at: f64,
    kept: Vec<f32>,
}

const LOBES: f64 = 12.;

impl Resampler {
    pub fn new(rate: u32) -> Self {
        Self { step: rate as f64 / RATE as f64, at: 0., kept: Vec::new() }
    }

    pub fn push(&mut self, sound: &[f32], out: &mut Vec<f32>) {
        if (self.step - 1.).abs() < 1e-9 {
            return out.extend_from_slice(sound);
        }
        self.kept.extend_from_slice(sound);
        let wide = self.step.max(1.);
        let half = LOBES * wide;
        while self.at + half + 1. < self.kept.len() as f64 {
            let (from, to) = ((self.at - half).ceil().max(0.) as usize, (self.at + half).floor() as usize);
            let (mut sum, mut weights) = (0f64, 0f64);
            for index in from..=to {
                let x = (index as f64 - self.at) / wide;
                let sinc = if x.abs() < 1e-9 { 1. } else { (std::f64::consts::PI * x).sin() / (std::f64::consts::PI * x) };
                let weight = sinc * (0.5 + 0.5 * (std::f64::consts::PI * x / LOBES).cos());
                sum += self.kept[index] as f64 * weight;
                weights += weight;
            }
            out.push((sum / weights) as f32);
            self.at += self.step;
        }
        let gone = ((self.at - half).floor().max(0.)) as usize;
        self.kept.drain(..gone);
        self.at -= gone as f64;
    }
}

const FRAME: usize = RATE * 3 / 100;

/// What has been recorded, and which part of it is still open.
pub struct Take {
    pub sound: Vec<f32>,
    /// Up to here the words are settled.
    from: usize,
    /// Loudness of each 30 ms.
    frames: Vec<f32>,
    quiet: VecDeque<f32>,
}

impl Take {
    pub fn new() -> Self {
        Self { sound: Vec::new(), from: 0, frames: Vec::new(), quiet: VecDeque::new() }
    }

    /// Reads the new frames and returns the last loudness.
    fn listen(&mut self) -> f32 {
        while (self.frames.len() + 1) * FRAME <= self.sound.len() {
            let frame = &self.sound[self.frames.len() * FRAME..(self.frames.len() + 1) * FRAME];
            let loud = (frame.iter().map(|x| x * x).sum::<f32>() / FRAME as f32).sqrt();
            self.frames.push(loud);
            // The room itself: the quietest moments of the last ten seconds.
            self.quiet.push_back(loud);
            if self.quiet.len() > 330 {
                self.quiet.pop_front();
            }
        }
        self.frames.last().copied().unwrap_or(0.)
    }

    fn line(&self) -> f32 {
        let mut quiet: Vec<f32> = self.quiet.iter().copied().collect();
        quiet.sort_by(f32::total_cmp);
        let room = quiet.get(quiet.len() / 10).copied().unwrap_or(0.);
        (room * 3.).clamp(0.004, 0.02)
    }

    /// Whether the open part has speech in it, and how long it has been quiet since.
    fn speech(&self) -> (bool, usize) {
        let line = self.line();
        let open = &self.frames[(self.from / FRAME).min(self.frames.len())..];
        let spoken = open.iter().filter(|loud| **loud > line).count();
        let still = open.iter().rev().take_while(|loud| **loud <= line).count();
        (spoken >= 6, still * FRAME)
    }

    /// Where to end the open part now, if it is time to.
    pub fn cut(&self) -> Option<usize> {
        let (spoken, still) = self.speech();
        if spoken && still >= PAUSE {
            return Some(self.sound.len());
        }
        if self.sound.len() - self.from < LONGEST {
            return None;
        }
        // No pause for a long time: the quietest place of the last eight seconds.
        let from = (self.sound.len() - RATE * 8) / FRAME;
        let at = (from..self.frames.len().saturating_sub(10)).min_by(|a, b| {
            let sum = |at: usize| self.frames[at..at + 8].iter().sum::<f32>();
            sum(*a).total_cmp(&sum(*b))
        })?;
        Some((at + 4) * FRAME)
    }
}

fn open_microphone(name: &str, to: Sender<Result<Vec<f32>, String>>) -> Result<(cpal::Stream, u32), String> {
    let host = cpal::default_host();
    let device = if name.is_empty() { None } else { host.input_devices().ok().and_then(|mut all| all.find(|device| label(device) == name)) };
    let device = device.or_else(|| host.default_input_device()).ok_or("no microphone was found")?;
    let config = device.default_input_config().map_err(|err| format!("the microphone is not available: {err}"))?;
    let (rate, channels) = (config.sample_rate(), config.channels().max(1) as usize);
    macro_rules! open {
        ($kind:ty) => {{
            let (sound, trouble) = (to.clone(), to.clone());
            device.build_input_stream::<$kind, _, _>(
                config.config(),
                move |data: &[$kind], _: &_| {
                    let mono = data.chunks(channels).map(|all| all.iter().map(|x| <f32 as cpal::FromSample<$kind>>::from_sample_(*x)).sum::<f32>() / channels as f32).collect();
                    let _ = sound.send(Ok(mono));
                },
                move |err: cpal::Error| {
                    if !matches!(err.kind(), cpal::ErrorKind::Xrun | cpal::ErrorKind::RealtimeDenied | cpal::ErrorKind::DeviceChanged) {
                        let _ = trouble.send(Err(format!("the microphone stopped: {err}")));
                    }
                },
                None,
            )
        }};
    }
    let stream = match config.sample_format() {
        cpal::SampleFormat::F32 => open!(f32),
        cpal::SampleFormat::I16 => open!(i16),
        cpal::SampleFormat::I32 => open!(i32),
        cpal::SampleFormat::U16 => open!(u16),
        cpal::SampleFormat::U8 => open!(u8),
        other => return Err(format!("the microphone speaks {other}, which this app does not know")),
    }
    .map_err(|err| format!("the microphone did not open. Check that Windows or macOS lets desktop apps use it: {err}"))?;
    stream.play().map_err(|err| format!("the microphone did not start: {err}"))?;
    Ok((stream, rate))
}

fn label(device: &cpal::Device) -> String {
    device.description().map(|about| about.name().to_string()).unwrap_or_default()
}

// ---------- the conversation with the app ----------

fn tell(line: Value) {
    let mut out = std::io::stdout().lock();
    // The app is gone: so is the reason to go on.
    if writeln!(out, "{line}").and_then(|_| out.flush()).is_err() {
        std::process::exit(0);
    }
}

fn text(ask: &Value, key: &str) -> String {
    ask[key].as_str().unwrap_or("").to_string()
}

/// Runs until its input ends. One request per line:
/// `listen` (engine, model, language, words, microphone, file), `stop`, `cancel`, `microphones`.
pub fn helper() {
    let (send, asks) = channel::<Value>();
    std::thread::spawn(move || {
        for line in std::io::stdin().lock().lines() {
            let Ok(line) = line else { break };
            if let Ok(ask) = serde_json::from_str(&line) && send.send(ask).is_err() {
                break;
            }
        }
        std::process::exit(0);
    });
    let mut loaded: Option<(String, Engine)> = None;
    while let Ok(ask) = asks.recv() {
        match ask["do"].as_str() {
            Some("microphones") => {
                let names: Vec<String> = cpal::default_host().input_devices().map(|all| all.map(|device| label(&device)).filter(|name| !name.is_empty()).collect()).unwrap_or_default();
                tell(json!({ "microphones": names }));
            }
            Some("listen") => {
                if let Err(err) = listen(&ask, &asks, &mut loaded) {
                    tell(json!({ "error": err }));
                }
            }
            _ => {}
        }
    }
}

fn listen(ask: &Value, asks: &Receiver<Value>, loaded: &mut Option<(String, Engine)>) -> Result<(), String> {
    let (send, sound) = channel();
    // The microphone first: what you say while the model loads is not lost.
    let file = text(ask, "file");
    let (_stream, rate) = if file.is_empty() {
        let (stream, rate) = open_microphone(&text(ask, "microphone"), send.clone())?;
        (Some(stream), rate)
    } else {
        // For tests: a recording at the speed of speech, or faster.
        let data = std::fs::read(&file).map_err(|err| err.to_string())?;
        let speed = ask["speed"].as_f64().unwrap_or(1.);
        let send = send.clone();
        std::thread::spawn(move || {
            for part in data[44.min(data.len())..].chunks(3200) {
                std::thread::sleep(Duration::from_secs_f64(0.1 / speed));
                if send.send(Ok(part.chunks_exact(2).map(|two| i16::from_le_bytes([two[0], two[1]]) as f32 / 32768.).collect())).is_err() {
                    return;
                }
            }
        });
        (None, RATE as u32)
    };
    tell(json!({ "listening": true }));
    let key = format!("{}|{}|{}", text(ask, "engine"), text(ask, "model"), ask["processor"]);
    if loaded.as_ref().is_none_or(|(known, _)| *known != key) {
        *loaded = None;
        let (engine, model) = (text(ask, "engine"), text(ask, "model"));
        let engine = Engine::load(Path::new(&engine), Path::new(&model), ask["processor"] == json!(true))?;
        tell(json!({ "place": engine.place }));
        *loaded = Some((key, engine));
    }
    let engine = &mut loaded.as_mut().unwrap().1;
    let language = Some(text(ask, "language")).filter(|code| !code.is_empty() && code != "auto");
    let words: Vec<String> = ask["words"].as_array().into_iter().flatten().filter_map(|word| word.as_str().map(str::to_string)).collect();

    let mut resampler = Resampler::new(rate);
    let mut take = Take::new();
    let (mut settled, mut heard_at, mut looked) = (Vec::<String>::new(), 0usize, Instant::now());
    let mut stopped = false;
    while !stopped {
        match asks.try_recv().ok().and_then(|ask| ask["do"].as_str().map(str::to_string)).as_deref() {
            Some("cancel") => {
                tell(json!({ "done": "" }));
                return Ok(());
            }
            Some("stop") => {
                stopped = true;
                // What the microphone still has.
                std::thread::sleep(Duration::from_millis(120));
            }
            _ => {}
        }
        match sound.recv_timeout(Duration::from_millis(40)) {
            Ok(part) => {
                resampler.push(&part?, &mut take.sound);
                while let Ok(part) = sound.try_recv() {
                    resampler.push(&part?, &mut take.sound);
                }
                let loud = take.listen();
                tell(json!({ "level": (loud * 7.).min(1.) }));
            }
            Err(RecvTimeoutError::Timeout) => {}
            Err(RecvTimeoutError::Disconnected) => break,
        }
        if take.sound.len() > MOST {
            stopped = true;
        }
        if stopped {
            break;
        }
        if let Some(to) = take.cut() {
            let words = engine.hear(&take.sound[take.from..to], language.as_deref(), &words)?;
            (take.from, heard_at) = (to, to);
            if !words.is_empty() {
                tell(json!({ "text": words }));
                settled.push(words);
            }
        } else if take.sound.len() - heard_at > RATE / 2 && looked.elapsed() > Duration::from_millis(350) && take.sound.len() - take.from > RATE * 3 / 2 && take.speech().0 {
            // The first second alone is too little to tell the language from.
            tell(json!({ "part": engine.hear(&take.sound[take.from..], language.as_deref(), &words)? }));
            (heard_at, looked) = (take.sound.len(), Instant::now());
        }
    }
    drop(_stream);
    tell(json!({ "finishing": true }));
    take.listen();
    let done = if take.sound.len() <= ONE_GO {
        if take.frames.iter().filter(|loud| **loud > take.line()).count() < 4 { String::new() } else { engine.hear(&take.sound, language.as_deref(), &words)? }
    } else {
        if take.speech().0 {
            settled.push(engine.hear(&take.sound[take.from..], language.as_deref(), &words)?);
        }
        settled.join(" ")
    };
    tell(json!({ "done": done }));
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{PAUSE, RATE, Resampler, Take};

    fn tone(rate: usize, hertz: f64, seconds: f64) -> Vec<f32> {
        (0..(rate as f64 * seconds) as usize).map(|at| (at as f64 * hertz * std::f64::consts::TAU / rate as f64).sin() as f32 * 0.3).collect()
    }

    #[test]
    fn changes_the_rate_and_keeps_speech_but_not_what_would_fold_back() {
        let through = |hertz: f64| {
            let (mut resampler, mut out) = (Resampler::new(48_000), Vec::new());
            tone(48_000, hertz, 1.).chunks(441).for_each(|part| resampler.push(part, &mut out));
            assert!((out.len() as i64 - RATE as i64).abs() < 40, "{}", out.len());
            (out[200..].iter().map(|x| x * x).sum::<f32>() / (out.len() - 200) as f32).sqrt()
        };
        assert!((through(1000.) - 0.212).abs() < 0.005, "{}", through(1000.));
        assert!(through(11_000.) < 0.003, "{}", through(11_000.));
    }

    #[test]
    fn a_pause_ends_a_piece_and_silence_is_none() {
        let mut take = Take::new();
        take.sound = vec![0.0005; RATE * 2];
        take.listen();
        assert_eq!(take.cut(), None);
        take.sound.extend(tone(RATE, 300., 1.));
        take.listen();
        assert_eq!(take.cut(), None, "still speaking");
        take.sound.extend(vec![0.0005; PAUSE + RATE / 10]);
        take.listen();
        assert_eq!(take.cut(), Some(take.sound.len()));
        // On and on: it ends at the quietest place.
        let mut take = Take::new();
        take.sound = tone(RATE, 300., 25.);
        take.sound[RATE * 20..RATE * 20 + RATE / 3].iter_mut().for_each(|x| *x *= 0.2);
        take.listen();
        let at = take.cut().unwrap() as f32 / RATE as f32;
        assert!((20. ..20.4).contains(&at), "{at}");
    }
}
