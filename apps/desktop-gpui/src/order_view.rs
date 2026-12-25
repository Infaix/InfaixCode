//! Automatic: the user's order of models. The engine keeps it and goes on with the next one when a model cannot answer.
use super::*;

/// The model name that stands for the whole order.
pub(crate) const AUTO: &str = "auto";

/// Words that ask the agent to go on after its last turn did not finish.
pub(crate) const CONTINUE: &str = "Continue from where you stopped.";

/// A failed turn, or a message that was not sent: the note under it that offers a way on, the model to go on with,
/// and the words to send when the button is used.
#[derive(Clone, PartialEq, Debug)]
pub(crate) struct Stuck {
    /// The id of the note under the failed turn.
    pub line: u64,
    /// A model route, or `AUTO` to ask the whole order again.
    pub route: String,
    /// The message that was not sent, or `CONTINUE`.
    pub say: String,
    /// `AUTO`: the wake is on its way; the words go out when it succeeds.
    pub waking: bool,
    /// The note under it was written here for a send the engine refused, not by the engine: it goes with the resend.
    pub unsent: bool,
}

impl Stuck {
    /// A turn a model could not answer. With `AUTO`, every model is asked again before the agent goes on.
    pub(crate) fn after(line: u64, route: String) -> Self {
        Stuck { line, route, say: CONTINUE.into(), waking: false, unsent: false }
    }

    /// A message the engine did not take because every model was resting. "Try again now" sends it again.
    pub(crate) fn unsent(line: u64, say: String) -> Self {
        Stuck { line, route: AUTO.into(), say, waking: false, unsent: true }
    }
}

#[derive(Clone, Default, PartialEq, Debug)]
pub(crate) struct Step {
    pub route: String,
    /// Why it is not asked right now, in a few words. Empty when it can be asked.
    pub resting: String,
}

#[derive(Default)]
pub(crate) struct Order {
    pub steps: Vec<Step>,
    /// The model that is being tried before it joins.
    pub trying: Option<String>,
    pub said: Option<(bool, String)>,
    /// The last message of this agent went out on Automatic.
    pub in_use: bool,
    /// After a model could not answer: the note about it and the way on. AUTO asks the whole order again.
    pub stuck: Option<Stuck>,
}

impl Order {
    /// Whether the last message in a stored transcript went out on Automatic. A chat you open uses the order if
    /// its last message did.
    pub(crate) fn last_sent_auto(events: &[Value]) -> bool {
        events
            .iter()
            .rev()
            .find(|event| event.get("type").and_then(Value::as_str) == Some("message.user") && event.pointer("/payload/during").is_none())
            .and_then(|event| event.pointer("/payload/auto"))
            .and_then(Value::as_bool)
            .unwrap_or(false)
    }

    /// The wake for "Try again now" succeeded: the button is taken, with the words to send now. A wake that belongs
    /// to no button on screen any more sends nothing.
    pub(crate) fn woken(&mut self) -> Option<Stuck> {
        if !self.stuck.as_ref().is_some_and(|stuck| stuck.route == AUTO && stuck.waking) {
            return None;
        }
        self.stuck.take().map(|mut stuck| {
            stuck.waking = false;
            stuck
        })
    }
}

pub(crate) fn auto_row() -> ModelRow {
    ModelRow { route: AUTO.into(), label: "Automatic".into(), free: false, context: None, price_in: None, price_out: None, efforts: Vec::new(), effort_default: None, effort: None }
}

pub(crate) fn read_order(body: &Value) -> Vec<Step> {
    body["order"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|row| {
            let until = row["time"].as_str().map(|at| format!(" until {at}")).unwrap_or_default();
            let resting = match row["why"].as_str() {
                None => String::new(),
                Some("busy" | "used_up") => format!("resting{until}"),
                Some("down") => format!("not reachable, waiting{until}"),
                Some("key_refused") => "key refused".into(),
                Some("gone") => "no longer offered".into(),
                Some(_) => "check its key and plan".into(),
            };
            Some(Step { route: row["model"].as_str()?.to_string(), resting })
        })
        .collect()
}

