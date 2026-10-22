//! GitHub releases, with private credentials and verified on-disk downloads.
use futures_util::StreamExt;
use reqwest::{header, Client, Response};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    cmp::Ordering,
    path::{Path, PathBuf},
    process::Stdio,
    sync::Arc,
    time::Duration,
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    sync::Mutex,
    time::{timeout, Instant},
};
use url::Url;

const API: &str = "https://api.github.com";
const API_VERSION: &str = "2026-03-10";
const MAX_JSON: usize = 8 * 1024 * 1024;
const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct UpdateError {
    pub code: String,
    pub message: String,
    pub status: u16,
}
impl UpdateError {
    fn new(code: &str, message: impl Into<String>, status: u16) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
            status,
        }
    }
    fn invalid(message: &str) -> Self {
        Self::new("INVALID_DOWNLOAD", message, 502)
    }
}
impl std::fmt::Display for UpdateError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}
impl std::error::Error for UpdateError {}

#[derive(Clone, Debug)]
pub struct Options {
    pub version: String,
    pub repository: Value,
    pub platform: String,
    pub arch: String,
    pub cache: Duration,
    pub request_timeout: Duration,
    pub download_timeout: Duration,
}
impl Options {
    pub fn new(version: impl Into<String>) -> Self {
        Self {
            version: version.into(),
            repository: Value::String(
                std::env::var("SHEET_UPDATE_REPOSITORY")
                    .unwrap_or_else(|_| "aryanjsingh/sheet".into()),
            ),
            platform: match std::env::consts::OS {
                "macos" => "darwin",
                "windows" => "win32",
                other => other,
            }
            .into(),
            arch: match std::env::consts::ARCH {
                "aarch64" => "arm64",
                "x86_64" => "x64",
                other => other,
            }
            .into(),
            cache: Duration::from_secs(300),
            request_timeout: Duration::from_secs(15),
            download_timeout: Duration::from_secs(1800),
        }
    }
}

#[derive(Clone, Debug)]
struct Version {
    version: String,
    numbers: [String; 3],
    pre: Vec<String>,
}
fn identifiers(value: &str) -> bool {
    !value.is_empty()
        && value
            .split('.')
            .all(|v| !v.is_empty() && v.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-'))
}
fn numeric(value: &str) -> bool {
    !value.is_empty() && value.bytes().all(|b| b.is_ascii_digit())
}
fn parse_version(value: &str) -> Option<Version> {
    let value = value.strip_prefix('v').unwrap_or(value);
    let (without_build, build) = value
        .split_once('+')
        .map_or((value, None), |(v, b)| (v, Some(b)));
    if build.is_some_and(|b| !identifiers(b)) {
        return None;
    }
    let (base, pre) = without_build
        .split_once('-')
        .map_or((without_build, None), |(v, p)| (v, Some(p)));
    if pre.is_some_and(|p| !identifiers(p)) {
        return None;
    }
    let numbers: Vec<_> = base.split('.').collect();
    if numbers.len() != 3
        || numbers
            .iter()
            .any(|n| !numeric(n) || (n.len() > 1 && n.starts_with('0')))
    {
        return None;
    }
    let pre: Vec<String> = pre
        .map(|p| p.split('.').map(str::to_owned).collect())
        .unwrap_or_default();
    if pre
        .iter()
        .any(|p| numeric(p) && p.len() > 1 && p.starts_with('0'))
    {
        return None;
    }
    Some(Version {
        version: value.into(),
        numbers: [numbers[0].into(), numbers[1].into(), numbers[2].into()],
        pre,
    })
}
fn compare_numeric(a: &str, b: &str) -> Ordering {
    a.len().cmp(&b.len()).then_with(|| a.cmp(b))
}
fn compare(a: &Version, b: &Version) -> Ordering {
    for (x, y) in a.numbers.iter().zip(&b.numbers) {
        let order = compare_numeric(x, y);
        if order != Ordering::Equal {
            return order;
        }
    }
    if a.pre.is_empty() || b.pre.is_empty() {
        return a.pre.is_empty().cmp(&b.pre.is_empty());
    }
    for (x, y) in a.pre.iter().zip(&b.pre) {
        let order = match (numeric(x), numeric(y)) {
            (true, true) => compare_numeric(x, y),
            (true, false) => Ordering::Less,
            (false, true) => Ordering::Greater,
            (false, false) => x.cmp(y),
        };
        if order != Ordering::Equal {
            return order;
        }
    }
    a.pre.len().cmp(&b.pre.len())
}

pub fn repository_slug(value: &Value) -> Result<String, UpdateError> {
    let invalid = || {
        UpdateError::new(
            "INVALID_REPOSITORY",
            "The update repository must be owner/repository or a GitHub repository URL.",
            500,
        )
    };
    let mut repo = value
        .as_str()
        .or_else(|| value.get("url").and_then(Value::as_str))
        .ok_or_else(invalid)?
        .trim()
        .to_owned();
    for prefix in ["git+", "github:"] {
        if let Some(v) = repo.strip_prefix(prefix) {
            repo = v.into();
        }
    }
    if repo
        .get(..15)
        .is_some_and(|p| p.eq_ignore_ascii_case("git@github.com:"))
    {
        repo = repo[15..].into();
    }
    if repo.starts_with("https://") {
        let url = Url::parse(&repo).map_err(|_| invalid())?;
        if url.host_str() != Some("github.com")
            || !url.username().is_empty()
            || url.password().is_some()
            || url.port().is_some()
            || url.query().is_some()
            || url.fragment().is_some()
        {
            return Err(invalid());
        }
        repo = url.path().trim_matches('/').into();
    }
    if let Some(v) = repo.strip_suffix(".git") {
        repo = v.into();
    }
    let parts: Vec<_> = repo.split('/').collect();
    if parts.len() != 2
        || parts.iter().any(|p| {
            p.is_empty()
                || *p == "."
                || *p == ".."
                || !p
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"_.-".contains(&b))
        })
    {
        return Err(invalid());
    }
    Ok(repo)
}

