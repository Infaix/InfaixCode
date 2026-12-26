//! Cowork teams: teammates on the left, the flow as steps joined by lines in the middle, and on the right the step you
//! selected or what the run is doing. The engine (team.ts) owns all of it; this file edits a copy and sends it back.
use super::*;
use crate::widgets::{control, toggle};
use serde::{Deserialize, Serialize};
use serde_json::json;

const NODE_W: f32 = 210.;
const NODE_H: f32 = 74.;
/// Edits are sent once typing or dragging pauses.
const SAVE_AFTER: Duration = Duration::from_millis(500);

#[derive(Clone, Serialize, Deserialize, Default, PartialEq, Debug)]
#[serde(rename_all = "camelCase", default)]
pub(crate) struct Mate {
    pub id: String,
    pub name: String,
    pub job: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    pub mode: String,
    pub memory: String,
    /// Its own notes, by project folder.
    pub learned: std::collections::BTreeMap<String, String>,
}

impl Mate {
    fn notes_in(&self, folder: &str) -> Option<&String> {
        let plain = |path: &str| path.replace('\\', "/").trim_end_matches('/').to_lowercase();
        self.learned.iter().find(|(root, _)| plain(root) == plain(folder)).map(|(root, _)| root)
    }
}

#[derive(Clone, Serialize, Deserialize, Default, PartialEq, Debug)]
#[serde(rename_all = "camelCase", default)]
pub(crate) struct Step {
    pub id: String,
    pub kind: String,
    pub title: String,
    pub x: f32,
    pub y: f32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub teammate_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub prompt: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
}

#[derive(Clone, Serialize, Deserialize, Default, PartialEq, Debug)]
#[serde(default)]
pub(crate) struct Join {
    pub from: String,
    pub to: String,
    pub on: String,
}

#[derive(Clone, Serialize, Deserialize, Default, PartialEq, Debug)]
#[serde(rename_all = "camelCase", default)]
pub(crate) struct Schedule {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub every_minutes: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub daily_at: Option<String>,
    pub input: String,
}

#[derive(Clone, Serialize, Deserialize, Default, PartialEq, Debug)]
#[serde(rename_all = "camelCase", default)]
pub(crate) struct Flow {
    pub id: String,
    pub name: String,
    pub project_root: String,
    pub steps: Vec<Step>,
    pub lines: Vec<Join>,
    pub schedule: Option<Schedule>,
    pub next_run_at: Option<String>,
}

#[derive(Clone, Deserialize, Default, Debug)]
#[serde(rename_all = "camelCase", default)]
pub(crate) struct StepRun {
    pub n: u32,
    pub step_id: String,
    pub status: String,
    pub session_id: Option<String>,
    pub output: String,
    pub started_at: String,
}

#[derive(Clone, Deserialize, Default, Debug)]
#[serde(rename_all = "camelCase", default)]
pub(crate) struct Run {
    pub id: String,
    pub flow_id: String,
    pub status: String,
    pub reason: Option<String>,
    pub input: String,
    pub scheduled: bool,
    pub started_at: String,
    pub steps: Vec<StepRun>,
    pub flow: Flow,
}

impl Run {
    pub(crate) fn open(&self) -> bool {
        matches!(self.status.as_str(), "running" | "asking")
    }
    pub(crate) fn title(&self, step: &str) -> String {
        self.flow.steps.iter().find(|other| other.id == step).map(|step| step.title.clone()).unwrap_or_else(|| "Step".into())
    }
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct Loaded {
    teammates: Vec<Mate>,
    flows: Vec<Flow>,
    runs: Vec<Run>,
    talks: Vec<room_view::Talk>,
}

/// The pages of Cowork.
#[derive(Clone, Copy, PartialEq)]
pub(crate) enum Place {
    Flows,
    Room,
    Loop,
}

#[derive(Clone, PartialEq)]
pub(crate) enum Pick {
    Nothing,
    Step(String),
    Mate(String),
}

pub(crate) struct Fields {
    pub flow_name: Entity<TextInput>,
    pub task: Entity<TextInput>,
    pub step_title: Entity<TextInput>,
    pub step_text: Entity<TextInput>,
    pub mate_name: Entity<TextInput>,
    pub mate_job: Entity<TextInput>,
    pub mate_memory: Entity<TextInput>,
    pub mate_learned: Entity<TextInput>,
    pub note: Entity<TextInput>,
    pub time: Entity<TextInput>,
    /// The message box of the room.
    pub say: Entity<TextInput>,
}

impl Fields {
    pub fn new(cx: &mut Context<Shell>) -> Self {
        let fields = Self {
            flow_name: cx.new(|cx| TextInput::new("Name of this flow", cx)),
            task: cx.new(|cx| TextInput::multiline("What should the team do this time?", 4, cx)),
            step_title: cx.new(|cx| TextInput::new("Short name for this step", cx)),
            step_text: cx.new(|cx| TextInput::multiline("What to do in this step", 9, cx)),
            mate_name: cx.new(|cx| TextInput::new("Name, e.g. Reviewer", cx)),
            mate_job: cx.new(|cx| TextInput::multiline("What this teammate is responsible for", 7, cx)),
            mate_memory: cx.new(|cx| TextInput::multiline("Nothing yet", 5, cx)),
            mate_learned: cx.new(|cx| TextInput::multiline("Nothing remembered", 7, cx)),
            note: cx.new(|cx| TextInput::multiline("Add a note for the next step (optional)", 4, cx)),
            time: cx.new(|cx| TextInput::new("09:30", cx)),
            say: cx.new(|cx| TextInput::multiline("Ask or tell this teammate something. Ctrl+Enter sends it", 6, cx)),
        };
        for field in fields.all() {
            cx.observe(field, |this: &mut Shell, _, cx| {
                this.fields_changed(cx);
                cx.notify();
            })
            .detach();
        }
        fields
    }

    pub fn all(&self) -> [&Entity<TextInput>; 11] {
        [&self.flow_name, &self.task, &self.step_title, &self.step_text, &self.mate_name, &self.mate_job, &self.mate_memory, &self.mate_learned, &self.note, &self.time, &self.say]
    }
}

pub(crate) struct Crew {
    pub loaded: bool,
    pub mates: Vec<Mate>,
    pub flows: Vec<Flow>,
    pub runs: Vec<Run>,
    pub flow: Option<String>,
    pub pick: Pick,
    pub talks: Vec<room_view::Talk>,
    pub place: Place,
    /// Who the message in the room goes to.
    pub to: Option<String>,
    pub room_scroll: ScrollHandle,
    /// Ready-made flows, and whether they are on screen for a new one.
    pub templates: Vec<Value>,
    pub gallery: bool,
    /// An earlier run, in place of the last one.
    pub run_pick: Option<String>,
    /// Dollars and tokens by run.
    pub costs: HashMap<String, (f64, f64)>,
    /// What still has to be sent, and since when nothing changed.
    pub unsaved: Option<(Pick, Instant)>,
    /// Step being moved: id, and where on it the pointer is.
    pub moving: Option<(String, f32, f32)>,
    /// Line being drawn: from this step, for this outcome.
    pub joining: Option<(String, &'static str)>,
    pub origin: (f32, f32),
    pub scroll: ScrollHandle,
    pub fields: Fields,
    /// The fields are being filled in, so their changes are not edits.
    filling: bool,
}

impl Crew {
    pub fn new(cx: &mut Context<Shell>) -> Self {
        Self {
            loaded: false,
            mates: Vec::new(),
            flows: Vec::new(),
            runs: Vec::new(),
            flow: None,
            pick: Pick::Nothing,
            talks: Vec::new(),
            place: Place::Flows,
            to: None,
            room_scroll: ScrollHandle::new(),
            templates: Vec::new(),
            gallery: false,
            run_pick: None,
            costs: HashMap::new(),
            unsaved: None,
            moving: None,
            joining: None,
            origin: (0., 0.),
            scroll: ScrollHandle::new(),
            fields: Fields::new(cx),
            filling: false,
        }
    }

    fn current(&self) -> Option<&Flow> {
        self.flows.iter().find(|flow| Some(&flow.id) == self.flow.as_ref())
    }

    fn current_mut(&mut self) -> Option<&mut Flow> {
        let id = self.flow.clone();
        self.flows.iter_mut().find(|flow| Some(&flow.id) == id.as_ref())
    }

    fn run(&self) -> Option<&Run> {
        let mine = |run: &&Run| Some(&run.flow_id) == self.flow.as_ref();
        // What runs now matters more than what you were reading.
        let picked = self.runs.iter().filter(mine).find(|run| Some(&run.id) == self.run_pick.as_ref());
        self.runs.iter().filter(mine).find(|run| run.open()).or(picked).or_else(|| self.runs.iter().find(mine))
    }

