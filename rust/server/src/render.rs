//! Native rendering: Chromium's real DOM/CSS engine, driven directly over CDP.
//!
//! Executable discovery follows MIGRATION.md: SHEET_CHROMIUM, assets_dir/renderer,
//! then a repository .browsers directory. Recursive bundle discovery understands
//! Chromium's macOS .app and headless-shell layouts as well as Linux and Windows.
//! ffmpeg uses SHEET_FFMPEG, the same bundle/cache roots, then PATH. A candidate
//! must supply the requested encoder and muxer (some browser caches contain only
//! a small recording build). Explicit environment overrides never silently fall back.
//! No Node, Playwright, shell commands, or application JavaScript files are used.
//! The JavaScript below is limited to CDP DOM measurement and animation control.
use base64::{engine::general_purpose::STANDARD, Engine};
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    path::{Component, Path, PathBuf},
    process::Stdio,
    sync::OnceLock,
    time::Duration,
};
use tempfile::TempDir;
use tokio::{
    io::AsyncWriteExt,
    net::TcpStream,
    process::{Child, Command},
    sync::{Mutex, Semaphore},
    time::{sleep, timeout, Instant},
};
use tokio_tungstenite::{connect_async, tungstenite::Message, MaybeTlsStream, WebSocketStream};

const COMMAND_TIMEOUT: Duration = Duration::from_secs(45);
const MAX_PIXELS: f64 = 64_000_000.0;
// Each render is a full headless browser, so running several at once is what
// heats a small machine. Two stays the ceiling; machines with four cores or
// fewer render one at a time. SHEET_RENDER_SLOTS overrides both for tuning.
static RENDER_SLOTS: std::sync::OnceLock<Semaphore> = std::sync::OnceLock::new();
fn render_slot_count(cores: usize) -> usize {
    if cores <= 4 {
        1
    } else {
        2
    }
}
fn render_slots() -> &'static Semaphore {
    RENDER_SLOTS.get_or_init(|| {
        let configured = std::env::var("SHEET_RENDER_SLOTS")
            .ok()
            .and_then(|value| value.parse::<usize>().ok())
            .filter(|value| (1..=4).contains(value));
        let cores = std::thread::available_parallelism().map_or(4, |n| n.get());
        Semaphore::new(configured.unwrap_or_else(|| render_slot_count(cores)))
    })
}
// Browsers still owned by a render. kill_on_drop never runs when the process
// exits, so quitting kills these explicitly instead of orphaning them.
static LIVE: std::sync::Mutex<Vec<u32>> = std::sync::Mutex::new(Vec::new());

struct Tracked(u32);
impl Tracked {
    fn new(pid: Option<u32>) -> Option<Self> {
        let pid = pid?;
        LIVE.lock().unwrap_or_else(|e| e.into_inner()).push(pid);
        Some(Self(pid))
    }
}
impl Drop for Tracked {
    fn drop(&mut self) {
        LIVE.lock()
            .unwrap_or_else(|e| e.into_inner())
            .retain(|pid| *pid != self.0);
    }
}

/// Kill every Chromium a render still owns. Their Child handles are not yet
/// reaped, so these process ids cannot belong to another program.
pub fn stop_renderers() {
    for pid in std::mem::take(&mut *LIVE.lock().unwrap_or_else(|e| e.into_inner())) {
        #[cfg(unix)]
        unsafe {
            libc::kill(pid as libc::pid_t, libc::SIGKILL);
        }
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            let _ = std::process::Command::new("taskkill")
                .args(["/F", "/T", "/PID", &pid.to_string()])
                .creation_flags(0x0800_0000) // CREATE_NO_WINDOW
                .status();
        }
    }
}

fn text<'a>(v: &'a Value, k: &str) -> &'a str {
    v.get(k).and_then(Value::as_str).unwrap_or("")
}
fn kids(v: &Value) -> &[Value] {
    v.get("children")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[])
}
fn number(v: &Value) -> Option<f64> {
    if let Some(n) = v.as_f64() {
        return n.is_finite().then_some(n);
    }
    let s = v.as_str()?.trim();
    let end = s
        .char_indices()
        .find(|(_, c)| !matches!(c, '0'..='9' | '.' | '-' | '+'))
        .map(|(i, _)| i)
        .unwrap_or(s.len());
    s[..end].parse::<f64>().ok().filter(|n| n.is_finite())
}
fn locate<'a>(file: &'a Value, id: &str) -> Result<(&'a Value, &'a Value, &'a Value), String> {
    fn visit<'a>(node: &'a Value, id: &str) -> Option<&'a Value> {
        if text(node, "id") == id {
            return Some(node);
        }
        kids(node).iter().find_map(|c| visit(c, id))
    }
    for page in file
        .get("pages")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        for board in kids(page) {
            if let Some(node) = visit(board, id) {
                return Ok((node, board, page));
            }
        }
    }
    if file.get("type").is_some() {
        if let Some(node) = visit(file, id) {
            return Ok((node, file, &Value::Null));
        }
    }
    Err(format!("Node {id} not found"))
}

