// Sheet desktop app, Rust (Tauri) shell for macOS and Windows. It does what app/main.mjs does for
// the Electron app: opening it starts Sheet (editor and MCP server on http://127.0.0.1:4317) and
// quitting stops it. The window is the system web view (WebKit on macOS, WebView2 on Windows)
// instead of a bundled Chromium. The server stays the Node code in src/, run as a child process
// (server.rs); if it crashes it is restarted and the editor reloads, while the window stays open.
#![cfg_attr(all(windows, not(debug_assertions)), windows_subsystem = "windows")]
mod platform;
mod server;

use platform::{alert, copy, open_external};
use serde_json::{json, Value};
use server::{Paths, Server, StartError};
use std::io::{Read, Write};
use std::net::TcpStream;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering::SeqCst};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
#[cfg(target_os = "macos")]
use tauri::menu::{Menu, MenuItemBuilder, SubmenuBuilder};
use tauri::webview::{DownloadEvent, NewWindowResponse, PageLoadEvent};
use tauri::window::Color;
use tauri::{AppHandle, Manager, RunEvent, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent};

const PORT: u16 = 4317;
const ORIGIN: &str = "http://127.0.0.1:4317";

// Runs in the editor page before its own scripts. `sheetDesktop` is what public/app/reload.mjs
// and the window-chrome script in public/index.html look for. The strip marks its drag area
// with -webkit-app-region, which only Electron reads, so dragging is forwarded here.
const EDITOR_SCRIPT: &str = r#"(() => {
  const invoke = (cmd, args) => window.__TAURI_INTERNALS__.invoke(cmd, args);
  Object.defineProperty(window, 'sheetDesktop', { value: Object.freeze({ native: 'tauri', reload: () => invoke('sheet_reload') }) });
  addEventListener('mousedown', event => {
    const target = event.target;
    if (event.button !== 0 || !target.closest?.('#strip') ||
        target.closest('button, a, input, select, textarea, [contenteditable], #strip-tabs, .file-tab')) return;
    event.preventDefault();
    invoke('sheet_window', { action: event.detail === 2 ? 'zoom' : 'drag' }).catch(() => {});
  }, true);
})();"#;

// Windows only. The window has no title bar: the page draws its buttons (#win-controls in
// public/index.html), and with no menu bar the menu's shortcuts are caught here.
#[cfg(windows)]
const WINDOWS_SCRIPT: &str = r#"(() => {
  const invoke = (cmd, args) => window.__TAURI_INTERNALS__.invoke(cmd, args);
  addEventListener('click', event => {
    const button = event.target.closest?.('[data-window-action]');
    if (button) invoke('sheet_window', { action: button.dataset.windowAction }).catch(() => {});
  }, true);
  const shortcuts = { t: 'new-file', w: 'close-tab', W: 'close-window', r: 'reload', Enter: 'present', O: 'show-files', I: 'devtools' };
  addEventListener('keydown', event => {
    let id = event.key === 'F11' ? 'fullscreen' : null;
    if (!id && event.ctrlKey && !event.altKey && !event.metaKey) {
      id = shortcuts[event.key.length === 1 ? (event.shiftKey ? event.key.toUpperCase() : event.key.toLowerCase()) : event.key];
    }
    if (!id) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    invoke('sheet_menu', { id }).catch(() => {});
  }, true);
  // In WebView2 a presentation's element fullscreen only fills the window; take the window along.
  document.addEventListener('fullscreenchange', () => {
    invoke('sheet_window', { action: document.fullscreenElement ? 'fullscreen' : 'windowed' }).catch(() => {});
  });
})();"#;

struct Shell {
    server: Mutex<Option<Arc<Server>>>,
    paths: Mutex<Paths>,
    reloading: AtomicBool,
    quitting: AtomicBool,
}

// A standalone build carries the app code and its own Node; a development build runs this
// checkout with the system's Node.
fn project() -> PathBuf {
    std::env::var_os("SHEET_PROJECT").map(PathBuf::from)
        .or_else(|| platform::bundled().map(|r| r.join("app")))
        .unwrap_or_else(|| Path::new(env!("CARGO_MANIFEST_DIR")).join(".."))
}