    pub(crate) fn flow_name(&self, id: &str) -> String {
        self.flows.iter().find(|flow| flow.id == id).map(|flow| flow.name.clone()).unwrap_or_else(|| "a deleted flow".into())
    }

    fn mate_name(&self, id: Option<&String>) -> String {
        self.mates.iter().find(|mate| Some(&mate.id) == id).map(|mate| mate.name.clone()).unwrap_or_else(|| "Nobody yet".into())
    }
}

pub(crate) fn status_look(t: &Theme, status: &str) -> (&'static str, gpui::Rgba) {
    match status {
        "running" => ("working", t.accent),
        "waiting" => ("waiting", t.muted),
        "asking" => ("needs you", t.syn_number),
        "pass" => ("done", t.ok),
        "done" => ("done", t.ok),
        "fail" => ("failed", t.danger),
        "failed" => ("failed", t.danger),
        "stopped" => ("stopped", t.muted),
        _ => ("", t.muted),
    }
}

type Spot = (f32, f32);

/// The curve of one line: start, two control points, end, and which way its arrow points.
/// Work flows down. A line back up leaves from the top or the side, so it never runs behind the steps it joins.
fn route(from: &Step, to: &Step, on: &str) -> [Spot; 5] {
    let port = if from.kind == "agent" { 0.5 } else if on == "fail" { 0.65 } else { 0.35 };
    let (mid_from, mid_to) = (from.x + NODE_W / 2., to.x + NODE_W / 2.);
    let side = |step: &Step, right: bool| (step.x + if right { NODE_W } else { 0. }, step.y + NODE_H / 2.);
    let down = (from.x + NODE_W * port, from.y + NODE_H);
    if to.y >= from.y + NODE_H + 16. {
        let bend = ((to.y - down.1) * 0.5).clamp(16., 120.);
        return [down, (down.0, down.1 + bend), (mid_to, to.y - bend), (mid_to, to.y), (0., 1.)];
    }
    let apart = (mid_from - mid_to).abs() > NODE_W;
    if apart {
        // Next to each other, or up and across: into the side that faces the other step.
        let right = mid_from > mid_to;
        let end = side(to, right);
        let out = if right { 60. } else { -60. };
        let first = if to.y + NODE_H <= from.y {
            let top = (mid_from, from.y);
            [top, (top.0, top.1 - 60.)]
        } else {
            let edge = side(from, !right);
            [edge, (edge.0 - out, edge.1)]
        };
        return [first[0], first[1], (end.0 + out, end.1), end, (if right { -1. } else { 1. }, 0.)];
    }
    let (start, end) = (side(from, true), side(to, true));
    let out = start.0.max(end.0) + 70.;
    [start, (out, start.1), (out, end.1), end, (-1., 0.)]
}

/// Where a new step goes: below the lowest one, or at the start.
fn free_spot(steps: &[Step]) -> (f32, f32) {
    steps.iter().max_by(|a, b| a.y.total_cmp(&b.y)).map(|low| (low.x, low.y + NODE_H + 46.)).unwrap_or((60., 40.))
}

#[cfg(test)]
/// A team that builds, reviews and checks, with a way back when something is wrong.
fn starter(ids: [&str; 2]) -> (Vec<Step>, Vec<Join>) {
    let step = |id: &str, kind: &str, title: &str, x, y, mate: Option<&str>, text: &str| Step {
        id: id.into(),
        kind: kind.into(),
        title: title.into(),
        x,
        y,
        teammate_id: mate.map(str::to_string),
        prompt: Some(text.into()),
        command: None,
    };
    let join = |from: &str, to: &str, on: &str| Join { from: from.into(), to: to.into(), on: on.into() };
    (
        vec![
            step("build", "agent", "Build it", 60., 40., Some(ids[0]), "Do the task. Read the code around it first. Say which files you changed and why."),
            step("review", "agent", "Review it", 60., 170., Some(ids[1]), "Read the changes that were just made. List real problems with file and line. Do not change any files."),
            step("ask", "approve", "Look at it", 60., 300., None, "The work and its review are ready. Approve it, or say what should change."),
            step("fix", "agent", "Fix it", 360., 300., Some(ids[0]), "Fix what was asked for. Say what you changed."),
        ],
        vec![join("build", "review", "pass"), join("review", "ask", "pass"), join("ask", "fix", "fail"), join("fix", "review", "pass")],
    )
}

impl Shell {
    pub(crate) fn api(&mut self, method: &'static str, path: String, body: Value, what: &'static str) {
        self.send_cmd(Cmd::Api { method, path, body, what });
    }

    pub(crate) fn load_team(&mut self) {
        self.api("GET", "/v1/team".into(), Value::Null, "team");
        if self.crew.templates.is_empty() {
            self.send_cmd(Cmd::Side { method: "GET", path: "/v1/flow-templates".into(), body: Value::Null, what: "templates".into() });
        }
    }

    /// Asks what the run on screen has cost, once it is over.
    pub(crate) fn want_cost(&mut self) {
        let Some(id) = self.crew.run().filter(|run| !run.open() && !self.crew.costs.contains_key(&run.id)).map(|run| run.id.clone()) else { return };
        self.send_cmd(Cmd::Side { method: "GET", path: format!("/v1/flow-runs/{id}/cost"), body: Value::Null, what: "cost".into() });
    }

    pub(crate) fn set_mate_model(&mut self, id: &str, route: String) {
        if let Some(mate) = self.crew.mates.iter_mut().find(|mate| mate.id == id) {
            mate.model = Some(route);
            self.touch(Pick::Mate(id.to_string()));
        }
    }

    fn mine(&self, flow: &Flow) -> bool {
        self.here(&flow.project_root)
    }

    /// Whether a path is the folder that is open.
    pub(crate) fn here(&self, root: &str) -> bool {
        let plain = |path: &str| path.replace('\\', "/").trim_end_matches('/').to_string();
        plain(root).eq_ignore_ascii_case(&plain(&self.project_root))
    }

    /// Answers of the engine to the requests made here.
    pub(crate) fn team_answer(&mut self, what: &str, body: Value, cx: &mut Context<Self>) {
        match what {
            "team" => {
                if let Ok(data) = serde_json::from_value::<Loaded>(body) {
                    self.crew.loaded = true;
                    self.load_errors.remove("team");
                    self.crew.runs = data.runs;
                    self.crew.talks = data.talks;
                    self.take_team(data.teammates, data.flows, cx);
                    self.want_cost();
                }
            }
            "mate" => {
                if let Some(id) = body.get("id").and_then(Value::as_str) {
                    let id = id.to_string();
                    self.crew.pick = Pick::Mate(id);
                    self.load_team();
                }
            }
            "flow" => {
                if let Some(id) = body.get("id").and_then(Value::as_str) {
                    self.crew.flow = Some(id.to_string());
                    self.crew.pick = Pick::Nothing;
                    self.crew.gallery = false;
                    self.crew.run_pick = None;
                    self.load_team();
                }
            }
            "asked" => {
                if let Some(id) = body.get("sessionId").and_then(Value::as_str) {
                    self.open_session(id.to_string());
                    self.set_tab(Tab::Dev);
                }
            }
            _ => {}
        }
    }

    fn take_team(&mut self, mates: Vec<Mate>, flows: Vec<Flow>, cx: &mut Context<Self>) {
        // What you are typing right now wins over what the engine still has.
        let (mine, my_mates) = match &self.crew.unsaved {
            Some((Pick::Mate(id), _)) => (None, self.crew.mates.iter().find(|mate| mate.id == *id).cloned()),
            Some(_) => (self.crew.current().cloned(), None),
            None => (None, None),
        };
        self.crew.mates = mates;
        self.crew.flows = flows;
        if let Some(flow) = mine
            && let Some(slot) = self.crew.flows.iter_mut().find(|other| other.id == flow.id)
        {
            *slot = flow;
        }
        if let Some(mate) = my_mates
            && let Some(slot) = self.crew.mates.iter_mut().find(|other| other.id == mate.id)
        {
            *slot = mate;
        }
        if self.crew.current().is_none() {
            self.crew.flow = self.crew.flows.iter().find(|flow| self.mine(flow)).map(|flow| flow.id.clone());
        }
        if self.crew.unsaved.is_none() {
            self.fill_fields(cx);
        }
    }

