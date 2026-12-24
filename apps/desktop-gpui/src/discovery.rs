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
const HEALTH_TIMEOUT: Duration = Duration::from_millis(800);

#[derive(Debug, Clone, Deserialize)]
pub struct Discovery {
    pub pid: u32,
    pub port: u16,
    pub token: String,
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
    let on_path = env::var_os("PATH").is_some_and(|path| env::split_paths(&path).any(|dir| dir.join(name).is_file()));
    let places = ["/opt/homebrew/bin/node", "/usr/local/bin/node", "/usr/bin/node"];
    match places.iter().map(PathBuf::from).find(|path| !on_path && path.is_file()) {
        Some(found) => found,
        None => PathBuf::from("node"),
    }
}

/// Only where this program was built or put. Never the current folder: a project there could bring its own engine.
pub fn find_repo_root() -> Option<PathBuf> {
    let mut starts = Vec::new();
    if let Ok(exe) = env::current_exe() {
        starts.push(exe);
    }
    starts.push(PathBuf::from(env!("CARGO_MANIFEST_DIR")));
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

pub fn engine_is_old() -> bool {
    find_repo_root().is_some_and(|repo| older_than_code(&infaix_home().join("run"), &repo))
}

pub fn ensure_engine() -> Result<Discovery, String> {
    if let Some(existing) = read_discovery() {
        if health_ok(existing.port) {
            return Ok(existing);
        }
        let _ = fs::remove_file(discovery_path());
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
    Err(format!("What went wrong is at the end of {}", log_path().display()))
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
