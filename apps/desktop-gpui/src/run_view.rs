//! What a file can do besides being edited: run, build or be looked at. And the page that says which languages are known.
use super::*;
use studio::{Tag, s};
use widgets::tag;

/// How a file is shown when it is not code to read.
#[derive(Clone, Copy, PartialEq, Debug)]
pub(crate) enum Look {
    /// Here, formatted.
    Page,
    /// By your web browser.
    Browser,
}

pub(crate) fn look_of(path: &str) -> Option<Look> {
    match path.rsplit('.').next().unwrap_or("").to_ascii_lowercase().as_str() {
        "md" | "markdown" => Some(Look::Page),
        "html" | "htm" | "svg" | "pdf" => Some(Look::Browser),
        _ => None,
    }
}

/// What running this kind of file needs.
pub(crate) struct Tool {
    pub needs: String,
    pub installed: bool,
    pub get: String,
}

fn ending(path: &str) -> String {
    match path.rsplit('.').next().unwrap_or("").to_ascii_lowercase().as_str() {
        "mjs" | "cjs" => "js".into(),
        "mts" => "ts".into(),
        "cc" | "cxx" => "cpp".into(),
        "f95" | "f03" | "f08" => "f90".into(),
        other => other.to_string(),
    }
}

impl Shell {
    pub(crate) fn load_languages(&mut self) {
        self.ide_get("languages", &[], Tag::Languages);
    }

    fn tool_for(&self, path: &str) -> Option<Tool> {
        let end = ending(path);
        let row = self.studio.tools.as_ref()?.iter().find(|row| s(row, "file") == end)?;
        Some(Tool { needs: s(row, "needs").into(), installed: row["installed"].as_bool() == Some(true), get: s(row, "get").into() })
    }

    /// Run and Preview, beside the tabs, for the file that is open.
    pub(crate) fn file_buttons(&self, t: &Theme, cx: &mut Context<Self>) -> gpui::Div {
        let path = self.editor_path(cx);
        let small = |id: &'static str, text: String| ghost(t, id, text).flex_none().px(px(8.)).py(px(3.)).text_size(px(12.));
        let name = path.rsplit('/').next().unwrap_or("").to_string();
        let runs = self.studio.tasks.iter().find(|task| !name.is_empty() && task.kind != "other" && task.name.ends_with(&name) && (task.name.starts_with("Run ") || task.name.starts_with("Make ")));
        div()
            .flex()
            .flex_none()
            .gap(px(6.))
            .children(runs.map(|task| {
                let command = task.command.clone();
                let hint = if task.missing.is_empty() { format!("{}: {}", task.name, task.command) } else { task.missing.clone() };
                small("run-file", if task.name.starts_with("Make") { "Make PDF".into() } else { "Run".into() }).when(!task.missing.is_empty(), |el| el.text_color(t.muted)).tooltip(tip(t, hint)).on_click(cx.listener(move |this, _, window, cx| {
                    if let Some(editor) = this.editor().cloned() && editor.read(cx).dirty() {
                        this.save(&editor, false, cx);
                    }
                    this.run_command(command.clone(), window, cx);
                    cx.notify();
                }))
            }))
            .children(look_of(&path).map(|look| {
                let on = self.studio.preview && look == Look::Page;
                small("preview-file", if on { "Edit".into() } else { "Preview".into() }).tooltip(tip(t, if look == Look::Page { "Shows it formatted" } else { "Opens the saved file in your web browser" })).on_click(cx.listener(move |this, _, _, cx| {
                    match look {
                        Look::Page => this.studio.preview = !this.studio.preview,
                        Look::Browser => this.open_in_browser(cx),
                    }
                    cx.notify();
                }))
            }))
    }