pub fn safe_download_url(value: &str, base: Option<&Url>) -> Result<Url, UpdateError> {
    let invalid =
        || UpdateError::invalid("The update download did not point to a trusted GitHub host.");
    let url = match base {
        Some(base) => base.join(value),
        None => Url::parse(value),
    }
    .map_err(|_| invalid())?;
    if url.scheme() != "https"
        || !url.username().is_empty()
        || url.password().is_some()
        || url.port().is_some()
        || !matches!(
            url.host_str(),
            Some(
                "api.github.com"
                    | "github.com"
                    | "objects.githubusercontent.com"
                    | "release-assets.githubusercontent.com"
                    | "github-releases.githubusercontent.com"
            )
        )
    {
        return Err(invalid());
    }
    Ok(url)
}

fn valid_token(token: Option<String>) -> Result<Option<String>, UpdateError> {
    if token
        .as_ref()
        .is_some_and(|s| s.chars().any(char::is_whitespace) || s.chars().any(char::is_control))
    {
        return Err(UpdateError::new(
            "AUTH_CONFIGURATION",
            "The update token is invalid.",
            503,
        ));
    }
    Ok(token.filter(|s| !s.is_empty()))
}
/// Only an explicit Sheet token or an existing github.com CLI login is used.
pub async fn github_token() -> Result<Option<String>, UpdateError> {
    if let Ok(token) = std::env::var("SHEET_UPDATE_GITHUB_TOKEN") {
        if !token.is_empty() {
            return valid_token(Some(token.trim().into()));
        }
    }
    let mut commands = vec!["gh"];
    if cfg!(target_os = "macos") {
        commands.extend(["/opt/homebrew/bin/gh", "/usr/local/bin/gh"]);
    }
    let deadline = Instant::now() + Duration::from_secs(3);
    for executable in commands {
        let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
            break;
        };
        let attempt = async {
            let mut command = tokio::process::Command::new(executable);
            command
                .args(["auth", "token", "--hostname", "github.com"])
                .env_remove("GH_TOKEN")
                .env_remove("GITHUB_TOKEN")
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .kill_on_drop(true);
            #[cfg(windows)]
            {
                use std::os::windows::process::CommandExt;
                command.as_std_mut().creation_flags(0x08000000);
            }
            let mut child = command.spawn().ok()?;
            let mut bytes = Vec::new();
            child
                .stdout
                .take()?
                .take(16_385)
                .read_to_end(&mut bytes)
                .await
                .ok()?;
            if bytes.len() > 16_384 {
                let _ = child.kill().await;
                return None;
            }
            if !child.wait().await.ok()?.success() {
                return None;
            }
            let token = String::from_utf8(bytes).ok()?.trim().to_owned();
            (!token.is_empty()).then_some(token)
        };
        if let Ok(Some(token)) = timeout(remaining, attempt).await {
            return valid_token(Some(token));
        }
    }
    Ok(None)
}

