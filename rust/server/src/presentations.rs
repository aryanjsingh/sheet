//! Publish immutable rendered screens; never upload a source document.
use base64::{engine::general_purpose::STANDARD, Engine};
use futures_util::StreamExt;
use reqwest::{Client, Method, Response};
use serde_json::{json, Value};
use std::{
    future::Future,
    path::PathBuf,
    sync::{Arc, Mutex},
    time::Duration,
};

const MAX_IMAGE: usize = 4 * 1024 * 1024;
const MAX_TOTAL: usize = 24 * 1024 * 1024;
const MAX_RESPONSE: usize = 128 * 1024;
const PNG_SIGNATURE: &[u8] = &[137, 80, 78, 71, 13, 10, 26, 10];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ServiceError {
    pub message: String,
    pub status: u16,
}
impl ServiceError {
    fn new(message: impl Into<String>, status: u16) -> Self {
        Self {
            message: message.into(),
            status,
        }
    }
    fn invalid(message: &str) -> Self {
        Self::new(message, 400)
    }
}
impl std::fmt::Display for ServiceError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}
impl std::error::Error for ServiceError {}
fn array(v: &Value) -> &[Value] {
    v.as_array().map(Vec::as_slice).unwrap_or(&[])
}
fn utf16_len(v: &str) -> usize {
    v.encode_utf16().count()
}
fn control(v: &str) -> bool {
    v.chars().any(|c| c <= '\u{1f}' || c == '\u{7f}')
}
fn valid_share_id(id: &str) -> bool {
    id.len() == 43
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}
pub fn is_presentation_visible(node: &Value) -> bool {
    let display = node["styles"]["display"]
        .as_str()
        .unwrap_or_default()
        .trim();
    let visibility = node["styles"]["visibility"]
        .as_str()
        .unwrap_or_default()
        .trim();
    let hidden = match &node["hidden"] {
        Value::Null => false,
        Value::Bool(value) => *value,
        Value::Number(value) => value.as_f64().is_some_and(|n| n != 0.0),
        Value::String(value) => !value.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    };
    !hidden
        && !display.eq_ignore_ascii_case("none")
        && !visibility.eq_ignore_ascii_case("hidden")
        && !visibility.eq_ignore_ascii_case("collapse")
}
/// Entries retain the board/frame, parent overview, owning page and artboard.
pub fn presentation_sequence(file: &Value, input: &Value) -> Vec<Value> {
    let scope = input["scope"].as_str().unwrap_or("page");
    let page_id = input.get("pageId").unwrap_or(&file["activePageId"]);
    let selected = array(&input["boardIds"]);
    let mut result = Vec::new();
    for page in array(&file["pages"]) {
        if !is_presentation_visible(page) || (scope == "page" && page["id"] != *page_id) {
            continue;
        }
        for board in array(&page["children"]) {
            if board["type"] != "artboard" || !is_presentation_visible(board) {
                continue;
            }
            let entry = |node: &Value, parent: Option<&Value>| json!({"id":node["id"],"board":node,"parentBoard":parent,"boardId":board["id"],"pageId":page["id"],"pageName":page["name"].as_str().filter(|n| !n.is_empty()).unwrap_or("Untitled page")});
            if scope != "frames" && (scope != "selected" || selected.contains(&board["id"])) {
                result.push(entry(board, None));
            }
            if (scope == "frames" && board["id"] == input["frameBoardId"]) || scope == "selected" {
                for frame in array(&board["children"]) {
                    if frame["type"] == "frame"
                        && is_presentation_visible(frame)
                        && (scope != "selected" || selected.contains(&frame["id"]))
                    {
                        result.push(entry(frame, Some(board)));
                    }
                }
            }
        }
    }
    result
}
pub fn selected_screen_ids(file: &Value, selection: &[String]) -> Vec<String> {
    fn visit(
        node: &Value,
        screen: &str,
        wanted: &[String],
        found: &mut std::collections::HashMap<String, String>,
    ) {
        if !is_presentation_visible(node) {
            return;
        }
        if let Some(id) = node["id"].as_str() {
            if wanted.iter().any(|s| s == id) {
                found.insert(id.into(), screen.into());
            }
        }
        for child in array(&node["children"]) {
            visit(child, screen, wanted, found);
        }
    }
    let mut found = std::collections::HashMap::new();
    for page in array(&file["pages"]) {
        if !is_presentation_visible(page) {
            continue;
        }
        for board in array(&page["children"]) {
            if board["type"] != "artboard" || !is_presentation_visible(board) {
                continue;
            }
            let id = board["id"].as_str().unwrap_or_default();
            if selection.iter().any(|s| s == id) {
                found.insert(id.to_owned(), id.to_owned());
            }
            for child in array(&board["children"]) {
                visit(
                    child,
                    if child["type"] == "frame" {
                        child["id"].as_str().unwrap_or(id)
                    } else {
                        id
                    },
                    selection,
                    &mut found,
                );
            }
        }
    }
    let mut result = Vec::new();
    for id in selection {
        if let Some(screen) = found.get(id) {
            if !result.contains(screen) {
                result.push(screen.clone());
            }
        }
    }
    result
}
pub fn share_request(file: &Value, input: &Value) -> Result<Vec<Value>, ServiceError> {
    if !input.is_object() {
        return Err(ServiceError::invalid("Invalid presentation options."));
    }
    if !input["fileId"].as_str().is_some_and(super::sync::valid_id) {
        return Err(ServiceError::invalid("Invalid design file."));
    }
    if !file.is_object() || input["fileId"] != file["id"] {
        return Err(ServiceError::new("Design file not found.", 404));
    }
    if input["revision"].as_u64().is_none() || input["revision"] != file["revision"] {
        return Err(ServiceError::new(
            "The design changed. Review your screens and create the link again.",
            409,
        ));
    }
    let scope = input["scope"].as_str().unwrap_or_default();
    if !["page", "all", "frames", "selected"].contains(&scope) {
        return Err(ServiceError::invalid("Choose which screens to share."));
    }
    if !input["boardIds"].as_array().is_some_and(|ids| {
        ids.len() <= 100
            && ids
                .iter()
                .all(|id| id.as_str().is_some_and(super::sync::valid_id))
    }) {
        return Err(ServiceError::invalid("Invalid screen selection."));
    }
    if scope == "page"
        && !array(&file["pages"])
            .iter()
            .any(|page| page["id"] == input["pageId"])
    {
        return Err(ServiceError::invalid("Choose a page in this file."));
    }
    if scope == "frames"
        && !input["frameBoardId"]
            .as_str()
            .is_some_and(super::sync::valid_id)
    {
        return Err(ServiceError::invalid(
            "Select a frame or overview board first.",
        ));
    }
    if !input["title"].as_str().is_some_and(|title| {
        !title.trim().is_empty() && utf16_len(title.trim()) <= 160 && !control(title)
    }) {
        return Err(ServiceError::invalid(
            "Use a presentation title between 1 and 160 characters.",
        ));
    }
    if !matches!(input["expiresInDays"].as_u64(), Some(0 | 7 | 30)) {
        return Err(ServiceError::invalid("Choose a valid link expiry."));
    }
    let sequence = presentation_sequence(file, input);
    if sequence.is_empty() {
        return Err(ServiceError::invalid(
            "There are no visible screens in this selection.",
        ));
    }
    if sequence.len() > 100 {
        return Err(ServiceError::invalid(
            "Share up to 100 screens at once. Choose a smaller selection.",
        ));
    }
    Ok(sequence)
}