fn executable(path: &Path) -> bool {
    let Ok(metadata) = std::fs::metadata(path) else {
        return false;
    };
    if !metadata.is_file() || metadata.len() == 0 {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        metadata.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}
fn scan_binaries(root: &Path, names: &[&str], depth: usize, out: &mut Vec<PathBuf>) {
    if depth == 0 {
        return;
    }
    let Ok(entries) = std::fs::read_dir(root) else {
        return;
    };
    let mut entries: Vec<_> = entries.filter_map(Result::ok).collect();
    entries.sort_by_key(|e| e.file_name());
    // Executables directly in renderer/ win over nested alternatives.
    for entry in &entries {
        let path = entry.path();
        let name = entry.file_name();
        if names
            .iter()
            .any(|n| name.to_string_lossy().eq_ignore_ascii_case(n))
            && executable(&path)
        {
            out.push(path);
        }
    }
    for entry in entries {
        if entry.file_type().is_ok_and(|t| t.is_dir()) {
            scan_binaries(&entry.path(), names, depth - 1, out);
        }
    }
}
fn cache_roots(assets_dir: &Path) -> Vec<PathBuf> {
    let mut roots = vec![assets_dir.join("renderer")];
    // Executable-relative roots keep packaged builds relocatable.
    if let Ok(exe) = std::env::current_exe() {
        if let Some(parent) = exe.parent() {
            roots.push(parent.join("renderer"));
            roots.push(parent.join("../Resources/renderer"));
        }
    }
    let mut sources = vec![
        assets_dir.to_path_buf(),
        PathBuf::from(env!("CARGO_MANIFEST_DIR")),
    ];
    if let Ok(cwd) = std::env::current_dir() {
        sources.push(cwd);
    }
    for source in sources {
        for parent in source.ancestors() {
            let cache = parent.join(".browsers");
            if !roots.contains(&cache) {
                roots.push(cache);
            }
        }
    }
    roots
}
fn chromium_at(assets_dir: &Path, override_path: Option<PathBuf>) -> Result<PathBuf, String> {
    if let Some(path) = override_path {
        return if executable(&path) {
            Ok(path)
        } else {
            Err(format!(
                "SHEET_CHROMIUM is not an executable file: {}",
                path.display()
            ))
        };
    }
    let mut candidates = Vec::new();
    for root in cache_roots(assets_dir) {
        scan_binaries(
            &root,
            &[
                "chrome-headless-shell",
                "headless_shell",
                "chrome",
                "chromium",
                "chromium-browser",
                "chrome.exe",
                "headless_shell.exe",
                "chrome-headless-shell.exe",
                "Chromium",
                "Google Chrome",
                "Google Chrome for Testing",
            ],
            8,
            &mut candidates,
        );
        if let Some(path) = candidates.first() {
            return Ok(path.clone());
        }
    }
    Err(format!("Chromium is required for native rendering. Set SHEET_CHROMIUM or bundle its executable and resources in {}/renderer (repository .browsers is also searched).",assets_dir.display()))
}
pub fn chromium_executable(assets_dir: &Path) -> Result<PathBuf, String> {
    chromium_at(
        assets_dir,
        std::env::var_os("SHEET_CHROMIUM").map(PathBuf::from),
    )
}

struct Browser {
    child: Child,
    tracked: Option<Tracked>,
    socket: WebSocketStream<MaybeTlsStream<TcpStream>>,
    next_id: u64,
    session: String,
    assets: PathBuf,
    _temp: TempDir,
}
impl Browser {
    async fn launch(assets_dir: &Path) -> Result<Self, String> {
        let binary = chromium_executable(assets_dir)?;
        let temp = tempfile::Builder::new()
            .prefix("sheet-chromium-")
            .tempdir()
            .map_err(|e| e.to_string())?;
        let profile = temp.path().join("profile");
        let log = temp.path().join("chromium.log");
        let stderr = std::fs::File::create(&log).map_err(|e| e.to_string())?;
        let mut command = Command::new(&binary);
        command
            .args([
                "--headless=new",
                "--remote-debugging-address=127.0.0.1",
                "--remote-debugging-port=0",
                "--no-first-run",
                "--no-default-browser-check",
                "--disable-background-networking",
                "--disable-component-update",
                "--disable-extensions",
                "--disable-dev-shm-usage",
                "--disable-features=Translate,MediaRouter",
                "--hide-scrollbars",
                "--force-color-profile=srgb",
            ])
            .arg(format!("--user-data-dir={}", profile.display()))
            .arg("about:blank")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::from(stderr))
            .kill_on_drop(true);
        if std::env::var("SHEET_CHROMIUM_NO_SANDBOX").as_deref() == Ok("1") {
            command.arg("--no-sandbox");
        }
        let mut child = command
            .spawn()
            .map_err(|e| format!("Could not launch {}: {e}", binary.display()))?;
        let tracked = Tracked::new(child.id());
        let deadline = Instant::now() + Duration::from_secs(20);
        let port = loop {
            if let Ok(port_file) =
                tokio::fs::read_to_string(profile.join("DevToolsActivePort")).await
            {
                if let Some(port) = port_file.lines().next().and_then(|s| s.parse::<u16>().ok()) {
                    break port;
                }
            }
            if let Some(status) = child.try_wait().map_err(|e| e.to_string())? {
                let log = tokio::fs::read_to_string(&log).await.unwrap_or_default();
                return Err(format!("Chromium exited ({status}): {}", tail(&log, 2000)));
            }
            if Instant::now() >= deadline {
                return Err("Chromium did not expose its debugging port within 20 seconds".into());
            }
            sleep(Duration::from_millis(30)).await;
        };
        let client = reqwest::Client::builder()
            .no_proxy()
            .timeout(Duration::from_secs(10))
            .build()
            .map_err(|e| e.to_string())?;
        let version: Value = client
            .get(format!("http://127.0.0.1:{port}/json/version"))
            .send()
            .await
            .map_err(|e| format!("Chromium discovery failed: {e}"))?
            .error_for_status()
            .map_err(|e| e.to_string())?
            .json()
            .await
            .map_err(|e| e.to_string())?;
        let ws = text(&version, "webSocketDebuggerUrl");
        let parsed =
            url::Url::parse(ws).map_err(|e| format!("Invalid Chromium debugging URL: {e}"))?;
        if parsed.scheme() != "ws"
            || !matches!(parsed.host_str(), Some("127.0.0.1" | "localhost" | "[::1]"))
        {
            return Err("Chromium debugging endpoint must be loopback".into());
        }
        let (socket, _) = timeout(Duration::from_secs(10), connect_async(ws))
            .await
            .map_err(|_| "Chromium WebSocket connection timed out")?
            .map_err(|e| e.to_string())?;
        let mut browser = Self {
            child,
            tracked,
            socket,
            next_id: 0,
            session: String::new(),
            assets: assets_dir.to_path_buf(),
            _temp: temp,
        };
        let target = browser
            .call("Target.createTarget", json!({"url":"about:blank"}))
            .await?;
        let attached = browser
            .call(
                "Target.attachToTarget",
                json!({"targetId":target["targetId"],"flatten":true}),
            )
            .await?;
        browser.session = text(&attached, "sessionId").into();
        if browser.session.is_empty() {
            return Err("Chromium did not create a rendering session".into());
        }
        browser.call("Page.enable", json!({})).await?;
        browser.call("Network.enable", json!({})).await?;
        browser
            .call("Network.setCacheDisabled", json!({"cacheDisabled":true}))
            .await?;
        browser
            .call("Browser.setDownloadBehavior", json!({"behavior":"deny"}))
            .await?;
        browser
            .call(
                "Fetch.enable",
                json!({"patterns":[{"urlPattern":"*","requestStage":"Request"}]}),
            )
            .await?;
        Ok(browser)
    }
    async fn send(&mut self, method: &str, params: Value) -> Result<u64, String> {
        self.next_id += 1;
        let id = self.next_id;
        let mut request = json!({"id":id,"method":method,"params":params});
        if !self.session.is_empty()
            && !method.starts_with("Target.")
            && !method.starts_with("Browser.")
        {
            request["sessionId"] = self.session.clone().into();
        }
        self.socket
            .send(Message::Text(request.to_string().into()))
            .await
            .map_err(|e| format!("Chromium {method}: {e}"))?;
        Ok(id)
    }
    async fn call(&mut self, method: &str, params: Value) -> Result<Value, String> {
        timeout(COMMAND_TIMEOUT, async {
            let id = self.send(method, params).await?;
            while let Some(message) = self.socket.next().await {
                let message = message.map_err(|e| format!("Chromium connection: {e}"))?;
                let value: Value = match message {
                    Message::Text(text) => {
                        serde_json::from_str(&text).map_err(|e| e.to_string())?
                    }
                    Message::Ping(payload) => {
                        self.socket
                            .send(Message::Pong(payload))
                            .await
                            .map_err(|e| e.to_string())?;
                        continue;
                    }
                    Message::Close(_) => {
                        return Err("Chromium closed its debugging connection".into())
                    }
                    _ => continue,
                };
                if value["id"].as_u64() == Some(id) {
                    if let Some(error) = value.get("error") {
                        return Err(format!("Chromium {method}: {error}"));
                    }
                    return Ok(value["result"].clone());
                }
                if text(&value, "method") == "Fetch.requestPaused" {
                    self.request_paused(&value["params"]).await?;
                }
                if text(&value, "method") == "Inspector.targetCrashed" {
                    return Err("Chromium renderer crashed".into());
                }
            }
            Err("Chromium debugging connection ended".into())
        })
        .await
        .map_err(|_| {
            format!(
                "Chromium {method} timed out after {} seconds",
                COMMAND_TIMEOUT.as_secs()
            )
        })?
    }
    async fn request_paused(&mut self, params: &Value) -> Result<(), String> {
        let request_id = &params["requestId"];
        let url = text(&params["request"], "url");
        let kind = text(params, "resourceType");
        let parsed = url::Url::parse(url).map_err(|e| e.to_string())?;
        if parsed.host_str() == Some("sheet-assets.invalid") {
            let resource = read_asset(&self.assets, parsed.path()).await;
            let (code, bytes, mime) = match resource {
                Ok((bytes, mime)) => (200, bytes, mime),
                Err(_) => (404, Vec::new(), "text/plain"),
            };
            self.send("Fetch.fulfillRequest",json!({"requestId":request_id,"responseCode":code,"responseHeaders":[{"name":"Content-Type","value":mime},{"name":"Access-Control-Allow-Origin","value":"*"},{"name":"X-Content-Type-Options","value":"nosniff"}],"body":STANDARD.encode(bytes)})).await?;
        } else if matches!(
            kind,
            "Script" | "Document" | "XHR" | "Fetch" | "WebSocket" | "Manifest"
        ) || !matches!(parsed.scheme(), "http" | "https" | "data" | "blob")
        {
            self.send(
                "Fetch.failRequest",
                json!({"requestId":request_id,"errorReason":"BlockedByClient"}),
            )
            .await?;
        } else {
            self.send("Fetch.continueRequest", json!({"requestId":request_id}))
                .await?;
        }
        Ok(())
    }
    async fn evaluate(&mut self, expression: &str) -> Result<Value, String> {
        let result = self
            .call(
                "Runtime.evaluate",
                json!({"expression":expression,"awaitPromise":true,"returnByValue":true}),
            )
            .await?;
        if let Some(error) = result.get("exceptionDetails") {
            return Err(format!("Rendering DOM operation failed: {error}"));
        }
        if result["result"]["type"] == "undefined" {
            return Ok(Value::Null);
        }
        result["result"]
            .get("value")
            .cloned()
            .ok_or_else(|| "Chromium did not return a serializable DOM result".into())
    }
    async fn open(
        &mut self,
        file: &Value,
        board: &Value,
        scale: f64,
        background: Option<&str>,
    ) -> Result<(), String> {
        let width = number(&board["styles"]["width"])
            .unwrap_or(1440.0)
            .ceil()
            .clamp(1.0, 8000.0) as u32;
        self.emulate(width, 900, scale).await?;
        let html = sheet_core::render::render_document_with_ids(file, text(board, "id"), true)?;
        let fonts = web_font_css(file, board, &self.assets).await;
        self.load(html, &fonts, background).await?;
        self.evaluate(SETTLE_TEXT_JS).await?;
        Ok(())
    }
    async fn emulate(&mut self, width: u32, height: u32, scale: f64) -> Result<(), String> {
        self.call(
            "Emulation.setDeviceMetricsOverride",
            json!({"width":width,"height":height,"deviceScaleFactor":scale,"mobile":false}),
        )
        .await?;
        self.call(
            "Emulation.setEmulatedMedia",
            json!({"media":"screen","features":[{"name":"prefers-color-scheme","value":"light"}]}),
        )
        .await?;
        self.call(
            "Emulation.setDefaultBackgroundColorOverride",
            json!({"color":{"r":0,"g":0,"b":0,"a":0}}),
        )
        .await?;
        Ok(())
    }
    /// Load serialized document HTML with the asset base, CSP, fonts and background.
    async fn load(
        &mut self,
        mut html: String,
        fonts: &str,
        background: Option<&str>,
    ) -> Result<(), String> {
        let background = background
            .filter(|s| sheet_core::render::safe_declaration("background", s))
            .map(|s| format!("html,body{{background:{s}}}"))
            .unwrap_or_default();
        // The base points only at assets fulfilled by Rust; no filesystem navigation.
        // CSP is additional protection, not a replacement for core serialization.
        let head=format!("<head><base href=\"http://sheet-assets.invalid/\"><meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; style-src 'unsafe-inline' http: https:; img-src http: https: data: blob:; font-src http: https: data:; script-src 'none'; object-src 'none'; frame-src 'none'; connect-src 'none'\">");
        html = html.replacen("<head>", &head, 1).replacen(
            "</style>",
            &format!(
                "\n{}\n{}</style>",
                fonts.replace('<', "\\3c "),
                background.replace('<', "\\3c ")
            ),
            1,
        );
        let tree = self.call("Page.getFrameTree", json!({})).await?;
        self.call(
            "Page.setDocumentContent",
            json!({"frameId":tree["frameTree"]["frame"]["id"],"html":html}),
        )
        .await?;
        self.evaluate(READY_JS).await?;
        Ok(())
    }
    async fn bounds(&mut self, id: &str) -> Result<Value, String> {
        self.evaluate(&format!("(() => {{const id={}; const el=[...document.querySelectorAll('[data-id]')].find(e=>e.dataset.id===id);if(!el)throw Error('Node is hidden or absent');const r=el.getBoundingClientRect();const s=getComputedStyle(el);if(s.visibility==='hidden'||s.visibility==='collapse')throw Error('Node is not visible');return {{x:r.x+scrollX,y:r.y+scrollY,width:r.width,height:r.height}};}})()",serde_json::to_string(id).map_err(|e|e.to_string())?)).await
    }
    async fn screenshot(&mut self, id: &str, format: &str, scale: f64) -> Result<Vec<u8>, String> {
        let bounds = self.bounds(id).await?;
        validate_bounds(&bounds, scale)?;
        let mut params = json!({"format":format,"fromSurface":true,"captureBeyondViewport":true,"clip":{"x":bounds["x"],"y":bounds["y"],"width":bounds["width"],"height":bounds["height"],"scale":1}});
        if matches!(format, "jpeg" | "webp") {
            params["quality"] = 92.into();
        }
        let result = self.call("Page.captureScreenshot", params).await?;
        decode_output(&result, "data")
    }
    async fn close(&mut self) {
        let _ = self.socket.close(None).await;
        self.tracked = None; // about to be reaped; its id may then be reused
        let _ = self.child.kill().await;
        let _ = self.child.wait().await;
    }
}
fn tail(text: &str, max: usize) -> &str {
    let mut start = text.len().saturating_sub(max);
    while !text.is_char_boundary(start) {
        start += 1;
    }
    &text[start..]
}
fn decode_output(result: &Value, key: &str) -> Result<Vec<u8>, String> {
    let value = result
        .get(key)
        .and_then(Value::as_str)
        .ok_or_else(|| format!("Chromium omitted {key}"))?;
    let data = STANDARD
        .decode(value)
        .map_err(|e| format!("Chromium returned invalid image data: {e}"))?;
    if data.is_empty() {
        return Err("Renderer produced an empty export".into());
    }
    Ok(data)
}
fn validate_bounds(bounds: &Value, scale: f64) -> Result<(), String> {
    let w = bounds["width"].as_f64().unwrap_or(0.0);
    let h = bounds["height"].as_f64().unwrap_or(0.0);
    if !w.is_finite() || !h.is_finite() || w <= 0.0 || h <= 0.0 {
        return Err("Node has no visible size to capture".into());
    }
    if w * scale > 32768.0 || h * scale > 32768.0 || w * h * scale * scale > MAX_PIXELS {
        return Err(
            "Export exceeds the 64 megapixel / 32768 pixel edge limit; reduce its scale".into(),
        );
    }
    Ok(())
}
async fn read_asset(root: &Path, url_path: &str) -> Result<(Vec<u8>, &'static str), String> {
    let path = percent_encoding::percent_decode_str(url_path)
        .decode_utf8()
        .map_err(|e| e.to_string())?;
    if path.contains('\\') || path.contains('\0') {
        return Err("Invalid asset path".into());
    }
    let relative = Path::new(path.trim_start_matches('/'));
    if relative
        .components()
        .any(|c| !matches!(c, Component::Normal(_)))
    {
        return Err("Invalid asset path".into());
    }
    let mime = match relative
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_ascii_lowercase()
        .as_str()
    {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "svg" => "image/svg+xml",
        "avif" => "image/avif",
        "woff" => "font/woff",
        "woff2" => "font/woff2",
        "ttf" => "font/ttf",
        "otf" => "font/otf",
        _ => return Err("Unsupported rendering asset".into()),
    };
    let root = tokio::fs::canonicalize(root)
        .await
        .map_err(|e| e.to_string())?;
    let mut paths = vec![root.join(relative)];
    // A caller may pass either the static assets root or the document Assets directory.
    for prefix in ["assets/", "file-assets/"] {
        if let Some(s) = path.trim_start_matches('/').strip_prefix(prefix) {
            paths.push(root.join(s));
        }
    }
    for candidate in paths {
        let Ok(candidate) = tokio::fs::canonicalize(candidate).await else {
            continue;
        };
        if !candidate.starts_with(&root) {
            continue;
        }
        let metadata = tokio::fs::metadata(&candidate)
            .await
            .map_err(|e| e.to_string())?;
        if !metadata.is_file() || metadata.len() > 32_000_000 {
            return Err("Rendering asset exceeds 32 MB".into());
        }
        return Ok((
            tokio::fs::read(candidate)
                .await
                .map_err(|e| e.to_string())?,
            mime,
        ));
    }
    Err("Rendering asset not found".into())
}

