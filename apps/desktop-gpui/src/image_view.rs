//! Pictures in the Dev tab. A tiny blurred version, worked out off the UI thread, holds the exact space until the
//! full picture has been decoded.
use super::*;
use gpui::{ObjectFit, StyledImage, rgb};
use std::path::{Path, PathBuf};

const MAX_BYTES: u64 = 30 * 1024 * 1024;
const LONG_SIDE: u32 = 16;

pub(crate) struct Picture {
    pub path: String,
    pub file: PathBuf,
    pub width: u32,
    pub height: u32,
    pub blur: Blur,
}

#[derive(Clone)]
pub(crate) struct Blur {
    cols: u32,
    colors: Vec<u32>,
}

pub(crate) fn is_picture(path: &str) -> bool {
    let end = path.rsplit('.').next().unwrap_or("").to_ascii_lowercase();
    ["png", "jpg", "jpeg", "gif", "webp", "bmp"].contains(&end.as_str())
}

/// Runs off the UI thread. The file has to be inside the project, links included.
pub(crate) fn load(root: &str, path: &str) -> Result<Picture, String> {
    let root = Path::new(root).canonicalize().map_err(|err| err.to_string())?;
    let file = root.join(path).canonicalize().map_err(|err| err.to_string())?;
    if !file.starts_with(&root) {
        return Err("it is outside this project".into());
    }
    if file.metadata().map_err(|err| err.to_string())?.len() > MAX_BYTES {
        return Err("it is larger than 30 MB".into());
    }
    let full = image::ImageReader::open(&file)
        .and_then(|reader| reader.with_guessed_format())
        .map_err(|err| err.to_string())?
        .decode()
        .map_err(|err| err.to_string())?;
    let small = full.resize(LONG_SIDE, LONG_SIDE, image::imageops::FilterType::Triangle).to_rgba8();
    let colors = small.pixels().map(|p| u32::from_be_bytes([0, p[0], p[1], p[2]])).collect();
    Ok(Picture { path: path.to_string(), file, width: full.width(), height: full.height(), blur: Blur { cols: small.width().max(1), colors } })
}

fn placeholder(blur: &Blur, w: f32, h: f32) -> AnyElement {
    let rows = blur.colors.chunks(blur.cols as usize);
    let (cell_w, cell_h) = (w / blur.cols as f32, h / rows.len().max(1) as f32);
    div()
        .w(px(w))
        .h(px(h))
        .flex()
        .flex_col()
        .children(rows.map(|row| div().flex().children(row.iter().map(|color| div().w(px(cell_w)).h(px(cell_h)).bg(rgb(*color))))))
        .into_any_element()
}

impl Shell {
    pub(crate) fn picture_pane(&self, t: &Theme, picture: &Picture) -> AnyElement {
        let scale = (640. / picture.width.max(1) as f32).min(440. / picture.height.max(1) as f32).min(1.);
        let (w, h) = (picture.width as f32 * scale, picture.height as f32 * scale);
        let blur = picture.blur.clone();
        div()
            .flex_1()
            .flex()
            .flex_col()
            .items_center()
            .justify_center()
            .gap(px(10.))
            .child(img(picture.file.clone()).w(px(w)).h(px(h)).object_fit(ObjectFit::Contain).with_loading(move || placeholder(&blur, w, h)))
            .child(div().font_family(MONO).text_size(px(12.)).text_color(t.muted).child(format!("{} x {}", picture.width, picture.height)))
            .into_any_element()
    }
}

#[cfg(test)]
mod tests {
    use super::{is_picture, load};

    #[test]
    fn loads_only_pictures_inside_the_project() {
        assert!(is_picture("a/b.PNG") && !is_picture("a/b.rs"));
        let assets = concat!(env!("CARGO_MANIFEST_DIR"), "/assets");
        let picture = load(assets, "infaix-logo.png").unwrap();
        assert_eq!((picture.width, picture.height), (202, 505));
        assert_eq!(picture.blur.colors.len() % picture.blur.cols as usize, 0);
        assert!(load(concat!(env!("CARGO_MANIFEST_DIR"), "/src"), "../assets/infaix-logo.png").is_err());
    }
}
