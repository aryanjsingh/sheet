//! Loopback-only HTTP/SSE/MCP service, owned by a background Tokio runtime.
pub mod assets;
pub mod fonts;
mod legacy_svg;
pub mod mcp;
pub use sheet_core::patch;
pub mod presentations;
pub mod render;
pub mod sync;
pub mod tools;
pub mod updates;
pub mod workspace;

use axum::{
    body::{to_bytes, Body},
    extract::{Request, State},
    http::{header, HeaderValue, Method, StatusCode},
    response::{
        sse::{Event, KeepAlive, Sse},
        IntoResponse, Response,
    },
    Router,
};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    convert::Infallible,
    path::{Component, Path, PathBuf},
    sync::{Arc, Condvar, Mutex as StdMutex},
    thread::JoinHandle,
    time::{Duration, Instant},
};
use tokio::sync::{broadcast, watch, Mutex};
use workspace::{array, string, Paths, SharedWorkspace, Workspace};

pub struct AppState {
    pub workspace: SharedWorkspace,
    pub paths: Paths,
    pub assets_dir: PathBuf,
    pub origin: String,
    pub token: String,
    pub assets: assets::Assets,
    pub fonts: fonts::Fonts,
    pub presentations: presentations::Presentations,
    pub updates: updates::Updates,
    gate: Arc<Gate>,
    shutdown: watch::Sender<bool>,
    pub named_events: broadcast::Sender<(String, Value)>,
    pub sync: sync::SyncHandle,
    pending_logins: StdMutex<HashMap<String, (String, Instant)>>,
}
impl AppState {
    pub async fn settle_sync(&self) -> Result<(), String> {
        let receipts = self.workspace.lock().await.take_sync_receipts();
        let mut error = None;
        for receipt in receipts {
            let result = match receipt {
                Ok(rx) => rx
                    .await
                    .map_err(|_| "Team sync was interrupted".to_owned())
                    .and_then(|r| r),
                Err(e) => Err(e),
            };
            if let Err(e) = result {
                error.get_or_insert(e);
            }
        }
        error.map_or(Ok(()), Err)
    }
    pub async fn apply(&self, op: &str, args: &Value, source: &str) -> Result<Value, String> {
        let file_id = self
            .workspace
            .lock()
            .await
            .resolve_id(args["fileId"].as_str())?;
        let args = self.assets.prepare(&file_id, op, args).await?;
        let mut resolutions = std::collections::BTreeMap::new();
        // Style edits need font resolution only when they set a font; previewing every edit
        // would apply it twice to a large file.
        let sets_font = || {
            array(&args["updates"]).iter().any(|u| {
                u["styles"].as_object().is_some_and(|s| {
                    s.keys().any(|k| {
                        let k = k.to_ascii_lowercase().replace('-', "");
                        ["font", "fontfamily", "fontweight", "fontstyle"].contains(&k.as_str())
                    })
                })
            })
        };
        if ["write_html", "import_tree"].contains(&op) || (op == "update_styles" && sets_font()) {
            let mut preview = self.workspace.lock().await.get_file(Some(&file_id))?;
            let result = sheet_core::apply_to_draft(&mut preview, op, &args)?;
            for (family, weight, italic) in fonts::resolution_requests(&preview, op, &args, &result)
            {
                let value = self.fonts.resolve(&family, &weight, italic).await;
                resolutions.insert((family, weight, italic), value);
            }
        }
        self.workspace
            .lock()
            .await
            .apply_with(Some(&file_id), op, &args, source, |file, result| {
                fonts::apply_resolutions(file, op, &args, result, &resolutions);
                Ok(())
            })
    }
    async fn call_ui(&self, op: &str, args: &Value) -> Result<Value, String> {
        if !args.is_object() {
            return Err("Editor args must be an object".into());
        }
        if tools::MUTATIONS.contains(&op) {
            return self.apply(op, args, "ui").await;
        }
        if op == "fonts" {
            return Ok(self
                .fonts
                .list(
                    args["query"].as_str().unwrap_or(""),
                    args["limit"].as_u64().unwrap_or(40) as usize,
                )
                .await);
        }
        if op == "font_info" {
            if !args["familyNames"].is_array() {
                return Err("Expected familyNames array".into());
            }
            return Ok(self.fonts.info(array(&args["familyNames"])).await);
        }
        let mut ws = self.workspace.lock().await;
        let id = args["fileId"].as_str();
        match op {
            "undo" => ws.undo(id, false),
            "redo" => ws.undo(id, true),
            "select" => {
                if args.get("nodeIds").is_some_and(|v| !v.is_array()) {
                    return Err("Expected nodeIds array".into());
                }
                ws.set_meta(
                    id,
                    &json!({"selection":args.get("nodeIds").cloned().unwrap_or(json!([]))}),
                )
            }
            "set_active_page" => {
                let page_id = args["pageId"].as_str().ok_or("Missing pageId")?;
                let f = ws.get_file(id)?;
                if sheet_core::page(&f, Some(page_id)).is_none() {
                    return Err(format!("Page not found: {}", string(&args["pageId"])));
                }
                ws.set_meta(id, &json!({"activePageId":args["pageId"],"selection":[]}))
            }
            "close_tab" => ws.close_tab(id),
            "reorder_tabs" => ws.reorder_tabs(&args["openTabs"]),
            "show_files" => ws.show_files(),
            "set_pinned" => ws.set_pinned(id.ok_or("Missing fileId")?, &args["pinned"]),
            "open_file" => ws.open(id.ok_or("Missing fileId")?),
            "open_reference" => ws.open_reference(string(&args["reference"]), None),
            "create_file" => ws.create_file(args["name"].as_str(), args["cloneFileId"].as_str()),
            "delete_file" => ws.delete_file(id.ok_or("Missing fileId")?),
            "finish_working" => ws.set_meta(id, &json!({"working":[]})),
            _ => Err(format!("Unknown editor operation: {op}")),
        }
    }
}

