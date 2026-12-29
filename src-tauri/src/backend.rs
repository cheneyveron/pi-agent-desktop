use crate::logging::desktop_log;
use serde::{Deserialize, Serialize};
use std::{
    fs,
    io::{Read, Write},
    net::{SocketAddr, TcpStream},
    path::Path,
    sync::Mutex,
    time::Duration,
};
use tauri::{
    menu::{CheckMenuItem, Menu, MenuItem},
    AppHandle, Manager, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
};

pub const REMOTE_WINDOW: &str = "remote-backend";
const SETTINGS_WINDOW: &str = "backend-settings";
pub const LOGO_SCRIPT: &str = include_str!("../../desktop/backend-logo.js");
const MENU_URL: &str = "https://pi-desktop.invalid/backend-switcher";

#[derive(Default)]
pub struct SwitcherMenu(pub Mutex<Option<Menu<tauri::Wry>>>);

/// Another computer of this computer's device group (Settings › Remote relay),
/// as the local server lists it.
#[derive(Clone, Debug, PartialEq)]
pub struct Peer {
    id: String,
    name: String,
    online: bool,
}

/// The computer of the device group the remote window is showing, if any. This
/// computer's own server keeps running behind it: it carries the connection.
static ACTIVE_PEER: Mutex<Option<String>> = Mutex::new(None);
/// The origin the remote window may navigate within; it changes when the window
/// is pointed at another computer of the group.
static REMOTE_ORIGIN: Mutex<Option<Url>> = Mutex::new(None);

fn active_peer() -> Option<String> {
    ACTIVE_PEER.lock().ok().and_then(|slot| slot.clone())
}

/// Whether the remote window, not the main one, is what the user is looking at.
pub fn showing_peer() -> bool {
    active_peer().is_some()
}

fn is_peer_id(id: &str) -> bool {
    (16..=64).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// Undo `Transfer-Encoding: chunked`; None when the body is not well formed.
fn dechunk(mut body: &[u8]) -> Option<Vec<u8>> {
    let mut out = Vec::new();
    loop {
        let line_end = body.windows(2).position(|w| w == b"\r\n")?;
        let size_text = std::str::from_utf8(&body[..line_end]).ok()?;
        let size = usize::from_str_radix(size_text.split(';').next()?.trim(), 16).ok()?;
        body = &body[line_end + 2..];
        if size == 0 {
            return Some(out);
        }
        if body.len() < size + 2 {
            return None;
        }
        out.extend_from_slice(&body[..size]);
        body = &body[size + 2..];
    }
}

/// Split a raw HTTP response into its status and body.
fn parse_response(raw: &[u8]) -> Result<(u16, String), String> {
    let split = raw
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .ok_or("The local server sent an incomplete answer")?;
    let head = String::from_utf8_lossy(&raw[..split]).to_ascii_lowercase();
    let status = head
        .split_whitespace()
        .nth(1)
        .and_then(|code| code.parse::<u16>().ok())
        .ok_or("The local server sent an unreadable answer")?;
    let body = &raw[split + 4..];
    let body = if head.contains("transfer-encoding: chunked") {
        dechunk(body).ok_or("The local server sent an unreadable answer")?
    } else {
        body.to_vec()
    };
    Ok((status, String::from_utf8_lossy(&body).into_owned()))
}

/// One request to this app's own server on 127.0.0.1. HTTP/1.0, so the answer
/// ends when the server closes the connection.
fn local_request(base: &Url, method: &str, path: &str) -> Result<(u16, String), String> {
    let port = base.port().ok_or("The local server has no port")?;
    let address = SocketAddr::from(([127, 0, 0, 1], port));
    let mut stream = TcpStream::connect_timeout(&address, Duration::from_millis(1500))
        .map_err(|e| e.to_string())?;
    stream
        .set_read_timeout(Some(Duration::from_secs(5)))
        .map_err(|e| e.to_string())?;
    stream
        .set_write_timeout(Some(Duration::from_secs(2)))
        .map_err(|e| e.to_string())?;
    let request = format!(
        "{method} {path} HTTP/1.0\r\nHost: 127.0.0.1:{port}\r\nAccept: application/json\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
    );
    stream
        .write_all(request.as_bytes())
        .map_err(|e| e.to_string())?;
    let mut raw = Vec::new();
    stream
        .take(1024 * 1024)
        .read_to_end(&mut raw)
        .map_err(|e| e.to_string())?;
    parse_response(&raw)
}

/// The other computers of the device group, from `GET /api/relay/account`.
fn parse_peers(body: &str) -> Vec<Peer> {
    let Ok(value) = serde_json::from_str::<serde_json::Value>(body) else {
        return Vec::new();
    };
    let own = value["self"].as_str().unwrap_or_default();
    value["desktops"]
        .as_array()
        .map(|desktops| {
            desktops
                .iter()
                .filter_map(|desktop| {
                    let id = desktop["id"].as_str()?;
                    let name = desktop["name"].as_str()?.trim();
                    if id == own || !is_peer_id(id) || name.is_empty() {
                        return None;
                    }
                    Some(Peer {
                        id: id.into(),
                        name: name.chars().take(80).collect(),
                        online: desktop["online"].as_bool().unwrap_or(false),
                    })
                })
                .take(16)
                .collect()
        })
        .unwrap_or_default()
}

/// Where the local server put another computer: only an address on this computer.
fn parse_peer_address(body: &str) -> Option<(Url, String)> {
    let value = serde_json::from_str::<serde_json::Value>(body).ok()?;
    let url = Url::parse(value["url"].as_str()?).ok()?;
    if url.scheme() != "http"
        || url.host_str() != Some("127.0.0.1")
        || url.port().is_none()
        || url.path() != "/"
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return None;
    }
    let name: String = value["name"]
        .as_str()
        .unwrap_or_default()
        .trim()
        .chars()
        .take(80)
        .collect();
    Some((url, name))
}

