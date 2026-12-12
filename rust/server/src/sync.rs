//! Durable team outbox and reconnecting WebSocket sync, independent of workspace locks.
use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet, HashSet},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering as AtomicOrdering},
        Arc, Mutex,
    },
    time::Duration,
};
use tokio::{
    io::AsyncWriteExt,
    sync::{mpsc, oneshot},
    task::JoinHandle,
    time::{timeout, Instant},
};
use tokio_tungstenite::{
    connect_async_with_config,
    tungstenite::{client::IntoClientRequest, protocol::WebSocketConfig, Message},
};
use url::Url;

const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;
const MAX_ASSET: usize = 25 * 1024 * 1024;
const MAX_MESSAGE: usize = 96 * 1024 * 1024;
const COLORS: [&str; 8] = [
    "#F24822", "#0D99FF", "#FFC700", "#14AE5C", "#9747FF", "#FF24BD", "#FF8A00", "#00C2C7",
];
fn array(v: &Value) -> &[Value] {
    v.as_array().map(Vec::as_slice).unwrap_or(&[])
}
fn string(v: &Value) -> &str {
    v.as_str().unwrap_or_default()
}
fn sequence(v: &Value) -> bool {
    v.as_u64().is_some_and(|n| n <= MAX_SAFE_INTEGER)
}
fn forbidden(k: &str) -> bool {
    matches!(k, "__proto__" | "constructor" | "prototype")
}
pub fn valid_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 100
        && !forbidden(value)
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}
pub fn valid_asset(value: &str) -> bool {
    let Some((hash, extension)) = value.split_once('.') else {
        return false;
    };
    hash.len() == 24
        && hash
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        && [
            "png", "jpg", "gif", "webp", "svg", "avif", "woff2", "woff", "ttf", "otf",
        ]
        .contains(&extension)
}
fn safe_tree(value: &Value, depth: usize) -> bool {
    if depth > 128 {
        return false;
    }
    match value {
        Value::Object(map) => map
            .iter()
            .all(|(k, v)| !forbidden(k) && safe_tree(v, depth + 1)),
        Value::Array(list) => list.iter().all(|v| safe_tree(v, depth + 1)),
        _ => true,
    }
}
fn id_value(v: &Value) -> bool {
    v.as_str().is_some_and(valid_id)
}
fn ids(v: &Value) -> bool {
    v.as_array().is_some_and(|a| a.iter().all(id_value))
}
fn node_fields(n: &Value) -> bool {
    matches!(
        n["type"].as_str(),
        Some("artboard" | "frame" | "rectangle" | "text" | "svg" | "svg-element")
    ) && n["styles"].is_object()
        && n.get("text").is_none_or(Value::is_string)
}
pub fn valid_file(file: &Value) -> bool {
    fn tree(nodes: &Value, seen: &mut HashSet<String>, depth: usize) -> bool {
        depth <= 128
            && nodes.as_array().is_some_and(|nodes| {
                nodes.iter().all(|n| {
                    n.is_object()
                        && id_value(&n["id"])
                        && seen.insert(string(&n["id"]).into())
                        && node_fields(n)
                        && n.get("children").is_none_or(|c| tree(c, seen, depth + 1))
                })
            })
    }
    let mut seen = HashSet::new();
    file.is_object()
        && safe_tree(file, 0)
        && id_value(&file["id"])
        && file["name"].is_string()
        && file["pages"].as_array().is_some_and(|pages| {
            !pages.is_empty()
                && pages.iter().all(|p| {
                    p.is_object()
                        && id_value(&p["id"])
                        && seen.insert(string(&p["id"]).into())
                        && p["name"].is_string()
                        && tree(&p["children"], &mut seen, 0)
                })
        })
        && ["tokens", "comments", "fonts"]
            .iter()
            .all(|k| file.get(*k).is_none_or(Value::is_array))
}
pub fn valid_patch(p: &Value) -> bool {
    let Some(map) = p.as_object() else {
        return false;
    };
    if !safe_tree(p, 0)
        || map
            .keys()
            .any(|k| !["file", "comments", "pages", "nodes", "children"].contains(&k.as_str()))
    {
        return false;
    }
    if let Some(file) = p.get("file") {
        if !file.is_object()
            || ["id", "pages", "comments"]
                .iter()
                .any(|k| file.get(*k).is_some())
        {
            return false;
        }
    }
    for key in ["comments", "pages", "nodes"] {
        let Some(c) = p.get(key) else {
            continue;
        };
        if !c.is_object()
            || c.get("remove").is_some_and(|v| !ids(v))
            || c.get("order").is_some_and(|v| !ids(v))
        {
            return false;
        }
        if let Some(upsert) = c.get("upsert") {
            if !upsert.as_object().is_some_and(|map| {
                map.iter().all(|(id, v)| {
                    valid_id(id)
                        && v.is_object()
                        && (key != "nodes" || (id_value(&v["parent"]) && node_fields(v)))
                })
            }) {
                return false;
            }
        }
    }
    p.get("children").is_none_or(|v| {
        v.as_object()
            .is_some_and(|map| map.iter().all(|(id, order)| valid_id(id) && ids(order)))
    })
}
pub fn valid_presence(m: &Value) -> bool {
    m.is_object()
        && safe_tree(m, 0)
        && (m.get("fileId") == Some(&Value::Null)
            || (id_value(&m["fileId"])
                && id_value(&m["pageId"])
                && ["x", "y"].iter().all(|k| {
                    m.get(*k)
                        .is_some_and(|v| v.is_null() || v.as_f64().is_some_and(f64::is_finite))
                })))
}
fn valid_peer(m: &Value) -> bool {
    id_value(&m["deviceId"])
        && m["name"]
            .as_str()
            .is_some_and(|s| s.encode_utf16().count() <= 200)
        && m["color"].as_str().is_some_and(|c| {
            c.len() == 7 && c.starts_with('#') && c[1..].bytes().all(|b| b.is_ascii_hexdigit())
        })
}
pub fn valid_message(m: &Value) -> bool {
    if !m.is_object() || !safe_tree(m, 0) {
        return false;
    }
    match string(&m["t"]) {
        "hello" => {
            valid_peer(m)
                && id_value(&m["site"])
                && m["app"]
                    .as_str()
                    .is_some_and(|s| s.encode_utf16().count() <= 200)
        }
        "subscribe" => m["files"].as_array().is_some_and(|a| {
            a.iter()
                .all(|f| f.is_object() && id_value(&f["id"]) && sequence(&f["seq"]))
        }),
        "create" => valid_file(&m["file"]),
        "patch" => id_value(&m["fileId"]) && sequence(&m["clientSeq"]) && valid_patch(&m["patch"]),
        "delete" => id_value(&m["fileId"]),
        "presence" => valid_presence(m),
        _ => false,
    }
}
fn valid_server_message(m: &Value) -> bool {
    if !m.is_object() || !safe_tree(m, 0) {
        return false;
    }
    match string(&m["t"]) {
        "welcome" => {
            m["files"]
                .as_array()
                .is_some_and(|a| a.iter().all(|f| id_value(&f["id"]) && sequence(&f["seq"])))
                && m["peers"]
                    .as_array()
                    .is_some_and(|a| a.iter().all(valid_peer))
                && m.get("deleted").is_none_or(ids)
        }
        "file" => valid_file(&m["file"]) && sequence(&m["seq"]),
        "patch" => {
            id_value(&m["fileId"])
                && sequence(&m["seq"])
                && id_value(&m["deviceId"])
                && valid_patch(&m["patch"])
        }
        "ack" | "reject" => {
            id_value(&m["fileId"]) && sequence(&m["clientSeq"]) && sequence(&m["seq"])
        }
        "deleted" => id_value(&m["fileId"]),
        "peer" => valid_peer(m) && m["online"].is_boolean(),
        "presence" => valid_peer(m) && valid_presence(m),
        _ => false,
    }
}
pub fn validate_server(value: &str) -> Result<String, String> {
    let url =
        Url::parse(value).map_err(|_| "Use a server address such as https://sheet.example")?;
    if !matches!(url.scheme(), "https" | "http")
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || url.path() != "/"
    {
        return Err("Use a server address such as https://sheet.example".into());
    }
    if url.scheme() == "http"
        && !matches!(
            url.host_str(),
            Some("127.0.0.1" | "localhost" | "[::1]" | "::1")
        )
    {
        return Err("The server must use HTTPS".into());
    }
    if url.host_str().is_none() {
        return Err("Invalid team server".into());
    }
    Ok(url.origin().ascii_serialization())
}
pub async fn read_cloud_config(root: &Path) -> Result<Option<Value>, String> {
    match tokio::fs::read(root.join(".sheet/cloud.json")).await {
        Ok(bytes) => {
            if bytes.len() > 64 * 1024 {
                return Err("Invalid team configuration".into());
            }
            serde_json::from_slice(&bytes)
                .map(Some)
                .map_err(|_| "Invalid team configuration".into())
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CloudConfig {
    server: String,
    #[serde(default)]
    team_key: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    access_token: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    refresh_token: String,
    #[serde(default, skip_serializing_if = "is_zero_u64")]
    expires_at: u64,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    team_id: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    team_name: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    user_id: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    user_email: String,
    name: String,
    color: String,
    device_id: String,
    site: String,
}
fn is_zero_u64(v: &u64) -> bool {
    *v == 0
}
impl CloudConfig {
    fn is_account(&self) -> bool {
        !self.access_token.is_empty() && !self.team_id.is_empty()
    }
    fn bearer(&self) -> &str {
        if !self.access_token.is_empty() {
            &self.access_token
        } else {
            &self.team_key
        }
    }
    fn valid_auth(&self) -> bool {
        if self.is_account() {
            !self.access_token.chars().any(char::is_control)
                && !self.team_id.chars().any(char::is_control)
        } else {
            self.team_key.encode_utf16().count() >= 32
                && !self.team_key.chars().any(char::is_control)
        }
    }
}
pub fn cloud_auth_from_value(config: &Value) -> Result<(String, String, Option<String>), String> {
    let server = validate_server(string(&config["server"]))?;
    let access = config["accessToken"].as_str().unwrap_or_default();
    let team_id = config["teamId"].as_str().unwrap_or_default();
    if !access.is_empty() && !team_id.is_empty() {
        if access.chars().any(char::is_control) || team_id.chars().any(char::is_control) {
            return Err("Invalid team configuration".into());
        }
        return Ok((server, access.to_owned(), Some(team_id.to_owned())));
    }
    let key = config["teamKey"]
        .as_str()
        .filter(|k| k.encode_utf16().count() >= 32 && !k.chars().any(char::is_control))
        .ok_or("Invalid team configuration")?;
    Ok((server, key.to_owned(), None))
}
fn now_epoch_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}
#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Identity {
    device_id: String,
    site: String,
}
#[derive(Clone, Default, Serialize, Deserialize)]
struct Catchup {
    from: u64,
    through: u64,
}
#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct State {
    seq: BTreeMap<String, u64>,
    known: Vec<String>,
    uploaded: BTreeMap<String, Vec<String>>,
    client_seq: u64,
    order_catchup: BTreeMap<String, Catchup>,
    #[serde(skip_serializing_if = "Option::is_none")]
    identity: Option<Identity>,
    #[serde(skip_serializing_if = "BTreeSet::is_empty")]
    full_fetch: BTreeSet<String>,
    #[serde(flatten)]
    extra: Map<String, Value>,
}
fn base36(mut n: u64) -> String {
    let mut bytes = Vec::new();
    loop {
        bytes.push(b"0123456789abcdefghijklmnopqrstuvwxyz"[(n % 36) as usize]);
        n /= 36;
        if n == 0 {
            break;
        }
    }
    bytes.reverse();
    String::from_utf8(bytes).unwrap_or_default()
}
fn configuration(
    input: &Value,
    old: Option<&CloudConfig>,
    identity: Option<&Identity>,
) -> Result<CloudConfig, String> {
    let server = validate_server(string(&input["server"]))?;
    let explicit_key = input["teamKey"].as_str().filter(|s| !s.is_empty());
    let explicit_access = input["accessToken"].as_str().filter(|s| !s.is_empty());
    let keep_account = explicit_key.is_none()
        && (explicit_access.is_some()
            || old.is_some_and(|o| o.server == server && o.is_account()));

    let (team_key, access_token, refresh_token, expires_at, team_id, team_name, user_id, user_email) =
        if keep_account {
            let access = explicit_access
                .or_else(|| old.filter(|o| o.server == server).map(|o| o.access_token.as_str()))
                .unwrap_or_default()
                .to_owned();
            let refresh = input["refreshToken"]
                .as_str()
                .filter(|s| !s.is_empty())
                .or_else(|| old.filter(|o| o.server == server).map(|o| o.refresh_token.as_str()))
                .unwrap_or_default()
                .to_owned();
            let exp = input["expiresAt"]
                .as_u64()
                .or_else(|| old.filter(|o| o.server == server).map(|o| o.expires_at))
                .unwrap_or(0);
            let tid = input["teamId"]
                .as_str()
                .filter(|s| !s.is_empty())
                .or_else(|| old.filter(|o| o.server == server).map(|o| o.team_id.as_str()))
                .unwrap_or_default()
                .to_owned();
            let tname = input["teamName"]
                .as_str()
                .filter(|s| !s.is_empty())
                .or_else(|| old.filter(|o| o.server == server).map(|o| o.team_name.as_str()))
                .unwrap_or_default()
                .to_owned();
            let uid = input["userId"]
                .as_str()
                .filter(|s| !s.is_empty())
                .or_else(|| old.filter(|o| o.server == server).map(|o| o.user_id.as_str()))
                .unwrap_or_default()
                .to_owned();
            let uemail = input["userEmail"]
                .as_str()
                .filter(|s| !s.is_empty())
                .or_else(|| old.filter(|o| o.server == server).map(|o| o.user_email.as_str()))
                .unwrap_or_default()
                .to_owned();
            if access.is_empty()
                || tid.is_empty()
                || access.chars().any(char::is_control)
                || tid.chars().any(char::is_control)
            {
                return Err("Invalid team sign-in credentials".into());
            }
            (String::new(), access, refresh, exp, tid, tname, uid, uemail)
        } else {
            let key = explicit_key
                .or_else(|| {
                    old.filter(|old| old.server == server && !old.is_account())
                        .map(|old| old.team_key.as_str())
                })
                .unwrap_or_default();
            if key.encode_utf16().count() < 32 || key.chars().any(char::is_control) {
                return Err("Team key must contain at least 32 characters".into());
            }
            (
                key.to_owned(),
                String::new(),
                String::new(),
                0,
                String::new(),
                String::new(),
                String::new(),
                String::new(),
            )
        };
    let raw_name = string(&input["name"]);
    let name = if !raw_name.trim().is_empty() {
        raw_name.trim().to_owned()
    } else if keep_account {
        old.map(|o| o.name.as_str())
            .filter(|s| !s.trim().is_empty())
            .or_else(|| user_email.split('@').next())
            .unwrap_or("User")
            .to_owned()
    } else {
        String::new()
    };
    let raw_color = string(&input["color"]);
    let color = if !raw_color.is_empty() {
        raw_color
    } else if keep_account {
        old.map(|o| o.color.as_str())
            .filter(|c| COLORS.contains(c))
            .unwrap_or(COLORS[1])
    } else {
        ""
    };
    if name.trim().is_empty()
        || name.encode_utf16().count() > 100
        || !COLORS.contains(&color)
        || name.chars().any(char::is_control)
    {
        return Err("Choose a name and colour".into());
    }
    let device_id = old
        .map(|o| o.device_id.clone())
        .or_else(|| identity.map(|i| i.device_id.clone()))
        .filter(|id| valid_id(id))
        .unwrap_or_else(|| format!("d_{}", &uuid::Uuid::new_v4().simple().to_string()[..24]));
    let site = old
        .map(|o| o.site.clone())
        .or_else(|| identity.map(|i| i.site.clone()))
        .filter(|s| valid_id(s))
        .unwrap_or_else(|| {
            base36(
                u64::from_str_radix(device_id.get(2..14).unwrap_or("0"), 16).unwrap_or_else(|_| {
                    u64::from_le_bytes(uuid::Uuid::new_v4().as_bytes()[..8].try_into().unwrap())
                        & 0xffffffffffff
                }),
            )
        });
    Ok(CloudConfig {
        server,
        team_key,
        access_token,
        refresh_token,
        expires_at,
        team_id,
        team_name,
        user_id,
        user_email,
        name: name.trim().into(),
        color: color.into(),
        device_id,
        site,
    })
}
fn client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(15))
        .build()
        .map_err(|_| "The team client could not be initialized".into())
}
async fn atomic(target: &Path, bytes: &[u8]) -> Result<(), String> {
    let parent = target.parent().ok_or("Invalid storage path")?;
    tokio::fs::create_dir_all(parent)
        .await
        .map_err(|e| e.to_string())?;
    let temp = tempfile::Builder::new()
        .prefix(".sheet-")
        .tempfile_in(parent)
        .map_err(|e| e.to_string())?
        .into_temp_path();
    let mut file = tokio::fs::OpenOptions::new()
        .write(true)
        .open(&temp)
        .await
        .map_err(|e| e.to_string())?;
    file.write_all(bytes).await.map_err(|e| e.to_string())?;
    file.flush().await.map_err(|e| e.to_string())?;
    file.sync_all().await.map_err(|e| e.to_string())?;
    drop(file);
    temp.persist(target).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    {
        let directory = tokio::fs::File::open(parent)
            .await
            .map_err(|e| e.to_string())?;
        directory.sync_all().await.map_err(|e| e.to_string())?;
    }
    Ok(())
}
async fn append_line(path: &Path, value: &Value) -> Result<(), String> {
    let mut bytes = serde_json::to_vec(value).map_err(|e| e.to_string())?;
    bytes.push(b'\n');
    let mut options = tokio::fs::OpenOptions::new();
    options.create(true).append(true);
    #[cfg(unix)]
    options.mode(0o600);
    let mut file = options.open(path).await.map_err(|e| e.to_string())?;
    file.write_all(&bytes).await.map_err(|e| e.to_string())?;
    file.flush().await.map_err(|e| e.to_string())?;
    file.sync_all().await.map_err(|e| e.to_string())?;
    Ok(())
}
async fn remove_if_exists(path: &Path) -> Result<(), String> {
    match tokio::fs::remove_file(path).await {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e.to_string()),
    }
}
fn json_lines(entries: &[Value]) -> Result<Vec<u8>, String> {
    let mut bytes = Vec::new();
    for entry in entries {
        serde_json::to_writer(&mut bytes, entry).map_err(|e| e.to_string())?;
        bytes.push(b'\n');
    }
    Ok(bytes)
}