/// Return measured boxes in artboard coordinates. Rotated HTML layers retain their
/// unrotated CSS width/height, matching the editor's geometry API.
pub async fn layout(file: &Value, node_id: &str, assets_dir: &Path) -> Result<Value, String> {
    let (_, board, _) = locate(file, node_id)?;
    let _permit = render_slots().acquire().await.map_err(|e| e.to_string())?;
    let mut browser = Browser::launch(assets_dir).await?;
    let result = async {
        browser.open(file, board, 1.0, None).await?;
        browser.evaluate(LAYOUT_JS).await
    }
    .await;
    browser.close().await;
    result
}

/// Draw a page's visible artboards at their canvas positions as one
/// width × height overview. One browser and one capture serve every artboard.
pub async fn page_preview(
    file: &Value,
    page: &Value,
    width: u32,
    height: u32,
    background: &str,
    assets_dir: &Path,
) -> Result<Vec<u8>, String> {
    use sheet_core::render::{font_face_css, render_node, token_css, BASE_CSS};
    let mut plane = String::new();
    for board in kids(page).iter().filter(|b| b["hidden"] != true) {
        let left = number(&board["styles"]["left"]).unwrap_or(0.0);
        let top = number(&board["styles"]["top"]).unwrap_or(0.0);
        plane.push_str(&format!(
            "<div class=\"preview-board\" style=\"left:{left}px;top:{top}px\">{}</div>",
            render_node(board, false)
        ));
    }
    let css = format!("{}\n{}\n{BASE_CSS}html,body{{margin:0;width:{width}px;height:{height}px;overflow:hidden}}#preview-plane{{position:absolute;left:0;top:0;transform-origin:0 0}}.preview-board{{position:absolute;display:inline-block}}",font_face_css(file),token_css(file)).replace('<', "\\3c ");
    let html = format!("<!doctype html><html><head><meta charset=\"utf-8\"><style>{css}</style></head><body><div id=\"preview-plane\">{plane}</div></body></html>");
    let fonts = web_font_css(file, page, assets_dir).await;
    let _permit = render_slots().acquire().await.map_err(|e| e.to_string())?;
    let mut browser = Browser::launch(assets_dir).await?;
    let result = async {
        browser.emulate(width, height, 1.0).await?;
        browser.load(html, &fonts, Some(background)).await?;
        browser
            .evaluate(&format!("({PREVIEW_JS})({width},{height},14)"))
            .await?;
        let shot = browser.call("Page.captureScreenshot",json!({"format":"png","fromSurface":true,"clip":{"x":0,"y":0,"width":width,"height":height,"scale":1}})).await?;
        decode_output(&shot, "data")
    }
    .await;
    browser.close().await;
    result
}

