#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use serde::Deserialize;
use std::env;
use std::fs::{self, OpenOptions};
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::thread;
use std::time::{Duration, Instant};
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager, Url, WindowEvent};

const ENGINE_WAIT: Duration = Duration::from_secs(30);
const HEALTH_TIMEOUT: Duration = Duration::from_millis(800);

#[derive(Debug, Deserialize)]
struct Discovery {
    pid: u32,
    port: u16,
    token: String,
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            show_main(app);
        }))
        .setup(|app| {
            let open = MenuItem::with_id(app, "open", "Open InfaixCode", true, None::<&str>)?;
            let restart = MenuItem::with_id(app, "restart", "Restart engine", true, None::<&str>)?;
            let quit = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&open, &restart, &quit])?;
            let mut tray = TrayIconBuilder::with_id("main")
                .menu(&menu)
                .tooltip("InfaixCode · starting engine")
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| match event.id().as_ref() {
                    "open" => show_main(app),
                    "restart" => start_engine_async(app.clone()),
                    "quit" => app.exit(0),
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        show_main(tray.app_handle());
                    }
                });
            if let Some(icon) = app.default_window_icon() {
                tray = tray.icon(icon.clone());
            }
            tray.build(app)?;

            if let Some(window) = app.get_webview_window("main") {
                let hide_handle = window.clone();
                window.on_window_event(move |event| {
                    if let WindowEvent::CloseRequested { api, .. } = event {
                        api.prevent_close();
                        let _ = hide_handle.hide();
                    }
                });
            }

            start_engine_async(app.handle().clone());
            let status_handle = app.handle().clone();
            thread::spawn(move || loop {
                thread::sleep(Duration::from_secs(5));
                let up = read_discovery().is_some_and(|discovery| health_ok(discovery.port));
                if let Some(tray) = status_handle.tray_by_id("main") {
                    let _ = tray.set_tooltip(Some(if up {
                        "InfaixCode · engine ok"
                    } else {
                        "InfaixCode · engine down"
                    }));
                }
            });
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running InfaixCode desktop");
}

fn show_main(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

fn start_engine_async(handle: AppHandle) {
    thread::spawn(move || match ensure_engine() {
        Ok(discovery) => {
            let url = app_url(&discovery);
            if let Some(window) = handle.get_webview_window("main") {
                if let Ok(parsed) = url.parse::<Url>() {
                    let _ = window.navigate(parsed);
                }
            }
            if let Some(tray) = handle.tray_by_id("main") {
                let _ = tray.set_tooltip(Some("InfaixCode · engine ok"));
            }
        }
        Err(message) => {
            eprintln!("infaix-desktop: {message}");
            if let Some(window) = handle.get_webview_window("main") {
                let escaped = js_string(&format!("{message} Use the tray menu to restart the engine."));
                let _ = window.eval(&format!("document.body.textContent = {escaped};"));
            }
            if let Some(tray) = handle.tray_by_id("main") {
                let _ = tray.set_tooltip(Some("InfaixCode · engine down"));
            }
        }
    });
}

fn ensure_engine() -> Result<Discovery, String> {
    if let Some(existing) = read_discovery() {
        if health_ok(existing.port) {
            return Ok(existing);
        }
        let _ = fs::remove_file(discovery_path());
    }

    let repo_root = find_repo_root().ok_or_else(|| {
        "could not find the InfaixCode repo root (apps/engine/src/main.ts)".to_string()
    })?;
    spawn_engine(&repo_root)?;

    let deadline = Instant::now() + ENGINE_WAIT;
    while Instant::now() < deadline {
        if let Some(discovery) = read_discovery() {
            if health_ok(discovery.port) {
                return Ok(discovery);
            }
        }
        thread::sleep(Duration::from_millis(200));
    }
    Err("engine did not start; see the engine log under INFAIX_HOME or ~/.infaix/logs".to_string())
}

fn app_url(discovery: &Discovery) -> String {
    format!(
        "http://127.0.0.1:{}/app?token={}",
        discovery.port,
        percent_encode(&discovery.token)
    )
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

    let mut command = Command::new("node");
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

fn spawn_engine(repo_root: &Path) -> Result<(), String> {
    let log_file = log_path();
    if let Some(parent) = log_file.parent() {
        fs::create_dir_all(parent).map_err(|err| format!("could not create log dir: {err}"))?;
    }
    if let Some(parent) = discovery_path().parent() {
        fs::create_dir_all(parent).map_err(|err| format!("could not create run dir: {err}"))?;
    }

    match engine_command(repo_root, true)?.spawn() {
        Ok(_child) => Ok(()),
        Err(first) => engine_command(repo_root, false)?
            .spawn()
            .map(|_| ())
            .map_err(|err| format!("failed to start node engine ({first}; retry: {err})")),
    }
}

fn find_repo_root() -> Option<PathBuf> {
    let mut starts = Vec::new();
    if let Ok(exe) = env::current_exe() {
        starts.push(exe);
    }
    starts.push(PathBuf::from(env!("CARGO_MANIFEST_DIR")));
    if let Ok(cwd) = env::current_dir() {
        starts.push(cwd);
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

fn infaix_home() -> PathBuf {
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

fn discovery_path() -> PathBuf {
    infaix_home().join("run").join("engine.json")
}

fn log_path() -> PathBuf {
    infaix_home().join("logs").join("engine.log")
}

fn read_discovery() -> Option<Discovery> {
    let text = fs::read_to_string(discovery_path()).ok()?;
    let discovery: Discovery = serde_json::from_str(&text).ok()?;
    if discovery.port == 0 || discovery.token.is_empty() || discovery.pid == 0 {
        return None;
    }
    Some(discovery)
}

fn health_ok(port: u16) -> bool {
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let mut stream = match TcpStream::connect_timeout(&addr, HEALTH_TIMEOUT) {
        Ok(stream) => stream,
        Err(_) => return false,
    };
    let _ = stream.set_read_timeout(Some(HEALTH_TIMEOUT));
    let _ = stream.set_write_timeout(Some(HEALTH_TIMEOUT));
    let request = format!(
        "GET /health HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n"
    );
    if stream.write_all(request.as_bytes()).is_err() {
        return false;
    }
    let mut buf = String::new();
    if stream.read_to_string(&mut buf).is_err() {
        return false;
    }
    buf.starts_with("HTTP/1.1 200") || buf.starts_with("HTTP/1.0 200")
}

fn percent_encode(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for byte in value.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(byte as char);
            }
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}

fn js_string(value: &str) -> String {
    serde_json::to_string(value).unwrap_or_else(|_| "\"engine failed to start\"".to_string())
}