/// The computers this one can show, or none when its own server is not the
/// backend (a saved remote server is selected) or has no device group.
fn fetch_peers() -> Vec<Peer> {
    let Some(base) = crate::shell::local_server_url() else {
        return Vec::new();
    };
    match local_request(&base, "GET", "/api/relay/account") {
        Ok((200, body)) => parse_peers(&body),
        _ => Vec::new(),
    }
}

#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq)]
pub struct BackendConfig {
    active: String,
    remotes: Vec<Remote>,
    /// The computer of the device group the window showed last, reopened at the
    /// next launch. Only meaningful while `active` is empty (the local server).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    peer: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
struct Remote {
    name: String,
    url: String,
}
pub fn parse_url(value: &str) -> Result<Option<Url>, String> {
    if value.trim().is_empty() {
        return Ok(None);
    }
    let url = Url::parse(value.trim()).map_err(|_| "Enter a complete http:// or https:// URL")?;
    if !matches!(url.scheme(), "http" | "https") || url.host_str().is_none() {
        return Err("Enter a complete http:// or https:// URL".into());
    }
    if !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err(
            "Use the server URL without credentials, query parameters, or a fragment".into(),
        );
    }
    if url.path() != "/" {
        return Err("Use the server root URL, without a path such as /api".into());
    }
    Ok(Some(url))
}

impl BackendConfig {
    fn validate(&self) -> Result<(), String> {
        let mut urls = std::collections::HashSet::new();
        for remote in &self.remotes {
            if remote.name.trim().is_empty() || remote.name.chars().count() > 80 {
                return Err("Enter a name of 1–80 characters".into());
            }
            let url = parse_url(&remote.url)?.ok_or("A remote server needs a URL")?;
            if url.as_str() != remote.url || !urls.insert(&remote.url) {
                return Err("Saved backend URLs must be unique and normalized".into());
            }
        }
        if !self.active.is_empty() && !urls.contains(&self.active) {
            return Err("The selected backend is not saved".into());
        }
        Ok(())
    }

