//! Property inspector, file tokens, comment threads and generated code.
//!
//! All persisted changes go through `api::ui`; previews never modify `State.file`.
//! The three permanent containers own delegated, namespaced event handlers.
//!
//! Additional mutation contracts for the service/core integrator:
//! `set_node_attrs { updates: [{ nodeId, attrs: { name: string | null } }] }`
//! patches attributes without replacing node identity; null removes an attribute.
//! `delete_comment { commentThreadId, commentId? }` removes a thread, or just the
//! identified message. The service must include both in its atomic undo pipeline.
//! SVG presentation attributes use existing update_styles/remove_styles instead.
use crate::{api, dom, state};
use serde_json::{json, Map, Value};
use std::cell::RefCell;
use std::collections::{BTreeMap, BTreeSet};
use wasm_bindgen::JsCast;
use web_sys::{
    Element, Event, HtmlElement, HtmlInputElement, HtmlTextAreaElement, KeyboardEvent, PointerEvent,
};

const SIDES: [&str; 4] = ["Top", "Right", "Bottom", "Left"];
const CORNERS: [&str; 4] = ["TopLeft", "TopRight", "BottomRight", "BottomLeft"];
const TOKEN_TYPES: [&str; 11] = [
    "color",
    "spacing",
    "radius",
    "fontFamily",
    "fontSize",
    "fontWeight",
    "lineHeight",
    "letterSpacing",
    "opacity",
    "breakpoint",
    "container",
];
const BLENDS: [&str; 16] = [
    "normal",
    "multiply",
    "screen",
    "overlay",
    "darken",
    "lighten",
    "color-dodge",
    "color-burn",
    "hard-light",
    "soft-light",
    "difference",
    "exclusion",
    "hue",
    "saturation",
    "color",
    "luminosity",
];
const FILTERS: [&str; 10] = [
    "blur",
    "brightness",
    "contrast",
    "saturate",
    "grayscale",
    "hue-rotate",
    "invert",
    "sepia",
    "opacity",
    "drop-shadow",
];

fn s<'a>(v: &'a Value, key: &str) -> &'a str {
    v.get(key).and_then(Value::as_str).unwrap_or("")
}
fn array(v: &Value) -> &[Value] {
    v.as_array().map(Vec::as_slice).unwrap_or(&[])
}
fn style<'a>(n: &'a Value, key: &str) -> &'a str {
    s(&n["styles"], key)
}
fn id(n: &Value) -> &str {
    s(n, "id")
}
fn kind(n: &Value) -> &str {
    s(n, "type")
}
fn fmt(n: f64) -> String {
    let n = (n * 1000.0).round() / 1000.0;
    if !n.is_finite() || n == 0.0 {
        "0".into()
    } else {
        n.to_string()
    }
}

/// CSS number prefix, without corrupting exponent notation or nonnumeric values.
fn number_prefix(v: &str) -> Option<(f64, &str)> {
    let v = v.trim();
    let mut end = 0;
    for (i, c) in v.char_indices() {
        if c.is_ascii_digit() || c == '.' || (i == 0 && matches!(c, '+' | '-')) {
            end = i + c.len_utf8();
        } else {
            break;
        }
    }
    let mut n = v[..end].parse::<f64>().ok()?;
    if matches!(v.as_bytes().get(end), Some(b'e' | b'E')) {
        let mut exp_end = end + 1;
        if matches!(v.as_bytes().get(exp_end), Some(b'+' | b'-')) {
            exp_end += 1;
        }
        let digits = exp_end;
        while v.as_bytes().get(exp_end).is_some_and(u8::is_ascii_digit) {
            exp_end += 1;
        }
        if exp_end > digits {
            if let Ok(value) = v[..exp_end].parse::<f64>() {
                n = value;
                end = exp_end;
            }
        }
    }
    n.is_finite().then_some((n, &v[end..]))
}
fn px(v: &str) -> f64 {
    number_prefix(v).map(|v| v.0).unwrap_or(0.0)
}
fn is_number(v: &str) -> bool {
    number_prefix(v).is_some_and(|(_, suffix)| suffix.is_empty())
}
fn kebab(key: &str) -> String {
    if key.starts_with("--") {
        return key.into();
    }
    let mut out = String::new();
    for c in key.chars() {
        if c.is_ascii_uppercase() {
            out.push('-');
            out.push(c.to_ascii_lowercase());
        } else {
            out.push(c);
        }
    }
    if ["webkit-", "moz-", "ms-"]
        .iter()
        .any(|prefix| out.starts_with(prefix))
    {
        out.insert(0, '-');
    }
    out
}
fn camel(key: &str) -> String {
    if key.starts_with("--") {
        return key.into();
    }
    let mut upper = false;
    key.chars()
        .filter_map(|c| {
            if c == '-' {
                upper = true;
                None
            } else {
                let c = if upper { c.to_ascii_uppercase() } else { c };
                upper = false;
                Some(c)
            }
        })
        .collect()
}

/// Split compound CSS without splitting strings, nested functions or data URLs.
fn split_css(input: &str, delimiter: Option<char>) -> Result<Vec<String>, String> {
    let mut result = Vec::new();
    let mut current = String::new();
    let mut stack = Vec::new();
    let mut quote = None;
    let mut escape = false;
    let mut chars = input.chars().peekable();
    while let Some(c) = chars.next() {
        if escape {
            current.push(c);
            escape = false;
            continue;
        }
        if c == '\\' {
            current.push(c);
            escape = true;
            continue;
        }
        if let Some(q) = quote {
            current.push(c);
            if c == q {
                quote = None;
            }
            continue;
        }
        if c == '"' || c == '\'' {
            quote = Some(c);
            current.push(c);
            continue;
        }
        if c == '/' && chars.peek() == Some(&'*') {
            chars.next();
            let mut closed = false;
            while let Some(c) = chars.next() {
                if c == '*' && chars.peek() == Some(&'/') {
                    chars.next();
                    closed = true;
                    break;
                }
            }
            if !closed {
                return Err("Unclosed CSS comment".into());
            }
            current.push(' ');
            continue;
        }
        match c {
            '(' | '[' | '{' => stack.push(c),
            ')' | ']' | '}' => {
                if stack.pop()
                    != Some(match c {
                        ')' => '(',
                        ']' => '[',
                        _ => '{',
                    })
                {
                    return Err("Unbalanced CSS delimiters".into());
                }
            }
            _ => {}
        }
        if stack.is_empty() && delimiter.map_or(c.is_whitespace(), |d| c == d) {
            if !current.trim().is_empty() {
                result.push(current.trim().into());
            }
            current.clear();
        } else {
            current.push(c);
        }
    }
    if quote.is_some() || !stack.is_empty() || escape {
        return Err("Unclosed CSS string or function".into());
    }
    if !current.trim().is_empty() {
        result.push(current.trim().into());
    }
    Ok(result)
}
fn css_declarations(input: &str) -> Result<Map<String, Value>, String> {
    let mut out = Map::new();
    for part in split_css(input, Some(';'))? {
        let (key, value) = part
            .split_once(':')
            .ok_or_else(|| format!("Expected property: value in {part}"))?;
        let key = key.trim();
        let value = value.trim();
        if key.is_empty()
            || value.is_empty()
            || !key
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
            || key.starts_with(|c: char| c.is_ascii_digit())
        {
            return Err(format!("Invalid CSS declaration: {part}"));
        }
        let key = if key.starts_with("--") {
            key.into()
        } else {
            camel(&key.to_ascii_lowercase())
        };
        sheet_core::css::assert_safe_value(&key, value)?;
        out.insert(key, json!(value));
    }
    Ok(out)
}
fn css_text(styles: &Map<String, Value>) -> String {
    styles
        .iter()
        .map(|(k, v)| {
            format!(
                "{}: {};",
                kebab(k),
                v.as_str()
                    .map(str::to_owned)
                    .unwrap_or_else(|| v.to_string())
            )
        })
        .collect::<Vec<_>>()
        .join("\n")
}
/// Only edit properties changed from the displayed baseline. Remote additions survive.
fn css_patch(baseline: &Map<String, Value>, next: &Map<String, Value>) -> Value {
    let mut out = Map::new();
    for key in baseline.keys() {
        if !next.contains_key(key) {
            out.insert(key.clone(), json!("unset"));
        }
    }
    for (key, value) in next {
        if baseline.get(key) != Some(value) {
            out.insert(key.clone(), value.clone());
        }
    }
    Value::Object(out)
}
fn common_styles(nodes: &[Value]) -> Map<String, Value> {
    nodes
        .first()
        .and_then(|n| n["styles"].as_object())
        .map(|m| {
            m.iter()
                .filter(|(k, v)| nodes.iter().all(|n| n["styles"].get(*k) == Some(*v)))
                .map(|(k, v)| (k.clone(), v.clone()))
                .collect()
        })
        .unwrap_or_default()
}
fn same(nodes: &[Value], key: &str) -> Option<String> {
    let first = nodes.first().map(|n| style(n, key)).unwrap_or("");
    nodes
        .iter()
        .all(|n| style(n, key) == first)
        .then(|| first.into())
}
fn length_key(key: &str) -> bool {
    matches!(
        key,
        "width"
            | "height"
            | "minWidth"
            | "maxWidth"
            | "minHeight"
            | "maxHeight"
            | "top"
            | "left"
            | "right"
            | "bottom"
            | "gap"
            | "rowGap"
            | "columnGap"
            | "flexBasis"
            | "outlineWidth"
            | "outlineOffset"
            | "fontSize"
            | "textIndent"
            | "wordSpacing"
            | "textUnderlineOffset"
            | "textDecorationThickness"
            | "WebkitTextStrokeWidth"
    ) || key.starts_with("padding")
        || key.starts_with("margin")
        || (key.starts_with("border") && (key.ends_with("Radius") || key.ends_with("Width")))
}
fn to_value(key: &str, raw: &str) -> Result<String, String> {
    let raw = raw.trim();
    if raw.is_empty() {
        return Ok("unset".into());
    }
    let value = match key {
        "opacity" if is_number(raw.trim_end_matches('%')) => fmt((px(raw) / 100.0).clamp(0.0, 1.0)),
        "rotate" if is_number(raw.trim_end_matches('°')) => format!("{}deg", fmt(px(raw))),
        "letterSpacing" if raw.ends_with('%') => format!("{}em", fmt(px(raw) / 100.0)),
        _ if length_key(key) && is_number(raw) => format!("{raw}px"),
        _ => raw.into(),
    };
    sheet_core::css::assert_safe_value(key, &value)?;
    Ok(value)
}
fn quad(raw: &str) -> [String; 4] {
    let values = split_css(raw, None).unwrap_or_default();
    let a = values.first().cloned().unwrap_or_else(|| "0px".into());
    let b = values.get(1).cloned().unwrap_or_else(|| a.clone());
    let c = values.get(2).cloned().unwrap_or_else(|| a.clone());
    let d = values.get(3).cloned().unwrap_or_else(|| b.clone());
    [a, b, c, d]
}
fn box_sides(n: &Value, prefix: &str) -> [String; 4] {
    let mut out = quad(style(n, prefix));
    for (key, a, b) in [("Block", 0, 2), ("Inline", 3, 1)] {
        let raw = style(n, &format!("{prefix}{key}"));
        if !raw.is_empty() {
            let values = split_css(raw, None).unwrap_or_default();
            if let Some(first) = values.first() {
                out[a] = first.clone();
                out[b] = values.get(1).unwrap_or(first).clone();
            }
        }
    }
    for (i, side) in SIDES.iter().enumerate() {
        let raw = style(n, &format!("{prefix}{side}"));
        if !raw.is_empty() {
            out[i] = raw.into();
        }
    }
    out
}
fn radius_values(n: &Value) -> [String; 4] {
    let parts = split_css(style(n, "borderRadius"), Some('/')).unwrap_or_default();
    let mut out = quad(parts.first().map(String::as_str).unwrap_or(""));
    if let Some(vertical) = parts.get(1) {
        for (i, value) in quad(vertical).iter().enumerate() {
            if out[i] != *value {
                out[i] = format!("{} {value}", out[i]);
            }
        }
    }
    for (i, corner) in CORNERS.iter().enumerate() {
        let v = style(n, &format!("border{corner}Radius"));
        if !v.is_empty() {
            out[i] = v.into();
        }
    }
    out
}
fn geometry_patch(n: &Value, key: &str, value: &str) -> Value {
    let mut out = Map::new();
    for prefix in ["padding", "margin"] {
        if key.starts_with(prefix) {
            let mut sides = box_sides(n, prefix);
            match &key[prefix.len()..] {
                "" => sides = quad(if value == "unset" { "0px" } else { value }),
                "Inline" => {
                    let q = quad(value);
                    sides[3] = q[0].clone();
                    sides[1] = q[1].clone();
                }
                "Block" => {
                    let q = quad(value);
                    sides[0] = q[0].clone();
                    sides[2] = q[1].clone();
                }
                side => {
                    if let Some(i) = SIDES.iter().position(|s| *s == side) {
                        sides[i] = value.into();
                    } else {
                        out.insert(key.into(), json!(value));
                        return Value::Object(out);
                    }
                }
            }
            for suffix in ["", "Block", "Inline", "Top", "Right", "Bottom", "Left"] {
                out.insert(format!("{prefix}{suffix}"), json!("unset"));
            }
            for (i, side) in SIDES.iter().enumerate() {
                out.insert(format!("{prefix}{side}"), json!(sides[i]));
            }
            return Value::Object(out);
        }
    }
    if key == "borderRadius" {
        for corner in CORNERS {
            out.insert(format!("border{corner}Radius"), json!("unset"));
        }
    } else if let Some(i) = CORNERS
        .iter()
        .position(|c| key == format!("border{c}Radius"))
    {
        let mut corners = radius_values(n);
        corners[i] = value.into();
        out.insert("borderRadius".into(), json!("unset"));
        for (i, c) in CORNERS.iter().enumerate() {
            out.insert(format!("border{c}Radius"), json!(corners[i]));
        }
        return Value::Object(out);
    }
    if ["borderWidth", "borderStyle", "borderColor"].contains(&key) {
        let suffix = &key[6..];
        for side in SIDES {
            out.insert(format!("border{side}{suffix}"), json!("unset"));
        }
    }
    out.insert(key.into(), json!(value));
    Value::Object(out)
}
fn size_mode(n: &Value, parent: &Value, axis: &str) -> &'static str {
    let key = if axis == "x" { "width" } else { "height" };
    let value = style(n, key);
    if kind(n) == "artboard" {
        return if value == "fit-content" {
            "fit"
        } else {
            "fixed"
        };
    }
    if value.ends_with("px") {
        return "fixed";
    }
    let flex = style(parent, "display").contains("flex");
    let main = flex && (axis == "x") != style(parent, "flexDirection").contains("column");
    if value == "100%" || (main && px(style(n, "flexGrow")) > 0.0) {
        return "fill";
    }
    if flex
        && !main
        && value.is_empty()
        && style(n, "position") != "absolute"
        && (style(n, "alignSelf") == "stretch"
            || (style(n, "alignSelf").is_empty()
                && ["", "stretch"].contains(&style(parent, "alignItems"))))
    {
        return "fill";
    }
    if !flex
        && axis == "x"
        && value.is_empty()
        && !kind(n).starts_with("svg")
        && style(n, "position") != "absolute"
        && !style(n, "display").starts_with("inline")
    {
        return "fill";
    }
    if !value.is_empty() && !["auto", "fit-content", "max-content", "min-content"].contains(&value)
    {
        return "fixed";
    }
    "fit"
}
fn size_styles(n: &Value, parent: &Value, axis: &str, mode: &str, current: f64) -> Value {
    let key = if axis == "x" { "width" } else { "height" };
    let flex = style(parent, "display").contains("flex");
    let main = flex && (axis == "x") != style(parent, "flexDirection").contains("column");
    let mut out = Map::new();
    if kind(n) == "artboard" {
        out.insert(
            key.into(),
            json!(if mode == "fit" {
                "fit-content".into()
            } else {
                format!("{}px", fmt(current.max(1.0)))
            }),
        );
        return Value::Object(out);
    }
    match mode {
        "fixed" => {
            out.insert(key.into(), json!(format!("{}px", fmt(current.max(0.0)))));
            if main {
                out.insert("flexGrow".into(), json!("unset"));
                out.insert("flexBasis".into(), json!("unset"));
                out.insert("flexShrink".into(), json!("0"));
            }
        }
        "fit" => {
            out.insert(
                key.into(),
                json!(if flex { "unset" } else { "fit-content" }),
            );
            if main {
                out.insert("flexGrow".into(), json!("unset"));
                out.insert("flexBasis".into(), json!("auto"));
                out.insert("flexShrink".into(), json!("unset"));
            } else if flex {
                out.insert("alignSelf".into(), json!("start"));
            }
        }
        _ => {
            out.insert(key.into(), json!(if flex { "unset" } else { "100%" }));
            if main {
                out.insert("flexGrow".into(), json!("1"));
                out.insert("flexBasis".into(), json!("0px"));
                out.insert("flexShrink".into(), json!("1"));
            } else if flex {
                out.insert("alignSelf".into(), json!("stretch"));
            }
        }
    }
    Value::Object(out)
}

#[derive(Clone, Debug, PartialEq)]
struct Color {
    hex: String,
    alpha: f64,
}
fn parse_color(raw: &str) -> Option<Color> {
    let raw = raw.trim();
    if raw.eq_ignore_ascii_case("transparent") {
        return Some(Color {
            hex: "000000".into(),
            alpha: 0.0,
        });
    }
    if let Some(h) = raw.strip_prefix('#') {
        if !h.bytes().all(|c| c.is_ascii_hexdigit()) {
            return None;
        }
        let h = match h.len() {
            3 | 4 => h.chars().flat_map(|c| [c, c]).collect::<String>(),
            6 | 8 => h.into(),
            _ => return None,
        };
        let alpha = if h.len() == 8 {
            u8::from_str_radix(&h[6..], 16).ok()? as f64 / 255.0 * 100.0
        } else {
            100.0
        };
        return Some(Color {
            hex: h[..6].to_ascii_uppercase(),
            alpha,
        });
    }
    let low = raw.to_ascii_lowercase();
    let body = low
        .strip_prefix("rgb(")
        .or_else(|| low.strip_prefix("rgba("))?
        .strip_suffix(')')?;
    let fields = body
        .split(|c: char| c == ',' || c == '/' || c.is_whitespace())
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>();
    if !(3..=4).contains(&fields.len()) {
        return None;
    }
    let mut bytes = Vec::new();
    for f in &fields[..3] {
        let n = f.trim_end_matches('%').parse::<f64>().ok()?;
        if !n.is_finite() {
            return None;
        }
        bytes.push(
            (if f.ends_with('%') {
                n * 255.0 / 100.0
            } else {
                n
            })
            .round()
            .clamp(0.0, 255.0) as u8,
        );
    }
    let alpha = if let Some(f) = fields.get(3) {
        let n = f.trim_end_matches('%').parse::<f64>().ok()?;
        if !n.is_finite() {
            return None;
        }
        (if f.ends_with('%') { n } else { n * 100.0 }).clamp(0.0, 100.0)
    } else {
        100.0
    };
    Some(Color {
        hex: bytes.iter().map(|v| format!("{v:02X}")).collect(),
        alpha,
    })
}
fn color_string(hex: &str, alpha: f64) -> String {
    if alpha >= 100.0 {
        format!("#{}", hex.to_ascii_uppercase())
    } else {
        format!(
            "#{}{:02X}",
            hex.to_ascii_uppercase(),
            (alpha.clamp(0.0, 100.0) * 255.0 / 100.0).round() as u8
        )
    }
}
fn normalize_color(raw: &str, alpha: Option<f64>) -> String {
    let raw = raw.trim();
    let candidate =
        if matches!(raw.len(), 3 | 4 | 6 | 8) && raw.bytes().all(|b| b.is_ascii_hexdigit()) {
            format!("#{raw}")
        } else {
            raw.into()
        };
    parse_color(&candidate)
        .map(|c| color_string(&c.hex, alpha.unwrap_or(c.alpha)))
        .unwrap_or(candidate)
}

