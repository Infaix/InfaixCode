//! Language servers: the programs that know a language's errors, types and definitions. They are the user's own
//! installs, found on PATH, and only start in a folder the user trusts, because they read and build its code.
//! Everything they send is outside text: it is shown, or used as a place in a file, and never run.
use crate::editor::{Choice, Problem};
use crate::term::PRIVATE_ENV;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::io::{BufRead, BufReader, Write};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::mpsc::{Receiver, Sender, channel};
use std::thread;

const MAX_MESSAGE: usize = 64_000_000;
/// Programs to try for each language, best first, and what to install when none is there.
const SERVERS: &[(&str, &[(&str, &[&str])], &str)] = &[
    ("rust", &[("rust-analyzer", &[])], "rustup component add rust-analyzer"),
    ("typescript", &[("typescript-language-server", &["--stdio"])], "npm install -g typescript typescript-language-server"),
    ("python", &[("pyright-langserver", &["--stdio"]), ("basedpyright-langserver", &["--stdio"]), ("pylsp", &[])], "npm install -g pyright"),
    ("go", &[("gopls", &[])], "go install golang.org/x/tools/gopls@latest"),
    ("c", &[("clangd", &[])], "Install clangd from llvm.org"),
];

/// Which server a language of the editor uses, and the id that server knows the file by.
pub fn server_of(lang: &str) -> Option<(&'static str, &'static str)> {
    Some(match lang {
        "Rust" => ("rust", "rust"),
        "TypeScript" => ("typescript", "typescript"),
        "TSX" => ("typescript", "typescriptreact"),
        "JavaScript" => ("typescript", "javascript"),
        "Python" => ("python", "python"),
        "Go" => ("go", "go"),
        "C" => ("c", "c"),
        _ => return None,
    })
}

pub fn hint(server: &str) -> &'static str {
    SERVERS.iter().find(|(name, _, _)| *name == server).map(|(_, _, hint)| *hint).unwrap_or("")
}

/// Looks through PATH only. The project's own folder is never searched.
fn find(program: &str) -> Option<PathBuf> {
    let ends: &[&str] = if cfg!(windows) { &["exe", "cmd"] } else { &[""] };
    std::env::split_paths(&std::env::var_os("PATH")?).filter(|dir| dir.is_absolute()).find_map(|dir| {
        ends.iter().map(|end| if end.is_empty() { dir.join(program) } else { dir.join(format!("{program}.{end}")) }).find(|file| file.is_file())
    })
}

pub fn uri(path: &str) -> String {
    let path = path.replace('\\', "/");
    let mut out = String::from(if path.starts_with('/') { "file://" } else { "file:///" });
    for byte in path.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' | b'/' => out.push(byte as char),
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}

pub fn path_of(uri: &str) -> Option<String> {
    let rest = uri.strip_prefix("file://")?.as_bytes();
    let mut out = Vec::new();
    let mut at = 0;
    while at < rest.len() {
        let hex = (rest[at] == b'%').then(|| rest.get(at + 1..at + 3)).flatten().and_then(|two| std::str::from_utf8(two).ok()).and_then(|two| u8::from_str_radix(two, 16).ok());
        out.push(hex.unwrap_or(rest[at]));
        at += if hex.is_some() { 3 } else { 1 };
    }
    let path = String::from_utf8(out).ok()?;
    // "/d:/a" is a Windows path with a slash too many.
    Some(if path.as_bytes().get(2) == Some(&b':') { path[1..].to_string() } else { path })
}

enum Ask {
    Start,
    Choices { editor: u64, edits: u64 },
    Hover { editor: u64, line: usize },
    Definition,
    References,
    Rename,
    Format { editor: u64, edits: u64 },
}

/// (start, end, new text), places as (line, UTF-16 column).
pub type ServerEdit = ((usize, usize), (usize, usize), String);

