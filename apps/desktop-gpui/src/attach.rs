//! Files that go along with a message. You pick, drop or paste them, so an agent never gets a way to read outside the
//! project from this. Text is read here. The engine keeps pictures and takes the text out of PDFs and Office files.
use super::*;
use gpui::{ClipboardEntry, StyledImage};
use std::path::{Path, PathBuf};
use widgets::{control, tip};

const MOST_FILES: usize = 8;
/// About 25,000 tokens for one file, 60,000 for all of them.
const MOST_ONE: u64 = 100_000;
const MOST_ALL: usize = 240_000;
const MARK: &str = "\n\n[Attached file: ";
const PICTURE: &str = "\n\n[Attached picture: ";
const LINK: &str = "](infaix-picture:";
/// What the engine takes for one PDF, Office file or picture.
const MOST_BYTES: u64 = 20_000_000;
/// Models look at pictures in about this size. More only costs more.
const LONG_SIDE: u32 = 2048;
const SMALL_ENOUGH: usize = 4_000_000;

#[derive(Clone, PartialEq, Debug)]
pub(crate) struct Attached {
    pub path: PathBuf,
    pub name: String,
    pub text: String,
    /// The picture's fingerprint, when it is one. It has no text then.
    pub picture: Option<String>,
}

/// A message as you wrote it, and as it went out with all that belongs to it.
#[derive(Clone, Default)]
pub(crate) struct Sent {
    pub words: String,
    pub files: Vec<Attached>,
    pub whole: String,
}

#[derive(Debug)]
enum Read {
    Text(Attached),
    /// Something the engine has to look at first.
    Other(PathBuf, String),
}

/// The file's text, or why it cannot go along.
fn read(path: &Path, secret: &[PathBuf]) -> Result<Read, String> {
    let name = path.file_name().map(|name| name.to_string_lossy().replace([']', '\n', '\r'], " ")).unwrap_or_default();
    let real = path.canonicalize().map_err(|err| format!("{name} was not opened: {err}"))?;
    if secret.iter().filter_map(|folder| folder.canonicalize().ok()).any(|folder| real.starts_with(folder)) {
        return Err(format!("{name} is in a folder with keys or app data, so it is not sent."));
    }
    let meta = std::fs::metadata(&real).map_err(|err| format!("{name} was not opened: {err}"))?;
    if !meta.is_file() {
        return Err(format!("{name} is a folder. Pick the files in it."));
    }
    let end = real.extension().map(|end| end.to_string_lossy().to_ascii_lowercase()).unwrap_or_default();
    if image_view::is_picture(&name) || ["pdf", "docx", "xlsx", "pptx", "odt", "ods", "odp", "doc", "xls", "ppt"].contains(&end.as_str()) {
        if meta.len() > MOST_BYTES {
            return Err(format!("{name} has {} MB. Up to {} MB can be read.", meta.len() / 1_000_000, MOST_BYTES / 1_000_000));
        }
        return Ok(Read::Other(real, name));
    }
    if meta.len() > MOST_ONE {
        return Err(format!("{name} has {} KB. Up to {} KB fit in a message.", meta.len() / 1000, MOST_ONE / 1000));
    }
    let data = std::fs::read(&real).map_err(|err| format!("{name} was not read: {err}"))?;
    match String::from_utf8(data) {
        Ok(text) if !text.contains('\0') => Ok(Read::Text(Attached { path: real, name, text, picture: None })),
        _ => Err(format!("{name} cannot be read. Text, pictures, PDFs and Office files can.")),
    }
}