#[derive(Clone, Debug, PartialEq)]
struct Shadow {
    inset: bool,
    lengths: Vec<String>,
    color: String,
}
fn shadows(raw: &str) -> Result<Vec<Shadow>, String> {
    if ["", "none", "unset"].contains(&raw.trim()) {
        return Ok(vec![]);
    }
    split_css(raw, Some(','))?
        .into_iter()
        .map(|part| {
            let mut lengths = Vec::new();
            let mut inset = false;
            let mut color = None;
            for t in split_css(&part, None)? {
                if t.eq_ignore_ascii_case("inset") {
                    inset = true;
                } else if number_prefix(&t).is_some_and(|(_, u)| {
                    [
                        "", "px", "rem", "em", "vw", "vh", "vmin", "vmax", "pt", "cm", "mm", "in",
                        "ch", "ex",
                    ]
                    .contains(&u)
                }) || t.starts_with("calc(")
                {
                    lengths.push(t);
                } else if color.replace(t).is_some() {
                    return Err("Edit this shadow in the CSS field".into());
                }
            }
            if !(2..=4).contains(&lengths.len()) {
                return Err("A shadow needs two to four lengths".into());
            }
            Ok(Shadow {
                inset,
                lengths,
                color: color.unwrap_or_else(|| "currentColor".into()),
            })
        })
        .collect()
}
fn shadow_string(list: &[Shadow], text: bool) -> String {
    if list.is_empty() {
        return "unset".into();
    }
    list.iter()
        .map(|s| {
            format!(
                "{}{} {}",
                if s.inset && !text { "inset " } else { "" },
                s.lengths
                    .iter()
                    .take(if text { 3 } else { 4 })
                    .cloned()
                    .collect::<Vec<_>>()
                    .join(" "),
                s.color
            )
        })
        .collect::<Vec<_>>()
        .join(", ")
}
#[derive(Clone, Debug, PartialEq)]
struct Filter {
    name: String,
    arg: String,
}
fn filters(raw: &str) -> Result<Vec<Filter>, String> {
    if ["", "none", "unset"].contains(&raw.trim()) {
        return Ok(vec![]);
    }
    split_css(raw, None)?
        .into_iter()
        .map(|part| {
            let (name, arg) = part
                .split_once('(')
                .ok_or("Edit this filter in the CSS field")?;
            let arg = arg.strip_suffix(')').ok_or("Unclosed filter")?;
            Ok(Filter {
                name: name.into(),
                arg: arg.into(),
            })
        })
        .collect()
}
fn filter_string(list: &[Filter]) -> String {
    if list.is_empty() {
        "unset".into()
    } else {
        list.iter()
            .map(|f| format!("{}({})", f.name, f.arg))
            .collect::<Vec<_>>()
            .join(" ")
    }
}
fn filter_default(name: &str) -> &'static str {
    match name {
        "blur" => "4px",
        "hue-rotate" => "90deg",
        "brightness" | "contrast" => "120%",
        "saturate" => "150%",
        "drop-shadow" => "0px 4px 8px #00000040",
        _ => "100%",
    }
}
#[derive(Clone, Debug, PartialEq)]
struct Gradient {
    function: String,
    header: Option<String>,
    stops: Vec<(String, String)>,
}
fn gradient(raw: &str) -> Option<Gradient> {
    let (function, body) = raw.split_once('(')?;
    if !function.ends_with("gradient") {
        return None;
    }
    let body = body.strip_suffix(')')?;
    let mut parts = split_css(body, Some(',')).ok()?;
    if parts.len() < 2 {
        return None;
    }
    let first = parts.first()?;
    let header = if first.starts_with("to ")
        || first.starts_with("in ")
        || first.starts_with("from ")
        || first.starts_with("at ")
        || first.contains(" at ")
        || first.contains("circle")
        || first.contains("ellipse")
        || ["deg", "turn", "rad", "grad"].iter().any(|u| {
            first
                .split_whitespace()
                .next()
                .is_some_and(|v| v.ends_with(u))
        }) {
        Some(parts.remove(0))
    } else {
        None
    };
    let mut stops = Vec::new();
    for part in parts {
        let words = split_css(&part, None).ok()?;
        if words.is_empty() {
            return None;
        }
        stops.push((words[0].clone(), words[1..].join(" ")));
    }
    Some(Gradient {
        function: function.into(),
        header,
        stops,
    })
}
fn gradient_string(g: &Gradient) -> String {
    let mut parts = Vec::new();
    if let Some(h) = &g.header {
        parts.push(h.clone());
    }
    parts.extend(g.stops.iter().map(|(c, p)| {
        if p.is_empty() {
            c.clone()
        } else {
            format!("{c} {p}")
        }
    }));
    format!("{}({})", g.function, parts.join(", "))
}
fn gradient_angle(g: &mut Gradient, angle: &str) {
    let existing = g.header.clone().unwrap_or_default();
    let space = existing.find("in ").map(|i| existing[i..].to_owned());
    g.header = Some(format!(
        "{}{}",
        angle,
        space.map(|s| format!(" {s}")).unwrap_or_default()
    ));
}
fn image_url(raw: &str) -> Result<String, String> {
    let raw = raw.trim();
    if raw.is_empty() {
        return Err("Enter an image URL".into());
    }
    if !sheet_core::css::safe_image_url(raw) {
        return Err("Use an http(s), local asset, or data:image URL".into());
    }
    Ok(format!(
        "url(\"{}\")",
        raw.replace('\\', "\\\\").replace('"', "\\\"")
    ))
}
fn valid_token_name(name: &str) -> bool {
    name.starts_with("--")
        && name.len() > 2
        && name[2..]
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-')
}
fn attrs_of(n: &Value) -> Map<String, Value> {
    let source = if kind(n) == "svg" {
        n.get("attrs")
            .filter(|v| !v.is_null())
            .unwrap_or(&n["svg"]["attrs"])
    } else {
        &n["attrs"]
    };
    let mut out = source.as_object().cloned().unwrap_or_default();
    for pair in array(source) {
        if let (Some(k), Some(v)) = (pair.get(0).and_then(Value::as_str), pair.get(1)) {
            out.insert(k.into(), v.clone());
        }
    }
    // Older schema-7 SVG roots store a quoted attribute string.
    if let Some(raw) = source.as_str() {
        let mut rest = raw.trim();
        while !rest.is_empty() {
            let Some(eq) = rest.find('=') else { break };
            let key = rest[..eq].trim();
            rest = rest[eq + 1..].trim_start();
            let Some(q) = rest.chars().next() else { break };
            if q != '\'' && q != '"' {
                break;
            }
            rest = &rest[q.len_utf8()..];
            let Some(end) = rest.find(q) else { break };
            out.insert(key.into(), json!(decode_attr(&rest[..end])));
            rest = rest[end + q.len_utf8()..].trim_start();
        }
    }
    for key in ["src", "alt"] {
        if let Some(v) = n.get(key) {
            out.entry(key.to_owned()).or_insert_with(|| v.clone());
        }
    }
    out
}
fn decode_attr(v: &str) -> String {
    v.replace("&quot;", "\"")
        .replace("&apos;", "'")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&amp;", "&")
}
fn attr_value(n: &Value, key: &str) -> String {
    attrs_of(n)
        .get(key)
        .and_then(Value::as_str)
        .unwrap_or("")
        .into()
}
fn validate_attr(key: &str, value: &str) -> Result<(), String> {
    let low = key.to_ascii_lowercase();
    if key.is_empty()
        || !key
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | ':'))
        || low.starts_with("on")
        || ["srcdoc", "style"].contains(&low.as_str())
    {
        return Err("Use a safe attribute name; edit styles in CSS".into());
    }
    if value.chars().any(|c| c == '\0') {
        return Err("Attribute contains a null character".into());
    }
    if svg_paint(key) {
        sheet_core::css::assert_safe_value(key, value)?;
    }
    if ["src", "href", "xlink:href", "poster"].contains(&low.as_str())
        && !value.is_empty()
        && !value.starts_with('#')
        && !sheet_core::css::safe_image_url(value)
    {
        return Err("Use an http(s), local asset, image, or fragment URL".into());
    }
    Ok(())
}
fn svg_paint(key: &str) -> bool {
    [
        "fill",
        "stroke",
        "stroke-width",
        "stroke-linecap",
        "stroke-linejoin",
        "stroke-dasharray",
        "stroke-dashoffset",
        "stroke-miterlimit",
        "stroke-opacity",
        "fill-opacity",
        "fill-rule",
        "clip-rule",
    ]
    .contains(&key)
}
fn attribute_mutation(
    nodes: &[Value],
    key: &str,
    value: &str,
) -> Result<(&'static str, Value), String> {
    validate_attr(key, value)?;
    if !nodes.is_empty() && nodes.iter().all(|n| kind(n) == "svg-element") && svg_paint(key) {
        if value.trim().is_empty() {
            return Ok((
                "remove_styles",
                json!({"nodeIds":selected_ids(nodes),"properties":[camel(key)]}),
            ));
        }
        return Ok((
            "update_styles",
            json!({"updates":[{"nodeIds":selected_ids(nodes),"styles":{camel(key):value}}]}),
        ));
    }
    Ok((
        "set_node_attrs",
        json!({"updates":nodes.iter().map(|n|json!({"nodeId":id(n),"attrs":{key:if value.trim().is_empty(){Value::Null}else{json!(value)}}})).collect::<Vec<_>>()}),
    ))
}

#[derive(Clone, Default)]
struct Draft {
    baseline: Map<String, Value>,
    text: String,
    dirty: bool,
}
#[derive(Clone, Default)]
struct Context {
    file_id: String,
    page_id: String,
    ids: Vec<String>,
}
impl Context {
    fn key(&self) -> String {
        json!([self.file_id, self.page_id, self.ids]).to_string()
    }
    fn args(&self, mut value: Value) -> Value {
        if !self.file_id.is_empty() {
            value["fileId"] = json!(self.file_id);
        }
        value
    }
}
#[derive(Clone)]
struct Scrub {
    element: HtmlInputElement,
    context: Context,
    nodes: Vec<Value>,
    key: String,
    x: i32,
    original: String,
    pointer: i32,
}
#[derive(Default)]
struct InspectorState {
    initialized: bool,
    mode: String,
    code_format: String,
    context: String,
    expanded_padding: bool,
    expanded_radius: bool,
    css_open: bool,
    css_drafts: BTreeMap<String, Draft>,
    comment_drafts: BTreeMap<String, String>,
    scrub: Option<Scrub>,
    code_generation: u64,
    font_generation: u64,
    dialog_generation: u64,
    dialog_context: Option<Context>,
    previews: Vec<(Element, String, Option<String>)>,
    pending_comments: BTreeSet<String>,
}
thread_local! {static LOCAL:RefCell<InspectorState>=RefCell::new(InspectorState::default());}
fn context() -> Context {
    state::read(|s| Context {
        file_id: s
            .active_file_id
            .clone()
            .unwrap_or_else(|| id(&s.file).into()),
        page_id: s.file["activePageId"].as_str().unwrap_or("").into(),
        ids: s.selection.clone(),
    })
}
fn selected(ctx: &Context) -> Vec<Value> {
    ctx.ids.iter().filter_map(|id| state::node(id)).collect()
}
fn selected_ids(nodes: &[Value]) -> Vec<String> {
    nodes.iter().map(|n| id(n).into()).collect()
}
fn a(el: &Element, name: &str) -> String {
    el.get_attribute(&format!("data-inspector-{name}"))
        .unwrap_or_default()
}
fn action_attrs(action: &str, key: &str) -> String {
    format!(
        "data-inspector-action=\"{}\" data-inspector-key=\"{}\"",
        dom::esc(action),
        dom::esc(key)
    )
}
fn button(label: &str, action: &str, key: &str) -> String {
    format!(
        "<button type=\"button\" class=\"button\" {}>{}</button>",
        action_attrs(action, key),
        dom::esc(label)
    )
}
fn icon_button(icon: &str, label: &str, action: &str, key: &str, on: bool) -> String {
    format!(
        "<button type=\"button\" class=\"p-icon {}\" {} aria-label=\"{}\" title=\"{}\">{}</button>",
        if on { "on" } else { "" },
        action_attrs(action, key),
        dom::esc(label),
        dom::esc(label),
        dom::icon(icon)
    )
}
fn section(name: &str, title: &str, body: String, actions: String) -> String {
    format!("<section class=\"p-section\" data-inspector-section=\"{}\"><div class=\"p-head\"><span class=\"p-title\">{}</span><span class=\"p-actions\">{actions}</span></div><div class=\"p-body\">{body}</div></section>",dom::esc(name),dom::esc(title))
}
fn row(fields: Vec<String>) -> String {
    format!(
        "<div class=\"p-row{}\">{}</div>",
        match fields.len() {
            1 => " one",
            3 => " three",
            _ => "",
        },
        fields.join("")
    )
}
/// A field's label cell. `icon:name` draws a glyph; one- and two-letter labels use a narrow column.
fn label_cell(label: &str) -> (&'static str, String) {
    if let Some(name) = label.strip_prefix("icon:") {
        ("short", dom::icon(name))
    } else if !label.is_empty() && label.chars().count() <= 2 {
        ("short", dom::esc(label))
    } else {
        ("", dom::esc(label))
    }
}
fn field(key: &str, label: &str, value: Option<String>, disabled: bool) -> String {
    let (size, label) = label_cell(label);
    format!("<label class=\"p-field {}\" title=\"{}\"><span class=\"p-label {size}\" data-inspector-scrub=\"{}\">{}</span><input {} value=\"{}\" placeholder=\"{}\" aria-label=\"{}\" spellcheck=\"false\" {}></label>",if disabled{"disabled"}else{""},dom::esc(key),dom::esc(key),label,action_attrs("field",key),dom::esc(value.as_deref().unwrap_or("")),if value.is_none(){"Mixed"}else{""},dom::esc(key),if disabled{"disabled"}else{""})
}
fn style_field(nodes: &[Value], key: &str, label: &str) -> String {
    field(key, label, same(nodes, key), false)
}
fn select_field(
    action: &str,
    key: &str,
    label: &str,
    value: Option<String>,
    choices: &[(&str, &str)],
) -> String {
    let mut options = String::new();
    if value.is_none() {
        options.push_str("<option value=\"\" disabled selected>Mixed</option>");
    }
    if let Some(value) = &value {
        if !value.is_empty() && !choices.iter().any(|(v, _)| v == value) {
            options += &format!(
                "<option selected value=\"{}\">{}</option>",
                dom::esc(value),
                dom::esc(value)
            );
        }
    }
    for (v, l) in choices {
        options += &format!(
            "<option value=\"{}\" {}>{}</option>",
            dom::esc(v),
            if value.as_deref() == Some(v) {
                "selected"
            } else {
                ""
            },
            dom::esc(l)
        );
    }
    let (size, label) = label_cell(label);
    format!("<label class=\"p-field select\" title=\"{}\"><span class=\"p-label {size}\">{}</span><select {} aria-label=\"{}\">{options}</select></label>",dom::esc(key),label,action_attrs(action,key),dom::esc(key))
}
fn choice(nodes: &[Value], key: &str, label: &str, choices: &[(&str, &str)]) -> String {
    select_field("field", key, label, same(nodes, key), choices)
}
fn check(label: &str, action: &str, key: &str, on: bool) -> String {
    format!(
        "<label class=\"p-check\"><input type=\"checkbox\" {} {}>{}</label>",
        action_attrs(action, key),
        if on { "checked" } else { "" },
        dom::esc(label)
    )
}
fn color_row(key: &str, value: Option<String>) -> String {
    let color = value.as_deref().and_then(parse_color);
    let hex = color
        .as_ref()
        .map(|c| c.hex.clone())
        .unwrap_or_else(|| value.clone().unwrap_or_default());
    let picker = color
        .as_ref()
        .map(|c| {
            format!(
                "<input type=\"color\" value=\"#{}\" {} aria-label=\"Pick {}\">",
                c.hex,
                action_attrs("color-picker", key),
                dom::esc(key)
            )
        })
        .unwrap_or_default();
    let alpha = color
        .as_ref()
        .map(|c| {
            format!(
                "<input class=\"p-alpha\" {} value=\"{}%\" aria-label=\"Color opacity\">",
                action_attrs("color-alpha", key),
                fmt(c.alpha)
            )
        })
        .unwrap_or_else(|| "<span></span>".into());
    format!("<div class=\"p-color\" data-inspector-color=\"{}\"><span class=\"p-swatch\"><i data-inspector-swatch=\"{}\"></i>{picker}</span><input class=\"p-hex\" {} value=\"{}\" placeholder=\"{}\" aria-label=\"{} color\" spellcheck=\"false\">{alpha}{}{}</div>",dom::esc(key),dom::esc(value.as_deref().unwrap_or("transparent")),action_attrs("color-hex",key),dom::esc(&hex),if value.is_none(){"Mixed"}else{"CSS color"},dom::esc(key),icon_button("tokens","Use design token","color-tokens",key,false),icon_button("eyedropper","Pick screen color","eyedropper",key,false))
}
fn hydrate_swatches(root: &Element) {
    let tokens = state::read(|state| array(&state.file["tokens"]).to_vec());
    if let Ok(list) = root.query_selector_all("[data-inspector-swatch]") {
        for i in 0..list.length() {
            if let Some(el) = list.item(i).and_then(|n| n.dyn_into::<HtmlElement>().ok()) {
                for token in &tokens {
                    let name = s(token, "name");
                    let value = s(token, "value");
                    if valid_token_name(name)
                        && sheet_core::css::assert_safe_value(name, value).is_ok()
                    {
                        let _ = el.style().set_property(name, value);
                    }
                }
                let _ = el
                    .style()
                    .set_property("background-color", &a(&el, "swatch"));
            }
        }
    }
}

/// Bind once; render never attaches listeners to transient descendants.
pub fn init() {
    if LOCAL.with(|s| {
        let mut s = s.borrow_mut();
        if s.initialized {
            true
        } else {
            s.initialized = true;
            false
        }
    }) {
        return;
    }
    for container in ["inspector", "theme-tab", "dialog"] {
        if let Some(el) = dom::el(container) {
            dom::listen(el.as_ref(), "click", on_click);
            dom::listen(el.as_ref(), "change", on_change);
            dom::listen(el.as_ref(), "input", on_input);
            dom::listen(el.as_ref(), "keydown", on_keydown);
            dom::listen(el.as_ref(), "focusout", |_| {
                let callback = wasm_bindgen::closure::Closure::once_into_js(|| {
                    render("focusout");
                    render_tokens();
                });
                let _ = dom::window().set_timeout_with_callback_and_timeout_and_arguments_0(
                    callback.unchecked_ref(),
                    0,
                );
            });
        }
    }
    if let Some(panel) = dom::el("inspector") {
        dom::listen(panel.as_ref(), "pointerdown", start_scrub);
    }
    dom::listen(dom::document().as_ref(), "pointermove", move_scrub);
    dom::listen(dom::document().as_ref(), "pointerup", end_scrub);
    dom::listen(dom::document().as_ref(), "pointercancel", cancel_scrub);
}