struct Admission {
    accepting: bool,
    stopping: bool,
    stopped: bool,
    active: usize,
    publishing: usize,
}
struct Gate {
    state: StdMutex<Admission>,
    drained: Condvar,
}
impl Gate {
    fn new() -> Self {
        Self {
            state: StdMutex::new(Admission {
                accepting: true,
                stopping: false,
                stopped: false,
                active: 0,
                publishing: 0,
            }),
            drained: Condvar::new(),
        }
    }
}
struct WorkGuard {
    gate: Arc<Gate>,
    publishing: bool,
}
impl Drop for WorkGuard {
    fn drop(&mut self) {
        let mut g = self.gate.state.lock().unwrap_or_else(|e| e.into_inner());
        g.active = g.active.saturating_sub(1);
        if self.publishing {
            g.publishing = g.publishing.saturating_sub(1);
        }
        self.gate.drained.notify_all();
    }
}

pub struct Server {
    pub origin: String,
    pub paths: Paths,
    pub port: u16,
    state: Arc<AppState>,
    runtime: tokio::runtime::Handle,
    thread: StdMutex<Option<JoinHandle<()>>>,
    lifecycle: StdMutex<()>,
}
impl Server {
    pub fn start(data_dir: PathBuf, assets_dir: PathBuf, port: u16) -> Result<Self, String> {
        let (ready_tx, ready_rx) = std::sync::mpsc::sync_channel(1);
        let thread=std::thread::Builder::new().name("sheet-server".into()).spawn(move||{
            let rt=match tokio::runtime::Builder::new_multi_thread().enable_all().thread_name("sheet-http").build(){Ok(rt)=>rt,Err(e)=>{let _=ready_tx.send(Err(e.to_string()));return;}};
            rt.block_on(async move {
                let started=async {let listener=tokio::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST,port)).await.map_err(|e|if e.kind()==std::io::ErrorKind::AddrInUse{format!("Port {port} is already in use")}else{e.to_string()})?;let port=listener.local_addr().map_err(|e|e.to_string())?.port();let origin=format!("http://127.0.0.1:{port}");
                    let paths=Paths::new(data_dir);let mut workspace=Workspace::open_paths(paths.clone(),origin.clone())?;let token=load_token(&paths.system.join("token"))?;let (shutdown,_)=watch::channel(false);let(named_events,_)=broadcast::channel(256);let(sync,events)=sync::start(paths.root.clone(),origin.clone()).await?;
                    workspace.sync_handle=Some(sync.clone());
                    if let Some(config)=sync::read_cloud_config(&paths.root).await? {workspace.site=config["site"].as_str().unwrap_or("0").into();}
                    let state=Arc::new(AppState{workspace:Arc::new(Mutex::new(workspace)),paths:paths.clone(),assets:assets::Assets::new(paths.assets.clone(),origin.clone())?,fonts:fonts::Fonts::new(paths.system.join("cache"))?,presentations:presentations::Presentations::new(paths.root.clone(),assets_dir.clone()).map_err(|e|e.to_string())?,updates:updates::Updates::new(env!("CARGO_PKG_VERSION")).map_err(|e|e.to_string())?,assets_dir,origin,token,gate:Arc::new(Gate::new()),shutdown,named_events,sync,pending_logins:StdMutex::new(HashMap::new())});
                    tokio::spawn(sync_events(state.clone(),events));
                    Ok::<_,String>((listener,state,port))
                }.await;
                let(listener,state,port)=match started{Ok(v)=>v,Err(e)=>{let _=ready_tx.send(Err(e));return;}};
                let mut close=state.shutdown.subscribe();let router=Router::new().fallback(entry).with_state(state.clone());
                let _=ready_tx.send(Ok((state.clone(),port,tokio::runtime::Handle::current())));
                let trim_state=state.clone();tokio::spawn(async move{let mut tick=tokio::time::interval(Duration::from_secs(30));let mut close=trim_state.shutdown.subscribe();loop{tokio::select!{_ = close.changed()=>break,_=tick.tick()=>trim_state.workspace.lock().await.trim(Duration::from_secs(120))}}});
                let lazy_state=state.clone();tokio::spawn(async move{let mut tick=tokio::time::interval(Duration::from_secs(1));let mut close=lazy_state.shutdown.subscribe();loop{tokio::select!{_ = close.changed()=>break,_=tick.tick()=>lazy_state.workspace.lock().await.save_lazy(Duration::from_secs(1))}}});
                if let Err(e)=axum::serve(listener,router).with_graceful_shutdown(async move{while !*close.borrow(){if close.changed().await.is_err(){break;}}}).await{eprintln!("Sheet HTTP server failed: {e}");}
            });
            rt.shutdown_timeout(Duration::from_secs(5));
        }).map_err(|e|e.to_string())?;
        match ready_rx.recv().map_err(|e| e.to_string())? {
            Ok((state, port, runtime)) => Ok(Self {
                origin: state.origin.clone(),
                paths: state.paths.clone(),
                port,
                state,
                runtime,
                thread: StdMutex::new(Some(thread)),
                lifecycle: StdMutex::new(()),
            }),
            Err(e) => {
                let _ = thread.join();
                Err(e)
            }
        }
    }
    pub fn workspace(&self) -> SharedWorkspace {
        self.state.workspace.clone()
    }
    fn flush(&self, stop_sync: bool, timeout: Option<Duration>) -> Result<(), String> {
        let state = self.state.clone();
        let (tx, rx) = std::sync::mpsc::sync_channel(1);
        self.runtime.spawn(async move {
            let work = async {
                state.workspace.lock().await.flush()?;
                state.settle_sync().await?;
                state.sync.flush().await?;
                if stop_sync {
                    state.sync.stop().await?;
                }
                state.workspace.lock().await.flush()?;
                Ok(())
            };
            let result=if let Some(timeout)=timeout {tokio::time::timeout(timeout,work).await.unwrap_or_else(|_|Err("Sheet is still finishing work. Nothing was interrupted. Try reloading again shortly.".into()))}else{work.await};
            let _ = tx.send(result);
        });
        rx.recv().map_err(|e| e.to_string())?
    }
    fn drain(&self, timeout: Option<Duration>) -> Result<(), String> {
        let mut gate = self
            .state
            .gate
            .state
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let start = Instant::now();
        while gate.active != 0 {
            if let Some(timeout) = timeout {
                let Some(left) = timeout.checked_sub(start.elapsed()) else {
                    return Err("Sheet is still finishing work. Nothing was interrupted. Try reloading again shortly.".into());
                };
                let (g, _) = self
                    .state
                    .gate
                    .drained
                    .wait_timeout(gate, left)
                    .unwrap_or_else(|e| e.into_inner());
                gate = g;
            } else {
                gate = self
                    .state
                    .gate
                    .drained
                    .wait(gate)
                    .unwrap_or_else(|e| e.into_inner());
            }
        }
        Ok(())
    }
    pub fn prepare_reload(&self) -> Result<(), String> {
        self.prepare_reload_with_timeout(Duration::from_secs(15))
    }
    pub fn prepare_reload_with_timeout(&self, timeout: Duration) -> Result<(), String> {
        let _serial = self.lifecycle.lock().map_err(|e| e.to_string())?;
        {
            let mut g = self
                .state
                .gate
                .state
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if g.stopping || g.stopped {
                return Err("Sheet is already closing.".into());
            }
            if g.publishing > 0 || self.state.presentations.is_publishing() {
                return Err(
                    "Wait for the presentation link to finish preparing before reloading.".into(),
                );
            }
            g.accepting = false;
        }
        let started = Instant::now();
        let result = self
            .drain(Some(timeout))
            .and_then(|_| self.flush(false, Some(timeout.saturating_sub(started.elapsed()))));
        if result.is_err() {
            self.cancel_reload();
        }
        result
    }
    pub fn cancel_reload(&self) {
        let mut g = self
            .state
            .gate
            .state
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if !g.stopping && !g.stopped {
            g.accepting = true;
        }
    }
    pub fn stop(&self) -> Result<(), String> {
        let _serial = self.lifecycle.lock().map_err(|e| e.to_string())?;
        {
            let mut g = self
                .state
                .gate
                .state
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if g.stopped {
                return Ok(());
            }
            g.stopping = true;
            g.accepting = false;
        }
        // Renders only read; ending them lets in-flight requests finish at once
        // and leaves no Chromium behind once this process exits.
        render::stop_renderers();
        let result = self.drain(None).and_then(|_| self.flush(true, None));
        if let Err(e) = result {
            let state = self.state.clone();
            let (tx, rx) = std::sync::mpsc::sync_channel(1);
            self.runtime.spawn(async move {
                let _ = tx.send(state.sync.resume().await);
            });
            let _ = rx.recv();
            let mut g = self
                .state
                .gate
                .state
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            g.stopping = false;
            g.accepting = true;
            return Err(e);
        }
        self.state.shutdown.send_replace(true);
        if let Some(thread) = self.thread.lock().map_err(|e| e.to_string())?.take() {
            thread.join().map_err(|_| "Sheet server thread panicked")?;
        }
        let mut g = self
            .state
            .gate
            .state
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        g.stopped = true;
        Ok(())
    }
}
impl Drop for Server {
    fn drop(&mut self) {
        if let Err(e) = self.stop() {
            eprintln!("Sheet could not close cleanly: {e}");
        }
    }
}
fn load_token(path: &Path) -> Result<String, String> {
    if let Ok(token) = std::fs::read_to_string(path) {
        let token = token.trim();
        if !token.is_empty() {
            return Ok(token.into());
        }
    }
    let token = format!(
        "{}{}",
        uuid::Uuid::new_v4().simple(),
        uuid::Uuid::new_v4().simple()
    );
    let token = token[..48].to_owned();
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    use std::io::Write;
    match options.open(path) {
        Ok(mut f) => {
            f.write_all(token.as_bytes())
                .and_then(|_| f.sync_all())
                .map_err(|e| e.to_string())?;
            Ok(token)
        }
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
            Err("The editor token is empty or unreadable".into())
        }
        Err(e) => Err(e.to_string()),
    }
}

