use crate::workspace::{atomic_write, valid_id};
use base64::{engine::general_purpose::STANDARD, Engine};
use futures_util::StreamExt;
use regex::Regex;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{collections::HashMap, path::PathBuf, time::Duration};

pub const MAX_ASSET: usize = 10_000_000;
pub fn mime(ext: &str) -> Option<&'static str> {
    Some(match ext {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "svg" => "image/svg+xml",
        "avif" => "image/avif",
        "woff2" => "font/woff2",
        "woff" => "font/woff",
        "ttf" => "font/ttf",
        "otf" => "font/otf",
        _ => return None,
    })
}
fn extension(mime: &str) -> Option<&'static str> {
    Some(match mime {
        "image/png" => "png",
        "image/jpeg" => "jpg",
        "image/gif" => "gif",
        "image/webp" => "webp",
        "image/svg+xml" => "svg",
        "image/avif" => "avif",
        "font/woff2" => "woff2",
        "font/woff" => "woff",
        "font/ttf" => "ttf",
        "font/otf" => "otf",
        _ => return None,
    })
}
#[derive(Clone)]
pub struct Assets {
    pub dir: PathBuf,
    pub origin: String,
    client: reqwest::Client,
}
impl Assets {
    pub fn new(dir: PathBuf, origin: String) -> Result<Self, String> {
        Ok(Self {
            dir,
            origin,
            client: reqwest::Client::builder()
                .timeout(Duration::from_secs(15))
                .redirect(reqwest::redirect::Policy::limited(8))
                .build()
                .map_err(|e| e.to_string())?,
        })
    }
    pub fn save(&self, file_id: &str, bytes: &[u8], content_type: &str) -> Result<String, String> {
        if !valid_id(file_id) {
            return Err("Invalid asset file ID".into());
        }
        let ext = extension(content_type)
            .ok_or_else(|| format!("Unsupported file type {content_type}"))?;
        if bytes.len() > MAX_ASSET {
            return Err("Images must be under 10 MB".into());
        }
        let hash = format!("{:x}", Sha256::digest(bytes));
        let name = format!("{}.{}", &hash[..24], ext);
        let folder = self.dir.join(file_id);
        atomic_write(&folder.join(&name), bytes)?;
        Ok(format!("{}/file-assets/{file_id}/{name}", self.origin))
    }
    pub fn read(
        &self,
        file_id: &str,
        name: &str,
    ) -> Result<Option<(Vec<u8>, &'static str)>, String> {
        let Some((hash, ext)) = name.split_once('.') else {
            return Ok(None);
        };
        if !valid_id(file_id)
            || hash.len() != 24
            || !hash
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        {
            return Ok(None);
        }
        let Some(kind) = mime(ext) else {
            return Ok(None);
        };
        let root = std::fs::canonicalize(&self.dir).map_err(|e| e.to_string())?;
        let target = self.dir.join(file_id).join(name);
        let target = match std::fs::canonicalize(target) {
            Ok(p) => p,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(e.to_string()),
        };
        if !target.starts_with(root) {
            return Err("Invalid asset path".into());
        }
        std::fs::read(target)
            .map(|v| Some((v, kind)))
            .map_err(|e| e.to_string())
    }
    pub async fn fetch(&self, url: &str) -> Result<(Vec<u8>, String), String> {
        if let Some(data) = url.strip_prefix("data:") {
            let (meta, payload) = data.split_once(',').ok_or("Invalid image data URL")?;
            let kind = meta.split(';').next().unwrap_or("").to_lowercase();
            if !kind.starts_with("image/") || extension(&kind).is_none() {
                return Err("Unsupported image data URL".into());
            }
            let bytes = if meta.ends_with(";base64") {
                decode_data(payload)?
            } else {
                if payload.len() > MAX_ASSET * 3 {
                    return Err("Images must be under 10 MB".into());
                }
                percent_encoding::percent_decode_str(payload).collect()
            };
            if bytes.len() > MAX_ASSET {
                return Err("Images must be under 10 MB".into());
            }
            return Ok((bytes, kind));
        }
        let parsed = url::Url::parse(url).map_err(|e| e.to_string())?;
        if !["http", "https"].contains(&parsed.scheme())
            || !parsed.username().is_empty()
            || parsed.password().is_some()
        {
            return Err("Expected an HTTP or HTTPS image URL".into());
        }
        let response = self
            .client
            .get(parsed)
            .send()
            .await
            .map_err(|e| e.to_string())?
            .error_for_status()
            .map_err(|e| e.to_string())?;
        let kind = response
            .headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .split(';')
            .next()
            .unwrap_or("")
            .trim()
            .to_lowercase();
        if response
            .content_length()
            .is_some_and(|v| v > MAX_ASSET as u64)
        {
            return Err("Asset must be under 10 MB".into());
        }
        let mut stream = response.bytes_stream();
        let mut bytes = Vec::new();
        while let Some(chunk) = stream.next().await {
            let chunk = chunk.map_err(|e| e.to_string())?;
            if bytes.len() + chunk.len() > MAX_ASSET {
                return Err("Asset must be under 10 MB".into());
            }
            bytes.extend_from_slice(&chunk);
        }
        Ok((bytes, kind))
    }
    pub async fn externalize(
        &self,
        file_id: &str,
        html: &str,
    ) -> Result<(String, HashMap<String, String>), String> {
        let mut html = html.to_owned();
        let mut names = HashMap::new();
        let local = Regex::new(r#"sheet-asset://[^\"')\s]+"#).unwrap();
        let refs: Vec<_> = local
            .find_iter(&html)
            .map(|m| m.as_str().to_owned())
            .collect();
        for reference in refs {
            let path = percent_encoding::percent_decode_str(
                reference.trim_start_matches("sheet-asset://"),
            )
            .decode_utf8()
            .map_err(|e| e.to_string())?
            .into_owned();
            let path = PathBuf::from(path);
            let ext = path
                .extension()
                .and_then(|v| v.to_str())
                .unwrap_or("")
                .to_ascii_lowercase();
            let kind = mime(&ext).ok_or_else(|| {
                format!(
                    "{reference}: use an absolute path to a png, jpg, gif, webp, avif or svg file"
                )
            })?;
            if !path.is_absolute() {
                return Err(format!("{reference}: use an absolute file path"));
            }
            if std::fs::metadata(&path)
                .map_err(|_| format!("{reference}: file not found"))?
                .len()
                > MAX_ASSET as u64
            {
                return Err("Images must be under 10 MB".into());
            }
            let bytes = std::fs::read(&path).map_err(|e| e.to_string())?;
            let hosted = self.save(file_id, &bytes, kind)?;
            names.insert(
                hosted.clone(),
                path.file_name()
                    .unwrap_or_default()
                    .to_string_lossy()
                    .into_owned(),
            );
            html = html.replace(&reference, &hosted);
        }
        let remote = Regex::new(r#"(?:src\s*=\s*["']|url\(\s*["']?)(https?://[^"')\s]+)"#).unwrap();
        let refs: Vec<_> = remote
            .captures_iter(&html)
            .map(|c| c[1].to_owned())
            .collect();
        for reference in refs {
            if reference.starts_with(&format!("{}/file-assets/", self.origin)) {
                continue;
            }
            if let Ok((bytes, kind)) = self.fetch(&reference.replace("&amp;", "&")).await {
                if let Ok(hosted) = self.save(file_id, &bytes, &kind) {
                    let name = url::Url::parse(&reference)
                        .ok()
                        .and_then(|u| {
                            u.path_segments()
                                .and_then(|mut p| p.next_back())
                                .map(str::to_owned)
                        })
                        .unwrap_or_default();
                    names.insert(hosted.clone(), name);
                    html = html.replace(&reference, &hosted);
                }
            }
        }
        let embedded=Regex::new(r#"(src\s*=\s*["']|url\(\s*["']?)data:(image/(?:png|jpeg|gif|webp|avif|svg\+xml));base64,([A-Za-z0-9+/=\s]+)"#).unwrap();
        let refs: Vec<_> = embedded
            .captures_iter(&html)
            .map(|c| {
                (
                    c[0].to_owned(),
                    c[1].to_owned(),
                    c[2].to_owned(),
                    c[3].to_owned(),
                )
            })
            .collect();
        for (whole, lead, kind, data) in refs {
            let bytes = decode_data(&data)?;
            let hosted = self.save(file_id, &bytes, &kind)?;
            html = html.replace(&whole, &format!("{lead}{hosted}"));
        }
        Ok((html, names))
    }
    pub async fn font(&self, file_id: &str, src: &str) -> Result<String, String> {
        let bytes = if src.starts_with("data:") {
            let (meta, data) = src.split_once(',').ok_or("Invalid font data URL")?;
            if !meta.ends_with(";base64") {
                return Err("Fonts must use base64 data URLs".into());
            }
            decode_data(data)?
        } else if src.starts_with("https://") {
            self.fetch(src).await?.0
        } else {
            return Err("fonts must be https or data: URLs".into());
        };
        let kind = match bytes.get(..4) {
            Some(b"wOF2") => "font/woff2",
            Some(b"wOFF") => "font/woff",
            Some(b"OTTO") => "font/otf",
            Some(b"true") | Some(b"\0\x01\0\0") => "font/ttf",
            _ => return Err("not a font file".into()),
        };
        self.save(file_id, &bytes, kind)
    }
    pub async fn prepare(&self, file_id: &str, op: &str, args: &Value) -> Result<Value, String> {
        let mut args = args.clone();
        match op {
            "write_html" => {
                let html = args["html"]
                    .as_str()
                    .ok_or("HTML must be a string under 5 MB")?;
                if html.len() > 5_000_000 {
                    return Err("HTML must be a string under 5 MB".into());
                }
                args["html"] = Value::String(self.externalize(file_id, html).await?.0);
            }
            "import_tree" => {
                let input = serde_json::to_string(&args["artboards"]).map_err(|e| e.to_string())?;
                let output = self.externalize(file_id, &input).await?.0;
                args["artboards"] = serde_json::from_str(&output).map_err(|e| e.to_string())?;
            }
            "add_fonts" => {
                let mut fonts = Vec::new();
                for font in crate::workspace::array(&args["fonts"]).iter().take(80) {
                    let mut font = font.clone();
                    let url = self
                        .font(file_id, font["src"].as_str().unwrap_or(""))
                        .await?;
                    font["url"] = Value::String(url);
                    fonts.push(font);
                }
                args["fonts"] = Value::Array(fonts);
            }
            _ => {}
        }
        Ok(args)
    }
}
fn decode_data(s: &str) -> Result<Vec<u8>, String> {
    if s.len() > MAX_ASSET * 2 {
        return Err("Asset must be under 10 MB".into());
    }
    let cleaned: String = s.chars().filter(|c| !c.is_whitespace()).collect();
    let bytes = STANDARD
        .decode(cleaned)
        .map_err(|e| format!("Invalid base64 asset: {e}"))?;
    if bytes.len() > MAX_ASSET {
        return Err("Asset must be under 10 MB".into());
    }
    Ok(bytes)
}