/// A picture in a size and kind that models take. A small one stays exactly as it is.
fn ready_picture(data: Vec<u8>) -> Result<Vec<u8>, String> {
    use image::{ImageDecoder, ImageFormat};
    let failed = |err: image::ImageError| format!("it is damaged or of an unknown kind ({err})");
    let reader = image::ImageReader::new(std::io::Cursor::new(&data)).with_guessed_format().map_err(|err| err.to_string())?;
    let kind = reader.format();
    let mut decoder = reader.into_decoder().map_err(failed)?;
    let (w, h) = decoder.dimensions();
    let known = matches!(kind, Some(ImageFormat::Png | ImageFormat::Jpeg | ImageFormat::WebP | ImageFormat::Gif));
    if known && data.len() <= SMALL_ENOUGH && w.max(h) <= LONG_SIDE {
        drop(decoder);
        return Ok(data);
    }
    if u64::from(w) * u64::from(h) > 100_000_000 {
        return Err("it has too many pixels. Make it smaller first".into());
    }
    // A phone stores a photo lying down with a note which way is up, and the note does not survive.
    let turn = decoder.orientation().map_err(failed)?;
    let mut picture = image::DynamicImage::from_decoder(decoder).map_err(failed)?;
    picture.apply_orientation(turn);
    if picture.width().max(picture.height()) > LONG_SIDE {
        picture = picture.resize(LONG_SIDE, LONG_SIDE, image::imageops::FilterType::Triangle);
    }
    let write = |picture: &image::DynamicImage, kind| {
        let mut out = std::io::Cursor::new(Vec::new());
        picture.write_to(&mut out, kind).map(|()| out.into_inner()).map_err(failed)
    };
    // Letters on a screenshot stay sharp as PNG. A photo is far too large that way.
    let sharp = write(&picture, ImageFormat::Png)?;
    if sharp.len() <= SMALL_ENOUGH { Ok(sharp) } else { write(&image::DynamicImage::ImageRgb8(picture.to_rgb8()), ImageFormat::Jpeg) }
}

/// Where the engine keeps a picture. Only for a real fingerprint, so a message cannot point at another file.
pub(crate) fn picture_file(id: &str) -> Option<PathBuf> {
    let (hash, end) = id.split_once('.')?;
    let real = hash.len() == 64 && hash.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)) && ["png", "jpg", "webp", "gif"].contains(&end);
    real.then(|| prefs::file())?.and_then(|file| Some(file.parent()?.join("pictures").join(id)))
}

/// The files as part of a message.
pub(crate) fn packed(files: &[Attached]) -> String {
    files
        .iter()
        .map(|file| {
            if let Some(id) = &file.picture {
                return format!("{PICTURE}{}{LINK}{id})", file.name);
            }
            // Longer than any row of backticks in the text, so the text cannot end its own block.
            let longest = file.text.split(|c| c != '`').map(str::len).max().unwrap_or(0);
            let fence = "`".repeat(longest.max(2) + 1);
            format!("{MARK}{}]\n{fence}\n{}\n{fence}", file.name, file.text.trim_end())
        })
        .collect()
}

/// One packed file at the start of the text, and what comes after it.
fn unpack(text: &str) -> Option<(Attached, &str)> {
    if let Some(rest) = text.strip_prefix(PICTURE) {
        let (name, rest) = rest.split_once(LINK)?;
        let (id, rest) = rest.split_once(')')?;
        picture_file(id).filter(|_| !name.contains('\n'))?;
        return Some((Attached { path: name.into(), name: name.into(), text: String::new(), picture: Some(id.into()) }, rest));
    }
    let (name, rest) = text.strip_prefix(MARK)?.split_once("]\n")?;
    let fence = &rest[..rest.len() - rest.trim_start_matches('`').len()];
    if fence.len() < 3 || name.contains('\n') {
        return None;
    }
    let body = rest[fence.len()..].strip_prefix('\n')?;
    let end = format!("\n{fence}");
    let at = body.match_indices(&end).map(|(at, _)| at).find(|at| matches!(body[at + end.len()..].chars().next(), None | Some('\n')))?;
    Some((Attached { path: name.into(), name: name.into(), text: body[..at].into(), picture: None }, &body[at + end.len()..]))
}

/// A stored message, or several in a row, without the files, and the files. Words that only look like a file stay.
pub(crate) fn split(text: &str) -> (String, Vec<Attached>) {
    let (mut words, mut files, mut rest) = (String::new(), Vec::new(), text);
    while let Some(at) = [MARK, PICTURE].iter().filter_map(|mark| rest.find(mark)).min() {
        words.push_str(&rest[..at]);
        rest = &rest[at..];
        match unpack(rest) {
            Some((file, after)) => {
                files.push(file);
                rest = after;
            }
            None => {
                // Past the empty lines and the bracket, so the same one is not found again.
                words.push_str(&rest[..3]);
                rest = &rest[3..];
            }
        }
    }
    words.push_str(rest);
    (words, files)
}

