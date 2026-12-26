//! Map: every file is a dot, every import a line, like the graph view people know from Obsidian.
use super::*;
use crate::graph::{Forces, Layout, spiral};
use crate::studio::{Tag, s};
use serde::{Deserialize, Serialize};
use widgets::{control, step_button, toggle};

const SIDE: f32 = 280.;
const ZOOM: (f32, f32) = (0.04, 6.);
/// Lines per drawing call. The graphics library counts corners in 16 bits.
const BATCH: usize = 4000;
const LABELS: usize = 250;

#[derive(Clone, Serialize, Deserialize, PartialEq, Debug)]
#[serde(default)]
pub struct MapPrefs {
    pub packages: bool,
    pub documents: bool,
    pub alone: bool,
    pub folders: bool,
    pub arrows: bool,
    pub fade: f32,
    pub dot: f32,
    pub line: f32,
    pub center: f32,
    pub repel: f32,
    pub pull: f32,
    pub distance: f32,
}

impl Default for MapPrefs {
    fn default() -> Self {
        Self { packages: false, documents: false, alone: true, folders: false, arrows: false, fade: 0.65, dot: 1., line: 1., center: 0.5, repel: 10., pull: 1., distance: 90. }
    }
}

impl MapPrefs {
    fn forces(&self) -> Forces {
        Forces { center: self.center * 0.12, repel: self.repel * 32., pull: self.pull, distance: self.distance }
    }

    fn number(&mut self, key: &str) -> &mut f32 {
        match key {
            "fade" => &mut self.fade,
            "dot" => &mut self.dot,
            "line" => &mut self.line,
            "center" => &mut self.center,
            "repel" => &mut self.repel,
            "pull" => &mut self.pull,
            _ => &mut self.distance,
        }
    }
}

/// Name, words, smallest, largest.
type Slider = (&'static str, &'static str, f32, f32);
const DISPLAY_SLIDERS: [Slider; 3] = [("fade", "Show more names", 0., 1.), ("dot", "Dot size", 0.3, 3.), ("line", "Line width", 0.3, 4.)];
const FORCE_SLIDERS: [Slider; 4] = [("center", "Pull to the middle", 0., 1.), ("repel", "Push apart", 0., 20.), ("pull", "Pull of a link", 0., 1.), ("distance", "Length of a link", 20., 400.)];

enum Hold {
    /// The empty space is being moved.
    Space,
    Dot(usize),
    Slider(Slider),
}

pub(crate) struct Map {
    root: String,
    files: Vec<(String, u64)>,
    packages: Vec<String>,
    /// From, to. Numbers past the files are packages.
    links: Vec<(u32, u32)>,
    note: String,
    pub loading: bool,
    pub ready: bool,
    /// What each dot stands for.
    shown: Vec<usize>,
    near: Vec<Vec<u32>>,
    layout: Layout,
    pan: (f32, f32),
    zoom: f32,
    /// Keeps everything in view until you move the map yourself.
    follow: bool,
    hover: Option<usize>,
    pub picked: Option<usize>,
    /// Only this one and what is near it, this many links away.
    around: Option<(usize, usize)>,
    hold: Option<Hold>,
    from: (f32, f32),
    moved: bool,
    space: (f32, f32, f32, f32),
    tracks: HashMap<&'static str, (f32, f32)>,
    pub cog: bool,
    pub query: Entity<TextInput>,
    pub focus: gpui::FocusHandle,
    /// A file to show as soon as the map is there.
    wanted: Option<String>,
    last: Instant,
}

/// What is painted this frame, in window coordinates.
#[derive(Default)]
struct Scene {
    lines: Vec<(f32, f32, f32, f32)>,
    strong: Vec<(f32, f32, f32, f32, f32)>,
    dots: Vec<(f32, f32, f32, gpui::Rgba)>,
    names: Vec<(String, f32, f32, f32)>,
    ring: Option<(f32, f32, f32)>,
}

fn leaf(path: &str) -> &str {
    path.rsplit('/').next().unwrap_or(path)
}

/// The name on the map. A name that every package has gets the package in front.
fn title(path: &str) -> String {
    let name = leaf(path);
    let plain = matches!(name.split('.').next(), Some("index" | "main" | "mod" | "lib" | "__init__" | "README" | "package"));
    let home = path.rsplit('/').skip(1).find(|part| !matches!(*part, "src" | "lib" | "app"));
    match home {
        Some(home) if plain => format!("{home}/{name}"),
        _ => name.to_string(),
    }
}

fn is_document(path: &str) -> bool {
    path.ends_with(".md") || path.ends_with(".mdx")
}

fn folder(path: &str) -> &str {
    let mut parts = path.match_indices('/').map(|(at, _)| at);
    // Two levels, so "apps/engine" and "apps/gate" get their own colours.
    let first = parts.next();
    parts.next().or(first).map(|at| &path[..at]).unwrap_or("")
}

impl Map {
    pub fn new(cx: &mut Context<Shell>) -> Self {
        let query = cx.new(|cx| TextInput::new("Search files", cx));
        cx.observe(&query, |this: &mut Shell, _, cx| {
            let text = this.map.query.read(cx).text().trim().to_lowercase();
            this.arrange_map(&text);
            cx.notify();
        })
        .detach();
        Self {
            root: String::new(),
            files: Vec::new(),
            packages: Vec::new(),
            links: Vec::new(),
            note: String::new(),
            loading: false,
            ready: false,
            shown: Vec::new(),
            near: Vec::new(),
            layout: Layout::default(),
            pan: (0., 0.),
            zoom: 1.,
            follow: true,
            hover: None,
            picked: None,
            around: None,
            hold: None,
            from: (0., 0.),
            moved: false,
            space: (0., 0., 0., 0.),
            tracks: HashMap::new(),
            cog: false,
            query,
            focus: cx.focus_handle(),
            wanted: None,
            last: Instant::now(),
        }
    }

    fn name(&self, id: usize) -> &str {
        match self.files.get(id) {
            Some((path, _)) => path,
            None => self.packages.get(id - self.files.len()).map_or("", String::as_str),
        }
    }