fn node() -> PathBuf {
    std::env::var_os("SHEET_NODE").map(PathBuf::from)
        .or_else(|| platform::bundled().map(|r| platform::bundled_node(&r)).filter(|p| p.is_file()))
        .or_else(|| platform::NODE_DIRS.iter().map(|dir| Path::new(dir).join("node")).find(|p| p.is_file()))
        .unwrap_or_else(|| PathBuf::from("node"))
}

fn default_paths() -> Paths {
    let root = std::env::var_os("SHEET_DATA_DIR").map(PathBuf::from).unwrap_or_else(|| platform::home().join("Sheet"));
    Paths::from_root(root)
}

// Another Sheet (e.g. `npm start` in a terminal) may already be serving this port; then just show it.
fn running_sheet() -> Option<PathBuf> {
    let timeout = Duration::from_millis(1500);
    let mut stream = TcpStream::connect_timeout(&([127, 0, 0, 1], PORT).into(), timeout).ok()?;
    stream.set_read_timeout(Some(timeout)).ok()?;
    stream.write_all(b"GET /api/health HTTP/1.0\r\nHost: 127.0.0.1\r\n\r\n").ok()?;
    let mut response = String::new();
    stream.read_to_string(&mut response).ok()?;
    let body: Value = serde_json::from_str(response.split_once("\r\n\r\n")?.1).ok()?;
    (body["app"] == "sheet").then(|| PathBuf::from(body["data"].as_str().unwrap_or_default()))
}

fn start(app: &AppHandle) -> Result<(), StartError> {
    let shell = app.state::<Shell>();
    if let Some(root) = running_sheet() {
        *shell.paths.lock().unwrap() = Paths::from_root(root);
        return Ok(());
    }
    let (crashed, quit) = (app.clone(), app.clone());
    let exe = std::env::current_exe().map(|p| p.display().to_string()).unwrap_or_default();
    // Only a standalone app can replace itself with a downloaded release.
    let env = [
        ("SHEET_INSTALLABLE", if platform::bundled().is_some() { "1" } else { "" }.to_string()),
        ("SHEET_SHELL_EXE", exe),
        ("SHEET_SHELL_PID", std::process::id().to_string()),
        ("SHEET_VERSION", app.package_info().version.to_string()),
    ];
    let server = Server::start(&project(), &node(), PORT, &env, move |code| recover(crashed, code), move || quit.exit(0))?;
    *shell.paths.lock().unwrap() = server.paths.clone();
    *shell.server.lock().unwrap() = Some(server);
    Ok(())
}

// The server runs in its own process; if it dies, start a new one and reload the editor on it.
fn recover(app: AppHandle, code: Option<i32>) {
    let shell = app.state::<Shell>();
    *shell.server.lock().unwrap() = None;
    if shell.quitting.load(SeqCst) || shell.reloading.load(SeqCst) { return; }
    eprintln!("Sheet server exited unexpectedly (code {code:?}); restarting it.");
    if let Err(error) = start(&app) {
        alert("Sheet could not restart", &error.message);
        app.exit(1);
        return;
    }
    if let Some(window) = app.get_webview_window("main") { let _ = window.eval("location.reload()"); }
}

// Exact origin match: a prefix test would also admit http://127.0.0.1:43170.
fn is_editor(url: &tauri::Url) -> bool {
    url.origin().ascii_serialization() == ORIGIN
}

fn toast(app: &AppHandle, message: &str, error: bool) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.eval(format!("window.sheetToast?.({}, {{ error: {error} }})", json!(message)));
    }
}

fn dispatch(app: &AppHandle, event: &str) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.eval(format!("document.dispatchEvent(new Event({}))", json!(event)));
    }
}

fn sync_window_controls(window: &WebviewWindow) {
    let fullscreen = window.is_fullscreen().unwrap_or(false);
    #[cfg(not(windows))]
    let script = format!("document.documentElement.classList.add('in-app'); document.documentElement.classList.toggle('mac-window-controls', {});", !fullscreen);
    #[cfg(windows)]
    let script = format!("{{ const c = document.documentElement.classList; c.add('in-app', 'win'); c.toggle('native-win-controls', {}); c.toggle('window-maximized', {}); }}",
        !fullscreen, window.is_maximized().unwrap_or(false));
    let _ = window.eval(script);
}

