//! The Marketplace page: skills and commands from GitHub, themes, snippets and agent tools in one place. Before
//! something from GitHub is installed you see where it comes from, what it adds and what it may do.
use super::*;
use panels::small;
use serde_json::Value;
use studio::{Shelf, Tag};
use widgets::{glass, toggle};

/// Built in, and part of every chat unless you switch them off: the skill and its name.
const ALWAYS: [(&str, &str, &str); 3] = [
    ("infaix-router", "Infaix skill router", "Picks the skill that fits a job, so you do not have to know them all."),
    ("using-superpowers", "Superpowers", "Plans first, tests first, and looks for the cause before it fixes a bug."),
    ("ponytail", "Ponytail", "Prefers the smallest change that solves the task."),
];

/// How GitHub is searched.
pub(crate) struct Search {
    pub kind: &'static str,
    pub language: &'static str,
    pub sort: &'static str,
    pub fresh: bool,
    pub licensed: bool,
    pub page: u32,
}

impl Default for Search {
    fn default() -> Self {
        Self { kind: "skills", language: "", sort: "stars", fresh: false, licensed: false, page: 1 }
    }
}

const KINDS: [(&str, &str); 4] = [("skills", "Skills"), ("tools", "Tool servers (MCP)"), ("extensions", "Editor extensions"), ("all", "Any repository")];
const SORTS: [(&str, &str); 3] = [("stars", "Most stars"), ("updated", "Changed last"), ("best", "Best match")];
const LANGUAGES: [(&str, &str); 11] = [("", "Any"), ("TypeScript", "TypeScript"), ("JavaScript", "JavaScript"), ("Python", "Python"), ("Rust", "Rust"), ("Go", "Go"), ("Java", "Java"), ("C#", "C#"), ("C++", "C++"), ("Shell", "Shell"), ("Lua", "Lua")];

/// What GitHub says about a repository, in one line.
fn facts(row: &Value) -> String {
    let mut all = Vec::new();
    if !s(row, "language").is_empty() {
        all.push(s(row, "language").to_string());
    }
    all.push(format!("{} stars", activity::thousands(row["stars"].as_u64().unwrap_or(0))));
    all.push(licence(row));
    if !s(row, "updated").is_empty() {
        all.push(format!("changed {}", s(row, "updated")));
    }
    if let Some(issues) = row["issues"].as_u64() {
        all.push(format!("{} open issues", activity::thousands(issues)));
    }
    all.join(", ")
}

fn s<'a>(row: &'a Value, key: &str) -> &'a str {
    row[key].as_str().unwrap_or("")
}

/// GitHub has another version than the one that is installed.
pub(crate) fn newer(pack: &Value) -> bool {
    pack["latest"].as_str().is_some_and(|latest| !latest.is_empty() && latest != s(pack, "commit"))
}

fn counts(pack: &Value) -> String {
    let count = |key: &str, one: &str| pack[key].as_array().map(Vec::len).filter(|count| *count > 0).map(|count| format!("{count} {one}{}", if count == 1 { "" } else { "s" }));
    [count("skills", "skill"), count("commands", "command")].into_iter().flatten().collect::<Vec<_>>().join(", ")
}

fn licence(row: &Value) -> String {
    match s(row, "license") {
        "" => "no licence".into(),
        "NOASSERTION" => "its own licence terms".into(),
        name => format!("licence {name}"),
    }
}

impl Shell {
    pub(crate) fn market_view(&self, t: &Theme, cx: &mut Context<Self>) -> AnyElement {
        div()
            .flex_1()
            .h_full()
            .min_w_0()
            .flex()
            .justify_center()
            .child(
                div()
                    .w_full()
                    .max_w(px(1080.))
                    .h_full()
                    .px(px(20.))
                    .pt(px(22.))
                    .flex()
                    .flex_col()
                    .child(
                        div()
                            .px(px(12.))
                            .flex()
                            .flex_col()
                            .gap(px(4.))
                            .child(div().id("market-title").role(gpui::Role::Heading).font_family(DISPLAY).text_size(px(24.)).font_weight(FontWeight::SEMIBOLD).child("Marketplace"))
                            .child(div().text_color(t.muted).child("Skills, commands, themes and tools. The command line app uses the same ones.")),
                    )
                    .child(div().flex_1().min_h_0().child(self.extensions_view(t, cx))),
            )
            .into_any_element()
    }