#[derive(Clone)]
struct Progress {
    file_id: String,
    done: usize,
    total: usize,
}
struct PublishingGuard(Arc<Mutex<Option<Progress>>>);
impl Drop for PublishingGuard {
    fn drop(&mut self) {
        *self.0.lock().unwrap_or_else(|e| e.into_inner()) = None;
    }
}
#[derive(Clone)]
pub struct Presentations {
    root: PathBuf,
    assets: PathBuf,
    client: Client,
    publishing: Arc<Mutex<Option<Progress>>>,
}
struct Config {
    server: String,
    team_key: String,
}
impl Presentations {
    pub fn new(root: impl Into<PathBuf>, assets: impl Into<PathBuf>) -> Result<Self, ServiceError> {
        let client = Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(60))
            .connect_timeout(Duration::from_secs(10))
            .build()
            .map_err(|_| ServiceError::new("The sharing client could not be initialized.", 500))?;
        Ok(Self {
            root: root.into(),
            assets: assets.into(),
            client,
            publishing: Arc::new(Mutex::new(None)),
        })
    }
    pub fn progress(&self, file_id: &str) -> Option<Value> {
        self.publishing
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .as_ref()
            .filter(|p| p.file_id == file_id)
            .map(|p| json!({"done":p.done,"total":p.total}))
    }
    pub fn is_publishing(&self) -> bool {
        self.publishing
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .is_some()
    }
    async fn configuration(&self) -> Result<Option<Config>, ServiceError> {
        let Some(config) = super::sync::read_cloud_config(&self.root)
            .await
            .map_err(|_| ServiceError::new("The team configuration could not be read.", 500))?
        else {
            return Ok(None);
        };
        let server = super::sync::validate_server(config["server"].as_str().unwrap_or_default())
            .map_err(|_| ServiceError::invalid("The sharing server must use HTTPS."))?;
        let team_key = config["teamKey"]
            .as_str()
            .filter(|key| utf16_len(key) >= 32 && !key.chars().any(char::is_control))
            .ok_or_else(|| ServiceError::invalid("Reconnect to your team before sharing."))?
            .to_owned();
        Ok(Some(Config { server, team_key }))
    }
    async fn request(
        &self,
        config: &Config,
        method: Method,
        route: &str,
        body: Option<Value>,
    ) -> Result<Value, ServiceError> {
        let mut request = self
            .client
            .request(method, format!("{}{route}", config.server))
            .header("Content-Type", "application/json")
            .bearer_auth(&config.team_key);
        if let Some(body) = body {
            request = request.json(&body);
        }
        let response = request.send().await.map_err(|_| {
            ServiceError::new(
                "The sharing server could not be reached. Try again when you are online.",
                503,
            )
        })?;
        let status = response.status().as_u16();
        let success = response.status().is_success();
        let data = response_json(response).await;
        if success {
            return data;
        }
        let data = data.unwrap_or(Value::Null);
        let error = match status {
            404 => ServiceError::new(
                "This team server needs the presentation sharing update.",
                501,
            ),
            401 => ServiceError::new("Reconnect to your team before sharing.", 401),
            409 if data["code"] == "snapshot_limit" => ServiceError::new(
                "The shared-link limit has been reached. Stop sharing an older link first.",
                409,
            ),
            409 if data["code"] == "publish_busy" => {
                ServiceError::new("The sharing server is busy. Try again shortly.", 409)
            }
            413 => ServiceError::new("This presentation is too large. Choose fewer screens.", 400),
            429 => ServiceError::new("The sharing server is busy. Try again shortly.", 400),
            507 => ServiceError::new(
                "The shared-link limit has been reached. Stop sharing an older link first.",
                503,
            ),
            _ => ServiceError::new(
                "The sharing server could not complete this request. Try again.",
                if status >= 500 { 503 } else { 400 },
            ),
        };
        Err(error)
    }
    pub async fn list(&self, file: &Value) -> Result<Value, ServiceError> {
        let file_id = file["id"]
            .as_str()
            .filter(|id| super::sync::valid_id(id))
            .ok_or_else(|| ServiceError::invalid("Invalid design file."))?;
        let progress = self.progress(file_id);
        let Some(config) = self.configuration().await? else {
            return Ok(
                json!({"configured":false,"available":false,"presentations":[],"publishing":progress}),
            );
        };
        let result = async {
            let data = self
                .request(
                    &config,
                    Method::GET,
                    &format!("/presentations?fileId={file_id}"),
                    None,
                )
                .await?;
            let items = data["presentations"]
                .as_array()
                .filter(|a| a.len() <= 50)
                .ok_or_else(|| {
                    ServiceError::new("The sharing server returned an invalid response.", 502)
                })?;
            items
                .iter()
                .map(|item| with_url(&config, item))
                .collect::<Result<Vec<_>, _>>()
        }
        .await;
        Ok(match result {
            Ok(items) => {
                json!({"configured":true,"available":true,"presentations":items,"publishing":progress})
            }
            Err(error) => {
                json!({"configured":true,"available":false,"presentations":[],"publishing":progress,"error":error.message,"needsUpdate":error.status == 501})
            }
        })
    }
    pub async fn create(&self, file: &Value, input: &Value) -> Result<Value, ServiceError> {
        let layout_assets = self.assets.clone();
        let capture_assets = self.assets.clone();
        self.create_with(
            file,
            input,
            move |file, id| {
                let assets = layout_assets.clone();
                async move { crate::render::layout(&file, &id, &assets).await }
            },
            move |file, id, scale| {
                let assets = capture_assets.clone();
                async move { crate::render::export(&file, &id, "png", scale, &assets).await }
            },
        )
        .await
    }
    pub async fn create_with<L, LF, C, CF>(
        &self,
        file: &Value,
        input: &Value,
        layout: L,
        capture: C,
    ) -> Result<Value, ServiceError>
    where
        L: Fn(Value, String) -> LF,
        LF: Future<Output = Result<Value, String>>,
        C: Fn(Value, String, f64) -> CF,
        CF: Future<Output = Result<Vec<u8>, String>>,
    {
        // Clone before the first await: the review's revision is an immutable job.
        let file = file.clone();
        let input = input.clone();
        let sequence = share_request(&file, &input)?;
        {
            let mut publishing = self.publishing.lock().unwrap_or_else(|e| e.into_inner());
            if publishing.is_some() {
                return Err(ServiceError::new(
                    "Another presentation is being prepared. Please wait.",
                    409,
                ));
            }
            *publishing = Some(Progress {
                file_id: file["id"].as_str().unwrap_or_default().into(),
                done: 0,
                total: sequence.len(),
            });
        }
        let _guard = PublishingGuard(self.publishing.clone());
        let config = self.configuration().await?.ok_or_else(|| {
            ServiceError::new("Connect to your team to create a shareable link.", 409)
        })?;
        let capabilities = self
            .request(&config, Method::GET, "/presentations/capabilities", None)
            .await?;
        if capabilities["version"] != 1 {
            return Err(ServiceError::new(
                "This team server needs the presentation sharing update.",
                501,
            ));
        }
        let mut screens = Vec::new();
        let mut total = 0;
        for entry in sequence {
            let board_id = entry["boardId"].as_str().unwrap_or_default();
            let id = entry["id"].as_str().unwrap_or_default();
            let boxes = layout(file.clone(),board_id.into()).await.map_err(|_| ServiceError::new("A screen could not be prepared. Restart Sheet and try again. No link was created.",500))?;
            let (width, height) = (
                boxes[id]["width"].as_f64().unwrap_or(f64::NAN),
                boxes[id]["height"].as_f64().unwrap_or(f64::NAN),
            );
            if !width.is_finite() || !height.is_finite() || width <= 0.0 || height <= 0.0 {
                return Err(ServiceError::invalid(
                    "A selected screen has no visible size to share.",
                ));
            }
            let scale = 1.0f64
                .min(4096.0 / width.max(height))
                .min((12_000_000.0 / (width * height)).sqrt());
            if scale < 0.05 {
                return Err(ServiceError::invalid(
                    "An overview board is too large. Share its individual frames instead.",
                ));
            }
            let bytes = capture(file.clone(),id.into(),scale).await.map_err(|_| ServiceError::new("A screen could not be rendered. Restart Sheet and try again. No link was created.",500))?;
            let (width, height) = png_dimensions(&bytes)?;
            total += bytes.len();
            if total > MAX_TOTAL {
                return Err(ServiceError::new(
                    "This presentation is too large. Choose fewer screens.",
                    413,
                ));
            }
            let clean: String = entry["board"]["name"]
                .as_str()
                .unwrap_or_default()
                .chars()
                .map(|c| {
                    if c <= '\u{1f}' || c == '\u{7f}' {
                        ' '
                    } else {
                        c
                    }
                })
                .collect();
            let mut name = String::new();
            let mut units = 0;
            for c in clean.trim().chars() {
                if units + c.len_utf16() > 160 {
                    break;
                }
                name.push(c);
                units += c.len_utf16();
            }
            if name.is_empty() {
                name = "Untitled screen".into();
            }
            screens.push(json!({"name":name,"width":width,"height":height,"pngBase64":STANDARD.encode(&bytes)}));
            if let Some(progress) = self
                .publishing
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .as_mut()
            {
                progress.done += 1;
            }
        }
        let result = self.request(&config,Method::POST,"/presentations",Some(json!({"sourceFileId":file["id"],"sourceRevision":file["revision"],"title":input["title"].as_str().unwrap_or_default().trim(),"expiresInDays":input["expiresInDays"],"screens":screens}))).await?;
        with_url(&config, &result)
    }
    pub async fn revoke(&self, id: &str) -> Result<Value, ServiceError> {
        if !valid_share_id(id) {
            return Err(ServiceError::invalid("Invalid presentation link."));
        }
        let config = self.configuration().await?.ok_or_else(|| {
            ServiceError::new("Connect to your team to manage shared links.", 409)
        })?;
        self.request(
            &config,
            Method::DELETE,
            &format!("/presentations/{id}"),
            None,
        )
        .await?;
        Ok(json!({"ok":true}))
    }
}
fn png_dimensions(bytes: &[u8]) -> Result<(u32, u32), ServiceError> {
    if bytes.len() < 33
        || !bytes.starts_with(PNG_SIGNATURE)
        || &bytes[12..16] != b"IHDR"
        || bytes[8..12] != 13u32.to_be_bytes()
    {
        return Err(ServiceError::new(
            "A screen could not be rendered. No link was created.",
            500,
        ));
    }
    let width = u32::from_be_bytes(bytes[16..20].try_into().unwrap());
    let height = u32::from_be_bytes(bytes[20..24].try_into().unwrap());
    if width == 0
        || height == 0
        || width > 8192
        || height > 8192
        || u64::from(width) * u64::from(height) > 16_000_000
        || bytes.len() > MAX_IMAGE
    {
        return Err(ServiceError::new(
            "A screen is too large to share. Choose a smaller frame.",
            413,
        ));
    }
    Ok((width, height))
}
fn with_url(config: &Config, item: &Value) -> Result<Value, ServiceError> {
    let date = |v: &Value| {
        v.as_str()
            .is_some_and(|s| s.len() <= 32 && chrono::DateTime::parse_from_rfc3339(s).is_ok())
    };
    if !item["id"].as_str().is_some_and(valid_share_id)
        || !item["title"]
            .as_str()
            .is_some_and(|s| !s.trim().is_empty() && utf16_len(s) <= 160 && !control(s))
        || !date(&item["createdAt"])
        || !(item.get("expiresAt") == Some(&Value::Null) || date(&item["expiresAt"]))
        || !item["screenCount"]
            .as_u64()
            .is_some_and(|n| (1..=100).contains(&n))
        || !item["sourceRevision"]
            .as_u64()
            .is_some_and(|n| n <= 9_007_199_254_740_991)
    {
        return Err(ServiceError::new(
            "The sharing server returned an invalid link.",
            502,
        ));
    }
    Ok(
        json!({"id":item["id"],"title":item["title"],"createdAt":item["createdAt"],"expiresAt":item["expiresAt"],"screenCount":item["screenCount"],"sourceRevision":item["sourceRevision"],"url":format!("{}/p/{}",config.server,item["id"].as_str().unwrap_or_default())}),
    )
}
async fn response_json(response: Response) -> Result<Value, ServiceError> {
    let invalid = || ServiceError::new("The sharing server returned an invalid response.", 502);
    if response
        .content_length()
        .is_some_and(|n| n > MAX_RESPONSE as u64)
    {
        return Err(invalid());
    }
    let mut stream = response.bytes_stream();
    let mut bytes = Vec::new();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|_| invalid())?;
        if bytes.len().saturating_add(chunk.len()) > MAX_RESPONSE {
            return Err(invalid());
        }
        bytes.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&bytes).map_err(|_| invalid())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;
    fn fixture() -> Value {
        json!({"id":"file","revision":7,"activePageId":"page","secret":"never upload this","pages":[{"id":"page","name":"Page","children":[{"id":"board","type":"artboard","name":"Welcome","styles":{},"children":[{"id":"frame","type":"frame","name":"Frame","styles":{},"children":[]},{"id":"hidden","type":"frame","hidden":true,"styles":{}}]},{"id":"other","type":"artboard","name":"Next","styles":{},"children":[]}]}]})
    }
    fn input() -> Value {
        json!({"fileId":"file","revision":7,"scope":"page","pageId":"page","boardIds":[],"title":"Review","expiresInDays":7})
    }
    fn png() -> Vec<u8> {
        let mut bytes = vec![0; 33];
        bytes[..8].copy_from_slice(PNG_SIGNATURE);
        bytes[8..12].copy_from_slice(&13u32.to_be_bytes());
        bytes[12..16].copy_from_slice(b"IHDR");
        bytes[16..20].copy_from_slice(&2u32.to_be_bytes());
        bytes[20..24].copy_from_slice(&2u32.to_be_bytes());
        bytes
    }
    #[test]
    fn visible_selection_and_stale_revisions() {
        assert_eq!(share_request(&fixture(), &input()).unwrap().len(), 2);
        let mut args = input();
        args["scope"] = json!("frames");
        args["frameBoardId"] = json!("board");
        assert_eq!(
            share_request(&fixture(), &args)
                .unwrap()
                .iter()
                .map(|e| e["id"].as_str().unwrap())
                .collect::<Vec<_>>(),
            ["frame"]
        );
        args["revision"] = json!(6);
        assert_eq!(share_request(&fixture(), &args).unwrap_err().status, 409);
        args = input();
        args["scope"] = json!("selected");
        args["boardIds"] = json!(["hidden"]);
        assert!(share_request(&fixture(), &args).is_err());
        args = input();
        args["title"] = json!("bad\nname");
        assert!(share_request(&fixture(), &args).is_err());
    }
    #[test]
    fn png_limits_and_untrusted_links() {
        assert_eq!(png_dimensions(&png()).unwrap(), (2, 2));
        let mut bytes = png();
        bytes[16..20].copy_from_slice(&9000u32.to_be_bytes());
        assert_eq!(png_dimensions(&bytes).unwrap_err().status, 413);
        let config = Config {
            server: "https://sharing.example".into(),
            team_key: "private".into(),
        };
        let mut item = json!({"id":"x".repeat(43),"title":"Review","createdAt":"2026-10-15T00:00:00Z","expiresAt":null,"screenCount":2,"sourceRevision":7,"url":"https://evil.test"});
        assert!(with_url(&config, &item).unwrap()["url"]
            .as_str()
            .unwrap()
            .starts_with("https://sharing.example/p/"));
        item["id"] = json!("../secret");
        assert!(with_url(&config, &item).is_err());
    }
    #[tokio::test]
    async fn publishing_only_sends_pixels_and_resets_progress() {
        use axum::{
            routing::{get, post},
            Json, Router,
        };
        let uploads = Arc::new(Mutex::new(Vec::<Value>::new()));
        let captured = uploads.clone();
        let app=Router::new().route("/presentations/capabilities",get(|| async { Json(json!({"version":1})) }))
            .route("/presentations",post(move |Json(body):Json<Value>| { let captured=captured.clone(); async move {
                captured.lock().unwrap().push(body); Json(json!({"id":"x".repeat(43),"title":"Review","createdAt":"2026-10-15T00:00:00Z","expiresAt":null,"screenCount":2,"sourceRevision":7}))
            }}));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join(".sheet")).unwrap();
        std::fs::write(
            dir.path().join(".sheet/cloud.json"),
            serde_json::to_vec(
                &json!({"server":format!("http://{address}"),"teamKey":"k".repeat(48)}),
            )
            .unwrap(),
        )
        .unwrap();
        let service = Presentations::new(dir.path(), Path::new(".")).unwrap();
        let result = service
            .create_with(
                &fixture(),
                &input(),
                |_, _| async {
                    Ok(json!({"board":{"width":390,"height":844},"other":{"width":10,"height":10}}))
                },
                |_, _, _| async { Ok(png()) },
            )
            .await
            .unwrap();
        assert_eq!(result["screenCount"], 2);
        assert!(!service.is_publishing());
        assert!(service.progress("file").is_none());
        let payload = uploads.lock().unwrap()[0].clone();
        assert_eq!(payload.as_object().unwrap().len(), 5);
        assert!(!payload.to_string().contains("never upload this"));
        assert!(!payload.to_string().contains("teamKey"));
        assert_eq!(payload["screens"][0].as_object().unwrap().len(), 4);
        let failed = service
            .create_with(
                &fixture(),
                &input(),
                |_, _| async { Err("private renderer details".into()) },
                |_, _, _| async { Ok(png()) },
            )
            .await
            .unwrap_err();
        assert!(!failed.message.contains("private"));
        assert!(!service.is_publishing());
        assert_eq!(uploads.lock().unwrap().len(), 1);
        server.abort();
    }
    #[tokio::test]
    async fn cancelled_publish_releases_the_lock_and_oversized_replies_are_bounded() {
        use axum::{routing::get, Json, Router};
        let app = Router::new()
            .route(
                "/presentations/capabilities",
                get(|| async { Json(json!({"version":1})) }),
            )
            .route(
                "/presentations",
                get(|| async { "x".repeat(MAX_RESPONSE + 1) }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join(".sheet")).unwrap();
        std::fs::write(
            dir.path().join(".sheet/cloud.json"),
            serde_json::to_vec(
                &json!({"server":format!("http://{address}"),"teamKey":"k".repeat(48)}),
            )
            .unwrap(),
        )
        .unwrap();
        let service = Presentations::new(dir.path(), Path::new(".")).unwrap();
        let availability = service.list(&fixture()).await.unwrap();
        assert_eq!(availability["available"], false);
        assert!(availability["error"]
            .as_str()
            .unwrap()
            .contains("invalid response"));
        let began = Arc::new(tokio::sync::Notify::new());
        let capture_began = began.clone();
        let background = service.clone();
        let task = tokio::spawn(async move {
            background
                .create_with(
                    &fixture(),
                    &input(),
                    |_, _| async { Ok(json!({"board":{"width":10,"height":10}})) },
                    move |_, _, _| {
                        let began = capture_began.clone();
                        async move {
                            began.notify_one();
                            std::future::pending::<Result<Vec<u8>, String>>().await
                        }
                    },
                )
                .await
        });
        tokio::time::timeout(Duration::from_secs(5), began.notified())
            .await
            .unwrap();
        assert_eq!(service.progress("file"), Some(json!({"done":0,"total":2})));
        assert_eq!(
            service
                .create_with(
                    &fixture(),
                    &input(),
                    |_, _| async { Ok(json!({})) },
                    |_, _, _| async { Ok(png()) }
                )
                .await
                .unwrap_err()
                .status,
            409
        );
        task.abort();
        assert!(task.await.unwrap_err().is_cancelled());
        assert!(!service.is_publishing());
        server.abort();
    }
}