/// Export PNG, JPEG, WebP, PDF, SVG, AVIF, MP4 or WebM without a JS runtime.
/// Video defaults to the existing 10 seconds / 30 fps; a node's matching export
/// setting can supply durationSeconds, or callers can use export_video directly.
pub async fn export(
    file: &Value,
    node_id: &str,
    format: &str,
    scale: f64,
    assets_dir: &Path,
) -> Result<Vec<u8>, String> {
    if !scale.is_finite() || scale <= 0.0 {
        return Err("Export scale must be a positive finite number".into());
    }
    let format = format.to_ascii_lowercase();
    let (node, board, page) = locate(file, node_id)?;
    if format == "svg" {
        if text(node, "type") != "svg" {
            return Err(
                "SVG export is only available for SVG layers; use png or pdf for frames".into(),
            );
        }
        return Ok(sheet_core::render::render_node(node, false).into_bytes());
    }
    if matches!(format.as_str(), "mp4" | "webm") {
        let seconds = node
            .get("exports")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .find(|e| text(e, "format") == format)
            .and_then(|e| e["durationSeconds"].as_f64())
            .unwrap_or(10.0);
        return export_video(file, node_id, &format, scale, seconds, 30, assets_dir).await;
    }
    if !matches!(
        format.as_str(),
        "png" | "jpg" | "jpeg" | "webp" | "pdf" | "avif"
    ) {
        return Err(format!("Unsupported export format {format}"));
    }
    let _ = page;
    let scale = scale.clamp(0.05, 4.0);
    let encoder = if format == "avif" {
        Some(ffmpeg_executable(assets_dir, "avif").await?)
    } else {
        None
    };
    let _permit = render_slots().acquire().await.map_err(|e| e.to_string())?;
    let mut browser = Browser::launch(assets_dir).await?;
    let result = async {
        browser
            .open(
                file,
                board,
                scale,
                if matches!(format.as_str(), "jpg" | "jpeg" | "webp") {
                    Some("#FFFFFF")
                } else {
                    None
                },
            )
            .await?;
        // Finish finite CSS animations and reset infinite ones, as element screenshots do.
        browser.evaluate(STILL_JS).await?;
        if format == "pdf" {
            return print_pdf(&mut browser, node_id).await;
        }
        let kind = match format.as_str() {
            "jpg" | "jpeg" => "jpeg",
            "webp" => "webp",
            _ => "png",
        };
        let bytes = browser.screenshot(node_id, kind, scale).await?;
        if let Some(binary) = encoder {
            encode_still(&binary, &bytes).await
        } else {
            Ok(bytes)
        }
    }
    .await;
    browser.close().await;
    result
}
async fn print_pdf(browser: &mut Browser, node_id: &str) -> Result<Vec<u8>, String> {
    let b = browser.bounds(node_id).await?;
    validate_bounds(&b, 1.0)?;
    browser.evaluate(&format!("(() => {{const id={};const el=[...document.querySelectorAll('[data-id]')].find(e=>e.dataset.id===id);Object.assign(el.style,{{width:'{}px',height:'{}px',position:'relative',left:'0',top:'0',right:'auto',bottom:'auto',margin:'0'}});const root=document.createElement('div');root.className='sheet-root';root.style.display='inline-block';root.append(el);document.body.replaceChildren(root);}})()",serde_json::to_string(node_id).map_err(|e|e.to_string())?,b["width"],b["height"])).await?;
    let w = b["width"].as_f64().ok_or("Missing width")?.ceil();
    let h = b["height"].as_f64().ok_or("Missing height")?.ceil();
    let result=browser.call("Page.printToPDF",json!({"printBackground":true,"paperWidth":w/96.0,"paperHeight":h/96.0,"marginTop":0,"marginRight":0,"marginBottom":0,"marginLeft":0,"pageRanges":"1","displayHeaderFooter":false,"preferCSSPageSize":false,"transferMode":"ReturnAsBase64"})).await?;
    decode_output(&result, "data")
}

