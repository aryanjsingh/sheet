//! Schema-7 document operations shared by the native service and the WASM editor.
//! No operation executes imported code or depends on a browser/OS API.
mod color;
pub mod css;
mod document;
mod html;
mod order;
pub mod patch;
mod svg;

pub use css::{normalize_styles, try_normalize_styles};
pub use document::{apply, apply_to_draft, component, find, new_file, page, placement, summary, walk, MUTATIONS};
pub use html::{import_html, import_html_preserving_svg_ids};

pub mod render;

use serde_json::{Map, Value};
pub(crate) type Styles = Map<String, Value>;

macro_rules! re {
    ($pattern:literal) => {{
        static RE: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
        RE.get_or_init(|| regex::Regex::new($pattern).expect("constant regular expression"))
    }};
}
pub(crate) use re;

pub(crate) fn string(value: &Value) -> String {
    match value {
        Value::String(s) => s.clone(),
        _ => value.to_string(),
    }
}
pub(crate) fn s<'a>(v: &'a Value, key: &str) -> &'a str {
    v.get(key).and_then(Value::as_str).unwrap_or("")
}
pub(crate) fn ss<'a>(v: &'a Styles, key: &str) -> &'a str {
    v.get(key).and_then(Value::as_str).unwrap_or("")
}
pub(crate) fn put(m: &mut Styles, key: &str, value: impl Into<String>) {
    m.insert(key.into(), Value::String(value.into()));
}
pub(crate) fn number(n: f64) -> String {
    if n == 0.0 {
        "0".into()
    } else {
        n.to_string()
    }
}
pub(crate) fn parse_number(s: &str) -> Option<f64> {
    re!(r"^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?")
        .find(s.trim())
        .and_then(|m| m.as_str().parse::<f64>().ok())
        .filter(|x| x.is_finite())
}
pub(crate) fn label(s: &str, limit: usize) -> String {
    let mut out: String = s.chars().take(limit).collect();
    if s.chars().count() > limit {
        out.push('…');
    }
    out
}
pub(crate) fn escape(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}