pub enum Told {
    Problems { path: String, list: Vec<Problem> },
    Choices { editor: u64, edits: u64, list: Vec<Choice> },
    Hover { editor: u64, line: usize, text: String },
    Place { path: String, line: usize },
    NoPlace,
    /// Every use of a name: file and line from 0.
    References(Vec<(String, usize)>),
    /// What to change to rename something, file by file.
    Rename(Vec<(String, Vec<ServerEdit>)>),
    Edits { editor: u64, edits: u64, list: Vec<ServerEdit> },
    Stopped { server: &'static str },
}

struct Server {
    out: Sender<Value>,
    child: Child,
    next: u64,
    pending: HashMap<u64, Ask>,
    ready: bool,
    /// Sent once the server has said hello.
    waiting: Vec<Value>,
    open: HashSet<String>,
    formats: bool,
}

pub struct Hub {
    root: String,
    servers: HashMap<&'static str, Server>,
    /// Not installed, or stopped too often. Not tried again until asked.
    pub given_up: HashMap<&'static str, String>,
    from: Receiver<(&'static str, Option<Value>)>,
    to: Sender<(&'static str, Option<Value>)>,
}

impl Hub {
    pub fn new(root: String) -> Self {
        let (to, from) = channel();
        Self { root, servers: HashMap::new(), given_up: HashMap::new(), from, to }
    }

    pub fn running(&self) -> Vec<&'static str> {
        self.servers.iter().filter(|(_, server)| server.ready).map(|(name, _)| *name).collect()
    }

    fn start(&mut self, name: &'static str) -> bool {
        if self.servers.contains_key(name) {
            return true;
        }
        if self.given_up.contains_key(name) {
            return false;
        }
        let known = SERVERS.iter().find(|(server, _, _)| *server == name);
        let found = known.and_then(|(_, programs, _)| programs.iter().find_map(|(program, args)| find(program).map(|file| (file, *args))));
        let Some((file, args)) = found else {
            self.given_up.insert(name, "not installed".into());
            return false;
        };
        match launch(name, &file, args, &self.root, self.to.clone()) {
            Ok(server) => {
                self.servers.insert(name, server);
                true
            }
            Err(err) => {
                self.given_up.insert(name, err);
                false
            }
        }
    }

    fn full(&self, path: &str) -> String {
        format!("{}/{path}", self.root.replace('\\', "/").trim_end_matches('/'))
    }

    fn tell(&mut self, name: &'static str, method: &str, params: Value) {
        if let Some(server) = self.servers.get_mut(name) {
            server.send(json!({ "jsonrpc": "2.0", "method": method, "params": params }));
        }
    }

    fn ask(&mut self, name: &'static str, method: &str, params: Value, ask: Ask) {
        if let Some(server) = self.servers.get_mut(name) {
            let id = server.number(ask);
            server.send(json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params }));
        }
    }

    /// Shows the server the text as it is now. Starts the server for the first file of its language.
    pub fn sync(&mut self, lang: &str, path: &str, version: u64, text: String) {
        let Some((name, id)) = server_of(lang) else { return };
        if !self.start(name) {
            return;
        }
        let uri = uri(&self.full(path));
        let fresh = self.servers.get_mut(name).is_some_and(|server| server.open.insert(uri.clone()));
        if fresh {
            self.tell(name, "textDocument/didOpen", json!({ "textDocument": { "uri": uri, "languageId": id, "version": version, "text": text } }));
        } else {
            self.tell(name, "textDocument/didChange", json!({ "textDocument": { "uri": uri, "version": version }, "contentChanges": [{ "text": text }] }));
        }
    }

    pub fn saved(&mut self, lang: &str, path: &str) {
        if let Some((name, _)) = server_of(lang) {
            let uri = uri(&self.full(path));
            self.tell(name, "textDocument/didSave", json!({ "textDocument": { "uri": uri } }));
        }
    }

    pub fn close(&mut self, lang: &str, path: &str) {
        let Some((name, _)) = server_of(lang) else { return };
        let uri = uri(&self.full(path));
        if self.servers.get_mut(name).is_some_and(|server| server.open.remove(&uri)) {
            self.tell(name, "textDocument/didClose", json!({ "textDocument": { "uri": uri } }));
        }
    }

