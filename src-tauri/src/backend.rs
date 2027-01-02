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
    menu::{CheckMenuItem, Menu},
    AppHandle, Emitter, Manager, PhysicalSize, Url, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder,
};

pub const REMOTE_WINDOW: &str = "remote-backend";
pub const LOGO_SCRIPT: &str = include_str!("../../desktop/backend-logo.js");
const MENU_URL: &str = "https://pi-desktop.invalid/backend-switcher";
/// A page asks for a session (or folder) of a computer of the device group:
/// `?id=<computer id | local>&path=</?session=… | /?cwd=… | />` (lib/computer-host.ts).
const OPEN_URL: &str = "https://pi-desktop.invalid/open-computer";
/// Tells the page that this window can show another computer, so the sidebar
/// lists them (lib/computer-host.ts). The window for another computer also
/// names the computer the person sits at.
pub const HOST_SCRIPT: &str =
    "try { Object.defineProperty(window, '__PI_COMPUTER_HOST__', { value: Object.freeze({}) }); } catch (e) {}";
/// The menu entry for this computer's own window.
const LOCAL_ITEM: &str = "backend-select:";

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
/// With it, that computer's name and this computer's own id on the list.
fn parse_peer_address(body: &str) -> Option<(Url, String, Option<String>)> {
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
    let own = value["self"]
        .as_str()
        .filter(|id| is_peer_id(id))
        .map(str::to_string);
    Some((url, name, own))
}

/// What a page may ask a window to show: the app's page, at a session or a
/// folder. Never another path: `/api/…` would run that GET as the owner.
fn app_path(path: &str) -> Option<&str> {
    let allowed = (path == "/" || path.starts_with("/?"))
        && path.len() <= 4096
        && !path.contains(['\\', '#', '\r', '\n']);
    allowed.then_some(path)
}

/// `/?session=<id>` and nothing else: the page can open that without reloading.
fn session_of(path: &str) -> Option<&str> {
    let id = path.strip_prefix("/?session=")?;
    let plain = !id.is_empty()
        && id.len() <= 128
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_');
    plain.then_some(id)
}

/// The request in an `OPEN_URL` navigation: which computer, and where in its app.
fn parse_open_request(url: &Url) -> Option<(String, String)> {
    if !url.as_str().starts_with(OPEN_URL) || url.path() != "/open-computer" {
        return None;
    }
    let mut id = None;
    let mut path = None;
    for (key, value) in url.query_pairs() {
        match key.as_ref() {
            "id" => id = Some(value.into_owned()),
            "path" => path = Some(value.into_owned()),
            _ => {}
        }
    }
    let id = id.filter(|id| id == "local" || is_peer_id(id))?;
    let path = app_path(path.as_deref().unwrap_or("/"))?.to_string();
    Some((id, path))
}

/// The computers this one can show, or none when its own server is not running
/// or it has no device group.
fn fetch_peers() -> Vec<Peer> {
    let Some(base) = crate::shell::local_server_url() else {
        return Vec::new();
    };
    match local_request(&base, "GET", "/api/relay/account") {
        Ok((200, body)) => parse_peers(&body),
        _ => Vec::new(),
    }
}

/// What the window showed last: `backends.json` in the app's config folder.
/// Earlier versions also kept directly reachable servers there (`active`,
/// `remotes`); those fields are ignored when read and gone at the next write.
#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq)]
struct BackendConfig {
    /// The computer of the device group the window showed last, reopened at the
    /// next launch.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    peer: Option<String>,
}

fn write_config(dir: &Path, config: &BackendConfig) -> Result<(), String> {
    fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let pending = dir.join("backends.json.tmp");
    fs::write(
        &pending,
        serde_json::to_vec_pretty(config).map_err(|e| e.to_string())?,
    )
    .map_err(|e| e.to_string())?;
    fs::rename(pending, dir.join("backends.json")).map_err(|e| e.to_string())
}

/// A missing or unreadable file is the same as nothing remembered: the app
/// then opens on this computer.
fn load_config(dir: &Path) -> BackendConfig {
    let mut config = fs::read(dir.join("backends.json"))
        .ok()
        .and_then(|bytes| serde_json::from_slice::<BackendConfig>(&bytes).ok())
        .unwrap_or_default();
    if config.peer.as_deref().is_some_and(|id| !is_peer_id(id)) {
        config.peer = None;
    }
    config
}