/// The workspace consumer must acknowledge only after its disk transaction.
#[derive(Debug)]
pub enum SyncEvent {
    Workspace {
        op: &'static str,
        args: Value,
        reply: oneshot::Sender<Result<Value, String>>,
    },
    Team(Value),
    Presence(Value),
    Identity {
        site: String,
    },
}
type Reply = oneshot::Sender<Result<Value, String>>;
enum Command {
    Call {
        op: &'static str,
        args: Value,
        reply: Reply,
    },
}
#[derive(Clone)]
pub struct SyncHandle {
    commands: mpsc::UnboundedSender<Command>,
    root: PathBuf,
    stop_requested: Arc<AtomicBool>,
    change_counter: Arc<AtomicU64>,
}
#[derive(Debug)]
pub struct Asset {
    pub bytes: Vec<u8>,
    pub content_type: &'static str,
}
impl SyncHandle {
    async fn call(&self, op: &'static str, args: Value) -> Result<Value, String> {
        let (reply, receive) = oneshot::channel();
        self.commands
            .send(Command::Call { op, args, reply })
            .map_err(|_| "Team sync has stopped")?;
        receive
            .await
            .map_err(|_| "Team sync has stopped".to_owned())?
    }
    pub async fn team(&self) -> Result<Value, String> {
        self.call("team", json!({})).await
    }
    pub async fn configure(&self, input: Value) -> Result<Value, String> {
        self.call("configure", input).await
    }
    pub async fn leave(&self) -> Result<Value, String> {
        self.call("leave", json!({})).await
    }
    pub async fn cloud_api(&self, input: Value) -> Result<Value, String> {
        self.call("cloud_api", input).await
    }
    pub async fn change(&self, change: Value) -> Result<(), String> {
        self.enqueue_change(change)?
            .await
            .map_err(|_| "Team sync has stopped".to_owned())?
            .map(|_| ())
    }
    /// Enqueue in workspace edit order without holding a lock across an await.
    /// Await the receipt after releasing the workspace lock.
    pub fn enqueue_change(
        &self,
        mut change: Value,
    ) -> Result<oneshot::Receiver<Result<Value, String>>, String> {
        if !change.is_object() {
            return Err("Invalid sync change".into());
        }
        // Observe local mutations immediately, even while the actor awaits a
        // workspace save. Such edits may need rebasing over that remote save.
        change["_syncOrder"] = json!(self.change_counter.fetch_add(1, AtomicOrdering::AcqRel) + 1);
        let (reply, receive) = oneshot::channel();
        self.commands
            .send(Command::Call {
                op: "change",
                args: change,
                reply,
            })
            .map_err(|_| "Team sync has stopped")?;
        Ok(receive)
    }
    pub async fn send_presence(&self, presence: Value) -> Result<(), String> {
        self.call("presence", presence).await.map(|_| ())
    }
    pub async fn flush(&self) -> Result<(), String> {
        self.call("flush", json!({})).await.map(|_| ())
    }
    pub async fn stop(&self) -> Result<(), String> {
        self.stop_requested.store(true, AtomicOrdering::Release);
        self.call("stop", json!({})).await.map(|_| ())
    }
    pub async fn resume(&self) -> Result<(), String> {
        self.stop_requested.store(false, AtomicOrdering::Release);
        self.call("resume", json!({})).await.map(|_| ())
    }
    pub async fn fetch_asset(&self, id: &str, name: &str) -> Result<Option<Asset>, String> {
        if !valid_id(id) || !valid_asset(name) {
            return Ok(None);
        }
        // Asset HTTP requests never block the actor or require a workspace lock.
        let Some(config) = read_cloud_config(&self.root).await? else {
            return Ok(None);
        };
        let (server, bearer, team_id) = cloud_auth_from_value(&config)?;
        let mut req = client()?
            .get(format!("{server}/assets/{id}/{name}"))
            .bearer_auth(&bearer);
        if let Some(tid) = team_id {
            req = req.header("X-Sheet-Team", tid);
        }
        let response = req
            .send()
            .await
            .map_err(|_| "Cloud asset could not be reached")?;
        if response.status() == reqwest::StatusCode::NOT_FOUND {
            return Ok(None);
        }
        if !response.status().is_success() {
            return Err(format!(
                "Asset download failed: HTTP {}",
                response.status().as_u16()
            ));
        }
        if response
            .content_length()
            .is_some_and(|n| n > MAX_ASSET as u64)
        {
            return Err("Asset too large".into());
        }
        let mut bytes = Vec::new();
        let mut stream = response.bytes_stream();
        while let Some(chunk) = stream.next().await {
            let chunk = chunk.map_err(|_| "Asset download was interrupted")?;
            if bytes.len().saturating_add(chunk.len()) > MAX_ASSET {
                return Err("Asset too large".into());
            }
            bytes.extend_from_slice(&chunk);
        }
        if !asset_hash_matches(name, &bytes) {
            return Err("Asset content did not match its name".into());
        }
        atomic(&self.root.join("Assets").join(id).join(name), &bytes).await?;
        Ok(Some(Asset {
            bytes,
            content_type: asset_type(name),
        }))
    }
}
fn asset_hash_matches(name: &str, bytes: &[u8]) -> bool {
    format!("{:x}", Sha256::digest(bytes)).starts_with(name.split('.').next().unwrap_or_default())
}
fn asset_type(name: &str) -> &'static str {
    match name.rsplit('.').next().unwrap_or_default() {
        "png" => "image/png",
        "jpg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "svg" => "image/svg+xml",
        "avif" => "image/avif",
        "woff2" => "font/woff2",
        "woff" => "font/woff",
        "ttf" => "font/ttf",
        "otf" => "font/otf",
        _ => "application/octet-stream",
    }
}

/// Rewrite only loopback asset URLs, including those embedded in CSS strings.
pub fn rewrite_asset_origins(value: &mut Value, origin: &str) {
    fn rewrite(text: &str, origin: &str) -> String {
        let mut result = text.to_owned();
        for prefix in ["http://127.0.0.1:", "http://localhost:"] {
            let mut offset = 0;
            while let Some(at) = result[offset..].find(prefix).map(|p| p + offset) {
                let start = at + prefix.len();
                let digits = result[start..]
                    .bytes()
                    .take_while(u8::is_ascii_digit)
                    .count();
                if digits > 0 && result[start + digits..].starts_with("/file-assets/") {
                    let end = start + digits;
                    let replacement = origin.trim_end_matches('/');
                    result.replace_range(at..end, replacement);
                    offset = at + replacement.len() + 13;
                } else {
                    offset = start;
                }
                if offset >= result.len() {
                    break;
                }
            }
        }
        result
    }
    match value {
        Value::String(text) => *text = rewrite(text, origin),
        Value::Array(list) => {
            for v in list {
                rewrite_asset_origins(v, origin);
            }
        }
        Value::Object(map) => {
            for v in map.values_mut() {
                rewrite_asset_origins(v, origin);
            }
        }
        _ => {}
    }
}
/// Pure schema-7 patch integration; document transactions remain with the caller.
pub fn diff(before: &Value, after: &Value) -> Option<Value> {
    let patch = crate::patch::diff(before, after);
    (!patch.is_null()).then_some(patch)
}
pub fn apply_patch(file: &mut Value, patch: &Value, origin: Option<&str>) -> Result<(), String> {
    if patch.is_null() {
        return Ok(());
    }
    if !valid_patch(patch) {
        return Err("Invalid document patch".into());
    }
    let mut patch = patch.clone();
    if let Some(origin) = origin {
        rewrite_asset_origins(&mut patch, origin);
    }
    let mut draft = file.clone();
    crate::patch::apply(&mut draft, &patch)?;
    if !valid_file(&draft) {
        return Err("Patch would invalidate file".into());
    }
    *file = draft;
    Ok(())
}