    fn at(&self, path: &str, place: (usize, usize)) -> Value {
        json!({ "textDocument": { "uri": uri(&self.full(path)) }, "position": { "line": place.0, "character": place.1 } })
    }

    pub fn choices(&mut self, lang: &str, path: &str, place: (usize, usize), editor: u64, edits: u64) {
        if let Some((name, _)) = server_of(lang) {
            let params = self.at(path, place);
            self.ask(name, "textDocument/completion", params, Ask::Choices { editor, edits });
        }
    }

    pub fn hover(&mut self, lang: &str, path: &str, place: (usize, usize), editor: u64) {
        if let Some((name, _)) = server_of(lang) {
            let params = self.at(path, place);
            self.ask(name, "textDocument/hover", params, Ask::Hover { editor, line: place.0 });
        }
    }

    /// False when no server can answer.
    pub fn definition(&mut self, lang: &str, path: &str, place: (usize, usize)) -> bool {
        let Some((name, _)) = server_of(lang).filter(|(name, _)| self.servers.contains_key(name)) else { return false };
        let params = self.at(path, place);
        self.ask(name, "textDocument/definition", params, Ask::Definition);
        true
    }

    pub fn references(&mut self, lang: &str, path: &str, place: (usize, usize)) -> bool {
        let Some((name, _)) = server_of(lang).filter(|(name, _)| self.servers.contains_key(name)) else { return false };
        let mut params = self.at(path, place);
        params["context"] = json!({ "includeDeclaration": true });
        self.ask(name, "textDocument/references", params, Ask::References);
        true
    }

    pub fn rename(&mut self, lang: &str, path: &str, place: (usize, usize), to: &str) -> bool {
        let Some((name, _)) = server_of(lang).filter(|(name, _)| self.servers.contains_key(name)) else { return false };
        let mut params = self.at(path, place);
        params["newName"] = to.into();
        self.ask(name, "textDocument/rename", params, Ask::Rename);
        true
    }

    pub fn format(&mut self, lang: &str, path: &str, tab: usize, spaces: bool, editor: u64, edits: u64) -> bool {
        let Some((name, _)) = server_of(lang).filter(|(name, _)| self.servers.get(name).is_some_and(|server| server.ready && server.formats)) else { return false };
        let params = json!({ "textDocument": { "uri": uri(&self.full(path)) }, "options": { "tabSize": tab, "insertSpaces": spaces } });
        self.ask(name, "textDocument/formatting", params, Ask::Format { editor, edits });
        true
    }

    pub fn drain(&mut self) -> Vec<Told> {
        let mut told = Vec::new();
        while let Ok((name, message)) = self.from.try_recv() {
            let Some(message) = message else {
                if self.servers.remove(name).is_some() {
                    self.given_up.insert(name, "stopped".into());
                    told.push(Told::Stopped { server: name });
                }
                continue;
            };
            let Some(server) = self.servers.get_mut(name) else { continue };
            told.extend(server.take(&message));
        }
        told
    }
}

impl Server {
    fn number(&mut self, ask: Ask) -> u64 {
        self.next += 1;
        self.pending.insert(self.next, ask);
        self.next
    }

    fn send(&mut self, message: Value) {
        if self.ready {
            let _ = self.out.send(message);
        } else {
            // Each change carries the whole file, so while the server starts only the newest one per file is kept.
            if message["method"] == "textDocument/didChange" {
                let of = |message: &Value| message["params"]["textDocument"]["uri"].clone();
                self.waiting.retain(|old| old["method"] != "textDocument/didChange" || of(old) != of(&message));
            }
            self.waiting.push(message);
        }
    }