    fn dot_of(&self, id: usize) -> Option<usize> {
        self.shown.iter().position(|other| *other == id)
    }

    /// Files a file refers to, and files that refer to it.
    fn both_ways(&self, id: usize) -> (Vec<usize>, Vec<usize>) {
        let to = self.links.iter().filter(|(from, _)| *from as usize == id).map(|(_, to)| *to as usize).collect();
        let from = self.links.iter().filter(|(_, to)| *to as usize == id).map(|(from, _)| *from as usize).collect();
        (to, from)
    }

    fn busiest(&self) -> Vec<(usize, usize)> {
        let mut counts = vec![0usize; self.files.len()];
        for (_, to) in &self.links {
            if let Some(count) = counts.get_mut(*to as usize) {
                *count += 1;
            }
        }
        let mut all: Vec<(usize, usize)> = counts.into_iter().enumerate().filter(|(_, count)| *count > 0).collect();
        all.sort_by_key(|(id, count)| (std::cmp::Reverse(*count), *id));
        all
    }

    /// Which files and packages are drawn.
    fn choose(&self, prefs: &MapPrefs, query: &str) -> Vec<usize> {
        let count = self.files.len() + self.packages.len();
        // A folder of notes has only documents, so there they always show.
        let notes = self.files.iter().all(|(path, _)| is_document(path));
        let allowed = |id: usize| match self.files.get(id) {
            Some((path, _)) => prefs.documents || notes || !is_document(path),
            None => prefs.packages,
        };
        let mut on: Vec<bool> = (0..count).map(allowed).collect();
        if let Some((middle, depth)) = self.around {
            let mut ring = HashSet::from([middle]);
            for _ in 0..depth {
                let more: Vec<usize> = self.links.iter().map(|(a, b)| (*a as usize, *b as usize)).filter(|(a, b)| on[*a] && on[*b]).flat_map(|(a, b)| [ring.contains(&a).then_some(b), ring.contains(&b).then_some(a)]).flatten().collect();
                ring.extend(more);
            }
            for (id, on) in on.iter_mut().enumerate() {
                *on = id == middle || (*on && ring.contains(&id));
            }
        } else if !query.is_empty() {
            for (id, on) in on.iter_mut().enumerate() {
                *on &= models_view::matches(self.name(id), query);
            }
        }
        if !prefs.alone && self.around.is_none() {
            let mut linked = vec![false; count];
            for (a, b) in self.links.iter().map(|(a, b)| (*a as usize, *b as usize)).filter(|(a, b)| on[*a] && on[*b]) {
                (linked[a], linked[b]) = (true, true);
            }
            on.iter_mut().zip(linked).for_each(|(on, linked)| *on &= linked);
        }
        on.into_iter().enumerate().filter_map(|(id, on)| on.then_some(id)).collect()
    }

    fn on_screen(&self, dot: usize) -> (f32, f32) {
        let (l, t, w, h) = self.space;
        let dot = self.layout.dots[dot];
        (l + w / 2. + (dot.x + self.pan.0) * self.zoom, t + h / 2. + (dot.y + self.pan.1) * self.zoom)
    }

    fn on_map(&self, at: (f32, f32)) -> (f32, f32) {
        let (l, t, w, h) = self.space;
        ((at.0 - l - w / 2.) / self.zoom - self.pan.0, (at.1 - t - h / 2.) / self.zoom - self.pan.1)
    }

    /// Dots shrink more slowly than the map, so a far view still shows them.
    fn radius(&self, dot: usize, prefs: &MapPrefs) -> f32 {
        let links = self.layout.dots[dot].links as f32;
        ((3. + links.sqrt() * 1.5).min(20.) * prefs.dot * self.zoom.sqrt()).max(1.5)
    }

    fn under(&self, at: (f32, f32), prefs: &MapPrefs) -> Option<usize> {
        let far = |dot: usize| {
            let (x, y) = self.on_screen(dot);
            (x - at.0).hypot(y - at.1) - self.radius(dot, prefs)
        };
        (0..self.shown.len()).map(|dot| (dot, far(dot))).filter(|(_, far)| *far < 5.).min_by(|a, b| a.1.total_cmp(&b.1)).map(|(dot, _)| dot)
    }

    fn zoom_by(&mut self, by: f32, at: (f32, f32)) {
        let before = self.on_map(at);
        self.zoom = (self.zoom * by).clamp(ZOOM.0, ZOOM.1);
        let after = self.on_map(at);
        // The spot under the pointer stays under the pointer.
        self.pan = (self.pan.0 + after.0 - before.0, self.pan.1 + after.1 - before.1);
        self.follow = false;
    }

    fn middle(&self) -> (f32, f32) {
        let (l, t, w, h) = self.space;
        (l + w / 2., t + h / 2.)
    }

    fn fit(&mut self, part: f32) -> bool {
        let Some((l, t, r, b)) = self.layout.edges() else { return false };
        if self.space.2 < 1. {
            return true;
        }
        let zoom = (self.space.2 / (r - l + 80.)).min(self.space.3 / (b - t + 80.)).clamp(ZOOM.0, 1.6);
        let pan = (-(l + r) / 2., -(t + b) / 2.);
        let still = (zoom / self.zoom - 1.).abs() < 0.002 && ((pan.0 - self.pan.0).abs() + (pan.1 - self.pan.1).abs()) * zoom < 0.5;
        self.zoom += (zoom - self.zoom) * part;
        self.pan = (lerp(self.pan.0, pan.0, part), lerp(self.pan.1, pan.1, part));
        !still
    }