    /// The skills that go with every message.
    pub(crate) fn always_rows(&self, t: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let mut rows = glass(t).w_full().p(px(14.)).flex().flex_col().gap(px(10.)).child(
            div()
                .child(div().font_weight(FontWeight::SEMIBOLD).child("Always on"))
                .child(div().text_size(px(12.)).text_color(t.muted).child("Built in. They add about 3,000 tokens to every message. A model with room for less than 32k tokens gets none of them.")),
        );
        for (id, name, about) in ALWAYS {
            let on = self.studio.always.iter().any(|known| known == id);
            rows = rows.child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(12.))
                    .child(div().flex_1().min_w_0().child(div().text_size(px(13.)).child(name)).child(div().text_size(px(12.)).text_color(t.muted).child(about)))
                    .child(toggle(t, SharedString::from(format!("always-{id}")), format!("{name} in every chat"), on).on_click(cx.listener(move |this, _, _, cx| {
                        this.set_always(id, !on);
                        cx.notify();
                    }))),
            );
        }
        rows.into_any_element()
    }

    pub(crate) fn repo_filters(&self, t: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let search = &self.studio.repos;
        let row = |name: &'static str| div().id(name).role(gpui::Role::Group).aria_label(name).flex().flex_wrap().items_center().gap(px(2.)).text_size(px(12.)).child(div().w(px(70.)).flex_none().text_color(t.muted).child(name));
        let pick = |what: &'static str, value: &'static str, name: &'static str, on: bool, set: fn(&mut Search, &'static str)| {
            widgets::radio(t, SharedString::from(format!("{what}-{value}")), name, on).px(px(5.)).py(px(2.)).text_size(px(12.)).on_click(cx.listener(move |this: &mut Self, _, _, cx| {
                set(&mut this.studio.repos, value);
                this.studio.repos.page = 1;
                this.load_shelf(cx);
                cx.notify();
            }))
        };
        let flip = |id: &'static str, name: &'static str, on: bool, set: fn(&mut Search)| {
            let press = cx.listener(move |this: &mut Self, _: &gpui::ClickEvent, _, cx| {
                set(&mut this.studio.repos);
                this.studio.repos.page = 1;
                this.load_shelf(cx);
                cx.notify();
            });
            div().pl(px(8.)).flex().items_center().gap(px(6.)).child(widgets::checkbox(t, id, name, on).on_click(press)).child(name)
        };
        div()
            .flex()
            .flex_col()
            .gap(px(2.))
            .child(row("Find").children(KINDS.map(|(value, name)| pick("kind", value, name, search.kind == value, |search, value| search.kind = value))))
            .child(row("Language").children(LANGUAGES.map(|(value, name)| pick("repo-lang", value, name, search.language == value, |search, value| search.language = value))))
            .child(
                row("Order")
                    .children(SORTS.map(|(value, name)| pick("sort", value, name, search.sort == value, |search, value| search.sort = value)))
                    .child(flip("repo-fresh", "Changed in the last year", search.fresh, |search| search.fresh = !search.fresh))
                    .child(flip("repo-licensed", "Has a licence", search.licensed, |search| search.licensed = !search.licensed)),
            )
            .into_any_element()
    }

    /// Which page this is, and the ones before and after.
    pub(crate) fn repo_pages(&self, t: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let Some(found) = &self.studio.ext_found else { return div().into_any_element() };
        let (page, total, more) = (self.studio.repos.page.max(1), found["total"].as_u64().unwrap_or(0), found["more"].as_bool() == Some(true));
        let go = |id: &'static str, text: &'static str, to: u32| {
            small(t, id, text).on_click(cx.listener(move |this: &mut Self, _, _, cx| {
                this.studio.repos.page = to;
                this.load_shelf(cx);
                cx.notify();
            }))
        };
        div()
            .w_full()
            .flex()
            .items_center()
            .gap(px(10.))
            .py(px(6.))
            .text_size(px(12.))
            .text_color(t.muted)
            .when(page > 1, |el| el.child(go("repos-back", "Previous", page - 1)))
            .child(format!("Page {page}, {} found{}", activity::thousands(total), if total >= 1000 { " or more" } else { "" }))
            .when(more, |el| el.child(go("repos-next", "Next", page + 1)))
            .into_any_element()
    }

    /// A repository in the search results.
    pub(crate) fn repo_card(&self, t: &Theme, row: &Value, cx: &mut Context<Self>) -> gpui::Div {
        let id = s(row, "id").to_string();
        let there = self.studio.packs.iter().flatten().any(|pack| s(pack, "id").eq_ignore_ascii_case(&id));
        let (look, page) = (id.clone(), format!("https://github.com/{id}"));
        glass(t)
            .p(px(14.))
            .flex()
            .flex_col()
            .gap(px(4.))
            .child(div().truncate().font_weight(FontWeight::SEMIBOLD).child(id.clone()))
            .child(div().text_size(px(12.)).text_color(t.muted).flex_none().line_clamp(2).text_ellipsis().child(s(row, "about").to_string()))
            .child(div().text_size(px(12.)).text_color(t.muted).child(facts(row)))
            .child(
                div()
                    .pt(px(4.))
                    .flex()
                    .gap(px(6.))
                    .child(small(t, SharedString::from(format!("look-{id}")), if there { "Installed. Look again" } else { "Look at it" }).on_click(cx.listener(move |this, _, _, cx| {
                        this.look_at_repo(look.clone());
                        cx.notify();
                    })))
                    .child(small(t, SharedString::from(format!("page-{id}")), "GitHub page").on_click(move |_, _, cx| cx.open_url(&page))),
            )
    }

    /// Something from GitHub that is installed.
    pub(crate) fn pack_card(&self, t: &Theme, pack: &Value, cx: &mut Context<Self>) -> gpui::Div {
        let id = s(pack, "id").to_string();
        let on = pack["enabled"].as_bool() != Some(false);
        let busy = self.studio.ext_busy.as_deref() == Some(&id);
        let fresh = newer(pack);
        let (flip, gone, look) = (id.clone(), id.clone(), id.clone());
        let version: String = s(pack, "commit").chars().take(7).collect();
        glass(t)
            .p(px(14.))
            .flex()
            .flex_col()
            .gap(px(4.))
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(8.))
                    .child(div().flex_1().min_w_0().truncate().font_weight(FontWeight::SEMIBOLD).child(id.clone()))
                    .child(toggle(t, SharedString::from(format!("pack-on-{id}")), format!("Use {id}"), on).on_click(cx.listener(move |this, _, _, cx| {
                        this.pack("enable", &flip, json!({ "id": flip, "enabled": !on }), if on { "Switched off" } else { "Switched on" });
                        cx.notify();
                    }))),
            )
            .child(div().text_size(px(12.)).text_color(t.muted).child(format!("{} from GitHub, {}, version {version}", counts(pack), licence(pack))))
            .when(fresh, |el| el.child(div().text_size(px(12.)).text_color(t.accent).child("A newer version is on GitHub")))
            .child(
                div()
                    .pt(px(4.))
                    .flex()
                    .gap(px(6.))
                    .when(fresh, |el| {
                        el.child(small(t, SharedString::from(format!("pack-new-{id}")), "Update").text_color(t.accent).on_click(cx.listener(move |this, _, _, cx| {
                            this.look_at_repo(look.clone());
                            cx.notify();
                        })))
                    })
                    .child(small(t, SharedString::from(format!("pack-rm-{id}")), if busy { "Working" } else { "Uninstall" }).text_color(t.danger).on_click(cx.listener(move |this, _, _, cx| {
                        if this.studio.ext_busy.is_none() {
                            this.pack("remove", &gone, json!({ "id": gone }), "Uninstalled");
                        }
                        cx.notify();
                    }))),
            )
    }

    /// What a repository would add, with the button that installs exactly that.
    pub(crate) fn look_sheet(&self, t: &Theme, cx: &mut Context<Self>) -> Option<AnyElement> {
        let (repo, answer) = self.studio.look.as_ref()?;
        let heading = |text: &'static str| div().pt(px(6.)).text_size(px(12.)).font_weight(FontWeight::SEMIBOLD).text_color(t.muted).child(text);
        let line = |text: String| div().text_size(px(13.)).child(text);
        let close = |id: &'static str, text: &'static str, cx: &mut Context<Self>| {
            ghost(t, id, text).on_click(cx.listener(|this, _, _, cx| {
                this.studio.look = None;
                cx.notify();
            }))
        };
        let mut sheet = div().id("look").role(gpui::Role::Dialog).aria_label(format!("What is in {repo}")).w(px(560.)).max_h(px(620.)).p(px(18.)).gap(px(8.));
        let buttons = div().pt(px(8.)).flex().flex_none().justify_end().gap(px(8.));
        match answer {
            None => sheet = sheet.child(line(format!("Reading {repo} on GitHub"))).child(widgets::skeleton(t, 5)).child(buttons.child(close("look-cancel", "Cancel", cx))),
            Some(Err(why)) => {
                let again = repo.clone();
                sheet = sheet.child(div().font_family(DISPLAY).text_size(px(18.)).font_weight(FontWeight::SEMIBOLD).child(repo.clone())).child(div().text_color(t.danger).child(why.clone())).child(
                    buttons.child(close("look-cancel", "Close", cx)).child(primary(t, "look-again", "Try again", true).on_click(cx.listener(move |this, _, _, cx| {
                        this.look_at_repo(again.clone());
                        cx.notify();
                    }))),
                );
            }
            Some(Ok(info)) => {
                let id = s(info, "id").to_string();
                let works = info["works"].as_bool() == Some(true);
                let there = info["installed"].as_bool() == Some(true);
                let busy = self.studio.ext_busy.as_deref() == Some(&id);
                let texts = |key: &str| info[key].as_array().into_iter().flatten().filter_map(Value::as_str).map(str::to_string).collect::<Vec<_>>();
                let unused = texts("unused");
                let compatible = match (works, unused.is_empty()) {
                    (false, true) => "InfaixCode cannot install it: it has no skills or commands. Follow its own instructions if you want it.".to_string(),
                    (false, false) => format!("InfaixCode cannot install it: it has no skills or commands. It has {}. Follow its own instructions if you want it.", unused.join(", ")),
                    (true, true) => "Everything in it works here.".into(),
                    (true, false) => format!("Its skills and commands work here. Left out: {}.", unused.join(", ")),
                };
                let mut list = div().id("look-list").flex_1().min_h(px(60.)).overflow_y_scroll().flex().flex_col().gap(px(5.));
                for skill in info["skills"].as_array().into_iter().flatten() {
                    list = list.child(div().text_size(px(12.)).child(div().font_family(MONO).child(s(skill, "name").to_string())).child(div().text_color(t.muted).truncate().child(s(skill, "about").to_string())));
                }
                for command in texts("commands") {
                    list = list.child(div().text_size(px(12.)).font_family(MONO).child(format!("/{}:{command}", id.split('/').next_back().unwrap_or("").to_lowercase())));
                }
                let commit = s(info, "commit").to_string();
                let version: String = commit.chars().take(7).collect();
                sheet = sheet
                    .child(div().font_family(DISPLAY).text_size(px(18.)).font_weight(FontWeight::SEMIBOLD).child(id.clone()))
                    .when(!s(info, "about").is_empty(), |el| el.child(div().text_size(px(13.)).text_color(t.muted).flex_none().line_clamp(2).text_ellipsis().child(s(info, "about").to_string())))
                    .child(heading("Where it comes from"))
                    .child(line(format!("github.com/{id}{}", if version.is_empty() { String::new() } else { format!(", version {version}") })))
                    .child(line(facts(info)))
                    .when(info["archived"].as_bool() == Some(true), |el| el.child(div().text_size(px(13.)).text_color(t.danger).child("Its owner has stopped working on it.")))
                    .child(heading("Works here"))
                    .child(line(compatible))
                    .child(heading("What it may do"))
                    .children(texts("permissions").into_iter().map(line))
                    .when(works, |el| el.child(heading("What is in it")).child(list))
                    .when(!works && !s(info, "readme").is_empty(), |el| el.child(heading("What it says about itself")).child(div().id("look-readme").flex_1().min_h(px(120.)).overflow_y_scroll().text_size(px(13.)).child(self.blocks(t, u64::MAX - 1, &markdown::parse(s(info, "readme")), cx))))
                    .child(buttons.child(close("look-cancel", "Cancel", cx)).child(primary(t, "look-install", if busy { "Installing" } else if there { "Install this version" } else { "Install" }, works && !busy).on_click(cx.listener(move |this, _, _, cx| {
                        if works && this.studio.ext_busy.is_none() {
                            this.pack("install", &id, json!({ "id": id, "commit": commit }), "Installed. Type / to use what it added");
                        }
                        cx.notify();
                    }))));
            }
        }
        Some(self.backdrop(t, sheet, cx))
    }

    pub(crate) fn check_packs(&mut self) {
        if !std::mem::replace(&mut self.studio.checking, true) {
            self.ide_post("packs/check", json!({}), Tag::PacksChecked);
        }
    }

    pub(crate) fn show_market(&mut self, shelf: Shelf, cx: &mut Context<Self>) {
        self.studio.shelf = shelf;
        self.set_tab(Tab::Market);
        self.load_installed();
        self.load_shelf(cx);
    }
}

#[cfg(test)]
mod tests {
    use super::{counts, licence, newer};
    use serde_json::json;

    #[test]
    fn says_what_a_pack_has_and_whether_it_is_old() {
        let pack = json!({ "commit": "a", "latest": "b", "skills": [{}, {}], "commands": ["x"], "license": "NOASSERTION" });
        assert_eq!((counts(&pack), newer(&pack), licence(&pack)), ("2 skills, 1 command".into(), true, "its own licence terms".into()));
        assert!(!newer(&json!({ "commit": "a" })) && !newer(&json!({ "commit": "a", "latest": "a" })));
    }
}