#[derive(Default)]
struct Orders {
    floor: u64,
    children: BTreeMap<String, u64>,
    pages: u64,
}
enum Network {
    Message(u64, Value),
    Closed(u64, Option<String>),
}
struct Actor {
    root: PathBuf,
    origin: String,
    config: Option<CloudConfig>,
    state: State,
    events: mpsc::UnboundedSender<SyncEvent>,
    client: reqwest::Client,
    outbox: BTreeMap<String, Vec<Value>>,
    // Assets a design references but that are missing or unreadable locally.
    // They are skipped so one lost font cannot keep the whole team offline.
    asset_warnings: BTreeSet<String>,
    // Outbox entries waiting to be sent a few at a time, so a large backlog
    // never blocks the actor from reading acks and heartbeats.
    replay: std::collections::VecDeque<Value>,
    dirty: BTreeSet<String>,
    state_dirty: bool,
    unacked: BTreeMap<String, usize>,
    tainted: BTreeSet<String>,
    deferred: BTreeSet<String>,
    starters: BTreeSet<String>,
    downloads: BTreeSet<String>,
    download_total: usize,
    peers: BTreeMap<String, Value>,
    orders: BTreeMap<String, Orders>,
    reapply: BTreeMap<String, Vec<Value>>,
    refetch: BTreeSet<String>,
    catchup: bool,
    settle_at: Option<Instant>,
    presence: Option<Value>,
    presence_at: Option<Instant>,
    status: &'static str,
    error: Option<String>,
    rejected: u64,
    ready: bool,
    stopped: bool,
    generation: u64,
    backoff: Duration,
    reconnect_at: Option<Instant>,
    transport: Option<JoinHandle<()>>,
    outgoing: Option<mpsc::Sender<Value>>,
    network: mpsc::UnboundedSender<Network>,
    stop_requested: Arc<AtomicBool>,
    change_counter: Arc<AtomicU64>,
    remote_fence: BTreeMap<String, u64>,
    snapshot_fence: BTreeMap<String, u64>,
}
pub async fn start(
    root: PathBuf,
    origin: String,
) -> Result<(SyncHandle, mpsc::UnboundedReceiver<SyncEvent>), String> {
    let (commands, rx) = mpsc::unbounded_channel();
    let (events, receiver) = mpsc::unbounded_channel();
    let (network, network_rx) = mpsc::unbounded_channel();
    let mut actor = Actor::load(root.clone(), origin, events, network).await?;
    let stop_requested = actor.stop_requested.clone();
    let change_counter = actor.change_counter.clone();
    tokio::spawn(async move {
        actor.run(rx, network_rx).await;
    });
    Ok((
        SyncHandle {
            commands,
            root,
            stop_requested,
            change_counter,
        },
        receiver,
    ))
}
impl Actor {
    async fn load(
        root: PathBuf,
        origin: String,
        events: mpsc::UnboundedSender<SyncEvent>,
        network: mpsc::UnboundedSender<Network>,
    ) -> Result<Self, String> {
        let origin_url = Url::parse(&origin).map_err(|_| "Invalid local origin")?;
        if !matches!(origin_url.scheme(), "http" | "https")
            || origin_url.host_str().is_none()
            || !origin_url.username().is_empty()
            || origin_url.password().is_some()
        {
            return Err("Invalid local origin".into());
        }
        let origin = origin_url.origin().ascii_serialization();
        let config = read_cloud_config(&root)
            .await?
            .map(|v| {
                serde_json::from_value::<CloudConfig>(v)
                    .map_err(|_| "Invalid team configuration".to_owned())
            })
            .transpose()?;
        if let Some(config) = &config {
            validate_server(&config.server)?;
            if !valid_id(&config.device_id) || !valid_id(&config.site) || !config.valid_auth() {
                return Err("Invalid team configuration".into());
            }
        }
        let state = match tokio::fs::read(root.join(".sheet/sync.json")).await {
            Ok(bytes) => serde_json::from_slice(&bytes).map_err(|_| "Invalid team sync state")?,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => State::default(),
            Err(e) => return Err(e.to_string()),
        };
        let mut actor = Self {
            root,
            origin,
            config,
            state,
            events,
            client: client()?,
            outbox: BTreeMap::new(),
            asset_warnings: BTreeSet::new(),
            replay: std::collections::VecDeque::new(),
            dirty: BTreeSet::new(),
            state_dirty: false,
            unacked: BTreeMap::new(),
            tainted: BTreeSet::new(),
            deferred: BTreeSet::new(),
            starters: BTreeSet::new(),
            downloads: BTreeSet::new(),
            download_total: 0,
            peers: BTreeMap::new(),
            orders: BTreeMap::new(),
            reapply: BTreeMap::new(),
            refetch: BTreeSet::new(),
            catchup: false,
            settle_at: None,
            presence: None,
            presence_at: None,
            status: "off",
            error: None,
            rejected: 0,
            ready: false,
            stopped: false,
            generation: 0,
            backoff: Duration::from_secs(1),
            reconnect_at: None,
            transport: None,
            outgoing: None,
            network,
            stop_requested: Arc::new(AtomicBool::new(false)),
            change_counter: Arc::new(AtomicU64::new(0)),
            remote_fence: BTreeMap::new(),
            snapshot_fence: BTreeMap::new(),
        };
        let out_dir = actor.root.join(".sheet/outbox");
        tokio::fs::create_dir_all(&out_dir)
            .await
            .map_err(|e| e.to_string())?;
        let mut dir = tokio::fs::read_dir(&out_dir)
            .await
            .map_err(|e| e.to_string())?;
        while let Some(entry) = dir.next_entry().await.map_err(|e| e.to_string())? {
            let name = entry.file_name().to_string_lossy().into_owned();
            let Some(id) = name.strip_suffix(".jsonl").filter(|id| valid_id(id)) else {
                continue;
            };
            let bytes = tokio::fs::read(entry.path())
                .await
                .map_err(|e| e.to_string())?;
            let lines: Vec<_> = bytes
                .split(|b| *b == b'\n')
                .filter(|l| !l.iter().all(u8::is_ascii_whitespace))
                .collect();
            let mut entries = Vec::new();
            for (index, line) in lines.iter().enumerate() {
                let value: Value = match serde_json::from_slice(line) {
                    Ok(v) => v,
                    Err(_) if index + 1 == lines.len() => break,
                    Err(_) => return Err(format!("Corrupt sync outbox for {id}")),
                };
                if !valid_message(&value)
                    || !matches!(string(&value["t"]), "create" | "patch" | "delete")
                    || (value["t"] == "create" && value["file"]["id"] != id)
                    || (value["t"] != "create" && value["fileId"] != id)
                {
                    return Err(format!("Invalid sync outbox for {id}"));
                }
                actor.state.client_seq = actor
                    .state
                    .client_seq
                    .max(value["clientSeq"].as_u64().unwrap_or(0));
                entries.push(value);
            }
            let patches = entries.iter().filter(|e| e["t"] == "patch").count();
            if patches > 0 {
                actor.unacked.insert(id.into(), patches);
                actor.tainted.insert(id.into());
            }
            actor.outbox.insert(id.into(), entries);
            actor.save_outbox(id).await?;
        }
        if let Some(config) = &actor.config {
            actor.state.identity = Some(Identity {
                device_id: config.device_id.clone(),
                site: config.site.clone(),
            });
            actor.save().await?;
        }
        Ok(actor)
    }
    fn team(&self) -> Value {
        let config = self.config.as_ref().map(|c| {
            json!({
                "server": c.server,
                "name": c.name,
                "color": c.color,
                "deviceId": c.device_id,
                "site": c.site,
                "mode": if c.is_account() { "account" } else { "key" },
                "teamId": if c.team_id.is_empty() { Value::Null } else { json!(c.team_id) },
                "teamName": if c.team_name.is_empty() { Value::Null } else { json!(c.team_name) },
                "userId": if c.user_id.is_empty() { Value::Null } else { json!(c.user_id) },
                "userEmail": if c.user_email.is_empty() { Value::Null } else { json!(c.user_email) },
            })
        });
        json!({"config":config,"status":self.status,"peers":self.peers.values().collect::<Vec<_>>(),"downloading":if self.downloads.is_empty(){Value::Null}else{json!({"done":self.download_total.saturating_sub(self.downloads.len()),"total":self.download_total})},"pending":self.outbox.values().map(Vec::len).sum::<usize>(),"rejected":self.rejected,"missingAssets":self.asset_warnings.iter().collect::<Vec<_>>(),"error":self.error})
    }
    fn publish(&self) {
        let _ = self.events.send(SyncEvent::Team(self.team()));
    }
    async fn workspace(&self, op: &'static str, args: Value) -> Result<Value, String> {
        let (reply, receive) = oneshot::channel();
        self.events
            .send(SyncEvent::Workspace { op, args, reply })
            .map_err(|_| "Workspace sync consumer is unavailable")?;
        timeout(Duration::from_secs(60), receive)
            .await
            .map_err(|_| "Workspace sync operation timed out")?
            .map_err(|_| "Workspace sync operation was interrupted".to_owned())?
    }
    async fn get(&self, id: &str) -> Result<Option<Value>, String> {
        let file = self.workspace("get", json!({"fileId":id})).await?;
        Ok((!file.is_null()).then_some(file))
    }
    async fn has(&self, id: &str) -> Result<bool, String> {
        Ok(self.workspace("has", json!({"fileId":id})).await? == true)
    }
    async fn save(&mut self) -> Result<(), String> {
        self.state_dirty = true;
        atomic(
            &self.root.join(".sheet/sync.json"),
            &serde_json::to_vec(&self.state).map_err(|e| e.to_string())?,
        )
        .await?;
        self.state_dirty = false;
        Ok(())
    }
    async fn save_outbox(&mut self, id: &str) -> Result<(), String> {
        self.dirty.insert(id.into());
        let path = self.root.join(".sheet/outbox").join(format!("{id}.jsonl"));
        let entries = self.outbox.get(id).map(Vec::as_slice).unwrap_or(&[]);
        if entries.is_empty() {
            remove_if_exists(&path).await?;
            self.outbox.remove(id);
        } else {
            atomic(&path, &json_lines(entries)?).await?;
        }
        self.dirty.remove(id);
        Ok(())
    }
    fn know(&mut self, id: &str) {
        if !self.state.known.iter().any(|i| i == id) {
            self.state.known.push(id.into());
        }
    }
    fn pristine(&self, file: &Value) -> bool {
        !self.state.known.iter().any(|id| file["id"] == *id)
            && file["revision"] == 0
            && array(&file["pages"])
                .iter()
                .all(|p| array(&p["children"]).is_empty())
            && array(&file["comments"]).is_empty()
            && array(&file["tokens"]).is_empty()
    }
    async fn send(&self, message: Value) -> Result<(), String> {
        if let Some(outgoing) = &self.outgoing {
            timeout(Duration::from_secs(15), outgoing.send(message))
                .await
                .map_err(|_| "Team connection stalled")?
                .map_err(|_| "Team connection closed")?;
        }
        Ok(())
    }
    fn disconnect(&mut self) {
        self.replay.clear();
        self.generation += 1;
        if let Some(task) = self.transport.take() {
            task.abort();
        }
        self.outgoing = None;
        self.ready = false;
        self.reconnect_at = None;
    }
    fn connect(&mut self) {
        self.disconnect();
        self.downloads.clear();
        self.peers.clear();
        let Some(config) = self.config.clone().filter(|_| !self.stopped) else {
            self.status = "off";
            self.publish();
            return;
        };
        self.status = "connecting";
        self.publish();
        let (outgoing, rx) = mpsc::channel(32);
        self.outgoing = Some(outgoing);
        let generation = self.generation;
        let network = self.network.clone();
        self.transport = Some(tokio::spawn(async move {
            let result = transport(
                config,
                generation,
                network.clone(),
                rx,
                Duration::from_secs(15),
            )
            .await;
            let _ = network.send(Network::Closed(generation, result.err()));
        }));
    }
    fn fail(&mut self, error: String) {
        self.error = Some(error);
        self.disconnect();
        self.downloads.clear();
        self.peers.clear();
        self.status = if self.config.is_some() {
            "offline"
        } else {
            "off"
        };
        if self.config.is_some() && !self.stopped {
            self.reconnect_at = Some(Instant::now() + self.backoff);
            self.backoff = (self.backoff * 2).min(Duration::from_secs(30));
        }
        self.publish();
    }
    fn settle_soon(&mut self) {
        if self.settle_at.is_none() {
            // While actively draining a large replay backlog, coalesce disk rewrites
            // of the outbox and sync state instead of rewriting every 20 ms.
            let delay = if self.replay.is_empty() {
                Duration::from_millis(20)
            } else {
                Duration::from_millis(500)
            };
            self.settle_at = Some(Instant::now() + delay);
        }
    }
    fn subscription(&self, ids: impl IntoIterator<Item = String>) -> Value {
        json!(ids
            .into_iter()
            .map(|id| {
                let seq = self.state.seq.get(&id).copied().unwrap_or(0).min(
                    self.state
                        .order_catchup
                        .get(&id)
                        .map(|o| o.from.saturating_sub(1))
                        .unwrap_or(u64::MAX),
                );
                let mut item = json!({"id":id,"seq":seq});
                if self.refetch.contains(&id) || self.state.full_fetch.contains(&id) {
                    item["full"] = json!(true);
                }
                item
            })
            .collect::<Vec<_>>())
    }

