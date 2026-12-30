use serde_json::Value;
use std::io::{BufRead, BufReader};
use std::sync::mpsc::Sender;
use std::thread;
use std::time::Duration;
use ureq::Agent;

pub fn parse_sse_block(block: &str) -> Option<Value> {
    let mut data = String::new();
    for line in block.lines() {
        if let Some(rest) = line.strip_prefix("data:") {
            if !data.is_empty() {
                data.push('\n');
            }
            data.push_str(rest.trim());
        }
    }
    if data.is_empty() {
        return None;
    }
    serde_json::from_str(&data).ok()
}

/// A block without data only says where the stream is, so a break before the first event loses nothing.
fn place_in_stream(block: &str) -> Option<String> {
    if block.lines().any(|line| line.starts_with("data:")) {
        return None;
    }
    block.lines().find_map(|line| line.strip_prefix("id:")).map(|id| id.trim().to_string()).filter(|id| !id.is_empty())
}

pub fn spawn_sse(port: u16, token: String, since: Option<String>, tx: Sender<Value>) {
    let (ready_tx, ready_rx) = std::sync::mpsc::channel();
    thread::spawn(move || {
        let agent: Agent = Agent::config_builder()
            .timeout_global(None)
            .http_status_as_error(false)
            .build()
            .into();
        // Without a place to start from the engine would send the oldest events of every chat.
        let mut last_id = since.or_else(|| Some("now".into()));
        let mut announced = false;
        loop {
            let mut url = format!("http://127.0.0.1:{port}/v1/events");
            if let Some(id) = last_id.as_ref().filter(|value| !value.is_empty()) {
                url.push_str(&format!("?since={}", urlencoding_lite(id)));
            }
            let response = agent
                .get(&url)
                .header("Authorization", format!("Bearer {token}"))
                .call();
            let Ok(mut response) = response else {
                thread::sleep(Duration::from_millis(400));
                continue;
            };
            if response.status().as_u16() != 200 {
                thread::sleep(Duration::from_millis(400));
                continue;
            }
            if !announced {
                let _ = ready_tx.send(());
                announced = true;
            }
            let reader = BufReader::new(response.body_mut().as_reader());
            let mut block = String::new();
            for line in reader.lines() {
                let Ok(line) = line else { break };
                if line.is_empty() {
                    if let Some(place) = place_in_stream(&block) {
                        last_id = Some(place);
                    }
                    if let Some(event) = parse_sse_block(&block) {
                        if event.get("durable").and_then(Value::as_bool).unwrap_or(false) {
                            if let Some(id) = event.get("id").and_then(Value::as_str) {
                                last_id = Some(id.to_string());
                            }
                        }
                        if tx.send(event).is_err() {
                            return;
                        }
                    }
                    block.clear();
                } else {
                    block.push_str(&line);
                    block.push('\n');
                }
            }
            thread::sleep(Duration::from_millis(250));
        }
    });
    let _ = ready_rx.recv_timeout(Duration::from_secs(8));
}

fn urlencoding_lite(value: &str) -> String {
    let mut out = String::new();
    for byte in value.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => out.push(byte as char),
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_data_event() {
        let event = parse_sse_block("id: 1\ndata: {\"type\":\"agent.settled\",\"payload\":{\"ok\":true}}\n").unwrap();
        assert_eq!(event["type"], "agent.settled");
        assert_eq!(event["payload"]["ok"], true);
    }

    #[test]
    fn remembers_a_place_without_an_event() {
        assert_eq!(place_in_stream("id: 01ABC\n").as_deref(), Some("01ABC"));
        assert_eq!(place_in_stream("id: 01ABC\ndata: {}\n"), None, "live events are not stored, so they are no place to go on from");
        assert_eq!(place_in_stream(": ping\n"), None);
    }

    #[test]
    fn ignores_comment_pings() {
        assert!(parse_sse_block(": ping\n").is_none());
    }
}