    fn take(&mut self, message: &Value) -> Option<Told> {
        let params = &message["params"];
        match (message["method"].as_str(), message.get("id")) {
            (Some(method), Some(id)) => {
                // The server asks us. Settings are empty, and it may not change files by itself.
                let result = match method {
                    "workspace/configuration" => Value::Array(vec![Value::Null; params["items"].as_array().map_or(1, Vec::len)]),
                    "workspace/applyEdit" => json!({ "applied": false }),
                    _ => Value::Null,
                };
                let _ = self.out.send(json!({ "jsonrpc": "2.0", "id": id, "result": result }));
                None
            }
            (Some("textDocument/publishDiagnostics"), None) => Some(Told::Problems { path: path_of(params["uri"].as_str()?)?, list: problems(&params["diagnostics"]) }),
            (Some(_), None) => None,
            (None, id) => {
                let ask = self.pending.remove(&id?.as_u64()?)?;
                self.answer(ask, &message["result"])
            }
        }
    }

    fn answer(&mut self, ask: Ask, result: &Value) -> Option<Told> {
        Some(match ask {
            Ask::Start => {
                self.formats = !matches!(result["capabilities"]["documentFormattingProvider"], Value::Null | Value::Bool(false));
                self.ready = true;
                let _ = self.out.send(json!({ "jsonrpc": "2.0", "method": "initialized", "params": {} }));
                for message in std::mem::take(&mut self.waiting) {
                    let _ = self.out.send(message);
                }
                return None;
            }
            Ask::Choices { editor, edits } => Told::Choices { editor, edits, list: choices(result) },
            Ask::Hover { editor, line } => Told::Hover { editor, line, text: hover_text(&result["contents"]) },
            Ask::Definition => {
                let first = if result.is_array() { &result[0] } else { result };
                let (uri, range) = if first["targetUri"].is_string() { (&first["targetUri"], &first["targetSelectionRange"]) } else { (&first["uri"], &first["range"]) };
                match uri.as_str().and_then(path_of) {
                    Some(path) => Told::Place { path, line: place(&range["start"]).0 },
                    None => Told::NoPlace,
                }
            }
            Ask::References => Told::References(result.as_array().into_iter().flatten().filter_map(|row| Some((path_of(row["uri"].as_str()?)?, place(&row["range"]["start"]).0))).collect()),
            Ask::Rename => {
                // Two shapes exist: one list per file, or a list of documents. Creating or moving files is not done here.
                let mut files: Vec<(String, Vec<ServerEdit>)> = Vec::new();
                for (uri, list) in result["changes"].as_object().into_iter().flatten() {
                    files.extend(path_of(uri).map(|path| (path, text_edits(list))));
                }
                for document in result["documentChanges"].as_array().into_iter().flatten() {
                    files.extend(document["textDocument"]["uri"].as_str().and_then(path_of).map(|path| (path, text_edits(&document["edits"]))));
                }
                Told::Rename(files)
            }
            Ask::Format { editor, edits } => Told::Edits { editor, edits, list: text_edits(result) },
        })
    }
}

fn text_edits(list: &Value) -> Vec<ServerEdit> {
    list.as_array().into_iter().flatten().map(|edit| (place(&edit["range"]["start"]), place(&edit["range"]["end"]), edit["newText"].as_str().unwrap_or("").to_string())).collect()
}