fn ffmpeg_candidates(assets_dir: &Path) -> Result<Vec<PathBuf>, String> {
    if let Some(path) = std::env::var_os("SHEET_FFMPEG") {
        let path = PathBuf::from(path);
        return if executable(&path) {
            Ok(vec![path])
        } else {
            Err(format!(
                "SHEET_FFMPEG is not an executable file: {}",
                path.display()
            ))
        };
    }
    let mut candidates = Vec::new();
    for root in cache_roots(assets_dir) {
        scan_binaries(
            &root,
            &[
                "ffmpeg",
                "ffmpeg.exe",
                "ffmpeg-mac",
                "ffmpeg-linux",
                "ffmpeg-win64.exe",
                "ffmpeg-aarch64-apple-darwin",
                "ffmpeg-x86_64-apple-darwin",
                "ffmpeg-x86_64-unknown-linux-gnu",
                "ffmpeg-aarch64-unknown-linux-gnu",
            ],
            8,
            &mut candidates,
        );
    }
    if let Some(path) = std::env::var_os("PATH") {
        for folder in std::env::split_paths(&path) {
            for name in ["ffmpeg", "ffmpeg.exe"] {
                let p = folder.join(name);
                if executable(&p) {
                    candidates.push(p);
                }
            }
        }
    }
    let mut seen = HashSet::new();
    candidates.retain(|p| seen.insert(p.clone()));
    Ok(candidates)
}
fn codec(format: &str) -> Result<(&'static str, &'static str), String> {
    match format {
        "avif" => Ok(("libaom-av1", "avif")),
        "mp4" => Ok(("libx264", "mp4")),
        "webm" => Ok(("libvpx-vp9", "webm")),
        _ => Err(format!("Unsupported ffmpeg format {format}")),
    }
}
fn has_feature(output: &str, feature: &str) -> bool {
    output.lines().any(|line| {
        line.split_whitespace()
            .nth(1)
            .is_some_and(|names| names.split(',').any(|name| name == feature))
    })
}
async fn ffmpeg_executable(assets_dir: &Path, format: &str) -> Result<PathBuf, String> {
    let (encoder, muxer) = codec(format)?;
    let mut rejected = Vec::new();
    for candidate in ffmpeg_candidates(assets_dir)? {
        let check = async {
            let encoders = Command::new(&candidate)
                .args(["-hide_banner", "-encoders"])
                .stdin(Stdio::null())
                .kill_on_drop(true)
                .output()
                .await
                .map_err(|e| e.to_string())?;
            let muxers = Command::new(&candidate)
                .args(["-hide_banner", "-muxers"])
                .stdin(Stdio::null())
                .kill_on_drop(true)
                .output()
                .await
                .map_err(|e| e.to_string())?;
            Ok::<_, String>(
                encoders.status.success()
                    && muxers.status.success()
                    && has_feature(&String::from_utf8_lossy(&encoders.stdout), encoder)
                    && has_feature(&String::from_utf8_lossy(&muxers.stdout), muxer),
            )
        };
        if matches!(timeout(Duration::from_secs(10), check).await, Ok(Ok(true))) {
            return Ok(candidate);
        }
        rejected.push(candidate.display().to_string());
    }
    Err(format!("{format} export requires ffmpeg with the {encoder} encoder and {muxer} muxer. Set SHEET_FFMPEG or bundle a full ffmpeg in {}/renderer.{}",assets_dir.display(),if rejected.is_empty(){String::new()}else{format!(" Checked: {}",rejected.join(", "))}))
}
struct Encoder {
    child: Child,
    output: PathBuf,
    log: PathBuf,
    _temp: TempDir,
}
impl Encoder {
    fn start(binary: &Path, format: &str, fps: u32) -> Result<Self, String> {
        let temp = tempfile::Builder::new()
            .prefix("sheet-encode-")
            .tempdir()
            .map_err(|e| e.to_string())?;
        let output = temp.path().join(format!("export.{format}"));
        let log = temp.path().join("ffmpeg.log");
        let stderr = std::fs::File::create(&log).map_err(|e| e.to_string())?;
        let mut command = Command::new(binary);
        command.args(["-hide_banner", "-loglevel", "error", "-nostats", "-y"]);
        if format == "avif" {
            command.args([
                "-f",
                "png_pipe",
                "-i",
                "pipe:0",
                "-c:v",
                "libaom-av1",
                "-still-picture",
                "1",
                "-crf",
                "24",
                "-cpu-used",
                "6",
                "-pix_fmt",
                "yuv444p",
                "-frames:v",
                "1",
            ]);
        } else {
            command.args([
                "-f",
                "image2pipe",
                "-framerate",
                &fps.to_string(),
                "-c:v",
                "png",
                "-i",
                "pipe:0",
            ]);
            if format == "mp4" {
                command.args([
                    "-vf",
                    "pad=ceil(iw/2)*2:ceil(ih/2)*2",
                    "-c:v",
                    "libx264",
                    "-preset",
                    "medium",
                    "-crf",
                    "18",
                    "-pix_fmt",
                    "yuv420p",
                    "-movflags",
                    "+faststart",
                ]);
            } else {
                command.args([
                    "-c:v",
                    "libvpx-vp9",
                    "-pix_fmt",
                    "yuva420p",
                    "-b:v",
                    "0",
                    "-crf",
                    "28",
                    "-row-mt",
                    "1",
                    "-deadline",
                    "good",
                    "-cpu-used",
                    "4",
                ]);
            }
        }
        let child = command
            .arg(&output)
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::from(stderr))
            .kill_on_drop(true)
            .spawn()
            .map_err(|e| format!("Could not launch ffmpeg: {e}"))?;
        Ok(Self {
            child,
            output,
            log,
            _temp: temp,
        })
    }
    async fn write(&mut self, frame: &[u8]) -> Result<(), String> {
        let stdin = self.child.stdin.as_mut().ok_or("ffmpeg input is closed")?;
        match timeout(Duration::from_secs(60), stdin.write_all(frame)).await {
            Ok(Ok(())) => Ok(()),
            failure => {
                let log = tokio::fs::read_to_string(&self.log)
                    .await
                    .unwrap_or_default();
                Err(format!(
                    "ffmpeg could not accept a frame ({failure:?}): {}",
                    tail(&log, 2000)
                ))
            }
        }
    }
    async fn finish(mut self) -> Result<Vec<u8>, String> {
        if let Some(mut stdin) = self.child.stdin.take() {
            let _ = stdin.shutdown().await;
        }
        let status = timeout(Duration::from_secs(180), self.child.wait())
            .await
            .map_err(|_| "ffmpeg encoding timed out")?
            .map_err(|e| e.to_string())?;
        if !status.success() {
            let log = tokio::fs::read_to_string(&self.log)
                .await
                .unwrap_or_default();
            return Err(format!("ffmpeg failed ({status}): {}", tail(&log, 3000)));
        }
        let bytes = tokio::fs::read(&self.output)
            .await
            .map_err(|e| format!("Could not read ffmpeg output: {e}"))?;
        if bytes.is_empty() {
            return Err("ffmpeg produced an empty export".into());
        }
        Ok(bytes)
    }
}
async fn encode_still(binary: &Path, png: &[u8]) -> Result<Vec<u8>, String> {
    let mut encoder = Encoder::start(binary, "avif", 1)?;
    encoder.write(png).await?;
    encoder.finish().await
}

/// Record actual Chromium frames while stepping the CSS/Web Animations timeline.
/// A bounded pipe supplies backpressure; frames are never accumulated in memory.
pub async fn export_video(
    file: &Value,
    node_id: &str,
    format: &str,
    scale: f64,
    seconds: f64,
    fps: u32,
    assets_dir: &Path,
) -> Result<Vec<u8>, String> {
    if !matches!(format, "mp4" | "webm") {
        return Err("Video format must be mp4 or webm".into());
    }
    if !scale.is_finite()
        || scale <= 0.0
        || !seconds.is_finite()
        || seconds <= 0.0
        || seconds > 120.0
        || !(1..=60).contains(&fps)
    {
        return Err(
            "Video requires positive scale, duration up to 120 seconds, and 1–60 fps".into(),
        );
    }
    let (_, board, page) = locate(file, node_id)?;
    let binary = ffmpeg_executable(assets_dir, format).await?;
    let _permit = render_slots().acquire().await.map_err(|e| e.to_string())?;
    let mut browser = Browser::launch(assets_dir).await?;
    let result=async{
        let background=if format=="mp4"{Some(page.get("background").and_then(Value::as_str).unwrap_or("#FFFFFF"))}else{None};
        browser.open(file,board,1.0,background).await?;
        let bounds=browser.bounds(node_id).await?;validate_bounds(&bounds,1.0)?;
        let edge=bounds["width"].as_f64().unwrap_or(1.0).max(bounds["height"].as_f64().unwrap_or(1.0));
        let scale=scale.min(3840.0/edge).clamp(0.05,4.0);
        let width=number(&board["styles"]["width"]).unwrap_or(1440.0).ceil().clamp(1.0,8000.0) as u32;
        browser.call("Emulation.setDeviceMetricsOverride",json!({"width":width,"height":900,"deviceScaleFactor":scale,"mobile":false})).await?;
        browser.evaluate("document.getAnimations().forEach(a=>{a.pause();a.currentTime=0;})").await?;
        let total=(seconds*f64::from(fps)).round().max(1.0) as u32;
        let mut encoder=Encoder::start(&binary,format,fps)?;
        for i in 0..total{
            browser.evaluate(&format!("(() => {{for(const a of document.getAnimations()){{a.pause();a.currentTime={};}}return document.body.offsetHeight;}})()",f64::from(i)*1000.0/f64::from(fps))).await?;
            let png=browser.screenshot(node_id,"png",scale).await?;encoder.write(&png).await?;
        }
        encoder.finish().await
    }.await;
    browser.close().await;
    result
}