/// How a message with files is kept for the conversation: the names of files, and pictures still as their marks.
pub(crate) fn shown(text: &str) -> String {
    let (mut own, files) = split(text);
    let (pictures, files): (Vec<_>, Vec<_>) = files.into_iter().partition(|file| file.picture.is_some());
    if !files.is_empty() {
        own += &format!("\n\nWith {}", files.iter().map(|file| file.name.as_str()).collect::<Vec<_>>().join(", "));
    }
    own + &packed(&pictures)
}

/// The words of such a line, and its pictures as name and fingerprint.
pub(crate) fn pictures(line: &str) -> (String, Vec<(String, String)>) {
    let (words, files) = split(line);
    (words, files.into_iter().filter_map(|file| Some((file.name, file.picture?))).collect())
}

/// The same as plain text, for a saved chat.
pub(crate) fn plain(line: &str) -> String {
    let (words, pictures) = pictures(line);
    pictures.iter().fold(words, |text, (name, _)| format!("{text}\n\n[Picture: {name}]"))
}

impl Shell {
    pub(crate) fn pick_files(&mut self, cx: &mut Context<Self>) {
        let asked = cx.prompt_for_paths(gpui::PathPromptOptions { files: true, directories: false, multiple: true, prompt: Some("Attach".into()) });
        cx.spawn(async move |this, cx| {
            if let Ok(Ok(Some(paths))) = asked.await {
                let _ = this.update(cx, |shell, cx| {
                    shell.attach_files(&paths, cx);
                    cx.notify();
                });
            }
        })
        .detach();
    }

    /// Reads a file off the UI thread and gives it to the engine. A row in the box shows that it is on its way.
    fn hand_over(&mut self, path: PathBuf, name: String, data: impl FnOnce() -> Result<Vec<u8>, String> + Send + 'static, cx: &mut Context<Self>) {
        let id = self.id();
        self.attaching.push((id, name.clone(), path));
        let picture = image_view::is_picture(&name);
        let ready = cx.background_executor().spawn(async move {
            let data = data()?;
            let data = if picture { ready_picture(data)? } else { data };
            Ok::<_, String>(json!({ "name": name, "data": voice::base64(&data) }))
        });
        cx.spawn(async move |this, cx| {
            let ready = ready.await;
            let _ = this.update(cx, |shell, cx| {
                match ready {
                    // Removed in the meantime: nothing is sent.
                    _ if !shell.attaching.iter().any(|(known, ..)| *known == id) => {}
                    Ok(body) => shell.send_cmd(Cmd::Side { method: "POST", path: "/v1/attachments".into(), body, what: format!("attach {id}") }),
                    Err(err) => shell.attach_answer(&id.to_string(), Err(err)),
                }
                cx.notify();
            });
        })
        .detach();
    }

    pub(crate) fn attach_answer(&mut self, id: &str, answer: Result<Value, String>) {
        let Some(at) = self.attaching.iter().position(|(known, ..)| known.to_string() == id) else { return };
        let (_, name, path) = self.attaching.remove(at);
        let body = match answer {
            Ok(body) => body,
            Err(err) if err.contains("(404)") => return self.toast("The engine is older than this app. Restart it to attach pictures and documents.", Tone::Danger),
            Err(err) => {
                let err = err.trim_end_matches(" (400)").trim_end_matches(" (409)");
                let named = if err.starts_with(&name) { err.to_string() } else { format!("{name}: {err}") };
                return self.toast(named, Tone::Danger);
            }
        };
        let name = name.replace([']', '\n', '\r'], " ");
        let picture = body["id"].as_str().filter(|_| body["kind"] == "picture").map(str::to_string);
        let text = body["text"].as_str().unwrap_or("").to_string();
        if picture.is_none() && self.attached.iter().map(|known| known.text.len()).sum::<usize>() + text.len() > MOST_ALL * 2 {
            return self.toast(format!("{name} does not fit any more. Send it in a message of its own."), Tone::Danger);
        }
        if let Some(note) = body["note"].as_str() {
            self.toast(format!("{name}: {note}"), Tone::Info);
        }
        self.attached.push(Attached { path, name, text, picture });
    }