    pub(crate) fn team_event(&mut self, kind: &str, payload: &Value, cx: &mut Context<Self>) {
        if kind == "team.updated" {
            if let Ok(data) = serde_json::from_value::<Loaded>(payload.clone()) {
                self.crew.talks = data.talks;
                self.take_team(data.teammates, data.flows, cx);
            }
            return;
        }
        let Some(run) = payload.get("run").and_then(|run| serde_json::from_value::<Run>(run.clone()).ok()) else { return };
        let before = self.crew.runs.iter().find(|other| other.id == run.id).map(|other| other.status.clone());
        if before.as_deref() != Some(run.status.as_str()) {
            let name = self.crew.flows.iter().find(|flow| flow.id == run.flow_id).map(|flow| flow.name.clone()).unwrap_or_else(|| "The flow".into());
            match run.status.as_str() {
                "asking" => self.toast(format!("{name} needs your answer"), Tone::Info),
                "done" => self.toast(format!("{name} is done"), Tone::Ok),
                "failed" => self.toast(format!("{name} stopped: {}", run.reason.clone().unwrap_or_default()), Tone::Danger),
                _ => {}
            }
        }
        match self.crew.runs.iter_mut().find(|other| other.id == run.id) {
            Some(slot) => *slot = run,
            None => {
                self.crew.run_pick = None;
                self.crew.runs.insert(0, run);
            }
        }
        self.want_cost();
    }

    // ---------- editing ----------

    pub(crate) fn pick(&mut self, pick: Pick, cx: &mut Context<Self>) {
        self.flush_team();
        self.crew.pick = pick;
        self.crew.joining = None;
        self.fill_fields(cx);
    }

    /// Puts the selected things into the text fields.
    fn fill_fields(&mut self, cx: &mut Context<Self>) {
        let flow = self.crew.current().cloned().unwrap_or_default();
        let step = match &self.crew.pick {
            Pick::Step(id) => flow.steps.iter().find(|step| step.id == *id).cloned().unwrap_or_default(),
            _ => Step::default(),
        };
        let mate = match &self.crew.pick {
            Pick::Mate(id) => self.crew.mates.iter().find(|mate| mate.id == *id).cloned().unwrap_or_default(),
            _ => Mate::default(),
        };
        let fields = &self.crew.fields;
        let values = [
            (fields.flow_name.clone(), flow.name),
            (fields.step_title.clone(), step.title),
            (fields.step_text.clone(), step.command.or(step.prompt).unwrap_or_default()),
            (fields.mate_learned.clone(), mate.notes_in(&self.project_root).map(|root| mate.learned[root].clone()).unwrap_or_default()),
            (fields.mate_name.clone(), mate.name),
            (fields.mate_job.clone(), mate.job),
            (fields.mate_memory.clone(), mate.memory),
        ];
        self.crew.filling = true;
        for (field, value) in values {
            if field.read(cx).text() != value.as_str() {
                field.update(cx, |input, cx| input.set_text(&value, cx));
            }
        }
        // Observers run after this update, so the flag is taken down there.
        let this = cx.entity();
        cx.defer(move |cx| this.update(cx, |this, _| this.crew.filling = false));
    }

    fn touch(&mut self, what: Pick) {
        self.crew.unsaved = Some((what, Instant::now()));
    }

    fn fields_changed(&mut self, cx: &mut Context<Self>) {
        if self.crew.filling {
            return;
        }
        let read = |field: &Entity<TextInput>, cx: &App| field.read(cx).text().to_string();
        let fields = &self.crew.fields;
        let (flow_name, title, text) = (read(&fields.flow_name, cx), read(&fields.step_title, cx), read(&fields.step_text, cx));
        let (name, job, memory) = (read(&fields.mate_name, cx), read(&fields.mate_job, cx), read(&fields.mate_memory, cx));
        let learned = read(&fields.mate_learned, cx);
        match self.crew.pick.clone() {
            Pick::Mate(id) => {
                let Some(mate) = self.crew.mates.iter_mut().find(|mate| mate.id == id) else { return };
                let mut new = Mate { name, job, memory, ..mate.clone() };
                if let Some(root) = mate.notes_in(&self.project_root) {
                    new.learned.insert(root.clone(), learned);
                }
                if new != *mate {
                    *mate = new;
                    self.touch(Pick::Mate(id));
                }
            }
            pick => {
                let Some(flow) = self.crew.current_mut() else { return };
                let mut new = flow.clone();
                new.name = flow_name;
                if let Pick::Step(id) = pick
                    && let Some(step) = new.steps.iter_mut().find(|step| step.id == id)
                {
                    step.title = title;
                    if step.kind == "check" { step.command = Some(text) } else { step.prompt = Some(text) }
                }
                if new != *flow {
                    *flow = new;
                    self.touch(Pick::Nothing);
                }
            }
        }
    }

    /// Sends what changed. Called when typing pauses, and before anything that relies on it.
    pub(crate) fn flush_team(&mut self) {
        let Some((what, _)) = self.crew.unsaved.take() else { return };
        match what {
            Pick::Mate(id) => {
                let Some(mate) = self.crew.mates.iter().find(|mate| mate.id == id).cloned() else { return };
                // An empty name or job is somebody still typing, not a change to refuse with a message.
                if !mate.name.trim().is_empty() && !mate.job.trim().is_empty() {
                    let mut body = json!(mate);
                    body["model"] = json!(mate.model.unwrap_or_default());
                    self.api("PUT", format!("/v1/teammates/{id}"), body, "saved");
                }
            }
            _ => {
                let Some(flow) = self.crew.current().cloned() else { return };
                self.api("PUT", format!("/v1/flows/{}", flow.id), json!({ "name": flow.name, "steps": flow.steps, "lines": flow.lines, "schedule": flow.schedule }), "saved");
            }
        }
    }

    pub(crate) fn drain_team(&mut self) -> bool {
        if self.crew.moving.is_none() && self.crew.unsaved.as_ref().is_some_and(|(_, at)| at.elapsed() > SAVE_AFTER) {
            self.flush_team();
        }
        false
    }

    fn add_step(&mut self, kind: &'static str, cx: &mut Context<Self>) {
        let mate = self.crew.mates.first().map(|mate| mate.id.clone());
        let id = format!("s{:x}", std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|age| age.as_nanos()).unwrap_or(0));
        let after = match &self.crew.pick {
            Pick::Step(id) => Some(id.clone()),
            _ => None,
        };
        let Some(flow) = self.crew.current_mut() else { return };
        let (x, y) = free_spot(&flow.steps);
        let after = after.or(flow.steps.last().map(|step| step.id.clone()));
        let title = match kind {
            "check" => "Run the tests",
            "approve" => "Ask me",
            _ => "New step",
        };
        flow.steps.push(Step { id: id.clone(), kind: kind.into(), title: title.into(), x, y, teammate_id: mate.filter(|_| kind == "agent"), prompt: None, command: None });
        // Joined to the step you were on, which is what is wanted most of the time.
        if let Some(from) = after {
            flow.lines.push(Join { from, to: id.clone(), on: "pass".into() });
        }
        self.touch(Pick::Nothing);
        self.pick(Pick::Step(id), cx);
    }

    fn remove_step(&mut self, id: &str, cx: &mut Context<Self>) {
        if let Some(flow) = self.crew.current_mut() {
            flow.steps.retain(|step| step.id != id);
            flow.lines.retain(|line| line.from != id && line.to != id);
        }
        self.touch(Pick::Nothing);
        self.pick(Pick::Nothing, cx);
    }

    fn toggle_join(&mut self, from: &str, to: &str, on: &str) {
        if from == to {
            return;
        }
        if let Some(flow) = self.crew.current_mut() {
            let line = Join { from: from.into(), to: to.into(), on: on.into() };
            match flow.lines.iter().position(|other| *other == line) {
                Some(at) => {
                    flow.lines.remove(at);
                }
                None => flow.lines.push(line),
            }
        }
        self.touch(Pick::Nothing);
    }

    fn start_flow(&mut self, cx: &mut Context<Self>) {
        self.flush_team();
        let input = self.crew.fields.task.read(cx).text().to_string();
        if let Some(id) = self.crew.flow.clone() {
            self.crew.pick = Pick::Nothing;
            self.api("POST", format!("/v1/flows/{id}/run"), json!({ "input": input }), "run");
        }
    }

    // ---------- drawing ----------

    fn boxed(&self, t: &Theme, name: &'static str, field: &Entity<TextInput>) -> gpui::Div {
        div()
            .flex()
            .flex_col()
            .gap(px(4.))
            .child(div().text_size(px(12.)).text_color(t.muted).child(name))
            .child(div().rounded(px(widgets::R_SMALL)).border_1().border_color(t.line).overflow_hidden().child(field.clone()))
    }