    fn scene(&self, t: &Theme, prefs: &MapPrefs, colours: &HashMap<String, gpui::Rgba>) -> Scene {
        let mut scene = Scene::default();
        let (l, top, w, h) = self.space;
        let focus = self.hover.or_else(|| self.picked.and_then(|id| self.dot_of(id)));
        let near: HashSet<usize> = focus.iter().flat_map(|dot| self.near[*dot].iter().map(|other| *other as usize)).collect();
        let spots: Vec<(f32, f32)> = (0..self.shown.len()).map(|dot| self.on_screen(dot)).collect();
        for (from, to) in &self.layout.links {
            let (from, to) = (*from as usize, *to as usize);
            let (a, b) = (spots[from], spots[to]);
            if (a.0 < l && b.0 < l) || (a.0 > l + w && b.0 > l + w) || (a.1 < top && b.1 < top) || (a.1 > top + h && b.1 > top + h) {
                continue;
            }
            if focus == Some(from) || focus == Some(to) {
                scene.strong.push((a.0, a.1, b.0, b.1, self.radius(to, prefs)));
            } else {
                scene.lines.push((a.0, a.1, b.0, b.1));
            }
        }
        // Small ones first, so the busy files lie on top.
        let mut order: Vec<usize> = (0..self.shown.len()).filter(|dot| spots[*dot].0 > l - 30. && spots[*dot].0 < l + w + 30. && spots[*dot].1 > top - 30. && spots[*dot].1 < top + h + 30.).collect();
        order.sort_by_key(|dot| self.layout.dots[*dot].links);
        for dot in &order {
            let (x, y) = spots[*dot];
            let id = self.shown[*dot];
            let base = match self.files.get(id) {
                None => t.ok,
                Some((path, _)) => colours.get(folder(path)).copied().unwrap_or(t.muted),
            };
            let color = match focus {
                Some(focus) if focus == *dot => t.accent,
                Some(_) if !near.contains(dot) => alpha(base, 0.22),
                _ => base,
            };
            scene.dots.push((x, y, self.radius(*dot, prefs), color));
        }
        if let Some(dot) = focus {
            scene.ring = Some((spots[dot].0, spots[dot].1, self.radius(dot, prefs) + 4.));
        }
        // Names: the busiest first. One that would lie on another waits until you zoom in.
        let least = lerp(12., 2., prefs.fade);
        let mut taken: Vec<(f32, f32, f32)> = Vec::new();
        let named = focus.into_iter().chain(order.iter().rev().copied().filter(|dot| near.contains(dot))).chain(order.iter().rev().copied().filter(|dot| focus.is_none() && !near.contains(dot)));
        for dot in named {
            let r = self.radius(dot, prefs);
            let part = if focus == Some(dot) || near.contains(&dot) { 1. } else { ((r - least) / 2.).clamp(0., 1.) };
            if part <= 0.05 || scene.names.len() >= LABELS {
                break;
            }
            let text = title(self.name(self.shown[dot]));
            let (x, y, wide) = (spots[dot].0, spots[dot].1 + r + 3., text.chars().count() as f32 * 6.4 + 8.);
            if taken.iter().any(|(ox, oy, ow)| (ox - x).abs() < (ow + wide) / 2. && (oy - y).abs() < 15.) && focus != Some(dot) {
                continue;
            }
            taken.push((x, y, wide));
            scene.names.push((text, x, y, part));
        }
        scene
    }
}

impl Shell {
    pub(crate) fn load_map(&mut self) {
        if self.map.loading || !matches!(self.engine, Engine::Ready) {
            return;
        }
        self.load_errors.remove("map");
        self.map.loading = true;
        self.ide_get("code-map", &[], Tag::Map);
    }

    pub(crate) fn map_answer(&mut self, body: Value, cx: &App) {
        self.map.loading = false;
        let files: Vec<(String, u64)> = body["files"].as_array().into_iter().flatten().map(|row| (s(row, "path").to_string(), row["lines"].as_u64().unwrap_or(0))).collect();
        let mut links: Vec<(u32, u32)> = body["links"].as_array().into_iter().flatten().filter_map(|row| Some((row[0].as_u64()? as u32, row[1].as_u64()? as u32))).collect();
        let mut packages = Vec::new();
        for row in body["packages"].as_array().into_iter().flatten() {
            let id = (files.len() + packages.len()) as u32;
            packages.push(s(row, "name").to_string());
            links.extend(row["users"].as_array().into_iter().flatten().filter_map(Value::as_u64).map(|user| (user as u32, id)));
        }
        let count = (files.len() + packages.len()) as u32;
        links.retain(|(a, b)| *a < count && *b < count);
        let map = &mut self.map;
        map.note = s(&body, "note").to_string();
        if map.ready && map.files == files && map.links == links && map.packages == packages {
            return;
        }
        // The same file keeps its place and stays picked, though its number may be another now.
        let names: HashMap<String, (f32, f32)> = map.shown.iter().zip(&map.layout.dots).map(|(id, dot)| (map.name(*id).to_string(), (dot.x, dot.y))).collect();
        let kept = map.picked.map(|id| map.name(id).to_string());
        let middle = map.around.map(|(id, depth)| (map.name(id).to_string(), depth));
        let same = map.root == s(&body, "root");
        map.root = s(&body, "root").to_string();
        (map.files, map.links, map.packages, map.ready) = (files, links, packages, true);
        let find = |map: &Map, name: &str| map.files.iter().position(|(path, _)| path == name).or_else(|| map.packages.iter().position(|other| other == name).map(|at| at + map.files.len()));
        map.picked = kept.filter(|_| same).and_then(|name| find(map, &name));
        map.around = middle.filter(|_| same).and_then(|(name, depth)| Some((find(map, &name)?, depth)));
        map.shown = (0..map.files.len() + map.packages.len()).collect();
        map.layout = Layout::new(map.shown.iter().map(|id| names.get(map.name(*id)).copied().unwrap_or_else(|| spiral(*id))).collect(), Vec::new());
        let query = self.map.query.read(cx).text().trim().to_lowercase();
        self.arrange_map(&query);
        if let Some(path) = self.map.wanted.take() {
            self.show_in_map(&path, cx);
        }
    }

