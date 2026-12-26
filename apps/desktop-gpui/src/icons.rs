//! The app's own line icons, 20 x 20 with round ends. They always stand beside a word or have a name for screen readers.
use gpui::{IntoElement, Rgba, Styled, px, svg};

#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Icon {
    Code,
    Chat,
    Team,
    Graph,
    Store,
    Bars,
    Mic,
    Square,
    Clip,
}

impl Icon {
    fn strokes(self) -> &'static str {
        match self {
            Icon::Code => r#"<path d="M7 6 3 10l4 4M13 6l4 4-4 4M11.2 4.5 8.8 15.5"/>"#,
            Icon::Chat => r#"<path d="M4.5 4h11A1.5 1.5 0 0 1 17 5.5v7a1.5 1.5 0 0 1-1.5 1.5H9l-4 3v-3h-.5A1.5 1.5 0 0 1 3 12.5v-7A1.5 1.5 0 0 1 4.5 4Z"/>"#,
            Icon::Team => r#"<circle cx="7.5" cy="7" r="2.6"/><path d="M2.8 16c.3-2.8 2.1-4.3 4.7-4.3s4.4 1.5 4.7 4.3M13 4.7a2.4 2.4 0 0 1 0 4.6M14.6 12c1.6.6 2.4 2 2.6 4"/>"#,
            Icon::Graph => r#"<circle cx="5" cy="5.5" r="2"/><circle cx="15" cy="7" r="2"/><circle cx="9" cy="15" r="2"/><path d="m7 5.8 6 .9M5.7 7.4l2.6 5.8M13.8 8.6l-3.7 4.8"/>"#,
            Icon::Store => r#"<rect x="3.2" y="3.2" width="5.6" height="5.6" rx="1.6"/><rect x="3.2" y="11.2" width="5.6" height="5.6" rx="1.6"/><rect x="11.2" y="11.2" width="5.6" height="5.6" rx="1.6"/><path d="M14 3.4v5.2M11.4 6h5.2"/>"#,
            Icon::Bars => r#"<path d="M3 16.800h14M5.400 13.600v-3.200M10 13.600V4M14.600 13.600V7.600"/>"#,
            Icon::Mic => r#"<rect x="7.4" y="2.8" width="5.2" height="9" rx="2.6"/><path d="M4.6 9.6a5.4 5.4 0 0 0 10.8 0M10 15v2.4"/>"#,
            Icon::Square => r#"<rect x="5.6" y="5.6" width="8.8" height="8.8" rx="2"/>"#,
            Icon::Clip => r#"<path d="m15.6 9.4-5.7 5.7a3.3 3.3 0 0 1-4.7-4.7l6-6a2.2 2.2 0 0 1 3.1 3.1l-5.9 6a1.1 1.1 0 0 1-1.6-1.6l5.2-5.2"/>"#,
        }
    }
}

pub fn icon(which: Icon, side: f32, color: Rgba) -> impl IntoElement {
    let picture = format!(r##"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20" fill="none" stroke="#000" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">{}</svg>"##, which.strokes());
    svg().data(picture.as_bytes()).size(px(side)).flex_none().text_color(color)
}