    fn save_remote(&mut self, name: &str, input: &str) -> Result<(), String> {
        let url = parse_url(input)?
            .ok_or("Enter a remote server URL")?
            .to_string();
        let name = name.trim();
        if name.is_empty() || name.chars().count() > 80 {
            return Err("Enter a name of 1–80 characters".into());
        }
        if let Some(remote) = self.remotes.iter_mut().find(|remote| remote.url == url) {
            remote.name = name.into();
        } else {
            self.remotes.push(Remote {
                name: name.into(),
                url,
            });
        }
        self.validate()
    }

    fn select(&mut self, url: &str) -> Result<(), String> {
        if !url.is_empty() && !self.remotes.iter().any(|remote| remote.url == url) {
            return Err("Choose a saved backend".into());
        }
        self.active = url.into();
        Ok(())
    }

    fn remove(&mut self, url: &str) -> Result<(), String> {
        if self.active == url {
            return Err("Switch away from this backend before removing it".into());
        }
        self.remotes.retain(|remote| remote.url != url);
        Ok(())
    }
}

fn write_config(dir: &Path, config: &BackendConfig) -> Result<(), String> {
    config.validate()?;
    fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let pending = dir.join("backends.json.tmp");
    fs::write(
        &pending,
        serde_json::to_vec_pretty(config).map_err(|e| e.to_string())?,
    )
    .map_err(|e| e.to_string())?;
    fs::rename(pending, dir.join("backends.json")).map_err(|e| e.to_string())?;
    match fs::remove_file(dir.join("backend-url.txt")) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e.to_string()),
    }
}

fn load_config(dir: &Path) -> Result<BackendConfig, String> {
    match fs::read(dir.join("backends.json")) {
        Ok(bytes) => {
            let mut config: BackendConfig = serde_json::from_slice(&bytes)
                .map_err(|_| "Saved backend configuration is invalid")?;
            config.validate()?;
            if config.peer.as_deref().is_some_and(|id| !is_peer_id(id)) {
                config.peer = None;
            }
            Ok(config)
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            let mut config = BackendConfig::default();
            match fs::read_to_string(dir.join("backend-url.txt")) {
                Ok(value) => {
                    if let Some(url) = parse_url(&value)? {
                        config.save_remote(url.host_str().unwrap_or("Remote"), url.as_str())?;
                        config.select(url.as_str())?;
                    }
                    write_config(dir, &config)?;
                }
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                Err(e) => return Err(e.to_string()),
            }
            Ok(config)
        }
        Err(e) => Err(e.to_string()),
    }
}

fn config_dir(app: &AppHandle) -> Result<std::path::PathBuf, String> {
    app.path().app_config_dir().map_err(|e| e.to_string())
}

pub fn read(app: &AppHandle) -> Result<Option<Url>, String> {
    parse_url(&load_config(&config_dir(app)?)?.active)
}

pub fn show_settings(app: &AppHandle) -> tauri::Result<()> {
    if let Some(window) = app.get_webview_window(SETTINGS_WINDOW) {
        window.show()?;
        return window.set_focus();
    }
    WebviewWindowBuilder::new(
        app,
        SETTINGS_WINDOW,
        WebviewUrl::App("desktop-backend.html".into()),
    )
    .title("Backend Connections · 后端连接")
    .inner_size(560.0, 580.0)
    .min_inner_size(440.0, 480.0)
    .build()?;
    Ok(())
}

fn require_settings(window: &WebviewWindow) -> Result<(), String> {
    if window.label() != SETTINGS_WINDOW {
        return Err("Unavailable in this window".into());
    }
    Ok(())
}