/// The one to go on with after `failed`: the next one that can be asked, else any other that can.
pub(crate) fn next_after(steps: &[Step], failed: &str) -> Option<String> {
    let at = steps.iter().position(|step| step.route == failed).map_or(0, |at| at + 1);
    steps[at..].iter().chain(&steps[..at]).find(|step| step.resting.is_empty() && step.route != failed).map(|step| step.route.clone())
}

pub(crate) fn moved(steps: &[Step], at: usize, by: i32) -> Vec<String> {
    let mut routes: Vec<String> = steps.iter().map(|step| step.route.clone()).collect();
    let to = (at as i32 + by).clamp(0, routes.len() as i32 - 1) as usize;
    let route = routes.remove(at);
    routes.insert(to, route);
    routes
}

impl Shell {
    pub(crate) fn load_order(&mut self) {
        self.send_cmd(Cmd::Side { method: "GET", path: "/v1/models/order".into(), body: Value::Null, what: "order".into() });
    }

    fn save_order(&mut self, routes: Vec<String>) {
        self.send_cmd(Cmd::Side { method: "PUT", path: "/v1/models/order".into(), body: json!({ "order": routes }), what: "order".into() });
    }

    /// A model joins the order only after it answered and used a tool: the lists do not say which can.
    pub(crate) fn try_for_order(&mut self, route: String) {
        if self.order.steps.iter().any(|step| step.route == route) {
            return self.toast("That model is already in your order.", Tone::Info);
        }
        if self.order.trying.is_none() {
            self.order.said = None;
            self.order.trying = Some(route.clone());
            self.send_cmd(Cmd::Side { method: "POST", path: "/v1/models/order/try".into(), body: json!({ "model": route }), what: "order-tried".into() });
        }
    }

    pub(crate) fn order_answer(&mut self, what: &str, answer: Result<Value, String>, cx: &mut Context<Self>) {
        match (what, answer) {
            ("order", Ok(body)) => self.order.steps = read_order(&body),
            ("order", Err(err)) => self.toast(format!("The order was not read or saved: {err}"), Tone::Danger),
            ("order-tried", answer) => {
                let route = self.order.trying.take().unwrap_or_default();
                let (ok, said) = match answer {
                    Ok(body) => (body["ok"].as_bool() == Some(true), body["detail"].as_str().unwrap_or("").to_string()),
                    Err(err) => (false, err),
                };
                if ok {
                    let mut routes: Vec<String> = self.order.steps.iter().map(|step| step.route.clone()).collect();
                    routes.push(route);
                    self.save_order(routes);
                }
                self.order.said = Some((ok, if ok { format!("{said}. It is in your order now.") } else { format!("Not added. {said}.") }));
            }
            ("order-woken", Ok(_)) => {
                self.load_order();
                let Some(stuck) = self.order.woken() else { return };
                // Every model can be asked again: send the words the button kept, once.
                if let Some(at) = self.models.iter().position(|row| row.route == AUTO) {
                    self.select_model(at);
                }
                self.take_from_box(&stuck.say, cx);
                self.retry(stuck, cx);
            }
            ("order-woken", Err(err)) => {
                // Nothing was sent: the button stays for another try.
                if let Some(stuck) = self.order.stuck.as_mut() {
                    stuck.waking = false;
                }
                self.toast(format!("The models could not be asked again: {err}"), Tone::Danger);
            }
            _ => {}
        }
    }

    /// Goes on after a model could not answer, with the model on the button. For AUTO, every model is asked again
    /// first, and the answer to that sends the words the button kept.
    pub(crate) fn go_on(&mut self, route: String, cx: &mut Context<Self>) {
        if route == AUTO {
            let Some(stuck) = self.order.stuck.as_mut().filter(|stuck| stuck.route == AUTO) else { return };
            if stuck.waking {
                return;
            }
            stuck.waking = true;
            return self.send_cmd(Cmd::Side { method: "POST", path: "/v1/models/order/wake".into(), body: json!({}), what: "order-woken".into() });
        }
        let Some(at) = self.models.iter().position(|row| row.route == route) else {
            return self.toast("That model is no longer on the list. Choose another one.", Tone::Danger);
        };
        let Some(stuck) = self.order.stuck.take_if(|stuck| stuck.route == route) else { return };
        self.select_model(at);
        self.retry(stuck, cx);
    }