// Resolve the same registered Google font axes as the legacy renderer. Explicit
// file fonts take precedence; offline font discovery retains installed fallbacks.
// A short failure cache prevents a disconnected machine repeatedly waiting for DNS.
type FontCache = HashMap<String, (Instant, String)>;
static FONT_CSS: OnceLock<Mutex<FontCache>> = OnceLock::new();
static FONT_CATALOG: OnceLock<Mutex<Option<(Instant, Value)>>> = OnceLock::new();
fn generic_font(name: &str) -> bool {
    matches!(
        name.to_ascii_lowercase().as_str(),
        "serif"
            | "sans-serif"
            | "monospace"
            | "cursive"
            | "fantasy"
            | "system-ui"
            | "ui-sans-serif"
            | "ui-serif"
            | "ui-monospace"
            | "ui-rounded"
            | "emoji"
            | "math"
            | "inherit"
            | "initial"
            | "-apple-system"
            | "blinkmacsystemfont"
    )
}
async fn web_font_css(file: &Value, board: &Value, assets: &Path) -> String {
    fn families(node: &Value, out: &mut HashSet<String>) {
        for name in text(&node["styles"], "fontFamily").split(',') {
            let name = name.trim().trim_matches(['\'', '"']);
            if !name.is_empty() && !generic_font(name) && !name.starts_with("var(") {
                out.insert(name.into());
            }
        }
        for child in kids(node) {
            families(child, out);
        }
    }
    let mut names = HashSet::new();
    families(board, &mut names);
    let own: HashSet<_> = file
        .get("fonts")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .map(|f| text(f, "family").to_lowercase())
        .collect();
    names.retain(|name| !own.contains(&name.to_lowercase()));
    if names.is_empty() {
        return String::new();
    }
    let Ok(client) = reqwest::Client::builder()
        .timeout(Duration::from_secs(15))
        .build()
    else {
        return String::new();
    };
    let cache = FONT_CSS.get_or_init(|| Mutex::new(HashMap::new()));
    let mut output = String::new();
    let mut names: Vec<_> = names.into_iter().collect();
    names.sort();
    for name in names {
        if let Some((at, css)) = cache.lock().await.get(&name) {
            if !css.is_empty() || at.elapsed() < Duration::from_secs(30) {
                output.push_str(css);
                continue;
            }
        }
        let result = async {
            let catalog = FONT_CATALOG.get_or_init(|| Mutex::new(None));
            let mut locked = catalog.lock().await;
            if locked
                .as_ref()
                .is_none_or(|(at, value)| value.is_null() && at.elapsed() > Duration::from_secs(30))
            {
                *locked = Some((Instant::now(), Value::Null));
                let cached = tokio::fs::read(assets.join("fonts/google-fonts.json"))
                    .await
                    .ok()
                    .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok());
                let data = if let Some(cached) = cached {
                    cached
                } else {
                    let response = client
                        .get("https://fonts.google.com/metadata/fonts")
                        .send()
                        .await
                        .ok()?
                        .error_for_status()
                        .ok()?;
                    if response.content_length().is_some_and(|n| n > 16_000_000) {
                        return None;
                    }
                    let body = response.text().await.ok()?;
                    serde_json::from_str(body.trim_start_matches(")]}'").trim()).ok()?
                };
                *locked = Some((Instant::now(), data));
            }
            let catalog = &locked.as_ref()?.1;
            let meta = catalog["familyMetadataList"]
                .as_array()?
                .iter()
                .find(|f| text(f, "family").eq_ignore_ascii_case(&name))?
                .clone();
            drop(locked);
            let fonts: Vec<String> = if let Some(fonts) = meta["fonts"].as_array() {
                fonts
                    .iter()
                    .filter_map(Value::as_str)
                    .map(str::to_owned)
                    .collect()
            } else {
                meta["fonts"].as_object()?.keys().cloned().collect()
            };
            let italic = fonts.iter().any(|f| f.ends_with('i'));
            let mut axes: Vec<_> = meta["axes"]
                .as_array()
                .into_iter()
                .flatten()
                .filter(|a| matches!(text(a, "tag"), "opsz" | "slnt" | "wdth" | "wght"))
                .collect();
            axes.sort_by_key(|a| text(a, "tag"));
            let suffix = if axes.is_empty() {
                let mut styles: Vec<_> = fonts
                    .iter()
                    .map(|f| {
                        (
                            u8::from(f.ends_with('i')),
                            f.trim_end_matches('i').parse::<u32>().unwrap_or(400),
                        )
                    })
                    .collect();
                styles.sort();
                format!(
                    "ital,wght@{}",
                    styles
                        .into_iter()
                        .map(|(i, w)| format!("{i},{w}"))
                        .collect::<Vec<_>>()
                        .join(";")
                )
            } else {
                let mut tags: Vec<_> = axes.iter().map(|a| text(a, "tag")).collect();
                let range = axes
                    .iter()
                    .map(|a| format!("{}..{}", a["min"], a["max"]))
                    .collect::<Vec<_>>()
                    .join(",");
                if italic {
                    tags.insert(0, "ital");
                }
                format!(
                    "{}@{}",
                    tags.join(","),
                    if italic {
                        format!("0,{range};1,{range}")
                    } else {
                        range
                    }
                )
            };
            let family: url::Url = format!(
                "https://fonts.googleapis.com/css2?family={}:{}&display=block",
                url::form_urlencoded::byte_serialize(text(&meta, "family").as_bytes())
                    .collect::<String>(),
                suffix
            )
            .parse()
            .ok()?;
            let response = client
                .get(family)
                .header(
                    "User-Agent",
                    "Mozilla/5.0 AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36",
                )
                .send()
                .await
                .ok()?
                .error_for_status()
                .ok()?;
            let css = response.text().await.ok()?;
            (css.len() < 2_000_000 && css.contains("@font-face")).then_some(css)
        }
        .await;
        let css = result.unwrap_or_default();
        cache
            .lock()
            .await
            .insert(name, (Instant::now(), css.clone()));
        output.push_str(&css);
    }
    output
}

const READY_JS: &str = r#"(async()=>{
  document.body.offsetHeight;
  await document.fonts.ready;
  const images=[...document.images].map(i=>i.decode().catch(()=>{}));
  // CSS backgrounds and SVG image fills are not members of document.images.
  const urls=new Set();
  for(const el of document.querySelectorAll('*')){
    const style=getComputedStyle(el);
    for(const value of [style.backgroundImage,style.maskImage,style.borderImageSource])
      for(const match of value.matchAll(/url\(["']?([^"')]+)["']?\)/g))urls.add(match[1]);
    if(el instanceof SVGImageElement){const href=el.href.baseVal;if(href)urls.add(href);}
  }
  for(const url of urls)images.push(new Promise(resolve=>{const i=new Image();i.onload=i.onerror=resolve;i.src=url;}));
  await Promise.all(images);
  await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
  return true;
})()"#;

const STILL_JS: &str = r#"(() => {
  for(const animation of document.getAnimations()){
    const timing=animation.effect.getComputedTiming();
    if(Number.isFinite(timing.endTime)){try{animation.finish();}catch{animation.pause();animation.currentTime=timing.endTime;}}
    else {animation.pause();animation.currentTime=0;}
  }
  return document.body.offsetHeight;
})()"#;

const LAYOUT_JS: &str = r#"(() => {
  const board=document.querySelector('.sheet-root').firstElementChild;
  const root=board.getBoundingClientRect();const out=Object.create(null);
  for(const el of document.querySelectorAll('[data-id]')){
    const r=el.getBoundingClientRect();const box={x:r.left-root.left,y:r.top-root.top,width:r.width,height:r.height};
    let turned=false;
    for(let e=el;e&&!turned;e=e.parentElement)turned=getComputedStyle(e).rotate!=='none';
    if(turned&&el instanceof HTMLElement&&r.width&&r.height){const cs=getComputedStyle(el);box.width=parseFloat(cs.width)||el.offsetWidth;box.height=parseFloat(cs.height)||el.offsetHeight;}
    out[el.dataset.id]=box;
  }
  return out;
})()"#;

// Snap hugging text like SETTLE_TEXT_JS, then fit every artboard into the
// overview, never enlarging it, and hold animations at their first frame.
const PREVIEW_JS: &str = r#"(width,height,padding)=>{
  const hugs=[...document.querySelectorAll('[data-hug]')];
  for(const el of hugs)el.style.width=el.dataset.hug;
  const widths=hugs.map(el=>parseFloat(getComputedStyle(el).width));
  hugs.forEach((el,i)=>{if(widths[i]>0)el.style.width=`${Math.ceil(widths[i]-0.01)}px`;});
  for(const animation of document.getAnimations()){animation.pause();animation.currentTime=0;}
  const boxes=[...document.querySelectorAll('.preview-board')].map(el=>el.getBoundingClientRect()).filter(r=>r.width>0&&r.height>0);
  if(!boxes.length)return;
  let left=Infinity,top=Infinity,right=-Infinity,bottom=-Infinity;
  for(const r of boxes){left=Math.min(left,r.left);top=Math.min(top,r.top);right=Math.max(right,r.right);bottom=Math.max(bottom,r.bottom);}
  const scale=Math.min((width-padding*2)/Math.max(right-left,1),(height-padding*2)/Math.max(bottom-top,1),1);
  const x=(width-(right-left)*scale)/2-left*scale,y=(height-(bottom-top)*scale)/2-top*scale;
  document.querySelector('#preview-plane').style.transform=`translate(${x}px,${y}px) scale(${scale})`;
  return new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
}"#;