fn request_error(response: &Response) -> UpdateError {
    let status = response.status().as_u16();
    if status == 429
        || (status == 403
            && (response
                .headers()
                .get("x-ratelimit-remaining")
                .is_some_and(|v| v == "0")
                || response.headers().contains_key("retry-after")))
    {
        return UpdateError::new(
            "RATE_LIMITED",
            "GitHub is limiting update checks. Try again later.",
            503,
        );
    }
    let (code,message) = match status {
        401 => ("AUTH_REQUIRED", "GitHub update credentials were rejected. Sign in again or replace SHEET_UPDATE_GITHUB_TOKEN."),
        403 => ("ACCESS_DENIED", "GitHub denied access to updates. The account or update token needs repository Contents read access."),
        404 => ("RELEASE_UNAVAILABLE", "No published release could be accessed. For a private repository, sign in with GitHub CLI or set SHEET_UPDATE_GITHUB_TOKEN."),
        _ => return UpdateError::new("GITHUB_ERROR", format!("GitHub could not provide updates (HTTP {status}). Try again later."), 503),
    };
    UpdateError::new(code, message, 503)
}
fn network_error(error: reqwest::Error) -> UpdateError {
    if error.is_timeout() {
        timed_out()
    } else {
        UpdateError::new(
            "NETWORK_ERROR",
            "GitHub could not be reached. Check your connection and try again.",
            503,
        )
    }
}
fn timed_out() -> UpdateError {
    UpdateError::new(
        "TIMEOUT",
        "The update request timed out or was cancelled. Try again.",
        503,
    )
}
fn disk_error() -> UpdateError {
    UpdateError::new(
        "DOWNLOAD_STORAGE",
        "The update could not be saved. Check disk space and folder access, then try again.",
        500,
    )
}