    pub(crate) fn chip(&self, t: &Theme, id: String, name: impl Into<SharedString>, on: bool) -> gpui::Stateful<gpui::Div> {
        ghost(t, SharedString::from(id), name)
            .px(px(8.))
            .py(px(3.))
            .text_size(px(12.))
            .aria_toggled(if on { gpui::Toggled::True } else { gpui::Toggled::False })
            .when(on, |el| el.border_color(t.accent).bg(alpha(t.accent, 0.14)))
    }

    pub(crate) fn team_rail(&self, t: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let row = |id: String, name: String, active: bool| {
            let hover = t.panel;
            control(t, SharedString::from(id), name)
                .mx(px(6.))
                .px(px(8.))
                .py(px(6.))
                .rounded(px(widgets::R_SMALL))
                .border_1()
                .border_color(alpha(t.accent, 0.))
                .flex()
                .items_center()
                .gap(px(8.))
                .when(active, |el| el.bg(t.panel_2))
                .hover(move |style| style.bg(hover))
        };
        let head = |name: &str| div().px(px(14.)).pt(px(12.)).pb(px(6.)).flex().items_center().child(div().flex_1().child(label(t, name.to_string())));
        let mut mates = div().flex().flex_col();
        for mate in &self.crew.mates {
            let id = mate.id.clone();
            let busy = self.crew.runs.iter().filter(|run| run.open()).any(|run| {
                run.steps.iter().any(|step| step.status == "running" && run.flow.steps.iter().any(|def| def.id == step.step_id && def.teammate_id.as_ref() == Some(&mate.id)))
            });
            let initials: String = mate.name.split_whitespace().filter_map(|word| word.chars().next()).take(2).collect::<String>().to_uppercase();
            mates = mates.child(
                row(format!("mate-{id}"), format!("Teammate {}", mate.name), self.crew.pick == Pick::Mate(id.clone()))
                    .child(avatar(t, initials, 26., busy))
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .child(div().text_size(px(13.)).truncate().child(mate.name.clone()))
                            .child(div().text_size(px(11.)).text_color(if busy { t.accent } else { t.muted }).truncate().child(if busy { "working".to_string() } else { mate.job.clone() })),
                    )
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.crew.to = Some(id.clone());
                        this.crew.place = Place::Flows;
                        this.pick(Pick::Mate(id.clone()), cx);
                        cx.notify();
                    })),
            );
        }
        let mut flows = div().flex().flex_col();
        for flow in self.crew.flows.iter().filter(|flow| self.mine(flow)) {
            let id = flow.id.clone();
            let run = self.crew.runs.iter().find(|run| run.flow_id == flow.id);
            let (text, color) = run.map(|run| status_look(t, &run.status)).unwrap_or(("", t.muted));
            flows = flows.child(
                row(format!("flow-{id}"), format!("Flow {}", flow.name), self.crew.flow.as_ref() == Some(&id))
                    .child(div().flex_1().min_w_0().truncate().text_size(px(13.)).child(flow.name.clone()))
                    .when(flow.schedule.is_some(), |el| el.child(div().text_size(px(11.)).text_color(t.muted).child("timed")))
                    .child(div().text_size(px(11.)).text_color(color).child(text))
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.show_flow(id.clone(), cx);
                        cx.notify();
                    })),
            );
        }
        let small = |id: &'static str, text: &'static str| ghost(t, id, text).px(px(6.)).py(px(2.)).text_size(px(12.));
        div()
            .id("team-rail")
            .w(px(240.))
            .flex_none()
            .flex()
            .flex_col()
            .overflow_y_scroll()
            .bg(t.bg_soft)
            .border_r_1()
            .border_color(t.line)
            .child(head("Team").child(small("add-mate", "Add teammate").on_click(cx.listener(|this, _, _, cx| {
                let n = this.crew.mates.len() + 1;
                this.api("POST", "/v1/teammates".into(), json!({ "name": format!("Teammate {n}"), "job": "Describe what this teammate is responsible for." }), "mate");
                cx.notify();
            }))))
            .child(mates)
            .child(head("Flows").child(small("add-flow", "New flow").on_click(cx.listener(|this, _, _, cx| {
                this.flush_team();
                this.crew.place = Place::Flows;
                this.crew.gallery = true;
                this.pick(Pick::Nothing, cx);
                cx.notify();
            }))))
            .child(flows)
            .into_any_element()
    }

    fn node(&self, t: &Theme, step: &Step, run: Option<&Run>, cx: &mut Context<Self>) -> AnyElement {
        let id = step.id.clone();
        let picked = self.crew.pick == Pick::Step(id.clone());
        let state = run.and_then(|run| run.steps.iter().rev().find(|other| other.step_id == id));
        let look = state.map(|state| status_look(t, &state.status));
        let target = self.crew.joining.as_ref().is_some_and(|(from, _)| *from != id);
        let who = match step.kind.as_str() {
            "check" => step.command.clone().filter(|text| !text.is_empty()).unwrap_or_else(|| "No command yet".into()),
            "approve" => "You decide".into(),
            _ => self.crew.mate_name(step.teammate_id.as_ref()),
        };
        let kind = match step.kind.as_str() {
            "check" => "Check",
            "approve" => "Your OK",
            _ => "Agent",
        };
        let edge = if picked || target { t.accent } else { look.map(|(_, color)| alpha(color, 0.8)).unwrap_or(t.line) };
        let port = |on: &'static str, color: gpui::Rgba, left: f32, cx: &mut Context<Self>| {
            let from = id.clone();
            let name = if on == "pass" { "Draw a line to the next step" } else { "Draw a line for when it fails" };
            div()
                .id(SharedString::from(format!("port-{on}-{id}")))
                .absolute()
                .bottom(px(-8.))
                .left(px(left - 8.))
                .size(px(16.))
                .occlude()
                .cursor_crosshair()
                .flex()
                .items_center()
                .justify_center()
                .tooltip(tip(t, name))
                .child(div().size(px(10.)).rounded_full().bg(t.bg).border_2().border_color(color))
                .on_mouse_down(MouseButton::Left, cx.listener(move |this, _, _, cx| {
                    this.crew.joining = Some((from.clone(), on));
                    cx.stop_propagation();
                    cx.notify();
                }))
        };
        let (click, press, drop) = (id.clone(), id.clone(), id.clone());
        control(t, SharedString::from(format!("step-{id}")), format!("{kind} step {}{}", step.title, look.map(|(text, _)| format!(", {text}")).unwrap_or_default()))
            .absolute()
            .left(px(step.x))
            .top(px(step.y))
            .w(px(NODE_W))
            .h(px(NODE_H))
            .rounded(px(widgets::R_CARD))
            .bg(t.panel)
            .border_1()
            .border_color(edge)
            .px(px(12.))
            .py(px(8.))
            .flex()
            .flex_col()
            .gap(px(3.))
            .cursor_pointer()
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(6.))
                    .text_size(px(11.))
                    .text_color(t.muted)
                    .child(div().flex_1().child(kind))
                    .when_some(look, |el, (text, color)| el.child(div().flex().items_center().gap(px(5.)).text_color(color).child(div().size(px(6.)).rounded_full().bg(color)).child(text))),
            )
            .child(div().text_size(px(13.)).font_weight(FontWeight::SEMIBOLD).truncate().child(step.title.clone()))
            .child(div().text_size(px(12.)).text_color(t.muted).truncate().when(step.kind == "check", |el| el.font_family(MONO).text_size(px(11.))).child(who))
            .child(port("pass", t.ok, if step.kind == "agent" { NODE_W / 2. } else { NODE_W * 0.35 }, cx))
            .when(step.kind != "agent", |el| el.child(port("fail", t.danger, NODE_W * 0.65, cx)))
            .on_mouse_down(MouseButton::Left, cx.listener(move |this, event: &MouseDownEvent, _, cx| {
                let at = this.canvas_point(event.position);
                if let Some(step) = this.crew.current().and_then(|flow| flow.steps.iter().find(|step| step.id == press)) {
                    this.crew.moving = Some((press.clone(), at.0 - step.x, at.1 - step.y));
                }
                cx.notify();
            }))
            .on_mouse_up(MouseButton::Left, cx.listener(move |this, _, _, cx| {
                if let Some((from, on)) = this.crew.joining.take() {
                    this.toggle_join(&from, &drop, on);
                }
                cx.notify();
            }))
            .on_click(cx.listener(move |this, _, _, cx| {
                this.pick(Pick::Step(click.clone()), cx);
                cx.notify();
            }))
            .into_any_element()
    }

    /// A window position as a place on the canvas.
    fn canvas_point(&self, at: gpui::Point<gpui::Pixels>) -> (f32, f32) {
        (f32::from(at.x) - self.crew.origin.0, f32::from(at.y) - self.crew.origin.1)
    }

    fn drag_step(&mut self, event: &MouseMoveEvent, cx: &mut Context<Self>) {
        if self.crew.joining.is_some() {
            if event.pressed_button != Some(MouseButton::Left) {
                self.crew.joining = None;
            }
            self.pointer = self.canvas_point(event.position);
            cx.notify();
            return;
        }
        let Some((id, dx, dy)) = self.crew.moving.clone() else { return };
        if event.pressed_button != Some(MouseButton::Left) {
            self.crew.moving = None;
            return;
        }
        let at = self.canvas_point(event.position);
        // Steps settle on a 10 px grid, so they line up without effort.
        let snap = |v: f32| ((v / 10.).round() * 10.).max(0.);
        let to = (snap(at.0 - dx), snap(at.1 - dy));
        if let Some(step) = self.crew.current_mut().and_then(|flow| flow.steps.iter_mut().find(|step| step.id == id))
            && (step.x, step.y) != to
        {
            (step.x, step.y) = to;
            self.touch(Pick::Nothing);
            cx.notify();
        }
    }

    fn flow_canvas(&self, t: &Theme, flow: &Flow, cx: &mut Context<Self>) -> AnyElement {
        let run = self.crew.run();
        let ends: Vec<([Spot; 5], gpui::Rgba)> = flow
            .lines
            .iter()
            .filter_map(|line| {
                let from = flow.steps.iter().find(|step| step.id == line.from)?;
                let to = flow.steps.iter().find(|step| step.id == line.to)?;
                Some((route(from, to, &line.on), if line.on == "fail" { t.danger } else { t.ok }))
            })
            .collect();
        let drawing = self.crew.joining.as_ref().and_then(|(id, on)| {
            let from = flow.steps.iter().find(|step| step.id == *id)?;
            let part = if from.kind == "agent" { 0.5 } else if *on == "fail" { 0.65 } else { 0.35 };
            let (start, end) = ((from.x + NODE_W * part, from.y + NODE_H), self.pointer);
            Some(([start, (start.0, start.1 + 40.), (end.0, end.1 - 40.), end, (0., 1.)], t.accent))
        });
        let wide = flow.steps.iter().map(|step| step.x + NODE_W + 120.).fold(500., f32::max);
        let high = flow.steps.iter().map(|step| step.y + NODE_H + 120.).fold(400., f32::max);
        let this = cx.entity();
        let mut sheet = div().relative().flex_none().w(px(wide)).h(px(high)).min_w_full().min_h_full().child(
            canvas(
                move |bounds, _, cx| this.update(cx, |this, _| this.crew.origin = (f32::from(bounds.left()), f32::from(bounds.top()))),
                move |bounds, _, window, _| {
                    for ([start, c1, c2, end, way], color) in ends.into_iter().chain(drawing) {
                        let at = |spot: Spot| point(bounds.left() + px(spot.0), bounds.top() + px(spot.1));
                        let mut path = PathBuilder::stroke(px(1.6));
                        path.move_to(at(start));
                        path.cubic_bezier_to(at(end), at(c1), at(c2));
                        if let Ok(path) = path.build() {
                            window.paint_path(path, alpha(color, 0.85));
                        }
                        let back = (end.0 - way.0 * 8., end.1 - way.1 * 8.);
                        let mut head = PathBuilder::fill();
                        head.move_to(at(end));
                        head.line_to(at((back.0 + way.1 * 5., back.1 + way.0 * 5.)));
                        head.line_to(at((back.0 - way.1 * 5., back.1 - way.0 * 5.)));
                        head.close();
                        if let Ok(head) = head.build() {
                            window.paint_path(head, color);
                        }
                    }
                },
            )
            .absolute()
            .size_full(),
        );
        for step in &flow.steps {
            sheet = sheet.child(self.node(t, step, run, cx));
        }
        div()
            .id("flow-canvas")
            .flex_1()
            .min_h_0()
            .overflow_scroll()
            .track_scroll(&self.crew.scroll)
            .bg(t.code)
            .flex()
            .on_mouse_move(cx.listener(|this, event: &MouseMoveEvent, _, cx| this.drag_step(event, cx)))
            .on_mouse_up(MouseButton::Left, cx.listener(|this, _, _, cx| {
                this.crew.moving = None;
                this.crew.joining = None;
                cx.notify();
            }))
            .child(if flow.steps.is_empty() {
                div()
                    .size_full()
                    .flex()
                    .flex_col()
                    .items_center()
                    .justify_center()
                    .gap(px(6.))
                    .text_color(t.muted)
                    .child("This flow has no steps yet.")
                    .child(div().text_size(px(12.)).child("Add an agent step above. Later steps get the results of the ones before."))
                    .into_any_element()
            } else {
                sheet.into_any_element()
            })
            .into_any_element()
    }

    fn step_editor(&self, t: &Theme, flow: &Flow, step: &Step, cx: &mut Context<Self>) -> AnyElement {
        let fields = &self.crew.fields;
        let mut body = div().flex().flex_col().gap(px(14.)).child(self.boxed(t, "Name", &fields.step_title));
        if step.kind == "agent" {
            let mut who = div().flex().flex_wrap().gap(px(6.));
            for mate in &self.crew.mates {
                let (step_id, mate_id) = (step.id.clone(), mate.id.clone());
                who = who.child(self.chip(t, format!("who-{}", mate.id), mate.name.clone(), step.teammate_id.as_ref() == Some(&mate.id)).on_click(cx.listener(move |this, _, _, cx| {
                    if let Some(step) = this.crew.current_mut().and_then(|flow| flow.steps.iter_mut().find(|step| step.id == step_id)) {
                        step.teammate_id = Some(mate_id.clone());
                    }
                    this.touch(Pick::Nothing);
                    cx.notify();
                })));
            }
            let empty = self.crew.mates.is_empty();
            body = body.child(div().flex().flex_col().gap(px(4.)).child(div().text_size(px(12.)).text_color(t.muted).child(if empty { "Add a teammate on the left first." } else { "Who does it" })).child(who));
        }
        body = body.child(self.boxed(
            t,
            match step.kind.as_str() {
                "check" => "Command. It passes when it ends without an error",
                "approve" => "What you are asked",
                _ => "What to do. It also gets the task and earlier results",
            },
            &fields.step_text,
        ));
        if step.kind == "check" && self.trusted != Some(true) {
            body = body.child(div().text_size(px(12.)).text_color(t.danger).child("Commands only run in folders you trust.")).child(ghost(t, "flow-trust", "Trust this folder").on_click(cx.listener(|this, _, _, cx| {
                this.send_cmd(Cmd::Trust { session: this.session.clone(), root: this.project_root.clone(), trusted: true });
                cx.notify();
            })));
        }
        let outcomes: &[(&str, &str)] = match step.kind.as_str() {
            "check" => &[("pass", "When it passes, go to"), ("fail", "When it fails, go to")],
            "approve" => &[("pass", "When you say yes, go to"), ("fail", "When you say no, go to")],
            _ => &[("pass", "Then go to")],
        };
        for (on, name) in outcomes {
            let mut to = div().flex().flex_wrap().gap(px(6.));
            for other in flow.steps.iter().filter(|other| other.id != step.id) {
                let joined = flow.lines.iter().any(|line| line.from == step.id && line.to == other.id && line.on == *on);
                let (from, target, on) = (step.id.clone(), other.id.clone(), on.to_string());
                to = to.child(self.chip(t, format!("to-{on}-{}", other.id), other.title.clone(), joined).on_click(cx.listener(move |this, _, _, cx| {
                    this.toggle_join(&from, &target, &on);
                    cx.notify();
                })));
            }
            if flow.steps.len() > 1 {
                body = body.child(div().flex().flex_col().gap(px(4.)).child(div().text_size(px(12.)).text_color(t.muted).child(name.to_string())).child(to));
            }
        }
        let gone = step.id.clone();
        body.child(ghost(t, "step-remove", "Remove this step").text_color(t.danger).self_start().on_click(cx.listener(move |this, _, _, cx| {
            this.remove_step(&gone, cx);
            cx.notify();
        })))
        .into_any_element()
    }

    fn mate_editor(&self, t: &Theme, mate: &Mate, cx: &mut Context<Self>) -> AnyElement {
        let fields = &self.crew.fields;
        let set = |el: gpui::Stateful<gpui::Div>, change: fn(&mut Mate, String), value: String, cx: &mut Context<Self>| {
            let id = mate.id.clone();
            el.on_click(cx.listener(move |this: &mut Self, _: &gpui::ClickEvent, _, cx| {
                if let Some(mate) = this.crew.mates.iter_mut().find(|mate| mate.id == id) {
                    change(mate, value.clone());
                }
                this.touch(Pick::Mate(id.clone()));
                cx.notify();
            }))
        };
        let mut modes = div().flex().flex_wrap().gap(px(6.));
        for (mode, name, what) in prefs::MODES {
            modes = modes.child(set(self.chip(t, format!("mate-mode-{mode}"), name, mate.mode == mode).tooltip(tip(t, what)), |mate, value| mate.mode = value, mode.to_string(), cx));
        }
        let mut models = div().flex().flex_wrap().gap(px(6.)).child(set(self.chip(t, "mate-model-default".into(), "App default", mate.model.is_none()), |mate, _| mate.model = None, String::new(), cx));
        if let Some(route) = mate.model.clone() {
            models = models.child(set(self.chip(t, "mate-model-own".into(), route.clone(), true), |mate, value| mate.model = Some(value), route, cx));
        }
        if let Some(row) = self.models.get(self.model_idx).filter(|row| mate.model.as_deref() != Some(row.route.as_str())) {
            models = models.child(set(self.chip(t, "mate-model-now".into(), format!("Use {}", row.label), false).tooltip(tip(t, "The model chosen in the message box")), |mate, value| mate.model = Some(value), row.route.clone(), cx));
        }
        let choose = mate.id.clone();
        models = models.child(self.chip(t, "mate-model-more".into(), "Choose another", false).on_click(cx.listener(move |this, _, window, cx| {
            this.open_models_for(chats::PickFor::Mate(choose.clone()), window, cx);
            cx.notify();
        })));
        let (ask, gone) = (mate.id.clone(), mate.id.clone());
        div()
            .flex()
            .flex_col()
            .gap(px(14.))
            .child(self.boxed(t, "Name", &fields.mate_name))
            .child(self.boxed(t, "Job", &fields.mate_job))
            .child(div().flex().flex_col().gap(px(4.)).child(div().text_size(px(12.)).text_color(t.muted).child("What it may do without asking")).child(modes))
            .child(div().flex().flex_col().gap(px(4.)).child(div().text_size(px(12.)).text_color(t.muted).child("Model")).child(models))
            .child(self.boxed(t, "Your notes for it, sent in every project", &fields.mate_memory))
            .when(mate.notes_in(&self.project_root).is_some(), |el| el.child(self.boxed(t, "What it learned in this project. You can edit it", &fields.mate_learned)))
            .child(self.boxed(t, "Ask this teammate something", &fields.note))
            .child(
                div()
                    .flex()
                    .gap(px(8.))
                    .child(primary(t, "mate-ask", "Ask", !fields.note.read(cx).text().trim().is_empty()).on_click(cx.listener(move |this, _, window, cx| {
                        let text = this.crew.fields.note.update(cx, |input, cx| input.take_text(window, cx)).to_string();
                        if !text.trim().is_empty() {
                            this.flush_team();
                            this.api("POST", format!("/v1/teammates/{ask}/ask"), json!({ "text": text, "projectRoot": this.project_root }), "asked");
                        }
                        cx.notify();
                    })))
                    .child(div().flex_1())
                    .child(ghost(t, "mate-remove", "Remove teammate").text_color(t.danger).on_click(cx.listener(move |this, _, _, cx| {
                        this.crew.unsaved = None;
                        this.api("DELETE", format!("/v1/teammates/{gone}"), Value::Null, "removed");
                        cx.notify();
                    }))),
            )
            .into_any_element()
    }

    fn schedule_editor(&self, t: &Theme, flow: &Flow, cx: &mut Context<Self>) -> AnyElement {
        let now = flow.schedule.clone();
        let mut chips = div().flex().flex_wrap().items_center().gap(px(6.));
        let choices: [(&str, Option<u32>); 4] = [("Only when I start it", None), ("Every hour", Some(60)), ("Every 4 hours", Some(240)), ("Every day", Some(1440))];
        for (name, every) in choices {
            let on = match &now {
                None => every.is_none(),
                Some(schedule) => every.is_some() && schedule.every_minutes == every,
            };
            chips = chips.child(self.chip(t, format!("every-{}", every.unwrap_or(0)), name, on).on_click(cx.listener(move |this, _, _, cx| {
                let input = this.crew.fields.task.read(cx).text().to_string();
                if let Some(flow) = this.crew.current_mut() {
                    flow.schedule = every.map(|every| Schedule { every_minutes: Some(every), daily_at: None, input });
                }
                this.touch(Pick::Nothing);
                cx.notify();
            })));
        }
        let daily = now.as_ref().and_then(|schedule| schedule.daily_at.clone());
        let row = div()
            .flex()
            .items_center()
            .gap(px(6.))
            .child(div().w(px(90.)).rounded(px(widgets::R_SMALL)).border_1().border_color(t.line).overflow_hidden().child(self.crew.fields.time.clone()))
            .child(self.chip(t, "daily-at".into(), daily.map(|time| format!("Every day at {time}")).unwrap_or_else(|| "Every day at this time".into()), now.as_ref().is_some_and(|schedule| schedule.daily_at.is_some())).on_click(cx.listener(|this, _, _, cx| {
                let time = this.crew.fields.time.read(cx).text().trim().to_string();
                let input = this.crew.fields.task.read(cx).text().to_string();
                if !valid_time(&time) {
                    this.toast("Write the time as 09:30.", Tone::Danger);
                } else if let Some(flow) = this.crew.current_mut() {
                    flow.schedule = Some(Schedule { every_minutes: None, daily_at: Some(time), input });
                    this.touch(Pick::Nothing);
                }
                cx.notify();
            })));
        div()
            .flex()
            .flex_col()
            .gap(px(6.))
            .child(div().text_size(px(12.)).text_color(t.muted).child("When it runs"))
            .child(chips)
            .child(row)
            .when(now.is_some(), |el| {
                el.child(div().text_size(px(12.)).text_color(t.muted).child("It uses the task written above, runs only while InfaixCode's engine is on, and can cost money each time. Approvals nobody answers in 5 minutes count as no."))
            })
            .into_any_element()
    }

    fn run_view(&self, t: &Theme, flow: &Flow, cx: &mut Context<Self>) -> AnyElement {
        let fields = &self.crew.fields;
        let run = self.crew.run();
        let busy = run.is_some_and(Run::open);
        let mut out = div().flex().flex_col().gap(px(14.)).child(self.boxed(t, "Flow", &fields.flow_name)).child(self.boxed(t, "Task", &fields.task));
        out = out.child(
            div().flex().gap(px(8.)).child(match run.filter(|run| run.open()) {
                Some(run) => {
                    let id = run.id.clone();
                    ghost(t, "flow-stop", "Stop").on_click(cx.listener(move |this, _, _, cx| {
                        this.api("POST", format!("/v1/flow-runs/{id}/stop"), json!({}), "run");
                        cx.notify();
                    }))
                }
                None => primary(t, "flow-run", "Run", !flow.steps.is_empty()).on_click(cx.listener(|this, _, _, cx| {
                    this.crew.run_pick = None;
                    this.start_flow(cx);
                    cx.notify();
                })),
            })
            .child(div().flex_1())
            .child({
                let id = flow.id.clone();
                ghost(t, "flow-copy", "Make a copy").on_click(cx.listener(move |this, _, _, cx| {
                    this.flush_team();
                    this.api("POST", format!("/v1/flows/{id}/copy"), json!({}), "flow");
                    cx.notify();
                }))
            }),
        );
        let Some(run) = run else {
            return out.child(self.schedule_editor(t, flow, cx)).child(self.delete_flow(t, flow, cx)).into_any_element();
        };
        let (text, color) = status_look(t, &run.status);
        out = out.child(
            div()
                .flex()
                .items_center()
                .gap(px(8.))
                .pt(px(4.))
                .border_t_1()
                .border_color(t.line)
                .pt(px(12.))
                .child(div().flex_1().font_weight(FontWeight::SEMIBOLD).child(if busy { "This run".to_string() } else { format!("Run from {}", room_view::since(&run.started_at)) }))
                .when(run.scheduled, |el| el.child(div().text_size(px(12.)).text_color(t.muted).child("started by its schedule")))
                .child(tag(t, text, color)),
        );
        if let Some(reason) = &run.reason {
            out = out.child(div().text_size(px(12.)).text_color(t.muted).child(reason.clone()));
        }
        if let Some((cost, tokens)) = self.crew.costs.get(&run.id) {
            out = out.child(div().text_size(px(12.)).text_color(t.muted).child(format!("{} and {tokens:.0} tokens, from the gate's records", steps::money(*cost as f64))));
        }
        for step in &run.steps {
            let (text, color) = status_look(t, &step.status);
            let open = self.open_tools.contains(&(u64::MAX - step.n as u64));
            let key = u64::MAX - step.n as u64;
            let asking = step.status == "asking";
            let preview: String = step.output.lines().find(|line| !line.trim().is_empty()).unwrap_or("").chars().take(120).collect();
            let mut card = div().flex().flex_col().gap(px(6.)).p(px(10.)).rounded(px(widgets::R_CARD)).border_1().border_color(if asking { t.syn_number } else { t.line }).bg(t.bg_soft).child(
                control(t, SharedString::from(format!("result-{}", step.n)), format!("{} {text}. {}", run.title(&step.step_id), if open { "Hide result" } else { "Show result" }))
                    .flex()
                    .items_center()
                    .gap(px(8.))
                    .child(div().size(px(7.)).flex_none().rounded_full().bg(color))
                    .child(div().flex_1().truncate().text_size(px(13.)).child(run.title(&step.step_id)))
                    .child(div().text_size(px(11.)).text_color(color).child(text))
                    .on_click(cx.listener(move |this, _, _, cx| {
                        if !this.open_tools.remove(&key) {
                            this.open_tools.insert(key);
                        }
                        cx.notify();
                    })),
            );
            if !step.output.is_empty() {
                card = card.child(if open {
                    div().id(SharedString::from(format!("out-{}", step.n))).max_h(px(320.)).overflow_y_scroll().text_size(px(12.)).child(step.output.clone())
                } else {
                    div().id(SharedString::from(format!("out-{}", step.n))).text_size(px(12.)).text_color(t.muted).truncate().child(preview)
                });
            }
            if asking {
                let question = run.flow.steps.iter().find(|def| def.id == step.step_id).and_then(|def| def.prompt.clone()).unwrap_or_default();
                let answer = |el: gpui::Stateful<gpui::Div>, approved: bool, cx: &mut Context<Self>| {
                    let (id, n) = (run.id.clone(), step.n);
                    el.on_click(cx.listener(move |this: &mut Self, _: &gpui::ClickEvent, window, cx| {
                        let note = this.crew.fields.note.update(cx, |input, cx| input.take_text(window, cx)).to_string();
                        this.api("POST", format!("/v1/flow-runs/{id}/answer"), json!({ "step": n, "approved": approved, "note": note }), "run");
                        cx.notify();
                    }))
                };
                card = card
                    .child(div().text_size(px(13.)).child(question))
                    .child(self.boxed(t, "Note", &fields.note))
                    .child(div().flex().gap(px(8.)).child(answer(primary(t, "flow-yes", "Approve", true), true, cx)).child(answer(ghost(t, "flow-no", "Send back"), false, cx)));
            }
            if let Some(session) = step.session_id.clone() {
                card = card.child(control(t, SharedString::from(format!("follow-{}", step.n)), "Open the conversation").self_start().text_size(px(12.)).text_color(t.accent).child("Open the conversation").on_click(cx.listener(move |this, _, _, cx| {
                    this.open_session(session.clone());
                    this.set_tab(Tab::Dev);
                    cx.notify();
                })));
            }
            out = out.child(card);
        }
        if matches!(run.status.as_str(), "failed" | "stopped") {
            let id = run.id.clone();
            out = out.child(ghost(t, "flow-retry", "Try the failed step again").self_start().tooltip(tip(t, "Keeps the results of the steps that worked")).on_click(cx.listener(move |this, _, _, cx| {
                this.api("POST", format!("/v1/flow-runs/{id}/retry"), json!({}), "run");
                cx.notify();
            })));
        }
        if !busy {
            out = out.children(self.run_list(t, flow, &run.id, cx)).child(self.schedule_editor(t, flow, cx)).child(self.delete_flow(t, flow, cx));
        }
        out.into_any_element()
    }

    pub(crate) fn team_view(&self, t: &Theme, cx: &mut Context<Self>) -> AnyElement {
        if !self.crew.loaded {
            return div().size_full().p(px(20.)).child(self.load_state(t, "team", "Loading your team.", cx)).into_any_element();
        }
        let flow = self.crew.current().filter(|_| !self.crew.gallery);
        let add = |id: &'static str, name: &'static str, hint: &'static str, kind: &'static str, cx: &mut Context<Self>| {
            ghost(t, id, name).px(px(8.)).py(px(3.)).text_size(px(12.)).tooltip(tip(t, hint)).on_click(cx.listener(move |this, _, _, cx| {
                this.add_step(kind, cx);
                cx.notify();
            }))
        };
        let middle = match flow {
            Some(flow) => div()
                .flex_1()
                .min_w_0()
                .flex()
                .flex_col()
                .child(
                    div()
                        .h(px(40.))
                        .flex_none()
                        .flex()
                        .items_center()
                        .gap(px(6.))
                        .px(px(12.))
                        .bg(t.bg_soft)
                        .border_b_1()
                        .border_color(t.line)
                        .child(add("add-agent", "Add agent step", "A teammate does something", "agent", cx))
                        .child(add("add-check", "Add check", "Run a command, and go two ways from there", "check", cx))
                        .child(add("add-ask", "Add your OK", "The flow waits for your answer", "approve", cx))
                        .child(div().flex_1())
                        .child(div().text_size(px(12.)).text_color(t.muted).truncate().child(if self.crew.unsaved.is_some() { "Saving" } else { "Drag from the dot under a step to join it to another" })),
                )
                .child(self.flow_canvas(t, flow, cx))
                .into_any_element(),
            None => self.flow_gallery(t, cx),
        };
        let side = match (&self.crew.pick, flow) {
            (Pick::Mate(id), _) => self.crew.mates.iter().find(|mate| mate.id == *id).map(|mate| ("Teammate", self.mate_editor(t, mate, cx))),
            (Pick::Step(id), Some(flow)) => flow.steps.iter().find(|step| step.id == *id).map(|step| ("Step", self.step_editor(t, flow, step, cx))),
            _ => None,
        };
        let picked = side.is_some();
        let side = side.or(flow.map(|flow| ("Run", self.run_view(t, flow, cx))));
        div()
            .size_full()
            .flex()
            .child(self.team_rail(t, cx))
            .child(middle)
            .children(side.map(|(name, body)| {
                div()
                    .w(px(340.))
                    .flex_none()
                    .flex()
                    .flex_col()
                    .border_l_1()
                    .border_color(t.line)
                    .child(
                        div().h(px(40.)).flex_none().flex().items_center().px(px(14.)).bg(t.bg_soft).border_b_1().border_color(t.line).child(div().flex_1().child(label(t, name))).when(picked, |el| {
                            el.child(ghost(t, "side-close", "Back to the run").px(px(8.)).py(px(2.)).text_size(px(12.)).on_click(cx.listener(|this, _, _, cx| {
                                this.pick(Pick::Nothing, cx);
                                cx.notify();
                            })))
                        }),
                    )
                    .child(div().id("team-side").flex_1().min_h_0().overflow_y_scroll().p(px(14.)).child(body))
            }))
            .into_any_element()
    }

    /// The two ways to work here, and whether folders run without a sandbox.
    /// Earlier runs of a flow: look at one again, or delete it.
    fn run_list(&self, t: &Theme, flow: &Flow, shown: &str, cx: &mut Context<Self>) -> Option<AnyElement> {
        let runs: Vec<&Run> = self.crew.runs.iter().filter(|run| run.flow_id == flow.id).take(12).collect();
        if runs.len() < 2 {
            return None;
        }
        let mut list = div().flex().flex_col().pt(px(12.)).border_t_1().border_color(t.line).child(div().pb(px(4.)).font_weight(FontWeight::SEMIBOLD).child("Earlier runs"));
        for run in runs {
            let (text, color) = status_look(t, &run.status);
            let (open, gone, hover) = (run.id.clone(), run.id.clone(), t.panel);
            let about = run.input.lines().next().filter(|line| !line.trim().is_empty()).unwrap_or("No task given").to_string();
            list = list.child(
                control(t, SharedString::from(format!("old-run-{open}")), format!("Show the run from {}", room_view::since(&run.started_at)))
                    .flex()
                    .items_center()
                    .gap(px(8.))
                    .px(px(6.))
                    .py(px(5.))
                    .rounded(px(widgets::R_SMALL))
                    .text_size(px(12.))
                    .when(run.id == shown, |el| el.bg(t.panel_2))
                    .hover(move |style| style.bg(hover))
                    .child(div().size(px(7.)).flex_none().rounded_full().bg(color))
                    .child(div().flex_1().min_w_0().truncate().child(about))
                    .child(div().flex_none().text_color(t.muted).child(format!("{text}, {}", room_view::since(&run.started_at))))
                    .child(control(t, SharedString::from(format!("run-gone-{gone}")), "Delete this run").px(px(5.)).text_color(t.muted).child("×").on_click(cx.listener(move |this, _, _, cx| {
                        cx.stop_propagation();
                        this.crew.runs.retain(|run| run.id != gone);
                        this.api("DELETE", format!("/v1/flow-runs/{gone}"), Value::Null, "removed");
                        this.want_cost();
                        cx.notify();
                    })))
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.crew.run_pick = Some(open.clone());
                        this.want_cost();
                        cx.notify();
                    })),
            );
        }
        Some(list.into_any_element())
    }

    fn delete_flow(&self, t: &Theme, flow: &Flow, cx: &mut Context<Self>) -> AnyElement {
        let gone = flow.id.clone();
        ghost(t, "flow-remove", "Delete flow")
            .text_color(t.danger)
            .self_start()
            .on_click(cx.listener(move |this, _, _, cx| {
                this.crew.unsaved = None;
                this.crew.flow = None;
                this.api("DELETE", format!("/v1/flows/{gone}"), Value::Null, "removed");
                cx.notify();
            }))
            .into_any_element()
    }

    pub(crate) fn cowork_switch(&self, t: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let place = self.crew.place;
        div()
            .h(px(40.))
            .flex_none()
            .flex()
            .items_center()
            .gap(px(6.))
            .px(px(14.))
            .border_b_1()
            .border_color(t.line)
            .child(self.chip(t, "view-team".into(), "Flows", place == Place::Flows).on_click(cx.listener(|this, _, _, cx| {
                this.crew.place = Place::Flows;
                cx.notify();
            })))
            .child(self.chip(t, "view-room".into(), "Room", place == Place::Room).tooltip(tip(t, "Everything your teammates did here, as one conversation")).on_click(cx.listener(|this, _, _, cx| {
                this.crew.place = Place::Room;
                this.crew.room_scroll.scroll_to_bottom();
                cx.notify();
            })))
            .child(self.chip(t, "view-loop".into(), "Goal loop", place == Place::Loop).tooltip(tip(t, "One agent keeps going until a check passes")).on_click(cx.listener(|this, _, _, cx| {
                this.crew.place = Place::Loop;
                cx.notify();
            })))
            .child(div().flex_1())
            .child(div().text_size(px(12.)).text_color(t.muted).child("Runs in your folder, not in a sandbox. Approvals stay on."))
            .into_any_element()
    }

    // ---------- tool servers (settings) ----------

    pub(crate) fn servers_setting(&self, t: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let mut list = div().flex().flex_col();
        let Some(servers) = &self.servers else {
            return div().py(px(10.)).child(self.load_state(t, "tools", "Loading tools.", cx)).into_any_element();
        };
        for server in servers {
            let text = |key: &str| server.get(key).and_then(Value::as_str).unwrap_or("").to_string();
            let flag = |key: &str| server.get(key).and_then(Value::as_bool).unwrap_or(false);
            let (name, title) = (text("name"), text("preset"));
            let title = if title.is_empty() { name.clone() } else { title };
            let (on, ask) = (flag("enabled"), flag("askFirst"));
            let count = server.get("tools").and_then(Value::as_array).map(Vec::len).unwrap_or(0);
            let (hint, color) = match text("state").as_str() {
                "ready" => (format!("Ready with {count} tools."), t.ok),
                "starting" => ("Starting. The first time, it is downloaded with npm.".into(), t.muted),
                "failed" => (format!("Did not start: {}", text("error")), t.danger),
                _ if name == "playwright" => ("Agents can open pages, click, type and take screenshots in a browser of their own. Your logins are not used.".into(), t.muted),
                _ => (text("command"), t.muted),
            };
            let (a, b) = (name.clone(), name.clone());
            list = list.child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(16.))
                    .py(px(10.))
                    .child(div().flex_1().min_w_0().child(div().child(title.clone())).child(div().text_size(px(12.)).text_color(color).child(hint)))
                    .child(toggle(t, SharedString::from(format!("server-{name}")), format!("Turn {title} on"), on).on_click(cx.listener(move |this, _, _, cx| {
                        this.api("PUT", format!("/v1/mcp/{a}"), json!({ "enabled": !on }), "server");
                        cx.notify();
                    }))),
            );
            if on {
                list = list.child(
                    div()
                        .flex()
                        .items_center()
                        .gap(px(16.))
                        .pl(px(16.))
                        .pb(px(10.))
                        .child(div().flex_1().child("Ask me before each use").child(div().text_size(px(12.)).text_color(if ask { t.muted } else { t.danger }).child(if ask {
                            "You see and approve every call."
                        } else {
                            "Agents use it without asking. A page they read could trick them into sending data out."
                        })))
                        .child(toggle(t, SharedString::from(format!("server-ask-{b}")), "Ask me before each use", ask).on_click(cx.listener(move |this, _, _, cx| {
                            this.api("PUT", format!("/v1/mcp/{b}"), json!({ "askFirst": !ask }), "server");
                            cx.notify();
                        }))),
                );
            }
        }
        list.child(div().py(px(6.)).text_size(px(12.)).text_color(t.muted).child("Other MCP servers can be added with infaix mcp add in the terminal.")).into_any_element()
    }
}