    /// Works out again which dots are drawn. Those that stay keep their place.
    pub(crate) fn arrange_map(&mut self, query: &str) {
        let map = &mut self.map;
        let shown = map.choose(&self.prefs.map, query);
        if shown == map.shown && !map.near.is_empty() {
            return;
        }
        let old: HashMap<usize, (f32, f32)> = map.shown.iter().zip(&map.layout.dots).map(|(id, dot)| (*id, (dot.x, dot.y))).collect();
        let dots: HashMap<usize, u32> = shown.iter().enumerate().map(|(dot, id)| (*id, dot as u32)).collect();
        let links: Vec<(u32, u32)> = map.links.iter().filter_map(|(a, b)| Some((*dots.get(&(*a as usize))?, *dots.get(&(*b as usize))?))).collect();
        let mut near = vec![Vec::new(); shown.len()];
        for (a, b) in &links {
            near[*a as usize].push(*b);
            near[*b as usize].push(*a);
        }
        map.layout = Layout::new(shown.iter().map(|id| old.get(id).copied().unwrap_or_else(|| spiral(*id))).collect(), links);
        (map.shown, map.near, map.hover, map.hold, map.follow) = (shown, near, None, None, true);
    }

    fn map_changed(&mut self, cx: &App) {
        let query = self.map.query.read(cx).text().trim().to_lowercase();
        self.map.near.clear();
        self.arrange_map(&query);
        self.save_prefs();
    }

    pub(crate) fn tick_map(&mut self) -> bool {
        if self.tab != Tab::Map || !self.map.ready {
            return false;
        }
        let map = &mut self.map;
        let mut busy = map.layout.moving();
        if busy {
            let forces = self.prefs.map.forces();
            if self.reduced {
                // No show: it is worked out in short stretches, and drawn once it is done.
                let start = Instant::now();
                while map.layout.moving() && start.elapsed() < Duration::from_millis(12) {
                    map.layout.step(&forces);
                }
            } else if map.last.elapsed() >= Duration::from_millis(14) {
                map.last = Instant::now();
                map.layout.step(&forces);
            }
        }
        if map.follow {
            busy |= map.fit(if self.reduced { 1. } else { 0.12 });
        }
        busy
    }

    /// Escape: the settings close first, then what is picked, then the smaller view.
    pub(crate) fn map_back(&mut self, cx: &App) -> bool {
        if self.tab != Tab::Map {
            return false;
        }
        if std::mem::take(&mut self.map.cog) || self.map.picked.take().is_some() {
            return true;
        }
        if self.map.around.take().is_some() {
            self.map_changed(cx);
            return true;
        }
        false
    }

    pub(crate) fn show_in_map(&mut self, path: &str, cx: &App) {
        self.set_tab(Tab::Map);
        let path = path.replace('\\', "/");
        if !self.map.ready {
            self.map.wanted = Some(path);
            return;
        }
        match self.map.files.iter().position(|(other, _)| *other == path) {
            Some(id) => {
                self.map.picked = Some(id);
                self.map.around = Some((id, 1));
                self.map_changed(cx);
            }
            None => self.toast("The map does not know this kind of file.", Tone::Info),
        }
    }

    fn map_depth(&mut self, id: usize, depth: usize, cx: &mut Context<Self>) {
        self.map.around = Some((id, depth.clamp(1, 5)));
        self.map_changed(cx);
        cx.notify();
    }

    fn look_at(&mut self, id: usize, cx: &App) {
        self.map.picked = Some(id);
        if self.map.dot_of(id).is_none() && self.map.around.is_some() {
            self.map.around = None;
            self.map_changed(cx);
        }
    }

    fn ask_about(&mut self, id: usize, window: &mut Window, cx: &mut Context<Self>) {
        let (to, from) = self.map.both_ways(id);
        let list = |ids: &[usize]| {
            let more = ids.len().saturating_sub(6);
            ids.iter().take(6).map(|id| self.map.name(*id).to_string()).collect::<Vec<_>>().join(", ") + &if more > 0 { format!(" and {more} more") } else { String::new() }
        };
        let mut text = format!("Explain what {} does.", self.map.name(id));
        if !to.is_empty() {
            text += &format!(" It uses: {}.", list(&to));
        }
        if !from.is_empty() {
            text += &format!(" It is used by: {}. Say what would break there if it changed.", list(&from));
        }
        self.tell_agent(&text, window, cx);
    }

    /// Puts words into the agent's message box, for you to read and send. They may hold file names and program
    /// output, so "@" names in them attach nothing.
    pub(crate) fn tell_agent(&mut self, words: &str, window: &mut Window, cx: &mut Context<Self>) {
        self.put_in_box(&agent_edits::harmless(words), window, cx);
    }

    /// Only for words that are written in this program: here "@" names count.
    pub(crate) fn put_in_box(&mut self, words: &str, window: &mut Window, cx: &mut Context<Self>) {
        if self.tab != Tab::Dev {
            self.set_tab(Tab::Dev);
        }
        self.show_view(View::Agent, window, cx);
        self.composer.update(cx, |input, cx| {
            let text = input.text().trim_end().to_string();
            input.set_text(&if text.is_empty() { words.to_string() } else { format!("{text}\n{words}") }, cx);
        });
        window.focus(&self.composer.focus_handle(cx), cx);
    }

    fn folder_colours(&self, t: &Theme) -> Vec<(String, gpui::Rgba)> {
        if !self.prefs.map.folders {
            return Vec::new();
        }
        let mut counts: HashMap<&str, usize> = HashMap::new();
        for (path, _) in self.map.shown.iter().filter_map(|id| self.map.files.get(*id)) {
            *counts.entry(folder(path)).or_default() += 1;
        }
        let mut names: Vec<(&str, usize)> = counts.into_iter().filter(|(name, _)| !name.is_empty()).collect();
        names.sort_by_key(|(name, count)| (std::cmp::Reverse(*count), *name));
        names.into_iter().zip([t.syn_function, t.syn_number, t.syn_string, t.syn_type, t.danger, t.accent]).map(|((name, _), color)| (name.to_string(), color)).collect()
    }