// Same rules as safeFileName() in src/server/paths.mjs.
fn safe_file_name(name: &str) -> String {
    let (mut safe, mut in_run) = (String::new(), false);
    for c in name.chars() {
        let bad = matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|') || (c as u32) < 0x20;
        if !bad { safe.push(c); } else if !in_run { safe.push('-'); }
        in_run = bad;
    }
    let safe: String = safe.chars().take(120).collect();
    let safe = safe.trim_end_matches(['.', ' ']);
    if safe.is_empty() { "Untitled".into() } else { safe.into() }
}

fn unique_target(folder: &Path, name: &str) -> PathBuf {
    let file = Path::new(name);
    let base = file.file_stem().and_then(|s| s.to_str()).unwrap_or(name);
    let ext = file.extension().and_then(|s| s.to_str()).map(|e| format!(".{e}")).unwrap_or_default();
    let mut target = folder.join(name);
    let mut n = 1;
    while target.exists() {
        n += 1;
        target = folder.join(format!("{base} {n}{ext}"));
    }
    target
}

fn read_reload_state(paths: &Paths) -> Option<Value> {
    let marker = paths.system.join("reload.json");
    let state: Value = serde_json::from_str(&std::fs::read_to_string(&marker).ok()?).ok()?;
    let _ = std::fs::remove_file(&marker);
    let age = now_ms() - state["requestedAt"].as_f64()?;
    (state["version"] == 1 && (0.0..120_000.0).contains(&age)).then_some(state)
}

// After an update restart, say whether the new version is the one now running.
enum UpdateReport { Installed(String), Failed(String) }

fn take_update_report(app: &AppHandle, paths: &Paths) -> Option<UpdateReport> {
    let marker = paths.system.join("update.json");
    let pending: Value = serde_json::from_str(&std::fs::read_to_string(&marker).ok()?).ok()?;
    let _ = std::fs::remove_file(&marker);
    let version = pending["version"].as_str().unwrap_or_default().to_string();
    Some(if version == app.package_info().version.to_string() { UpdateReport::Installed(version) } else { UpdateReport::Failed(version) })
}

fn now_ms() -> f64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as f64).unwrap_or(0.0)
}