fn valid_time(text: &str) -> bool {
    match text.split_once(':') {
        Some((h, m)) => h.len() == 2 && m.len() == 2 && h.parse::<u8>().is_ok_and(|h| h < 24) && m.parse::<u8>().is_ok_and(|m| m < 60),
        None => false,
    }
}

#[cfg(test)]
mod tests {
    use super::{Flow, Run, free_spot, starter, valid_time};
    use serde_json::json;

    #[test]
    fn reads_and_writes_what_the_engine_uses() {
        let raw = json!({ "id": "f", "name": "F", "projectRoot": "/p", "steps": [{ "id": "a", "kind": "agent", "title": "A", "x": 10, "y": 20, "teammateId": "m", "prompt": "do" }], "lines": [{ "from": "a", "to": "b", "on": "fail" }], "schedule": { "everyMinutes": 60, "input": "x" } });
        let flow: Flow = serde_json::from_value(raw.clone()).unwrap();
        assert_eq!(flow.steps[0].teammate_id.as_deref(), Some("m"));
        let back = json!(flow);
        assert_eq!((&back["lines"], &back["schedule"], &back["steps"][0]["teammateId"]), (&raw["lines"], &raw["schedule"], &raw["steps"][0]["teammateId"]));
        let run: Run = serde_json::from_value(json!({ "id": "r", "flowId": "f", "status": "asking", "flow": raw, "steps": [{ "n": 1, "stepId": "a", "status": "asking" }] })).unwrap();
        assert!(run.open());
        assert_eq!(run.title("a"), "A");
    }