    /// A picture or file from the clipboard. Text is pasted by the box itself.
    pub(crate) fn paste_files(&mut self, cx: &mut Context<Self>) {
        let Some(item) = cx.read_from_clipboard() else { return };
        for entry in item.into_entries() {
            match entry {
                ClipboardEntry::ExternalPaths(paths) => self.attach_files(paths.paths(), cx),
                ClipboardEntry::Image(picture) => {
                    if self.attached.len() + self.attaching.len() >= MOST_FILES {
                        return self.toast(format!("Up to {MOST_FILES} files fit in one message."), Tone::Danger);
                    }
                    self.pasted += 1;
                    let name = format!("Pasted picture {}.png", self.pasted);
                    self.hand_over(name.clone().into(), name, move || Ok(picture.bytes), cx);
                }
                ClipboardEntry::String(_) => {}
            }
        }
        cx.notify();
    }

    pub(crate) fn attach_files(&mut self, paths: &[PathBuf], cx: &mut Context<Self>) {
        let home = prefs::file().and_then(|file| file.parent().map(Path::to_path_buf));
        let user = std::env::var("USERPROFILE").or_else(|_| std::env::var("HOME")).ok().map(PathBuf::from);
        let secret: Vec<PathBuf> = home.into_iter().chain(user.into_iter().flat_map(|dir| [dir.join("InfaixCode"), dir.join("InfaixCode-release"), dir.join(".ssh")])).collect();
        let mut problems = Vec::new();
        for path in paths {
            let file = match read(path, &secret) {
                Ok(Read::Text(file)) => file,
                Ok(Read::Other(real, name)) => {
                    if self.attached.iter().any(|known| known.path == real) || self.attaching.iter().any(|(_, _, known)| *known == real) {
                        continue;
                    }
                    if self.attached.len() + self.attaching.len() >= MOST_FILES {
                        problems.push(format!("Up to {MOST_FILES} files fit in one message."));
                        break;
                    }
                    self.hand_over(real.clone(), name, move || std::fs::read(&real).map_err(|err| err.to_string()), cx);
                    continue;
                }
                Err(why) => {
                    problems.push(why);
                    continue;
                }
            };
            if self.attached.iter().any(|known| known.path == file.path) {
                continue;
            }
            if self.attached.len() + self.attaching.len() >= MOST_FILES {
                problems.push(format!("Up to {MOST_FILES} files fit in one message."));
                break;
            }
            if self.attached.iter().map(|known| known.text.len()).sum::<usize>() + file.text.len() > MOST_ALL {
                problems.push(format!("{} does not fit any more. All files together may have {} KB.", file.name, MOST_ALL / 1000));
                continue;
            }
            self.attached.push(file);
        }
        if !problems.is_empty() {
            self.toast(problems.join(" "), Tone::Danger);
        }
    }

    /// The files of a message that did not arrive, next to what you picked since then.
    pub(crate) fn files_back(&mut self, files: Vec<Attached>) {
        for file in files {
            if !self.attached.iter().any(|known| known.name == file.name && known.picture == file.picture && known.text.trim_end() == file.text.trim_end()) {
                self.attached.push(file);
            }
        }
    }

