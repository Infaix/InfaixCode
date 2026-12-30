use crate::discovery::Discovery;
use serde_json::Value;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use ureq::Agent;

/// The library stops at 10 MB, and a long chat is longer than that.
const MOST_BYTES: u64 = 512 * 1024 * 1024;

pub struct Client {
    pub discovery: Discovery,
    agent: Agent,
}

fn plain(err: ureq::Error) -> String {
    match err {
        ureq::Error::Timeout(_) => "the engine did not answer in time".into(),
        ureq::Error::ConnectionFailed => "the engine is not running".into(),
        ureq::Error::Io(err) if err.kind() == std::io::ErrorKind::ConnectionRefused => "the engine is not running".into(),
        other => other.to_string(),
    }
}

#[allow(dead_code)]
impl Client {
    pub fn new(discovery: Discovery) -> Self {
        let agent = Agent::config_builder()
            .timeout_global(Some(Duration::from_secs(30)))
            .http_status_as_error(false)
            .build()
            .into();
        Self { discovery, agent }
    }

    /// The same connection details with time for a push or a long answer.
    pub fn patient(&self) -> Self {
        let agent = Agent::config_builder().timeout_global(Some(Duration::from_secs(200))).http_status_as_error(false).build().into();
        Self { discovery: self.discovery.clone(), agent }
    }

    fn url(&self, path: &str) -> String {
        format!("http://127.0.0.1:{}{path}", self.discovery.port)
    }

    pub fn request(&self, method: &str, path: &str, body: Option<Value>) -> Result<Value, String> {
        let (status, text) = self.exchange(method, path, body, None)?;
        answer(status, text)
    }

    /// A POST that must not happen twice, such as sending a message. When the connection drops or times out it is
    /// sent once more under the same key, and the engine answers a repeat with the first result.
    pub fn post_once(&self, path: &str, body: Value) -> Result<Value, String> {
        let key = new_key();
        let (status, text) = self
            .exchange("POST", path, Some(body.clone()), Some(&key))
            .or_else(|_| self.exchange("POST", path, Some(body), Some(&key)))?;
        answer(status, text)
    }

    /// One request. An error here means no answer arrived; an engine error comes back as its status.
    fn exchange(&self, method: &str, path: &str, body: Option<Value>, key: Option<&str>) -> Result<(u16, String), String> {
        let url = self.url(path);
        let auth = format!("Bearer {}", self.discovery.token);
        let mut response = match (method, body) {
            ("GET", _) => self
                .agent
                .get(&url)
                .header("Authorization", &auth)
                .call()
                .map_err(plain)?,
            ("POST", Some(payload)) => self
                .agent
                .post(&url)
                .header("Authorization", &auth)
                .header("Content-Type", "application/json")
                .header("Idempotency-Key", key.unwrap_or(""))
                .send_json(&payload)
                .map_err(plain)?,
            ("POST", None) => self
                .agent
                .post(&url)
                .header("Authorization", &auth)
                .send_empty()
                .map_err(plain)?,
            ("PUT", Some(payload)) => self
                .agent
                .put(&url)
                .header("Authorization", &auth)
                .header("Content-Type", "application/json")
                .send_json(&payload)
                .map_err(plain)?,
            ("DELETE", _) => self
                .agent
                .delete(&url)
                .header("Authorization", &auth)
                .call()
                .map_err(plain)?,
            _ => return Err(format!("unsupported method {method}")),
        };
        let status = response.status().as_u16();
        let text = response
            .body_mut()
            .with_config()
            .limit(MOST_BYTES)
            .read_to_string()
            .map_err(plain)?;
        Ok((status, text))
    }

    pub fn get(&self, path: &str) -> Result<Value, String> {
        self.request("GET", path, None)
    }

    pub fn post(&self, path: &str, body: Value) -> Result<Value, String> {
        self.request("POST", path, Some(body))
    }

    pub fn post_empty(&self, path: &str) -> Result<Value, String> {
        self.request("POST", path, None)
    }

    pub fn put(&self, path: &str, body: Value) -> Result<Value, String> {
        self.request("PUT", path, Some(body))
    }

    pub fn delete(&self, path: &str) -> Result<Value, String> {
        self.request("DELETE", path, None)
    }
}

fn answer(status: u16, text: String) -> Result<Value, String> {
    let data = if text.trim().is_empty() {
        Value::Null
    } else {
        serde_json::from_str(&text).unwrap_or(Value::String(text))
    };
    if !(200..300).contains(&status) {
        let message = data.pointer("/error/message").and_then(Value::as_str).unwrap_or("request failed");
        return Err(format!("{message} ({status})"));
    }
    Ok(data)
}

/// Unique on this computer: the clock, this process, and a counter.
fn new_key() -> String {
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let nanos = SystemTime::now().duration_since(UNIX_EPOCH).map(|age| age.as_nanos()).unwrap_or(0);
    format!("{nanos:x}-{:x}-{:x}", std::process::id(), NEXT.fetch_add(1, Ordering::Relaxed))
}

pub fn json_str(value: &Value, key: &str) -> String {
    value
        .get(key)
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string()
}