fn create_window(app: &AppHandle) -> tauri::Result<()> {
    let paths = app.state::<Shell>().paths.lock().unwrap().clone();
    let restored = read_reload_state(&paths);
    let update = Mutex::new(take_update_report(app, &paths));
    let (current, log) = (app.package_info().version.to_string(), paths.system.join("update.log"));
    let mut builder = WebviewWindowBuilder::new(app, "main", WebviewUrl::External(ORIGIN.parse().unwrap()))
        .title("Sheet")
        .inner_size(1440.0, 900.0)
        .min_inner_size(960.0, 600.0)
        .background_color(Color(0x2C, 0x2C, 0x2C, 0xFF))
        .theme(Some(tauri::Theme::Dark))
        .visible(false)
        .initialization_script(EDITOR_SCRIPT)
        // Links to other sites open in the browser, never inside Sheet.
        .on_navigation(|url| {
            if is_editor(url) { return true; }
            if ["http", "https", "mailto"].contains(&url.scheme()) { open_external(url.as_str()); }
            false
        })
        .on_new_window(|url, _features| {
            if ["http", "https", "mailto"].contains(&url.scheme()) { open_external(url.as_str()); }
            NewWindowResponse::Deny
        })
        // Exports from the editor are saved straight into the data folder's Exports/.
        .on_download(|webview, event| {
            match event {
                DownloadEvent::Requested { destination, .. } => {
                    let exports = webview.state::<Shell>().paths.lock().unwrap().exports.clone();
                    let _ = std::fs::create_dir_all(&exports);
                    let name = safe_file_name(destination.file_name().and_then(|n| n.to_str()).unwrap_or("Export"));
                    *destination = unique_target(&exports, &name);
                }
                DownloadEvent::Finished { path, success, .. } => {
                    let name = path.as_ref().and_then(|p| p.file_name()).map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
                    let app = webview.app_handle();
                    if success { toast(app, &format!("Saved to Sheet/Exports/{name}"), false); }
                    else { toast(app, "Download could not be saved. Try again.", true); }
                }
                _ => {}
            }
            true
        });
    #[cfg(target_os = "macos")]
    {
        // Unlike Electron's trafficLightPosition, tao's y grows the titlebar container and leaves the
        // buttons' system offset in place, so y = 22 puts them centered on the 40px tab strip.
        builder = builder.title_bar_style(tauri::TitleBarStyle::Overlay).hidden_title(true)
            .traffic_light_position(tauri::LogicalPosition::new(14.0, 22.0));
    }
    #[cfg(windows)]
    { builder = builder.decorations(false).shadow(true).initialization_script(WINDOWS_SCRIPT); }
    if let Some(b) = restored.as_ref().map(|s| &s["bounds"]) {
        if let (Some(x), Some(y), Some(w), Some(h)) = (b["x"].as_f64(), b["y"].as_f64(), b["width"].as_f64(), b["height"].as_f64()) {
            builder = builder.position(x, y).inner_size(w.max(960.0), h.max(600.0));
        }
    }
    let shown = Arc::new(AtomicBool::new(false));
    builder = builder.on_page_load(move |window, payload| {
        #[cfg(debug_assertions)]
        eprintln!("page load {:?} {}", payload.event(), payload.url());
        if payload.event() != PageLoadEvent::Finished { return; }
        sync_window_controls(&window);
        #[cfg(debug_assertions)]
        if std::env::var_os("SHEET_PROBE").is_some() { let _ = window.eval(PROBE_SCRIPT); }
        if shown.swap(true, SeqCst) { return; }
        if let Some(state) = &restored {
            if state["maximized"] == true { let _ = window.maximize(); }
            if state["fullscreen"] == true { let _ = window.set_fullscreen(true); }
            toast(window.app_handle(), "Sheet reloaded. Latest local changes are ready.", false);
        }
        match update.lock().unwrap().take() {
            Some(UpdateReport::Installed(version)) => toast(window.app_handle(), &format!("Sheet updated to {version}"), false),
            Some(UpdateReport::Failed(version)) => {
                let message = format!("Sheet {current} is still installed. Details are in {}.", log.display());
                thread::spawn(move || alert(&format!("Sheet {version} could not be installed"), &message));
            }
            None => {}
        }
        let _ = window.show();
        let _ = window.set_focus();
    });
    let window = builder.build()?;
    // WebView2's browser keys (F5 and Ctrl+R reload, Ctrl+P print, Ctrl+F find...) would act on
    // the editor page itself. Editing keys such as Ctrl+C and Ctrl+Z keep working.
    #[cfg(windows)]
    let _ = window.with_webview(|webview| unsafe {
        use webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2Settings3;
        use windows::core::Interface;
        if let Ok(settings) = webview.controller().CoreWebView2().and_then(|core| core.Settings()) {
            if let Ok(settings) = settings.cast::<ICoreWebView2Settings3>() { let _ = settings.SetAreBrowserAcceleratorKeysEnabled(false); }
        }
    });
    let events = window.clone();
    window.on_window_event(move |event| {
        if let WindowEvent::Resized(_) = event { sync_window_controls(&events); }
    });
    Ok(())
}

fn reload_marker(window: &WebviewWindow) -> tauri::Result<Value> {
    let scale = window.scale_factor()?;
    let position = window.outer_position()?.to_logical::<f64>(scale);
    let size = window.inner_size()?.to_logical::<f64>(scale);
    Ok(json!({ "version": 1, "requestedAt": now_ms(),
        "bounds": { "x": position.x, "y": position.y, "width": size.width, "height": size.height },
        "maximized": window.is_maximized()?, "fullscreen": window.is_fullscreen()? }))
}