pub fn toggle_code() {
    LOCAL.with(|s| {
        let mut s = s.borrow_mut();
        s.mode = if s.mode == "code" { "design" } else { "code" }.into();
    });
    render("inspector-mode");
}
pub fn open_comments() {
    LOCAL.with(|s| s.borrow_mut().mode = "comments".into());
    if let Some(app) = dom::el("app") {
        let _ = app.class_list().add_1("inspector-open");
    }
    render("inspector-mode");
}

pub fn render(reason: &str) {
    let Some(panel) = dom::el("inspector") else {
        return;
    };
    let ctx = context();
    let key = ctx.key();
    let same_context = LOCAL.with(|s| s.borrow().context == key);
    if !same_context {
        restore_previews();
    }
    let active = dom::document().active_element();
    if same_context
        && !reason.starts_with("inspector-")
        && active.as_ref().is_some_and(|el| {
            panel.contains(Some(el)) && el.matches("input,textarea,select").unwrap_or(false)
        })
    {
        return;
    }
    if LOCAL.with(|s| s.borrow().scrub.is_some()) {
        return;
    }
    let nodes = selected(&ctx);
    let scroll = panel.scroll_top();
    LOCAL.with(|s| s.borrow_mut().context = key);
    let mode = LOCAL.with(|s| s.borrow().mode.clone());
    let body = if mode == "comments" {
        comments_panel(&ctx, &nodes, true)
    } else if mode == "code" {
        code_panel(&ctx, &nodes)
    } else if nodes.is_empty() {
        page_panel(&ctx)
    } else {
        design_panel(&ctx, &nodes)
    };
    panel.set_inner_html(&body);
    panel.set_scroll_top(scroll);
    hydrate_swatches(&panel);
    if let Some(label) = dom::query(".inspector-hint") {
        label.set_text_content(Some(match mode.as_str() {
            "comments" => "Comments",
            "code" => "Code",
            _ => "Design",
        }));
    }
    if mode == "code" {
        load_code(&ctx, &nodes);
    }
}

fn measured(n: &Value, key: &str) -> f64 {
    crate::canvas::element_for(id(n))
        .and_then(|el| dom::window().get_computed_style(&el).ok().flatten())
        .and_then(|s| s.get_property_value(&kebab(key)).ok())
        .and_then(|v| number_prefix(&v).map(|n| n.0))
        .unwrap_or_else(|| px(style(n, key)))
}
fn offset(n: &Value) -> (f64, f64) {
    if kind(n) == "artboard" {
        return (px(style(n, "left")), px(style(n, "top")));
    }
    if let Some(el) = crate::canvas::element_for(id(n)) {
        if let Some(html) = el.dyn_ref::<HtmlElement>() {
            return (html.offset_left() as f64, html.offset_top() as f64);
        }
        if let Some(p) = el.parent_element() {
            let r = el.get_bounding_client_rect();
            let p = p.get_bounding_client_rect();
            let zoom = crate::canvas::zoom().max(0.001);
            return ((r.x() - p.x()) / zoom, (r.y() - p.y()) / zoom);
        }
    }
    (px(style(n, "left")), px(style(n, "top")))
}
fn common_computed(nodes: &[Value], f: impl Fn(&Value) -> String) -> Option<String> {
    let first = nodes.first().map(&f).unwrap_or_default();
    nodes.iter().all(|n| f(n) == first).then_some(first)
}
fn layout_section(nodes: &[Value]) -> String {
    let free = nodes
        .iter()
        .all(|n| kind(n) == "artboard" || style(n, "position") == "absolute");
    let x = common_computed(nodes, |n| {
        if free {
            style(n, "left").into()
        } else {
            fmt(offset(n).0)
        }
    });
    let y = common_computed(nodes, |n| {
        if free {
            style(n, "top").into()
        } else {
            fmt(offset(n).1)
        }
    });
    let mut body = row(vec![
        field("left", "X", x, !free),
        field("top", "Y", y, !free),
    ]);
    for (axis, key, label) in [("x", "width", "W"), ("y", "height", "H")] {
        let value = common_computed(nodes, |n| {
            let stored = style(n, key);
            if stored.is_empty() {
                fmt(measured(n, key))
            } else {
                stored.into()
            }
        });
        let mode = common_computed(nodes, |n| {
            size_mode(n, &state::parent(id(n)).unwrap_or(Value::Null), axis).into()
        });
        let mut choices = vec![("fixed", "Fixed"), ("fit", "Fit content")];
        if nodes.iter().all(|n| kind(n) != "artboard") {
            choices.push(("fill", "Fill container"));
        }
        body += &row(vec![
            field(key, label, value, false),
            select_field("size-mode", axis, "", mode, &choices),
        ]);
    }
    body += &row(vec![
        style_field(nodes, "rotate", "icon:rotate"),
        format!(
            "<div class=\"p-seg transform\">{}{}{}</div>",
            icon_button("rotate90", "Rotate 90°", "rotate90", "", false),
            icon_button("flipH", "Flip horizontally", "flip", "x", false),
            icon_button("flipV", "Flip vertically", "flip", "y", false),
        ),
    ]);
    body += &row(vec![
        style_field(nodes, "minWidth", "Min W"),
        style_field(nodes, "maxWidth", "Max W"),
    ]);
    body += &row(vec![
        style_field(nodes, "minHeight", "Min H"),
        style_field(nodes, "maxHeight", "Max H"),
    ]);
    body += &row(vec![
        style_field(nodes, "aspectRatio", "Ratio"),
        style_field(nodes, "zIndex", "Z"),
    ]);
    if nodes
        .iter()
        .all(|n| kind(n) != "artboard" && !kind(n).starts_with("svg"))
    {
        body += &check("Absolute position", "absolute", "", free);
        body += &button("Wrap in flex", "wrap-flex", "");
    }
    let actions = icon_button("fitContent", "Fit both axes", "size-both", "fit", false)
        + &icon_button(
            "fillContainer",
            "Fill both axes",
            "size-both",
            "fill",
            false,
        );
    section("layout", "Layout", body, actions)
}
fn layout_flow(nodes: &[Value]) -> String {
    let all_flex = nodes.iter().all(|n| style(n, "display").contains("flex"));
    let mut body = row(vec![
        choice(
            nodes,
            "display",
            "",
            &[
                ("", "Default"),
                ("block", "Block"),
                ("flex", "Flex"),
                ("inline-flex", "Inline flex"),
                ("grid", "Grid"),
                ("inline-grid", "Inline grid"),
                ("inline-block", "Inline block"),
                ("none", "None"),
            ],
        ),
        choice(
            nodes,
            "overflow",
            "",
            &[
                ("", "Visible"),
                ("clip", "Clip"),
                ("auto", "Scroll as needed"),
                ("scroll", "Scroll"),
            ],
        ),
    ]);
    if all_flex {
        body += &row(vec![
            choice(
                nodes,
                "flexDirection",
                "",
                &[
                    ("", "Row"),
                    ("row", "Row"),
                    ("column", "Column"),
                    ("row-reverse", "Row reverse"),
                    ("column-reverse", "Column reverse"),
                ],
            ),
            choice(
                nodes,
                "flexWrap",
                "",
                &[
                    ("", "No wrap"),
                    ("wrap", "Wrap"),
                    ("wrap-reverse", "Wrap reverse"),
                ],
            ),
        ]);
        let column = nodes
            .first()
            .is_some_and(|n| style(n, "flexDirection").contains("column"));
        let mut cells = String::new();
        for y in ["start", "center", "end"] {
            for x in ["start", "center", "end"] {
                let (main, cross) = if column { (y, x) } else { (x, y) };
                let on = nodes
                    .iter()
                    .all(|n| style(n, "justifyContent") == main && style(n, "alignItems") == cross);
                cells+=&format!("<button type=\"button\" {} class=\"{}\" aria-label=\"Align {y} {x}\"></button>",action_attrs("align",&format!("{main}|{cross}")),if on{"on"}else{""});
            }
        }
        body+=&format!("<div class=\"p-flex\"><div class=\"p-align {}\">{cells}</div><div class=\"p-flex-side\">{}{}</div></div>",if column{"column"}else{""},style_field(nodes,"gap","Gap"),button("Space between","between",""));
        body += &choice(
            nodes,
            "justifyContent",
            "Justify",
            &[
                ("", "Start"),
                ("start", "Start"),
                ("center", "Center"),
                ("end", "End"),
                ("space-between", "Space between"),
                ("space-around", "Space around"),
                ("space-evenly", "Space evenly"),
            ],
        );
        body += &choice(
            nodes,
            "alignItems",
            "Align",
            &[
                ("", "Stretch"),
                ("stretch", "Stretch"),
                ("start", "Start"),
                ("center", "Center"),
                ("end", "End"),
                ("baseline", "Baseline"),
            ],
        );
        body += &choice(
            nodes,
            "alignContent",
            "Content",
            &[
                ("", "Normal"),
                ("start", "Start"),
                ("center", "Center"),
                ("end", "End"),
                ("stretch", "Stretch"),
                ("space-between", "Space between"),
                ("space-around", "Space around"),
            ],
        );
    } else if nodes.iter().all(|n| style(n, "display").contains("grid")) {
        body += &style_field(nodes, "gridTemplateColumns", "Cols");
        body += &style_field(nodes, "gridTemplateRows", "Rows");
        body += &style_field(nodes, "gridAutoFlow", "Flow");
    } else {
        body += &button("Add flex layout", "add-flex", "");
    }
    body += &row(vec![
        style_field(nodes, "rowGap", "Row"),
        style_field(nodes, "columnGap", "Col"),
    ]);
    let expanded = LOCAL.with(|s| s.borrow().expanded_padding);
    if expanded {
        for indices in [[3, 0], [1, 2]] {
            body += &row(indices
                .into_iter()
                .map(|i| {
                    field(
                        &format!("padding{}", SIDES[i]),
                        SIDES[i],
                        common_computed(nodes, |n| box_sides(n, "padding")[i].clone()),
                        false,
                    )
                })
                .collect());
        }
    } else {
        body += &row(vec![
            field(
                "paddingInline",
                "Pad X",
                common_computed(nodes, |n| {
                    let v = box_sides(n, "padding");
                    if v[3] == v[1] {
                        v[3].clone()
                    } else {
                        format!("{} {}", v[3], v[1])
                    }
                }),
                false,
            ),
            field(
                "paddingBlock",
                "Pad Y",
                common_computed(nodes, |n| {
                    let v = box_sides(n, "padding");
                    if v[0] == v[2] {
                        v[0].clone()
                    } else {
                        format!("{} {}", v[0], v[2])
                    }
                }),
                false,
            ),
        ]);
    }
    body += &button(
        if expanded {
            "Pair padding"
        } else {
            "Individual padding"
        },
        "padding-toggle",
        "",
    );
    let actions = if all_flex {
        icon_button("minus", "Remove flex layout", "remove-flex", "", false)
    } else {
        String::new()
    };
    section("flow", "Auto layout", body, actions)
}
fn spacing_section(nodes: &[Value]) -> String {
    let mut body = String::new();
    for indices in [[0, 1], [2, 3]] {
        body += &row(indices
            .into_iter()
            .map(|i| {
                field(
                    &format!("margin{}", SIDES[i]),
                    SIDES[i],
                    common_computed(nodes, |n| box_sides(n, "margin")[i].clone()),
                    false,
                )
            })
            .collect());
    }
    body += &row(vec![
        style_field(nodes, "flexGrow", "Grow"),
        style_field(nodes, "flexShrink", "Shrink"),
    ]);
    body += &style_field(nodes, "flexBasis", "Basis");
    body += &choice(
        nodes,
        "alignSelf",
        "Self",
        &[
            ("", "Auto"),
            ("auto", "Auto"),
            ("start", "Start"),
            ("center", "Center"),
            ("end", "End"),
            ("stretch", "Stretch"),
            ("baseline", "Baseline"),
        ],
    );
    body += &row(vec![
        style_field(nodes, "gridColumn", "Col"),
        style_field(nodes, "gridRow", "Row"),
    ]);
    body += &style_field(nodes, "order", "Order");
    section("spacing", "Spacing & flex item", body, String::new())
}
fn radius_section(nodes: &[Value]) -> String {
    let expanded = LOCAL.with(|s| s.borrow().expanded_radius)
        || nodes.iter().any(|n| {
            let c = radius_values(n);
            c.iter().any(|v| v != &c[0])
        });
    let body = if expanded {
        [[0, 1], [3, 2]]
            .iter()
            .map(|indices| {
                row(indices
                    .iter()
                    .map(|i| {
                        field(
                            &format!("border{}Radius", CORNERS[*i]),
                            ["TL", "TR", "BR", "BL"][*i],
                            common_computed(nodes, |n| radius_values(n)[*i].clone()),
                            false,
                        )
                    })
                    .collect())
            })
            .collect()
    } else {
        let value = common_computed(nodes, |n| radius_values(n)[0].clone());
        let num = value.as_deref().map(px).unwrap_or(0.0);
        format!("<div class=\"p-row slider\"><input type=\"range\" min=\"0\" max=\"200\" value=\"{}\" {} aria-label=\"Corner radius\">{}</div>",fmt(num.clamp(0.0,200.0)),action_attrs("radius-slider","borderRadius"),field("borderRadius","",value,false))
    };
    section(
        "radius",
        "Radius",
        body,
        icon_button(
            "corners",
            "Independent corners",
            "radius-toggle",
            "",
            expanded,
        ),
    )
}
fn blending_section(nodes: &[Value]) -> String {
    let opacity = same(nodes, "opacity").map(|v| {
        if v.is_empty() {
            "100%".into()
        } else if is_number(&v) {
            format!("{}%", fmt(px(&v) * 100.0))
        } else {
            v
        }
    });
    let choices = BLENDS.iter().map(|v| (*v, *v)).collect::<Vec<_>>();
    let body = row(vec![
        field("opacity", "icon:opacity", opacity, false),
        select_field(
            "field",
            "mixBlendMode",
            "",
            same(nodes, "mixBlendMode").map(|v| if v.is_empty() { "normal".into() } else { v }),
            &choices,
        ),
    ]);
    section(
        "blending",
        "Blending",
        body,
        icon_button(
            "eye",
            "Toggle visibility",
            "visibility",
            "",
            nodes.iter().all(|n| n["hidden"] == true),
        ) + &icon_button(
            "lock",
            "Toggle lock",
            "lock",
            "",
            nodes.iter().all(|n| n["locked"] == true),
        ),
    )
}
fn fill_section(nodes: &[Value]) -> String {
    let text = nodes.iter().all(|n| kind(n) == "text");
    let key = if text { "color" } else { "backgroundColor" };
    let mut body = color_row(key, same(nodes, key));
    if !text {
        body += &row(vec![
            button("Solid", "fill-type", "solid"),
            button("Gradient", "fill-type", "gradient"),
            button("Image", "fill-type", "image"),
        ]);
        let background = same(nodes, "backgroundImage");
        if let Some(g) = background.as_deref().and_then(gradient) {
            body += &field("backgroundImage", "CSS", background.clone(), false);
            if g.function.ends_with("linear-gradient") {
                body += &field(
                    "gradient:angle",
                    "Angle",
                    Some(
                        g.header
                            .as_deref()
                            .and_then(|h| h.split_whitespace().next())
                            .filter(|s| number_prefix(s).is_some())
                            .unwrap_or("180deg")
                            .into(),
                    ),
                    false,
                );
            }
            for (i, (color, pos)) in g.stops.iter().enumerate() {
                body += &format!(
                    "<div class=\"p-stop\">{}{}{}</div>",
                    color_row(&format!("gradient:color:{i}"), Some(color.clone())),
                    row(vec![
                        field(
                            &format!("gradient:pos:{i}"),
                            "Stop",
                            Some(pos.clone()),
                            false
                        ),
                        button("Remove", "gradient-remove", &i.to_string())
                    ]),
                    ""
                );
            }
            body += &button("Add stop", "gradient-add", "");
        } else if background.as_ref().is_some_and(|v| v.starts_with("url(")) {
            let url = background
                .as_deref()
                .unwrap_or("")
                .strip_prefix("url(")
                .and_then(|s| s.strip_suffix(')'))
                .unwrap_or("")
                .trim()
                .trim_matches(['\'', '"']);
            body += &field("image-url", "URL", Some(url.into()), false);
        } else {
            body += &field("backgroundImage", "Image", background, false);
        }
        body += &choice(
            nodes,
            "backgroundSize",
            "Fit",
            &[
                ("", "Default"),
                ("cover", "Fill"),
                ("contain", "Fit"),
                ("100% 100%", "Stretch"),
                ("auto", "Original"),
            ],
        );
        body += &style_field(nodes, "backgroundPosition", "Pos");
        body += &choice(
            nodes,
            "backgroundRepeat",
            "Repeat",
            &[
                ("", "Default"),
                ("no-repeat", "No repeat"),
                ("repeat", "Repeat"),
                ("repeat-x", "Repeat X"),
                ("repeat-y", "Repeat Y"),
                ("space", "Space"),
                ("round", "Round"),
            ],
        );
    }
    section(
        "fill",
        if text { "Text color" } else { "Fill" },
        body,
        icon_button("plus", "Add fill", "add-fill", "", false)
            + &icon_button("minus", "Remove fill", "remove-fill", "", false),
    )
}
fn text_section(nodes: &[Value]) -> String {
    let text = common_computed(nodes, |n| s(n, "text").into());
    let mut body=format!("<textarea class=\"comment-input\" {} aria-label=\"Text content\" placeholder=\"{}\">{}</textarea>",action_attrs("text-content",""),if text.is_none(){"Mixed text"}else{"Text"},dom::esc(text.as_deref().unwrap_or("")));
    body += &row(vec![
        style_field(nodes, "fontFamily", "Font"),
        button("Browse fonts", "font-picker", ""),
    ]);
    body += &row(vec![
        style_field(nodes, "fontWeight", "Weight"),
        choice(
            nodes,
            "fontStyle",
            "",
            &[
                ("", "Normal"),
                ("normal", "Normal"),
                ("italic", "Italic"),
                ("oblique", "Oblique"),
            ],
        ),
    ]);
    body += &row(vec![
        style_field(nodes, "fontSize", "Size"),
        style_field(nodes, "lineHeight", "Line"),
    ]);
    body += &row(vec![
        style_field(nodes, "letterSpacing", "Track"),
        style_field(nodes, "wordSpacing", "Word"),
    ]);
    body += &row(vec![
        choice(
            nodes,
            "textAlign",
            "",
            &[
                ("", "Start"),
                ("left", "Left"),
                ("center", "Center"),
                ("right", "Right"),
                ("justify", "Justify"),
            ],
        ),
        select_field(
            "vertical-align",
            "",
            "",
            common_computed(nodes, |n| {
                if style(n, "display") == "flex" {
                    style(n, "justifyContent").into()
                } else {
                    "start".into()
                }
            }),
            &[("start", "Top"), ("center", "Middle"), ("end", "Bottom")],
        ),
    ]);
    body += &choice(
        nodes,
        "textTransform",
        "Case",
        &[
            ("", "As typed"),
            ("uppercase", "UPPERCASE"),
            ("lowercase", "lowercase"),
            ("capitalize", "Title Case"),
        ],
    );
    body += &choice(
        nodes,
        "whiteSpace",
        "Wrap",
        &[
            ("", "Default wrapping"),
            ("normal", "Normal"),
            ("pre-wrap", "Preserve & wrap"),
            ("pre", "Preserve one line"),
            ("nowrap", "No wrap"),
            ("break-spaces", "Break spaces"),
        ],
    );
    body += &check(
        "Truncate with ellipsis",
        "truncate",
        "",
        nodes.iter().all(|n| style(n, "textOverflow") == "ellipsis"),
    );
    body += &choice(
        nodes,
        "textDecorationLine",
        "Decor",
        &[
            ("", "No decoration"),
            ("underline", "Underline"),
            ("line-through", "Strikethrough"),
            ("overline", "Overline"),
            ("underline line-through", "Underline & strike"),
        ],
    );
    body += &row(vec![
        style_field(nodes, "textDecorationThickness", "Thick"),
        style_field(nodes, "textUnderlineOffset", "Offset"),
    ]);
    body += &choice(
        nodes,
        "textDecorationStyle",
        "Style",
        &[
            ("", "Solid"),
            ("solid", "Solid"),
            ("double", "Double"),
            ("dotted", "Dotted"),
            ("dashed", "Dashed"),
            ("wavy", "Wavy"),
        ],
    );
    body += &color_row("textDecorationColor", same(nodes, "textDecorationColor"));
    body += &style_field(nodes, "textIndent", "Indent");
    body += &style_field(nodes, "fontFeatureSettings", "Feature");
    body += &style_field(nodes, "fontVariationSettings", "Axes");
    section("text", "Typography", body, String::new())
}
fn border_section(nodes: &[Value]) -> String {
    if nodes.iter().all(|n| kind(n) == "text") {
        let body = style_field(nodes, "WebkitTextStrokeWidth", "Width")
            + &color_row(
                "WebkitTextStrokeColor",
                same(nodes, "WebkitTextStrokeColor"),
            );
        return section(
            "stroke",
            "Text stroke",
            body,
            icon_button("plus", "Add text stroke", "add-stroke", "", false)
                + &icon_button("minus", "Remove text stroke", "remove-stroke", "", false),
        );
    }
    let choices = [
        ("", "Default"),
        ("solid", "Solid"),
        ("dashed", "Dashed"),
        ("dotted", "Dotted"),
        ("double", "Double"),
        ("groove", "Groove"),
        ("ridge", "Ridge"),
        ("inset", "Inset"),
        ("outset", "Outset"),
        ("none", "None"),
    ];
    let mut body = row(vec![
        style_field(nodes, "borderWidth", "Width"),
        choice(nodes, "borderStyle", "", &choices),
    ]) + &color_row("borderColor", same(nodes, "borderColor"));
    body.push_str("<details><summary>Individual borders</summary><div class=\"p-body\">");
    for side in SIDES {
        body += &format!("<span class=\"muted\">{side}</span>");
        body += &row(vec![
            style_field(nodes, &format!("border{side}Width"), "Width"),
            choice(nodes, &format!("border{side}Style"), "", &choices),
        ]);
        body += &color_row(
            &format!("border{side}Color"),
            same(nodes, &format!("border{side}Color")),
        );
    }
    body.push_str("</div></details>");
    section(
        "border",
        "Border",
        body,
        icon_button("plus", "Add border", "add-border", "", false)
            + &icon_button("minus", "Remove border", "remove-border", "", false),
    )
}
fn outline_section(nodes: &[Value]) -> String {
    let body = row(vec![
        style_field(nodes, "outlineWidth", "Width"),
        style_field(nodes, "outlineOffset", "Offset"),
    ]) + &choice(
        nodes,
        "outlineStyle",
        "Style",
        &[
            ("", "Default"),
            ("solid", "Solid"),
            ("dashed", "Dashed"),
            ("dotted", "Dotted"),
            ("double", "Double"),
            ("none", "None"),
        ],
    ) + &color_row("outlineColor", same(nodes, "outlineColor"));
    section(
        "outline",
        "Outline",
        body,
        icon_button("plus", "Add outline", "add-outline", "", false)
            + &icon_button("minus", "Remove outline", "remove-outline", "", false),
    )
}
fn shadow_section(nodes: &[Value], prop: &str, inset: bool) -> String {
    let shared = same(nodes, prop);
    let list = shared.as_deref().and_then(|raw| shadows(raw).ok());
    let text = prop == "textShadow";
    let mut body = String::new();
    if let Some(list) = list {
        for (index, shadow) in list.iter().enumerate().filter(|(_, s)| s.inset == inset) {
            body.push_str("<div class=\"p-shadow\">");
            body += &row(["X", "Y", "Blur", "Spread"]
                .iter()
                .take(if text { 3 } else { 4 })
                .enumerate()
                .map(|(i, label)| {
                    field(
                        &format!("shadow:{prop}:{index}:{i}"),
                        label,
                        Some(
                            shadow
                                .lengths
                                .get(i)
                                .cloned()
                                .unwrap_or_else(|| "0px".into()),
                        ),
                        false,
                    )
                })
                .collect());
            body += &format!(
                "<div class=\"p-row with-remove\">{}{}</div>",
                color_row(
                    &format!("shadow:{prop}:{index}:color"),
                    Some(shadow.color.clone())
                ),
                icon_button(
                    "minus",
                    "Remove shadow",
                    "shadow-remove",
                    &format!("{prop}:{index}"),
                    false
                )
            );
            body.push_str("</div>");
        }
    }
    if !inset {
        body += &field(prop, "CSS", shared, false);
    }
    section(
        if inset { "inner-shadow" } else { prop },
        if inset {
            "Inner shadow"
        } else if text {
            "Text shadow"
        } else {
            "Shadow"
        },
        body,
        icon_button(
            "plus",
            "Add shadow",
            "shadow-add",
            &format!("{prop}:{}", if inset { "inset" } else { "drop" }),
            false,
        ),
    )
}
fn filters_section(nodes: &[Value]) -> String {
    let mut body = String::new();
    for prop in ["filter", "backdropFilter"] {
        body += &format!(
            "<span class=\"muted\">{}</span>",
            if prop == "filter" {
                "Layer"
            } else {
                "Backdrop"
            }
        );
        let value = same(nodes, prop);
        if let Some(list) = value.as_deref().and_then(|raw| filters(raw).ok()) {
            for (i, f) in list.iter().enumerate() {
                body += &format!(
                    "<div class=\"p-row filter\">{}{}{}</div>",
                    select_field(
                        "filter-type",
                        &format!("{prop}:{i}"),
                        "",
                        Some(f.name.clone()),
                        &FILTERS.iter().map(|v| (*v, *v)).collect::<Vec<_>>()
                    ),
                    field(
                        &format!("filter:{prop}:{i}"),
                        "",
                        Some(f.arg.clone()),
                        false
                    ),
                    icon_button(
                        "minus",
                        "Remove filter",
                        "filter-remove",
                        &format!("{prop}:{i}"),
                        false
                    )
                );
            }
        }
        body += &field(prop, "CSS", value, false);
        body += &button(
            if prop == "filter" {
                "Add layer filter"
            } else {
                "Add backdrop filter"
            },
            "filter-add",
            prop,
        );
    }
    section("filters", "Filters", body, String::new())
}
fn attrs_section(nodes: &[Value]) -> String {
    let svg = nodes.iter().all(|n| kind(n).starts_with("svg"));
    let mut keys = BTreeSet::new();
    for n in nodes {
        keys.extend(attrs_of(n).keys().cloned());
    }
    if svg {
        for k in [
            "fill",
            "stroke",
            "stroke-width",
            "stroke-linecap",
            "stroke-linejoin",
            "stroke-dasharray",
            "fill-opacity",
            "stroke-opacity",
        ] {
            keys.insert(k.into());
        }
        if nodes.iter().all(|n| kind(n) == "svg") {
            for k in ["viewBox", "preserveAspectRatio"] {
                keys.insert(k.into());
            }
        }
        if let Some(n) = nodes.first() {
            for k in match s(n, "tag") {
                "path" => vec!["d", "pathLength"],
                "rect" => vec!["x", "y", "width", "height", "rx", "ry"],
                "circle" => vec!["cx", "cy", "r"],
                "ellipse" => vec!["cx", "cy", "rx", "ry"],
                "line" => vec!["x1", "y1", "x2", "y2"],
                "polygon" | "polyline" => vec!["points"],
                "use" => vec!["href", "x", "y"],
                _ => vec![],
            } {
                keys.insert(k.into());
            }
        }
    } else if nodes
        .iter()
        .any(|n| kind(n) == "image" || s(n, "tag") == "img" || attrs_of(n).contains_key("src"))
    {
        keys.insert("src".into());
        keys.insert("alt".into());
    }
    let mut body = String::new();
    for key in keys {
        let value = common_computed(nodes, |n| attr_value(n, &key));
        let field_key = format!("attr:{key}");
        if ["fill", "stroke", "stop-color", "flood-color"].contains(&key.as_str()) {
            body += &format!("<span class=\"muted\">{}</span>", dom::esc(&key));
            body += &color_row(&field_key, value);
        } else {
            body += &field(&field_key, &key, value, false);
        }
    }
    if !svg {
        body += &choice(
            nodes,
            "objectFit",
            "Fit",
            &[
                ("", "Default"),
                ("cover", "Fill"),
                ("contain", "Fit"),
                ("fill", "Stretch"),
                ("none", "Original"),
                ("scale-down", "Scale down"),
            ],
        );
        body += &style_field(nodes, "objectPosition", "Pos");
    }
    body += &button("Add attribute", "attr-add", "");
    section(
        "attrs",
        if svg {
            "SVG attributes"
        } else {
            "Image & HTML attributes"
        },
        body,
        String::new(),
    )
}
fn collect_colors(n: &Value, out: &mut BTreeMap<String, usize>, visited: &mut BTreeSet<String>) {
    if !visited.insert(id(n).into()) {
        return;
    }
    let mut strings = Vec::new();
    if let Some(styles) = n["styles"].as_object() {
        strings.extend(styles.values().filter_map(Value::as_str).map(str::to_owned));
    }
    strings.extend(
        attrs_of(n)
            .values()
            .filter_map(Value::as_str)
            .map(str::to_owned),
    );
    for k in ["attrs", "defs"] {
        if let Some(v) = n["svg"][k].as_str() {
            strings.push(v.into());
        }
    }
    for text in strings {
        let mut rest = text.as_str();
        while let Some(start) = rest.find('#') {
            rest = &rest[start + 1..];
            let end = rest.bytes().take_while(u8::is_ascii_hexdigit).count();
            if matches!(end, 3 | 4 | 6 | 8) {
                let color = normalize_color(&rest[..end], None);
                *out.entry(color).or_default() += 1;
            }
            rest = &rest[end..];
        }
    }
    for child in crate::state::items(&n["children"]) {
        collect_colors(child, out, visited);
    }
}
fn selection_colors(nodes: &[Value]) -> String {
    let mut colors = BTreeMap::new();
    let mut visited = BTreeSet::new();
    for n in nodes {
        collect_colors(n, &mut colors, &mut visited);
    }
    if colors.is_empty() {
        return String::new();
    }
    let mut colors = colors.into_iter().collect::<Vec<_>>();
    colors.sort_by(|a, b| b.1.cmp(&a.1).then(a.0.cmp(&b.0)));
    section(
        "selection-colors",
        "Selection colors",
        colors
            .into_iter()
            .map(|(c, _)| color_row(&format!("replace:{c}"), Some(c)))
            .collect(),
        String::new(),
    )
}
fn css_section(ctx: &Context, nodes: &[Value]) -> String {
    let key = ctx.key();
    let baseline = common_styles(nodes);
    let (text, open) = LOCAL.with(|s| {
        let mut s = s.borrow_mut();
        let draft = s.css_drafts.entry(key).or_default();
        if !draft.dirty {
            draft.baseline = baseline;
            draft.text = css_text(&draft.baseline);
        }
        let text = draft.text.clone();
        (text, s.css_open)
    });
    let hint = if nodes.len() > 1 {
        "<p class=\"hint\">Common properties are shown. Apply changes these properties on every selected layer; other properties are preserved.</p>"
    } else {
        ""
    };
    format!("<details class=\"p-section p-css\" id=\"inspector-css-details\" {}><summary class=\"p-head\" {}><span class=\"p-title\">CSS</span></summary><div class=\"p-body\">{hint}<textarea class=\"css-editor\" id=\"inspector-css-editor\" {} spellcheck=\"false\" aria-label=\"CSS properties\">{}</textarea><div class=\"p-row\">{}{}</div>{}</div></details>",if open{"open"}else{""},action_attrs("css-toggle",""),action_attrs("css-draft",""),dom::esc(&text),button("Apply ⌘↵","css-apply",""),button("Copy","css-copy",""),button("Reset draft","css-reset",""))
}
fn design_panel(ctx: &Context, nodes: &[Value]) -> String {
    let names = if nodes.len() == 1 {
        s(&nodes[0], "name").into()
    } else {
        format!("{} layers", nodes.len())
    };
    let mut out = section(
        "selection",
        &names,
        if nodes.len() == 1 {
            field("node-name", "Name", Some(names.clone()), false)
        } else {
            String::new()
        },
        icon_button("comment", "Open comments", "comments-open", "", false)
            + &icon_button("code", "Show code", "code-open", "", false),
    );
    out += &layout_section(nodes);
    if nodes
        .iter()
        .all(|n| ["artboard", "frame"].contains(&kind(n)))
    {
        out += &layout_flow(nodes);
    }
    if nodes
        .iter()
        .all(|n| kind(n) != "artboard" && !kind(n).starts_with("svg"))
    {
        out += &spacing_section(nodes);
    }
    if nodes
        .iter()
        .all(|n| !kind(n).starts_with("svg") && kind(n) != "text")
    {
        out += &radius_section(nodes);
    }
    out += &blending_section(nodes);
    if nodes.iter().all(|n| kind(n).starts_with("svg")) {
        out += &attrs_section(nodes);
    } else {
        out += &fill_section(nodes);
        if nodes.iter().all(|n| kind(n) == "text") {
            out += &text_section(nodes);
        }
        out += &border_section(nodes);
        out += &outline_section(nodes);
        if nodes
            .iter()
            .any(|n| kind(n) == "image" || s(n, "tag") == "img" || !attrs_of(n).is_empty())
        {
            out += &attrs_section(nodes);
        } else {
            out += &section(
                "attrs",
                "Attributes",
                button("Edit attributes", "attr-add", ""),
                String::new(),
            );
        }
    }
    if nodes.iter().all(|n| kind(n) == "text") {
        out += &shadow_section(nodes, "textShadow", false);
    } else {
        out += &shadow_section(nodes, "boxShadow", false);
        out += &shadow_section(nodes, "boxShadow", true);
    }
    out += &filters_section(nodes);
    out += &selection_colors(nodes);
    out += &css_section(ctx, nodes);
    out += &comments_panel(ctx, nodes, false);
    out += &section(
        "export",
        "Export",
        button("Export selection…", "export", ""),
        String::new(),
    );
    out
}
fn page_panel(ctx: &Context) -> String {
    let page = state::page();
    section(
        "page",
        "Page",
        color_row("pageBackground", Some(s(&page, "background").to_owned())).to_string(),
        String::new(),
    ) + &comments_panel(ctx, &[], false)
        + &section(
            "mcp",
            "MCP",
            button("Connect your agent", "connect", ""),
            String::new(),
        )
}

