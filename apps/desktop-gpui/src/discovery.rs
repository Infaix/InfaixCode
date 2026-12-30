use serde::Deserialize;
use std::env;
use std::fs::{self, OpenOptions};
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::thread;
use std::time::{Duration, Instant, SystemTime};

/// A slow disk or a virus scan can hold up the first start for a good while.
const ENGINE_WAIT: Duration = Duration::from_secs(75);
/// How long an engine that runs but does not answer is waited for.
const BUSY_WAIT: Duration = Duration::from_secs(25);
const HEALTH_TIMEOUT: Duration = Duration::from_millis(800);

#[derive(Debug, Clone, Deserialize)]
pub struct Discovery {
    pub pid: u32,
    pub port: u16,
    pub token: String,
    #[serde(default)]
    pub version: String,
    /// The folder it runs from. Engines from before 1.0.0 do not say.
    #[serde(default)]
    pub root: Option<PathBuf>,
}

pub fn infaix_home() -> PathBuf {
    if let Ok(home) = env::var("INFAIX_HOME") {
        let path = PathBuf::from(home);
        if path.is_absolute() {
            path
        } else {
            env::current_dir()
                .unwrap_or_else(|_| PathBuf::from("."))
                .join(path)
        }
    } else {
        let home = env::var("USERPROFILE")
            .or_else(|_| env::var("HOME"))
            .unwrap_or_else(|_| ".".to_string());
        PathBuf::from(home).join(".infaix")
    }
}

pub fn discovery_path() -> PathBuf {
    infaix_home().join("run").join("engine.json")
}

fn log_path() -> PathBuf {
    infaix_home().join("logs").join("engine.log")
}

pub fn read_discovery() -> Option<Discovery> {
    let text = fs::read_to_string(discovery_path()).ok()?;
    let discovery: Discovery = serde_json::from_str(&text).ok()?;
    if discovery.port == 0 || discovery.token.is_empty() || discovery.pid == 0 {
        return None;
    }
    Some(discovery)
}

/// Whether a program takes connections there, also one that is too busy to answer.
fn taken(port: u16) -> bool {
    TcpStream::connect_timeout(&SocketAddr::from(([127, 0, 0, 1], port)), HEALTH_TIMEOUT).is_ok()
}

pub fn health_ok(port: u16) -> bool {
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let mut stream = match TcpStream::connect_timeout(&addr, HEALTH_TIMEOUT) {
        Ok(stream) => stream,
        Err(_) => return false,
    };
    let _ = stream.set_read_timeout(Some(HEALTH_TIMEOUT));
    let _ = stream.set_write_timeout(Some(HEALTH_TIMEOUT));
    let request = format!("GET /health HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n");
    if stream.write_all(request.as_bytes()).is_err() {
        return false;
    }
    let mut buf = String::new();
    if stream.read_to_string(&mut buf).is_err() {
        return false;
    }
    buf.starts_with("HTTP/1.1 200") || buf.starts_with("HTTP/1.0 200")
}

/// Node by its name, or where Mac and Linux installers put it: an app opened from the Dock has no shell PATH.
pub fn node() -> PathBuf {
    let name = if cfg!(windows) { "node.exe" } else { "node" };
    // An installed copy brings its own.
    if let Some(own) = find_repo_root().map(|root| root.join("runtime").join(name)).filter(|path| path.is_file()) {
        return own;
    }
    let on_path = env::var_os("PATH").is_some_and(|path| env::split_paths(&path).any(|dir| dir.join(name).is_file()));
    let places = ["/opt/homebrew/bin/node", "/usr/local/bin/node", "/usr/bin/node"];
    match places.iter().map(PathBuf::from).find(|path| !on_path && path.is_file()) {
        Some(found) => found,
        None => PathBuf::from("node"),
    }
}

/// The app folder, when the Windows installer put this program there. A checkout has no release.json.
pub fn installed() -> Option<PathBuf> {
    let dir = env::current_exe().ok()?.parent()?.to_path_buf();
    dir.join("release.json").is_file().then_some(dir)
}

/// Only where this program was built or put. Never the current folder: a project there could bring its own engine.
pub fn find_repo_root() -> Option<PathBuf> {
    let mut starts = Vec::new();
    if let Ok(exe) = env::current_exe() {
        starts.push(exe);
    }
    // A damaged install must not go looking where the build computer had its source.
    if installed().is_none() {
        starts.push(PathBuf::from(env!("CARGO_MANIFEST_DIR")));
    }
    for start in starts {
        let mut dir = if start.is_file() {
            start.parent()?.to_path_buf()
        } else {
            start
        };
        loop {
            if dir.join("apps/engine/src/main.ts").is_file() {
                return Some(dir);
            }
            if !dir.pop() {
                break;
            }
        }
    }
    None
}