#[derive(Clone, Debug)]
struct ReleaseAsset {
    id: u64,
    name: String,
    size: u64,
    digest: Option<String>,
}
#[derive(Clone)]
struct Snapshot {
    status: Value,
    asset: Option<ReleaseAsset>,
    checked: Instant,
}
struct Inner {
    options: Options,
    current: Version,
    repository: Result<String, UpdateError>,
    client: Client,
    cached: Mutex<Option<Snapshot>>,
}
#[derive(Clone)]
pub struct Updates {
    inner: Arc<Inner>,
}
#[derive(Debug)]
pub struct Download {
    pub path: PathBuf,
    pub filename: String,
    pub size: u64,
    pub version: String,
    pub content_type: &'static str,
    pub sha256: String,
    pub digest_verified: bool,
}
impl Updates {
    pub fn new(version: &str) -> Result<Self, UpdateError> {
        Self::with_options(Options::new(version))
    }
    pub fn with_options(options: Options) -> Result<Self, UpdateError> {
        let current = parse_version(&options.version).ok_or_else(|| {
            UpdateError::new(
                "INVALID_VERSION",
                "The installed Sheet version is invalid.",
                500,
            )
        })?;
        let repository = repository_slug(&options.repository);
        let client = Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(options.request_timeout)
            .build()
            .map_err(|_| {
                UpdateError::new(
                    "UPDATE_ERROR",
                    "The update client could not be initialized.",
                    500,
                )
            })?;
        Ok(Self {
            inner: Arc::new(Inner {
                options,
                current,
                repository,
                client,
                cached: Mutex::new(None),
            }),
        })
    }
    fn request_builder(
        &self,
        url: Url,
        token: Option<&str>,
        accept: &str,
        duration: Duration,
    ) -> Result<reqwest::RequestBuilder, UpdateError> {
        // Callers also validate every redirect before reaching this point.
        let url = safe_download_url(url.as_str(), None)?;
        let mut request = self
            .inner
            .client
            .get(url.clone())
            .timeout(duration)
            .header(header::ACCEPT, accept)
            .header(
                header::USER_AGENT,
                format!("Sheet/{}", self.inner.current.version),
            )
            .header("X-GitHub-Api-Version", API_VERSION);
        if url.host_str() == Some("api.github.com") {
            if let Some(token) = token {
                request = request.bearer_auth(token);
            }
        }
        Ok(request)
    }
    async fn request(
        &self,
        url: Url,
        token: Option<&str>,
        accept: &str,
        duration: Duration,
    ) -> Result<Response, UpdateError> {
        self.request_builder(url, token, accept, duration)?
            .send()
            .await
            .map_err(network_error)
    }
    fn base_status(&self) -> Value {
        json!({"currentVersion":self.inner.current.version,"latestVersion":null,"available":false,
            "repository":self.inner.repository.as_ref().ok(),"releaseUrl":null,"asset":null,
            "checkedAt":chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis,true)})
    }
    fn target(&self) -> Result<&'static str, UpdateError> {
        match (
            self.inner.options.platform.as_str(),
            self.inner.options.arch.as_str(),
        ) {
            ("darwin", "arm64") => Ok("mac-arm64"),
            ("darwin", "x64") => Ok("mac-x64"),
            ("win32", "x64") => Ok("win-x64"),
            _ => Err(UpdateError::new(
                "UNSUPPORTED_PLATFORM",
                "Sheet updates are available for macOS arm64, macOS x64, and Windows x64.",
                400,
            )),
        }
    }
    fn select_release(
        &self,
        release: &Value,
        base: &mut Value,
    ) -> Result<Option<ReleaseAsset>, UpdateError> {
        let invalid = || {
            UpdateError::new(
                "INVALID_RELEASE",
                "GitHub did not return a valid published stable Sheet release.",
                502,
            )
        };
        let tag = release["tag_name"].as_str().ok_or_else(invalid)?;
        let latest = parse_version(tag).ok_or_else(invalid)?;
        if !latest.pre.is_empty() || release["draft"] != false || release["prerelease"] != false {
            return Err(invalid());
        }
        let assets = release["assets"].as_array().ok_or_else(invalid)?;
        let repo = self.inner.repository.as_ref().map_err(Clone::clone)?;
        let target = self.target()?;
        base["latestVersion"] = json!(latest.version);
        // A validated semver tag contains only URI-safe characters and '+'.
        // Match encodeURIComponent without changing dots in existing links.
        let tag = tag.replace('+', "%2B");
        base["releaseUrl"] = json!(format!("https://github.com/{repo}/releases/tag/{tag}"));
        let name = format!("Sheet-{}-{target}.zip", latest.version);
        let asset = assets.iter().find_map(|item| {
            if item["name"] != name || item["state"] != "uploaded" {
                return None;
            }
            let (id, size) = (item["id"].as_u64()?, item["size"].as_u64()?);
            if id == 0 || size == 0 || id > MAX_SAFE_INTEGER || size > MAX_SAFE_INTEGER {
                return None;
            }
            let digest = item["digest"]
                .as_str()
                .filter(|d| {
                    d.len() == 71
                        && d.get(..7)
                            .is_some_and(|p| p.eq_ignore_ascii_case("sha256:"))
                        && d.get(7..)
                            .is_some_and(|p| p.bytes().all(|b| b.is_ascii_hexdigit()))
                })
                .map(str::to_ascii_lowercase);
            Some(ReleaseAsset {
                id,
                size,
                name: name.clone(),
                digest,
            })
        });
        if let Some(asset) = &asset {
            base["asset"] = json!({"name":asset.name,"size":asset.size});
        }
        if compare(&latest, &self.inner.current) != Ordering::Greater {
            base["status"] = json!("current");
        } else if asset.is_none() {
            return Err(UpdateError::new("ASSET_UNAVAILABLE", format!("Sheet {} is published but its {target} download is unavailable. Try again later.", latest.version), 503));
        } else {
            base["status"] = json!("available");
            base["available"] = json!(true);
        }
        base["error"] = Value::Null;
        Ok(asset)
    }
    async fn fetch_status(&self) -> Snapshot {
        let mut status = self.base_status();
        let result = async {
            let repo = self.inner.repository.as_ref().map_err(Clone::clone)?;
            self.target()?;
            let token = github_token().await?;
            let response = self
                .request(
                    safe_download_url(&format!("{API}/repos/{repo}/releases/latest"), None)?,
                    token.as_deref(),
                    "application/vnd.github+json",
                    self.inner.options.request_timeout,
                )
                .await?;
            if !response.status().is_success() {
                return Err(request_error(&response));
            }
            let release = read_release(response).await?;
            self.select_release(&release, &mut status)
        }
        .await;
        let asset = match result {
            Ok(asset) => asset,
            Err(error) => {
                status["status"] = json!("error");
                status["error"] = json!({"code":error.code,"message":error.message});
                None
            }
        };
        Snapshot {
            status,
            asset,
            checked: Instant::now(),
        }
    }
    async fn snapshot(&self, force: bool) -> Snapshot {
        let began = Instant::now();
        // Holding this dedicated service mutex coalesces refreshes. It never
        // holds a workspace lock, and a cancelled request releases the mutex.
        let mut cached = self.inner.cached.lock().await;
        if let Some(snapshot) = cached.as_ref() {
            let lifetime = if snapshot.status["status"] == "error" {
                self.inner.options.cache.min(Duration::from_secs(30))
            } else {
                self.inner.options.cache
            };
            if snapshot.checked >= began || (!force && snapshot.checked.elapsed() < lifetime) {
                return snapshot.clone();
            }
        }
        let snapshot = self.fetch_status().await;
        *cached = Some(snapshot.clone());
        snapshot
    }
    pub async fn check(&self, force: bool) -> Value {
        self.snapshot(force).await.status
    }
    pub async fn download(&self, directory: &Path) -> Result<Download, UpdateError> {
        let snapshot = self.snapshot(true).await;
        if snapshot.status["error"].is_object() {
            return Err(UpdateError::new(
                snapshot.status["error"]["code"]
                    .as_str()
                    .unwrap_or("UPDATE_ERROR"),
                snapshot.status["error"]["message"]
                    .as_str()
                    .unwrap_or("The update could not be checked."),
                503,
            ));
        }
        if snapshot.status["available"] != true {
            return Err(UpdateError::new(
                "NO_UPDATE",
                "You already have the latest published Sheet version.",
                409,
            ));
        }
        let asset = snapshot
            .asset
            .ok_or_else(|| UpdateError::invalid("The checked update archive is unavailable."))?;
        let version = snapshot.status["latestVersion"]
            .as_str()
            .unwrap_or_default()
            .to_owned();
        let token = github_token().await?;
        let repo = self.inner.repository.as_ref().map_err(Clone::clone)?;
        timeout(self.inner.options.download_timeout, async {
            let mut url = safe_download_url(
                &format!("{API}/repos/{repo}/releases/assets/{}", asset.id),
                None,
            )?;
            for redirects in 0..=5 {
                let response = self
                    .request(
                        url.clone(),
                        token.as_deref(),
                        "application/octet-stream",
                        self.inner.options.download_timeout,
                    )
                    .await?;
                if matches!(response.status().as_u16(), 301 | 302 | 303 | 307 | 308) {
                    let location = response
                        .headers()
                        .get(header::LOCATION)
                        .and_then(|h| h.to_str().ok());
                    if redirects == 5 || location.is_none() {
                        return Err(UpdateError::invalid(
                            "GitHub did not provide a valid update download.",
                        ));
                    }
                    url = safe_download_url(location.unwrap_or_default(), Some(&url))?;
                    continue;
                }
                return save_archive(response, &asset, &version, directory).await;
            }
            Err(UpdateError::invalid(
                "GitHub did not provide a valid update download.",
            ))
        })
        .await
        .map_err(|_| timed_out())?
    }
}
async fn read_release(response: Response) -> Result<Value, UpdateError> {
    let invalid = || {
        UpdateError::new(
            "INVALID_RELEASE",
            "GitHub returned an unreadable update release.",
            502,
        )
    };
    if response
        .content_length()
        .is_some_and(|n| n > MAX_JSON as u64)
    {
        return Err(invalid());
    }
    let mut stream = response.bytes_stream();
    let mut bytes = Vec::new();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(network_error)?;
        if bytes.len().saturating_add(chunk.len()) > MAX_JSON {
            return Err(invalid());
        }
        bytes.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&bytes).map_err(|_| invalid())
}
async fn save_archive(
    response: Response,
    asset: &ReleaseAsset,
    version: &str,
    directory: &Path,
) -> Result<Download, UpdateError> {
    if !response.status().is_success() {
        return Err(request_error(&response));
    }
    let kind = response
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default()
        .to_ascii_lowercase();
    if kind.contains("json") || kind.contains("text/html") {
        return Err(UpdateError::invalid(
            "GitHub returned metadata instead of an update archive.",
        ));
    }
    if let Some(length) = response.headers().get(header::CONTENT_LENGTH) {
        if length.to_str().ok().and_then(|n| n.parse::<u64>().ok()) != Some(asset.size) {
            return Err(UpdateError::invalid(
                "The update download size did not match its published release.",
            ));
        }
    }
    tokio::fs::create_dir_all(directory)
        .await
        .map_err(|_| disk_error())?;
    let temporary = tempfile::Builder::new()
        .prefix(".sheet-update-")
        .tempfile_in(directory)
        .map_err(|_| disk_error())?
        .into_temp_path();
    let mut file = tokio::fs::OpenOptions::new()
        .write(true)
        .open(&temporary)
        .await
        .map_err(|_| disk_error())?;
    let mut stream = response.bytes_stream();
    let mut received = 0u64;
    let mut hash = Sha256::new();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(network_error)?;
        received = received.checked_add(chunk.len() as u64).ok_or_else(|| {
            UpdateError::invalid("The update archive exceeded its published size.")
        })?;
        if received > asset.size {
            return Err(UpdateError::invalid(
                "The update archive exceeded its published size.",
            ));
        }
        hash.update(&chunk);
        file.write_all(&chunk).await.map_err(|_| disk_error())?;
    }
    if received != asset.size {
        return Err(UpdateError::new(
            "INCOMPLETE_DOWNLOAD",
            "The update download was incomplete. Try again.",
            502,
        ));
    }
    let sha256 = format!("{:x}", hash.finalize());
    if asset
        .digest
        .as_ref()
        .is_some_and(|digest| *digest != format!("sha256:{sha256}"))
    {
        return Err(UpdateError::invalid(
            "The update archive did not match its published checksum.",
        ));
    }
    file.flush().await.map_err(|_| disk_error())?;
    file.sync_all().await.map_err(|_| disk_error())?;
    drop(file);
    let path = directory.join(format!("{}-{}", uuid::Uuid::new_v4().simple(), asset.name));
    temporary.persist(&path).map_err(|_| disk_error())?;
    Ok(Download {
        path,
        filename: asset.name.clone(),
        size: asset.size,
        version: version.into(),
        content_type: "application/zip",
        sha256,
        digest_verified: asset.digest.is_some(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn semver_precedence_and_large_numbers() {
        let ordered = [
            "1.0.0-alpha",
            "1.0.0-alpha.1",
            "1.0.0-alpha.beta",
            "1.0.0-beta",
            "1.0.0-beta.2",
            "1.0.0-beta.11",
            "1.0.0-rc.1",
            "1.0.0",
            "2.0.0",
            "999999999999999999999999999999.0.0",
        ];
        for pair in ordered.windows(2) {
            assert_eq!(
                compare(
                    &parse_version(pair[0]).unwrap(),
                    &parse_version(pair[1]).unwrap()
                ),
                Ordering::Less
            );
        }
        for bad in ["01.0.0", "1.0.0-01", "1.0", "1.0.0+", "1.0.0+a+b", "1.0.0-"] {
            assert!(parse_version(bad).is_none());
        }
        assert_eq!(
            compare(
                &parse_version("v1.0.0+one").unwrap(),
                &parse_version("1.0.0+two").unwrap()
            ),
            Ordering::Equal
        );
    }
    #[test]
    fn repository_and_redirect_boundaries() {
        for source in [
            "aryanjsingh/sheet",
            "git+https://github.com/aryanjsingh/sheet.git",
            "git@github.com:aryanjsingh/sheet.git",
            "github:aryanjsingh/sheet",
        ] {
            assert_eq!(
                repository_slug(&json!(source)).unwrap(),
                "aryanjsingh/sheet"
            );
        }
        for bad in [
            "../sheet",
            "https://secret@github.com/a/b",
            "https://evil.test/a/b",
            "a/b/c",
        ] {
            assert!(repository_slug(&json!(bad)).is_err());
        }
        for bad in [
            "http://github.com/a",
            "https://evil.test/a",
            "https://github.com.evil.test/a",
            "https://token@github.com/a",
            "https://github.com:444/a",
        ] {
            assert!(safe_download_url(bad, None).is_err());
        }
        let base = safe_download_url("https://api.github.com/repos/a/b", None).unwrap();
        assert_eq!(
            safe_download_url("/asset", Some(&base)).unwrap().as_str(),
            "https://api.github.com/asset"
        );
    }
    #[test]
    fn release_selection_does_not_trust_remote_download_urls() {
        let mut options = Options::new("1.0.0");
        options.platform = "darwin".into();
        options.arch = "arm64".into();
        options.repository = json!("a/b");
        let updates = Updates::with_options(options).unwrap();
        let mut base = updates.base_status();
        let release = json!({"tag_name":"v2.0.0","draft":false,"prerelease":false,"html_url":"https://evil.test","assets":[{"id":17,"name":"Sheet-2.0.0-mac-arm64.zip","state":"uploaded","size":123,"browser_download_url":"https://evil.test","digest":format!("sha256:{}","a".repeat(64))}]});
        let selected = updates
            .select_release(&release, &mut base)
            .unwrap()
            .unwrap();
        assert_eq!(selected.id, 17);
        assert_eq!(base["available"], true);
        assert!(base["releaseUrl"]
            .as_str()
            .unwrap()
            .starts_with("https://github.com/a/b/"));
        let mut invalid = release;
        invalid["draft"] = json!(true);
        assert!(updates.select_release(&invalid, &mut base).is_err());
    }
    async fn response(bytes: &[u8], declared: Option<usize>) -> Response {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let bytes = bytes.to_vec();
        tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut request = [0; 4096];
            let _ = socket.read(&mut request).await;
            let length = declared
                .map(|n| format!("Content-Length: {n}\r\n"))
                .unwrap_or_default();
            socket.write_all(format!("HTTP/1.1 200 OK\r\nContent-Type: application/zip\r\n{length}Connection: close\r\n\r\n").as_bytes()).await.unwrap();
            socket.write_all(&bytes).await.unwrap();
        });
        Client::new()
            .get(format!("http://{address}"))
            .send()
            .await
            .unwrap()
    }
    #[tokio::test]
    async fn archives_are_published_only_after_size_and_digest_checks() {
        let dir = tempfile::tempdir().unwrap();
        let bytes = b"test archive";
        let mut asset = ReleaseAsset {
            id: 1,
            name: "Sheet-2.0.0-mac-arm64.zip".into(),
            size: bytes.len() as u64,
            digest: Some(format!("sha256:{:x}", Sha256::digest(bytes))),
        };
        let result = save_archive(
            response(bytes, Some(bytes.len())).await,
            &asset,
            "2.0.0",
            dir.path(),
        )
        .await
        .unwrap();
        assert_eq!(tokio::fs::read(&result.path).await.unwrap(), bytes);
        assert!(result.digest_verified);
        tokio::fs::remove_file(result.path).await.unwrap();
        asset.digest = Some(format!("sha256:{}", "0".repeat(64)));
        assert!(
            save_archive(response(bytes, None).await, &asset, "2.0.0", dir.path())
                .await
                .is_err()
        );
        asset.digest = None;
        asset.size += 1;
        assert_eq!(
            save_archive(response(bytes, None).await, &asset, "2.0.0", dir.path())
                .await
                .unwrap_err()
                .code,
            "INCOMPLETE_DOWNLOAD"
        );
        asset.size = 2;
        assert!(
            save_archive(response(bytes, None).await, &asset, "2.0.0", dir.path())
                .await
                .is_err()
        );
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 0);
    }
    #[test]
    fn credentials_only_reach_the_api_host() {
        let updates = Updates::new("1.0.0").unwrap();
        for host in [
            "api.github.com",
            "github.com",
            "objects.githubusercontent.com",
            "release-assets.githubusercontent.com",
            "github-releases.githubusercontent.com",
        ] {
            let request = updates
                .request_builder(
                    Url::parse(&format!("https://{host}/asset")).unwrap(),
                    Some("private-token"),
                    "application/octet-stream",
                    Duration::from_secs(10),
                )
                .unwrap()
                .build()
                .unwrap();
            assert_eq!(
                request.headers().contains_key(header::AUTHORIZATION),
                host == "api.github.com"
            );
        }
        assert!(valid_token(Some("token\nother".into())).is_err());
        assert!(valid_token(Some("token other".into())).is_err());
    }
    #[tokio::test]
    async fn public_errors_hide_invalid_repository_credentials_and_are_cached() {
        let mut options = Options::new("1.0.0");
        options.repository = json!("https://secret@github.com/a/b");
        let updates = Updates::with_options(options).unwrap();
        let first = updates.check(false).await;
        let second = updates.check(false).await;
        assert_eq!(first, second);
        assert!(first["repository"].is_null());
        assert!(!first.to_string().contains("secret"));
        assert_eq!(first["error"]["code"], "INVALID_REPOSITORY");
        let mut options = Options::new("1.0.0");
        options.repository = json!("a/b");
        options.platform = "unsupported".into();
        assert_eq!(
            Updates::with_options(options).unwrap().check(false).await["error"]["code"],
            "UNSUPPORTED_PLATFORM"
        );
    }
    #[tokio::test]
    async fn cancelling_download_removes_the_partial_archive() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut request = [0; 4096];
            socket.read(&mut request).await.unwrap();
            socket.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: application/zip\r\nContent-Length: 200\r\n\r\npartial").await.unwrap();
            std::future::pending::<()>().await;
        });
        let response = Client::new()
            .get(format!("http://{address}"))
            .send()
            .await
            .unwrap();
        let dir = tempfile::tempdir().unwrap();
        let directory = dir.path().to_owned();
        let task = tokio::spawn(async move {
            save_archive(
                response,
                &ReleaseAsset {
                    id: 1,
                    name: "Sheet.zip".into(),
                    size: 200,
                    digest: None,
                },
                "2.0.0",
                &directory,
            )
            .await
        });
        timeout(Duration::from_secs(5), async {
            while std::fs::read_dir(dir.path()).unwrap().count() == 0 {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .unwrap();
        task.abort();
        assert!(task.await.unwrap_err().is_cancelled());
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 0);
        server.abort();
    }
}