fn thread_deleted(thread: &Value) -> bool {
    thread["deleted"] == true
        || thread
            .get("deletedAt")
            .is_some_and(|v| !v.is_null() && v != "")
        || s(thread, "status") == "deleted"
}
fn comments_panel(ctx: &Context, nodes: &[Value], all: bool) -> String {
    let threads = state::read(|state| {
        array(&state.file["comments"])
            .iter()
            .filter(|t| {
                !thread_deleted(t)
                    && (all
                        || if nodes.is_empty() {
                            s(t, "pageId") == ctx.page_id && s(t, "nodeId").is_empty()
                        } else {
                            ctx.ids.iter().any(|id| id == s(t, "nodeId"))
                        })
            })
            .cloned()
            .collect::<Vec<_>>()
    });
    let mut body = String::new();
    if threads.is_empty() {
        body.push_str("<p class=\"hint\">No comments here yet.</p>");
    }
    for t in threads {
        let thread = id(&t);
        let resolved = s(&t, "status") == "resolved";
        body += &format!(
            "<article class=\"thread {}\" data-inspector-thread=\"{}\">",
            if resolved { "resolved" } else { "open" },
            dom::esc(thread)
        );
        if all && !s(&t, "nodeId").is_empty() {
            if let Some(n) = state::node(s(&t, "nodeId")) {
                body += &button(s(&n, "name"), "comment-locate", id(&n));
            }
        }
        for m in array(&t["messages"]).iter().filter(|m| !thread_deleted(m)) {
            body+=&format!("<div><span class=\"msg-author\">{}</span><time class=\"msg-time\" datetime=\"{}\">{}</time><p class=\"msg-text\">{}</p>{}</div>",dom::esc(s(m,"author")),dom::esc(s(m,"createdAt")),dom::esc(&s(m,"createdAt").replace('T'," ").trim_end_matches('Z').chars().take(16).collect::<String>()),dom::esc(s(m,"text")),format!("<button type=\"button\" class=\"p-icon\" {} data-inspector-message=\"{}\" aria-label=\"Delete message\" title=\"Delete message\">{}</button>",action_attrs("comment-delete",thread),dom::esc(id(m)),dom::icon("minus")));
        }
        body += &format!(
            "<div class=\"thread-actions\">{}{}{}</div></article>",
            button(
                if resolved { "Reopen" } else { "Resolve" },
                "comment-status",
                thread
            ),
            button("Reply", "comment-reply", thread),
            button("Delete", "comment-delete", thread)
        );
    }
    let draft = LOCAL.with(|s| {
        s.borrow()
            .comment_drafts
            .get(&ctx.key())
            .cloned()
            .unwrap_or_default()
    });
    if nodes.len() > 1 {
        body.push_str("<p class=\"hint\">New comments attach to the first selected layer.</p>");
    }
    body+=&format!("<textarea id=\"inspector-comment-input\" class=\"comment-input\" {} aria-label=\"New comment\" placeholder=\"Leave a comment…\">{}</textarea>{}",action_attrs("comment-draft",""),dom::esc(&draft),button("Comment","comment-post",""));
    section(
        "comments",
        if all { "File comments" } else { "Comments" },
        body,
        if all {
            icon_button("close", "Back to properties", "design-open", "", false)
        } else {
            icon_button("comment", "All file comments", "comments-open", "", false)
        },
    )
}
fn code_panel(_ctx: &Context, nodes: &[Value]) -> String {
    let current = LOCAL.with(|s| {
        let s = s.borrow();
        if s.code_format.is_empty() {
            "jsx".into()
        } else {
            s.code_format.clone()
        }
    });
    let formats = [
        ("jsx", "JSX"),
        ("tailwind", "Tailwind"),
        ("html", "HTML"),
        ("css", "CSS"),
    ];
    let tabs = formats
        .iter()
        .map(|(key, label)| {
            format!(
                "<button type=\"button\" class=\"p-text-btn {}\" {}>{label}</button>",
                if *key == current { "on" } else { "" },
                action_attrs("code-format", key)
            )
        })
        .collect::<String>();
    section(
        "code",
        "Code",
        if nodes.is_empty() {
            "<p class=\"hint\">Select a layer to inspect its code.</p>".into()
        } else {
            format!("<div class=\"p-seg wide\">{tabs}</div><pre class=\"code-block\" id=\"inspector-code-out\" aria-live=\"polite\"></pre>{}",button("Copy code","code-copy",""))
        },
        icon_button("close", "Back to properties", "design-open", "", false),
    )
}
fn tool_text(value: &Value) -> Result<String, String> {
    if let Some(v) = value.as_str() {
        return Ok(v.into());
    }
    for key in ["code", "jsx", "html", "result"] {
        if let Some(v) = value.get(key) {
            if let Ok(text) = tool_text(v) {
                return Ok(text);
            }
        }
    }
    if let Some(content) = value
        .get("content")
        .and_then(Value::as_array)
        .or_else(|| value.as_array())
    {
        let texts = content
            .iter()
            .filter_map(|v| v.as_str().or_else(|| v.get("text").and_then(Value::as_str)))
            .collect::<Vec<_>>();
        for text in texts.iter().rev() {
            if let Ok(Value::String(text)) = serde_json::from_str::<Value>(text) {
                return Ok(text);
            }
        }
        if !texts.is_empty() {
            return Ok(texts.join("\n"));
        }
    }
    Err("The code service returned an unexpected response".into())
}
fn load_code(ctx: &Context, nodes: &[Value]) {
    if nodes.is_empty() {
        return;
    }
    let (format, generation) = LOCAL.with(|s| {
        let mut s = s.borrow_mut();
        s.code_generation += 1;
        (
            if s.code_format.is_empty() {
                "jsx".into()
            } else {
                s.code_format.clone()
            },
            s.code_generation,
        )
    });
    if format != "tailwind" {
        let file = state::read(|s| s.file.clone());
        let code = nodes
            .iter()
            .map(|n| match format.as_str() {
                "html" => Ok(sheet_core::render::render_node(n, false)),
                "css" => Ok(css_text(
                    &n["styles"].as_object().cloned().unwrap_or_default(),
                )),
                _ => sheet_core::render::to_jsx_with_format(&file, id(n), "inline-styles"),
            })
            .collect::<Result<Vec<_>, String>>();
        dom::text(
            "inspector-code-out",
            &code.map(|v| v.join("\n\n")).unwrap_or_else(|e| e),
        );
        return;
    }
    dom::text("inspector-code-out", "Generating Tailwind code…");
    let ctx = ctx.clone();
    let ids = selected_ids(nodes);
    crate::run(async move {
        let result = async {
            let mut codes = Vec::new();
            for id in ids {
                codes.push(tool_text(
                    &api::tool(
                        "get_jsx",
                        ctx.args(json!({"nodeId":id,"format":"tailwind"})),
                    )
                    .await?,
                )?);
            }
            Ok::<_, String>(codes.join("\n\n"))
        }
        .await;
        let current = LOCAL.with(|s| {
            let s = s.borrow();
            s.code_generation == generation && s.mode == "code" && s.context == ctx.key()
        });
        if current {
            match result {
                Ok(text) => dom::text("inspector-code-out", &text),
                Err(e) => {
                    dom::text(
                        "inspector-code-out",
                        &format!("Could not generate code: {e}"),
                    );
                    return Err(e);
                }
            }
        }
        Ok(())
    });
}