    fn move_on_map(&mut self, event: &MouseMoveEvent, cx: &mut Context<Self>) {
        let at = (f32::from(event.position.x), f32::from(event.position.y));
        if event.pressed_button != Some(MouseButton::Left) && self.map.hold.is_some() {
            self.drop_on_map(cx); // let go outside the window
        }
        let by = (at.0 - self.map.from.0, at.1 - self.map.from.1);
        match self.map.hold {
            Some(Hold::Slider(slider)) => return self.slide(slider, at.0, cx),
            Some(Hold::Space) => {
                self.map.moved |= by.0.hypot(by.1) > 3.;
                if self.map.moved {
                    let zoom = self.map.zoom;
                    self.map.pan = (self.map.pan.0 + by.0 / zoom, self.map.pan.1 + by.1 / zoom);
                    self.map.from = at;
                    self.map.follow = false;
                }
            }
            Some(Hold::Dot(dot)) => {
                self.map.moved |= by.0.hypot(by.1) > 3.;
                if self.map.moved {
                    let (x, y) = self.map.on_map(at);
                    let dot = &mut self.map.layout.dots[dot];
                    (dot.x, dot.y, dot.held) = (x, y, true);
                    self.map.follow = false;
                    self.map.layout.warm(0.3);
                }
            }
            None => {
                let hover = self.map.under(at, &self.prefs.map);
                if hover == self.map.hover {
                    return;
                }
                self.map.hover = hover;
            }
        }
        cx.notify();
    }

    fn drop_on_map(&mut self, cx: &mut Context<Self>) {
        match self.map.hold.take() {
            Some(Hold::Dot(dot)) => {
                self.map.layout.dots[dot].held = false;
                if !self.map.moved {
                    self.map.picked = Some(self.map.shown[dot]);
                }
            }
            Some(Hold::Space) if !self.map.moved => self.map.picked = None,
            Some(Hold::Slider(_)) => self.save_prefs(),
            _ => {}
        }
        cx.notify();
    }

    fn slide(&mut self, (key, _, low, high): Slider, x: f32, cx: &mut Context<Self>) {
        let Some((left, wide)) = self.map.tracks.get(key).copied() else { return };
        self.set_number(key, lerp(low, high, ((x - left) / wide.max(1.)).clamp(0., 1.)), cx);
    }

    fn set_number(&mut self, key: &'static str, value: f32, cx: &mut Context<Self>) {
        *self.prefs.map.number(key) = value;
        if FORCE_SLIDERS.iter().any(|row| row.0 == key) {
            self.map.layout.warm(0.5);
        }
        cx.notify();
    }

    fn slider(&self, t: &Theme, slider: Slider, cx: &mut Context<Self>) -> AnyElement {
        let (key, name, low, high) = slider;
        let value = *self.prefs.map.clone().number(key);
        let part = ((value - low) / (high - low)).clamp(0., 1.);
        let this = cx.entity();
        div()
            .flex()
            .flex_col()
            .gap(px(2.))
            .child(div().text_size(px(12.)).child(name))
            .child(
                control(t, key, name)
                    .role(gpui::Role::Slider)
                    .aria_value(format!("{:.0}%", part * 100.))
                    .relative()
                    .w_full()
                    .h(px(22.))
                    .flex()
                    .items_center()
                    .rounded(px(widgets::R_SMALL))
                    .border_1()
                    .border_color(alpha(t.line, 0.))
                    .child(canvas(move |bounds, _, cx| {
                        this.update(cx, |this, _| this.map.tracks.insert(key, (f32::from(bounds.left()), f32::from(bounds.size.width))));
                    }, |_, _, _, _| {}).absolute().size_full())
                    .child(div().w_full().h(px(3.)).rounded_full().bg(t.line).child(div().h_full().w(relative(part)).rounded_full().bg(t.accent)))
                    .child(div().absolute().left(relative(part)).ml(px(-6.)).size(px(12.)).rounded_full().bg(t.text))
                    .on_mouse_down(MouseButton::Left, cx.listener(move |this, event: &MouseDownEvent, _, cx| {
                        this.map.hold = Some(Hold::Slider(slider));
                        this.slide(slider, f32::from(event.position.x), cx);
                        cx.stop_propagation();
                    }))
                    .on_key_down(cx.listener(move |this, event: &gpui::KeyDownEvent, _, cx| {
                        let by = match event.keystroke.key.as_str() {
                            "left" | "down" => -0.05,
                            "right" | "up" => 0.05,
                            _ => return,
                        };
                        let value = (*this.prefs.map.number(key) + by * (high - low)).clamp(low, high);
                        this.set_number(key, value, cx);
                        this.save_prefs();
                        cx.stop_propagation();
                    })),
            )
            .into_any_element()
    }