// A full process restart reloads the server's modules as well as editor assets.
fn reload_app(app: &AppHandle) -> Result<Value, String> {
    let shell = app.state::<Shell>();
    if shell.reloading.load(SeqCst) { return Ok(json!({ "status": "restarting" })); }
    let server = shell.server.lock().unwrap().clone().ok_or(
        "Sheet is connected to a server started separately. Stop that server, then reopen Sheet so Reload can restart the whole app.")?;
    shell.reloading.store(true, SeqCst);
    let marker = shell.paths.lock().unwrap().system.join("reload.json");
    let result = (|| {
        server.prepare_reload()?;
        let window = app.get_webview_window("main").ok_or("The Sheet window is closed.")?;
        let state = reload_marker(&window).map_err(|e| e.to_string())?;
        std::fs::write(&marker, state.to_string()).map_err(|e| e.to_string())?;
        server.stop()
    })();
    match result {
        Ok(()) => {
            *shell.server.lock().unwrap() = None;
            let app = app.clone();
            // Let the editor receive its result before this process is replaced.
            thread::spawn(move || { thread::sleep(Duration::from_millis(100)); app.restart(); });
            Ok(json!({ "status": "restarting" }))
        }
        Err(error) => {
            let _ = std::fs::remove_file(&marker);
            let alive = shell.server.lock().unwrap().clone();
            match alive {
                Some(server) => server.cancel_reload(),
                None => { let _ = start(app); }
            }
            shell.reloading.store(false, SeqCst);
            Err(error)
        }
    }
}

fn from_editor(webview: &tauri::Webview) -> bool {
    webview.label() == "main" && webview.url().map(|u| is_editor(&u)).unwrap_or(false)
}

#[tauri::command]
async fn sheet_reload(app: AppHandle, webview: tauri::Webview) -> Result<Value, String> {
    if !from_editor(&webview) { return Err("Reload is only available from the Sheet editor.".into()); }
    tauri::async_runtime::spawn_blocking(move || reload_app(&app)).await.map_err(|e| e.to_string())?
}

#[tauri::command]
fn sheet_window(window: tauri::Window, action: String) -> Result<(), String> {
    match action.as_str() {
        "drag" => window.start_dragging(),
        "zoom" => if window.is_maximized().unwrap_or(false) { window.unmaximize() } else { window.maximize() },
        "minimize" => window.minimize(),
        "close" => window.close(),
        "fullscreen" => window.set_fullscreen(true),
        "windowed" => window.set_fullscreen(false),
        _ => return Err("Unknown window action.".into()),
    }.map_err(|e| e.to_string())
}

// Menu items the Windows app reaches by keyboard shortcut, since it has no menu bar.
const SHORTCUT_ITEMS: [&str; 8] = ["new-file", "close-tab", "close-window", "reload", "present", "show-files", "devtools", "fullscreen"];

#[tauri::command]
fn sheet_menu(app: AppHandle, webview: tauri::Webview, id: String) -> Result<(), String> {
    if !from_editor(&webview) || !SHORTCUT_ITEMS.contains(&id.as_str()) { return Err("Unknown menu item.".into()); }
    on_menu(&app, &id);
    Ok(())
}

// Debug builds with SHEET_PROBE set: the editor reports its state every half second, so
// test/desktop-app.mjs can check the shell without reading the screen.
#[cfg(debug_assertions)]
const PROBE_SCRIPT: &str = r#"setInterval(async () => {
  const invoke = (...a) => window.__TAURI_INTERNALS__.invoke(...a);
  const ipc = await Promise.resolve().then(() => invoke('sheet_window', { action: 'probe' })).then(() => 'ok', e => String(e));
  const strip = document.querySelector('#strip');
  const store = await import('/app/store.mjs').then(m => m.store, () => null);
  const controls = document.querySelector('#win-controls');
  const report = JSON.stringify({ ipc, classes: document.documentElement.className, winControls: controls && getComputedStyle(controls).display,
    desktop: window.sheetDesktop?.native, strip: strip && getComputedStyle(strip).display, stripPad: strip && getComputedStyle(strip).paddingLeft,
    title: document.title, tabs: document.querySelectorAll('#strip .file-tab').length, editor: !!document.querySelector('#rail [data-tool]'),
    boards: store?.file?.pages?.[0]?.children?.length ?? null, loadedAt: performance.timeOrigin, ua: navigator.userAgent });
  await invoke('sheet_probe', { report });
}, 500);"#;

#[cfg(debug_assertions)]
#[tauri::command]
fn sheet_probe(report: String) { eprintln!("PROBE {report}"); }