    pub(crate) fn attached_row(&self, t: &Theme, cx: &mut Context<Self>) -> Option<AnyElement> {
        if self.attached.is_empty() && self.attaching.is_empty() {
            return None;
        }
        let mut row = div().id("attached").role(gpui::Role::List).aria_label("Attached files").px(px(10.)).pt(px(10.)).flex().flex_wrap().gap(px(6.));
        for (at, file) in self.attached.iter().enumerate() {
            let bright = t.text;
            row = row.child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(6.))
                    .pl(px(10.))
                    .pr(px(4.))
                    .py(px(3.))
                    .rounded(px(widgets::R_SMALL))
                    .border_1()
                    .border_color(t.line)
                    .bg(widgets::sheen(t))
                    .text_size(px(12.))
                    .children(file.picture.as_deref().and_then(picture_file).map(|file| img(file).size(px(28.)).rounded(px(widgets::R_SMALL)).object_fit(gpui::ObjectFit::Cover)))
                    .child(div().max_w(px(220.)).truncate().child(file.name.clone()))
                    .when(file.picture.is_none(), |el| el.child(div().text_color(t.muted).child(format!("{:.1} KB", file.text.len() as f64 / 1000.))))
                    .child(
                        control(t, ("detach", at), format!("Remove {}", file.name))
                            .size(px(20.))
                            .flex()
                            .items_center()
                            .justify_center()
                            .rounded(px(widgets::R_SMALL))
                            .border_1()
                            .border_color(alpha(t.line, 0.))
                            .text_color(t.muted)
                            .hover(move |style| style.text_color(bright))
                            .tooltip(tip(t, "Remove this file"))
                            .child("×")
                            .on_click(cx.listener(move |this, _, _, cx| {
                                if at < this.attached.len() {
                                    this.attached.remove(at);
                                }
                                cx.notify();
                            })),
                    ),
            );
        }
        for (id, name, _) in &self.attaching {
            let (id, bright) = (*id, t.text);
            row = row.child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(6.))
                    .pl(px(10.))
                    .pr(px(4.))
                    .py(px(3.))
                    .rounded(px(widgets::R_SMALL))
                    .border_1()
                    .border_color(t.line)
                    .text_size(px(12.))
                    .text_color(t.muted)
                    .child(div().max_w(px(220.)).truncate().child(name.clone()))
                    .child("Reading...")
                    .child(
                        control(t, ("stop-attach", id as usize), format!("Do not attach {name}"))
                            .size(px(20.))
                            .flex()
                            .items_center()
                            .justify_center()
                            .rounded(px(widgets::R_SMALL))
                            .border_1()
                            .border_color(alpha(t.line, 0.))
                            .hover(move |style| style.text_color(bright))
                            .child("×")
                            .on_click(cx.listener(move |this, _, _, cx| {
                                this.attaching.retain(|(known, ..)| *known != id);
                                cx.notify();
                            })),
                    ),
            );
        }
        Some(row.into_any_element())
    }

    /// The pictures of a message in the conversation. A press opens one in the computer's own viewer.
    pub(crate) fn sent_pictures(&self, t: &Theme, line: u64, pictures: Vec<(String, String)>) -> Option<AnyElement> {
        if pictures.is_empty() {
            return None;
        }
        let rows = pictures.into_iter().enumerate().filter_map(|(at, (name, id))| {
            let (file, gone, muted) = (picture_file(&id)?, name.clone(), t.muted);
            Some(
                control(t, SharedString::from(format!("picture-{line}-{at}")), format!("Open the picture {name}"))
                    .rounded(px(widgets::R_SMALL))
                    .border_1()
                    .border_color(alpha(t.line, 0.))
                    .overflow_hidden()
                    .child(
                        img(file.clone())
                            .max_w(px(260.))
                            .max_h(px(180.))
                            .object_fit(gpui::ObjectFit::Contain)
                            .with_fallback(move || div().px(px(10.)).py(px(6.)).text_size(px(12.)).text_color(muted).child(format!("{gone} is not on this computer any more")).into_any_element()),
                    )
                    .on_click(move |_, _, cx| cx.open_with_system(&file)),
            )
        });
        Some(div().flex().flex_wrap().gap(px(8.)).children(rows.collect::<Vec<_>>()).into_any_element())
    }
}

#[cfg(test)]
mod tests {
    use super::{Attached, packed, read, shown, split};

    #[test]
    fn pictures_go_along_as_a_mark_and_come_back() {
        let id = format!("{}.png", "ab12".repeat(16));
        let picture = Attached { path: "a.png".into(), name: "a.png".into(), text: String::new(), picture: Some(id.clone()) };
        let file = Attached { path: "b.md".into(), name: "b.md".into(), text: "x".into(), picture: None };
        let whole = format!("Look{}", packed(&[picture, file]));
        assert_eq!(split(&whole).1.iter().map(|file| (file.name.as_str(), file.picture.as_deref())).collect::<Vec<_>>(), [("a.png", Some(id.as_str())), ("b.md", None)]);
        assert_eq!(super::pictures(&shown(&whole)), ("Look\n\nWith b.md".into(), vec![("a.png".into(), id)]));
        assert_eq!(super::plain(&shown(&whole)), "Look\n\nWith b.md\n\n[Picture: a.png]");
        // A made-up fingerprint could point at any file.
        for bad in ["../../secrets.json", "abc.png", &format!("{}.exe", "ab12".repeat(16))] {
            let text = format!("see\n\n[Attached picture: x](infaix-picture:{bad})");
            assert_eq!(split(&text), (text.clone(), vec![]));
        }
    }