    async fn run(
        &mut self,
        mut commands: mpsc::UnboundedReceiver<Command>,
        mut network: mpsc::UnboundedReceiver<Network>,
    ) {
        let _ = self.events.send(SyncEvent::Identity {
            site: self
                .config
                .as_ref()
                .map(|c| c.site.clone())
                .unwrap_or_else(|| "0".into()),
        });
        self.connect();
        let mut tick = tokio::time::interval(Duration::from_millis(10));
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            // A local edit enqueued while its workspace lock was held must
            // precede remote work that becomes ready at the same time.
            if let Ok(Command::Call { op, args, reply }) = commands.try_recv() {
                let result = self.command(op, args).await;
                let _ = reply.send(result);
                continue;
            }
            tokio::select! {
                command=commands.recv()=>match command {
                    Some(Command::Call {op,args,reply})=>{let result=self.command(op,args).await;let _=reply.send(result);},
                    None=>{self.stopped=true;self.disconnect();let _=self.settle().await;break;}
                },
                event=network.recv()=>if let Some(event)=event {
                    match event {
                        Network::Message(generation,message) if generation==self.generation=>if let Err(error)=self.receive(message).await {self.fail(error);},
                        Network::Closed(generation,error) if generation==self.generation=>self.fail(error.unwrap_or_else(||"Cloud connection closed".into())),
                        _=>{}
                    }
                },
                _=tick.tick()=>{
                    if !self.replay.is_empty() {if let Err(error)=self.replay_batch(16).await {self.fail(error);}}
                    if self.settle_at.is_some_and(|at|at<=Instant::now()) {if let Err(error)=self.settle().await {self.fail(error);}}
                    if self.presence_at.is_some_and(|at|at<=Instant::now()) {
                        self.presence_at=None;
                        if let Some(mut presence)=self.presence.take().filter(|_|self.ready) {presence["t"]=json!("presence");if let Err(error)=self.send(presence).await {self.fail(error);}}
                    }
                    if self.reconnect_at.is_some_and(|at|at<=Instant::now()) {
                        let _ = self.maybe_refresh_token(false).await;
                        self.connect();
                    }
                }
            }
        }
    }
    async fn command(&mut self, op: &str, args: Value) -> Result<Value, String> {
        match op {
            "team" => Ok(self.team()),
            "configure" => {
                let next =
                    configuration(&args, self.config.as_ref(), self.state.identity.as_ref())?;
                let mut probe = self
                    .client
                    .get(format!(
                        "{}/assets/probe/{}.png",
                        next.server,
                        "0".repeat(24)
                    ))
                    .bearer_auth(next.bearer())
                    .timeout(Duration::from_secs(10));
                if !next.team_id.is_empty() {
                    probe = probe.header("X-Sheet-Team", &next.team_id);
                }
                let response = probe.send().await.map_err(|_| "Cloud unreachable")?;
                if response.status() == reqwest::StatusCode::UNAUTHORIZED {
                    return Err(if next.is_account() {
                        "Your session expired or you do not have access to this team. Sign in again."
                    } else {
                        "Incorrect team key"
                    }
                    .into());
                }
                if response.status() != reqwest::StatusCode::NOT_FOUND
                    && !response.status().is_success()
                {
                    return Err(format!(
                        "Cloud unreachable: HTTP {}",
                        response.status().as_u16()
                    ));
                }
                self.settle().await?;
                if self.config.as_ref().is_some_and(|c| {
                    c.server != next.server
                        || c.team_key != next.team_key
                        || c.team_id != next.team_id
                }) {
                    self.reset_sync_state();
                }
                self.state.identity = Some(Identity {
                    device_id: next.device_id.clone(),
                    site: next.site.clone(),
                });
                self.save().await?;
                atomic(
                    &self.root.join(".sheet/cloud.json"),
                    &serde_json::to_vec(&next).map_err(|_| "Invalid team configuration")?,
                )
                .await?;
                let site = next.site.clone();
                self.config = Some(next);
                self.error = None;
                self.backoff = Duration::from_secs(1);
                let _ = self.events.send(SyncEvent::Identity { site });
                self.connect();
                Ok(self.team())
            }
            "cloud_api" => self.cloud_api(args).await,
            "leave" => {
                remove_if_exists(&self.root.join(".sheet/cloud.json")).await?;
                self.disconnect();
                self.config = None;
                self.downloads.clear();
                self.starters.clear();
                self.deferred.clear();
                self.peers.clear();
                self.status = "off";
                self.error = None;
                let _ = self.events.send(SyncEvent::Identity { site: "0".into() });
                self.publish();
                Ok(self.team())
            }
            "change" => {
                let result = self.change(args).await;
                if let Err(error) = &result {
                    if !self.dirty.is_empty() || self.state_dirty {
                        self.fail(error.clone());
                    }
                }
                result.map(|_| json!({"ok":true}))
            }
            "presence" => {
                if !valid_presence(&args) {
                    return Err("Invalid presence".into());
                }
                // Retain only the protocol fields; callers cannot override t or identity.
                self.presence = Some(
                    json!({"fileId":args["fileId"],"pageId":args["pageId"],"x":args["x"],"y":args["y"]}),
                );
                if self.presence_at.is_none() {
                    self.presence_at = Some(Instant::now() + Duration::from_millis(34));
                }
                Ok(json!({"ok":true}))
            }
            "flush" => {
                self.settle().await?;
                Ok(json!({"ok":true}))
            }
            "stop" => {
                self.stopped = true;
                self.disconnect();
                self.presence_at = None;
                self.presence = None;
                if self.settle().await.is_err() {
                    let message="Some changes could not be saved for team sync. Check disk space and folder access, then try again. Sheet kept the pending changes in memory.".to_owned();
                    self.fail(message.clone());
                    return Err(message);
                }
                self.status = "off";
                self.peers.clear();
                self.downloads.clear();
                self.publish();
                Ok(json!({"ok":true}))
            }
            "resume" => {
                if self.stopped {
                    self.stopped = false;
                    self.connect();
                }
                Ok(json!({"ok":true}))
            }
            _ => Err("Unknown team sync command".into()),
        }
    }
    fn reset_sync_state(&mut self) {
        self.state.seq.clear();
        self.state.known.clear();
        self.state.uploaded.clear();
        self.state.order_catchup.clear();
        self.state.full_fetch.clear();
        self.orders.clear();
        self.remote_fence.clear();
        self.snapshot_fence.clear();
        self.refetch.clear();
        self.reapply.clear();
    }
    async fn maybe_refresh_token(&mut self, force: bool) -> Result<(), String> {
        let Some(cfg) = self.config.clone() else {
            return Ok(());
        };
        if !cfg.is_account() || cfg.refresh_token.is_empty() {
            return Ok(());
        }
        let now = now_epoch_secs();
        if !force && cfg.expires_at > now.saturating_add(120) {
            return Ok(());
        }
        let response = self
            .client
            .post(format!("{}/api/auth/refresh", cfg.server))
            .json(&json!({"refreshToken": cfg.refresh_token}))
            .timeout(Duration::from_secs(15))
            .send()
            .await
            .map_err(|_| "Cloud unreachable")?;
        if !response.status().is_success() {
            return Err("Session expired. Sign in again.".into());
        }
        let body: Value = response
            .json()
            .await
            .map_err(|_| "Invalid refresh response")?;
        let access = body["accessToken"]
            .as_str()
            .filter(|s| !s.is_empty())
            .ok_or("Invalid refresh response")?;
        let mut updated = cfg;
        updated.access_token = access.to_owned();
        if let Some(r) = body["refreshToken"].as_str().filter(|s| !s.is_empty()) {
            updated.refresh_token = r.to_owned();
        }
        if let Some(exp) = body["expiresAt"].as_u64() {
            updated.expires_at = exp;
        }
        atomic(
            &self.root.join(".sheet/cloud.json"),
            &serde_json::to_vec(&updated).map_err(|_| "Invalid team configuration")?,
        )
        .await?;
        self.config = Some(updated);
        Ok(())
    }
    async fn cloud_request(
        &mut self,
        method: reqwest::Method,
        path: &str,
        body: Option<Value>,
    ) -> Result<Value, String> {
        self.maybe_refresh_token(false).await?;
        for attempt in 0..2 {
            let cfg = self
                .config
                .clone()
                .filter(|c| c.is_account())
                .ok_or("Sign in to a Sheet Cloud account first")?;
            let mut req = self
                .client
                .request(method.clone(), format!("{}{path}", cfg.server))
                .bearer_auth(&cfg.access_token)
                .timeout(Duration::from_secs(15));
            if let Some(b) = &body {
                req = req.json(b);
            }
            let res = req.send().await.map_err(|_| "Cloud unreachable")?;
            if res.status() == reqwest::StatusCode::UNAUTHORIZED && attempt == 0 {
                self.maybe_refresh_token(true).await?;
                continue;
            }
            let status = res.status();
            let parsed = res.json::<Value>().await.unwrap_or_else(|_| json!({}));
            if !status.is_success() {
                let msg = parsed["error"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned)
                    .unwrap_or_else(|| format!("Cloud request failed (HTTP {})", status.as_u16()));
                return Err(msg);
            }
            return Ok(parsed);
        }
        Err("Session expired. Sign in again.".into())
    }
    async fn switch_active_team(
        &mut self,
        team_id: String,
        team_name: String,
    ) -> Result<Value, String> {
        self.settle().await?;
        let mut cfg = self
            .config
            .clone()
            .filter(|c| c.is_account())
            .ok_or("Sign in to a Sheet Cloud account first")?;
        if cfg.team_id != team_id {
            self.reset_sync_state();
            cfg.team_id = team_id;
            cfg.team_name = team_name;
            self.save().await?;
            atomic(
                &self.root.join(".sheet/cloud.json"),
                &serde_json::to_vec(&cfg).map_err(|_| "Invalid team configuration")?,
            )
            .await?;
            self.config = Some(cfg);
            self.error = None;
            self.backoff = Duration::from_secs(1);
            self.connect();
        }
        Ok(self.team())
    }
    async fn cloud_api(&mut self, args: Value) -> Result<Value, String> {
        let op = string(&args["op"]);
        match op {
            "account" => {
                let me = self
                    .cloud_request(reqwest::Method::GET, "/api/cloud/me", None)
                    .await?;
                let active_id = self
                    .config
                    .as_ref()
                    .map(|c| c.team_id.clone())
                    .unwrap_or_default();
                let details = if !active_id.is_empty() {
                    self.cloud_request(
                        reqwest::Method::GET,
                        &format!("/api/cloud/teams/{active_id}/members"),
                        None,
                    )
                    .await
                    .ok()
                } else {
                    None
                };
                Ok(json!({
                    "user": me["user"],
                    "teams": me["teams"],
                    "activeTeamId": active_id,
                    "teamCode": details.as_ref().map(|d| d["team"]["teamCode"].clone()).unwrap_or(Value::Null),
                    "passcode": details.as_ref().map(|d| d["passcode"].clone()).unwrap_or(Value::Null),
                    "role": details.as_ref().map(|d| d["role"].clone()).unwrap_or(Value::Null),
                    "members": details.as_ref().map(|d| d["members"].clone()).unwrap_or_else(|| json!([])),
                    "invites": details.as_ref().map(|d| d["invites"].clone()).unwrap_or_else(|| json!([])),
                }))
            }
            "create_team" => {
                let created = self
                    .cloud_request(
                        reqwest::Method::POST,
                        "/api/cloud/teams",
                        Some(json!({"name": string(&args["name"])})),
                    )
                    .await?;
                let team = &created["team"];
                let id = string(&team["id"]).to_owned();
                let name = string(&team["name"]).to_owned();
                let status = self.switch_active_team(id, name).await?;
                Ok(json!({"team": team, "status": status}))
            }
            "join_team" => {
                let joined = self
                    .cloud_request(
                        reqwest::Method::POST,
                        "/api/cloud/teams/join",
                        Some(json!({
                            "teamCode": string(&args["teamCode"]),
                            "passcode": string(&args["passcode"]),
                        })),
                    )
                    .await?;
                let team = &joined["team"];
                let id = string(&team["id"]).to_owned();
                let name = string(&team["name"]).to_owned();
                let status = self.switch_active_team(id, name).await?;
                Ok(json!({"team": team, "status": status}))
            }
            "regenerate_passcode" => {
                let team_id = self
                    .config
                    .as_ref()
                    .filter(|c| c.is_account())
                    .map(|c| c.team_id.clone())
                    .ok_or("Sign in to a Sheet Cloud account first")?;
                self.cloud_request(
                    reqwest::Method::POST,
                    &format!("/api/cloud/teams/{team_id}/passcode"),
                    Some(json!({})),
                )
                .await
            }
            "switch_team" => {
                let target_id = string(&args["teamId"]).to_owned();
                if target_id.is_empty() || target_id.chars().any(char::is_control) {
                    return Err("Select a valid team".into());
                }
                let details = self
                    .cloud_request(
                        reqwest::Method::GET,
                        &format!("/api/cloud/teams/{target_id}/members"),
                        None,
                    )
                    .await?;
                let name = string(&details["team"]["name"]).to_owned();
                let status = self.switch_active_team(target_id, name).await?;
                Ok(json!({"team": details["team"], "status": status}))
            }
            "invite" => {
                let team_id = self
                    .config
                    .as_ref()
                    .filter(|c| c.is_account())
                    .map(|c| c.team_id.clone())
                    .ok_or("Sign in to a Sheet Cloud account first")?;
                let email = args["email"]
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty());
                let role = args["role"].as_str().unwrap_or("member");
                self.cloud_request(
                    reqwest::Method::POST,
                    &format!("/api/cloud/teams/{team_id}/invites"),
                    Some(json!({"email": email, "role": role})),
                )
                .await
            }
            "accept_invite" => {
                let accepted = self
                    .cloud_request(
                        reqwest::Method::POST,
                        "/api/cloud/invites/accept",
                        Some(json!({"token": string(&args["token"])})),
                    )
                    .await?;
                let team = &accepted["team"];
                let id = string(&team["id"]).to_owned();
                let name = string(&team["name"]).to_owned();
                let status = self.switch_active_team(id, name).await?;
                Ok(json!({"team": team, "status": status}))
            }
            "revoke_invite" => {
                let team_id = self
                    .config
                    .as_ref()
                    .filter(|c| c.is_account())
                    .map(|c| c.team_id.clone())
                    .ok_or("Sign in to a Sheet Cloud account first")?;
                let invite_id = string(&args["inviteId"]);
                if invite_id.is_empty() || invite_id.chars().any(char::is_control) {
                    return Err("Invalid invite ID".into());
                }
                self.cloud_request(
                    reqwest::Method::DELETE,
                    &format!("/api/cloud/teams/{team_id}/invites/{invite_id}"),
                    None,
                )
                .await
            }
            "remove_member" => {
                let team_id = self
                    .config
                    .as_ref()
                    .filter(|c| c.is_account())
                    .map(|c| c.team_id.clone())
                    .ok_or("Sign in to a Sheet Cloud account first")?;
                let user_id = string(&args["userId"]);
                if user_id.is_empty() || user_id.chars().any(char::is_control) {
                    return Err("Invalid user ID".into());
                }
                self.cloud_request(
                    reqwest::Method::DELETE,
                    &format!("/api/cloud/teams/{team_id}/members/{user_id}"),
                    None,
                )
                .await
            }
            _ => Err("Unknown team cloud action".into()),
        }
    }
    async fn append(&mut self, id: &str, entry: Value) -> Result<(), String> {
        let rewrite = self.dirty.contains(id);
        self.outbox
            .entry(id.into())
            .or_default()
            .push(entry.clone());
        self.dirty.insert(id.into());
        if rewrite {
            self.save_outbox(id).await?;
        } else {
            append_line(
                &self.root.join(".sheet/outbox").join(format!("{id}.jsonl")),
                &entry,
            )
            .await?;
            self.dirty.remove(id);
        }
        self.save().await?;
        self.publish();
        Ok(())
    }
    async fn change(&mut self, change: Value) -> Result<(), String> {
        let id = change["fileId"]
            .as_str()
            .filter(|id| valid_id(id))
            .ok_or("Invalid sync file")?
            .to_owned();
        if change["source"] == "remote" {
            if self.unacked.contains_key(&id) {
                self.tainted.insert(id);
            }
            return Ok(());
        }
        if self.config.is_none() {
            return Ok(());
        }
        if change["op"] == "starter" {
            if !self.state.known.contains(&id) {
                self.deferred.insert(id);
            }
            return Ok(());
        }
        if !self.reapply.is_empty() {
            self.settle().await?;
        }
        let patch = change.get("patch").filter(|p| !p.is_null());
        if patch.is_some_and(|p| !valid_patch(p)) {
            return Err("Invalid document patch".into());
        }
        let first = self.deferred.contains(&id) && patch.is_some();
        let mut entry = if change["op"] == "create" || first {
            let file = change
                .get("file")
                .cloned()
                .ok_or("Capture the full document when enqueuing its first sync edit")?;
            if !valid_file(&file) || file["id"] != id {
                return Err("Invalid sync document".into());
            }
            self.deferred.remove(&id);
            self.starters.remove(&id);
            json!({"t":"create","file":file})
        } else if change["op"] == "delete" && change["source"] == "ui" {
            json!({"t":"delete","fileId":id})
        } else if let Some(patch) = patch {
            let next = self
                .state
                .client_seq
                .checked_add(1)
                .filter(|n| *n <= MAX_SAFE_INTEGER)
                .ok_or("Team sync sequence exhausted")?;
            self.state.client_seq = next;
            *self.unacked.entry(id.clone()).or_default() += 1;
            json!({"t":"patch","fileId":id,"clientSeq":next,"patch":patch})
        } else {
            return Ok(());
        };
        let order = change["_syncOrder"].as_u64().unwrap_or(u64::MAX);
        if entry["t"] == "patch"
            && self
                .remote_fence
                .get(&id)
                .is_some_and(|fence| order <= *fence)
        {
            entry["interleaved"] = json!(true);
            self.tainted.insert(id.clone());
        }
        self.append(&id, entry.clone()).await?;
        if self
            .snapshot_fence
            .get(&id)
            .is_some_and(|fence| order <= *fence)
        {
            if let Some(patch) = patch {
                self.apply_remote(&id, vec![patch.clone()]).await?;
            }
        }
        // A durable edit remains successful even when the network fails.
        // While a backlog is queued, append instead of jumping ahead of it.
        if !self.replay.is_empty() {
            self.replay.push_back(entry);
        } else if let Err(error) = self.transmit(&entry).await {
            self.fail(error);
        }
        Ok(())
    }
    async fn upload(&mut self, value: &Value) -> Result<(), String> {
        let Some(config) = self.config.clone() else {
            return Ok(());
        };
        let refs = asset_references(value);
        for (id, name) in refs {
            if self.stopped || self.stop_requested.load(AtomicOrdering::Acquire) {
                return Ok(());
            }
            if self
                .state
                .uploaded
                .get(&id)
                .is_some_and(|names| names.contains(&name))
            {
                continue;
            }
            let path = self.root.join("Assets").join(&id).join(&name);
            let bytes = match tokio::fs::read(&path).await {
                Ok(bytes) if bytes.len() <= MAX_ASSET && asset_hash_matches(&name, &bytes) => bytes,
                _ => {
                    // Keep syncing the document; only this asset is left out.
                    self.asset_warnings.insert(name.clone());
                    continue;
                }
            };
            let mut req = self
                .client
                .put(format!("{}/assets/{id}/{name}", config.server))
                .bearer_auth(config.bearer())
                .header("Content-Type", asset_type(&name))
                .body(bytes);
            if !config.team_id.is_empty() {
                req = req.header("X-Sheet-Team", &config.team_id);
            }
            let response = req
                .send()
                .await
                .map_err(|_| "Cloud asset upload could not be reached")?;
            if !response.status().is_success() {
                return Err(format!(
                    "Asset upload failed: HTTP {}",
                    response.status().as_u16()
                ));
            }
            self.state.uploaded.entry(id).or_default().push(name);
            self.save().await?;
        }
        Ok(())
    }
    async fn transmit(&mut self, entry: &Value) -> Result<(), String> {
        if !self.ready
            || self.stopped
            || self.stop_requested.load(AtomicOrdering::Acquire)
            || self.config.is_none()
        {
            return Ok(());
        }
        if entry["t"] == "create" {
            self.upload(&entry["file"]).await?;
        } else if entry["t"] == "patch" {
            self.upload(&entry["patch"]).await?;
        }
        if self.ready && !self.stop_requested.load(AtomicOrdering::Acquire) {
            self.send(entry.clone()).await?;
        }
        Ok(())
    }
    /// Persist pending outbox state and queue that file's entries for sending.
    async fn queue_resend(&mut self, id: &str) -> Result<(), String> {
        let retry = self.dirty.contains(id);
        if retry {
            self.save_outbox(id).await?;
        }
        if retry || self.state_dirty {
            self.save().await?;
        }
        // Replace any previously queued entries for this file so reconnect + file
        // snapshot never duplicate the outbox in the replay queue.
        self.replay.retain(|e| entry_file_id(e) != id);
        self.replay
            .extend(self.outbox.get(id).cloned().unwrap_or_default());
        Ok(())
    }
    /// Send a bounded number of queued entries so the actor keeps serving
    /// incoming messages (acks, pings) between batches.
    async fn replay_batch(&mut self, limit: usize) -> Result<(), String> {
        if !self.ready {
            return Ok(());
        }
        for _ in 0..limit {
            if self
                .outgoing
                .as_ref()
                .is_some_and(|tx| tx.capacity() <= 4)
            {
                break;
            }
            let Some(entry) = self.replay.front().cloned() else {
                break;
            };
            self.transmit(&entry).await?;
            self.replay.pop_front();
        }
        Ok(())
    }
    async fn apply_remote(&mut self, id: &str, patches: Vec<Value>) -> Result<(), String> {
        if patches.is_empty() {
            return Ok(());
        }
        self.workspace(
            "apply",
            json!({"fileId":id,"patches":patches,"origin":self.origin}),
        )
        .await?;
        self.remote_fence
            .insert(id.into(), self.change_counter.load(AtomicOrdering::Acquire));
        if self.unacked.contains_key(id) {
            self.tainted.insert(id.into());
        }
        Ok(())
    }
    async fn settle(&mut self) -> Result<(), String> {
        self.settle_at = None;
        for (id, acked) in self.reapply.clone() {
            if self.has(&id).await? {
                let mut patches = acked;
                patches.extend(
                    self.outbox
                        .get(&id)
                        .into_iter()
                        .flatten()
                        .filter(|e| e["t"] == "patch")
                        .map(|e| e["patch"].clone()),
                );
                self.apply_remote(&id, patches).await?;
            }
            self.reapply.remove(&id);
        }
        // Persist catch-up ranges before dropping acknowledged outbox entries.
        // A crash in between causes harmless idempotent replay on reconnect.
        if !self.dirty.is_empty() || self.state_dirty {
            self.save().await?;
        }
        for id in self.dirty.clone() {
            self.save_outbox(&id).await?;
        }
        if self.ready && (self.catchup || !self.refetch.is_empty()) {
            let ids: BTreeSet<_> = self
                .state
                .known
                .iter()
                .chain(self.refetch.iter())
                .cloned()
                .collect();
            self.send(json!({"t":"subscribe","files":self.subscription(ids)}))
                .await?;
            self.catchup = false;
            self.refetch.clear();
        }
        Ok(())
    }
    fn settled(&mut self, id: &str, client_seq: u64) -> Option<Value> {
        let entries = self.outbox.get_mut(id)?;
        let at = entries
            .iter()
            .position(|e| e["t"] == "patch" && e["clientSeq"].as_u64() == Some(client_seq))?;
        let own = entries.remove(at);
        self.dirty.insert(id.into());
        if let Some(left) = self.unacked.get_mut(id) {
            *left = left.saturating_sub(1);
            if *left == 0 {
                self.unacked.remove(id);
                self.tainted.remove(id);
            }
        }
        Some(own)
    }
    async fn discard_outbox(&mut self, id: &str) -> Result<(), String> {
        self.outbox.remove(id);
        self.unacked.remove(id);
        self.tainted.remove(id);
        self.reapply.remove(id);
        self.save_outbox(id).await
    }
    async fn retire_starters(&mut self) -> Result<(), String> {
        if self.starters.is_empty() {
            return Ok(());
        }
        let files = self.workspace("list", json!({})).await?;
        if !array(&files)
            .iter()
            .any(|f| !self.starters.contains(string(&f["id"])))
        {
            return Ok(());
        }
        for id in self.starters.clone() {
            if let Some(file) = self.get(&id).await? {
                if self.pristine(&file) {
                    let removed = self
                        .workspace(
                            "remove",
                            json!({"fileId":id,"trash":true,"expectedRevision":0}),
                        )
                        .await?;
                    if removed == false {
                        continue;
                    }
                }
            }
            self.starters.remove(&id);
            self.deferred.remove(&id);
        }
        self.workspace("ensure_open", json!({})).await?;
        Ok(())
    }
    async fn receive(&mut self, m: Value) -> Result<(), String> {
        if !valid_server_message(&m) {
            return Err("The team server sent an invalid sync message".into());
        }
        let kind = string(&m["t"]);
        if ["welcome", "file", "patch", "deleted"].contains(&kind)
            && (!self.reapply.is_empty() || self.settle_at.is_some())
        {
            self.settle().await?;
        }
        match kind {
            "welcome" => {
                self.catchup = false;
                self.peers.clear();
                for p in array(&m["peers"]) {
                    let mut p = p.clone();
                    p["online"] = json!(true);
                    self.peers.insert(string(&p["deviceId"]).into(), p);
                }
                self.downloads.clear();
                self.starters.clear();
                let files = self.workspace("list", json!({})).await?;
                let local: BTreeSet<String> = array(&files)
                    .iter()
                    .map(|f| string(&f["id"]).into())
                    .collect();
                let cloud: BTreeSet<String> = array(&m["files"])
                    .iter()
                    .map(|f| string(&f["id"]).into())
                    .collect();
                let deleted: BTreeSet<String> = array(&m["deleted"])
                    .iter()
                    .map(|v| string(v).into())
                    .collect();
                self.downloads = cloud.difference(&local).cloned().collect();
                self.download_total = self.downloads.len();
                self.ready = true;
                self.status = "online";
                self.error = None;
                self.backoff = Duration::from_secs(1);
                for id in local.difference(&cloud) {
                    if deleted.contains(id) {
                        self.workspace("remove", json!({"fileId":id,"trash":true}))
                            .await?;
                        self.discard_outbox(id).await?;
                        self.state.seq.remove(id);
                        self.state.order_catchup.remove(id);
                        self.state.full_fetch.remove(id);
                        self.refetch.remove(id);
                    } else if let Some(file) = self.get(id).await? {
                        if self.pristine(&file) {
                            self.deferred.insert(id.clone());
                            if !cloud.is_empty() {
                                self.starters.insert(id.clone());
                            }
                            self.discard_outbox(id).await?;
                        } else {
                            self.deferred.remove(id);
                            self.starters.remove(id);
                            self.state.seq.remove(id);
                            self.state.order_catchup.remove(id);
                            self.orders.remove(id);
                            self.state.uploaded.clear();
                            if !self
                                .outbox
                                .get(id)
                                .is_some_and(|entries| entries.iter().any(|e| e["t"] == "create"))
                            {
                                self.outbox
                                    .entry(id.clone())
                                    .or_default()
                                    .insert(0, json!({"t":"create","file":file}));
                                self.save_outbox(id).await?;
                            }
                        }
                    }
                }
                self.retire_starters().await?;
                for id in &cloud {
                    self.know(id);
                    self.deferred.remove(id);
                    self.starters.remove(id);
                    if let Some(entries) = self.outbox.get_mut(id) {
                        let before = entries.len();
                        entries.retain(|e| e["t"] != "create");
                        if entries.len() != before {
                            self.save_outbox(id).await?;
                        }
                    }
                }
                self.save().await?;
                self.send(json!({"t":"subscribe","files":self.subscription(local.intersection(&cloud).cloned())})).await?;
                self.refetch.clear();
                for id in self.outbox.keys().cloned().collect::<Vec<_>>() {
                    self.queue_resend(&id).await?;
                }
                self.publish();
            }
            "file" => {
                let mut file = m["file"].clone();
                let id = string(&file["id"]).to_owned();
                rewrite_asset_origins(&mut file, &self.origin);
                let previous = self.get(&id).await?;
                file["nextId"] = json!(previous
                    .as_ref()
                    .and_then(|f| f["nextId"].as_u64())
                    .unwrap_or(1)
                    .max(file["nextId"].as_u64().unwrap_or(1)));
                self.workspace("put", json!({"file":file})).await?;
                let fence = self.change_counter.load(AtomicOrdering::Acquire);
                self.snapshot_fence.insert(id.clone(), fence);
                self.remote_fence.insert(id.clone(), fence);
                if let Some(acked) = m["ackedClientSeq"].as_u64() {
                    if let Some(entries) = self.outbox.get_mut(&id) {
                        entries.retain(|e| {
                            !(e["t"] == "patch"
                                && e["clientSeq"].as_u64().is_some_and(|c| c <= acked))
                        });
                        let left = entries.iter().filter(|e| e["t"] == "patch").count();
                        if left == 0 {
                            self.unacked.remove(&id);
                            self.tainted.remove(&id);
                        } else {
                            self.unacked.insert(id.clone(), left);
                        }
                    }
                }
                let pending = self
                    .outbox
                    .get(&id)
                    .into_iter()
                    .flatten()
                    .filter(|e| e["t"] == "patch")
                    .map(|e| e["patch"].clone())
                    .collect();
                self.apply_remote(&id, pending).await?;
                let seq = m["seq"].as_u64().unwrap_or(0);
                self.state.seq.insert(id.clone(), seq);
                self.know(&id);
                self.orders.insert(
                    id.clone(),
                    Orders {
                        floor: seq,
                        pages: seq,
                        children: BTreeMap::new(),
                    },
                );
                self.state.order_catchup.remove(&id);
                self.state.full_fetch.remove(&id);
                self.refetch.remove(&id);
                if let Some(entries) = self.outbox.get_mut(&id) {
                    entries.retain(|e| e["t"] != "create");
                }
                self.save_outbox(&id).await?;
                self.retire_starters().await?;
                self.downloads.remove(&id);
                self.save().await?;
                self.queue_resend(&id).await?;
                self.publish();
            }
            "patch" => {
                let id = string(&m["fileId"]).to_owned();
                if !self.has(&id).await? {
                    return Ok(());
                }
                let seq = m["seq"].as_u64().unwrap_or(0);
                let own = self
                    .config
                    .as_ref()
                    .is_some_and(|c| m["deviceId"] == c.device_id);
                let seen = self.orders.entry(id.clone()).or_default();
                let children: Map<String, Value> = m["patch"]["children"]
                    .as_object()
                    .into_iter()
                    .flatten()
                    .filter(|(id, _)| seq >= seen.children.get(*id).copied().unwrap_or(seen.floor))
                    .map(|(id, order)| (id.clone(), order.clone()))
                    .collect();
                let page_order = m["patch"]["pages"]
                    .get("order")
                    .filter(|_| seq >= seen.pages)
                    .cloned();
                let behind = seq <= self.state.seq.get(&id).copied().unwrap_or(0);
                if behind && !own {
                    return Ok(());
                }
                if !behind && !own {
                    let mut changed = false;
                    for entry in self
                        .outbox
                        .get_mut(&id)
                        .into_iter()
                        .flatten()
                        .filter(|e| e["t"] == "patch" && e["interleaved"] != true)
                    {
                        entry["interleaved"] = json!(true);
                        changed = true;
                    }
                    if changed {
                        self.save_outbox(&id).await?;
                    }
                }
                let patch = if behind {
                    let mut patch = json!({"children":children});
                    if let Some(order) = &page_order {
                        patch["pages"] = json!({"order":order});
                    }
                    patch
                } else {
                    m["patch"].clone()
                };
                if !behind || !children.is_empty() || page_order.is_some() {
                    self.apply_remote(&id, vec![patch]).await?;
                }
                let seen = self.orders.entry(id.clone()).or_default();
                for key in children.keys() {
                    seen.children.insert(key.clone(), seq);
                }
                if page_order.is_some() {
                    seen.pages = seq;
                }
                if own
                    && self
                        .state
                        .order_catchup
                        .get(&id)
                        .is_some_and(|o| seq >= o.through)
                {
                    self.state.order_catchup.remove(&id);
                }
                self.state
                    .seq
                    .entry(id.clone())
                    .and_modify(|s| *s = (*s).max(seq))
                    .or_insert(seq);
                self.know(&id);
                self.save().await?;
            }
            "ack" => {
                let id = string(&m["fileId"]).to_owned();
                let seq = m["seq"].as_u64().unwrap_or(0);
                let client_seq = m["clientSeq"].as_u64().unwrap_or(0);
                let tainted = self.tainted.contains(&id);
                let behind = self.state.seq.get(&id).copied().unwrap_or(0);
                let Some(own) = self.settled(&id, client_seq) else {
                    return Ok(());
                };
                let direct =
                    !tainted && own["interleaved"] != true && seq == behind.saturating_add(1);
                let floor = self.orders.get(&id).map(|o| o.floor).unwrap_or(0);
                if !direct {
                    if seq > behind {
                        self.reapply
                            .entry(id.clone())
                            .or_default()
                            .push(own["patch"].clone());
                    }
                    if seq > floor {
                        self.state
                            .order_catchup
                            .entry(id.clone())
                            .and_modify(|o| {
                                o.from = o.from.min(seq);
                                o.through = o.through.max(seq);
                            })
                            .or_insert(Catchup {
                                from: seq,
                                through: seq,
                            });
                        self.catchup = true;
                    }
                }
                self.state.seq.insert(id.clone(), behind.max(seq));
                self.know(&id);
                self.state_dirty = true;
                self.publish();
                self.settle_soon();
            }
            "reject" => {
                let id = string(&m["fileId"]).to_owned();
                let client_seq = m["clientSeq"].as_u64().unwrap_or(0);
                let Some(mut own) = self
                    .outbox
                    .get(&id)
                    .into_iter()
                    .flatten()
                    .find(|e| e["t"] == "patch" && e["clientSeq"].as_u64() == Some(client_seq))
                    .cloned()
                else {
                    return Ok(());
                };
                let reason = string(&m["reason"]).chars().take(500).collect::<String>();
                own["reason"] = json!(reason);
                own["rejectedAt"] =
                    json!(chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true));
                let directory = self.root.join(".sheet/rejected");
                tokio::fs::create_dir_all(&directory)
                    .await
                    .map_err(|e| e.to_string())?;
                #[cfg(unix)]
                {
                    use std::os::unix::fs::PermissionsExt;
                    tokio::fs::set_permissions(&directory, std::fs::Permissions::from_mode(0o700))
                        .await
                        .map_err(|e| e.to_string())?;
                }
                // Preserve rejected work before removing it from the live outbox.
                append_line(&directory.join(format!("{id}.jsonl")), &own).await?;
                self.settled(&id, client_seq);
                self.rejected += 1;
                self.error = Some(format!(
                    "{} refused by the team server and kept in {}",
                    if self.rejected == 1 {
                        "One change was".into()
                    } else {
                        format!("{} changes were", self.rejected)
                    },
                    directory.display()
                ));
                if self.has(&id).await? {
                    self.refetch.insert(id.clone());
                    self.state.full_fetch.insert(id);
                }
                self.state_dirty = true;
                self.publish();
                self.settle_soon();
            }
            "deleted" => {
                let id = string(&m["fileId"]).to_owned();
                self.downloads.remove(&id);
                self.starters.remove(&id);
                self.deferred.remove(&id);
                if self.has(&id).await? {
                    self.workspace("remove", json!({"fileId":id,"trash":true}))
                        .await?;
                }
                self.discard_outbox(&id).await?;
                self.state.seq.remove(&id);
                self.state.order_catchup.remove(&id);
                self.state.full_fetch.remove(&id);
                self.refetch.remove(&id);
                self.orders.remove(&id);
                self.know(&id);
                self.save().await?;
                self.publish();
            }
            "peer" => {
                let id = string(&m["deviceId"]).to_owned();
                if m["online"] == true {
                    let peer = self.peers.entry(id.clone()).or_insert_with(|| json!({}));
                    for key in ["deviceId", "name", "color", "online"] {
                        peer[key] = m[key].clone();
                    }
                } else {
                    self.peers.remove(&id);
                    let _=self.events.send(SyncEvent::Presence(json!({"deviceId":id,"name":m["name"],"color":m["color"],"fileId":null,"pageId":null,"x":null,"y":null})));
                }
                self.publish();
            }
            "presence" => {
                let id = string(&m["deviceId"]).to_owned();
                let changed = self
                    .peers
                    .get(&id)
                    .is_none_or(|p| p["fileId"] != m["fileId"] || p["pageId"] != m["pageId"]);
                self.peers.insert(id,json!({"deviceId":m["deviceId"],"name":m["name"],"color":m["color"],"online":true,"fileId":m["fileId"],"pageId":m["pageId"]}));
                if changed {
                    self.publish();
                }
                let mut presence = m;
                presence.as_object_mut().unwrap().remove("t");
                let _ = self.events.send(SyncEvent::Presence(presence));
            }
            _ => {}
        }
        Ok(())
    }
}