async fn sync_events(
    state: Arc<AppState>,
    mut events: tokio::sync::mpsc::UnboundedReceiver<sync::SyncEvent>,
) {
    while let Some(event) = events.recv().await {
        match event {
            sync::SyncEvent::Team(v) => {
                let _ = state.named_events.send(("team".into(), v));
            }
            sync::SyncEvent::Presence(v) => {
                let _ = state.named_events.send(("presence".into(), v));
            }
            sync::SyncEvent::Identity { site } => {
                state.workspace.lock().await.site = site;
            }
            sync::SyncEvent::Workspace { op, args, reply } => {
                let mut ws = state.workspace.lock().await;
                let id = string(&args["fileId"]);
                let result = match op {
                    "list" => Ok(json!(ws.list())),
                    "has" => Ok(json!(ws.has(id))),
                    "get" => {
                        if ws.has(id) {
                            ws.get_file(Some(id))
                        } else {
                            Ok(Value::Null)
                        }
                    }
                    "put" => ws.put_file(args["file"].clone()),
                    "patch" => ws.apply_remote(id, &args["patch"]),
                    "apply" => ws.apply_remote(id, &args["patches"]),
                    "ensure_open" => {
                        if ws.active_file_id.is_none() {
                            if let Some(id) = ws
                                .list()
                                .first()
                                .and_then(|f| f["id"].as_str())
                                .map(str::to_owned)
                            {
                                ws.open(&id)
                            } else {
                                Ok(Value::Null)
                            }
                        } else {
                            Ok(Value::Null)
                        }
                    }
                    "remove" => {
                        if ws.has(id) {
                            ws.remove_file(
                                id,
                                args["trash"] == true,
                                args["expectedRevision"].as_u64(),
                            )
                        } else {
                            Ok(Value::Null)
                        }
                    }
                    _ => Err(format!("Unknown sync workspace operation: {op}")),
                };
                let _ = reply.send(result);
            }
        }
    }
}