pub fn render_tokens() {
    let Some(panel) = dom::el("theme-tab") else {
        return;
    };
    let active = dom::document().active_element();
    let file_id = context().file_id;
    if a(&panel, "file") == file_id && active.as_ref().is_some_and(|e| panel.contains(Some(e))) {
        return;
    }
    let _ = panel.set_attribute("data-inspector-file", &file_id);
    let tokens = state::read(|s| array(&s.file["tokens"]).to_vec());
    let mut groups: BTreeMap<String, Vec<Value>> = BTreeMap::new();
    for token in tokens {
        groups
            .entry(s(&token, "type").into())
            .or_default()
            .push(token);
    }
    let mut body = format!(
        "<div class=\"section-head\"><span>Design tokens</span>{}</div><div class=\"theme-body\">",
        icon_button("plus", "Create token", "token-new", "", false)
    );
    if groups.is_empty() {
        body.push_str("<div class=\"theme-empty\">Tokens are shared CSS variables for colors, spacing and typography. Use <code>var(--name)</code> in any property.</div>");
    }
    let mut order = TOKEN_TYPES
        .iter()
        .map(|s| s.to_string())
        .collect::<Vec<_>>();
    order.extend(
        groups
            .keys()
            .filter(|k| !TOKEN_TYPES.contains(&k.as_str()))
            .cloned(),
    );
    for ty in order {
        if let Some(tokens) = groups.get(&ty) {
            body += &format!(
                "<div class=\"token-group\"><div class=\"token-group-title\">{}</div>",
                dom::esc(&ty)
            );
            for token in tokens {
                let name = s(token, "name");
                let value = token
                    .get("value")
                    .map(|v| {
                        v.as_str()
                            .map(str::to_owned)
                            .unwrap_or_else(|| v.to_string())
                    })
                    .unwrap_or_default();
                body+=&format!("<div class=\"token-row\" title=\"{}\"><button type=\"button\" class=\"swatch\" {} {} aria-label=\"Edit token {}\"></button><button type=\"button\" class=\"token-name\" {}>{}</button><input {} value=\"{}\" aria-label=\"{} value\" spellcheck=\"false\"></div>",dom::esc(s(token,"description")),if ty=="color"{format!("data-inspector-swatch=\"{}\"",dom::esc(&value))}else{String::new()},action_attrs("token-edit",name),dom::esc(name),action_attrs("token-edit",name),dom::esc(name.trim_start_matches("--")),action_attrs("token-value",name),dom::esc(&value),dom::esc(name));
            }
            body.push_str("</div>");
        }
    }
    body.push_str("</div>");
    let scroll = panel.scroll_top();
    panel.set_inner_html(&body);
    panel.set_scroll_top(scroll);
    hydrate_swatches(&panel);
}

fn merge(target: &mut Value, patch: Value) {
    if let (Some(target), Some(patch)) = (target.as_object_mut(), patch.as_object()) {
        target.extend(patch.clone());
    }
}
fn unset(keys: &[&str]) -> Value {
    Value::Object(
        keys.iter()
            .map(|key| (key.to_string(), json!("unset")))
            .collect(),
    )
}
fn clear_borders() -> Value {
    let mut out = Map::new();
    for side in ["", "Top", "Right", "Bottom", "Left"] {
        out.insert(format!("border{side}"), json!("unset"));
        for prop in ["Width", "Style", "Color"] {
            out.insert(format!("border{side}{prop}"), json!("unset"));
        }
    }
    Value::Object(out)
}
fn field_patch(n: &Value, key: &str, raw: &str) -> Result<Value, String> {
    if key == "image-url" {
        return Ok(
            json!({"backgroundImage":if raw.trim().is_empty(){"unset".into()}else{image_url(raw)?}}),
        );
    }
    if key.starts_with("shadow:") {
        let keys = key.split(':').collect::<Vec<_>>();
        if keys.len() != 4 {
            return Err("Invalid shadow field".into());
        }
        let prop = keys[1];
        let i: usize = keys[2].parse().map_err(|_| "Invalid shadow index")?;
        let mut list = shadows(style(n, prop))?;
        let shadow = list
            .get_mut(i)
            .ok_or("This shadow changed. Refresh the inspector.")?;
        if keys[3] == "color" {
            shadow.color = raw.into();
        } else {
            let at: usize = keys[3].parse().map_err(|_| "Invalid shadow component")?;
            if at > 3 {
                return Err("Invalid shadow component".into());
            }
            while shadow.lengths.len() <= at {
                shadow.lengths.push("0px".into());
            }
            let value = to_value("width", raw)?;
            if at == 2 && px(&value) < 0.0 {
                return Err("Shadow blur cannot be negative".into());
            }
            shadow.lengths[at] = value;
        }
        return Ok(json!({prop:shadow_string(&list,prop=="textShadow")}));
    }
    if key.starts_with("filter:") {
        let keys = key.split(':').collect::<Vec<_>>();
        if keys.len() != 3 {
            return Err("Invalid filter field".into());
        }
        let prop = keys[1];
        let i: usize = keys[2].parse().map_err(|_| "Invalid filter index")?;
        let mut list = filters(style(n, prop))?;
        let item = list
            .get_mut(i)
            .ok_or("This filter changed. Refresh the inspector.")?;
        item.arg = raw.trim().into();
        let value = filter_string(&list);
        sheet_core::css::assert_safe_value(prop, &value)?;
        return Ok(json!({prop:value}));
    }
    if key.starts_with("gradient:") {
        let mut g =
            gradient(style(n, "backgroundImage")).ok_or("This fill is not an editable gradient")?;
        let keys = key.split(':').collect::<Vec<_>>();
        if keys.get(1) == Some(&"angle") {
            let raw = raw.trim();
            let angle = if is_number(raw.trim_end_matches('°')) {
                format!("{}deg", fmt(px(raw)))
            } else {
                raw.into()
            };
            gradient_angle(&mut g, &angle);
        } else {
            let i: usize = keys
                .get(2)
                .ok_or("Missing gradient stop")?
                .parse()
                .map_err(|_| "Invalid gradient stop")?;
            let stop = g
                .stops
                .get_mut(i)
                .ok_or("This gradient stop changed. Refresh the inspector.")?;
            if keys.get(1) == Some(&"color") {
                stop.0 = raw.into();
            } else {
                stop.1 = if is_number(raw) {
                    format!("{raw}%")
                } else {
                    raw.into()
                };
            }
        }
        let value = gradient_string(&g);
        sheet_core::css::assert_safe_value("backgroundImage", &value)?;
        return Ok(json!({"backgroundImage":value}));
    }
    let value = to_value(key, raw)?;
    let mut patch = geometry_patch(n, key, &value);
    if key == "rotate" && ["unset", "0deg"].contains(&value.as_str()) {
        patch["transformOrigin"] = json!("unset");
    }
    if key == "textDecorationLine" {
        patch["textDecoration"] = json!("unset");
    }
    if (key == "width" || key == "height") && !value.is_empty() && value != "unset" {
        if let Some(parent) = state::parent(id(n)) {
            let main = style(&parent, "display").contains("flex")
                && (key == "width") != style(&parent, "flexDirection").contains("column");
            if main {
                patch["flexGrow"] = json!("unset");
                patch["flexBasis"] = json!("unset");
                patch["flexShrink"] = json!("0");
            }
        }
    }
    Ok(patch)
}
fn style_updates(
    nodes: &[Value],
    f: impl Fn(&Value) -> Result<Value, String>,
) -> Result<Vec<Value>, String> {
    let mut updates = Vec::new();
    for n in nodes {
        let styles = f(n)?;
        if let Some(styles) = styles.as_object() {
            for (k, v) in styles {
                sheet_core::css::assert_safe_value(k, v.as_str().unwrap_or(""))?;
            }
        }
        updates.extend(updates_for_patch(&[id(n).to_owned()], &styles));
    }
    Ok(updates)
}
// Reset competing shorthands before their replacements, within one atomic write.
fn updates_for_patch(ids: &[String], patch: &Value) -> Vec<Value> {
    let mut clear = Map::new();
    let mut set = Map::new();
    if let Some(patch) = patch.as_object() {
        for (k, v) in patch {
            if v == "unset" || v == "initial" {
                clear.insert(k.clone(), v.clone());
            } else {
                set.insert(k.clone(), v.clone());
            }
        }
    }
    let mut updates = Vec::new();
    if !clear.is_empty() {
        updates.push(json!({"nodeIds":ids,"styles":clear}));
    }
    if !set.is_empty() {
        updates.push(json!({"nodeIds":ids,"styles":set}));
    }
    updates
}
fn send(ctx: Context, op: &str, args: Value) {
    let op = op.to_owned();
    crate::run(async move {
        api::ui(&op, ctx.args(args)).await?;
        render("saved");
        render_tokens();
        Ok(())
    });
}
fn send_styles(ctx: Context, nodes: &[Value], f: impl Fn(&Value) -> Result<Value, String>) {
    match style_updates(nodes, f) {
        Ok(updates) if !updates.is_empty() => {
            send(ctx, "update_styles", json!({"updates":updates}))
        }
        Ok(_) => {}
        Err(e) => dom::toast(&e, true),
    }
}
fn fixed_styles(ctx: Context, nodes: &[Value], patch: Value) {
    send_styles(ctx, nodes, |_| Ok(patch.clone()));
}
fn apply_field(ctx: Context, nodes: &[Value], key: &str, raw: &str) {
    restore_previews();
    if let Some(attr) = key.strip_prefix("attr:") {
        match attribute_mutation(nodes, attr, raw) {
            Ok((op, args)) => send(ctx, op, args),
            Err(e) => dom::toast(&e, true),
        }
        return;
    }
    if key == "node-name" {
        if raw.trim().is_empty() {
            dom::toast("Enter a layer name", true);
            return;
        }
        send(
            ctx,
            "rename_nodes",
            json!({"updates":nodes.iter().map(|n|json!({"nodeId":id(n),"name":raw.trim()})).collect::<Vec<_>>()}),
        );
        return;
    }
    if key == "pageBackground" {
        if let Err(e) = sheet_core::css::assert_safe_value("backgroundColor", raw) {
            dom::toast(&e, true);
            return;
        }
        send(
            ctx.clone(),
            "set_page_background",
            json!({"pageId":ctx.page_id,"background":raw}),
        );
        return;
    }
    if let Some(from) = key.strip_prefix("replace:") {
        if let Err(e) = sheet_core::css::assert_safe_value("color", raw) {
            dom::toast(&e, true);
            return;
        }
        send(
            ctx,
            "replace_color",
            json!({"nodeIds":selected_ids(nodes),"from":from,"to":raw}),
        );
        return;
    }
    send_styles(ctx, nodes, |n| field_patch(n, key, raw));
}
fn preview(nodes: &[Value], key: &str, value: &str) {
    if key == "pageBackground" {
        if let Some(el) = dom::el("canvas").and_then(|el| el.dyn_into::<HtmlElement>().ok()) {
            remember_preview(&el, "style");
            let _ = el.style().set_property("background-color", value);
        }
        return;
    }
    if key.starts_with("replace:") {
        return;
    }
    for n in nodes {
        let Some(el) = crate::canvas::element_for(id(n)) else {
            continue;
        };
        if let Some(attr) = key.strip_prefix("attr:") {
            if matches!(attr, "fill" | "stroke" | "fill-opacity" | "stroke-opacity")
                && validate_attr(attr, value).is_ok()
            {
                remember_preview(&el, attr);
                let _ = el.set_attribute(attr, value);
            }
            continue;
        }
        if let (Some(css), Ok(patch)) = (element_style(&el), field_patch(n, key, value)) {
            remember_preview(&el, "style");
            if let Some(styles) = patch.as_object() {
                for (k, v) in styles {
                    let _ = css.set_property(
                        &kebab(k),
                        if v == "unset" {
                            ""
                        } else {
                            v.as_str().unwrap_or("")
                        },
                    );
                }
            }
        }
    }
    crate::canvas::render("selection");
}
fn element_style(el: &Element) -> Option<web_sys::CssStyleDeclaration> {
    js_sys::Reflect::get(el.as_ref(), &"style".into())
        .ok()?
        .dyn_into()
        .ok()
}
fn remember_preview(el: &Element, attribute: &str) {
    LOCAL.with(|s| {
        let mut s = s.borrow_mut();
        if !s
            .previews
            .iter()
            .any(|(old, key, _)| key == attribute && old.is_same_node(Some(el)))
        {
            s.previews
                .push((el.clone(), attribute.into(), el.get_attribute(attribute)));
        }
    });
}
fn restore_previews() {
    let previews = LOCAL.with(|s| std::mem::take(&mut s.borrow_mut().previews));
    for (el, key, value) in previews {
        if !el.is_connected() {
            continue;
        }
        if let Some(value) = value {
            let _ = el.set_attribute(&key, &value);
        } else {
            let _ = el.remove_attribute(&key);
        }
    }
}
fn restore_preview(_nodes: &[Value], _key: &str) {
    restore_previews();
    crate::canvas::render("selection");
}
fn set_input(el: &Element, value: &str) {
    if let Some(i) = el.dyn_ref::<HtmlInputElement>() {
        i.set_value(value);
    } else if let Some(i) = el.dyn_ref::<HtmlTextAreaElement>() {
        i.set_value(value);
    }
}
fn color_event(el: &Element, picker: bool, alpha_change: bool) -> Option<String> {
    let row = el.closest("[data-inspector-color]").ok().flatten()?;
    let hex = row.query_selector(".p-hex").ok().flatten()?;
    let alpha = row
        .query_selector(".p-alpha")
        .ok()
        .flatten()
        .map(|e| px(&dom::value(&e)))
        .unwrap_or(100.0);
    if picker {
        let value = dom::value(el);
        set_input(&hex, value.trim_start_matches('#'));
        return Some(normalize_color(&value, Some(alpha)));
    }
    let value = dom::value(&hex);
    if alpha_change {
        return Some(normalize_color(&value, Some(alpha)));
    }
    // Explicit alpha in typed #RGBA/#RRGGBBAA/rgb() wins over the old opacity field.
    let stripped = value.trim().trim_start_matches('#');
    let explicit_alpha = (matches!(stripped.len(), 4 | 8)
        && stripped.bytes().all(|b| b.is_ascii_hexdigit()))
        || value.contains('(');
    Some(normalize_color(
        &value,
        if explicit_alpha { None } else { Some(alpha) },
    ))
}