#[cfg(target_os = "macos")]
fn build_menu(app: &AppHandle) -> tauri::Result<Menu<tauri::Wry>> {
    let mcp_url = format!("{ORIGIN}/mcp");
    let item = |id: &str, text: &str, accelerator: Option<&str>| {
        let builder = MenuItemBuilder::with_id(id, text);
        match accelerator { Some(keys) => builder.accelerator(keys), None => builder }.build(app)
    };
    let sheet = SubmenuBuilder::new(app, "Sheet")
        .about(None).item(&item("team", "Team…", None)?)
        .separator().services().separator()
        .hide().hide_others().show_all().separator().quit()
        .build()?;
    let file = SubmenuBuilder::new(app, "File")
        .item(&item("show-files", "Show Files in Finder", Some("Shift+CmdOrCtrl+O"))?)
        .item(&item("show-exports", "Show Exports in Finder", None)?)
        .separator()
        .item(&item("copy-mcp", "Copy MCP Address", None)?)
        .item(&item("copy-claude", "Copy Claude Code Command", None)?)
        .separator()
        .item(&item("new-file", "New File", Some("CmdOrCtrl+T"))?)
        .item(&item("close-tab", "Close Tab", Some("CmdOrCtrl+W"))?)
        .item(&item("close-window", "Close Window", Some("Shift+CmdOrCtrl+W"))?)
        .build()?;
    let edit = SubmenuBuilder::new(app, "Edit")
        .undo().redo().separator().cut().copy().paste().select_all()
        .build()?;
    let view = SubmenuBuilder::new(app, "View")
        .item(&item("present", "Present Boards", Some("CmdOrCtrl+Enter"))?)
        .separator()
        .item(&item("reload", "Reload Sheet", Some("CmdOrCtrl+R"))?)
        .item(&item("devtools", "Toggle Developer Tools", Some("Alt+CmdOrCtrl+I"))?)
        .separator().fullscreen()
        .build()?;
    let window = SubmenuBuilder::new(app, "Window").minimize().maximize().build()?;
    let help = SubmenuBuilder::new(app, "Help")
        .item(&MenuItemBuilder::new(format!("MCP server: {mcp_url}")).enabled(false).build(app)?)
        .item(&item("open-folder", "Open the Sheet folder (~/Sheet)", None)?)
        .build()?;
    Menu::with_items(app, &[&sheet, &file, &edit, &view, &window, &help])
}

fn on_menu(app: &AppHandle, id: &str) {
    let paths = app.state::<Shell>().paths.lock().unwrap().clone();
    let mcp_url = format!("{ORIGIN}/mcp");
    match id {
        "team" => dispatch(app, "sheet:team"),
        "show-files" | "open-folder" => open_external(&paths.root.to_string_lossy()),
        "show-exports" => { let _ = std::fs::create_dir_all(&paths.exports); open_external(&paths.exports.to_string_lossy()); }
        "copy-mcp" => copy(&mcp_url),
        "copy-claude" => copy(&format!("claude mcp add --transport http --scope user sheet {mcp_url}")),
        "new-file" => dispatch(app, "sheet:new-file"),
        "close-tab" => dispatch(app, "sheet:close-tab"),
        "close-window" => if let Some(w) = app.get_webview_window("main") { let _ = w.close(); },
        "present" => dispatch(app, "sheet:present"),
        "reload" => dispatch(app, "sheet:reload"),
        "devtools" => if let Some(w) = app.get_webview_window("main") {
            if w.is_devtools_open() { w.close_devtools() } else { w.open_devtools() }
        },
        "fullscreen" => if let Some(w) = app.get_webview_window("main") {
            let _ = w.set_fullscreen(!w.is_fullscreen().unwrap_or(false));
        },
        _ => {}
    }
}

