//! Files that go along with a message. You pick or drop them; their text is read here and sent with your words, so an
//! agent never gets a way to read outside the project from this.
use super::*;
use std::path::{Path, PathBuf};
use widgets::{control, tip};

const MOST_FILES: usize = 8;
/// About 25,000 tokens for one file, 60,000 for all of them.
const MOST_ONE: u64 = 100_000;
const MOST_ALL: usize = 240_000;
const MARK: &str = "\n\n[Attached file: ";

#[derive(Clone, PartialEq, Debug)]
pub(crate) struct Attached {
    pub path: PathBuf,
    pub name: String,
    pub text: String,
}

/// The file's text, or why it cannot go along.
fn read(path: &Path, secret: &[PathBuf]) -> Result<Attached, String> {
    let name = path.file_name().map(|name| name.to_string_lossy().replace([']', '\n', '\r'], " ")).unwrap_or_default();
    let real = path.canonicalize().map_err(|err| format!("{name} was not opened: {err}"))?;
    if secret.iter().filter_map(|folder| folder.canonicalize().ok()).any(|folder| real.starts_with(folder)) {
        return Err(format!("{name} is in a folder with keys or app data, so it is not sent."));
    }
    let meta = std::fs::metadata(&real).map_err(|err| format!("{name} was not opened: {err}"))?;
    if !meta.is_file() {
        return Err(format!("{name} is a folder. Pick the files in it."));
    }
    if meta.len() > MOST_ONE {
        return Err(format!("{name} has {} KB. Up to {} KB fit in a message.", meta.len() / 1000, MOST_ONE / 1000));
    }
    let data = std::fs::read(&real).map_err(|err| format!("{name} was not read: {err}"))?;
    match String::from_utf8(data) {
        Ok(text) if !text.contains('\0') => Ok(Attached { path: real, name, text }),
        _ => Err(format!("{name} is not a text file. Pictures, PDFs and Office files cannot be sent yet.")),
    }
}

/// The files as part of a message.
pub(crate) fn packed(files: &[Attached]) -> String {
    files
        .iter()
        .map(|file| {
            // Longer than any row of backticks in the text, so the text cannot end its own block.
            let longest = file.text.split(|c| c != '`').map(str::len).max().unwrap_or(0);
            let fence = "`".repeat(longest.max(2) + 1);
            format!("{MARK}{}]\n{fence}\n{}\n{fence}", file.name, file.text.trim_end())
        })
        .collect()
}

/// One packed file at the start of the text, and what comes after it.
fn unpack(text: &str) -> Option<(Attached, &str)> {
    let (name, rest) = text.strip_prefix(MARK)?.split_once("]\n")?;
    let fence = &rest[..rest.len() - rest.trim_start_matches('`').len()];
    if fence.len() < 3 || name.contains('\n') {
        return None;
    }
    let body = rest[fence.len()..].strip_prefix('\n')?;
    let end = format!("\n{fence}");
    let at = body.match_indices(&end).map(|(at, _)| at).find(|at| matches!(body[at + end.len()..].chars().next(), None | Some('\n')))?;
    Some((Attached { path: name.into(), name: name.into(), text: body[..at].into() }, &body[at + end.len()..]))
}

/// A stored message, or several in a row, without the files, and the files. Words that only look like a file stay.
pub(crate) fn split(text: &str) -> (String, Vec<Attached>) {
    let (mut words, mut files, mut rest) = (String::new(), Vec::new(), text);
    while let Some(at) = rest.find(MARK) {
        words.push_str(&rest[..at]);
        rest = &rest[at..];
        match unpack(rest) {
            Some((file, after)) => {
                files.push(file);
                rest = after;
            }
            None => {
                words.push_str(&rest[..MARK.len()]);
                rest = &rest[MARK.len()..];
            }
        }
    }
    words.push_str(rest);
    (words, files)
}

/// How a message with files reads in the conversation.
pub(crate) fn shown(text: &str) -> String {
    match split(text) {
        (_, files) if files.is_empty() => text.to_string(),
        (own, files) => format!("{own}\n\nWith {}", files.iter().map(|file| file.name.as_str()).collect::<Vec<_>>().join(", ")),
    }
}

impl Shell {
    pub(crate) fn pick_files(&mut self, cx: &mut Context<Self>) {
        let asked = cx.prompt_for_paths(gpui::PathPromptOptions { files: true, directories: false, multiple: true, prompt: Some("Attach".into()) });
        cx.spawn(async move |this, cx| {
            if let Ok(Ok(Some(paths))) = asked.await {
                let _ = this.update(cx, |shell, cx| {
                    shell.attach_files(&paths);
                    cx.notify();
                });
            }
        })
        .detach();
    }

    pub(crate) fn attach_files(&mut self, paths: &[PathBuf]) {
        let home = prefs::file().and_then(|file| file.parent().map(Path::to_path_buf));
        let user = std::env::var("USERPROFILE").or_else(|_| std::env::var("HOME")).ok().map(PathBuf::from);
        let secret: Vec<PathBuf> = home.into_iter().chain(user.into_iter().flat_map(|dir| [dir.join("InfaixCode"), dir.join("InfaixCode-release"), dir.join(".ssh")])).collect();
        let mut problems = Vec::new();
        for path in paths {
            let file = match read(path, &secret) {
                Ok(file) => file,
                Err(why) => {
                    problems.push(why);
                    continue;
                }
            };
            if self.attached.iter().any(|known| known.path == file.path) {
                continue;
            }
            if self.attached.len() >= MOST_FILES {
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
            if !self.attached.iter().any(|known| known.name == file.name && known.text.trim_end() == file.text.trim_end()) {
                self.attached.push(file);
            }
        }
    }

    pub(crate) fn attached_row(&self, t: &Theme, cx: &mut Context<Self>) -> Option<AnyElement> {
        if self.attached.is_empty() {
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
                    .child(div().max_w(px(220.)).truncate().child(file.name.clone()))
                    .child(div().text_color(t.muted).child(format!("{:.1} KB", file.text.len() as f64 / 1000.)))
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
        Some(row.into_any_element())
    }
}

#[cfg(test)]
mod tests {
    use super::{Attached, packed, read, shown, split};

    #[test]
    fn a_message_can_be_told_from_its_files() {
        let file = |name: &str, text: &str| Attached { path: name.into(), name: name.into(), text: text.into() };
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
        assert_eq!(read(&put("a.txt", "grüße".as_bytes()), &secret).unwrap().text, "grüße");
        for (path, why) in [(put("keys/k.env", b"K=1"), "keys"), (put("p.png", &[137, 80, 0, 255]), "not a text file"), (put("big.txt", &[b'a'; 100_001]), "100 KB"), (dir.clone(), "a folder"), (dir.join("none"), "not opened")] {
            assert!(read(&path, &secret).unwrap_err().contains(why), "{path:?}");
        }
        let _ = std::fs::remove_dir_all(dir);
    }
}