    fn map_cog(&self, t: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let switch = |name: &'static str, on: bool, set: fn(&mut MapPrefs), cx: &mut Context<Self>| {
            div().flex().items_center().justify_between().text_size(px(12.)).child(name).child(toggle(t, name, name, on).on_click(cx.listener(move |this, _, _, cx| {
                set(&mut this.prefs.map);
                this.map_changed(cx);
                cx.notify();
            })))
        };
        let part = |name: &'static str| div().flex().flex_col().gap(px(8.)).pb(px(10.)).border_b_1().border_color(t.line).child(label(t, name));
        let prefs = &self.prefs.map;
        let mut show = part("Display").child(switch("Arrows", prefs.arrows, |map| map.arrows = !map.arrows, cx));
        for slider in DISPLAY_SLIDERS {
            show = show.child(self.slider(t, slider, cx));
        }
        let mut forces = part("Forces");
        for slider in FORCE_SLIDERS {
            forces = forces.child(self.slider(t, slider, cx));
        }
        div()
            .id("map-cog")
            .role(gpui::Role::Dialog)
            .aria_label("Map settings")
            .absolute()
            .top(px(44.))
            .right(px(12.))
            .w(px(240.))
            .max_h(relative(0.88))
            .overflow_y_scroll()
            .occlude()
            .p(px(12.))
            .rounded(px(widgets::R_CARD))
            .border_1()
            .border_color(widgets::rim(&t))
            .bg(widgets::lens(&t))
            .shadow_md()
            .flex()
            .flex_col()
            .gap(px(10.))
            .child(
                part("Filters")
                    .child(switch("Documents", prefs.documents, |map| map.documents = !map.documents, cx))
                    .child(switch("Outside packages", prefs.packages, |map| map.packages = !map.packages, cx))
                    .child(switch("Files without links", prefs.alone, |map| map.alone = !map.alone, cx)),
            )
            .child(part("Groups").child(switch("Colour by folder", prefs.folders, |map| map.folders = !map.folders, cx)))
            .child(show)
            .child(forces)
            .child(ghost(t, "map-defaults", "Restore default settings").text_size(px(12.)).on_click(cx.listener(|this, _, _, cx| {
                this.prefs.map = MapPrefs::default();
                this.map_changed(cx);
                cx.notify();
            })))
            .into_any_element()
    }

    fn map_link(&self, t: &Theme, group: &'static str, id: usize, count: Option<usize>, cx: &mut Context<Self>) -> AnyElement {
        let name = self.map.name(id).to_string();
        let hover = t.panel_2;
        control(t, SharedString::from(format!("{group}-{id}")), format!("Show {name}"))
            .px(px(12.))
            .py(px(3.))
            .border_1()
            .border_color(alpha(t.line, 0.))
            .flex()
            .items_center()
            .gap(px(8.))
            .text_size(px(12.))
            .when(self.map.picked == Some(id), |el| el.bg(t.panel_2))
            .hover(move |style| style.bg(hover))
            .tooltip(tip(t, &name))
            .child(div().flex_none().max_w(px(150.)).truncate().child(leaf(&name).to_string()))
            // Many files share a name such as index.ts. The folder tells them apart.
            .child(div().flex_1().min_w_0().truncate().text_color(t.muted).child(name.rsplit_once('/').map(|(dir, _)| dir.rsplit('/').take(2).collect::<Vec<_>>().into_iter().rev().collect::<Vec<_>>().join("/")).unwrap_or_default()))
            .when_some(count, |el, count| el.child(div().flex_none().text_color(t.muted).child(count.to_string())))
            .on_hover(cx.listener(move |this, inside: &bool, _, cx| {
                this.map.hover = if *inside { this.map.dot_of(id) } else { None };
                cx.notify();
            }))
            .on_click(cx.listener(move |this, _, _, cx| {
                this.look_at(id, cx);
                cx.notify();
            }))
            .into_any_element()
    }

    fn map_side(&self, t: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let map = &self.map;
        let small = |id: &'static str, text: &'static str| ghost(t, id, text).px(px(8.)).py(px(3.)).text_size(px(12.));
        let title = |text: String| div().px(px(12.)).pt(px(12.)).pb(px(4.)).text_size(px(12.)).text_color(t.muted).child(text);
        let mut side = div().id("map-side").w(px(SIDE)).h_full().flex_none().flex().flex_col().bg(t.bg_soft).border_r_1().border_color(t.line).child(
            div().p(px(10.)).child(div().rounded(px(widgets::R_SMALL)).border_1().border_color(t.line).overflow_hidden().child(map.query.clone())),
        );
        let mut list = div().id("map-list").flex_1().min_h_0().overflow_y_scroll().pb(px(12.));
        if let Some(id) = map.picked {
            let name = map.name(id).to_string();
            let is_file = id < map.files.len();
            let (to, from) = map.both_ways(id);
            let around = map.around.is_some_and(|(middle, _)| middle == id);
            let mut buttons = div().flex().flex_wrap().gap(px(6.));
            if is_file {
                let open = name.clone();
                buttons = buttons
                    .child(primary(t, "map-open", "Open file", true).px(px(10.)).py(px(3.)).text_size(px(12.)).on_click(cx.listener(move |this, _, window, cx| {
                        this.open_from_map(open.clone(), window, cx);
                        cx.notify();
                    })))
                    .child(small("map-ask", "Ask the agent").tooltip(tip(t, "Puts a question about this file and its links into the message box")).on_click(cx.listener(move |this, _, window, cx| {
                        this.ask_about(id, window, cx);
                        cx.notify();
                    })));
            }
            buttons = buttons.child(small("map-around", if around { "Show everything" } else { "Only around this" }).on_click(cx.listener(move |this, _, _, cx| {
                this.map.around = (!around).then_some((id, 1));
                this.map_changed(cx);
                cx.notify();
            })));
            side = side.child(
                div()
                    .px(px(12.))
                    .pb(px(10.))
                    .flex()
                    .flex_col()
                    .gap(px(6.))
                    .border_b_1()
                    .border_color(t.line)
                    .child(div().font_weight(FontWeight::SEMIBOLD).child(leaf(&name).to_string()))
                    .child(div().text_size(px(12.)).text_color(t.muted).child(match map.files.get(id) {
                        Some((path, lines)) => format!("{path}, {lines} lines"),
                        None => "A package from outside this project".into(),
                    }))
                    .child(buttons),
            );
            for (group, words, ids) in [("to", "Refers to", to), ("from", "Referred to by", from)] {
                if is_file || group == "from" {
                    list = list.child(title(format!("{words} ({})", ids.len()))).children(ids.into_iter().take(200).map(|id| self.map_link(t, group, id, None, cx)));
                }
            }
        } else {
            let query = map.query.read(cx).text().trim().to_lowercase();
            if query.is_empty() {
                let files = map.shown.iter().filter(|id| **id < map.files.len()).count();
                list = list.child(title(format!("{files} files, {} links", map.layout.links.len())));
                if !map.note.is_empty() {
                    list = list.child(title(map.note.clone()));
                }
                let busiest: Vec<_> = map.busiest().into_iter().filter(|(id, _)| map.dot_of(*id).is_some()).collect();
                if !busiest.is_empty() {
                    list = list.child(title("Most referred to".into())).children(busiest.into_iter().take(25).map(|(id, count)| self.map_link(t, "top", id, Some(count), cx)));
                }
            } else {
                list = list.child(title(format!("{} found", map.shown.len()))).children(map.shown.iter().take(200).map(|id| self.map_link(t, "found", *id, None, cx)));
            }
        }
        side.child(list).into_any_element()
    }

    fn open_from_map(&mut self, path: String, window: &mut Window, cx: &mut Context<Self>) {
        self.set_tab(Tab::Dev);
        self.open_file(path, cx);
        self.focus_main(window, cx);
    }

    fn map_key(&mut self, event: &gpui::KeyDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        let far = if event.keystroke.modifiers.shift { 160. } else { 40. } / self.map.zoom;
        let mut shift = (0., 0.);
        match event.keystroke.key.as_str() {
            "left" => shift.0 = far,
            "right" => shift.0 = -far,
            "up" => shift.1 = far,
            "down" => shift.1 = -far,
            "+" | "=" => self.map.zoom_by(1.2, self.map.middle()),
            "-" => self.map.zoom_by(1. / 1.2, self.map.middle()),
            "0" => self.map.follow = true,
            "enter" => {
                if let Some(path) = self.map.picked.and_then(|id| self.map.files.get(id)).map(|(path, _)| path.clone()) {
                    self.open_from_map(path, window, cx);
                }
            }
            _ => return,
        }
        if shift != (0., 0.) {
            self.map.pan = (self.map.pan.0 + shift.0, self.map.pan.1 + shift.1);
            self.map.follow = false;
        }
        cx.stop_propagation();
        cx.notify();
    }

    pub(crate) fn map_view(&self, t: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let map = &self.map;
        if !map.ready {
            if let Some(waiting) = self.engine_state(t, cx) {
                return waiting;
            }
            let failed = self.load_errors.contains_key("map");
            return div()
                .size_full()
                .p(px(24.))
                .flex()
                .flex_col()
                .gap(px(12.))
                .child(div().font_family(DISPLAY).text_size(px(20.)).font_weight(FontWeight::SEMIBOLD).child("Map"))
                .when(!failed, |el| el.child(div().text_color(t.muted).child("Reading which file refers to which.")))
                .child(div().max_w(px(480.)).child(self.load_state(t, "map", "Reading the project", cx)))
                .into_any_element();
        }
        let this = cx.entity();
        let paint = cx.entity();
        let (theme, prefs) = (*t, self.prefs.map.clone());
        let legend = self.folder_colours(t);
        let colours: HashMap<String, gpui::Rgba> = legend.iter().cloned().collect();
        let settling = self.reduced && map.layout.moving();
        let small = |id: &'static str, text: &'static str| ghost(t, id, text).px(px(8.)).py(px(3.)).text_size(px(12.)).bg(t.panel);
        let empty = map.shown.is_empty();
        let drawing = canvas(
            move |bounds, _, cx| {
                this.update(cx, |this, _| this.map.space = (f32::from(bounds.left()), f32::from(bounds.top()), f32::from(bounds.size.width), f32::from(bounds.size.height)));
            },
            move |bounds, _, window, cx| {
                if settling {
                    return;
                }
                let scene = paint.read(cx).map.scene(&theme, &prefs, &colours);
                window.with_content_mask(Some(gpui::ContentMask { bounds }), |window| draw(scene, &theme, &prefs, window, cx));
            },
        )
        .absolute()
        .size_full();
        div()
            .size_full()
            .flex()
            .on_mouse_move(cx.listener(|this, event: &MouseMoveEvent, _, cx| this.move_on_map(event, cx)))
            .on_mouse_up(MouseButton::Left, cx.listener(|this, _, _, cx| this.drop_on_map(cx)))
            .child(self.map_side(t, cx))
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .h_full()
                    .relative()
                    .overflow_hidden()
                    .bg(t.bg)
                    .child(
                        div()
                            .id("map")
                            .track_focus(&map.focus)
                            .tab_stop(true)
                            .role(gpui::Role::Image)
                            .aria_label(format!("Map of {} files. The list beside it says the same in words.", map.shown.len()))
                            .absolute()
                            .size_full()
                            .border_1()
                            .border_color(alpha(t.accent, 0.))
                            .focus_visible(|style| style.border_color(theme.accent))
                            .when(map.hover.is_some(), |el| el.cursor_pointer())
                            .child(drawing)
                            .on_mouse_down(MouseButton::Left, cx.listener(|this, event: &MouseDownEvent, window, cx| {
                                window.focus(&this.map.focus.clone(), cx);
                                let at = (f32::from(event.position.x), f32::from(event.position.y));
                                let dot = this.map.under(at, &this.prefs.map);
                                if event.click_count == 2 {
                                    if let Some(path) = dot.and_then(|dot| this.map.files.get(this.map.shown[dot])).map(|(path, _)| path.clone()) {
                                        this.map.hold = None;
                                        this.open_from_map(path, window, cx);
                                        return;
                                    }
                                }
                                (this.map.from, this.map.moved) = (at, false);
                                this.map.hold = Some(dot.map_or(Hold::Space, Hold::Dot));
                                cx.notify();
                            }))
                            .on_scroll(cx.listener(|this, event: &gpui::ScrollEvent, _, cx| {
                                let by = f32::from(event.delta.pixel_delta(px(17.)).y);
                                this.map.zoom_by((by * 0.004).clamp(-0.6, 0.6).exp(), (f32::from(event.position.x), f32::from(event.position.y)));
                                cx.notify();
                            }))
                            .on_key_down(cx.listener(Self::map_key)),
                    )
                    .when(empty || settling, |el| {
                        el.child(div().absolute().size_full().flex().items_center().justify_center().text_color(t.muted).child(if settling {
                            "Arranging the map."
                        } else if map.files.is_empty() {
                            "No code or documents in this folder yet."
                        } else {
                            "Nothing to show. Change the search or the filters."
                        }))
                    })
                    .when(!legend.is_empty(), |el| {
                        el.child(div().absolute().left(px(12.)).bottom(px(12.)).p(px(8.)).rounded(px(widgets::R_CARD)).bg(alpha(t.panel, 0.92)).flex().flex_col().gap(px(3.)).text_size(px(12.)).children(legend.into_iter().map(|(name, color)| {
                            div().flex().items_center().gap(px(6.)).child(div().size(px(8.)).rounded_full().bg(color)).child(name)
                        })))
                    })
                    .child(
                        div()
                            .absolute()
                            .top(px(10.))
                            .right(px(12.))
                            .flex()
                            .items_center()
                            .gap(px(6.))
                            .when_some(map.around, |el, (id, depth)| {
                                el.child(div().text_size(px(12.)).text_color(t.muted).child(format!("{depth} {} away", if depth == 1 { "link" } else { "links" })))
                                    .child(step_button(t, "map-less", "Show fewer links", "-", depth > 1).on_click(cx.listener(move |this, _, _, cx| this.map_depth(id, depth - 1, cx))))
                                    .child(step_button(t, "map-more", "Show more links", "+", depth < 5).on_click(cx.listener(move |this, _, _, cx| this.map_depth(id, depth + 1, cx))))
                                    .child(small("map-all", "Show everything").on_click(cx.listener(|this, _, _, cx| {
                                        this.map.around = None;
                                        this.map_changed(cx);
                                        cx.notify();
                                    })))
                            })
                            .child(small("map-fit", "Fit").tooltip(tip(t, "Show the whole map. 0")).on_click(cx.listener(|this, _, _, cx| {
                                this.map.follow = true;
                                cx.notify();
                            })))
                            .child(small("map-reload", if map.loading { "Reading" } else { "Refresh" }).tooltip(tip(t, "Read the files again")).on_click(cx.listener(|this, _, _, cx| {
                                this.load_map();
                                cx.notify();
                            })))
                            .child(small("map-settings", "Settings").aria_expanded(map.cog).when(map.cog, |el| el.border_color(t.accent)).on_click(cx.listener(|this, _, _, cx| {
                                this.map.cog = !this.map.cog;
                                cx.notify();
                            }))),
                    )
                    .when(map.cog, |el| el.child(self.map_cog(t, cx))),
            )
            .into_any_element()
    }
}