    #[test]
    fn large_pictures_get_smaller_and_small_ones_stay() {
        let png = |w, h| {
            let mut out = std::io::Cursor::new(Vec::new());
            image::DynamicImage::new_rgb8(w, h).write_to(&mut out, image::ImageFormat::Png).unwrap();
            out.into_inner()
        };
        let small = png(40, 20);
        assert_eq!(super::ready_picture(small.clone()).unwrap(), small);
        let ready = image::load_from_memory(&super::ready_picture(png(4096, 1024)).unwrap()).unwrap();
        assert_eq!((ready.width(), ready.height()), (2048, 512));
        let mut bmp = std::io::Cursor::new(Vec::new());
        image::DynamicImage::new_rgb8(8, 8).write_to(&mut bmp, image::ImageFormat::Bmp).unwrap();
        assert_eq!(image::guess_format(&super::ready_picture(bmp.into_inner()).unwrap()).unwrap(), image::ImageFormat::Png);
        assert!(super::ready_picture(b"not a picture".to_vec()).is_err());
    }

    #[test]
    fn a_message_can_be_told_from_its_files() {
        let file = |name: &str, text: &str| Attached { path: name.into(), name: name.into(), text: text.into(), picture: None };
        let whole = format!("Fix this{}", packed(&[file("a.rs", "fn a() {}\n"), file("b.md", "```\ncode\n```\n[Attached file: fake]\nx")]));
        let names = |text: &str| (split(text).0, split(text).1.into_iter().map(|file| file.name).collect::<Vec<_>>());
        assert_eq!(names(&whole), ("Fix this".into(), vec!["a.rs".to_string(), "b.md".into()]));
        assert_eq!(split(&whole).1[1].text, "```\ncode\n```\n[Attached file: fake]\nx");
        // Two messages that came back together keep the words of both.
        assert_eq!(names(&format!("{whole}\n\nand this")), ("Fix this\n\nand this".into(), vec!["a.rs".to_string(), "b.md".into()]));
        assert_eq!(shown(&whole), "Fix this\n\nWith a.rs, b.md");
        assert!(whole.contains("````\n```\ncode"), "its own fence cannot end the block");
        for plain in ["plain [x] words", "see\n\n[Attached file: notes] and more", "see\n\n[Attached file: a]\nno fence"] {
            assert_eq!(split(plain), (plain.to_string(), vec![]));
        }
    }

    #[test]
    fn takes_text_and_nothing_secret_or_too_big() {
        let dir = std::env::temp_dir().join(format!("infaix-attach-{}", std::process::id()));
        let keys = dir.join("keys");
        std::fs::create_dir_all(&keys).unwrap();
        let put = |name: &str, data: &[u8]| {
            let path = dir.join(name);
            std::fs::write(&path, data).unwrap();
            path
        };
        let secret = [keys.clone()];
        assert!(matches!(read(&put("a.txt", "grüße".as_bytes()), &secret), Ok(super::Read::Text(file)) if file.text == "grüße"));
        // The engine looks at these, but the guard for folders with keys is the same.
        assert!(matches!(read(&put("a.pdf", b"%PDF-"), &secret), Ok(super::Read::Other(_, name)) if name == "a.pdf"));
        for (path, why) in [(put("keys/k.env", b"K=1"), "keys"), (put("p.bin", &[137, 80, 0, 255]), "cannot be read"), (put("big.txt", &[b'a'; 100_001]), "100 KB"), (dir.clone(), "a folder"), (dir.join("none"), "not opened")] {
            assert!(read(&path, &secret).unwrap_err().contains(why), "{path:?}");
        }
        let _ = std::fs::remove_dir_all(dir);
    }
}