fn engine_command(repo_root: &Path, breakaway: bool) -> Result<Command, String> {
    let log_file = log_path();
    let stdout = OpenOptions::new()
        .create(true)
        .append(true)
        .open(&log_file)
        .map_err(|err| format!("could not open engine log: {err}"))?;
    let stderr = stdout
        .try_clone()
        .map_err(|err| format!("could not clone engine log: {err}"))?;
    let mut command = Command::new(node());
    command
        .arg("apps/engine/src/main.ts")
        .current_dir(repo_root)
        .stdin(Stdio::null())
        .stdout(Stdio::from(stdout))
        .stderr(Stdio::from(stderr));
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const DETACHED_PROCESS: u32 = 0x0000_0008;
        const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        const CREATE_BREAKAWAY_FROM_JOB: u32 = 0x0100_0000;
        let mut flags = DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP | CREATE_NO_WINDOW;
        if breakaway {
            flags |= CREATE_BREAKAWAY_FROM_JOB;
        }
        command.creation_flags(flags);
    }
    #[cfg(not(windows))]
    {
        let _ = breakaway;
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
    Ok(command)
}

fn spawn_engine(repo_root: &Path) -> Result<std::process::Child, String> {
    if let Some(parent) = log_path().parent() {
        fs::create_dir_all(parent).map_err(|err| format!("could not create log dir: {err}"))?;
    }
    if let Some(parent) = discovery_path().parent() {
        fs::create_dir_all(parent).map_err(|err| format!("could not create run dir: {err}"))?;
    }
    match engine_command(repo_root, true)?.spawn() {
        Ok(child) => Ok(child),
        Err(first) => engine_command(repo_root, false)?
            .spawn()
            .map_err(|err| format!("failed to start node engine ({first}; retry: {err})")),
    }
}

/// The last error in the engine's log, for people who will not open the file.
fn last_words(log: &Path) -> Option<String> {
    let text = fs::read(log).ok()?;
    let end = String::from_utf8_lossy(&text[text.len().saturating_sub(4000)..]).into_owned();
    let line = end.lines().rev().map(str::trim).find(|line| line.to_lowercase().contains("error") || line.contains("newer than this build"))?;
    if line.contains("newer than this build") {
        return Some("Your data was last used by a newer InfaixCode. Install the newest version.".into());
    }
    Some(line.chars().take(200).collect())
}

/// The newest change to the code that the engine and gate load once, when they start.
fn newest_code(repo: &Path) -> Option<SystemTime> {
    let mut dirs = vec![repo.join("apps/engine/src"), repo.join("apps/gate/src")];
    dirs.extend(fs::read_dir(repo.join("packages")).into_iter().flatten().flatten().map(|entry| entry.path().join("src")));
    let mut newest = None;
    while let Some(dir) = dirs.pop() {
        for entry in fs::read_dir(dir).into_iter().flatten().flatten() {
            let path = entry.path();
            let Ok(meta) = entry.metadata() else { continue };
            if meta.is_dir() {
                dirs.push(path);
            } else if path.extension().is_some_and(|end| end == "ts") {
                newest = newest.max(meta.modified().ok());
            }
        }
    }
    newest
}

/// Do the engine or gate run older code than what is on disk? Both write their file when they start.
fn older_than_code(run: &Path, repo: &Path) -> bool {
    // A USB stick keeps times to two seconds. A time in the future is a wrong clock, not a new version.
    let Some(code) = newest_code(repo).filter(|time| *time <= SystemTime::now()) else { return false };
    ["engine.json", "gate.json"]
        .iter()
        .filter_map(|name| fs::metadata(run.join(name)).ok()?.modified().ok())
        .any(|started| code.duration_since(started).is_ok_and(|gap| gap > Duration::from_secs(2)))
}

/// Another copy's engine, for instance that of a checkout while this is the installed app, or one of another version.
fn is_other(engine: &Discovery, root: &Path) -> bool {
    let same = |left: &Path, right: &Path| left.canonicalize().ok().zip(right.canonicalize().ok()).is_some_and(|(left, right)| left == right);
    engine.version != env!("CARGO_PKG_VERSION") || engine.root.as_deref().is_some_and(|other| !same(other, root))
}