fn draw(scene: Scene, t: &Theme, prefs: &MapPrefs, window: &mut Window, cx: &mut App) {
    let at = |x: f32, y: f32| point(px(x), px(y));
    let stroke = |lines: &[(f32, f32, f32, f32)], width: f32, color: gpui::Rgba, window: &mut Window| {
        for part in lines.chunks(BATCH) {
            let mut path = PathBuilder::stroke(px(width));
            for (x, y, x2, y2) in part {
                path.move_to(at(*x, *y));
                path.line_to(at(*x2, *y2));
            }
            if let Ok(path) = path.build() {
                window.paint_path(path, color);
            }
        }
    };
    let quiet = !scene.strong.is_empty() || scene.ring.is_some();
    stroke(&scene.lines, prefs.line, alpha(t.muted, if quiet { 0.1 } else { 0.32 }), window);
    let strong: Vec<_> = scene.strong.iter().map(|(x, y, x2, y2, _)| (*x, *y, *x2, *y2)).collect();
    stroke(&strong, prefs.line * 1.4, t.accent, window);
    if prefs.arrows {
        // Heads only on the picked file's lines, or on all when there is room for them.
        let all = scene.lines.iter().filter(|_| !quiet && scene.lines.len() < 1500).map(|(x, y, x2, y2)| (*x, *y, *x2, *y2, 6., alpha(t.muted, 0.8)));
        for (x, y, x2, y2, r, color) in all.chain(scene.strong.iter().map(|(x, y, x2, y2, r)| (*x, *y, *x2, *y2, *r, t.accent))) {
            let far = (x2 - x).hypot(y2 - y).max(0.01);
            let way = ((x2 - x) / far, (y2 - y) / far);
            let tip = (x2 - way.0 * r, y2 - way.1 * r);
            let back = (tip.0 - way.0 * 7., tip.1 - way.1 * 7.);
            let mut head = PathBuilder::fill();
            head.move_to(at(tip.0, tip.1));
            head.line_to(at(back.0 - way.1 * 3.5, back.1 + way.0 * 3.5));
            head.line_to(at(back.0 + way.1 * 3.5, back.1 - way.0 * 3.5));
            head.close();
            if let Ok(head) = head.build() {
                window.paint_path(head, color);
            }
        }
    }
    let circle = |x: f32, y: f32, r: f32| gpui::Bounds::centered_at(at(x, y), size(px(r * 2.), px(r * 2.)));
    if let Some((x, y, r)) = scene.ring {
        window.paint_quad(gpui::fill(circle(x, y, r), alpha(t.accent, 0.3)).corner_radii(px(r)));
    }
    for (x, y, r, color) in scene.dots {
        // A faded dot must not show the lines under it.
        window.paint_quad(gpui::fill(circle(x, y, r), t.bg).corner_radii(px(r)));
        window.paint_quad(gpui::fill(circle(x, y, r), color).corner_radii(px(r)));
    }
    let font = gpui::font(UI);
    for (text, x, y, part) in scene.names {
        let run = gpui::TextRun { len: text.len(), font: font.clone(), color: alpha(t.text, part).into(), background_color: None, underline: None, strikethrough: None };
        let line = window.text_system().shape_line(text.into(), px(12.), &[run], None);
        let left = x - f32::from(line.width()) / 2.;
        let _ = line.paint(at(left, y), px(16.), gpui::TextAlign::Left, None, window, cx);
    }
}

#[cfg(test)]
mod tests {
    use super::{folder, leaf};

    #[test]
    fn folders_go_two_deep() {
        assert_eq!(folder("apps/engine/src/a.ts"), "apps/engine");
        assert_eq!(folder("docs/a.md"), "docs");
        assert_eq!(folder("a.md"), "");
        assert_eq!(super::title("packages/store/src/index.ts"), "store/index.ts");
        assert_eq!(super::title("main.rs"), "main.rs");
        assert_eq!(super::title("a/b.rs"), "b.rs");
        assert_eq!(leaf("apps/engine/a.ts"), "a.ts");
    }
}