#[tauri::command]
pub fn get_backends(app: AppHandle, window: WebviewWindow) -> Result<BackendConfig, String> {
    require_settings(&window)?;
    load_config(&config_dir(&app)?)
}

#[tauri::command]
pub fn save_backend(
    app: AppHandle,
    window: WebviewWindow,
    name: String,
    url: String,
) -> Result<BackendConfig, String> {
    require_settings(&window)?;
    let dir = config_dir(&app)?;
    let mut config = load_config(&dir)?;
    config.save_remote(&name, &url)?;
    write_config(&dir, &config)?;
    Ok(config)
}

#[tauri::command]
pub fn remove_backend(
    app: AppHandle,
    window: WebviewWindow,
    url: String,
) -> Result<BackendConfig, String> {
    require_settings(&window)?;
    let dir = config_dir(&app)?;
    let mut config = load_config(&dir)?;
    config.remove(&url)?;
    write_config(&dir, &config)?;
    Ok(config)
}

fn select_backend(app: &AppHandle, url: &str) -> Result<(), String> {
    if url.is_empty() && showing_peer() {
        show_local(app);
        return Ok(());
    }
    let dir = config_dir(app)?;
    let loaded = load_config(&dir);
    let recovering = loaded.is_err();
    let mut config = match loaded {
        Ok(config) => config,
        Err(_) if url.is_empty() => BackendConfig::default(),
        Err(error) => return Err(error),
    };
    if !recovering && config.active == url {
        return Ok(());
    }
    config.select(url)?;
    config.peer = None;
    write_config(&dir, &config)?;
    app.request_restart();
    Ok(())
}

#[tauri::command]
pub fn activate_backend(app: AppHandle, window: WebviewWindow, url: String) -> Result<(), String> {
    require_settings(&window)?;
    select_backend(&app, &url)
}

/// Keep (or forget) which computer of the group the window shows, for the next launch.
fn remember_peer(app: &AppHandle, id: Option<&str>) {
    let Ok(dir) = config_dir(app) else { return };
    let Ok(mut config) = load_config(&dir) else {
        return;
    };
    if config.peer.as_deref() == id {
        return;
    }
    config.peer = id.map(str::to_string);
    let _ = write_config(&dir, &config);
}

/// Back to this computer's own window; the server kept running all along.
fn show_local(app: &AppHandle) {
    if let Ok(mut slot) = ACTIVE_PEER.lock() {
        *slot = None;
    }
    remember_peer(app, None);
    if let Some(window) = app.get_webview_window(REMOTE_WINDOW) {
        let _ = window.destroy();
    }
    desktop_log(app, "backend: showing this computer");
    crate::shell::show_main_window(app);
}

/// At launch: show the computer of the device group the window showed last.
/// A launch at login stays hidden, as the local window does.
pub fn reopen_peer(app: &AppHandle) {
    let Ok(dir) = config_dir(app) else { return };
    let Ok(config) = load_config(&dir) else {
        return;
    };
    if let Some(id) = config.peer.filter(|_| config.active.is_empty()) {
        open_peer(app, &id, true);
    }
}

fn report_peer_failure(app: &AppHandle, error: &str) {
    use tauri_plugin_dialog::{DialogExt, MessageDialogKind};
    app.dialog()
        .message(format!(
            "Could not open that computer.\n无法打开这台电脑。\n\n{error}"
        ))
        .title("Pi Agent")
        .kind(MessageDialogKind::Warning)
        .show(|_| {});
}