// Same two batched layout passes as settleText in core/render.mjs. Widths round up
// and baselines use measured ascent/descent instead of Chromium's rounded metrics.
const SETTLE_TEXT_JS: &str = r#"(() => {
  const root=document.querySelector('.sheet-root');const board=root?.firstElementChild;if(!board)return;
  const hugs=[...root.querySelectorAll('[data-hug]')];const texts=[...board.querySelectorAll('[data-text]')];
  for(const el of hugs)el.style.width=el.dataset.hug;
  for(const el of texts)el.style.translate='';
  const widths=hugs.map(el=>parseFloat(getComputedStyle(el).width));
  hugs.forEach((el,i)=>{if(widths[i]>0)el.style.width=`${Math.ceil(widths[i]-0.01)}px`;});
  const skews=new Map(),offsets=new Map();
  const skewKey=cs=>`${cs.fontStyle} ${cs.fontWeight} ${cs.fontStretch} ${cs.fontFamily}`;
  const offsetKey=cs=>`${cs.fontStyle} ${cs.fontWeight} ${cs.fontStretch} ${cs.fontSize}/${cs.lineHeight} ${cs.fontFamily}`;
  const styles=texts.map(el=>getComputedStyle(el));const wanted=new Map();
  for(const cs of styles)if(parseFloat(cs.lineHeight)>0&&parseFloat(cs.fontSize)>0){
    const sk=skewKey(cs),ok=offsetKey(cs);
    if(!wanted.has(`s${sk}`))wanted.set(`s${sk}`,[skews,sk,`font:${cs.fontStyle} ${cs.fontWeight} 1000px/1000px ${cs.fontFamily};font-stretch:${cs.fontStretch}`,top=>(top-500)/1000]);
    if(!wanted.has(`o${ok}`))wanted.set(`o${ok}`,[offsets,ok,`font:${cs.fontStyle} ${cs.fontWeight} ${cs.fontSize}/${cs.lineHeight} ${cs.fontFamily};font-stretch:${cs.fontStretch}`,top=>top]);
  }
  if(wanted.size){
    const box=document.createElement('div');box.style.cssText='position:absolute;left:-99999px;top:0';
    const probes=[...wanted.values()].map(([map,key,font,convert])=>{
      const probe=document.createElement('div');probe.style.cssText=`position:absolute;left:0;top:0;white-space:pre;${font}`;
      const mark=document.createElement('span');mark.style.cssText='display:inline-block;width:0;height:0';probe.append(mark,'H');box.append(probe);return {map,key,convert,probe,mark};
    });
    document.body.append(box);
    for(const p of probes)p.map.set(p.key,p.convert(p.mark.getBoundingClientRect().top-p.probe.getBoundingClientRect().top));
    box.remove();
  }
  const turned=new Map();
  const rotated=el=>{if(!el||el===board.parentElement)return false;if(turned.has(el))return turned.get(el);const c=getComputedStyle(el);const value=c.rotate!=='none'||c.transform!=='none'||rotated(el.parentElement);turned.set(el,value);return value;};
  const boardRect=board.getBoundingClientRect();const scale=boardRect.width/(board.offsetWidth||boardRect.width)||1;const moves=[];
  texts.forEach((el,i)=>{
    const cs=styles[i],lh=parseFloat(cs.lineHeight),size=parseFloat(cs.fontSize);if(!(lh>0)||!(size>0)||rotated(el))return;
    const r=el.getBoundingClientRect();const top=(r.top-boardRect.top)/scale+parseFloat(cs.paddingTop)+parseFloat(cs.borderTopWidth);
    const chromeBaseline=Math.round(top)+offsets.get(offsetKey(cs));
    const exactBaseline=Math.round(top+lh/2+skews.get(skewKey(cs))*size+0.1);const d=exactBaseline-chromeBaseline;
    if(d!==0&&Math.abs(d)<=2)moves.push([el,d]);
  });
  for(const [el,d]of moves)el.style.translate=`0px ${d}px`;
})()"#;