    /// Sends the words a stuck button kept. When the engine cannot take them now, the button stays and the words
    /// wait in the message box if it is empty.
    fn retry(&mut self, stuck: Stuck, cx: &mut Context<Self>) {
        if !self.send_text(stuck.say.clone(), cx) {
            self.put_words(&stuck.say, cx);
            self.order.stuck = Some(stuck);
            return;
        }
        // The note written here after a refused send is replaced by the message itself.
        if stuck.unsent {
            self.lines.retain(|line| line.id != stuck.line);
        }
    }

    /// Puts words in the message box when it is empty, marked as not typed by hand when they were not.
    fn put_words(&mut self, words: &str, cx: &mut Context<Self>) {
        if !self.composer.read(cx).text().trim().is_empty() {
            return;
        }
        let words = if self.typed.contains(words) { words.to_string() } else { agent_edits::harmless(words) };
        self.composer.update(cx, |input, cx| input.set_text(&words, cx));
    }

    /// Takes the words out of the message box when they are the ones that are about to be sent again.
    fn take_from_box(&mut self, words: &str, cx: &mut Context<Self>) {
        let kept = self.composer.read(cx).text().trim().to_string();
        if !kept.is_empty() && (kept == words.trim() || kept == agent_edits::harmless(words).trim()) {
            self.composer.update(cx, |input, cx| input.set_text("", cx));
        }
    }

    pub(crate) fn stuck_button(&self, t: &Theme, line: u64, cx: &mut Context<Self>) -> Option<AnyElement> {
        let stuck = self.order.stuck.as_ref().filter(|stuck| stuck.line == line)?;
        let route = stuck.route.clone();
        let text = if route == AUTO { "Try again now".to_string() } else { format!("Go on with {}", self.model_name(&route)) };
        Some(
            ghost(t, "go-on", text)
                .self_start()
                .text_color(t.text)
                .tooltip(tip(t, if route == AUTO { "Asks every model in your order again, also those that said to wait" } else { "Asks this model to continue from here. It gets the whole conversation" }))
                .on_click(cx.listener(move |this, _, _, cx| {
                    this.go_on(route.clone(), cx);
                    cx.notify();
                }))
                .into_any_element(),
        )
    }

    pub(crate) fn model_name(&self, route: &str) -> String {
        self.models.iter().find(|row| row.route == route).map(|row| row.label.clone()).unwrap_or_else(|| route.split_once('/').map_or(route, |(_, name)| name).to_string())
    }