fn config_dir(app: &AppHandle) -> Result<std::path::PathBuf, String> {
    app.path().app_config_dir().map_err(|e| e.to_string())
}

/// Keep (or forget) which computer of the group the window shows, for the next launch.
fn remember_peer(app: &AppHandle, id: Option<&str>) {
    let Ok(dir) = config_dir(app) else { return };
    let mut config = load_config(&dir);
    if config.peer.as_deref() == id {
        return;
    }
    config.peer = id.map(str::to_string);
    let _ = write_config(&dir, &config);
}

/// Put `to` where `from` is, so the app keeps its place on screen when the
/// window for another computer takes over from this computer's (or back).
/// The two differ in chrome (one has a native title bar), so the outer frames
/// are matched, not the content sizes.
fn match_frame(from: &WebviewWindow, to: &WebviewWindow) {
    if !from.is_visible().unwrap_or(false) || from.is_minimized().unwrap_or(false) {
        return;
    }
    if from.is_fullscreen().unwrap_or(false) {
        let _ = to.set_fullscreen(true);
        return;
    }
    if to.is_fullscreen().unwrap_or(false) {
        let _ = to.set_fullscreen(false);
    }
    if from.is_maximized().unwrap_or(false) {
        let _ = to.maximize();
        return;
    }
    if to.is_maximized().unwrap_or(false) {
        let _ = to.unmaximize();
    }
    let (Ok(position), Ok(outer)) = (from.outer_position(), from.outer_size()) else {
        return;
    };
    let chrome = match (to.outer_size(), to.inner_size()) {
        (Ok(outer), Ok(inner)) => (
            outer.width.saturating_sub(inner.width),
            outer.height.saturating_sub(inner.height),
        ),
        _ => (0, 0),
    };
    let _ = to.set_size(PhysicalSize::new(
        outer.width.saturating_sub(chrome.0).max(1),
        outer.height.saturating_sub(chrome.1).max(1),
    ));
    let _ = to.set_position(position);
    desktop_log(
        to.app_handle(),
        &format!(
            "backend: {} takes the frame of {} ({}x{} at {},{})",
            to.label(),
            from.label(),
            outer.width,
            outer.height,
            position.x,
            position.y
        ),
    );
}

/// Back to this computer's own window; the server kept running all along.
fn show_local(app: &AppHandle) {
    if let Ok(mut slot) = ACTIVE_PEER.lock() {
        *slot = None;
    }
    remember_peer(app, None);
    if let Some(window) = app.get_webview_window(REMOTE_WINDOW) {
        if let Some(local) = app.get_webview_window(crate::shell::WINDOW_LABEL) {
            match_frame(&window, &local);
        }
        let _ = window.destroy();
    }
    desktop_log(app, "backend: showing this computer");
    crate::shell::show_main_window(app);
}

/// This computer's own window, at a session or folder a page asked for.
fn show_local_at(app: &AppHandle, path: &str) {
    show_local(app);
    if path == "/" {
        return;
    }
    // A session opens in place, the way a clicked notification opens one.
    if let Some(session) = session_of(path) {
        let _ = app.emit(
            crate::shell::NOTIFICATION_CLICKED_EVENT,
            session.to_string(),
        );
        return;
    }
    let target = crate::shell::local_server_url().and_then(|base| base.join(path).ok());
    if let (Some(url), Some(window)) = (target, app.get_webview_window(crate::shell::WINDOW_LABEL))
    {
        let _ = window.navigate(url);
    }
}

/// At launch: show the computer of the device group the window showed last.
/// A launch at login stays hidden, as the local window does.
pub fn reopen_peer(app: &AppHandle) {
    let Ok(dir) = config_dir(app) else { return };
    if let Some(id) = load_config(&dir).peer {
        open_peer(app, &id, true, None);
    }
}