    #[test]
    fn lines_do_not_run_behind_their_own_steps() {
        let (steps, lines) = starter(["b", "r"]);
        for line in &lines {
            let find = |id: &str| steps.iter().find(|step| step.id == id).unwrap();
            let [a, b, c, d, _] = super::route(find(&line.from), find(&line.to), &line.on);
            for n in 1..40 {
                let (t, u) = (n as f32 / 40., 1. - n as f32 / 40.);
                let mix = |a: f32, b: f32, c: f32, d: f32| u * u * u * a + 3. * u * u * t * b + 3. * u * t * t * c + t * t * t * d;
                let (x, y) = (mix(a.0, b.0, c.0, d.0), mix(a.1, b.1, c.1, d.1));
                let hidden = steps.iter().find(|step| x > step.x + 1. && x < step.x + super::NODE_W - 1. && y > step.y + 1. && y < step.y + super::NODE_H - 1.);
                assert!(hidden.is_none(), "{} to {} runs behind {}", line.from, line.to, hidden.unwrap().id);
            }
        }
    }

    #[test]
    fn the_starter_flow_is_complete_and_new_steps_do_not_overlap() {
        let (steps, lines) = starter(["b", "r"]);
        assert!(lines.iter().all(|line| [&line.from, &line.to].iter().all(|id| steps.iter().any(|step| step.id == **id))));
        let (_, y) = free_spot(&steps);
        assert!(steps.iter().all(|step| step.y + super::NODE_H < y));
        assert_eq!(["09:30", "24:00", "9:30", "0930"].map(valid_time), [true, false, false, false]);
    }
}