/// Show another computer of the device group in the remote window. The local
/// server opens a port on 127.0.0.1 that reaches it through the encrypted relay;
/// nothing restarts, and this computer's own sessions keep running.
///
/// `at_launch`: reopening what was shown last. A failure then stays on this
/// computer without a dialog, and a computer that left the group is forgotten.
fn open_peer(app: &AppHandle, id: &str, at_launch: bool) {
    if !is_peer_id(id) {
        return;
    }
    let handle = app.clone();
    let id = id.to_string();
    std::thread::spawn(move || {
        let mut gone = false;
        let opened = crate::shell::local_server_url()
            .ok_or_else(|| "This computer's own backend is not running.".to_string())
            .and_then(|base| local_request(&base, "POST", &format!("/api/relay/peers/{id}")))
            .and_then(|(status, body)| {
                if status != 200 {
                    gone = status == 404;
                    let message = serde_json::from_str::<serde_json::Value>(&body)
                        .ok()
                        .and_then(|value| value["error"].as_str().map(str::to_string))
                        .unwrap_or_else(|| format!("The local server answered {status}."));
                    return Err(message);
                }
                parse_peer_address(&body)
                    .ok_or_else(|| "The local server sent an unexpected address.".to_string())
            });
        let main = handle.clone();
        let _ = handle.run_on_main_thread(move || {
            let reveal = !(at_launch && crate::shell::launched_at_login());
            let shown = opened.and_then(|(url, name)| {
                show_peer_window(&main, &id, url, &name, reveal).map_err(|e| e.to_string())
            });
            if let Err(error) = shown {
                desktop_log(
                    &main,
                    &format!("backend: could not show computer {id}: {error}"),
                );
                if !at_launch {
                    report_peer_failure(&main, &error);
                } else if gone {
                    remember_peer(&main, None);
                }
            }
        });
    });
}

fn show_peer_window(
    app: &AppHandle,
    id: &str,
    url: Url,
    name: &str,
    reveal: bool,
) -> tauri::Result<()> {
    let title = if name.is_empty() {
        "Pi Agent — Remote".to_string()
    } else {
        format!("Pi Agent — {name}")
    };
    desktop_log(
        app,
        &format!("backend: showing computer {id} of the device group at {url}"),
    );
    let window = match app.get_webview_window(REMOTE_WINDOW) {
        Some(window) => {
            if let Ok(mut slot) = REMOTE_ORIGIN.lock() {
                *slot = Some(url.clone());
            }
            window.navigate(url)?;
            window
        }
        None => build_remote_window_with(app, url, reveal)?,
    };
    window.set_title(&title)?;
    if let Ok(mut slot) = ACTIVE_PEER.lock() {
        *slot = Some(id.to_string());
    }
    remember_peer(app, Some(id));
    if reveal {
        window.show()?;
        window.unminimize()?;
        window.set_focus()?;
    }
    if let Some(local) = app.get_webview_window(crate::shell::WINDOW_LABEL) {
        let _ = local.hide();
    }
    Ok(())
}

/// Debug builds only: replay menu choices from `PI_DESKTOP_BACKEND_SCRIPT`
/// (`peer:<id>`, `local`, `wait:<seconds>`, comma separated) through the same
/// handler a click reaches, so the window swaps can be checked on a machine
/// nobody is sitting at.
#[cfg(debug_assertions)]
pub fn replay_debug_script(app: &AppHandle) {
    let Ok(script) = std::env::var("PI_DESKTOP_BACKEND_SCRIPT") else {
        return;
    };
    let handle = app.clone();
    std::thread::spawn(move || {
        for step in script.split(',').map(str::trim) {
            if let Some(seconds) = step.strip_prefix("wait:") {
                std::thread::sleep(Duration::from_secs(seconds.parse().unwrap_or(1)));
                continue;
            }
            let id = match step.strip_prefix("peer:") {
                Some(peer) => format!("backend-peer:{peer}"),
                None if step == "local" => "backend-select:".to_string(),
                None => continue,
            };
            let main = handle.clone();
            let _ = handle.run_on_main_thread(move || {
                desktop_log(&main, &format!("backend: debug script chooses {id}"));
                menu_event(&main, &id);
            });
        }
    });
}