fn on_change(event: Event) {
    let Some(el) = dom::closest(&event, "[data-inspector-action]") else {
        return;
    };
    if el.has_attribute("data-inspector-cancel") {
        let _ = el.remove_attribute("data-inspector-cancel");
        return;
    }
    let action = a(&el, "action");
    let key = a(&el, "key");
    let value = dom::value(&el);
    let ctx = context();
    let nodes = selected(&ctx);
    match action.as_str() {
        "field" => apply_field(ctx, &nodes, &key, &value),
        "color-picker" | "color-hex" | "color-alpha" => {
            if let Some(value) = color_event(&el, action == "color-picker", action == "color-alpha")
            {
                apply_field(ctx, &nodes, &key, &value);
            }
        }
        "radius-slider" => apply_field(ctx, &nodes, "borderRadius", &value),
        "text-content" => send(
            ctx,
            "set_text_content",
            json!({"updates":nodes.iter().filter(|n|kind(n)=="text").map(|n|json!({"nodeId":id(n),"textContent":value})).collect::<Vec<_>>()}),
        ),
        "size-mode" => send_styles(ctx, &nodes, |n| {
            Ok(size_styles(
                n,
                &state::parent(id(n)).unwrap_or(Value::Null),
                &key,
                &value,
                measured(n, if key == "x" { "width" } else { "height" }),
            ))
        }),
        "absolute" => {
            let on = el
                .dyn_ref::<HtmlInputElement>()
                .is_some_and(HtmlInputElement::checked);
            send_styles(ctx, &nodes, |n| {
                if on {
                    let (x, y) = offset(n);
                    Ok(
                        json!({"position":"absolute","left":format!("{}px",fmt(x)),"top":format!("{}px",fmt(y))}),
                    )
                } else {
                    Ok(unset(&["position", "left", "top", "right", "bottom"]))
                }
            });
        }
        "vertical-align" => fixed_styles(
            ctx,
            &nodes,
            if value == "start" {
                unset(&["display", "flexDirection", "justifyContent"])
            } else {
                json!({"display":"flex","flexDirection":"column","justifyContent":value})
            },
        ),
        "truncate" => {
            let on = el
                .dyn_ref::<HtmlInputElement>()
                .is_some_and(HtmlInputElement::checked);
            fixed_styles(
                ctx,
                &nodes,
                if on {
                    json!({"textOverflow":"ellipsis","overflow":"hidden","whiteSpace":"nowrap"})
                } else {
                    json!({"textOverflow":"unset","overflow":"unset","whiteSpace":"pre-wrap"})
                },
            );
        }
        "filter-type" => {
            let parts = key.split(':').collect::<Vec<_>>();
            if parts.len() == 2 {
                if let Ok(index) = parts[1].parse::<usize>() {
                    send_styles(ctx, &nodes, |n| {
                        let mut list = filters(style(n, parts[0]))?;
                        let f = list.get_mut(index).ok_or("Filter no longer exists")?;
                        f.name = value.clone();
                        f.arg = filter_default(&value).into();
                        Ok(json!({parts[0]:filter_string(&list)}))
                    });
                }
            }
        }
        "token-value" => {
            let token = key.clone();
            if value.trim().is_empty() {
                dom::toast("Token value cannot be empty", true);
                return;
            }
            send(
                ctx,
                "set_tokens",
                json!({"tokens":[{"name":token,"value":value.trim()}]}),
            );
        }
        "token-type" => token_type_changed(&value),
        "image-file" => read_image_file(&el),
        _ => {}
    }
}
fn on_input(event: Event) {
    let Some(el) = dom::closest(&event, "[data-inspector-action]") else {
        return;
    };
    let key = a(&el, "key");
    match a(&el, "action").as_str() {
        "css-draft" => {
            let ctx = context();
            let value = dom::value(&el);
            LOCAL.with(|s| {
                let mut s = s.borrow_mut();
                let d = s.css_drafts.entry(ctx.key()).or_default();
                d.text = value;
                d.dirty = true;
            });
        }
        "comment-draft" => {
            let ctx = context();
            LOCAL.with(|s| {
                s.borrow_mut()
                    .comment_drafts
                    .insert(ctx.key(), dom::value(&el));
            });
        }
        "color-picker" => {
            if let Some(value) = color_event(&el, true, false) {
                let ctx = context();
                preview(&selected(&ctx), &key, &value);
                if let Ok(Some(row)) = el.closest("[data-inspector-color]") {
                    if let Ok(Some(swatch)) = row.query_selector("i") {
                        if let Some(swatch) = swatch.dyn_ref::<HtmlElement>() {
                            let _ = swatch.style().set_property("background-color", &value);
                        }
                    }
                }
            }
        }
        "radius-slider" => {
            let ctx = context();
            let value = dom::value(&el);
            preview(&selected(&ctx), "borderRadius", &value);
            if let Some(field)=dom::query("#inspector input[data-inspector-key='borderRadius'][data-inspector-action='field']"){set_input(&field,&value);}
        }
        "font-query" => search_fonts(dom::value(&el)),
        _ => {}
    }
}
fn on_keydown(event: Event) {
    let Some(keyboard) = event.dyn_ref::<KeyboardEvent>() else {
        return;
    };
    let Some(el) = dom::target(&event) else {
        return;
    };
    if !el.matches("input,textarea,select").unwrap_or(false) {
        return;
    }
    event.stop_propagation();
    if keyboard.is_composing() {
        return;
    }
    let action = a(&el, "action");
    let key = keyboard.key();
    if key == "Enter" && (keyboard.meta_key() || keyboard.ctrl_key()) {
        if action == "css-draft" {
            event.prevent_default();
            apply_css();
            return;
        }
        if action == "comment-draft" {
            event.prevent_default();
            post_comment();
            return;
        }
        if el.closest("#dialog").ok().flatten().is_some() {
            if let Some(button) = dom::query("#dialog button[data-inspector-action='dialog-save']")
                .and_then(|el| el.dyn_into::<HtmlElement>().ok())
            {
                event.prevent_default();
                button.click();
                return;
            }
        }
    }
    if key == "Escape" {
        if action == "css-draft" || action == "comment-draft" {
            if let Some(el) = el.dyn_ref::<HtmlElement>() {
                let _ = el.blur();
            }
            return;
        }
        if let Some(input) = el.dyn_ref::<HtmlInputElement>() {
            let _ = el.set_attribute("data-inspector-cancel", "");
            input.set_value(&input.default_value());
        }
        restore_previews();
        if let Some(el) = el.dyn_ref::<HtmlElement>() {
            let _ = el.blur();
        }
        render("inspector-cancel");
        return;
    }
    if key == "Enter" && !el.matches("textarea,select").unwrap_or(false) {
        event.prevent_default();
        if let Some(el) = el.dyn_ref::<HtmlElement>() {
            let _ = el.blur();
        }
        return;
    }
    if (key == "ArrowUp" || key == "ArrowDown") && action == "field" {
        let value = dom::value(&el);
        if let Some((n, suffix)) = number_prefix(&value) {
            event.prevent_default();
            let step = if keyboard.shift_key() {
                10.0
            } else if keyboard.alt_key() {
                0.1
            } else {
                1.0
            };
            let value = format!(
                "{}{}",
                fmt(n + step * if key == "ArrowUp" { 1.0 } else { -1.0 }),
                suffix
            );
            set_input(&el, &value);
            let ctx = context();
            apply_field(ctx.clone(), &selected(&ctx), &a(&el, "key"), &value);
        }
    }
}
fn on_click(event: Event) {
    let Some(el) = dom::closest(&event, "[data-inspector-action]") else {
        return;
    };
    let action = a(&el, "action");
    let key = a(&el, "key");
    if !el.matches("button,summary").unwrap_or(false) {
        return;
    }
    if action != "css-toggle" {
        event.prevent_default();
    }
    event.stop_propagation();
    let ctx = context();
    let nodes = selected(&ctx);
    match action.as_str() {
        "code-open" => {
            LOCAL.with(|s| s.borrow_mut().mode = "code".into());
            render("inspector-mode");
        }
        "design-open" => {
            LOCAL.with(|s| s.borrow_mut().mode = "design".into());
            render("inspector-mode");
        }
        "comments-open" => open_comments(),
        "export" => crate::commands::execute("export"),
        "connect" => crate::commands::connect_dialog(),
        "code-format" => {
            LOCAL.with(|s| s.borrow_mut().code_format = key);
            render("inspector-code");
        }
        "code-copy" => {
            let text = dom::el("inspector-code-out")
                .and_then(|e| e.text_content())
                .unwrap_or_default();
            crate::run(async move { dom::copy(&text).await });
        }
        "css-toggle" => {
            let open = el.parent_element().is_some_and(|e| e.has_attribute("open"));
            LOCAL.with(|s| s.borrow_mut().css_open = !open);
        }
        "css-apply" => apply_css(),
        "css-copy" => {
            let text = dom::input("inspector-css-editor");
            crate::run(async move { dom::copy(&text).await });
        }
        "css-reset" => {
            LOCAL.with(|s| {
                s.borrow_mut().css_drafts.remove(&ctx.key());
            });
            render("inspector-css");
        }
        "padding-toggle" => {
            LOCAL.with(|s| {
                let mut s = s.borrow_mut();
                s.expanded_padding = !s.expanded_padding;
            });
            render("inspector-padding");
        }
        "radius-toggle" => {
            LOCAL.with(|s| {
                let mut s = s.borrow_mut();
                s.expanded_radius = !s.expanded_radius;
            });
            render("inspector-radius");
        }
        "size-both" => send_styles(ctx, &nodes, |n| {
            let p = state::parent(id(n)).unwrap_or(Value::Null);
            let mut styles = size_styles(n, &p, "x", &key, measured(n, "width"));
            merge(
                &mut styles,
                size_styles(n, &p, "y", &key, measured(n, "height")),
            );
            Ok(styles)
        }),
        "rotate90" => send_styles(ctx, &nodes, |n| {
            Ok(
                json!({"rotate":format!("{}deg",fmt((px(style(n,"rotate"))+90.0).rem_euclid(360.0)))}),
            )
        }),
        "flip" => send_styles(ctx, &nodes, |n| {
            let values = split_css(style(n, "scale"), None)?;
            let mut x = values.first().map(|s| px(s)).unwrap_or(1.0);
            let mut y = values.get(1).map(|s| px(s)).unwrap_or(x);
            if key == "x" {
                x = -x;
            } else {
                y = -y;
            }
            Ok(
                json!({"scale":if x==1.0&&y==1.0{"unset".into()}else{format!("{} {}",fmt(x),fmt(y))}}),
            )
        }),
        "wrap-flex" => {
            let args = ctx.args(json!({"nodeIds":selected_ids(&nodes),"name":"Frame","flex":true}));
            crate::run(async move {
                let r = api::ui("group_nodes", args).await?;
                if context().file_id == ctx.file_id {
                    if let Some(id) = r["id"].as_str() {
                        crate::select(vec![id.into()]);
                    }
                }
                Ok(())
            });
        }
        "add-flex" => send_styles(ctx, &nodes, |n| {
            Ok(
                json!({"display":"flex","flexDirection":"column","gap":if style(n,"gap").is_empty(){"8px"}else{style(n,"gap")}}),
            )
        }),
        "remove-flex" => fixed_styles(
            ctx,
            &nodes,
            unset(&[
                "display",
                "flexDirection",
                "flexWrap",
                "gap",
                "rowGap",
                "columnGap",
                "alignItems",
                "justifyContent",
                "alignContent",
            ]),
        ),
        "between" => {
            let on = nodes
                .iter()
                .all(|n| style(n, "justifyContent") == "space-between");
            fixed_styles(
                ctx,
                &nodes,
                json!({"justifyContent":if on{"start"}else{"space-between"}}),
            );
        }
        "align" => {
            if let Some((main, cross)) = key.split_once('|') {
                send_styles(ctx, &nodes, |n| {
                    Ok(if style(n, "justifyContent") == "space-between" {
                        json!({"alignItems":cross})
                    } else {
                        json!({"justifyContent":main,"alignItems":cross})
                    })
                });
            }
        }
        "visibility" | "lock" => {
            let flag = if action == "visibility" {
                "hidden"
            } else {
                "locked"
            };
            let on = !nodes.iter().all(|n| n[flag] == true);
            send(
                ctx,
                "set_node_flags",
                json!({"nodeIds":selected_ids(&nodes),flag:on}),
            );
        }
        "add-fill" => send_styles(ctx, &nodes, |n| {
            Ok(if kind(n) == "text" {
                json!({"color":"#000000"})
            } else {
                json!({"backgroundColor":"#FFFFFF"})
            })
        }),
        "remove-fill" => send_styles(ctx, &nodes, |n| {
            Ok(if kind(n) == "text" {
                unset(&["color"])
            } else {
                unset(&[
                    "background",
                    "backgroundColor",
                    "backgroundImage",
                    "backgroundSize",
                    "backgroundPosition",
                    "backgroundRepeat",
                ])
            })
        }),
        "fill-type" if key == "image" => image_dialog(ctx),
        "fill-type" => send_styles(ctx, &nodes, |n| {
            let base = if style(n, "backgroundColor").is_empty() {
                "#FFFFFF"
            } else {
                style(n, "backgroundColor")
            };
            Ok(if key == "gradient" {
                json!({"backgroundColor":"unset","backgroundImage":format!("linear-gradient(180deg, {base} 0%, #000000 100%)")})
            } else {
                json!({"backgroundImage":"unset","backgroundColor":base,"backgroundSize":"unset","backgroundPosition":"unset","backgroundRepeat":"unset"})
            })
        }),
        "gradient-add" | "gradient-remove" => send_styles(ctx, &nodes, |n| {
            let mut g =
                gradient(style(n, "backgroundImage")).ok_or("Select a gradient fill first")?;
            if action == "gradient-add" {
                g.stops.push(("#FFFFFF".into(), "100%".into()));
            } else {
                let index: usize = key.parse().map_err(|_| "Invalid stop")?;
                if g.stops.len() <= 2 {
                    return Err("A gradient needs at least two stops".into());
                }
                if index >= g.stops.len() {
                    return Err("Gradient stop no longer exists".into());
                }
                g.stops.remove(index);
            }
            Ok(json!({"backgroundImage":gradient_string(&g)}))
        }),
        "add-border" => fixed_styles(
            ctx,
            &nodes,
            json!({"borderWidth":"1px","borderStyle":"solid","borderColor":"#000000"}),
        ),
        "remove-border" => fixed_styles(ctx, &nodes, clear_borders()),
        "add-outline" => fixed_styles(
            ctx,
            &nodes,
            json!({"outlineWidth":"1px","outlineStyle":"solid","outlineColor":"#000000","outlineOffset":"0px"}),
        ),
        "remove-outline" => fixed_styles(
            ctx,
            &nodes,
            unset(&[
                "outline",
                "outlineWidth",
                "outlineStyle",
                "outlineColor",
                "outlineOffset",
            ]),
        ),
        "add-stroke" => fixed_styles(
            ctx,
            &nodes,
            json!({"WebkitTextStrokeWidth":"1px","WebkitTextStrokeColor":"#000000"}),
        ),
        "remove-stroke" => fixed_styles(
            ctx,
            &nodes,
            unset(&["WebkitTextStrokeWidth", "WebkitTextStrokeColor"]),
        ),
        "shadow-add" | "shadow-remove" => {
            if let Some((prop, suffix)) = key.split_once(':') {
                send_styles(ctx, &nodes, |n| {
                    let mut list = shadows(style(n, prop))?;
                    if action == "shadow-add" {
                        list.push(Shadow {
                            inset: suffix == "inset",
                            lengths: vec!["0px".into(), "4px".into(), "12px".into(), "0px".into()],
                            color: "#00000026".into(),
                        });
                    } else {
                        let i: usize = suffix.parse().map_err(|_| "Invalid shadow")?;
                        if i >= list.len() {
                            return Err("Shadow no longer exists".into());
                        }
                        list.remove(i);
                    }
                    Ok(json!({prop:shadow_string(&list,prop=="textShadow")}))
                });
            }
        }
        "filter-add" => send_styles(ctx, &nodes, |n| {
            let mut list = filters(style(n, &key))?;
            list.push(Filter {
                name: "blur".into(),
                arg: "4px".into(),
            });
            Ok(json!({key.clone():filter_string(&list)}))
        }),
        "filter-remove" => {
            if let Some((prop, index)) = key.split_once(':') {
                if let Ok(i) = index.parse::<usize>() {
                    send_styles(ctx, &nodes, |n| {
                        let mut list = filters(style(n, prop))?;
                        if i >= list.len() {
                            return Err("Filter no longer exists".into());
                        }
                        list.remove(i);
                        Ok(json!({prop:filter_string(&list)}))
                    });
                }
            }
        }
        "color-tokens" => color_tokens_dialog(ctx, &key),
        "eyedropper" => eyedropper(ctx, &key),
        "attr-add" => attribute_dialog(ctx),
        "font-picker" => font_dialog(ctx),
        "font-use" => use_font(&key),
        "token-new" => token_dialog(ctx, None),
        "token-edit" => token_dialog(ctx, Some(&key)),
        "token-delete" => delete_token(),
        "comment-post" => post_comment(),
        "comment-reply" => reply_dialog(ctx, &key),
        "comment-status" => {
            let status = state::read(|st| {
                array(&st.file["comments"])
                    .iter()
                    .find(|t| id(t) == key)
                    .map(|t| {
                        if s(t, "status") == "resolved" {
                            "open"
                        } else {
                            "resolved"
                        }
                    })
                    .unwrap_or("resolved")
            });
            send(
                ctx,
                "set_comment_thread_status",
                json!({"commentThreadId":key,"status":status}),
            );
        }
        "comment-delete" => {
            let mut args = json!({"commentThreadId":key});
            let message = a(&el, "message");
            if !message.is_empty() {
                args["commentId"] = json!(message);
            }
            send(ctx, "delete_comment", args);
        }
        "comment-locate" => {
            if let Some(n) = state::node(&key) {
                let mut parent = n;
                while let Some(p) = state::parent(id(&parent)) {
                    parent = p;
                    if kind(&parent) == "page"
                        || state::read(|s| {
                            array(&s.file["pages"]).iter().any(|p| id(p) == id(&parent))
                        })
                    {
                        break;
                    }
                }
                let page_id = id(&parent).to_string();
                crate::run(async move {
                    if page_id != context().page_id {
                        api::ui("set_active_page", ctx.args(json!({"pageId":page_id}))).await?;
                    }
                    crate::select(vec![key.clone()]);
                    crate::canvas::zoom_to_fit(Some(vec![key]));
                    Ok(())
                });
            }
        }
        "dialog-save" => save_dialog(&key),
        _ => {}
    }
}

