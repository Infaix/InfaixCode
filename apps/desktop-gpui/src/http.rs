use crate::discovery::Discovery;
use serde_json::Value;
use std::time::Duration;
use ureq::Agent;

pub struct Client {
    pub discovery: Discovery,
    agent: Agent,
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

    fn url(&self, path: &str) -> String {
        format!("http://127.0.0.1:{}{path}", self.discovery.port)
    }

    pub fn request(&self, method: &str, path: &str, body: Option<Value>) -> Result<Value, String> {
        let url = self.url(path);
        let auth = format!("Bearer {}", self.discovery.token);
        let mut response = match (method, body) {
            ("GET", _) => self
                .agent
                .get(&url)
                .header("Authorization", &auth)
                .call()
                .map_err(|err| err.to_string())?,
            ("POST", Some(payload)) => self
                .agent
                .post(&url)
                .header("Authorization", &auth)
                .header("Content-Type", "application/json")
                .send_json(&payload)
                .map_err(|err| err.to_string())?,
            ("POST", None) => self
                .agent
                .post(&url)
                .header("Authorization", &auth)
                .send_empty()
                .map_err(|err| err.to_string())?,
            ("PUT", Some(payload)) => self
                .agent
                .put(&url)
                .header("Authorization", &auth)
                .header("Content-Type", "application/json")
                .send_json(&payload)
                .map_err(|err| err.to_string())?,
            ("DELETE", _) => self
                .agent
                .delete(&url)
                .header("Authorization", &auth)
                .call()
                .map_err(|err| err.to_string())?,
            _ => return Err(format!("unsupported method {method}")),
        };
        let status = response.status().as_u16();
        let text = response
            .body_mut()
            .read_to_string()
            .map_err(|err| err.to_string())?;
        let data = if text.trim().is_empty() {
            Value::Null
        } else {
            serde_json::from_str(&text).unwrap_or(Value::String(text.clone()))
        };
        if !(200..300).contains(&status) {
            let message = data
                .pointer("/error/message")
                .and_then(Value::as_str)
                .unwrap_or("request failed");
            return Err(format!("{message} ({status})"));
        }
        Ok(data)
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

pub fn json_str(value: &Value, key: &str) -> String {
    value
        .get(key)
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string()
}