pub fn menu_event(app: &AppHandle, id: &str) -> bool {
    if let Some(peer) = id.strip_prefix("backend-peer:") {
        open_peer(app, peer, false);
        return true;
    }
    if let Some(url) = id.strip_prefix("backend-select:") {
        if select_backend(app, url).is_err() {
            let _ = show_settings(app);
        }
        return true;
    }
    false
}

fn show_menu(app: &AppHandle, label: &str, peers: &[Peer]) -> Result<(), String> {
    let config = match load_config(&config_dir(app)?) {
        Ok(config) => config,
        Err(_) => return show_settings(app).map_err(|e| e.to_string()),
    };
    let Some(window) = app.get_webview_window(label) else {
        return Ok(());
    };
    let menu = Menu::new(app).map_err(|e| e.to_string())?;
    let peer = active_peer();
    let entries = std::iter::once((
        "backend-select:".to_string(),
        "Local · 本地".to_string(),
        peer.is_none() && config.active.is_empty(),
    ))
    // The computers of this computer's device group: reached through its own
    // server, so choosing one restarts nothing.
    .chain(peers.iter().map(|entry| {
        (
            format!("backend-peer:{}", entry.id),
            if entry.online {
                entry.name.clone()
            } else {
                format!("{} (offline · 离线)", entry.name)
            },
            peer.as_deref() == Some(entry.id.as_str()),
        )
    }))
    .chain(config.remotes.iter().map(|remote| {
        (
            format!("backend-select:{}", remote.url),
            format!("{} — {}", remote.name, remote.url),
            peer.is_none() && config.active == remote.url,
        )
    }));
    for (id, title, current) in entries {
        let item = CheckMenuItem::with_id(
            app,
            id,
            title.replace('&', "&&"),
            !current,
            current,
            None::<&str>,
        )
        .map_err(|e| e.to_string())?;
        menu.append(&item).map_err(|e| e.to_string())?;
    }
    let manage = MenuItem::with_id(
        app,
        "settings-backend",
        "Manage backends… · 管理后端…",
        true,
        None::<&str>,
    )
    .map_err(|e| e.to_string())?;
    menu.append(&manage).map_err(|e| e.to_string())?;
    // Only a saved server replaces the backend; the computers of the device
    // group are shown next to this one.
    if !config.remotes.is_empty() || peers.is_empty() {
        let notice = MenuItem::with_id(
            app,
            "backend-notice",
            if peers.is_empty() {
                "Switching restarts the app · 切换会重启应用"
            } else {
                "Saved servers restart the app · 切换到已保存的服务器会重启应用"
            },
            false,
            None::<&str>,
        )
        .map_err(|e| e.to_string())?;
        menu.append(&notice).map_err(|e| e.to_string())?;
    }
    // Keep the menu alive on platforms where popup returns before dismissal.
    *app.state::<SwitcherMenu>()
        .0
        .lock()
        .map_err(|e| e.to_string())? = Some(menu.clone());
    window.popup_menu(&menu).map_err(|e| e.to_string())
}

pub fn intercept_navigation(app: &AppHandle, label: &str, url: &Url) -> bool {
    if url.as_str() != MENU_URL {
        return false;
    }
    let handle = app.clone();
    let label = label.to_string();
    // Asking the local server for the device group must not hold up the window.
    std::thread::spawn(move || {
        let peers = fetch_peers();
        let main = handle.clone();
        let _ = handle.run_on_main_thread(move || {
            if show_menu(&main, &label, &peers).is_err() {
                let _ = show_settings(&main);
            }
        });
    });
    true
}

pub fn build_remote_window(app: &AppHandle, url: Url) -> tauri::Result<WebviewWindow> {
    build_remote_window_with(app, url, true)
}