impl Drop for Server {
    fn drop(&mut self) {
        // Those that npm installs run inside a cmd.exe, and ending that alone would leave the server behind.
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            let windows = std::env::var("SystemRoot").unwrap_or_else(|_| "C:\\Windows".into());
            let _ = Command::new(format!("{windows}\\System32\\taskkill.exe")).args(["/T", "/F", "/PID", &self.child.id().to_string()]).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).creation_flags(0x0800_0000).status();
        }
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn launch(name: &'static str, file: &std::path::Path, args: &[&str], root: &str, to: Sender<(&'static str, Option<Value>)>) -> Result<Server, String> {
    let mut command = Command::new(file);
    command.args(args).current_dir(root).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null());
    for key in PRIVATE_ENV {
        command.env_remove(key);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    let mut child = command.spawn().map_err(|err| format!("did not start: {err}"))?;
    let (mut input, output) = (child.stdin.take().ok_or("no input")?, child.stdout.take().ok_or("no output")?);
    let (out, lines) = channel::<Value>();
    // Writing has a thread of its own: a server that is busy reading nothing would otherwise freeze the window.
    thread::spawn(move || {
        while let Ok(message) = lines.recv() {
            let text = message.to_string();
            if input.write_all(format!("Content-Length: {}\r\n\r\n{text}", text.len()).as_bytes()).and_then(|_| input.flush()).is_err() {
                return;
            }
        }
    });
    thread::spawn(move || {
        let mut reader = BufReader::new(output);
        while let Some(message) = read_message(&mut reader) {
            if to.send((name, Some(message))).is_err() {
                return;
            }
        }
        let _ = to.send((name, None));
    });
    let mut server = Server { out, child, next: 0, pending: HashMap::new(), ready: false, waiting: Vec::new(), open: HashSet::new(), formats: false };
    let id = server.number(Ask::Start);
    let folder = uri(root);
    let _ = server.out.send(json!({ "jsonrpc": "2.0", "id": id, "method": "initialize", "params": {
        "processId": std::process::id(),
        "rootUri": folder,
        "workspaceFolders": [{ "uri": folder, "name": "project" }],
        "capabilities": {
            "general": { "positionEncodings": ["utf-16"] },
            "workspace": { "configuration": true, "workspaceFolders": true },
            "textDocument": {
                "synchronization": { "didSave": true },
                "publishDiagnostics": {},
                "completion": { "completionItem": { "snippetSupport": true, "documentationFormat": ["plaintext"] } },
                "hover": { "contentFormat": ["plaintext", "markdown"] },
                "definition": { "linkSupport": true },
                "formatting": {},
            },
        },
    } }));
    Ok(server)
}

fn read_message(reader: &mut impl BufRead) -> Option<Value> {
    let mut length = 0;
    loop {
        let mut line = String::new();
        if reader.read_line(&mut line).ok()? == 0 {
            return None;
        }
        let line = line.trim();
        if line.is_empty() {
            if length > 0 {
                break;
            }
            continue;
        }
        if let Some((key, value)) = line.split_once(':')
            && key.eq_ignore_ascii_case("content-length")
        {
            length = value.trim().parse().ok().filter(|size| *size <= MAX_MESSAGE)?;
        }
    }
    let mut data = vec![0; length];
    reader.read_exact(&mut data).ok()?;
    serde_json::from_slice(&data).ok()
}

fn place(value: &Value) -> (usize, usize) {
    (value["line"].as_u64().unwrap_or(0) as usize, value["character"].as_u64().unwrap_or(0) as usize)
}

/// Errors and warnings. Hints are left out: they are advice, and there can be hundreds.
fn problems(list: &Value) -> Vec<Problem> {
    list.as_array()
        .into_iter()
        .flatten()
        .filter(|row| row["severity"].as_u64().unwrap_or(1) <= 2)
        .take(500)
        .map(|row| Problem {
            from: place(&row["range"]["start"]),
            to: place(&row["range"]["end"]),
            error: row["severity"].as_u64().unwrap_or(1) == 1,
            text: row["message"].as_str().unwrap_or("").chars().take(1500).collect(),
            source: row["source"].as_str().unwrap_or("").to_string(),
        })
        .collect()
}

fn choices(result: &Value) -> Vec<Choice> {
    let list = result.as_array().or_else(|| result["items"].as_array());
    list.into_iter()
        .flatten()
        .take(400)
        .filter_map(|row| {
            let label = row["label"].as_str()?.trim().to_string();
            let insert = row["textEdit"]["newText"].as_str().or(row["insertText"].as_str()).unwrap_or(&label).to_string();
            let kind = match row["kind"].as_u64().unwrap_or(0) {
                2 => "method",
                3 => "function",
                4 => "new",
                5 | 10 => "field",
                6 => "variable",
                7 | 22 => "type",
                8 => "trait",
                9 => "module",
                13 | 20 => "enum",
                14 => "keyword",
                15 => "snippet",
                21 => "constant",
                _ => "value",
            };
            Some(Choice { label, kind, detail: row["detail"].as_str().unwrap_or("").chars().take(120).collect(), insert, snippet: row["insertTextFormat"].as_u64() == Some(2) })
        })
        .collect()
}