fn entry_file_id(entry: &Value) -> &str {
    if entry["t"] == "create" {
        string(&entry["file"]["id"])
    } else {
        string(&entry["fileId"])
    }
}

fn asset_references(value: &Value) -> BTreeSet<(String, String)> {
    fn visit(value: &Value, refs: &mut BTreeSet<(String, String)>) {
        match value {
            Value::String(text) => {
                for part in text.split("/file-assets/").skip(1) {
                    let Some((id, tail)) = part.split_once('/') else {
                        continue;
                    };
                    let name = tail
                        .bytes()
                        .take_while(|b| b.is_ascii_alphanumeric() || *b == b'.')
                        .count();
                    let name = &tail[..name];
                    if valid_id(id) && valid_asset(name) {
                        refs.insert((id.into(), name.into()));
                    }
                }
            }
            Value::Array(list) => {
                for v in list {
                    visit(v, refs);
                }
            }
            Value::Object(map) => {
                for v in map.values() {
                    visit(v, refs);
                }
            }
            _ => {}
        }
    }
    let mut refs = BTreeSet::new();
    visit(value, &mut refs);
    refs
}
async fn transport(
    config: CloudConfig,
    generation: u64,
    events: mpsc::UnboundedSender<Network>,
    mut outgoing: mpsc::Receiver<Value>,
    heartbeat: Duration,
) -> Result<(), String> {
    let mut url = Url::parse(&config.server)
        .map_err(|_| "Invalid team server")?
        .join("/sync")
        .map_err(|_| "Invalid team server")?;
    url.set_scheme(if config.server.starts_with("https:") {
        "wss"
    } else {
        "ws"
    })
    .map_err(|_| "Invalid team server")?;
    let mut request = url
        .as_str()
        .into_client_request()
        .map_err(|_| "Invalid team server")?;
    request.headers_mut().insert(
        "Authorization",
        format!("Bearer {}", config.bearer())
            .parse()
            .map_err(|_| "Invalid team key")?,
    );
    if !config.team_id.is_empty() {
        request.headers_mut().insert(
            "X-Sheet-Team",
            config
                .team_id
                .parse()
                .map_err(|_| "Invalid team ID")?,
        );
    }
    let limits = WebSocketConfig::default()
        .max_message_size(Some(MAX_MESSAGE))
        .max_frame_size(Some(MAX_MESSAGE));
    let (mut socket, _) = timeout(
        Duration::from_secs(10),
        connect_async_with_config(request, Some(limits), false),
    )
    .await
    .map_err(|_| "Cloud connection timed out")?
    .map_err(|error| match error {
        tokio_tungstenite::tungstenite::Error::Http(response)
            if response.status().as_u16() == 401 =>
        {
            "Incorrect team key".to_owned()
        }
        _ => "Cloud unreachable".to_owned(),
    })?;
    socket.send(Message::Text(json!({"t":"hello","deviceId":config.device_id,"site":config.site,"name":config.name,"color":config.color,"app":"Sheet"}).to_string().into())).await.map_err(|_|"Cloud connection closed")?;
    let (mut writer, mut reader) = socket.split();
    let last_seen = Arc::new(Mutex::new(Instant::now()));
    let reader_seen = last_seen.clone();
    let (control, mut controls) = mpsc::channel(32);
    let read = async move {
        while let Some(message) = reader.next().await {
            let message = message.map_err(|_| "Cloud connection interrupted".to_owned())?;
            *reader_seen.lock().unwrap_or_else(|e| e.into_inner()) = Instant::now();
            let bytes = match message {
                Message::Text(text) => text.as_bytes().to_vec(),
                Message::Binary(bytes) => bytes.to_vec(),
                Message::Ping(bytes) => {
                    control
                        .send(Message::Pong(bytes))
                        .await
                        .map_err(|_| "Cloud connection closed")?;
                    continue;
                }
                Message::Pong(_) => continue,
                Message::Close(_) => return Ok::<(), String>(()),
                Message::Frame(_) => continue,
            };
            let value: Value =
                serde_json::from_slice(&bytes).map_err(|_| "The team server sent invalid JSON")?;
            if !valid_server_message(&value) {
                return Err("The team server sent an invalid sync message".into());
            }
            events
                .send(Network::Message(generation, value))
                .map_err(|_| "Team sync stopped")?;
        }
        Ok::<(), String>(())
    };
    let write = async move {
        let mut pulse = tokio::time::interval(heartbeat);
        pulse.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        pulse.tick().await;
        loop {
            let message = tokio::select! {
                biased;
                control=controls.recv()=>match control {Some(message)=>message,None=>return Ok(())},
                _=pulse.tick()=>{if last_seen.lock().unwrap_or_else(|e|e.into_inner()).elapsed()>heartbeat*3{return Err("Cloud connection timed out".into());}Message::Ping(Vec::new().into())},
                message=outgoing.recv()=>match message {Some(value)=>{let text=value.to_string();if text.len()>MAX_MESSAGE{return Err("Sync message is too large".to_owned());}Message::Text(text.into())},None=>return Ok::<(),String>(())}
            };
            timeout(Duration::from_secs(15), writer.send(message))
                .await
                .map_err(|_| "Cloud connection stalled")?
                .map_err(|_| "Cloud connection closed")?;
        }
    };
    tokio::select! {result=read=>result,result=write=>result}
}