#[cfg(test)]
mod tests {
    use super::*;
    fn fixture() -> Value {
        json!({"id":"file","tokens":[{"name":"--paint","value":"#FF0000"}],"fonts":[],"pages":[{"id":"page","background":"#FFFFFF","children":[{
        "id":"board","type":"artboard","name":"CSS fixture","styles":{"width":"160px","height":"120px","left":"450px","top":"700px","display":"grid","gridTemplateColumns":"1fr 2fr","gap":"10px","padding":"10px","backgroundColor":"#FFFFFF"},"children":[
            {"id":"red","type":"frame","styles":{"backgroundColor":"var(--paint)","borderRadius":"4px"}},
            {"id":"gradient","type":"frame","styles":{"backgroundImage":"linear-gradient(90deg, #0000FF, #00FF00)","borderRadius":"8px","boxShadow":"0 1px 3px #0008"}},
            {"id":"hidden","type":"frame","hidden":true,"styles":{"display":"block","width":"200px","height":"200px"}},
            {"id":"transparent","type":"frame","styles":{"position":"absolute","left":"10px","top":"10px","width":"16px","height":"16px","opacity":"0"}}
        ]}]}]})
    }
    fn test_assets() -> PathBuf {
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../public")
    }
    #[test]
    fn discovery_supports_bundle_layout_and_strict_override() {
        let temp = tempfile::tempdir().unwrap();
        let executable_path = temp
            .path()
            .join("renderer/chromium/Chromium.app/Contents/MacOS/Chromium");
        std::fs::create_dir_all(executable_path.parent().unwrap()).unwrap();
        std::fs::write(&executable_path, b"binary fixture").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&executable_path, std::fs::Permissions::from_mode(0o755))
                .unwrap();
        }
        assert_eq!(chromium_at(temp.path(), None).unwrap(), executable_path);
        assert!(chromium_at(temp.path(), Some(temp.path().join("missing")))
            .unwrap_err()
            .contains("SHEET_CHROMIUM"));
    }
    #[test]
    fn small_machines_render_one_at_a_time() {
        assert_eq!(render_slot_count(1), 1);
        assert_eq!(render_slot_count(2), 1);
        assert_eq!(render_slot_count(4), 1);
        assert_eq!(render_slot_count(6), 2);
        assert_eq!(render_slot_count(12), 2);
    }
    #[test]
    fn discovery_and_encoding_are_not_shell_commands() {
        assert_eq!(codec("avif").unwrap(), ("libaom-av1", "avif"));
        assert!(codec("png; touch /tmp/attack").is_err());
        assert!(has_feature(
            " V....D libaom-av1           AV1\n",
            "libaom-av1"
        ));
        assert!(!has_feature(
            " V....D libaom-av1-fake    AV1\n",
            "libaom-av1"
        ));
        assert!(has_feature(" E webm,matroska WebM\n", "webm"));
    }
    #[tokio::test]
    async fn local_assets_reject_traversal_and_non_media() {
        let temp = tempfile::tempdir().unwrap();
        std::fs::create_dir(temp.path().join("assets")).unwrap();
        std::fs::write(temp.path().join("assets/a.png"), b"png fixture").unwrap();
        assert_eq!(
            read_asset(temp.path(), "/assets/a.png").await.unwrap().0,
            b"png fixture"
        );
        assert!(read_asset(temp.path(), "/assets/%2e%2e/%2e%2e/etc/passwd")
            .await
            .is_err());
        assert!(read_asset(temp.path(), "/assets/a.js").await.is_err());
        assert!(read_asset(temp.path(), "/assets/%5c..%5ca.png")
            .await
            .is_err());
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink("/etc/passwd", temp.path().join("assets/link.png")).unwrap();
            assert!(read_asset(temp.path(), "/assets/link.png").await.is_err());
        }
    }
    #[tokio::test]
    async fn invalid_exports_fail_before_starting_a_renderer() {
        let file = fixture();
        let assets = Path::new("/nonexistent-assets");
        assert!(export(&file, "board", "png", f64::NAN, assets)
            .await
            .unwrap_err()
            .contains("scale"));
        assert!(export(&file, "board", "gif", 1.0, assets)
            .await
            .unwrap_err()
            .contains("Unsupported"));
        assert!(export(&file, "missing", "png", 1.0, assets)
            .await
            .unwrap_err()
            .contains("not found"));
        assert!(export(&file, "board", "svg", 1.0, assets)
            .await
            .unwrap_err()
            .contains("SVG layers"));
        assert!(export_video(&file, "board", "mp4", 1.0, 0.0, 30, assets)
            .await
            .is_err());
        assert!(validate_bounds(&json!({"width":0,"height":10}), 1.0).is_err());
        assert!(validate_bounds(&json!({"width":10000,"height":10000}), 1.0).is_err());
    }
    #[tokio::test]
    async fn svg_exports_need_no_browser_and_are_sanitized() {
        let file = json!({"pages":[{"children":[{"id":"svg","type":"svg","styles":{"width":"16px","height":"16px"},"svg":{"attrs":"viewBox=\"0 0 16 16\" onload=\"evil()\"","defs":"<script>evil()</script>"},"children":[{"id":"path","type":"svg-element","tag":"path","attrs":[["d","M0 0h16v16z"],["fill","#FF0000"]],"styles":{}}]}]}]});
        let output = export(&file, "svg", "svg", 1.0, Path::new("/missing"))
            .await
            .unwrap();
        let svg = String::from_utf8(output).unwrap();
        assert!(svg.starts_with("<svg xmlns="));
        assert!(svg.contains("M0 0h16v16z"));
        assert!(!svg.contains("script"));
        assert!(!svg.contains("onload"));
    }
    #[tokio::test]
    #[ignore = "requires cached/bundled Chromium; run explicitly for native renderer verification"]
    async fn chromium_renders_css_and_exports_real_images_and_pdf() {
        let file = fixture();
        let assets = test_assets();
        let boxes = layout(&file, "board", &assets).await.unwrap();
        assert_eq!(boxes["board"]["x"], 0.0);
        assert_eq!(boxes["board"]["width"], 160.0);
        assert_eq!(boxes["red"]["x"], 10.0);
        let red = boxes["red"]["width"].as_f64().unwrap();
        let green = boxes["gradient"]["width"].as_f64().unwrap();
        assert!(
            (green - red * 2.0).abs() < 0.1,
            "grid uses Chromium fractional layout: {boxes}"
        );
        assert_eq!(boxes["hidden"]["width"], 0.0);
        let png = export(&file, "board", "png", 2.0, &assets).await.unwrap();
        assert_eq!(&png[..8], b"\x89PNG\r\n\x1a\n");
        let image = image::load_from_memory(&png).unwrap().to_rgba8();
        assert_eq!(image.dimensions(), (320, 240));
        assert_eq!(image.get_pixel(40, 60).0, [255, 0, 0, 255]);
        let pixel = image.get_pixel(200, 60).0;
        assert!(
            pixel[0] < 10 && pixel[1] > 30 && pixel[2] > 30,
            "CSS gradient should be painted: {pixel:?}"
        );
        let jpg = export(&file, "board", "jpg", 1.0, &assets).await.unwrap();
        assert_eq!(&jpg[..3], b"\xff\xd8\xff");
        assert_eq!(image::load_from_memory(&jpg).unwrap().width(), 160);
        let webp = export(&file, "board", "webp", 1.0, &assets).await.unwrap();
        assert_eq!(&webp[..4], b"RIFF");
        assert_eq!(&webp[8..12], b"WEBP");
        assert_eq!(image::load_from_memory(&webp).unwrap().height(), 120);
        let pdf = export(&file, "gradient", "pdf", 1.0, &assets)
            .await
            .unwrap();
        assert!(pdf.starts_with(b"%PDF-"));
        assert!(pdf.len() > 500);
        assert!(export(&file, "hidden", "png", 1.0, &assets)
            .await
            .unwrap_err()
            .contains("visible size"));
        let mut transparent = file.clone();
        transparent["pages"][0]["children"][0]["styles"]["backgroundColor"] = Value::Null;
        transparent["pages"][0]["children"][0]["children"] = json!([]);
        let png = export(&transparent, "board", "png", 1.0, &assets)
            .await
            .unwrap();
        assert_eq!(
            image::load_from_memory(&png)
                .unwrap()
                .to_rgba8()
                .get_pixel(80, 60)
                .0[3],
            0
        );
    }
    #[tokio::test]
    #[ignore = "requires Chromium and ffmpeg AV1/H.264/VP9 encoders; run explicitly"]
    async fn ffmpeg_exports_decodable_avif_and_frame_exact_video() {
        let mut file = fixture();
        file["pages"][0]["children"][0]["styles"]["width"] = "63px".into();
        file["pages"][0]["children"][0]["styles"]["height"] = "47px".into();
        let assets = test_assets();
        let avif = export(&file, "board", "avif", 1.0, &assets).await.unwrap();
        assert_eq!(&avif[4..8], b"ftyp");
        assert!(avif[..40].windows(4).any(|w| w == b"avif"));
        for format in ["avif", "mp4", "webm"] {
            let bytes = if format == "avif" {
                avif.clone()
            } else {
                export_video(&file, "board", format, 1.0, 0.2, 10, &assets)
                    .await
                    .unwrap()
            };
            assert!(bytes.len() > 100);
            if format == "mp4" || format == "avif" {
                assert_eq!(&bytes[4..8], b"ftyp");
            } else {
                assert_eq!(&bytes[..4], b"\x1a\x45\xdf\xa3");
            }
            let binary = ffmpeg_executable(&assets, format).await.unwrap();
            let temp = tempfile::tempdir().unwrap();
            let path = temp.path().join(format!("test.{format}"));
            std::fs::write(&path, &bytes).unwrap();
            let decoded = Command::new(binary)
                .args(["-v", "error", "-i"])
                .arg(&path)
                .args(["-f", "framemd5", "-"])
                .output()
                .await
                .unwrap();
            assert!(
                decoded.status.success(),
                "{}",
                String::from_utf8_lossy(&decoded.stderr)
            );
            let frames = String::from_utf8_lossy(&decoded.stdout)
                .lines()
                .filter(|line| !line.starts_with('#') && !line.trim().is_empty())
                .count();
            assert_eq!(frames, if format == "avif" { 1 } else { 2 });
        }
    }
    #[tokio::test]
    #[ignore = "requires Chromium; checks rendering-boundary security in its actual HTML parser"]
    async fn chromium_keeps_untrusted_files_inert_and_loads_local_image_css() {
        let temp = tempfile::tempdir().unwrap();
        std::fs::create_dir(temp.path().join("assets")).unwrap();
        let image = image::RgbaImage::from_pixel(8, 8, image::Rgba([120, 80, 40, 255]));
        image.save(temp.path().join("assets/fill.png")).unwrap();
        let mut file = fixture();
        let board = &mut file["pages"][0]["children"][0];
        board["styles"] = json!({"width":"32px","height":"32px","backgroundImage":"url(/assets/fill.png)","backgroundSize":"cover","color":"red;display:none"});
        board["children"] = json!([{"id":"unsafe","type":"svg","styles":{"width":"1px","height":"1px"},"svg":{"attrs":"onload=\"window.__injected=true\"","defs":"<script>window.__injected=true</script><foreignObject><iframe srcdoc=\"<script>window.__injected=true</script>\"/></foreignObject>"},"children":[]}]);
        let (_, board, _) = locate(&file, "board").unwrap();
        let mut browser = Browser::launch(temp.path()).await.unwrap();
        browser.open(&file, board, 1.0, None).await.unwrap();
        let inert=browser.evaluate("({injected:window.__injected===true,scripts:document.querySelectorAll('script,iframe,object,embed').length,handlers:[...document.querySelectorAll('*')].some(e=>[...e.attributes].some(a=>/^on/i.test(a.name)))})").await.unwrap();
        assert_eq!(
            inert,
            json!({"injected":false,"scripts":0,"handlers":false})
        );
        let png = browser.screenshot("board", "png", 1.0).await.unwrap();
        let image = image::load_from_memory(&png).unwrap().to_rgba8();
        assert_eq!(image.get_pixel(20, 20).0, [120, 80, 40, 255]);
        browser.close().await;
    }
}