    fn open_in_browser(&mut self, cx: &mut Context<Self>) {
        // A page can bring scripts of its own.
        if self.trusted != Some(true) {
            return self.toast("Trust this folder first. A web page can run scripts in your browser.", Tone::Info);
        }
        if let Some(editor) = self.editor().cloned() && editor.read(cx).dirty() {
            self.save(&editor, false, cx);
        }
        let file = std::path::Path::new(&self.project_root).join(self.editor_path(cx));
        let Ok(real) = file.canonicalize() else { return self.toast("Save the file first.", Tone::Info) };
        let text = real.to_string_lossy().trim_start_matches(r"\\?\").replace('\\', "/");
        let address: String = text.split('/').map(studio::part).collect::<Vec<_>>().join("/").replacen("%3A", ":", 1);
        cx.open_url(&format!("file://{}{address}", if address.starts_with('/') { "" } else { "/" }));
    }

    /// The open Markdown file, formatted.
    pub(crate) fn page_view(&self, t: &Theme, text: &str, cx: &mut Context<Self>) -> AnyElement {
        div().id("page").flex_1().min_h_0().overflow_y_scroll().p(px(28.)).child(div().max_w(px(780.)).child(self.blocks(t, u64::MAX, &markdown::parse(text), cx))).into_any_element()
    }

    pub(crate) fn languages_section(&self, t: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let path = self.editor_path(cx);
        let open = syntax::lang_of(&path).name;
        let head = |text: &'static str| div().pt(px(20.)).pb(px(4.)).font_weight(FontWeight::SEMIBOLD).child(text);
        let quiet = |text: String| div().text_size(px(12.)).text_color(t.muted).child(text);
        let mut body = div().flex().flex_col().when(!path.is_empty(), |el| {
            let words = match (open, self.tool_for(&path)) {
                ("Plain text", _) => "InfaixCode does not know this kind of file. You can edit it, without colours. Below is how to add a language.".to_string(),
                (_, None) => "It has colours. InfaixCode cannot run or build it by itself: use the terminal, or your project's own scripts.".into(),
                (_, Some(tool)) if tool.installed => format!("It has colours, and Run starts it with {}, which is installed.", tool.needs),
                (_, Some(tool)) => format!("It has colours. To run it you need {}, which is not installed. {}", tool.needs, tool.get),
            };
            el.child(head("The open file")).child(self.setting_row(t, &format!("{}, {open}", path.rsplit('/').next().unwrap_or("")), &words, div()))
        });
        body = body.child(head("What each language can do")).child(quiet("Colours always work. Running needs the language's own program on this computer: InfaixCode brings none. Building a whole project uses its own files, such as package.json or Cargo.toml.".into())).child(
            div().py(px(8.)).flex().child(ghost(t, "languages-again", "Look again").tooltip(tip(t, "After you installed something. A new program may need a restart of the engine")).on_click(cx.listener(|this, _, _, cx| {
                this.load_languages();
                cx.notify();
            }))),
        );
        let full = syntax::FULL.iter().map(|(name, end)| (*name, vec![*end], true, false));
        let rest = languages::all().map(|language| (language.name, language.files.to_vec(), false, language.own));
        let mut rows: Vec<_> = full.chain(rest).collect();
        rows.sort_by_key(|(name, _, _, own)| (!own, name.to_lowercase()));
        for (name, files, full, own) in rows {
            let tool = files.iter().find_map(|end| self.tool_for(&format!("x.{end}")));
            let run = match &tool {
                None => div().text_color(t.muted).child("No run button"),
                Some(tool) if tool.installed => div().text_color(t.ok).child(format!("Runs with {}", tool.needs)),
                Some(tool) => div().text_color(t.muted).child(format!("Needs {}", tool.needs)),
            };
            let get = tool.filter(|tool| !tool.installed).map(|tool| tool.get).unwrap_or_default();
            body = body.child(
                div()
                    .py(px(6.))
                    .border_b_1()
                    .border_color(alpha(t.line, 0.5))
                    .flex()
                    .items_center()
                    .gap(px(12.))
                    .text_size(px(13.))
                    .child(div().w(px(130.)).flex_none().child(name))
                    .child(div().flex_1().min_w_0().truncate().text_size(px(12.)).text_color(t.muted).child(if get.is_empty() { files.iter().map(|file| if file.contains('.') || file.ends_with("file") { file.to_string() } else { format!(".{file}") }).collect::<Vec<_>>().join(" ") } else { get }))
                    .when(full, |el| el.child(tag(t, "Full grammar", t.accent)))
                    .when(own, |el| el.child(tag(t, "Yours", t.accent)))
                    .child(run.flex_none().w(px(140.)).text_size(px(12.))),
            );
        }
        body.child(head("Add a language"))
            .child(quiet("Put a file such as wren.json into the languages folder and restart InfaixCode. It gives colours; run it from the terminal.".into()))
            .child(div().my(px(8.)).p(px(12.)).rounded(px(widgets::R_CARD)).bg(t.code).border_1().border_color(t.line).font_family(MONO).text_size(px(12.)).child(r#"{ "name": "Wren", "files": ["wren"], "line": ["//"], "block": [["/*", "*/"]], "words": "class var return" }"#))
            .child(div().flex().child(ghost(t, "languages-folder", "Open the languages folder").on_click(cx.listener(|this, _, _, cx| {
                match languages::folder().map(|dir| std::fs::create_dir_all(&dir).map(|_| dir)) {
                    Some(Ok(dir)) => cx.reveal_path(&dir),
                    _ => this.toast("The languages folder could not be made.", Tone::Danger),
                }
                cx.notify();
            }))))
            .into_any_element()
    }
}

#[cfg(test)]
mod tests {
    use super::{Look, ending, look_of};

    #[test]
    fn knows_what_can_be_looked_at() {
        assert_eq!((look_of("README.MD"), look_of("a/index.html"), look_of("a.rs")), (Some(Look::Page), Some(Look::Browser), None));
        assert_eq!((ending("a.mjs"), ending("a.CXX"), ending("a.lua")), ("js".into(), "cpp".into(), "lua".into()));
    }
}