fn apply_css() {
    let ctx = context();
    let key = ctx.key();
    let submitted = dom::input("inspector-css-editor");
    let baseline = LOCAL.with(|s| {
        s.borrow()
            .css_drafts
            .get(&key)
            .map(|d| d.baseline.clone())
            .unwrap_or_default()
    });
    let next = match css_declarations(&submitted) {
        Ok(v) => v,
        Err(e) => {
            dom::toast(&e, true);
            return;
        }
    };
    let patch = css_patch(&baseline, &next);
    if patch.as_object().is_some_and(Map::is_empty) {
        dom::toast("CSS is up to date", false);
        return;
    }
    let ids = ctx.ids.clone();
    crate::run(async move {
        api::ui(
            "update_styles",
            ctx.args(json!({"updates":updates_for_patch(&ids,&patch)})),
        )
        .await?;
        LOCAL.with(|s| {
            let mut s = s.borrow_mut();
            if let Some(draft) = s.css_drafts.get_mut(&key) {
                draft.baseline = next;
                draft.dirty = draft.text != submitted;
            }
        });
        if let Some(editor) =
            dom::el("inspector-css-editor").and_then(|e| e.dyn_into::<HtmlTextAreaElement>().ok())
        {
            if context().key() == key {
                let current = editor.value();
                let _ = editor.set_default_value(&submitted);
                editor.set_value(&current);
            }
        }
        render("css-saved");
        dom::toast("CSS applied", false);
        Ok(())
    });
}
fn post_comment() {
    let ctx = context();
    let text = dom::input("inspector-comment-input");
    if text.trim().is_empty() {
        dom::toast("Write a comment first", true);
        return;
    }
    let key = ctx.key();
    if !LOCAL.with(|s| s.borrow_mut().pending_comments.insert(key.clone())) {
        return;
    }
    let mut args = json!({"text":text.trim(),"pageId":ctx.page_id});
    if let Some(id) = ctx.ids.first() {
        args["nodeId"] = json!(id);
    }
    crate::run(async move {
        let result = api::ui("add_comment", ctx.args(args)).await;
        LOCAL.with(|s| {
            s.borrow_mut().pending_comments.remove(&key);
        });
        result?;
        LOCAL.with(|s| {
            let mut s = s.borrow_mut();
            if s.comment_drafts
                .get(&key)
                .is_some_and(|draft| draft == &text)
            {
                s.comment_drafts.remove(&key);
            }
        });
        if context().key() == key {
            if let Some(el) = dom::el("inspector-comment-input") {
                if dom::value(&el) == text {
                    set_input(&el, "");
                }
            }
            render("inspector-comment-saved");
        }
        Ok(())
    });
}
fn open_dialog(ctx: Context, title: &str, body: String, kind: &str, label: &str, extra: String) {
    let generation = LOCAL.with(|s| {
        let mut s = s.borrow_mut();
        s.dialog_generation += 1;
        s.dialog_context = Some(ctx);
        s.dialog_generation
    });
    dom::open_dialog(title,&format!("<div data-inspector-dialog=\"{generation}\">{body}</div>"),&format!("{extra}<button type=\"button\" class=\"button\" data-close-dialog>Cancel</button><button type=\"button\" class=\"button primary\" {}>{}</button>",action_attrs("dialog-save",kind),dom::esc(label)));
}
fn dialog_generation() -> u64 {
    LOCAL.with(|s| s.borrow().dialog_generation)
}
fn current_dialog(generation: u64) -> bool {
    dom::query("#dialog[open] [data-inspector-dialog]")
        .is_some_and(|el| a(&el, "dialog") == generation.to_string())
}
fn dialog_context() -> Option<Context> {
    LOCAL.with(|s| s.borrow().dialog_context.clone())
}
fn finish_dialog(generation: u64) {
    if current_dialog(generation) {
        dom::close_dialog();
        render("inspector-dialog-saved");
        render_tokens();
    }
}
fn dialog_input(id: &str, label: &str, value: &str, extra: &str) -> String {
    format!(
        "<label for=\"{}\">{}</label><input id=\"{}\" value=\"{}\" {}>",
        dom::esc(id),
        dom::esc(label),
        dom::esc(id),
        dom::esc(value),
        extra
    )
}
fn image_dialog(ctx: Context) {
    let body=dialog_input("inspector-image-url","Image URL","","type=\"url\" placeholder=\"https://…\"")+&format!("<label for=\"inspector-image-file\">Or choose an image</label><input type=\"file\" id=\"inspector-image-file\" accept=\"image/png,image/jpeg,image/gif,image/webp,image/avif,image/svg+xml\" {}><label for=\"inspector-image-fit\">Fit</label><select id=\"inspector-image-fit\"><option value=\"cover\">Fill</option><option value=\"contain\">Fit</option><option value=\"100% 100%\">Stretch</option><option value=\"auto\">Original</option></select>",action_attrs("image-file",""));
    open_dialog(ctx, "Image fill", body, "image", "Apply", String::new());
}
fn attribute_dialog(ctx: Context) {
    let body = dialog_input(
        "inspector-attr-name",
        "Attribute name",
        "",
        "placeholder=\"viewBox, d, src, alt…\"",
    ) + &dialog_input(
        "inspector-attr-value",
        "Value (empty removes attribute)",
        "",
        "",
    );
    open_dialog(
        ctx,
        "Edit attribute",
        body,
        "attribute",
        "Apply",
        String::new(),
    );
}
fn reply_dialog(ctx: Context, thread: &str) {
    let body=format!("<input type=\"hidden\" id=\"inspector-reply-thread\" value=\"{}\"><label for=\"inspector-reply-text\">Reply</label><textarea id=\"inspector-reply-text\" class=\"comment-input\" aria-label=\"Reply text\"></textarea>",dom::esc(thread));
    open_dialog(
        ctx,
        "Reply to comment",
        body,
        "reply",
        "Reply",
        String::new(),
    );
}
fn token_dialog(ctx: Context, name: Option<&str>) {
    let token = name
        .and_then(|name| {
            state::read(|state| {
                array(&state.file["tokens"])
                    .iter()
                    .find(|t| s(t, "name") == name)
                    .cloned()
            })
        })
        .unwrap_or(Value::Null);
    let name = name.unwrap_or("");
    let creating = name.is_empty();
    let ty = if creating { "color" } else { s(&token, "type") };
    let options = TOKEN_TYPES
        .iter()
        .map(|ty2| {
            format!(
                "<option value=\"{ty2}\" {}>{ty2}</option>",
                if *ty2 == ty { "selected" } else { "" }
            )
        })
        .collect::<String>();
    let mut body=format!("<input type=\"hidden\" id=\"inspector-token-original\" value=\"{}\"><label for=\"inspector-token-type\">Type</label><select id=\"inspector-token-type\" {} {}>{options}</select>",dom::esc(name),action_attrs("token-type",""),if creating{""}else{"disabled"});
    body += &dialog_input(
        "inspector-token-name",
        "Name",
        if creating { "--color-" } else { name },
        "spellcheck=\"false\"",
    );
    let value = token
        .get("value")
        .map(|v| {
            v.as_str()
                .map(str::to_owned)
                .unwrap_or_else(|| v.to_string())
        })
        .unwrap_or_default();
    body += &dialog_input(
        "inspector-token-value",
        "Value",
        &value,
        "spellcheck=\"false\"",
    );
    body += &dialog_input(
        "inspector-token-description",
        "Description",
        s(&token, "description"),
        "maxlength=\"1024\"",
    );
    open_dialog(
        ctx,
        if creating {
            "New design token"
        } else {
            "Edit design token"
        },
        body,
        "token",
        if creating { "Create" } else { "Save" },
        if creating {
            String::new()
        } else {
            button("Delete", "token-delete", name)
        },
    );
}
fn token_type_changed(ty: &str) {
    let prefix = match ty {
        "color" => "--color-",
        "spacing" => "--spacing-",
        "radius" => "--radius-",
        "fontFamily" => "--font-",
        "fontSize" => "--text-",
        "fontWeight" => "--font-weight-",
        "lineHeight" => "--leading-",
        "letterSpacing" => "--tracking-",
        "opacity" => "--opacity-",
        "breakpoint" => "--breakpoint-",
        "container" => "--container-",
        _ => "--",
    };
    let current = dom::input("inspector-token-name");
    if current.is_empty()
        || [
            "--color-",
            "--spacing-",
            "--radius-",
            "--font-",
            "--text-",
            "--font-weight-",
            "--leading-",
            "--tracking-",
            "--opacity-",
            "--breakpoint-",
            "--container-",
        ]
        .contains(&current.as_str())
    {
        if let Some(el) = dom::el("inspector-token-name") {
            set_input(&el, prefix);
        }
    }
}
fn delete_token() {
    let Some(ctx) = dialog_context() else { return };
    let name = dom::input("inspector-token-original");
    let generation = dialog_generation();
    if name.is_empty() {
        return;
    }
    crate::run(async move {
        api::ui(
            "set_tokens",
            ctx.args(json!({"tokens":[{"name":name,"delete":true}]})),
        )
        .await?;
        finish_dialog(generation);
        Ok(())
    });
}
fn color_tokens_dialog(ctx: Context, key: &str) {
    let tokens = state::read(|state| {
        array(&state.file["tokens"])
            .iter()
            .filter(|t| s(t, "type") == "color")
            .cloned()
            .collect::<Vec<_>>()
    });
    if tokens.is_empty() {
        dom::toast("Create a color token in the Tokens tab first", false);
        return;
    }
    let options = tokens
        .iter()
        .map(|t| {
            format!(
                "<option value=\"{}\">{} · {}</option>",
                dom::esc(s(t, "name")),
                dom::esc(s(t, "name")),
                dom::esc(s(t, "value"))
            )
        })
        .collect::<String>();
    let body=format!("<input type=\"hidden\" id=\"inspector-color-target\" value=\"{}\"><label for=\"inspector-color-token\">Color token</label><select id=\"inspector-color-token\">{options}</select>",dom::esc(key));
    open_dialog(
        ctx,
        "Use design token",
        body,
        "color-token",
        "Apply",
        String::new(),
    );
}
fn save_dialog(kind: &str) {
    let Some(ctx) = dialog_context() else { return };
    let generation = dialog_generation();
    let kind = kind.to_owned();
    // Capture the entire submission before the async queue can change the dialog.
    let inputs = [
        "inspector-image-url",
        "inspector-image-fit",
        "inspector-attr-name",
        "inspector-attr-value",
        "inspector-reply-thread",
        "inspector-reply-text",
        "inspector-token-original",
        "inspector-token-type",
        "inspector-token-name",
        "inspector-token-value",
        "inspector-token-description",
        "inspector-color-target",
        "inspector-color-token",
        "inspector-font-query",
    ]
    .into_iter()
    .map(|key| (key.to_owned(), dom::input(key)))
    .collect::<BTreeMap<_, _>>();
    let nodes = selected(&ctx);
    let button = dom::query("#dialog [data-inspector-action='dialog-save']");
    if button.as_ref().is_some_and(|b| b.has_attribute("disabled")) {
        return;
    }
    if let Some(b) = &button {
        let _ = b.set_attribute("disabled", "");
    }
    crate::run(async move {
        let result=async{
            match kind.as_str(){
                "image"=>{let url=image_url(&inputs["inspector-image-url"])?;let updates=style_updates(&nodes,|_|Ok(json!({"backgroundImage":url,"backgroundColor":"unset","backgroundSize":inputs["inspector-image-fit"],"backgroundPosition":"50%","backgroundRepeat":"no-repeat"})))?;api::ui("update_styles",ctx.args(json!({"updates":updates}))).await?;},
                "attribute"=>{let name=inputs["inspector-attr-name"].trim();let value=&inputs["inspector-attr-value"];let(op,args)=attribute_mutation(&nodes,name,value)?;api::ui(op,ctx.args(args)).await?;},
                "reply"=>{let text=inputs["inspector-reply-text"].trim();if text.is_empty(){return Err("Write a reply first".into());}api::ui("reply_comment",ctx.args(json!({"commentThreadId":inputs["inspector-reply-thread"],"text":text}))).await?;},
                "token"=>{
                    let old=&inputs["inspector-token-original"];let name=inputs["inspector-token-name"].trim();let value=inputs["inspector-token-value"].trim();
                    if !valid_token_name(name){return Err("Token names must be CSS variables, for example --color-primary".into());}if value.is_empty(){return Err("Enter a token value".into());}sheet_core::css::assert_safe_value(name,value)?;
                    let duplicate=state::read(|st|array(&st.file["tokens"]).iter().any(|t|s(t,"name")==name&&s(t,"name")!=old));if duplicate{return Err("A token with that name already exists".into());}
                    let token=if old.is_empty(){json!({"type":inputs["inspector-token-type"],"name":name,"value":value,"description":inputs["inspector-token-description"]})}else{json!({"name":old,"newName":name,"value":value,"description":inputs["inspector-token-description"]})};
                    api::ui(if old.is_empty(){"create_tokens"}else{"set_tokens"},ctx.args(json!({"tokens":[token]}))).await?;
                },
                "color-token"=>{
                    let name=&inputs["inspector-color-token"];if !valid_token_name(name){return Err("Choose a token".into());}let value=format!("var({name})");let key=&inputs["inspector-color-target"];
                    if key=="pageBackground"{api::ui("set_page_background",ctx.args(json!({"pageId":ctx.page_id,"background":value}))).await?;}
                    else if let Some(attr)=key.strip_prefix("attr:"){let(op,args)=attribute_mutation(&nodes,attr,&value)?;api::ui(op,ctx.args(args)).await?;}
                    else if let Some(from)=key.strip_prefix("replace:"){api::ui("replace_color",ctx.args(json!({"nodeIds":selected_ids(&nodes),"from":from,"to":value}))).await?;}
                    else{let updates=style_updates(&nodes,|n|field_patch(n,key,&value))?;api::ui("update_styles",ctx.args(json!({"updates":updates}))).await?;}
                },
                "font"=>{set_font(ctx.clone(),nodes.clone(),inputs["inspector-font-query"].trim().into()).await?;},
                _=>return Err("Unknown inspector dialog".into())
            }Ok::<(),String>(())
        }.await;
        if let Some(button) = button {
            let _ = button.remove_attribute("disabled");
        }
        result?;
        finish_dialog(generation);
        Ok(())
    });
}
fn font_dialog(ctx: Context) {
    let current: String = selected(&ctx)
        .first()
        .map(|n| style(n, "fontFamily").into())
        .unwrap_or_default();
    let body = dialog_input(
        "inspector-font-query",
        "Search fonts or enter a CSS family",
        &current,
        &action_attrs("font-query", ""),
    ) + "<div id=\"inspector-font-results\" class=\"p-body\"></div>";
    open_dialog(
        ctx,
        "Font family",
        body,
        "font",
        "Apply family",
        String::new(),
    );
    search_fonts(String::new());
}
fn search_fonts(query: String) {
    let Some(ctx) = dialog_context() else { return };
    let dialog = dialog_generation();
    let generation = LOCAL.with(|s| {
        let mut s = s.borrow_mut();
        s.font_generation += 1;
        s.font_generation
    });
    let callback = wasm_bindgen::closure::Closure::once_into_js(move || {
        if !current_dialog(dialog) || !LOCAL.with(|s| s.borrow().font_generation == generation) {
            return;
        }
        crate::run(async move {
            let result = api::ui("fonts", ctx.args(json!({"query":query,"limit":60}))).await;
            if !current_dialog(dialog) || !LOCAL.with(|s| s.borrow().font_generation == generation)
            {
                return Ok(());
            }
            match result {
                Ok(names) => {
                    let names = names
                        .as_array()
                        .or_else(|| names["families"].as_array())
                        .cloned()
                        .unwrap_or_default();
                    let body: String = if names.is_empty() {
                        "<p class=\"hint\">No matching installed fonts. You can still enter a CSS font family above.</p>".into()
                    } else {
                        names
                            .iter()
                            .filter_map(|v| v.as_str().or_else(|| v["family"].as_str()))
                            .map(|name| button(name, "font-use", name))
                            .collect()
                    };
                    dom::html("inspector-font-results", &body);
                }
                Err(e) => {
                    dom::text(
                        "inspector-font-results",
                        &format!("Font search unavailable: {e}. Enter a CSS family above."),
                    );
                }
            }
            Ok(())
        });
    });
    let _ = dom::window()
        .set_timeout_with_callback_and_timeout_and_arguments_0(callback.unchecked_ref(), 150);
}
async fn set_font(ctx: Context, nodes: Vec<Value>, family: String) -> Result<(), String> {
    if family.trim().is_empty() {
        return Err("Enter a font family".into());
    }
    sheet_core::css::assert_safe_value("fontFamily", &family)?;
    let info = api::ui("font_info", ctx.args(json!({"familyNames":[family]})))
        .await
        .ok();
    let updates = style_updates(&nodes, |n| {
        let mut patch = json!({"fontFamily":family});
        let current = if style(n, "fontWeight").is_empty() {
            400.0
        } else {
            px(style(n, "fontWeight"))
        };
        let italic = style(n, "fontStyle") == "italic";
        let weights = info
            .as_ref()
            .map(|info| {
                array(&info["fontsPerFamily"][&family])
                    .iter()
                    .filter(|font| font["isItalic"].as_bool().unwrap_or(false) == italic)
                    .filter_map(|font| {
                        font["weight"]
                            .as_f64()
                            .or_else(|| font["weight"].as_str().and_then(|s| s.parse().ok()))
                    })
                    .filter(|w| w.is_finite())
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        if let Some(weight) = weights
            .into_iter()
            .min_by(|a, b| (a - current).abs().total_cmp(&(b - current).abs()))
        {
            patch["fontWeight"] = json!(fmt(weight));
        }
        Ok(patch)
    })?;
    api::ui("update_styles", ctx.args(json!({"updates":updates}))).await?;
    Ok(())
}
fn use_font(family: &str) {
    let Some(ctx) = dialog_context() else { return };
    let generation = dialog_generation();
    let family = family.to_owned();
    let nodes = selected(&ctx);
    crate::run(async move {
        set_font(ctx, nodes, family).await?;
        finish_dialog(generation);
        Ok(())
    });
}
fn eyedropper(ctx: Context, key: &str) {
    // Invoke the browser API through bindings; no eval, injected script or JS module.
    let window = dom::window();
    let constructor = js_sys::Reflect::get(window.as_ref(), &"EyeDropper".into())
        .ok()
        .and_then(|v| v.dyn_into::<js_sys::Function>().ok());
    let Some(constructor) = constructor else {
        dom::toast(
            "Screen color picking is unavailable in this browser. Use the color swatch.",
            false,
        );
        return;
    };
    let result = (|| {
        let instance = js_sys::Reflect::construct(&constructor, &js_sys::Array::new())
            .map_err(|_| "Could not open screen color picker")?;
        let open = js_sys::Reflect::get(&instance, &"open".into())
            .map_err(|_| "Screen color picker unavailable")?
            .dyn_into::<js_sys::Function>()
            .map_err(|_| "Screen color picker unavailable")?;
        open.call0(&instance)
            .map_err(|_| "Could not open screen color picker")?
            .dyn_into::<js_sys::Promise>()
            .map_err(|_| "Screen color picker unavailable")
    })();
    let promise = match result {
        Ok(p) => p,
        Err(e) => {
            dom::toast(e, true);
            return;
        }
    };
    let key = key.to_owned();
    let nodes = selected(&ctx);
    crate::run(async move {
        if let Ok(result) = wasm_bindgen_futures::JsFuture::from(promise).await {
            let color = js_sys::Reflect::get(&result, &"sRGBHex".into())
                .ok()
                .and_then(|v| v.as_string())
                .ok_or("The color picker returned no color")?;
            apply_field(ctx, &nodes, &key, &color);
        }
        Ok(())
    });
}

fn start_scrub(event: Event) {
    let Some(pointer) = event.dyn_ref::<PointerEvent>() else {
        return;
    };
    if pointer.button() != 0 {
        return;
    }
    let Some(label) = dom::closest(&event, "[data-inspector-scrub]") else {
        return;
    };
    let Some(input) = label
        .parent_element()
        .and_then(|p| p.query_selector("input").ok().flatten())
        .and_then(|e| e.dyn_into::<HtmlInputElement>().ok())
    else {
        return;
    };
    if input.disabled() || number_prefix(&input.value()).is_none() {
        return;
    }
    let key = a(&label, "scrub");
    if key.starts_with("attr:") || key == "node-name" {
        return;
    }
    event.prevent_default();
    event.stop_propagation();
    let ctx = context();
    let nodes = selected(&ctx);
    let original = input.value();
    let _ = label.set_pointer_capture(pointer.pointer_id());
    LOCAL.with(|s| {
        s.borrow_mut().scrub = Some(Scrub {
            element: input,
            context: ctx,
            nodes,
            key,
            x: pointer.client_x(),
            original,
            pointer: pointer.pointer_id(),
        })
    });
}
fn move_scrub(event: Event) {
    let Some(pointer) = event.dyn_ref::<PointerEvent>() else {
        return;
    };
    let scrub = LOCAL.with(|s| s.borrow().scrub.clone());
    let Some(scrub) = scrub else { return };
    if scrub.pointer != pointer.pointer_id() {
        return;
    }
    event.prevent_default();
    event.stop_propagation();
    if context().key() != scrub.context.key() {
        cancel_scrub(event);
        return;
    }
    if let Some((value, suffix)) = number_prefix(&scrub.original) {
        let multiplier = if pointer.shift_key() {
            10.0
        } else if pointer.alt_key() {
            0.1
        } else {
            1.0
        };
        let mut value = value + (pointer.client_x() - scrub.x) as f64 * multiplier;
        if scrub.key == "opacity" {
            value = value.clamp(0.0, 100.0);
        } else if ["width", "height", "borderRadius", "fontSize"].contains(&scrub.key.as_str()) {
            value = value.max(0.0);
        }
        let raw = format!("{}{suffix}", fmt(value));
        scrub.element.set_value(&raw);
        preview(&scrub.nodes, &scrub.key, &raw);
    }
}
fn end_scrub(event: Event) {
    let Some(pointer) = event.dyn_ref::<PointerEvent>() else {
        return;
    };
    if !LOCAL.with(|s| {
        s.borrow()
            .scrub
            .as_ref()
            .is_some_and(|s| s.pointer == pointer.pointer_id())
    }) {
        return;
    }
    let scrub = LOCAL.with(|s| s.borrow_mut().scrub.take());
    if let Some(scrub) = scrub {
        let value = scrub.element.value();
        if value != scrub.original && context().key() == scrub.context.key() {
            apply_field(scrub.context, &scrub.nodes, &scrub.key, &value);
        } else {
            restore_preview(&scrub.nodes, &scrub.key);
        }
    }
}
fn cancel_scrub(_event: Event) {
    if let Some(scrub) = LOCAL.with(|s| s.borrow_mut().scrub.take()) {
        scrub.element.set_value(&scrub.original);
        restore_preview(&scrub.nodes, &scrub.key);
    }
}

fn base64(bytes: &[u8]) -> String {
    const TABLE: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for bytes in bytes.chunks(3) {
        let n = ((bytes[0] as u32) << 16)
            | ((bytes.get(1).copied().unwrap_or(0) as u32) << 8)
            | bytes.get(2).copied().unwrap_or(0) as u32;
        out.push(TABLE[(n >> 18) as usize] as char);
        out.push(TABLE[((n >> 12) & 63) as usize] as char);
        out.push(if bytes.len() > 1 {
            TABLE[((n >> 6) & 63) as usize] as char
        } else {
            '='
        });
        out.push(if bytes.len() > 2 {
            TABLE[(n & 63) as usize] as char
        } else {
            '='
        });
    }
    out
}
fn read_image_file(el: &Element) {
    let Some(file) = el
        .dyn_ref::<HtmlInputElement>()
        .and_then(|input| input.files())
        .and_then(|list| list.item(0))
    else {
        return;
    };
    let generation = dialog_generation();
    let mime = file.type_();
    if ![
        "image/png",
        "image/jpeg",
        "image/gif",
        "image/webp",
        "image/avif",
        "image/svg+xml",
    ]
    .contains(&mime.as_str())
    {
        dom::toast("Choose a PNG, JPEG, GIF, WebP, AVIF or SVG image", true);
        return;
    }
    if file.size() > 8_000_000.0 {
        dom::toast("Choose an image smaller than 8 MB", true);
        return;
    }
    crate::run(async move {
        let buffer = wasm_bindgen_futures::JsFuture::from(file.array_buffer())
            .await
            .map_err(|_| "Could not read the image")?;
        let bytes = js_sys::Uint8Array::new(&buffer).to_vec();
        if current_dialog(generation) {
            if let Some(input) = dom::el("inspector-image-url") {
                set_input(&input, &format!("data:{mime};base64,{}", base64(&bytes)));
            }
        }
        Ok(())
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn css_parser_keeps_nested_delimiters_and_custom_property_case() {
        let styles=css_declarations(r#"/* explanation */ --Brand: "a;b:c"; background-image: url("data:image/png;base64,AAAA"); width: calc(100% - var(--space, 8px)); -webkit-text-stroke-width: 2px;"#).unwrap();
        assert_eq!(styles["--Brand"], r#""a;b:c""#);
        assert_eq!(
            styles["backgroundImage"],
            r#"url("data:image/png;base64,AAAA")"#
        );
        assert_eq!(styles["width"], "calc(100% - var(--space, 8px))");
        assert_eq!(styles["WebkitTextStrokeWidth"], "2px");
    }

    #[test]
    fn invalid_css_cannot_partially_replace_a_style_block() {
        for input in [
            "color: red; broken",
            "color: red; width: calc(2px",
            "content: 'broken",
            "width: 5px; /* unclosed",
            "color: red; }",
            "background-image: url(javascript:alert(1))",
        ] {
            assert!(css_declarations(input).is_err(), "accepted {input}");
        }
    }

    #[test]
    fn css_patch_preserves_remote_changes_to_untouched_properties() {
        let baseline = css_declarations("width: 20px; height: 30px; color: red;").unwrap();
        let next = css_declarations("width: 20px; color: blue; opacity: .5;").unwrap();
        let patch = css_patch(&baseline, &next);
        assert_eq!(
            patch,
            json!({"height":"unset","color":"blue","opacity":".5"})
        );
        // A collaborator changed width and added padding while the draft was open.
        let mut current = json!({"width":"90px","height":"30px","color":"red","padding":"8px"});
        merge(&mut current, patch);
        assert_eq!(current["width"], "90px");
        assert_eq!(current["padding"], "8px");
    }

    #[test]
    fn mixed_css_only_exposes_shared_properties() {
        let nodes = vec![
            json!({"styles":{"width":"10px","color":"red","opacity":".5"}}),
            json!({"styles":{"height":"20px","color":"blue","opacity":".5"}}),
        ];
        assert_eq!(
            common_styles(&nodes),
            json!({"opacity":".5"}).as_object().unwrap().clone()
        );
        assert_eq!(same(&nodes, "color"), None);
        assert_eq!(same(&nodes, "opacity"), Some(".5".into()));
        assert_eq!(same(&nodes, "rotate"), Some(String::new()));
    }

    #[test]
    fn numeric_inputs_preserve_css_units_and_unitless_line_height() {
        assert_eq!(to_value("width", "100%").unwrap(), "100%");
        assert_eq!(
            to_value("width", "calc(100% - 24px)").unwrap(),
            "calc(100% - 24px)"
        );
        assert_eq!(to_value("width", ".5").unwrap(), ".5px");
        assert_eq!(to_value("lineHeight", "1.5").unwrap(), "1.5");
        assert_eq!(to_value("opacity", "125%").unwrap(), "1");
        assert_eq!(to_value("opacity", "-15%").unwrap(), "0");
        assert_eq!(to_value("letterSpacing", "5%").unwrap(), "0.05em");
        assert_eq!(to_value("letterSpacing", "0.02em").unwrap(), "0.02em");
        assert_eq!(to_value("rotate", "45°").unwrap(), "45deg");
        assert_eq!(to_value("paddingLeft", "").unwrap(), "unset");
    }

    #[test]
    fn numerical_scrubbing_understands_exponents_and_unicode_suffixes() {
        assert_eq!(number_prefix("-1.2e2px"), Some((-120.0, "px")));
        assert_eq!(number_prefix("2em"), Some((2.0, "em")));
        assert_eq!(number_prefix("45°"), Some((45.0, "°")));
        assert_eq!(number_prefix("var(--size)"), None);
        assert_eq!(number_prefix("NaN"), None);
        assert_eq!(number_prefix("1e999px"), None);
    }

    #[test]
    fn editing_one_padding_side_preserves_shorthand_and_logical_sides() {
        let node = json!({"styles":{"padding":"1px 2px 3px 4px","paddingInline":"10% 20%","paddingTop":"calc(2px + 1em)"}});
        assert_eq!(
            box_sides(&node, "padding"),
            ["calc(2px + 1em)", "20%", "3px", "10%"]
        );
        let patch = geometry_patch(&node, "paddingRight", "9px");
        assert_eq!(patch["paddingLeft"], "10%");
        assert_eq!(patch["paddingTop"], "calc(2px + 1em)");
        assert_eq!(patch["paddingBottom"], "3px");
        assert_eq!(patch["paddingRight"], "9px");
        assert_eq!(patch["paddingInline"], "unset");
    }

    #[test]
    fn paired_padding_keeps_asymmetric_vertical_sides() {
        let node = json!({"styles":{"padding":"1px 2px 3px 4px"}});
        let patch = geometry_patch(&node, "paddingInline", "8px 12px");
        assert_eq!(patch["paddingTop"], "1px");
        assert_eq!(patch["paddingBottom"], "3px");
        assert_eq!(patch["paddingLeft"], "8px");
        assert_eq!(patch["paddingRight"], "12px");
    }

    #[test]
    fn padding_replacement_survives_existing_declaration_order_in_core() {
        let mut file = sheet_core::new_file("Inspector regression");
        file["pages"][0]["children"] = json!([{"id":"board","type":"artboard","name":"Board","styles":{"width":"400px","height":"300px"},"children":[{"id":"n","type":"frame","name":"Frame","styles":{"paddingTop":"5px","paddingInline":"8px","paddingBottom":"7px"},"children":[]}]}]);
        let node = sheet_core::find(&file, "n").unwrap().clone();
        let updates =
            style_updates(&[node], |n| Ok(geometry_patch(n, "paddingInline", "12px"))).unwrap();
        sheet_core::apply(&mut file, "update_styles", &json!({"updates":updates})).unwrap();
        let changed = sheet_core::find(&file, "n").unwrap();
        assert_eq!(
            box_sides(changed, "padding"),
            ["5px", "12px", "7px", "12px"]
        );
    }

    #[test]
    fn failed_multi_selection_patch_is_prepared_without_partial_mutations() {
        let nodes = vec![
            json!({"id":"a","styles":{"boxShadow":"0 1px 2px black"}}),
            json!({"id":"b","styles":{}}),
        ];
        assert!(style_updates(&nodes, |n| field_patch(
            n,
            "shadow:boxShadow:0:color",
            "red"
        ))
        .is_err());
        assert_eq!(nodes[0]["styles"]["boxShadow"], "0 1px 2px black");
    }

    #[test]
    fn independent_radius_preserves_elliptical_other_corners() {
        let node = json!({"styles":{"borderRadius":"10px 20px / 30px 40px"}});
        assert_eq!(
            radius_values(&node),
            ["10px 30px", "20px 40px", "10px 30px", "20px 40px"]
        );
        let patch = geometry_patch(&node, "borderTopLeftRadius", "8px");
        assert_eq!(patch["borderTopRightRadius"], "20px 40px");
        assert_eq!(patch["borderTopLeftRadius"], "8px");
        assert_eq!(patch["borderRadius"], "unset");
        let uniform = geometry_patch(&node, "borderRadius", "5px");
        assert_eq!(uniform["borderTopLeftRadius"], "unset");
        assert_eq!(uniform["borderRadius"], "5px");
    }

    #[test]
    fn sizing_clears_old_flex_basis_when_switching_back_to_fixed() {
        let node = json!({"type":"frame","styles":{"flexGrow":"1","flexBasis":"0px"}});
        let row = json!({"styles":{"display":"flex","flexDirection":"row"}});
        let patch = size_styles(&node, &row, "x", "fixed", 123.5);
        assert_eq!(
            patch,
            json!({"width":"123.5px","flexGrow":"unset","flexBasis":"unset","flexShrink":"0"})
        );
        assert_eq!(size_mode(&node, &row, "x"), "fill");
        let cross = size_styles(&node, &row, "y", "fill", 100.0);
        assert_eq!(cross, json!({"height":"unset","alignSelf":"stretch"}));
    }

    #[test]
    fn fit_and_fill_use_each_selected_layers_parent_axis() {
        let node = json!({"type":"frame","styles":{}});
        let row = json!({"styles":{"display":"flex"}});
        let column = json!({"styles":{"display":"flex","flexDirection":"column"}});
        assert_eq!(size_styles(&node, &row, "x", "fill", 10.0)["flexGrow"], "1");
        assert_eq!(
            size_styles(&node, &column, "x", "fill", 10.0)["alignSelf"],
            "stretch"
        );
        assert_eq!(
            size_styles(&node, &Value::Null, "x", "fit", 10.0)["width"],
            "fit-content"
        );
        let absolute = json!({"type":"frame","styles":{"position":"absolute"}});
        assert_eq!(size_mode(&absolute, &row, "y"), "fit");
    }

    #[test]
    fn hex_alpha_roundtrips_without_losing_eight_bit_precision() {
        for alpha in 0..=255 {
            let raw = format!("#123ABC{alpha:02X}");
            let color = parse_color(&raw).unwrap();
            assert_eq!(
                color_string(&color.hex, color.alpha),
                if alpha == 255 { "#123ABC".into() } else { raw }
            );
        }
        assert_eq!(normalize_color("#abc8", None), "#AABBCC88");
        assert_eq!(normalize_color("123abc", Some(50.0)), "#123ABC80");
        assert_eq!(normalize_color("var(--brand)", Some(50.0)), "var(--brand)");
        assert_eq!(
            normalize_color("oklch(70% .2 200)", None),
            "oklch(70% .2 200)"
        );
    }

    #[test]
    fn rgb_colors_support_modern_syntax_percentages_and_clamping() {
        assert_eq!(normalize_color("rgb(255 0 128 / 50%)", None), "#FF008080");
        assert_eq!(
            normalize_color("rgba(100%, 0%, 50%, .25)", None),
            "#FF008040"
        );
        assert_eq!(normalize_color("rgb(300 -1 20)", None), "#FF0014");
        assert!(parse_color("rgb(NaN 0 0)").is_none());
    }

    #[test]
    fn shadow_edit_keeps_other_layers_and_nonpixel_units() {
        let node = json!({"type":"frame","styles":{"boxShadow":"inset 1rem -2px 3px 4px rgba(0, 0, 0, .2), #123456 0px 2px 6px"}});
        let patch = field_patch(&node, "shadow:boxShadow:0:2", "12").unwrap();
        let parsed = shadows(patch["boxShadow"].as_str().unwrap()).unwrap();
        assert!(parsed[0].inset);
        assert_eq!(parsed[0].lengths, vec!["1rem", "-2px", "12px", "4px"]);
        assert_eq!(parsed[0].color, "rgba(0, 0, 0, .2)");
        assert_eq!(parsed[1].color, "#123456");
        assert!(field_patch(&node, "shadow:boxShadow:0:2", "-2").is_err());
        assert!(field_patch(&node, "shadow:boxShadow:8:color", "red").is_err());
    }

    #[test]
    fn nested_filters_and_drop_shadows_are_not_cut_at_inner_parentheses() {
        let raw="blur(calc(1px + var(--blur, 2px))) drop-shadow(0 2px 4px rgba(0, 0, 0, .3)) brightness(120%)";
        let list = filters(raw).unwrap();
        assert_eq!(list.len(), 3);
        assert_eq!(filter_string(&list), raw);
        let n = json!({"styles":{"filter":raw}});
        let patch = field_patch(&n, "filter:filter:1", "1px 3px 5px #0008").unwrap();
        assert!(patch["filter"]
            .as_str()
            .unwrap()
            .contains("blur(calc(1px + var(--blur, 2px)))"));
        assert!(patch["filter"]
            .as_str()
            .unwrap()
            .contains("drop-shadow(1px 3px 5px #0008)"));
    }

    #[test]
    fn gradient_angle_edit_preserves_color_space_and_stop_positions() {
        let raw = "linear-gradient(180deg in oklab, rgb(1 2 3 / 50%) 10% 20%, var(--brand) 80%)";
        let n = json!({"styles":{"backgroundImage":raw}});
        let patch = field_patch(&n, "gradient:angle", "45").unwrap();
        assert_eq!(
            patch["backgroundImage"],
            "linear-gradient(45deg in oklab, rgb(1 2 3 / 50%) 10% 20%, var(--brand) 80%)"
        );
        let patch = field_patch(&n, "gradient:color:1", "#ABCDEF").unwrap();
        assert_eq!(
            patch["backgroundImage"],
            "linear-gradient(180deg in oklab, rgb(1 2 3 / 50%) 10% 20%, #ABCDEF 80%)"
        );
    }

    #[test]
    fn gradient_roundtrip_preserves_radial_and_conic_headers() {
        for raw in [
            "radial-gradient(circle at 20% 30%, red, blue)",
            "conic-gradient(from 45deg at 50% 50%, red 0deg, blue 1turn)",
            "linear-gradient(to bottom right, red 0%, blue 100%)",
        ] {
            assert_eq!(gradient_string(&gradient(raw).unwrap()), raw);
        }
        assert!(gradient("url(image.png)").is_none());
    }

    #[test]
    fn image_url_quoting_cannot_inject_extra_declarations() {
        assert_eq!(
            image_url("https://example.com/a\"b.png").unwrap(),
            "url(\"https://example.com/a\\\"b.png\")"
        );
        assert!(image_url("javascript:alert(1)").is_err());
        assert!(image_url("file:///secret").is_err());
        assert_eq!(
            image_url("/file-assets/f/image.png").unwrap(),
            "url(\"/file-assets/f/image.png\")"
        );
    }

    #[test]
    fn attributes_read_both_schema_pairs_and_svg_root_strings() {
        let pair = json!({"type":"svg-element","attrs":[["d","M0 0L20 20"],["fill","#FF0000"]]});
        assert_eq!(attr_value(&pair, "d"), "M0 0L20 20");
        let root =
            json!({"type":"svg","svg":{"attrs":"viewBox=\"0 0 20 20\" aria-label='A &amp; B'"}});
        assert_eq!(attr_value(&root, "viewBox"), "0 0 20 20");
        assert_eq!(attr_value(&root, "aria-label"), "A & B");
        let object = json!({"type":"image","attrs":{"alt":"A"},"src":"/file-assets/a.png"});
        assert_eq!(attr_value(&object, "src"), "/file-assets/a.png");
        assert!(validate_attr("onload", "alert(1)").is_err());
        assert!(validate_attr("href", "javascript:alert(1)").is_err());
        assert!(validate_attr("href", "#gradient").is_ok());
    }

    #[test]
    fn svg_paint_uses_existing_atomic_style_api_and_geometry_uses_attr_patch() {
        let nodes = vec![json!({"id":"path","type":"svg-element"})];
        let (op, args) = attribute_mutation(&nodes, "stroke-width", "2").unwrap();
        assert_eq!(op, "update_styles");
        assert_eq!(args["updates"][0]["styles"]["strokeWidth"], "2");
        let (op, args) = attribute_mutation(&nodes, "fill", "").unwrap();
        assert_eq!(op, "remove_styles");
        assert_eq!(args["properties"], json!(["fill"]));
        let (op, args) = attribute_mutation(&nodes, "d", "M0 0L10 10").unwrap();
        assert_eq!(op, "set_node_attrs");
        assert_eq!(args["updates"][0]["attrs"]["d"], "M0 0L10 10");
        assert!(attribute_mutation(&nodes, "fill", "url(javascript:alert(1))").is_err());
    }

    #[test]
    fn selection_colors_deduplicate_overlapping_selected_subtrees() {
        let child = json!({"id":"c","styles":{"color":"#ABCDEF"},"attrs":[["stroke","#12345680"]]});
        let parent =
            json!({"id":"p","styles":{"backgroundColor":"#ABCDEF"},"children":[child.clone()]});
        let mut out = BTreeMap::new();
        let mut seen = BTreeSet::new();
        collect_colors(&parent, &mut out, &mut seen);
        collect_colors(&child, &mut out, &mut seen);
        assert_eq!(out["#ABCDEF"], 2);
        assert_eq!(out["#12345680"], 1);
    }

    #[test]
    fn tokens_and_comment_deletion_handle_persisted_forms() {
        assert!(valid_token_name("--color-brand_2"));
        for bad in ["--", "color-brand", "--a b", "--x; color"] {
            assert!(!valid_token_name(bad));
        }
        assert!(thread_deleted(&json!({"deleted":true})));
        assert!(thread_deleted(&json!({"deletedAt":"2026-01-01"})));
        assert!(thread_deleted(&json!({"status":"deleted"})));
        assert!(!thread_deleted(
            &json!({"status":"resolved","deletedAt":null})
        ));
    }

    #[test]
    fn uploaded_images_encode_all_base64_tail_lengths() {
        for (raw, encoded) in [
            ("", ""),
            ("f", "Zg=="),
            ("fo", "Zm8="),
            ("foo", "Zm9v"),
            ("foobar", "Zm9vYmFy"),
        ] {
            assert_eq!(base64(raw.as_bytes()), encoded);
        }
        assert_eq!(base64(&[0, 255, 128]), "AP+A");
    }

    #[test]
    fn tool_code_unwraps_mcp_and_plain_results_without_json_quotes() {
        assert_eq!(tool_text(&json!("<div />")).unwrap(), "<div />");
        assert_eq!(tool_text(&json!({"content":[{"type":"text","text":"File revision 12"},{"type":"text","text":"\"<div />\""}]})).unwrap(),"<div />");
        assert_eq!(
            tool_text(&json!({"result":{"code":"<span />"}})).unwrap(),
            "<span />"
        );
        assert!(tool_text(&json!({"unknown":1})).is_err());
    }
}