/// This computer's server was started again after it died. The remote window
/// reached the other computer through a port of the old process, so it is
/// pointed at the new one; the relay connection needs a moment after a start,
/// hence the retries. If the other computer cannot be reached any more, this
/// computer's own window takes over.
pub fn server_restarted(app: &AppHandle) {
    let Some(id) = active_peer() else { return };
    let handle = app.clone();
    std::thread::spawn(move || {
        for attempt in 0..6 {
            std::thread::sleep(std::time::Duration::from_secs(if attempt == 0 {
                2
            } else {
                5
            }));
            if active_peer().as_deref() != Some(id.as_str()) {
                return;
            }
            let address = crate::shell::local_server_url()
                .ok_or_else(|| "no local server".to_string())
                .and_then(|base| local_request(&base, "POST", &format!("/api/relay/peers/{id}")))
                .ok()
                .filter(|(status, _)| *status == 200)
                .and_then(|(_, body)| parse_peer_address(&body));
            let Some((url, name, own)) = address else {
                continue;
            };
            let main = handle.clone();
            let _ = handle.run_on_main_thread(move || {
                let visible = main
                    .get_webview_window(REMOTE_WINDOW)
                    .is_some_and(|window| window.is_visible().unwrap_or(false));
                if let Err(error) =
                    show_peer_window(&main, &id, url, &name, own.as_deref(), visible)
                {
                    desktop_log(
                        &main,
                        &format!("backend: could not show computer {id} again: {error}"),
                    );
                }
            });
            return;
        }
        let main = handle.clone();
        let _ = handle.run_on_main_thread(move || {
            desktop_log(
                &main,
                &format!("backend: computer {id} is not reachable after the server restart"),
            );
            let visible = main
                .get_webview_window(REMOTE_WINDOW)
                .is_some_and(|window| window.is_visible().unwrap_or(false));
            if visible {
                show_local(&main);
            }
        });
    });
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
/// `path`: where in that computer's app (`app_path`), when a page asked for a
/// session or a folder.
fn open_peer(app: &AppHandle, id: &str, at_launch: bool, path: Option<String>) {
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
            let shown = opened.and_then(|(url, name, own)| {
                let url = match path.as_deref().and_then(app_path) {
                    Some(path) => url.join(path).map_err(|e| e.to_string())?,
                    None => url,
                };
                show_peer_window(&main, &id, url, &name, own.as_deref(), reveal)
                    .map_err(|e| e.to_string())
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
    viewer: Option<&str>,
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
        None => {
            let window = build_remote_window_with(app, url, viewer, false)?;
            // Where this computer's own window is, before it is shown.
            if let Some(local) = app.get_webview_window(crate::shell::WINDOW_LABEL) {
                match_frame(&local, &window);
            }
            window
        }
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
/// nobody is sitting at. `open:<query>` replays a page's request for a session
/// of a computer (`id=…&path=…`, percent-encoded as in `OPEN_URL`);
/// `frame:<x>x<y>x<width>x<height>` places the window that is showing.
/// `notify:<count>` posts that many session notifications the way the page
/// does, to watch what unanswered notifications cost (shell/notification.rs).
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
            // `frame:<x>x<y>x<width>x<height>` moves the window on screen, in physical pixels.
            if let Some(frame) = step.strip_prefix("frame:") {
                let parts: Vec<i32> = frame.split('x').filter_map(|n| n.parse().ok()).collect();
                if let [x, y, width, height] = parts[..] {
                    let main = handle.clone();
                    let _ = handle.run_on_main_thread(move || {
                        let shown = if showing_peer() {
                            REMOTE_WINDOW
                        } else {
                            crate::shell::WINDOW_LABEL
                        };
                        if let Some(window) = main.get_webview_window(shown) {
                            let _ = window.set_position(tauri::PhysicalPosition::new(x, y));
                            let _ = window.set_size(PhysicalSize::new(
                                width.max(1) as u32,
                                height.max(1) as u32,
                            ));
                        }
                    });
                }
                continue;
            }
            if let Some(count) = step.strip_prefix("notify:") {
                let count: u32 = count.parse().unwrap_or(1);
                for number in 1..=count {
                    let posted = crate::shell::show_session_notification(
                        handle.clone(),
                        format!("Debug notification {number}"),
                        "Posted by PI_DESKTOP_BACKEND_SCRIPT".to_string(),
                        Some(format!("debug-session-{number}")),
                    );
                    if let Err(error) = posted {
                        desktop_log(&handle, &format!("debug notification failed: {error}"));
                    }
                }
                desktop_log(
                    &handle,
                    &format!("backend: debug script posted {count} notifications"),
                );
                continue;
            }
            if let Some(query) = step.strip_prefix("open:") {
                let Ok(url) = Url::parse(&format!("{OPEN_URL}?{query}")) else {
                    continue;
                };
                let main = handle.clone();
                let _ = handle.run_on_main_thread(move || {
                    desktop_log(&main, &format!("backend: debug script opens {url}"));
                    intercept_navigation(&main, crate::shell::WINDOW_LABEL, &url);
                });
                continue;
            }
            let id = match step.strip_prefix("peer:") {
                Some(peer) => format!("backend-peer:{peer}"),
                None if step == "local" => LOCAL_ITEM.to_string(),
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
        open_peer(app, peer, false, None);
        return true;
    }
    if id == LOCAL_ITEM {
        if showing_peer() {
            show_local(app);
        }
        return true;
    }
    false
}

/// This computer and the others of its device group. Choosing one restarts
/// nothing: the others are reached through this computer's own server.
fn show_menu(app: &AppHandle, label: &str, peers: &[Peer]) -> Result<(), String> {
    let Some(window) = app.get_webview_window(label) else {
        return Ok(());
    };
    let menu = Menu::new(app).map_err(|e| e.to_string())?;
    let peer = active_peer();
    let entries = std::iter::once((
        LOCAL_ITEM.to_string(),
        "This computer · 本机".to_string(),
        peer.is_none(),
    ))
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
    // Keep the menu alive on platforms where popup returns before dismissal.
    *app.state::<SwitcherMenu>()
        .0
        .lock()
        .map_err(|e| e.to_string())? = Some(menu.clone());
    window.popup_menu(&menu).map_err(|e| e.to_string())
}

pub fn intercept_navigation(app: &AppHandle, label: &str, url: &Url) -> bool {
    if url.as_str().starts_with(OPEN_URL) {
        // Anything else under that address is not a page either: swallow it.
        if let Some((id, path)) = parse_open_request(url) {
            desktop_log(app, &format!("backend: a page asked for {id} at {path}"));
            if id == "local" {
                show_local_at(app, &path);
            } else {
                open_peer(app, &id, false, Some(path));
            }
        }
        return true;
    }
    if url.as_str() != MENU_URL {
        return false;
    }
    let handle = app.clone();
    let label = label.to_string();
    // Asking the local server for the device group must not hold up the window.
    std::thread::spawn(move || {
        let peers = fetch_peers();
        // A computer on its own has nothing to switch to.
        if peers.is_empty() && !showing_peer() {
            return;
        }
        let main = handle.clone();
        let _ = handle.run_on_main_thread(move || {
            if let Err(error) = show_menu(&main, &label, &peers) {
                desktop_log(&main, &format!("backend: could not show the menu: {error}"));
            }
        });
    });
    true
}

fn build_remote_window_with(
    app: &AppHandle,
    url: Url,
    viewer: Option<&str>,
    visible: bool,
) -> tauri::Result<WebviewWindow> {
    if let Ok(mut slot) = REMOTE_ORIGIN.lock() {
        *slot = Some(url.clone());
    }
    let handle = app.clone();
    // The computer the person sits at, for the page's sidebar (lib/computer-host.ts).
    // Its id is letters, digits, `-` and `_` (`is_peer_id`), so it needs no escaping.
    let host_script = match viewer.filter(|id| is_peer_id(id)) {
        Some(id) => format!(
            "try {{ Object.defineProperty(window, '__PI_COMPUTER_HOST__', {{ value: Object.freeze({{ viewer: '{id}' }}) }}); }} catch (e) {{}}"
        ),
        None => HOST_SCRIPT.to_string(),
    };
    // The page of another computer may open the native picker or ask for another
    // computer (navigations this window intercepts); it has no IPC at all.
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
        .initialization_script(&host_script)
        .on_navigation(move |url| {
            if intercept_navigation(&handle, REMOTE_WINDOW, url) {
                return false;
            }
            // The remote window runs the other computer's page, previews and
            // "Run scripts" frames included: the same rule as this computer's
            // own window, so its `srcdoc` frames are not cancelled (blank).
            let within = REMOTE_ORIGIN
                .lock()
                .ok()
                .and_then(|slot| slot.clone())
                .is_some_and(|origin| crate::native_prefs::allows_window_navigation(url, &origin));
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
    #[test]
    fn the_computer_shown_last_is_remembered() {
        let dir = std::env::temp_dir().join(format!(
            "pi-backends-peer-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        // Nothing saved yet, or a file that is not JSON: nothing remembered.
        assert_eq!(super::load_config(&dir).peer, None);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("backends.json"), "{").unwrap();
        assert_eq!(super::load_config(&dir).peer, None);
        // A file from a version that kept directly reachable servers still loads;
        // the server it had selected is not followed.
        std::fs::write(
            dir.join("backends.json"),
            r#"{"active":"https://pi.example.com/","remotes":[{"name":"Old","url":"https://pi.example.com/"}]}"#,
        )
        .unwrap();
        let mut config = super::load_config(&dir);
        assert_eq!(config.peer, None);
        config.peer = Some("b".repeat(22));
        super::write_config(&dir, &config).unwrap();
        assert_eq!(super::load_config(&dir).peer, Some("b".repeat(22)));
        let written = std::fs::read_to_string(dir.join("backends.json")).unwrap();
        assert!(!written.contains("remotes") && !written.contains("active"));
        // Anything that is not a computer id is dropped.
        std::fs::write(dir.join("backends.json"), r#"{"peer":"../x"}"#).unwrap();
        assert_eq!(super::load_config(&dir).peer, None);
        config.peer = None;
        super::write_config(&dir, &config).unwrap();
        assert!(!std::fs::read_to_string(dir.join("backends.json"))
            .unwrap()
            .contains("peer"));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_page_may_only_ask_for_a_computer_and_an_app_page() {
        let peer = "b".repeat(22);
        let ask = |query: &str| {
            super::parse_open_request(
                &tauri::Url::parse(&format!("{}?{query}", super::OPEN_URL)).unwrap(),
            )
        };
        assert_eq!(
            ask(&format!("id={peer}&path=%2F%3Fsession%3Dabc-123")),
            Some((peer.clone(), "/?session=abc-123".to_string()))
        );
        assert_eq!(
            ask("id=local&path=%2F%3Fcwd%3D%252FUsers%252Fme%252Fa%2520b"),
            Some((
                "local".to_string(),
                "/?cwd=%2FUsers%2Fme%2Fa%20b".to_string()
            ))
        );
        // No path means the computer's start page.
        assert_eq!(
            ask(&format!("id={peer}")),
            Some((peer.clone(), "/".to_string()))
        );
        // Not a computer, and never anything but the app's own page.
        assert_eq!(ask("id=short&path=%2F"), None);
        assert_eq!(ask("path=%2F"), None);
        assert_eq!(ask(&format!("id={peer}&path=%2Fapi%2Fsessions")), None);
        assert_eq!(
            ask(&format!("id={peer}&path=https%3A%2F%2Fexample.com%2F")),
            None
        );
        assert_eq!(ask(&format!("id={peer}&path=%2F%3Fa%3D1%23x")), None);
        assert_eq!(ask(&format!("id={peer}&path=%2F%5C%5Cevil")), None);
        // Another address of the reserved host is not this request.
        assert_eq!(
            super::parse_open_request(
                &tauri::Url::parse("https://pi-desktop.invalid/open-computer-x?id=local").unwrap()
            ),
            None
        );
        assert_eq!(
            super::parse_open_request(&tauri::Url::parse(super::MENU_URL).unwrap()),
            None
        );

        // Only a plain session id opens in place; anything else reloads the page.
        assert_eq!(super::session_of("/?session=abc-123_X"), Some("abc-123_X"));
        assert_eq!(super::session_of("/?session=abc&cwd=/x"), None);
        assert_eq!(super::session_of("/?session="), None);
        assert_eq!(super::session_of("/?cwd=/x"), None);
        assert_eq!(super::session_of("/"), None);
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
        let (url, name, own) =
            super::parse_peer_address(r#"{"url":"http://127.0.0.1:41234/","name":"Mac mini"}"#)
                .unwrap();
        assert_eq!(url.as_str(), "http://127.0.0.1:41234/");
        assert_eq!(name, "Mac mini");
        assert_eq!(own, None);
        // This computer's own id comes along; anything that is not an id is dropped.
        let own_id = "a".repeat(22);
        let (_, _, own) = super::parse_peer_address(&format!(
            r#"{{"url":"http://127.0.0.1:41234/","name":"Mac mini","self":"{own_id}"}}"#
        ))
        .unwrap();
        assert_eq!(own, Some(own_id));
        let (_, _, own) = super::parse_peer_address(
            r#"{"url":"http://127.0.0.1:41234/","name":"Mac mini","self":"'});alert(1)//"}"#,
        )
        .unwrap();
        assert_eq!(own, None);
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
}