fn build_remote_window_with(
    app: &AppHandle,
    url: Url,
    visible: bool,
) -> tauri::Result<WebviewWindow> {
    if let Ok(mut slot) = REMOTE_ORIGIN.lock() {
        *slot = Some(url.clone());
    }
    let handle = app.clone();
    // A remote logo may open the native picker, but cannot read settings or select a server through IPC.
    WebviewWindowBuilder::new(app, REMOTE_WINDOW, WebviewUrl::External(url))
        .title("Pi Agent — Remote")
        .inner_size(1440.0, 900.0)
        .min_inner_size(900.0, 600.0)
        .visible(visible)
        .disable_drag_drop_handler()
        .initialization_script(
            "Object.defineProperty(window, '__PI_REMOTE_BACKEND__', { value: true });",
        )
        .initialization_script(LOGO_SCRIPT)
        .on_navigation(move |url| {
            if intercept_navigation(&handle, REMOTE_WINDOW, url) {
                return false;
            }
            let within = REMOTE_ORIGIN
                .lock()
                .ok()
                .and_then(|slot| slot.clone())
                .is_some_and(|origin| crate::native_prefs::same_origin(url, &origin));
            if within {
                true
            } else {
                crate::shell::open_external(url);
                false
            }
        })
        .on_new_window(|url, _| {
            crate::shell::open_external(&url);
            tauri::webview::NewWindowResponse::Deny
        })
        .build()
}
#[cfg(test)]
mod tests {
    use super::parse_url;

