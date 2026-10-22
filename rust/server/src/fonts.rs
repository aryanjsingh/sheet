//! Native font discovery; external processes are limited to optional fontconfig.
use crate::workspace::{array, atomic_write, string};
use serde_json::{json, Map, Value};
use std::{
    collections::BTreeMap,
    path::PathBuf,
    time::{Duration, Instant},
};
use tokio::sync::Mutex;

pub struct Fonts {
    cache: PathBuf,
    client: reqwest::Client,
    catalog: Mutex<Option<(Instant, Value)>>,
    installed: Mutex<Option<Value>>,
    css_cache: Mutex<BTreeMap<String, String>>,
}
pub fn generic(f: &str) -> bool {
    [
        "serif",
        "sans-serif",
        "monospace",
        "cursive",
        "fantasy",
        "system-ui",
        "ui-sans-serif",
        "ui-serif",
        "ui-monospace",
        "ui-rounded",
        "emoji",
        "math",
        "inherit",
        "initial",
    ]
    .contains(&f.to_lowercase().as_str())
}
pub fn families(value: &str) -> Vec<String> {
    value
        .split(',')
        .map(|f| f.trim().trim_matches(['\'', '"']).to_owned())
        .filter(|f| !f.is_empty())
        .collect()
}
pub fn font_stack(value: &str) -> String {
    if value.trim_start().starts_with("var(") {
        return value.trim().into();
    }
    let fs = families(value);
    if fs.is_empty() {
        return "system-ui, sans-serif".into();
    }
    if fs.iter().any(|f| generic(f)) {
        return value
            .split(',')
            .map(str::trim)
            .collect::<Vec<_>>()
            .join(", ");
    }
    format!(
        "{}, system-ui, sans-serif",
        fs.iter()
            .map(|f| format!("\"{f}\""))
            .collect::<Vec<_>>()
            .join(", ")
    )
}
pub fn display_family(value: &str) -> String {
    let f = families(value);
    let Some(first) = f.first() else {
        return "System Sans-Serif".into();
    };
    match first.to_lowercase().as_str() {
        "system-ui" | "sans-serif" | "-apple-system" => "System Sans-Serif".into(),
        "ui-serif" => "System Serif".into(),
        "ui-monospace" => "System Monospace".into(),
        _ => {
            if f.len() > 1
                && !generic(&f[1])
                && first.replace(' ', "").starts_with(&f[1].replace(' ', ""))
            {
                f[1].clone()
            } else {
                first.clone()
            }
        }
    }
}
fn style(weight: u64, italic: bool) -> String {
    let name = match weight {
        100 => "Thin",
        200 => "ExtraLight",
        300 => "Light",
        400 => "Regular",
        500 => "Medium",
        600 => "SemiBold",
        700 => "Bold",
        800 => "ExtraBold",
        900 => "Black",
        _ => "Regular",
    };
    if italic {
        if weight == 400 {
            "Italic".into()
        } else {
            format!("{name} Italic")
        }
    } else {
        name.into()
    }
}
impl Fonts {
    /// Resolve the first available family and the closest actual font face.
    pub async fn resolve(&self, stack: &str, weight: &str, italic: bool) -> Value {
        let (google, installed) = tokio::join!(self.google(), self.local());
        let weight = weight
            .parse::<f64>()
            .ok()
            .filter(|n| n.is_finite())
            .unwrap_or(400.);
        let nearest = |weights: Vec<f64>| {
            weights
                .into_iter()
                .min_by(|a, b| {
                    (a - weight)
                        .abs()
                        .total_cmp(&(b - weight).abs())
                        .then(b.total_cmp(a))
                })
                .unwrap_or(weight)
        };
        let mut fallback = String::new();
        for family in families(stack) {
            let key = family.to_lowercase();
            if generic(&key) || ["-apple-system", "blinkmacsystemfont"].contains(&key.as_str()) {
                fallback = key;
                break;
            }
            if let Some(font) = array(&google["familyMetadataList"])
                .iter()
                .find(|f| string(&f["family"]).eq_ignore_ascii_case(&family))
            {
                let variable = array(&font["axes"]).iter().any(|a| a["tag"] == "wght");
                let faces: Vec<String> = font["fonts"]
                    .as_array()
                    .map(|a| a.iter().map(|v| string(v).to_owned()).collect())
                    .or_else(|| {
                        font["fonts"]
                            .as_object()
                            .map(|m| m.keys().cloned().collect())
                    })
                    .unwrap_or_default();
                let w = if variable {
                    weight
                } else {
                    nearest(
                        faces
                            .iter()
                            .filter(|s| s.ends_with('i') == italic)
                            .filter_map(|s| s.trim_end_matches('i').parse().ok())
                            .collect(),
                    )
                };
                let mut result = json!({"fontFamily":format!("\"{}\", system-ui, sans-serif",string(&font["family"])),"fontWeight":w.to_string()});
                if variable && w % 100. != 0. {
                    result["fontVariationSettings"] = json!(format!("\"wght\" {w}"));
                }
                return result;
            }
            if let Some(font) = installed.get(&key) {
                let all = array(&font["faces"]);
                let mut choices: Vec<_> = all.iter().filter(|f| f["isItalic"] == italic).collect();
                if choices.is_empty() {
                    choices = all.iter().collect();
                }
                let w = nearest(
                    choices
                        .iter()
                        .filter_map(|f| f["weight"].as_f64())
                        .collect(),
                );
                if let Some(face) = choices.iter().find(|f| f["weight"].as_f64() == Some(w)) {
                    let family = string(&font["family"]);
                    let postscript = string(&face["postscript"]);
                    return json!({"fontFamily":format!("{}\"{family}\", system-ui, sans-serif",if postscript.is_empty()||postscript==family{String::new()}else{format!("\"{postscript}\", ")}),"fontWeight":w.to_string()});
                }
            }
        }
        let family=match fallback.as_str(){"serif"|"ui-serif"=>"ui-serif, Georgia, Cambria, \"Times New Roman\", Times, serif","monospace"|"ui-monospace"=>"ui-monospace, \"SFMono-Regular\", \"SF Mono\", \"Menlo\", \"Consolas\", \"Liberation Mono\", monospace",_=>"system-ui, sans-serif"};
        json!({"fontFamily":family,"fontWeight":((weight/100.).round()*100.).clamp(100.,900.).to_string()})
    }
    pub fn new(cache: PathBuf) -> Result<Self, String> {
        Ok(Self {
            cache,
            client: reqwest::Client::builder()
                .timeout(Duration::from_secs(15))
                .build()
                .map_err(|e| e.to_string())?,
            catalog: Mutex::new(None),
            installed: Mutex::new(None),
            css_cache: Mutex::new(BTreeMap::new()),
        })
    }
    async fn google(&self) -> Value {
        let mut cache = self.catalog.lock().await;
        if let Some((at, value)) = &*cache {
            if !value.is_null() || at.elapsed() < Duration::from_secs(30) {
                return value.clone();
            }
        }
        let path = self.cache.join("google-fonts.json");
        let disk = std::fs::metadata(&path)
            .ok()
            .and_then(|m| m.modified().ok())
            .and_then(|t| t.elapsed().ok())
            .filter(|age| *age < Duration::from_secs(7 * 86400))
            .and_then(|_| std::fs::read(&path).ok())
            .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
            .filter(|v| v["familyMetadataList"].is_array());
        let value = if let Some(v) = disk {
            v
        } else {
            let loaded = async {
                let response = self
                    .client
                    .get("https://fonts.google.com/metadata/fonts")
                    .send()
                    .await
                    .map_err(|e| e.to_string())?
                    .error_for_status()
                    .map_err(|e| e.to_string())?;
                if response.content_length().is_some_and(|n| n > 16_000_000) {
                    return Err("Font catalog is too large".into());
                }
                let text = response.text().await.map_err(|e| e.to_string())?;
                let text = text.strip_prefix(")]}'").unwrap_or(&text).trim();
                let v: Value = serde_json::from_str(text).map_err(|e| e.to_string())?;
                if !v["familyMetadataList"].is_array() {
                    return Err("Google font discovery failed".into());
                }
                let _ = atomic_write(&path, text.as_bytes());
                Ok::<_, String>(v)
            }
            .await;
            loaded.unwrap_or(Value::Null)
        };
        *cache = Some((Instant::now(), value.clone()));
        value
    }
    async fn local(&self) -> Value {
        let mut cache = self.installed.lock().await;
        if let Some(v) = &*cache {
            return v.clone();
        }
        let mut out = Map::new();
        if let Ok(output) = tokio::process::Command::new("fc-list")
            .args([":", "family", "style", "weight", "postscriptname"])
            .kill_on_drop(true)
            .output()
            .await
        {
            if output.status.success() {
                let re = regex::Regex::new(
                    r"^([^:]+):style=([^:,]+)[^:]*:weight=([\d.]+)(?::postscriptname=(\S+))?",
                )
                .unwrap();
                for line in String::from_utf8_lossy(&output.stdout).lines() {
                    if let Some(c) = re.captures(line) {
                        let weight = fc_weight(c[3].parse().unwrap_or(80.));
                        let italic = c[2].to_lowercase().contains("italic")
                            || c[2].to_lowercase().contains("oblique");
                        for family in c[1]
                            .split(',')
                            .map(str::trim)
                            .filter(|s| !s.starts_with('.'))
                        {
                            let f = out
                                .entry(family.to_lowercase())
                                .or_insert_with(|| json!({"family":family,"faces":[]}));
                            let faces = f["faces"].as_array_mut().unwrap();
                            if !faces
                                .iter()
                                .any(|f| f["weight"] == weight && f["isItalic"] == italic)
                            {
                                faces.push(json!({"style":c[2].trim(),"weight":weight,"isItalic":italic,"source":"Installed","postscript":c.get(4).map(|m|m.as_str())}));
                            }
                        }
                    }
                }
            }
        }
        let value = Value::Object(out);
        *cache = Some(value.clone());
        value
    }
    pub async fn info(&self, names: &[Value]) -> Value {
        let (google, local) = tokio::join!(self.google(), self.local());
        let mut found = Map::new();
        let mut generics = Vec::new();
        let mut missing = Vec::new();
        for value in names {
            let name = string(value);
            let key = name.trim().to_lowercase();
            let mut faces = Vec::new();
            let system = cfg!(target_os = "macos")
                && [
                    "system-ui",
                    "ui-sans-serif",
                    "-apple-system",
                    "ui-serif",
                    "ui-monospace",
                ]
                .contains(&key.as_str());
            if system {
                for italic in [false, true] {
                    for weight in (100..=900).step_by(100) {
                        faces.push(json!({"style":style(weight,italic),"weight":weight,"isItalic":italic,"source":if key=="ui-serif"{"System (New York)"}else if key=="ui-monospace"{"System (SF Mono)"}else{"System (SF Pro)"}}));
                    }
                }
            } else if generic(&key) {
                generics.push(value.clone());
            } else if let Some(g) = array(&google["familyMetadataList"])
                .iter()
                .find(|g| string(&g["family"]).to_lowercase() == key)
            {
                let fonts: Vec<String> = if let Some(a) = g["fonts"].as_array() {
                    a.iter().map(|v| string(v).into()).collect()
                } else {
                    g["fonts"]
                        .as_object()
                        .map(|o| o.keys().cloned().collect())
                        .unwrap_or_default()
                };
                let axes: Map<String, Value> = array(&g["axes"])
                    .iter()
                    .map(|a| {
                        (
                            string(&a["tag"]).into(),
                            json!({"tag":a["tag"],"min":a["min"],"max":a["max"]}),
                        )
                    })
                    .collect();
                for f in fonts {
                    let weight = f.trim_end_matches('i').parse().unwrap_or(400);
                    let italic = f.ends_with('i');
                    let mut face = json!({"style":style(weight,italic),"weight":weight,"isItalic":italic,"source":"Google Fonts"});
                    if !axes.is_empty() {
                        face["axes"] = json!(axes);
                        face["coordinates"] = json!({"wght":weight});
                        if axes.contains_key("opsz") {
                            face["coordinates"]["opsz"] = json!(-1);
                        }
                    }
                    faces.push(face);
                }
            } else if local.get(&key).is_some() {
                faces = array(&local[&key]["faces"]).to_vec();
                for f in &mut faces {
                    f.as_object_mut().unwrap().remove("postscript");
                }
            }
            if faces.is_empty() {
                missing.push(value.clone());
            }
            found.insert(name.into(), json!(faces));
        }
        let mut result = json!({"fontsPerFamily":found,"generic":generics});
        if !missing.is_empty() {
            result["notFound"] = json!(missing);
            result["note"] =
                json!("Not installed and not on Google Fonts. Text will fall back to system-ui.");
        }
        result
    }
    pub async fn list(&self, query: &str, limit: usize) -> Value {
        let (g, l) = tokio::join!(self.google(), self.local());
        let q = query.to_lowercase();
        let mut names = std::collections::BTreeSet::new();
        for f in array(&g["familyMetadataList"]) {
            let name = string(&f["family"]);
            if name.to_lowercase().contains(&q) {
                names.insert(name.to_owned());
            }
        }
        if let Some(o) = l.as_object() {
            for f in o.values() {
                let name = string(&f["family"]);
                if name.to_lowercase().contains(&q) {
                    names.insert(name.to_owned());
                }
            }
        }
        let mut names: Vec<_> = names.into_iter().collect();
        names.sort_by_key(|s| (!s.to_lowercase().starts_with(&q), s.to_lowercase()));
        json!(names.into_iter().take(limit.min(1000)).collect::<Vec<_>>())
    }
    pub async fn css(&self, families: &[String]) -> Result<String, String> {
        let g = self.google().await;
        let mut output = String::new();
        for name in families {
            let Some(meta) = array(&g["familyMetadataList"])
                .iter()
                .find(|f| string(&f["family"]).eq_ignore_ascii_case(name))
            else {
                continue;
            };
            let key = string(&meta["family"]);
            if let Some(css) = self.css_cache.lock().await.get(key).cloned() {
                output.push_str(&css);
                continue;
            }
            let url = css_url(meta);
            let loaded = async {
                let text = self
                    .client
                    .get(url)
                    .header(
                        "User-Agent",
                        "Mozilla/5.0 AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36",
                    )
                    .send()
                    .await
                    .map_err(|e| e.to_string())?
                    .error_for_status()
                    .map_err(|e| e.to_string())?
                    .text()
                    .await
                    .map_err(|e| e.to_string())?;
                if !text.contains("@font-face") {
                    return Err("Google font CSS was invalid".to_string());
                }
                Ok(text)
            }
            .await;
            // As in the original, one unavailable family must not drop the others' CSS.
            let Ok(css) = loaded else {
                continue;
            };
            self.css_cache.lock().await.insert(key.into(), css.clone());
            output.push_str(&css);
        }
        Ok(output)
    }
}
// Google's css2 API accepts JavaScript-style numbers: `14..32`, never `14.0..32.0`.
fn js_number(v: &Value) -> String {
    match v.as_f64() {
        Some(n) if n.fract() == 0.0 && n.abs() < 1e15 => format!("{}", n as i64),
        Some(n) => n.to_string(),
        None => string(v).to_string(),
    }
}
fn css_url(meta: &Value) -> String {
    let fonts: Vec<String> = meta["fonts"]
        .as_array()
        .map(|a| a.iter().map(|v| string(v).into()).collect())
        .or_else(|| meta["fonts"].as_object().map(|o| o.keys().cloned().collect()))
        .unwrap_or_default();
    let italic = fonts.iter().any(|s| s.ends_with('i'));
    let mut axes: Vec<_> = array(&meta["axes"])
        .iter()
        .filter(|a| ["opsz", "slnt", "wdth", "wght"].contains(&string(&a["tag"])))
        .collect();
    axes.sort_by_key(|a| string(&a["tag"]));
    let suffix = if axes.is_empty() {
        let mut styles: Vec<_> = fonts
            .iter()
            .map(|f| {
                (
                    f.ends_with('i') as u8,
                    f.trim_end_matches('i').parse::<u32>().unwrap_or(400),
                )
            })
            .collect();
        styles.sort();
        format!(
            "ital,wght@{}",
            styles
                .iter()
                .map(|(i, w)| format!("{i},{w}"))
                .collect::<Vec<_>>()
                .join(";")
        )
    } else {
        let mut tags: Vec<_> = axes.iter().map(|a| string(&a["tag"])).collect();
        let range = axes
            .iter()
            .map(|a| format!("{}..{}", js_number(&a["min"]), js_number(&a["max"])))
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
    let family = url::form_urlencoded::byte_serialize(string(&meta["family"]).as_bytes())
        .collect::<String>();
    format!("https://fonts.googleapis.com/css2?family={family}:{suffix}&display=block")
}
fn fc_weight(w: f64) -> u64 {
    [
        (0., 100),
        (40., 200),
        (50., 300),
        (80., 400),
        (100., 500),
        (180., 600),
        (200., 700),
        (205., 800),
        (210., 900),
    ]
    .into_iter()
    .min_by(|a, b| (a.0 - w).abs().total_cmp(&(b.0 - w).abs()))
    .map(|x| x.1)
    .unwrap_or(400)
}

type FontKey = (String, String, bool);
fn affected_ids(
    file: &Value,
    op: &str,
    args: &Value,
    result: &Value,
) -> std::collections::HashSet<String> {
    let roots: Vec<String> = if op == "write_html" || op == "import_tree" {
        array(&result["createdNodes"])
            .iter()
            .map(|n| string(&n["id"]).into())
            .collect()
    } else if op == "update_styles" {
        array(&args["updates"])
            .iter()
            .filter(|u| {
                u["styles"].as_object().is_some_and(|s| {
                    s.keys().any(|k| {
                        ["font", "fontfamily", "fontweight", "fontstyle"]
                            .contains(&k.replace('-', "").to_lowercase().as_str())
                    })
                })
            })
            .flat_map(|u| array(&u["nodeIds"]).iter().map(|id| string(id).into()))
            .collect()
    } else {
        vec![]
    };
    fn collect(n: &Value, ids: &mut std::collections::HashSet<String>) {
        if n["type"] == "text" {
            ids.insert(string(&n["id"]).into());
        }
        for c in array(&n["children"]) {
            collect(c, ids);
        }
    }
    let mut ids = std::collections::HashSet::new();
    for root in roots {
        if let Some(n) = sheet_core::find(file, &root) {
            collect(n, &mut ids);
        }
    }
    ids
}
fn font_key(n: &Value) -> Option<FontKey> {
    let family = n["styles"]["fontFamily"].as_str()?.to_owned();
    if family.is_empty() || family.contains("var(") {
        return None;
    }
    Some((
        family,
        n["styles"]["fontWeight"].as_str().unwrap_or("400").into(),
        n["styles"]["fontStyle"] == "italic",
    ))
}
pub fn resolution_requests(
    file: &Value,
    op: &str,
    args: &Value,
    result: &Value,
) -> std::collections::BTreeSet<FontKey> {
    let ids = affected_ids(file, op, args, result);
    sheet_core::walk(file)
        .into_iter()
        .filter(|n| ids.contains(string(&n["id"])))
        .filter_map(font_key)
        .collect()
}
pub fn apply_resolutions(
    file: &mut Value,
    op: &str,
    args: &Value,
    result: &Value,
    resolutions: &BTreeMap<FontKey, Value>,
) {
    let ids = affected_ids(file, op, args, result);
    fn visit(
        n: &mut Value,
        ids: &std::collections::HashSet<String>,
        resolutions: &BTreeMap<FontKey, Value>,
    ) {
        if ids.contains(string(&n["id"])) {
            if let Some(r) = font_key(n).and_then(|k| resolutions.get(&k)) {
                n["styles"]["fontFamily"] = r["fontFamily"].clone();
                n["styles"]["fontWeight"] = r["fontWeight"].clone();
                if let Some(v) = r.get("fontVariationSettings") {
                    n["styles"]["fontVariationSettings"] = v.clone();
                } else if n["styles"]["fontVariationSettings"]
                    .as_str()
                    .is_some_and(|s| s.starts_with("\"wght\" "))
                {
                    n["styles"]
                        .as_object_mut()
                        .unwrap()
                        .remove("fontVariationSettings");
                }
            }
        }
        if let Some(children) = n["children"].as_array_mut() {
            for c in children {
                visit(c, ids, resolutions);
            }
        }
    }
    if let Some(pages) = file["pages"].as_array_mut() {
        for p in pages {
            visit(p, &ids, resolutions);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn css_urls_use_integer_axis_bounds_and_static_styles() {
        let inter = json!({"family":"Inter","fonts":{"400":{},"400i":{}},
            "axes":[{"tag":"wght","min":100.0,"max":900.0},{"tag":"opsz","min":14.0,"max":32.0}]});
        assert_eq!(
            css_url(&inter),
            "https://fonts.googleapis.com/css2?family=Inter:ital,opsz,wght@0,14..32,100..900;1,14..32,100..900&display=block"
        );
        let slant = json!({"family":"Roboto Flex","fonts":["400"],"axes":[{"tag":"slnt","min":-10.0,"max":0.0},{"tag":"wdth","min":25.5,"max":151.0}]});
        assert!(css_url(&slant).ends_with("family=Roboto+Flex:slnt,wdth@-10..0,25.5..151&display=block"));
        let fixed = json!({"family":"Lobster","fonts":["700","400i","400"]});
        assert!(css_url(&fixed).ends_with(":ital,wght@0,400;0,700;1,400&display=block"));
    }
}