#[cfg(test)]
mod tests {
    use super::*;
    fn fixture(id: &str) -> Value {
        json!({"id":id,"name":"Design","revision":0,"nextId":1,"activePageId":"page","selection":[],"pages":[{"id":"page","name":"Page","children":[]}],"comments":[],"tokens":[]})
    }
    fn config() -> Value {
        json!({"server":"http://127.0.0.1:7101","teamKey":"k".repeat(48),"deviceId":"d_a","site":"a","name":"A","color":"#F24822"})
    }
    struct Harness {
        dir: tempfile::TempDir,
        actor: Actor,
        files: Arc<Mutex<BTreeMap<String, Value>>>,
        sent: mpsc::Receiver<Value>,
        requests: Arc<Mutex<Vec<(&'static str, Value)>>>,
        consumer: JoinHandle<()>,
    }
    impl Drop for Harness {
        fn drop(&mut self) {
            self.actor.disconnect();
            self.consumer.abort();
        }
    }
    async fn harness() -> Harness {
        let dir = tempfile::tempdir().unwrap();
        atomic(
            &dir.path().join(".sheet/cloud.json"),
            &serde_json::to_vec(&config()).unwrap(),
        )
        .await
        .unwrap();
        let (events, mut received) = mpsc::unbounded_channel();
        let (network, _) = mpsc::unbounded_channel();
        let mut actor = Actor::load(
            dir.path().into(),
            "http://127.0.0.1:4317".into(),
            events,
            network,
        )
        .await
        .unwrap();
        let files = Arc::new(Mutex::new(BTreeMap::from([(
            "file".into(),
            fixture("file"),
        )])));
        let consumer_files = files.clone();
        let requests = Arc::new(Mutex::new(Vec::new()));
        let consumer_requests = requests.clone();
        let root = dir.path().to_owned();
        let consumer = tokio::spawn(async move {
            while let Some(event) = received.recv().await {
                if let SyncEvent::Workspace { op, args, reply } = event {
                    consumer_requests.lock().unwrap().push((op, args.clone()));
                    let result = async {
                        let id = string(&args["fileId"]);
                        match op {
                            "list" => Ok(json!(consumer_files
                                .lock()
                                .unwrap()
                                .values()
                                .collect::<Vec<_>>())),
                            "has" => Ok(json!(consumer_files.lock().unwrap().contains_key(id))),
                            "get" => Ok(consumer_files
                                .lock()
                                .unwrap()
                                .get(id)
                                .cloned()
                                .unwrap_or(Value::Null)),
                            "put" => {
                                let file = args["file"].clone();
                                let id = string(&file["id"]).to_owned();
                                atomic(
                                    &root.join("Designs").join(format!("{id}.json")),
                                    &serde_json::to_vec(&file).unwrap(),
                                )
                                .await?;
                                consumer_files.lock().unwrap().insert(id, file);
                                Ok(json!(true))
                            }
                            "apply" => {
                                let mut file = consumer_files
                                    .lock()
                                    .unwrap()
                                    .get(id)
                                    .cloned()
                                    .ok_or("Missing file")?;
                                for patch in array(&args["patches"]) {
                                    apply_patch(&mut file, patch, args["origin"].as_str())?;
                                }
                                atomic(
                                    &root.join("Designs").join(format!("{id}.json")),
                                    &serde_json::to_vec(&file).unwrap(),
                                )
                                .await?;
                                consumer_files.lock().unwrap().insert(id.into(), file);
                                Ok(json!(true))
                            }
                            "remove" => {
                                let mut files = consumer_files.lock().unwrap();
                                if args.get("expectedRevision").is_some_and(|revision| {
                                    files.get(id).is_some_and(|f| f["revision"] != *revision)
                                }) {
                                    return Ok(json!(false));
                                }
                                files.remove(id);
                                Ok(json!(true))
                            }
                            "ensure_open" => Ok(json!(true)),
                            _ => Err("Unknown workspace request".into()),
                        }
                    }
                    .await;
                    let _ = reply.send(result);
                }
            }
        });
        let (outgoing, sent) = mpsc::channel(4096);
        actor.outgoing = Some(outgoing);
        actor.ready = true;
        actor.status = "online";
        Harness {
            dir,
            actor,
            files,
            sent,
            requests,
            consumer,
        }
    }
    async fn welcome(h: &mut Harness, files: Value, deleted: Value) {
        h.actor
            .receive(json!({"t":"welcome","files":files,"deleted":deleted,"peers":[]}))
            .await
            .unwrap();
        // The actor sends its backlog in batches from its tick; run them all here.
        h.actor.replay_batch(usize::MAX).await.unwrap();
    }
    async fn edit(h: &mut Harness, patch: Value) {
        let file = {
            let mut files = h.files.lock().unwrap();
            let file = files.get_mut("file").unwrap();
            apply_patch(file, &patch, None).unwrap();
            file["revision"] = json!(file["revision"].as_u64().unwrap_or(0) + 1);
            file.clone()
        };
        h.actor
            .change(json!({"fileId":"file","op":"edit","source":"ui","patch":patch,"file":file}))
            .await
            .unwrap();
    }
    fn drain(receiver: &mut mpsc::Receiver<Value>) -> Vec<Value> {
        let mut messages = Vec::new();
        while let Ok(message) = receiver.try_recv() {
            messages.push(message);
        }
        messages
    }