    pub(crate) fn order_section(&self, t: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let small = |id: String, text: &'static str| ghost(t, SharedString::from(id), text).px(px(10.)).py(px(4.)).text_size(px(12.));
        let last = self.order.steps.len().saturating_sub(1);
        let mut list = div().flex().flex_col();
        for (at, step) in self.order.steps.iter().enumerate() {
            let name = self.model_name(&step.route);
            let from = models_view::provider_name(step.route.split('/').next().unwrap_or(""));
            let shift = |by: i32| {
                cx.listener(move |this: &mut Self, _: &gpui::ClickEvent, _: &mut Window, cx: &mut Context<Self>| {
                    if at < this.order.steps.len() {
                        this.save_order(moved(&this.order.steps, at, by));
                    }
                    cx.notify();
                })
            };
            list = list.child(self.setting_row(
                t,
                &format!("{}. {name}", at + 1),
                &if step.resting.is_empty() { from } else { format!("{from}, {}", step.resting) },
                div()
                    .flex()
                    .flex_none()
                    .gap(px(6.))
                    .when(at > 0, |el| el.child(small(format!("order-up-{at}"), "Up").aria_label(format!("Move {name} up")).on_click(shift(-1))))
                    .when(at < last, |el| el.child(small(format!("order-down-{at}"), "Down").aria_label(format!("Move {name} down")).on_click(shift(1))))
                    .child(small(format!("order-gone-{at}"), "Remove").aria_label(format!("Remove {name} from your order")).on_click(cx.listener(move |this, _, _, cx| {
                        let routes = this.order.steps.iter().enumerate().filter(|(i, _)| *i != at).map(|(_, step)| step.route.clone()).collect();
                        this.save_order(routes);
                        cx.notify();
                    }))),
            ));
        }
        let trying = self.order.trying.is_some();
        div()
            .flex()
            .flex_col()
            .child(self.setting_row(
                t,
                "Automatic: your order",
                "Choose Automatic as the model, and when one reaches its limit or cannot answer, the next one goes on with the same chat. That provider then gets the whole conversation. Pay-per-use models are never used this way.",
                ghost(t, "order-add", if trying { "Trying it" } else { "Add a model" }).flex_none().on_click(cx.listener(|this, _, window, cx| {
                    if this.order.trying.is_none() {
                        this.open_models_for(chats::PickFor::Order, window, cx);
                    }
                    cx.notify();
                })),
            ))
            .when_some(self.order.trying.clone(), |el, route| el.child(div().py(px(6.)).text_size(px(12.)).text_color(t.muted).child(format!("Asking {} to use a tool. This can take a minute.", self.model_name(&route)))))
            .when_some(self.order.said.clone(), |el, (ok, text)| {
                el.child(widgets::control(t, "order-said", text.clone()).cursor_default().role(gpui::Role::Status).py(px(6.)).text_size(px(12.)).text_color(if ok { t.ok } else { t.danger }).child(text))
            })
            .when(self.order.steps.is_empty() && !trying, |el| el.child(div().py(px(6.)).text_size(px(13.)).text_color(t.muted).child("Nothing in it yet. Add the model you like best first.")))
            .child(list)
            .into_any_element()
    }
}

#[cfg(test)]
mod tests {
    use super::{Order, Step, moved, next_after, read_order};
    use serde_json::json;

    fn steps(rows: &[(&str, &str)]) -> Vec<Step> {
        rows.iter().map(|(route, resting)| Step { route: route.to_string(), resting: resting.to_string() }).collect()
    }

    #[test]
    fn reads_who_rests_and_until_when() {
        let rows = read_order(&json!({ "order": [{ "model": "a/1", "why": "used_up", "time": "14:30" }, { "model": "b/2" }, { "model": "c/3", "why": "key_refused", "time": "20:00" }] }));
        assert_eq!([&rows[0].resting, &rows[1].resting, &rows[2].resting], ["resting until 14:30", "", "key refused"]);
    }

    #[test]
    fn goes_on_with_the_next_that_can_answer() {
        let list = steps(&[("a", ""), ("b", "resting"), ("c", "")]);
        assert_eq!(next_after(&list, "a").as_deref(), Some("c"));
        assert_eq!(next_after(&list, "c").as_deref(), Some("a"), "round to the start");
        assert_eq!(next_after(&list, "other").as_deref(), Some("a"));
        assert_eq!(next_after(&steps(&[("a", "")]), "a"), None);
    }

    #[test]
    fn moves_within_the_list() {
        let list = steps(&[("a", ""), ("b", ""), ("c", "")]);
        assert_eq!(moved(&list, 2, -1), ["a", "c", "b"]);
        assert_eq!(moved(&list, 0, -1), ["a", "b", "c"]);
    }

    #[test]
    fn reads_whether_the_last_message_used_the_order() {
        let event = |kind: &str, auto: Option<bool>| {
            let payload = match auto {
                Some(auto) => json!({ "text": "hi", "auto": auto }),
                None => json!({ "text": "hi" }),
            };
            json!({ "type": kind, "payload": payload })
        };
        assert!(Order::last_sent_auto(&[event("message.user", Some(true))]));
        assert!(!Order::last_sent_auto(&[event("message.user", None)]));
        assert!(Order::last_sent_auto(&[event("message.user", None), event("agent.settled", None), event("message.user", Some(true))]), "the last message counts");
        assert!(!Order::last_sent_auto(&[event("message.user", Some(true)), event("message.user", None)]));
        assert!(!Order::last_sent_auto(&[event("agent.settled", None)]), "no message yet");
    }
}
