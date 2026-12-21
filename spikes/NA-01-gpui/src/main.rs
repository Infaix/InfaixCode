//! NA-01 spike: can GPUI carry the InfaixCode desktop on Windows 11?
//! Window + text input (IME via EntityInputHandler) + 10k-line virtual list + frame timing.
//! Run: cargo run --release            (interactive)
//!      cargo run --release -- --bench  (auto-scroll 10k lines, writes results/bench.json, quits)
mod input;

use gpui::{
    App, Bounds, Context, Entity, FocusHandle, Focusable, KeyBinding, ScrollStrategy, Window,
    WindowBounds, WindowOptions, div, prelude::*, px, rgb, size, uniform_list,
    UniformListScrollHandle,
};
use gpui_platform::application;
use input::*;
use std::time::{Duration, Instant};

const LINES: usize = 10_000;

struct Bench {
    started: Instant,
    last: Instant,
    frames: Vec<f64>, // frame intervals in ms
    item: usize,
    passes: usize,
}

struct Spike {
    input: Entity<TextInput>,
    scroll: UniformListScrollHandle,
    focus: FocusHandle,
    bench: Option<Bench>,
    lines: Vec<String>,
    last_scale: f32,
}

impl Focusable for Spike {
    fn focus_handle(&self, _: &App) -> FocusHandle {
        self.focus.clone()
    }
}

fn pct(sorted: &[f64], p: f64) -> f64 {
    if sorted.is_empty() {
        return 0.0;
    }
    sorted[((sorted.len() as f64 - 1.0) * p).round() as usize]
}

impl Spike {
    fn tick_bench(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(b) = self.bench.as_mut() else { return };
        let now = Instant::now();
        let dt = now.duration_since(b.last).as_secs_f64() * 1000.0;
        b.last = now;
        if now.duration_since(b.started) > Duration::from_millis(500) {
            b.frames.push(dt); // skip warm-up
        }
        b.item += 3; // ~3 lines per frame = brisk scroll
        if b.item >= LINES {
            b.item = 0;
            b.passes += 1;
        }
        self.scroll.scroll_to_item(b.item, ScrollStrategy::Top);
        if b.passes >= 1 && now.duration_since(b.started) > Duration::from_secs(12) {
            let mut f = b.frames.clone();
            f.sort_by(|a, b| a.partial_cmp(b).unwrap());
            let n = f.len() as f64;
            let total: f64 = f.iter().sum();
            let over = |ms: f64| f.iter().filter(|x| **x > ms).count();
            let json = format!(
                "{{\"frames\":{},\"avg_fps\":{:.1},\"p50_ms\":{:.2},\"p95_ms\":{:.2},\"p99_ms\":{:.2},\"max_ms\":{:.2},\"over_16_7ms\":{},\"over_33ms\":{},\"scale_factor\":{},\"lines\":{}}}",
                f.len(),
                n / (total / 1000.0),
                pct(&f, 0.5),
                pct(&f, 0.95),
                pct(&f, 0.99),
                f.last().copied().unwrap_or(0.0),
                over(16.7),
                over(33.0),
                window.scale_factor(),
                LINES
            );
            std::fs::create_dir_all("results").ok();
            std::fs::write("results/bench.json", &json).ok();
            println!("{json}");
            cx.quit();
            return;
        }
        window.request_animation_frame();
    }
}

impl Render for Spike {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let scale = window.scale_factor();
        if scale != self.last_scale {
            println!("scale_factor={scale}");
            self.last_scale = scale;
        }
        self.tick_bench(window, cx);
        let typed = self.input.read(cx).text();
        let lines = self.lines.clone();
        div()
            .size_full()
            .flex()
            .flex_col()
            .bg(rgb(0x1e1f24))
            .text_color(rgb(0xd6d6d6))
            .child(
                div()
                    .p_2()
                    .flex()
                    .gap_2()
                    .child(div().child(format!("scale {scale} · typed: {typed}"))),
            )
            .child(div().px_2().child(self.input.clone()))
            .child(
                uniform_list(
                    "lines",
                    LINES,
                    cx.processor(move |_this, range: std::ops::Range<usize>, _w, _cx| {
                        range
                            .map(|ix| {
                                div()
                                    .id(ix)
                                    .px_2()
                                    .font_family("Consolas")
                                    .text_sm()
                                    .child(lines[ix].clone())
                            })
                            .collect::<Vec<_>>()
                    }),
                )
                .track_scroll(&self.scroll)
                .flex_1(),
            )
    }
}

fn main() {
    let bench = std::env::args().any(|a| a == "--bench");
    application().run(move |cx: &mut App| {
        cx.bind_keys([
            KeyBinding::new("backspace", Backspace, None),
            KeyBinding::new("delete", Delete, None),
            KeyBinding::new("left", Left, None),
            KeyBinding::new("right", Right, None),
            KeyBinding::new("shift-left", SelectLeft, None),
            KeyBinding::new("shift-right", SelectRight, None),
            KeyBinding::new("ctrl-a", SelectAll, None),
            KeyBinding::new("ctrl-v", Paste, None),
            KeyBinding::new("ctrl-c", Copy, None),
            KeyBinding::new("ctrl-x", Cut, None),
            KeyBinding::new("home", Home, None),
            KeyBinding::new("end", End, None),
            KeyBinding::new("ctrl-q", Quit, None),
        ]);
        cx.on_action(|_: &Quit, cx| cx.quit());
        let bounds = Bounds::centered(None, size(px(1000.0), px(700.0)), cx);
        cx.open_window(
            WindowOptions {
                window_bounds: Some(WindowBounds::Windowed(bounds)),
                ..Default::default()
            },
            move |window, cx| {
                let input = cx.new(|cx| TextInput::new("Type here (try IME)…", cx));
                window.focus(&input.focus_handle(cx), cx);
                let lines = (0..LINES)
                    .map(|i| format!("{:>5}  fn line_{i}() {{ let value = {i} * 42; /* the quick brown fox */ }}", i + 1))
                    .collect();
                let now = Instant::now();
                cx.new(|cx| {
                    cx.observe(&input, |_, _, cx| cx.notify()).detach();
                    Spike {
                        input,
                        scroll: UniformListScrollHandle::new(),
                        focus: cx.focus_handle(),
                        bench: bench.then(|| Bench { started: now, last: now, frames: vec![], item: 0, passes: 0 }),
                        lines,
                        last_scale: 0.0,
                    }
                })
            },
        )
        .detach_and_log_err(cx);
        cx.activate(true);
    });
}