    #[test]
    fn protocol_guards_paths_prototypes_and_shapes() {
        for bad in [
            "../file",
            "a/b",
            "a.b",
            "__proto__",
            "prototype",
            "constructor",
            "",
        ] {
            assert!(!valid_id(bad));
        }
        assert!(valid_id("f_a-2"));
        assert!(valid_asset(&format!("{}.woff2", "a".repeat(24))));
        assert!(!valid_asset(&format!("{}.html", "a".repeat(24))));
        assert!(valid_file(&fixture("file")));
        let mut duplicate = fixture("file");
        duplicate["pages"][0]["children"] = json!([{"id":"page","type":"text","styles":{}}]);
        assert!(!valid_file(&duplicate));
        assert!(!valid_message(
            &json!({"t":"patch","fileId":"file","clientSeq":1,"patch":{"file":{"__proto__":{}}}})
        ));
        assert!(!valid_patch(&json!({"file":{"id":"other"}})));
        assert!(valid_presence(&json!({"fileId":null})));
        assert!(valid_presence(
            &json!({"fileId":"file","pageId":"page","x":1.5,"y":null})
        ));
        assert!(!valid_presence(
            &json!({"fileId":"file","pageId":"page","x":"1","y":0})
        ));
        assert!(!valid_message(
            &json!({"t":"patch","fileId":"file","clientSeq":MAX_SAFE_INTEGER+1,"patch":{}})
        ));
        for bad in [
            "http://example.com",
            "https://u:p@example.com",
            "https://example.com/path",
            "https://example.com/?secret=x",
        ] {
            assert!(validate_server(bad).is_err());
        }
        assert_eq!(
            validate_server("http://[::1]:7101").unwrap(),
            "http://[::1]:7101"
        );
    }
    #[test]
    fn rewrites_asset_urls_in_css_and_collects_immutable_references() {
        let name = format!("{}.png", "a".repeat(24));
        let mut value = json!({"style":format!("url(http://127.0.0.1:9999/file-assets/file/{name}) url(http://localhost:4318/file-assets/file/{name})"),"other":"https://example.com/file-assets/file/not-an-asset"});
        rewrite_asset_origins(&mut value, "http://127.0.0.1:4317/");
        assert_eq!(
            value["style"]
                .as_str()
                .unwrap()
                .matches("http://127.0.0.1:4317/file-assets/")
                .count(),
            2
        );
        assert_eq!(
            asset_references(&value),
            BTreeSet::from([("file".into(), name)])
        );
    }
    #[tokio::test]
    async fn clean_acks_skip_reapply_but_gaps_catch_up_once_per_burst() {
        let mut h = harness().await;
        welcome(&mut h, json!([{"id":"file","seq":0}]), json!([])).await;
        drain(&mut h.sent);
        for n in 1..=20 {
            edit(&mut h, json!({"file":{"name":format!("Edit {n}")}})).await;
            h.actor
                .receive(json!({"t":"ack","fileId":"file","clientSeq":n,"seq":n}))
                .await
                .unwrap();
        }
        h.actor.settle().await.unwrap();
        assert_eq!(h.actor.team()["pending"], 0);
        assert!(h.actor.state.order_catchup.is_empty());
        assert!(!h
            .requests
            .lock()
            .unwrap()
            .iter()
            .any(|(op, _)| *op == "apply"));
        assert!(!drain(&mut h.sent).iter().any(|m| m["t"] == "subscribe"));
        for n in 21..=80 {
            edit(&mut h, json!({"file":{"name":format!("Edit {n}")}})).await;
        }
        h.requests.lock().unwrap().clear();
        drain(&mut h.sent);
        h.actor.tainted.insert("file".into());
        for n in 21..=80 {
            h.actor
                .receive(json!({"t":"ack","fileId":"file","clientSeq":n,"seq":n+1}))
                .await
                .unwrap();
        }
        h.actor.settle().await.unwrap();
        let apply_count = h
            .requests
            .lock()
            .unwrap()
            .iter()
            .filter(|(op, _)| *op == "apply")
            .count();
        assert_eq!(apply_count, 1);
        let messages = drain(&mut h.sent);
        let subscriptions: Vec<_> = messages.iter().filter(|m| m["t"] == "subscribe").collect();
        assert_eq!(subscriptions.len(), 1);
        assert_eq!(subscriptions[0]["files"][0]["seq"], 21);
        assert_eq!(h.files.lock().unwrap()["file"]["name"], "Edit 80");
    }
    #[tokio::test]
    async fn interleaved_insert_uses_cloud_order_without_reverting_newer_fields() {
        let mut h = harness().await;
        welcome(&mut h, json!([{"id":"file","seq":0}]), json!([])).await;
        let insert = |id: &str| json!({"nodes":{"upsert":{id:{"parent":"page","type":"rectangle","name":id,"styles":{}}}},"children":{"page":[id]}});
        edit(&mut h, insert("right")).await;
        h.actor.receive(json!({"t":"patch","fileId":"file","seq":1,"deviceId":"d_b","patch":insert("left")})).await.unwrap();
        assert_eq!(h.actor.outbox["file"][0]["interleaved"], true);
        h.actor
            .receive(json!({"t":"ack","fileId":"file","clientSeq":1,"seq":2}))
            .await
            .unwrap();
        h.actor.settle().await.unwrap();
        h.actor.receive(json!({"t":"patch","fileId":"file","seq":3,"deviceId":"d_b","patch":{"file":{"name":"Newer title"}}})).await.unwrap();
        let mut canonical = insert("right");
        canonical["children"]["page"] = json!(["left", "right"]);
        canonical["file"] = json!({"name":"Old title"});
        h.actor
            .receive(
                json!({"t":"patch","fileId":"file","seq":2,"deviceId":"d_a","patch":canonical}),
            )
            .await
            .unwrap();
        let files = h.files.lock().unwrap();
        let file = &files["file"];
        assert_eq!(
            array(&file["pages"][0]["children"])
                .iter()
                .map(|n| string(&n["id"]))
                .collect::<Vec<_>>(),
            ["left", "right"]
        );
        assert_eq!(file["name"], "Newer title");
        assert!(h.actor.state.order_catchup.is_empty());
    }
    #[tokio::test]
    async fn disk_failure_keeps_pending_edits_and_stop_is_retryable() {
        let mut h = harness().await;
        let outbox = h.dir.path().join(".sheet/outbox");
        let saved = h.dir.path().join(".sheet/outbox-saved");
        tokio::fs::rename(&outbox, &saved).await.unwrap();
        tokio::fs::write(&outbox, b"blocked directory")
            .await
            .unwrap();
        for n in 1..=2 {
            assert!(h.actor.change(json!({"fileId":"file","op":"rename_file","source":"ui","patch":{"file":{"name":format!("Edit {n}")}}})).await.is_err());
        }
        assert_eq!(h.actor.team()["pending"], 2);
        assert!(h
            .actor
            .command("stop", json!({}))
            .await
            .unwrap_err()
            .contains("could not be saved for team sync"));
        assert_eq!(h.actor.outbox["file"].len(), 2);
        tokio::fs::remove_file(&outbox).await.unwrap();
        tokio::fs::rename(saved, &outbox).await.unwrap();
        h.actor.command("stop", json!({})).await.unwrap();
        let text = tokio::fs::read_to_string(outbox.join("file.jsonl"))
            .await
            .unwrap();
        let entries: Vec<Value> = text
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect();
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0]["clientSeq"], 1);
        assert_eq!(entries[1]["clientSeq"], 2);
        let state: Value = serde_json::from_slice(
            &tokio::fs::read(h.dir.path().join(".sheet/sync.json"))
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(state["clientSeq"], 2);
    }
    #[tokio::test]
    async fn recovery_repairs_only_an_interrupted_final_line() {
        let h = harness().await;
        let path = h.dir.path().join(".sheet/outbox/file.jsonl");
        let entry =
            json!({"t":"patch","fileId":"file","clientSeq":42,"patch":{"file":{"name":"Kept"}}});
        tokio::fs::write(&path, format!("{entry}\n{{\"t\":"))
            .await
            .unwrap();
        let (events, _) = mpsc::unbounded_channel();
        let (network, _) = mpsc::unbounded_channel();
        let recovered = Actor::load(
            h.dir.path().into(),
            "http://127.0.0.1:4317".into(),
            events,
            network,
        )
        .await
        .unwrap();
        assert_eq!(recovered.state.client_seq, 42);
        assert_eq!(recovered.outbox["file"].len(), 1);
        assert!(recovered.tainted.contains("file"));
        assert_eq!(
            tokio::fs::read_to_string(&path).await.unwrap(),
            format!("{entry}\n")
        );
        tokio::fs::write(&path, format!("broken\n{entry}\n"))
            .await
            .unwrap();
        let (events, _) = mpsc::unbounded_channel();
        let (network, _) = mpsc::unbounded_channel();
        assert!(Actor::load(
            h.dir.path().into(),
            "http://127.0.0.1:4317".into(),
            events,
            network
        )
        .await
        .is_err());
    }
    #[tokio::test]
    async fn starter_download_and_first_edit_are_safe() {
        let mut h = harness().await;
        welcome(&mut h, json!([{"id":"remote","seq":0}]), json!([])).await;
        assert_eq!(h.actor.team()["downloading"], json!({"done":0,"total":1}));
        assert!(!drain(&mut h.sent).iter().any(|m| m["t"] == "create"));
        edit(&mut h, json!({"file":{"name":"Keep my work"}})).await;
        let sent = drain(&mut h.sent);
        assert_eq!(sent.iter().filter(|m| m["t"] == "create").count(), 1);
        assert!(!sent.iter().any(|m| m["t"] == "patch"));
        h.actor
            .receive(json!({"t":"file","file":fixture("remote"),"seq":0}))
            .await
            .unwrap();
        assert!(h.files.lock().unwrap().contains_key("file"));
        assert!(h.actor.team()["downloading"].is_null());
        let mut h = harness().await;
        welcome(&mut h, json!([{"id":"remote","seq":0}]), json!([])).await;
        h.actor
            .receive(json!({"t":"file","file":fixture("remote"),"seq":0}))
            .await
            .unwrap();
        assert!(!h.files.lock().unwrap().contains_key("file"));
        assert!(h.files.lock().unwrap().contains_key("remote"));
    }
    #[tokio::test]
    async fn missing_cloud_file_restores_before_patches_and_tombstones_win() {
        let mut h = harness().await;
        h.actor.state.known = vec!["file".into(), "removed".into()];
        h.actor.state.seq.insert("file".into(), 40);
        h.files
            .lock()
            .unwrap()
            .insert("removed".into(), fixture("removed"));
        edit(&mut h, json!({"file":{"name":"Pending"}})).await;
        drain(&mut h.sent);
        welcome(&mut h, json!([]), json!(["removed"])).await;
        assert!(!h.files.lock().unwrap().contains_key("removed"));
        let messages = drain(&mut h.sent);
        let create = messages.iter().position(|m| m["t"] == "create").unwrap();
        let patch = messages.iter().position(|m| m["t"] == "patch").unwrap();
        assert!(create < patch);
        assert_eq!(messages[create]["file"]["name"], "Pending");
        assert!(!h.actor.state.seq.contains_key("file"));
    }
    #[tokio::test]
    async fn a_missing_asset_is_reported_without_blocking_sync() {
        let mut h = harness().await;
        let name = format!("{}.woff2", "a".repeat(24));
        let value = json!({"styles":{"font":format!("url(http://127.0.0.1:4317/file-assets/file/{name})")}});
        h.actor.upload(&value).await.unwrap();
        assert!(h.actor.asset_warnings.contains(&name));
        assert_eq!(h.actor.team()["missingAssets"], json!([name]));
    }
    #[tokio::test]
    async fn rejected_edit_is_retained_before_outbox_removal_and_refetch_survives_restart() {
        let mut h = harness().await;
        welcome(&mut h, json!([{"id":"file","seq":0}]), json!([])).await;
        edit(&mut h, json!({"file":{"name":"Refused"}})).await;
        edit(&mut h, json!({"file":{"name":"Accepted"}})).await;
        drain(&mut h.sent);
        h.actor.receive(json!({"t":"reject","fileId":"file","clientSeq":1,"seq":0,"reason":"Patch would invalidate file"})).await.unwrap();
        h.actor
            .receive(json!({"t":"ack","fileId":"file","clientSeq":2,"seq":1}))
            .await
            .unwrap();
        h.actor.settle().await.unwrap();
        assert_eq!(h.actor.team()["pending"], 0);
        assert_eq!(h.actor.team()["rejected"], 1);
        let kept = tokio::fs::read_to_string(h.dir.path().join(".sheet/rejected/file.jsonl"))
            .await
            .unwrap();
        let entry: Value = serde_json::from_str(kept.trim()).unwrap();
        assert_eq!(entry["patch"]["file"]["name"], "Refused");
        assert!(
            drain(&mut h.sent)
                .iter()
                .any(|m| m["t"] == "subscribe"
                    && array(&m["files"]).iter().any(|f| f["full"] == true))
        );
        let (events, _) = mpsc::unbounded_channel();
        let (network, _) = mpsc::unbounded_channel();
        let restarted = Actor::load(
            h.dir.path().into(),
            "http://127.0.0.1:4317".into(),
            events,
            network,
        )
        .await
        .unwrap();
        assert_eq!(restarted.subscription(["file".into()])[0]["full"], true);
    }
    #[tokio::test]
    async fn real_websocket_uses_authentication_hello_and_presence() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let (received_tx, received) = oneshot::channel();
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut socket = tokio_tungstenite::accept_hdr_async(
                stream,
                |request: &tokio_tungstenite::tungstenite::handshake::server::Request, response| {
                    assert_eq!(request.uri().path(), "/sync");
                    assert_eq!(
                        request.headers()["authorization"],
                        format!("Bearer {}", "k".repeat(48))
                    );
                    Ok(response)
                },
            )
            .await
            .unwrap();
            let hello = socket.next().await.unwrap().unwrap();
            let hello: Value = serde_json::from_slice(&hello.into_data()).unwrap();
            assert_eq!(hello["t"], "hello");
            assert_eq!(hello["deviceId"], "d_a");
            socket
                .send(Message::Text(
                    json!({"t":"welcome","files":[],"deleted":[],"peers":[]})
                        .to_string()
                        .into(),
                ))
                .await
                .unwrap();
            loop {
                match socket.next().await.unwrap().unwrap() {
                    Message::Text(text) => {
                        let _ = received_tx.send(serde_json::from_str::<Value>(&text).unwrap());
                        break;
                    }
                    Message::Ping(bytes) => socket.send(Message::Pong(bytes)).await.unwrap(),
                    _ => {}
                }
            }
        });
        let mut cfg: CloudConfig = serde_json::from_value(config()).unwrap();
        cfg.server = format!("http://{address}");
        let (events, mut incoming) = mpsc::unbounded_channel();
        let (send, outgoing) = mpsc::channel(8);
        let transport = tokio::spawn(transport(
            cfg,
            1,
            events,
            outgoing,
            Duration::from_millis(30),
        ));
        let event = timeout(Duration::from_secs(5), incoming.recv())
            .await
            .unwrap()
            .unwrap();
        assert!(matches!(event,Network::Message(1,ref m) if m["t"]=="welcome"));
        send.send(json!({"t":"presence","fileId":"file","pageId":"page","x":1,"y":2}))
            .await
            .unwrap();
        let presence = timeout(Duration::from_secs(5), received)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(presence["t"], "presence");
        server.await.unwrap();
        transport.abort();
    }
    #[tokio::test]
    async fn edit_queued_during_snapshot_is_reapplied_and_requests_canonical_order() {
        let mut h = harness().await;
        welcome(&mut h, json!([{"id":"file","seq":0}]), json!([])).await;
        let patch = json!({"file":{"name":"Queued while snapshot saves"}});
        let mut captured = fixture("file");
        apply_patch(&mut captured, &patch, None).unwrap();
        captured["revision"] = json!(1);
        h.files
            .lock()
            .unwrap()
            .insert("file".into(), captured.clone());
        h.actor.change_counter.store(1, AtomicOrdering::Release);
        // The workspace edit event exists, but the actor is still awaiting put.
        h.actor
            .receive(json!({"t":"file","file":fixture("file"),"seq":0}))
            .await
            .unwrap();
        assert_eq!(h.files.lock().unwrap()["file"]["name"], "Design");
        h.actor.change(json!({"fileId":"file","op":"rename_file","source":"ui","patch":patch,"file":captured,"_syncOrder":1})).await.unwrap();
        assert_eq!(
            h.files.lock().unwrap()["file"]["name"],
            "Queued while snapshot saves"
        );
        assert_eq!(h.actor.outbox["file"][0]["interleaved"], true);
        h.actor
            .receive(json!({"t":"ack","fileId":"file","clientSeq":1,"seq":1}))
            .await
            .unwrap();
        h.actor.settle().await.unwrap();
        assert!(drain(&mut h.sent)
            .iter()
            .any(|m| m["t"] == "subscribe" && m["files"][0]["seq"] == 0));
    }
    #[tokio::test]
    async fn state_save_failure_retains_an_already_durable_outbox() {
        let mut h = harness().await;
        let state_path = h.dir.path().join(".sheet/sync.json");
        let saved = h.dir.path().join(".sheet/sync-saved.json");
        tokio::fs::rename(&state_path, &saved).await.unwrap();
        tokio::fs::create_dir(&state_path).await.unwrap();
        assert!(h.actor.change(json!({"fileId":"file","op":"rename_file","source":"ui","patch":{"file":{"name":"Durable"}}})).await.is_err());
        assert!(h.actor.state_dirty);
        assert!(h.actor.dirty.is_empty());
        assert!(h.actor.command("stop", json!({})).await.is_err());
        tokio::fs::remove_dir(&state_path).await.unwrap();
        tokio::fs::rename(saved, &state_path).await.unwrap();
        h.actor.command("stop", json!({})).await.unwrap();
        let outbox = tokio::fs::read_to_string(h.dir.path().join(".sheet/outbox/file.jsonl"))
            .await
            .unwrap();
        assert_eq!(outbox.lines().count(), 1);
        let state: Value =
            serde_json::from_slice(&tokio::fs::read(state_path).await.unwrap()).unwrap();
        assert_eq!(state["clientSeq"], 1);
    }
    #[tokio::test]
    async fn invalid_credentials_do_not_replace_a_working_team_configuration() {
        use axum::{http::StatusCode, routing::get, Router};
        let app = Router::new().route(
            "/assets/probe/{name}",
            get(|| async { StatusCode::UNAUTHORIZED }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        let mut h = harness().await;
        let before = tokio::fs::read(h.dir.path().join(".sheet/cloud.json"))
            .await
            .unwrap();
        let result=h.actor.command("configure",json!({"server":format!("http://{address}"),"teamKey":"new".repeat(16),"name":"New","color":"#0D99FF"})).await;
        assert_eq!(result.unwrap_err(), "Incorrect team key");
        assert_eq!(
            h.actor.config.as_ref().unwrap().server,
            "http://127.0.0.1:7101"
        );
        assert_eq!(
            tokio::fs::read(h.dir.path().join(".sheet/cloud.json"))
                .await
                .unwrap(),
            before
        );
        assert!(!h.actor.team().to_string().contains("teamKey"));
        server.abort();
    }
    #[tokio::test]
    async fn silent_websocket_times_out_while_pongs_keep_it_alive() {
        for answers in [false, true] {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let address = listener.local_addr().unwrap();
            let server = tokio::spawn(async move {
                let (stream, _) = listener.accept().await.unwrap();
                let mut socket = tokio_tungstenite::accept_async(stream).await.unwrap();
                socket.next().await.unwrap().unwrap();
                socket
                    .send(Message::Text(
                        json!({"t":"welcome","files":[],"deleted":[],"peers":[]})
                            .to_string()
                            .into(),
                    ))
                    .await
                    .unwrap();
                if !answers {
                    std::future::pending::<()>().await;
                }
                while let Some(Ok(message)) = socket.next().await {
                    if let Message::Ping(bytes) = message {
                        if socket.send(Message::Pong(bytes)).await.is_err() {
                            break;
                        }
                    }
                }
            });
            let mut cfg: CloudConfig = serde_json::from_value(config()).unwrap();
            cfg.server = format!("http://{address}");
            let (events, mut incoming) = mpsc::unbounded_channel();
            let (_send, outgoing) = mpsc::channel(8);
            let transport = tokio::spawn(transport(
                cfg,
                1,
                events,
                outgoing,
                Duration::from_millis(30),
            ));
            timeout(Duration::from_secs(5), incoming.recv())
                .await
                .unwrap()
                .unwrap();
            if answers {
                tokio::time::sleep(Duration::from_millis(200)).await;
                assert!(!transport.is_finished());
                transport.abort();
            } else {
                assert_eq!(
                    timeout(Duration::from_secs(5), transport)
                        .await
                        .unwrap()
                        .unwrap()
                        .unwrap_err(),
                    "Cloud connection timed out"
                );
            }
            server.abort();
        }
    }
    #[tokio::test]
    async fn snapshot_with_acked_client_seq_prunes_outbox_and_welcome_drops_obsolete_create() {
        let mut h = harness().await;
        h.actor.outbox.insert(
            "file".into(),
            vec![
                json!({"t":"create","file":fixture("file")}),
                json!({"t":"patch","fileId":"file","clientSeq":1,"patch":{"file":{"name":"One"}}}),
                json!({"t":"patch","fileId":"file","clientSeq":2,"patch":{"file":{"name":"Two"}}}),
                json!({"t":"patch","fileId":"file","clientSeq":3,"patch":{"file":{"name":"Three"}}}),
            ],
        );
        h.actor.unacked.insert("file".into(), 3);
        h.actor.tainted.insert("file".into());
        // Cloud already has "file", so welcome strips the obsolete create entry.
        welcome(&mut h, json!([{"id":"file","seq":10}]), json!([])).await;
        let sent = drain(&mut h.sent);
        assert!(!sent.iter().any(|m| m["t"] == "create"));
        assert_eq!(sent.iter().filter(|m| m["t"] == "patch").count(), 3);

        // Snapshot reports server already accepted through clientSeq 2: only clientSeq 3 remains.
        let mut snap = fixture("file");
        snap["name"] = json!("Server Two");
        h.actor
            .receive(json!({"t":"file","file":snap,"seq":10,"ackedClientSeq":2}))
            .await
            .unwrap();
        assert_eq!(h.actor.team()["pending"], 1);
        assert_eq!(h.files.lock().unwrap()["file"]["name"], "Three");
        assert_eq!(h.actor.replay.len(), 1);
        assert_eq!(h.actor.replay[0]["clientSeq"], 3);

        // A duplicate ack at seq <= snapshot floor does not trigger order_catchup.
        h.actor
            .receive(json!({"t":"ack","fileId":"file","clientSeq":3,"seq":10}))
            .await
            .unwrap();
        assert!(h.actor.state.order_catchup.is_empty());
        assert_eq!(h.actor.team()["pending"], 0);
    }
    #[tokio::test]
    async fn transport_answers_pings_even_when_actor_is_not_draining_messages() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let (ponged_tx, ponged) = oneshot::channel();
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut socket = tokio_tungstenite::accept_async(stream).await.unwrap();
            socket.next().await.unwrap().unwrap();
            socket
                .send(Message::Text(
                    json!({"t":"welcome","files":[],"deleted":[],"peers":[]})
                        .to_string()
                        .into(),
                ))
                .await
                .unwrap();
            // Flood more than the old bounded channel (32) without the receiver draining it.
            for i in 0..64 {
                socket
                    .send(Message::Text(
                        json!({"t":"peer","deviceId":format!("p_{i}"),"name":"P","color":"#112233","online":true})
                            .to_string()
                            .into(),
                    ))
                    .await
                    .unwrap();
            }
            socket.send(Message::Ping(b"alive".to_vec().into())).await.unwrap();
            while let Some(Ok(message)) = socket.next().await {
                if let Message::Pong(bytes) = message {
                    if bytes.as_ref() == b"alive" {
                        let _ = ponged_tx.send(());
                        break;
                    }
                }
            }
        });
        let mut cfg: CloudConfig = serde_json::from_value(config()).unwrap();
        cfg.server = format!("http://{address}");
        let (events, _incoming_not_drained) = mpsc::unbounded_channel();
        let (_send, outgoing) = mpsc::channel(8);
        let transport = tokio::spawn(transport(
            cfg,
            1,
            events,
            outgoing,
            Duration::from_secs(15),
        ));
        timeout(Duration::from_secs(5), ponged)
            .await
            .expect("pong arrived despite undrained incoming queue")
            .unwrap();
        transport.abort();
        server.abort();
    }
}