/// Hover text without its Markdown marks.
fn hover_text(contents: &Value) -> String {
    let one = |value: &Value| value.as_str().or(value["value"].as_str()).unwrap_or("").to_string();
    let text = match contents {
        Value::Array(parts) => parts.iter().map(one).collect::<Vec<_>>().join("\n"),
        other => one(other),
    };
    text.lines().filter(|line| !line.trim_start().starts_with("```") && line.trim() != "---").collect::<Vec<_>>().join("\n").trim().to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{Duration, Instant};

    #[test]
    fn addresses_go_both_ways() {
        assert_eq!(uri("D:\\a b\\c.rs"), "file:///D%3A/a%20b/c.rs");
        assert_eq!(path_of("file:///d%3A/a%20b/%C3%A9.rs").as_deref(), Some("d:/a b/é.rs"));
        assert_eq!(path_of(&uri("/home/x.rs")).as_deref(), Some("/home/x.rs"));
        assert_eq!(path_of("https://x/y"), None);
        assert_eq!(path_of("file:///a%2").as_deref(), Some("/a%2"));
    }

    #[test]
    fn talks_to_a_server() {
        let node = find("node").expect("node is on PATH");
        let script = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fake-server.mjs");
        let root = env!("CARGO_MANIFEST_DIR").to_string();
        let mut hub = Hub::new(root.clone());
        hub.servers.insert("rust", launch("rust", &node, &[script], &root, hub.to.clone()).unwrap());
        hub.sync("Rust", "src/a.rs", 0, "a".into());
        for edit in 1..50 {
            hub.sync("Rust", "src/a.rs", edit, "b".into());
        }
        assert!(hub.servers["rust"].waiting.len() <= 2, "a slow start does not pile up whole files");
        hub.sync("Rust", "src/a.rs", 50, "let é = bad;".into());
        hub.choices("Rust", "src/a.rs", (0, 3), 7, 2);
        hub.hover("Rust", "src/a.rs", (0, 3), 7);
        assert!(hub.definition("Rust", "src/a.rs", (0, 3)));
        assert!(hub.references("Rust", "src/a.rs", (0, 3)) && hub.rename("Rust", "src/a.rs", (0, 3), "new"));
        let mut told = Vec::new();
        let start = Instant::now();
        while told.len() < 6 && start.elapsed() < Duration::from_secs(20) {
            told.extend(hub.drain());
            thread::sleep(Duration::from_millis(20));
        }
        assert!(told.iter().any(|t| matches!(t, Told::Problems { path, list } if path.ends_with("src/a.rs") && list.len() == 1 && list[0].text == "bad word" && list[0].from == (0, 8))));
        assert!(told.iter().any(|t| matches!(t, Told::Choices { editor: 7, edits: 2, list } if list[0].insert == "print($1)" && list[0].snippet)));
        assert!(told.iter().any(|t| matches!(t, Told::Hover { text, .. } if text == "fn a()\nSays hi")));
        assert!(told.iter().any(|t| matches!(t, Told::Place { path, line: 4 } if path.ends_with("src/b.rs"))));
        assert!(told.iter().any(|t| matches!(t, Told::References(list) if list.len() == 2 && list[1].0.ends_with("src/b.rs") && list[1].1 == 4)));
        assert!(told.iter().any(|t| matches!(t, Told::Rename(files) if files.len() == 2 && files[1].1[0] == ((4, 0), (4, 1), "new".into()))));
        assert_eq!(hub.running(), ["rust"]);
        assert!(hub.format("Rust", "src/a.rs", 4, true, 7, 2));
        hub.sync("Rust", "src/a.rs", 2, "crash".into());
        let start = Instant::now();
        while start.elapsed() < Duration::from_secs(20) && !told.iter().any(|t| matches!(t, Told::Stopped { .. })) {
            told.extend(hub.drain());
            thread::sleep(Duration::from_millis(20));
        }
        assert!(told.iter().any(|t| matches!(t, Told::Edits { list, .. } if list[0].2 == "x")));
        assert_eq!(hub.given_up.get("rust").map(String::as_str), Some("stopped"));
    }
}