fn main() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
        }))
        .manage(Shell { server: Mutex::new(None), paths: Mutex::new(default_paths()), reloading: AtomicBool::new(false), quitting: AtomicBool::new(false) })
        .invoke_handler({
            #[cfg(debug_assertions)] { tauri::generate_handler![sheet_reload, sheet_window, sheet_menu, sheet_probe] }
            #[cfg(not(debug_assertions))] { tauri::generate_handler![sheet_reload, sheet_window, sheet_menu] }
        })
        .on_menu_event(|app, event| on_menu(app, event.id().as_ref()))
        .setup(|app| {
            let handle = app.handle().clone();
            // The probe test asks for a normal quit (as from the menu) by writing "quit" to stdin.
            #[cfg(debug_assertions)]
            if std::env::var_os("SHEET_PROBE").is_some() {
                let quit = handle.clone();
                thread::spawn(move || {
                    for line in std::io::stdin().lines().map_while(Result::ok) { if line.trim() == "quit" { quit.exit(0); } }
                });
            }
            if let Err(error) = start(&handle) {
                let message = if error.code.as_deref() == Some("EADDRINUSE") {
                    format!("Port {PORT} is used by another program. Close it and open Sheet again.")
                } else { error.message };
                alert("Sheet could not start", &message);
                std::process::exit(1);
            }
            // The Windows window has no menu bar; its shortcuts come through sheet_menu.
            #[cfg(target_os = "macos")]
            app.set_menu(build_menu(&handle)?)?;
            if let Err(error) = create_window(&handle) {
                let hint = if cfg!(windows) { "\n\nSheet needs the Microsoft Edge WebView2 Runtime. Install it from https://go.microsoft.com/fwlink/p/?LinkId=2124703, then open Sheet again." } else { "" };
                alert("Sheet could not open its window", &format!("{error}{hint}"));
                std::process::exit(1); // the server sees its input close, saves and exits
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("Sheet could not start its window");

    app.run(|app, event| match event {
        // Quitting saves everything first. If the final save fails, Sheet stays open.
        RunEvent::ExitRequested { api, .. } => {
            let shell = app.state::<Shell>();
            let Some(server) = shell.server.lock().unwrap().clone() else { return };
            api.prevent_exit();
            if shell.reloading.load(SeqCst) || shell.quitting.swap(true, SeqCst) { return; }
            let app = app.clone();
            thread::spawn(move || {
                let shell = app.state::<Shell>();
                match server.stop() {
                    Ok(()) => { *shell.server.lock().unwrap() = None; app.exit(0); }
                    Err(error) => {
                        shell.quitting.store(false, SeqCst);
                        alert("Sheet could not finish saving", &format!("{error}\n\nSheet stayed open to protect your work."));
                    }
                }
            });
        }
        #[cfg(target_os = "macos")]
        RunEvent::Reopen { has_visible_windows: false, .. } => {
            if app.get_webview_window("main").is_none() { let _ = create_window(app); }
        }
        _ => {}
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_editor_origin_counts_as_the_editor() {
        let url = |s: &str| tauri::Url::parse(s).unwrap();
        assert!(is_editor(&url("http://127.0.0.1:4317/")));
        assert!(is_editor(&url("http://127.0.0.1:4317/file-assets/a.png?x=1")));
        assert!(!is_editor(&url("http://127.0.0.1:43170/")));
        assert!(!is_editor(&url("http://localhost:4317/")));
        assert!(!is_editor(&url("https://127.0.0.1:4317/")));
        assert!(!is_editor(&url("http://127.0.0.1:4317@evil.example/")));
    }

    #[test]
    fn export_names_match_the_server_rules() {
        assert_eq!(safe_file_name("a/b:c*?.png"), "a-b-c-.png");
        assert_eq!(safe_file_name("..."), "Untitled");
        assert_eq!(safe_file_name("name. "), "name");
        assert_eq!(safe_file_name("tab\there"), "tab-here");
        assert_eq!(safe_file_name(&"x".repeat(200)).len(), 120);
    }

    #[test]
    fn exports_never_overwrite() {
        let dir = std::env::temp_dir().join(format!("sheet-unique-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        assert_eq!(unique_target(&dir, "Board.png"), dir.join("Board.png"));
        std::fs::write(dir.join("Board.png"), b"").unwrap();
        assert_eq!(unique_target(&dir, "Board.png"), dir.join("Board 2.png"));
        std::fs::write(dir.join("Board 2.png"), b"").unwrap();
        assert_eq!(unique_target(&dir, "Board.png"), dir.join("Board 3.png"));
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