    #[test]
    fn the_computer_shown_last_is_kept_with_the_saved_backends() {
        let dir = std::env::temp_dir().join(format!(
            "pi-backends-peer-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        // A file written before the field existed still loads.
        std::fs::write(dir.join("backends.json"), r#"{"active":"","remotes":[]}"#).unwrap();
        let mut config = super::load_config(&dir).unwrap();
        assert_eq!(config.peer, None);
        config.peer = Some("b".repeat(22));
        super::write_config(&dir, &config).unwrap();
        assert_eq!(super::load_config(&dir).unwrap().peer, Some("b".repeat(22)));
        // Anything that is not a computer id is dropped rather than failing the whole file.
        std::fs::write(
            dir.join("backends.json"),
            r#"{"active":"","remotes":[],"peer":"../x"}"#,
        )
        .unwrap();
        assert_eq!(super::load_config(&dir).unwrap().peer, None);
        config.peer = None;
        super::write_config(&dir, &config).unwrap();
        assert!(!std::fs::read_to_string(dir.join("backends.json"))
            .unwrap()
            .contains("peer"));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn lists_the_other_computers_of_the_device_group() {
        let own = "a".repeat(22);
        let other = "b".repeat(22);
        let body = format!(
            r#"{{"self":"{own}","desktops":[
                {{"id":"{own}","name":"Laptop","noiseKey":"k","online":true}},
                {{"id":"{other}","name":" Mac mini ","noiseKey":"k","online":false}},
                {{"id":"short","name":"Bad id","online":true}},
                {{"id":"{other}x/","name":"Bad id","online":true}},
                {{"id":"{other}2","name":"","online":true}}
            ]}}"#
        );
        let peers = super::parse_peers(&body);
        assert_eq!(peers.len(), 1);
        assert_eq!(peers[0].id, other);
        assert_eq!(peers[0].name, "Mac mini");
        assert!(!peers[0].online);
        assert!(super::parse_peers("not json").is_empty());
        assert!(super::parse_peers(r#"{"self":"","desktops":[]}"#).is_empty());
    }

    #[test]
    fn a_peer_window_only_loads_an_address_on_this_computer() {
        let (url, name) =
            super::parse_peer_address(r#"{"url":"http://127.0.0.1:41234/","name":"Mac mini"}"#)
                .unwrap();
        assert_eq!(url.as_str(), "http://127.0.0.1:41234/");
        assert_eq!(name, "Mac mini");
        for body in [
            r#"{"url":"https://evil.example/","name":"x"}"#,
            r#"{"url":"http://127.0.0.1/","name":"x"}"#,
            r#"{"url":"http://127.0.0.1:41234/path","name":"x"}"#,
            r#"{"url":"http://127.0.0.1:41234/?a=1","name":"x"}"#,
            r#"{"url":"http://localhost.evil.example:41234/","name":"x"}"#,
            r#"{"url":"file:///etc/passwd","name":"x"}"#,
            r#"{"name":"x"}"#,
        ] {
            assert!(super::parse_peer_address(body).is_none(), "{body}");
        }
    }

    #[test]
    fn reads_plain_and_chunked_answers_from_the_local_server() {
        let plain = b"HTTP/1.0 200 OK\r\nContent-Type: application/json\r\n\r\n{\"a\":1}";
        assert_eq!(
            super::parse_response(plain).unwrap(),
            (200, "{\"a\":1}".to_string())
        );
        let chunked =
            b"HTTP/1.1 404 Not Found\r\nTransfer-Encoding: chunked\r\n\r\n4\r\n{\"a\"\r\n3\r\n:1}\r\n0\r\n\r\n";
        assert_eq!(
            super::parse_response(chunked).unwrap(),
            (404, "{\"a\":1}".to_string())
        );
        assert!(super::parse_response(b"HTTP/1.1 200 OK\r\n").is_err());
        assert!(super::parse_response(
            b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\nzz\r\n"
        )
        .is_err());
    }

    #[test]
    fn switching_and_renaming_preserve_saved_remotes() {
        let mut config = super::BackendConfig::default();
        config
            .save_remote("Office", " https://office.example ")
            .unwrap();
        config
            .save_remote("Home", "http://home.example:30141")
            .unwrap();
        config.select("https://office.example/").unwrap();
        config
            .save_remote("Office renamed", "https://office.example")
            .unwrap();
        assert_eq!(config.remotes.len(), 2);
        assert_eq!(config.remotes[0].name, "Office renamed");
        assert!(config.remove("https://office.example/").is_err());
        assert!(config.select("https://unknown.example/").is_err());
        assert_eq!(config.active, "https://office.example/");
        config.select("").unwrap();
        assert_eq!(config.remotes.len(), 2);
        config.remove("https://office.example/").unwrap();
        assert_eq!(config.remotes.len(), 1);
    }

    #[test]
    fn migrates_legacy_url_and_removes_old_source_of_truth() {
        let dir = std::env::temp_dir().join(format!(
            "pi-backends-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("backend-url.txt"), "https://office.example").unwrap();
        let mut config = super::load_config(&dir).unwrap();
        assert_eq!(config.active, "https://office.example/");
        assert_eq!(config.remotes.len(), 1);
        assert!(!dir.join("backend-url.txt").exists());
        config.select("").unwrap();
        super::write_config(&dir, &config).unwrap();
        assert_eq!(super::load_config(&dir).unwrap(), config);
        std::fs::write(dir.join("backends.json"), "broken").unwrap();
        assert!(super::load_config(&dir).is_err());
        assert_eq!(
            std::fs::read_to_string(dir.join("backends.json")).unwrap(),
            "broken"
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn accepts_local_default_and_http_origins() {
        assert_eq!(parse_url(" \n").unwrap(), None);
        for input in [
            "https://pi.example.com",
            " http://localhost:30141/ ",
            "http://[::1]:30141",
        ] {
            assert!(parse_url(input).unwrap().is_some());
        }
        assert_eq!(
            parse_url(" https://pi.example.com ")
                .unwrap()
                .unwrap()
                .as_str(),
            "https://pi.example.com/"
        );
    }

    #[test]
    fn rejects_non_server_urls_and_embedded_secrets() {
        for input in [
            "pi.example.com",
            "file:///tmp/a",
            "javascript:alert(1)",
            "https://user:secret@host",
            "https://host/?token=secret",
            "https://host/#token",
            "https://host/api",
            "https://host/chat/123",
        ] {
            assert!(parse_url(input).is_err(), "{input}");
        }
    }
}