pub fn engine_is_old() -> bool {
    let Some(repo) = find_repo_root() else { return false };
    if installed().is_some() {
        return read_discovery().is_some_and(|engine| is_other(&engine, &repo));
    }
    older_than_code(&infaix_home().join("run"), &repo)
}

pub fn ensure_engine() -> Result<Discovery, String> {
    if let Some(existing) = read_discovery() {
        if health_ok(existing.port) {
            return Ok(existing);
        }
        // Busy is not gone. Taking its file away would let a second engine start on the same data.
        let patience = Instant::now() + BUSY_WAIT;
        while taken(existing.port) && Instant::now() < patience {
            thread::sleep(Duration::from_millis(300));
            if health_ok(existing.port) {
                return Ok(existing);
            }
        }
        // With the port still taken, the new engine decides: it stops when the one in this file lives, and takes over when it does not.
        if !taken(existing.port) {
            let _ = fs::remove_file(discovery_path());
        }
    }
    let repo_root = find_repo_root().ok_or_else(|| {
        "could not find the InfaixCode repo root (apps/engine/src/main.ts)".to_string()
    })?;
    let mut child = spawn_engine(&repo_root)?;
    let deadline = Instant::now() + ENGINE_WAIT;
    while Instant::now() < deadline {
        if let Some(discovery) = read_discovery() {
            if health_ok(discovery.port) {
                return Ok(discovery);
            }
        }
        // It gave up, so there is nothing left to wait for. An engine that found another one running also ends, without an error.
        if matches!(child.try_wait(), Ok(Some(status)) if !status.success()) {
            break;
        }
        thread::sleep(Duration::from_millis(200));
    }
    Err(format!("{}The whole story is in {}", last_words(&log_path()).map(|line| format!("{line} ")).unwrap_or_default(), log_path().display()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn discovery_path_ends_with_engine_json() {
        let path = discovery_path();
        assert!(path.ends_with("engine.json"));
    }

    #[test]
    fn tells_the_engine_of_another_copy_apart() {
        let here = env::temp_dir();
        let engine = |version: &str, root: Option<PathBuf>| Discovery { pid: 1, port: 1, token: "t".into(), version: version.into(), root };
        assert!(!is_other(&engine(env!("CARGO_PKG_VERSION"), Some(here.join("."))), &here));
        assert!(is_other(&engine(env!("CARGO_PKG_VERSION"), Some(PathBuf::from(env!("CARGO_MANIFEST_DIR")))), &here));
        assert!(is_other(&engine("0.1.0", None), &here));
    }

    #[test]
    fn says_what_the_engine_said_last() {
        let log = env::temp_dir().join(format!("infaix-log-{}", std::process::id()));
        fs::write(&log, "all good\nError: database schema 9 is newer than this build knows (7)\n    at x\n").unwrap();
        assert!(last_words(&log).unwrap().contains("newer InfaixCode"));
        fs::write(&log, "fine\nError: port taken\n    at y\n").unwrap();
        assert_eq!(last_words(&log).unwrap(), "Error: port taken");
        let _ = fs::remove_file(log);
    }

    #[test]
    fn notices_an_engine_or_gate_older_than_the_code() {
        let dir = env::temp_dir().join(format!("infaix-old-{}", std::process::id()));
        let (run, repo) = (dir.join("run"), dir.join("repo"));
        let now = SystemTime::now();
        let put = |path: PathBuf, age: u64| {
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            let file = fs::File::create(path).unwrap();
            file.set_modified(now - Duration::from_secs(age)).unwrap();
        };
        put(repo.join("apps/engine/src/main.ts"), 100);
        put(repo.join("packages/runtime/src/deep/loop.ts"), 60);
        put(repo.join("packages/runtime/src/notes.md"), 0);
        assert!(!older_than_code(&run, &repo), "nothing has started yet");
        put(run.join("engine.json"), 50);
        put(run.join("gate.json"), 50);
        assert!(!older_than_code(&run, &repo));
        put(run.join("gate.json"), 80);
        assert!(older_than_code(&run, &repo), "the gate missed a change");
        put(run.join("gate.json"), 50);
        put(run.join("engine.json"), 80);
        assert!(older_than_code(&run, &repo), "the engine missed a change");
        let _ = fs::remove_dir_all(dir);
    }
}