fn json_response(status: u16, value: Value) -> Response {
    let mut r = (
        StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR),
        axum::Json(value),
    )
        .into_response();
    r.headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    r
}
fn error(status: u16, message: impl ToString) -> Response {
    json_response(status, json!({"error":message.to_string()}))
}
fn binary(status: u16, bytes: Vec<u8>, mime: &str, cache: &str) -> Response {
    let mut r = (
        StatusCode::from_u16(status).unwrap_or(StatusCode::OK),
        Body::from(bytes),
    )
        .into_response();
    if let Ok(h) = HeaderValue::from_str(mime) {
        r.headers_mut().insert(header::CONTENT_TYPE, h);
    }
    if let Ok(h) = HeaderValue::from_str(cache) {
        r.headers_mut().insert(header::CACHE_CONTROL, h);
    }
    r.headers_mut().insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    r
}
fn method_not_allowed(allow: &'static str) -> Response {
    let mut r = StatusCode::METHOD_NOT_ALLOWED.into_response();
    r.headers_mut()
        .insert(header::ALLOW, HeaderValue::from_static(allow));
    r
}
async fn entry(State(state): State<Arc<AppState>>, request: Request) -> Response {
    let port = state.origin.rsplit(':').next().unwrap_or("");
    let hosts = [format!("127.0.0.1:{port}"), format!("localhost:{port}")];
    let host = request
        .headers()
        .get(header::HOST)
        .and_then(|h| h.to_str().ok());
    let public_asset =
        request.method() == Method::GET && request.uri().path().starts_with("/file-assets/");
    let origins = [state.origin.clone(), format!("http://localhost:{port}")];
    if !host.is_some_and(|h| hosts.iter().any(|v| v == h))
        || request.headers().get_all(header::HOST).iter().count() != 1
        || (!public_asset
            && request.headers().get(header::ORIGIN).is_some_and(|h| {
                h.to_str()
                    .ok()
                    .is_none_or(|o| !origins.iter().any(|v| v == o))
            }))
    {
        return (StatusCode::FORBIDDEN, "Forbidden").into_response();
    }
    let path = request.uri().path();
    let work = path == "/mcp"
        || (path.starts_with("/api/")
            && ![
                "/api/bootstrap",
                "/api/events",
                "/api/health",
                "/api/fonts.css",
                // Read-only. Not spawned, so a Dashboard card that scrolls away
                // or a file that opens cancels its render instead of waiting on it.
                "/api/file-preview",
            ]
            .contains(&path));
    if work {
        let publishing = path == "/api/presentations" && request.method() == Method::POST;
        {
            let mut g = state.gate.state.lock().unwrap_or_else(|e| e.into_inner());
            if !g.accepting {
                let mut r = error(503, "Sheet is reloading. Please try again in a moment.");
                r.headers_mut()
                    .insert(header::RETRY_AFTER, HeaderValue::from_static("1"));
                return r;
            }
            g.active += 1;
            if publishing {
                g.publishing += 1;
            }
        }
        let guard = WorkGuard {
            gate: state.gate.clone(),
            publishing,
        };
        match tokio::spawn(async move {
            let _guard = guard;
            dispatch(state, request).await
        })
        .await
        {
            Ok(r) => r,
            Err(e) => error(500, format!("Request failed: {e}")),
        }
    } else {
        dispatch(state, request).await
    }
}
async fn body(request: Request, limit: usize) -> Result<Value, Response> {
    let bytes = to_bytes(request.into_body(), limit)
        .await
        .map_err(|_| error(413, "Request too large"))?;
    if bytes.is_empty() {
        Ok(json!({}))
    } else {
        serde_json::from_slice(&bytes).map_err(|e| error(400, format!("Invalid JSON: {e}")))
    }
}
async fn dispatch(state: Arc<AppState>, request: Request) -> Response {
    let path = request.uri().path().to_owned();
    let method = request.method().clone();
    let query: HashMap<String, String> =
        url::form_urlencoded::parse(request.uri().query().unwrap_or("").as_bytes())
            .into_owned()
            .collect();
    let param = |key: &str| query.get(key).map(String::as_str);
    if path == "/mcp" {
        if method != Method::POST {
            return method_not_allowed("POST");
        }
        let bytes = match to_bytes(request.into_body(), 12_000_000).await {
            Ok(b) => b,
            Err(_) => {
                return json_response(
                    413,
                    json!({"jsonrpc":"2.0","id":null,"error":{"code":-32000,"message":"Request too large"}}),
                )
            }
        };
        let req = match serde_json::from_slice(&bytes) {
            Ok(v) => v,
            Err(_) => {
                return json_response(
                    400,
                    json!({"jsonrpc":"2.0","id":null,"error":{"code":-32700,"message":"Parse error"}}),
                )
            }
        };
        return match mcp::dispatch(&state, req).await {
            Some(v) => json_response(200, v),
            None => StatusCode::ACCEPTED.into_response(),
        };
    }
    if path == "/api/bootstrap" {
        let mut snapshot = match state.workspace.lock().await.snapshot() {
            Ok(v) => v,
            Err(e) => return error(500, e),
        };
        snapshot["token"] = json!(state.token);
        snapshot["origin"] = json!(state.origin);
        snapshot["root"] = json!(state.assets_dir);
        snapshot["tools"] = json!(mcp::definitions()
            .iter()
            .map(|t| t["name"].clone())
            .collect::<Vec<_>>());
        return json_response(200, snapshot);
    }
    if path == "/api/events" {
        if method != Method::GET {
            return method_not_allowed("GET");
        }
        let query = url::form_urlencoded::parse(request.uri().query().unwrap_or("").as_bytes())
            .into_owned()
            .collect::<HashMap<String, String>>();
        let held = query
            .contains_key("deltas")
            .then(|| Some((query.get("file")?.clone(), query.get("revision")?.parse().ok()?)))
            .map(|known| known.into_iter().collect::<Vec<_>>());
        return events(state, held).await;
    }
    if path == "/api/health" {
        return json_response(
            200,
            json!({"app":"sheet","runtime":"rust","origin":state.origin,"data":state.paths.root,"pid":std::process::id()}),
        );
    }
    if path == "/api/fonts.css" {
        let families = url::form_urlencoded::parse(request.uri().query().unwrap_or("").as_bytes())
            .filter(|(k, _)| k == "family")
            .map(|(_, v)| v.into_owned())
            .collect::<Vec<_>>();
        return match state.fonts.css(&families).await {
            Ok(css) => binary(200, css.into_bytes(), "text/css", "max-age=3600"),
            Err(e) => error(502, e),
        };
    }
    if path.starts_with("/file-assets/") && method == Method::GET {
        let parts: Vec<_> = path
            .trim_start_matches("/file-assets/")
            .split('/')
            .collect();
        if parts.len() != 2 {
            return error(404, "Not found");
        }
        let found = match state.assets.read(parts[0], parts[1]) {
            Ok(Some(v)) => Ok(Some(v)),
            Ok(None) => state
                .sync
                .fetch_asset(parts[0], parts[1])
                .await
                .map(|v| v.map(|a| (a.bytes, a.content_type))),
            Err(e) => Err(e),
        };
        return match found {
            Ok(Some((bytes, kind))) => {
                let mut r = binary(200, bytes, kind, "public, max-age=31536000, immutable");
                r.headers_mut().insert(
                    header::ACCESS_CONTROL_ALLOW_ORIGIN,
                    HeaderValue::from_static("*"),
                );
                if kind == "image/svg+xml" {
                    r.headers_mut().insert(
                        header::CONTENT_SECURITY_POLICY,
                        HeaderValue::from_static("default-src 'none'; style-src 'unsafe-inline'"),
                    );
                }
                r
            }
            Ok(None) => error(404, "Not found"),
            Err(e) => error(400, e),
        };
    }
    if path == "/auth/callback" && method == Method::GET {
        let code = param("code").unwrap_or("").trim().to_owned();
        let nonce = param("state").unwrap_or("").trim().to_owned();
        let server = {
            let mut map = state
                .pending_logins
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            let now = Instant::now();
            map.retain(|_, (_, exp)| *exp > now);
            map.remove(&nonce).map(|(s, _)| s)
        };
        let render_page = |ok: bool, title: &str, msg: &str| {
            let esc = |s: &str| {
                s.replace('&', "&amp;")
                    .replace('<', "&lt;")
                    .replace('>', "&gt;")
                    .replace('"', "&quot;")
            };
            // Same look as the Sheet Cloud sign-in page: a quiet tray around a
            // raised card. Self-contained, because this page allows no external
            // resources.
            let (state, label, hint) = if ok {
                ("ok", "Signed in", "Return to Sheet to keep working.")
            } else {
                ("err", "Failed", "Start sign-in again from Sheet.")
            };
            let html = format!(
                r#"<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>{title}</title><style>
:root{{color-scheme:dark}}
*{{box-sizing:border-box}}
body{{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px;background:#0c0c0e;color:#fafafa;font:14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,sans-serif;-webkit-font-smoothing:antialiased}}
main{{width:100%;display:grid;place-items:center}}
.tray{{width:min(440px,100%);padding:10px;border-radius:22px;background:#141417;border:1px solid rgba(255,255,255,.07)}}
.surface{{padding:26px;border-radius:14px;background:#18181b;border:1px solid rgba(255,255,255,.09);box-shadow:inset 0 1px 0 rgba(255,255,255,.06),0 12px 32px -8px rgba(0,0,0,.6)}}
.brand{{display:flex;align-items:center;gap:8px;margin-bottom:22px}}
.brand svg{{color:#fafafa;flex-shrink:0}}
.brand-name{{font-size:14px;font-weight:600;letter-spacing:-.02em}}
.brand-tag{{font-size:10px;font-weight:500;color:#a1a1aa;border:1px solid #27272a;border-radius:999px;padding:1px 7px}}
.meta{{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:14px}}
.kicker{{font:10px/1 ui-monospace,SFMono-Regular,Menlo,monospace;letter-spacing:.14em;color:#71717a}}
.pill{{display:inline-flex;align-items:center;gap:6px;padding:3px 9px;border-radius:999px;background:#27272a;font-size:11px;font-weight:500;color:#d4d4d8;box-shadow:inset 0 1px 0 rgba(255,255,255,.08)}}
.dot{{width:6px;height:6px;border-radius:50%}}
.ok .dot{{background:#14ae5c;box-shadow:0 0 0 3px rgba(20,174,92,.15)}}
.err .dot{{background:#f87171;box-shadow:0 0 0 3px rgba(248,113,113,.15)}}
h1{{margin:0 0 8px;font-size:22px;line-height:1.25;letter-spacing:-.02em;font-weight:600}}
p{{margin:0;color:#a1a1aa}}
.hint{{margin-top:18px;font-size:12px;color:#71717a}}
</style></head><body><main><div class="tray"><section class="surface"><div class="brand"><svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="3" width="8" height="18" rx="2" fill="currentColor"></rect><rect x="13" y="3" width="8" height="8" rx="2" fill="currentColor" opacity="0.35"></rect><rect x="13" y="13" width="8" height="8" rx="2" fill="currentColor"></rect></svg><span class="brand-name">Sheet</span><span class="brand-tag">Cloud</span></div><div class="meta"><span class="kicker">AUTH · CALLBACK</span><span class="pill {state}"><span class="dot"></span>{label}</span></div><h1>{title}</h1><p>{msg}</p><p class="hint">{hint}</p></section></div></main></body></html>"#,
                title = esc(title),
                msg = esc(msg),
                state = state,
                label = label,
                hint = hint,
            );
            let mut r = binary(
                if ok { 200 } else { 400 },
                html.into_bytes(),
                "text/html; charset=utf-8",
                "no-store",
            );
            r.headers_mut().insert(
                header::CONTENT_SECURITY_POLICY,
                HeaderValue::from_static("default-src 'none'; style-src 'unsafe-inline'"),
            );
            r
        };
        let Some(cloud_server) = server else {
            return render_page(
                false,
                "Sign-in expired",
                "This sign-in link expired or was already used. Start sign-in again from Sheet.",
            );
        };
        if code.is_empty() {
            return render_page(false, "Sign-in failed", "Missing sign-in code.");
        }
        let client = match reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(15))
            .build()
        {
            Ok(c) => c,
            Err(_) => {
                return render_page(
                    false,
                    "Sign-in failed",
                    "Could not reach Sheet Cloud from this device.",
                );
            }
        };
        let exchanged = match client
            .post(format!("{cloud_server}/api/auth/exchange"))
            .json(&json!({"code": code}))
            .send()
            .await
        {
            Ok(res) if res.status().is_success() => res.json::<Value>().await.ok(),
            _ => None,
        };
        let Some(session) = exchanged else {
            return render_page(
                false,
                "Sign-in failed",
                "Could not verify your sign-in code with Sheet Cloud. Try again from Sheet.",
            );
        };
        let cfg = json!({
            "server": cloud_server,
            "accessToken": session["accessToken"],
            "refreshToken": session["refreshToken"],
            "expiresAt": session["expiresAt"],
            "teamId": session["team"]["id"],
            "teamName": session["team"]["name"],
            "userId": session["user"]["id"],
            "userEmail": session["user"]["email"],
            "name": session["user"]["name"],
        });
        return match state.sync.configure(cfg).await {
            Ok(_) => render_page(
                true,
                "Signed in to Sheet",
                &format!(
                    "Connected to {}. You can close this tab and return to Sheet.",
                    string(&session["team"]["name"])
                ),
            ),
            Err(e) => render_page(false, "Could not connect", &e),
        };
    }
    if path.starts_with("/api/") {
        if request
            .headers()
            .get(header::AUTHORIZATION)
            .and_then(|v| v.to_str().ok())
            != Some(&format!("Bearer {}", state.token))
        {
            return error(401, "Unauthorized");
        }
        if path == "/api/ui" || path == "/api/tool" {
            if method != Method::POST {
                return method_not_allowed("POST");
            }
            let input = match body(request, 12_000_000).await {
                Ok(v) => v,
                Err(r) => return r,
            };
            let args = input.get("args").cloned().unwrap_or(json!({}));
            if path == "/api/tool" {
                return match mcp::call_tool(&state, string(&input["name"]), args, "ui").await {
                    Ok(v) => json_response(200, v),
                    Err(e) => error(400, e),
                };
            }
            let op = string(&input["op"]);
            return match state.call_ui(op, &args).await {
                Ok(result) => {
                    if let Err(e) = state.settle_sync().await {
                        return error(400, e);
                    }
                    let held: Vec<(String, u64)> = array(&input["known"])
                        .iter()
                        .filter_map(|k| Some((k["fileId"].as_str()?.to_owned(), k["revision"].as_u64()?)))
                        .take(16)
                        .collect();
                    let snapshot = if op == "select" {
                        Value::Null
                    } else {
                        match state.workspace.lock().await.snapshot_for(&held) {
                            Ok(s) => s,
                            Err(e) => return error(400, e),
                        }
                    };
                    json_response(200, json!({"result":result,"snapshot":snapshot}))
                }
                Err(e) => error(400, e),
            };
        }
        if path == "/api/export" {
            if method != Method::GET {
                return method_not_allowed("GET");
            }
            let file = match state.workspace.lock().await.get_file(param("fileId")) {
                Ok(f) => f,
                Err(e) => return error(400, e),
            };
            let id = param("nodeId").unwrap_or("");
            let node = match workspace::find(&file, id) {
                Ok(f) => f.node,
                Err(e) => return error(400, e),
            };
            let format = param("format").unwrap_or("png");
            let spec = json!({"format":format,"scale":param("scale").unwrap_or("1x"),"durationSeconds":param("seconds").and_then(|s|s.parse::<f64>().ok()).unwrap_or(10.).clamp(1.,300.)});
            return match tools::export_bytes(&state, &file, id, &spec).await {
                Ok(bytes) => {
                    let mut r = binary(200, bytes, export_mime(format), "no-store");
                    let name =
                        url::form_urlencoded::byte_serialize(string(&node["name"]).as_bytes())
                            .collect::<String>();
                    if let Ok(v) =
                        HeaderValue::from_str(&format!("attachment; filename=\"{name}.{format}\""))
                    {
                        r.headers_mut().insert(header::CONTENT_DISPOSITION, v);
                    }
                    r
                }
                Err(e) => error(400, e),
            };
        }
        if path == "/api/file-preview" {
            if method != Method::GET {
                return method_not_allowed("GET");
            }
            if !state
                .gate
                .state
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .accepting
            {
                return error(503, "Sheet is closing");
            }
            return match preview(&state, param("fileId")).await {
                Ok(bytes) => binary(200, bytes, "image/png", "no-store"),
                Err(e) => error(400, e),
            };
        }
        if path == "/api/team" {
            return if method == Method::GET {
                match state.sync.team().await {
                    Ok(v) => json_response(200, v),
                    Err(e) => error(400, e),
                }
            } else if method == Method::POST {
                let input = match body(request, 12_000_000).await {
                    Ok(v) => v,
                    Err(r) => return r,
                };
                match state.sync.configure(input).await {
                    Ok(v) => json_response(200, v),
                    Err(e) => error(400, e),
                }
            } else {
                method_not_allowed("GET, POST")
            };
        }
        if path == "/api/team/login-start" {
            if method != Method::POST {
                return method_not_allowed("POST");
            }
            let input = match body(request, 24_000).await {
                Ok(v) => v,
                Err(r) => return r,
            };
            let raw_server = input["server"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("https://sheet.cernan.co");
            let server = match sync::validate_server(raw_server) {
                Ok(s) => s,
                Err(e) => return error(400, e),
            };
            let nonce = format!(
                "{}{}",
                uuid::Uuid::new_v4().simple(),
                uuid::Uuid::new_v4().simple()
            );
            {
                let mut map = state
                    .pending_logins
                    .lock()
                    .unwrap_or_else(|e| e.into_inner());
                let now = Instant::now();
                map.retain(|_, (_, exp)| *exp > now);
                map.insert(nonce.clone(), (server.clone(), now + Duration::from_secs(600)));
            }
            let mut login_url = match url::Url::parse(&format!("{server}/auth/login")) {
                Ok(u) => u,
                Err(_) => return error(400, "Invalid server URL"),
            };
            let callback = format!("{}/auth/callback", state.origin);
            {
                let mut pairs = login_url.query_pairs_mut();
                pairs.append_pair("callback", &callback);
                pairs.append_pair("state", &nonce);
                if let Some(invite) = input["invite"].as_str().map(str::trim).filter(|s| !s.is_empty()) {
                    let token = invite
                        .split("/invite/")
                        .nth(1)
                        .and_then(|rest| rest.split(['?', '#', '/']).next())
                        .unwrap_or(invite);
                    pairs.append_pair("invite", token);
                }
            }
            return json_response(200, json!({"url": login_url.as_str()}));
        }
        if path == "/api/team/cloud" {
            if method != Method::POST {
                return method_not_allowed("POST");
            }
            let input = match body(request, 64_000).await {
                Ok(v) => v,
                Err(r) => return r,
            };
            return match state.sync.cloud_api(input).await {
                Ok(v) => json_response(200, v),
                Err(e) => error(400, e),
            };
        }
        if path == "/api/team/leave" {
            if method != Method::POST {
                return method_not_allowed("POST");
            }
            return match state.sync.leave().await {
                Ok(v) => json_response(200, v),
                Err(e) => error(400, e),
            };
        }
        if path == "/api/presence" {
            if method != Method::POST {
                return method_not_allowed("POST");
            }
            let input = match body(request, 24_000).await {
                Ok(v) => v,
                Err(r) => return r,
            };
            return match state.sync.send_presence(input).await {
                Ok(()) => json_response(200, json!({"ok":true})),
                Err(e) => error(400, e),
            };
        }
        if path == "/api/presentations/progress" && method == Method::GET {
            return json_response(
                200,
                json!({"publishing":state.presentations.progress(param("fileId").unwrap_or(""))}),
            );
        }
        if path == "/api/presentations" {
            if method == Method::GET {
                let file = match state.workspace.lock().await.get_file(param("fileId")) {
                    Ok(v) => v,
                    Err(e) => return error(400, e),
                };
                return match state.presentations.list(&file).await {
                    Ok(v) => json_response(200, v),
                    Err(e) => error(e.status, e),
                };
            }
            if method == Method::POST {
                let input = match body(request, 24_000).await {
                    Ok(v) => v,
                    Err(r) => return r,
                };
                let file = match state
                    .workspace
                    .lock()
                    .await
                    .get_file(input["fileId"].as_str())
                {
                    Ok(v) => v,
                    Err(e) => return error(400, e),
                };
                return match state.presentations.create(&file, &input).await {
                    Ok(v) => json_response(201, v),
                    Err(e) => error(e.status, e),
                };
            }
            return method_not_allowed("GET, POST");
        }
        if let Some(id) = path.strip_prefix("/api/presentations/") {
            if method == Method::DELETE {
                return match state.presentations.revoke(id).await {
                    Ok(v) => json_response(200, v),
                    Err(e) => error(e.status, e),
                };
            }
        }
        if path == "/api/updates" || path == "/api/updates/check" {
            let force = path.ends_with("/check");
            if (force && method != Method::POST) || (!force && method != Method::GET) {
                return method_not_allowed(if force { "POST" } else { "GET" });
            }
            let mut status = state.updates.check(force).await;
            status["installable"] = json!(false);
            return json_response(200, status);
        }
        if path == "/api/updates/install" {
            if method != Method::POST {
                return method_not_allowed("POST");
            }
            return error(409,"This copy of Sheet runs from a project checkout. Update it with git pull, or install the desktop app.");
        }
        return error(404, "Not found");
    }
    if method != Method::GET && method != Method::HEAD {
        return method_not_allowed("GET, HEAD");
    }
    static_asset(&state.assets_dir, &path, method == Method::HEAD).await
}

/// Live editor state. `held` is Some for editors that accept deltas (`?deltas&file=&revision=`):
/// they receive the edits since the revision they hold instead of the whole file.
async fn events(state: Arc<AppState>, held: Option<Vec<(String, u64)>>) -> Response {
    let changes = state.workspace.lock().await.events.subscribe();
    let named = state.named_events.subscribe();
    let close = state.shutdown.subscribe();
    let snapshot = match state
        .workspace
        .lock()
        .await
        .snapshot_for(held.as_deref().unwrap_or_default())
    {
        Ok(s) => s,
        Err(e) => return error(500, e),
    };
    let deltas = held.is_some();
    let known = workspace::holds(&snapshot);
    let team=state.sync.team().await.unwrap_or(json!({"config":null,"status":"off","peers":[],"downloading":null,"pending":0,"rejected":0,"error":null}));
    let initial = std::collections::VecDeque::from([
        Event::default().data(snapshot.to_string()),
        Event::default().event("team").data(team.to_string()),
    ]);
    // The editor that changed only the selection already shows it.
    let relevant = |e: &Value| {
        !(e["op"] == "meta" && array(&e["keys"]).iter().all(|k| k == "selection"))
    };
    let stream = futures_util::stream::unfold(
        (state, changes, named, close, initial, known),
        move |(state, mut changes, mut named, mut close, mut initial, mut known)| async move {
            if let Some(event) = initial.pop_front() {
                return Some((
                    Ok::<_, Infallible>(event),
                    (state, changes, named, close, initial, known),
                ));
            }
            loop {
                if *close.borrow() {
                    return None;
                }
                tokio::select! {
                    _ = close.changed() => return None,
                    result = changes.recv() => {
                        let mut send = match result {
                            Err(broadcast::error::RecvError::Closed) => return None,
                            Err(broadcast::error::RecvError::Lagged(_)) => true,
                            Ok(e) => relevant(&e),
                        };
                        // Coalesce a burst of edits into one update.
                        tokio::time::sleep(Duration::from_millis(16)).await;
                        loop {
                            match changes.try_recv() {
                                Ok(e) => send |= relevant(&e),
                                Err(broadcast::error::TryRecvError::Lagged(_)) => send = true,
                                Err(_) => break,
                            }
                        }
                        if !send {
                            continue;
                        }
                        let held: Vec<_> = known.iter().filter(|_| deltas).cloned().collect();
                        let snapshot = state.workspace.lock().await.snapshot_for(&held);
                        if let Ok(v) = snapshot {
                            if deltas {
                                known = workspace::holds(&v);
                            }
                            return Some((Ok(Event::default().data(v.to_string())), (state, changes, named, close, initial, known)));
                        }
                    },
                    result = named.recv() => {
                        if let Ok((name, v)) = result {
                            return Some((Ok(Event::default().event(name).data(v.to_string())), (state, changes, named, close, initial, known)));
                        }
                    }
                }
            }
        },
    );
    Sse::new(stream)
        .keep_alive(
            KeepAlive::new()
                .interval(Duration::from_secs(25))
                .text("ping"),
        )
        .into_response()
}
fn export_mime(format: &str) -> &'static str {
    match format {
        "jpg" | "jpeg" => "image/jpeg",
        "png" => "image/png",
        "webp" => "image/webp",
        "avif" => "image/avif",
        "pdf" => "application/pdf",
        "svg" => "image/svg+xml",
        "mp4" => "video/mp4",
        "webm" => "video/webm",
        _ => "application/octet-stream",
    }
}
async fn static_asset(base: &Path, path: &str, head: bool) -> Response {
    let decoded = match percent_encoding::percent_decode_str(path).decode_utf8() {
        Ok(s) => s,
        Err(_) => return error(400, "Invalid path"),
    };
    let relative = decoded.strip_prefix('/').unwrap_or(&decoded);
    let relative = if relative.is_empty() {
        "index.html"
    } else {
        relative
    };
    let rel = Path::new(relative);
    if rel.components().any(|c| !matches!(c, Component::Normal(_)))
        || relative.contains('\\')
        || relative.contains('\0')
    {
        return error(403, "Forbidden");
    }
    let root = match tokio::fs::canonicalize(base).await {
        Ok(p) => p,
        Err(_) => return error(404, "UI assets directory not found"),
    };
    let target = match tokio::fs::canonicalize(base.join(rel)).await {
        Ok(p) => p,
        Err(_) => return error(404, "Not found"),
    };
    if !target.starts_with(&root) {
        return error(403, "Forbidden");
    }
    let bytes = match tokio::fs::read(&target).await {
        Ok(b) => b,
        Err(_) => return error(404, "Not found"),
    };
    let kind = match target.extension().and_then(|s| s.to_str()).unwrap_or("") {
        "html" => "text/html; charset=utf-8",
        "js" | "mjs" => "text/javascript",
        "css" => "text/css",
        "wasm" => "application/wasm",
        "json" => "application/json",
        "png" => "image/png",
        "svg" => "image/svg+xml",
        "woff2" => "font/woff2",
        "woff" => "font/woff",
        "ico" => "image/x-icon",
        _ => "application/octet-stream",
    };
    binary(200, if head { vec![] } else { bytes }, kind, "no-cache")
}
const PREVIEW_WIDTH: u32 = 600;
const PREVIEW_HEIGHT: u32 = 380;
const PREVIEW_VERSION: u32 = 5;
// One overview renders at a time; a request that waited may find it on disk.
static PREVIEW_LOCK: Mutex<()> = Mutex::const_new(());

/// Dashboard overview of a file's preview page, cached on disk until the file
/// changes. A cached overview needs only the file summary, not the design.
async fn preview(state: &AppState, file_id: Option<&str>) -> Result<Vec<u8>, String> {
    use sha2::{Digest, Sha256};
    let info = {
        let mut workspace = state.workspace.lock().await;
        match file_id.map(|id| workspace.summary(id)) {
            Some(Ok(info)) => info,
            _ => sheet_core::summary(&workspace.get_file(file_id)?),
        }
    };
    let hex = |v: &str| format!("{:x}", Sha256::digest(v.as_bytes()));
    let key = json!([
        PREVIEW_VERSION,
        info["id"],
        info["updatedAt"],
        info["revision"],
        info["preview"]["id"],
        info["preview"]["background"]
    ]);
    let prefix = format!("{}-", &hex(string(&info["id"]))[..16]);
    let dir = state.paths.system.join("cache").join("file-previews");
    let target = dir.join(format!("{prefix}{}.png", &hex(&key.to_string())[..24]));
    let cached = || async {
        let bytes = tokio::fs::read(&target).await.ok()?;
        let image = image::load_from_memory_with_format(&bytes, image::ImageFormat::Png).ok()?;
        (image.width() == PREVIEW_WIDTH && image.height() == PREVIEW_HEIGHT).then_some(bytes)
    };
    if let Some(bytes) = cached().await {
        return Ok(bytes);
    }
    let _serial = PREVIEW_LOCK.lock().await;
    if let Some(bytes) = cached().await {
        return Ok(bytes);
    }
    let file = state
        .workspace
        .lock()
        .await
        .get_file(Some(string(&info["id"])))?;
    let pages = array(&file["pages"]);
    let page = pages
        .iter()
        .find(|p| p["id"] == info["preview"]["id"])
        .or_else(|| pages.first())
        .ok_or("Page not found")?;
    let color = string(&page["background"]);
    let background = if color.is_empty() { "#1E1E1E" } else { color };
    let bytes = if array(&page["children"]).iter().any(|n| n["hidden"] != true) {
        render::page_preview(
            &file,
            page,
            PREVIEW_WIDTH,
            PREVIEW_HEIGHT,
            background,
            &state.assets_dir,
        )
        .await?
    } else {
        let rgb = u32::from_str_radix(background.trim_start_matches('#'), 16).unwrap_or(0x1e1e1e);
        let canvas = image::RgbaImage::from_pixel(
            PREVIEW_WIDTH,
            PREVIEW_HEIGHT,
            image::Rgba([(rgb >> 16) as u8, (rgb >> 8) as u8, rgb as u8, 255]),
        );
        let mut out = std::io::Cursor::new(Vec::new());
        image::DynamicImage::ImageRgba8(canvas)
            .write_to(&mut out, image::ImageFormat::Png)
            .map_err(|e| e.to_string())?;
        out.into_inner()
    };
    // Cache failures never hide a rendered overview. Older overviews of this file go.
    let temporary = target.with_extension(format!("{}.tmp", uuid::Uuid::new_v4().simple()));
    if tokio::fs::create_dir_all(&dir).await.is_ok()
        && tokio::fs::write(&temporary, &bytes).await.is_ok()
        && tokio::fs::rename(&temporary, &target).await.is_ok()
    {
        if let Ok(mut entries) = tokio::fs::read_dir(&dir).await {
            while let Ok(Some(entry)) = entries.next_entry().await {
                let name = entry.file_name();
                let name = name.to_string_lossy();
                if name.starts_with(&prefix) && entry.path() != target {
                    let _ = tokio::fs::remove_file(entry.path()).await;
                }
            }
        }
    }
    let _ = tokio::fs::remove_file(&temporary).await;
    Ok(bytes)
}
