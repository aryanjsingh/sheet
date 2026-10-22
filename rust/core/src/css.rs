//! CSS parsing and safe, deterministic normalization. Mutations use the checked API.
use crate::{color, number, parse_number, put, re, ss, string, Styles};
use serde_json::Value;

pub const TEXT_PROPS: &[&str] = &[
    "color",
    "fontFamily",
    "fontSize",
    "fontWeight",
    "fontStyle",
    "lineHeight",
    "letterSpacing",
    "wordSpacing",
    "textAlign",
    "textTransform",
    "fontVariant",
    "fontVariantNumeric",
    "fontFeatureSettings",
    "fontVariationSettings",
    "fontStretch",
    "textShadow",
    "textWrap",
    "textIndent",
    "hyphens",
    "whiteSpace",
    "textDecoration",
    "textDecorationLine",
    "textDecorationColor",
    "textDecorationStyle",
    "textDecorationThickness",
    "textUnderlineOffset",
    "textUnderlinePosition",
    "textOverflow",
    "webkitLineClamp",
    "WebkitLineClamp",
];
pub fn inherited_text(key: &str) -> bool {
    TEXT_PROPS.contains(&key)
        && !key.starts_with("textDecoration")
        && ![
            "textOverflow",
            "textUnderlineOffset",
            "textUnderlinePosition",
            "webkitLineClamp",
            "WebkitLineClamp",
        ]
        .contains(&key)
}
pub fn camel(name: &str) -> String {
    if name.starts_with("--") {
        return name.into();
    }
    let mut out = String::new();
    let mut upper = false;
    for c in name.chars() {
        if c == '-' {
            upper = true;
        } else {
            out.push(if upper { c.to_ascii_uppercase() } else { c });
            upper = false;
        }
    }
    out
}
pub fn kebab(name: &str) -> String {
    if name.starts_with("--") {
        return name.into();
    }
    let mut out = String::new();
    for c in name.chars() {
        if c.is_ascii_uppercase() {
            out.push('-');
            out.push(c.to_ascii_lowercase());
        } else {
            out.push(c)
        }
    }
    if ["webkit-", "moz-", "ms-"]
        .iter()
        .any(|p| out.starts_with(p))
    {
        out.insert(0, '-');
    }
    out
}
/// Split only at the top level; preserve quotes, escapes, data URLs and functions.
pub(crate) fn split(value: &str, delimiter: Option<char>) -> Vec<String> {
    let mut out = vec![];
    let mut start = 0;
    let mut depth = 0;
    let mut quote = None;
    let mut escape = false;
    for (i, c) in value.char_indices() {
        if escape {
            escape = false;
            continue;
        }
        if c == '\\' {
            escape = true;
            continue;
        }
        if let Some(q) = quote {
            if c == q {
                quote = None;
            }
            continue;
        }
        if c == '\'' || c == '"' {
            quote = Some(c);
            continue;
        }
        if c == '(' || c == '[' {
            depth += 1;
        } else if c == ')' || c == ']' {
            depth -= 1;
        }
        if depth == 0 && delimiter.map_or(c.is_whitespace(), |d| c == d) {
            let part = value[start..i].trim();
            if !part.is_empty() {
                out.push(part.into());
            }
            start = i + c.len_utf8();
        }
    }
    let last = value[start..].trim();
    if !last.is_empty() {
        out.push(last.into());
    }
    out
}
#[derive(Clone, Debug)]
pub(crate) struct Declaration {
    pub name: String,
    pub value: String,
    pub important: bool,
}
pub(crate) fn declarations(text: &str) -> Result<Vec<Declaration>, String> {
    let clean = strip_comments(text)?;
    let mut out = vec![];
    for chunk in split(&clean, Some(';')) {
        if let Some((key, raw)) = chunk.split_once(':') {
            let key = key.trim();
            let raw = raw.trim();
            let imp = re!(r"(?i)\s*!important\s*$");
            let important = imp.is_match(raw);
            let value = imp.replace(raw, "").trim().to_owned();
            if !key.is_empty() && !value.is_empty() {
                out.push(Declaration {
                    name: if key.starts_with("--") {
                        key.into()
                    } else {
                        key.to_ascii_lowercase()
                    },
                    value,
                    important,
                });
            }
        } else if !chunk.trim().is_empty() {
            return Err(format!("Invalid CSS declaration: {chunk}"));
        }
    }
    Ok(out)
}
pub fn parse_declarations(text: &str) -> Result<Vec<(String, String)>, String> {
    Ok(declarations(text)?
        .into_iter()
        .map(|d| (d.name, d.value))
        .collect())
}
fn strip_comments(s: &str) -> Result<String, String> {
    let mut chars = s.chars().peekable();
    let mut out = String::new();
    let mut quote = None;
    let mut escape = false;
    while let Some(c) = chars.next() {
        if escape {
            out.push(c);
            escape = false;
            continue;
        }
        if c == '\\' {
            out.push(c);
            escape = true;
            continue;
        }
        if let Some(q) = quote {
            out.push(c);
            if q == c {
                quote = None;
            }
            continue;
        }
        if c == '\'' || c == '"' {
            quote = Some(c);
            out.push(c);
        } else if c == '/' && chars.peek() == Some(&'*') {
            chars.next();
            let mut closed = false;
            while let Some(n) = chars.next() {
                if n == '*' && chars.peek() == Some(&'/') {
                    chars.next();
                    closed = true;
                    break;
                }
            }
            if !closed {
                return Err("Unterminated CSS comment".into());
            }
        } else {
            out.push(c);
        }
    }
    Ok(out)
}
fn decode_escapes(s: &str) -> String {
    let mut out = String::new();
    let mut it = s.chars().peekable();
    while let Some(c) = it.next() {
        if c != '\\' {
            out.push(c);
            continue;
        }
        let mut hex = String::new();
        while hex.len() < 6 && it.peek().is_some_and(|c| c.is_ascii_hexdigit()) {
            hex.push(it.next().unwrap());
        }
        if !hex.is_empty() {
            if it.peek().is_some_and(|c| c.is_ascii_whitespace()) {
                it.next();
            }
            out.push(
                u32::from_str_radix(&hex, 16)
                    .ok()
                    .and_then(char::from_u32)
                    .unwrap_or('\u{FFFD}'),
            );
        } else if let Some(c) = it.next() {
            if c != '\n' && c != '\r' && c != '\u{c}' {
                out.push(c);
            }
        }
    }
    out
}
pub fn safe_image_url(url: &str) -> bool {
    let u = url.trim();
    if u.chars().any(|c| c.is_control()) {
        return false;
    }
    let low = u.to_ascii_lowercase();
    low.starts_with("https://")
        || low.starts_with("http://")
        || low.starts_with("/assets/")
        || low.starts_with("/file-assets/")
        || re!(r"(?i)^data:image/(?:png|jpe?g|gif|webp|avif|svg\+xml|bmp|x-icon)(?:;base64)?,")
            .is_match(u)
}
/// Validate a single declaration, including escaped schemes and structural injection.
pub fn assert_safe_value(name: &str, value: &str) -> Result<(), String> {
    if !re!(r"^(?:--[A-Za-z0-9_-]+|-?[A-Za-z][A-Za-z0-9_-]*)$").is_match(name)
        || name == "__proto__"
    {
        return Err(format!("Invalid CSS property \"{name}\""));
    }
    if ["behavior", "-moz-binding", "MozBinding", "mozBinding"].contains(&name) {
        return Err(format!("Unsafe CSS property {name}"));
    }
    if value.len() > 5_000_000 {
        return Err("CSS value exceeds 5 MB".into());
    }
    let clean = strip_comments(value)?;
    let decoded = decode_escapes(&clean);
    let low = decoded.to_ascii_lowercase();
    let compact: String = low.chars().filter(|c| !c.is_control()).collect();
    if compact.contains("javascript:")
        || compact.contains("vbscript:")
        || compact.contains("@import")
        || re!(r"(?i)expression\s*\(|-moz-binding|behavior\s*:").is_match(&compact)
        || value.contains('<')
        || value.contains('>')
    {
        return Err(format!("Unsafe CSS value for {name}"));
    }
    let mut stack = vec![];
    let mut quote = None;
    let mut escaped = false;
    for c in clean.chars() {
        if escaped {
            escaped = false;
            continue;
        }
        if c == '\\' {
            escaped = true;
            continue;
        }
        if let Some(q) = quote {
            if c == q {
                quote = None;
            } else if c == '\n' || c == '\r' || c == '\u{c}' {
                return Err("Newline inside CSS string".into());
            }
            continue;
        }
        if c == '\'' || c == '"' {
            quote = Some(c);
        } else if c == '(' || c == '[' {
            stack.push(c);
            if stack.len() > 128 {
                return Err("CSS exceeds 128 levels of nesting".into());
            }
        } else if c == ')' || c == ']' {
            if stack.pop() != Some(if c == ')' { '(' } else { '[' }) {
                return Err(format!("Unbalanced CSS value for {name}"));
            }
        } else if c == '{' || c == '}' || (c == ';' && stack.is_empty()) || c == '\0' {
            return Err(format!("Unsafe CSS delimiter in {name}"));
        }
    }
    if quote.is_some() || !stack.is_empty() || escaped {
        return Err(format!("Unbalanced CSS value for {name}"));
    }
    // URL tokenization happens after CSS escape/comment decoding, closing scheme obfuscations.
    for cap in re!(r"(?is)url\s*\((.*?)\)").captures_iter(&decoded) {
        let u = cap[1].trim().trim_matches(['\'', '"']).trim();
        if !(u.starts_with('#') && !u.chars().any(char::is_whitespace)) && !safe_image_url(u) {
            return Err(format!(
                "Unsupported url() in {name}: use https, local asset, fragment or image URLs"
            ));
        }
    }
    Ok(())
}
/// Sanitizing, infallible view for callers required by the migration contract.
/// Invalid declarations are omitted. Document writes use `try_normalize_styles` and fail atomically.
pub fn normalize_styles(input: &Value) -> Value {
    if let Ok(styles) = try_normalize_styles(input) {
        return styles;
    }
    let mut out = Styles::new();
    if let Some(m) = input.as_object() {
        for (k, v) in m {
            let one = Value::Object([(k.clone(), v.clone())].into_iter().collect());
            if let Ok(Value::Object(styles)) = try_normalize_styles(&one) {
                out.extend(styles);
            }
        }
    }
    rotation_origin(&mut out);
    Value::Object(out)
}
pub fn try_normalize_styles(input: &Value) -> Result<Value, String> {
    Ok(Value::Object(normalize(input)?))
}
pub(crate) fn normalize(input: &Value) -> Result<Styles, String> {
    let map = input.as_object().ok_or("Styles must be an object")?;
    let mut out = Styles::new();
    for (name, raw) in map {
        if raw.is_null() || raw.as_str() == Some("") {
            continue;
        }
        if !raw.is_string() && !raw.is_number() {
            return Err(format!("CSS value for {name} must be a string or number"));
        }
        let key = camel(&if name.starts_with("--") {
            name.clone()
        } else if name.contains('-') {
            name.to_ascii_lowercase()
        } else {
            name.clone()
        });
        let value = if raw.is_number()
            && raw.as_f64() != Some(0.0)
            && !key.starts_with("--")
            && !is_unitless(&key)
        {
            format!("{}px", string(raw))
        } else {
            string(raw).trim().to_owned()
        };
        assert_safe_value(&key, &value)?;
        // Do not rewrite hashes inside URL identifiers, quoted text or custom properties.
        let value = if key.starts_with("--") {
            value
        } else {
            normalize_value(&value)
        };
        reset_shorthand(&mut out, &key);
        if key == "transform"
            && ["rotate", "translate", "scale"]
                .iter()
                .any(|k| map.contains_key(*k))
        {
            put(&mut out, "transform", value);
            continue;
        }
        for (k, v) in expand(&key, &value) {
            canonical(&mut out, &k, &v);
        }
    }
    rotation_origin(&mut out);
    Ok(out)
}
/// A later shorthand resets previously stored members of its CSS family.
pub(crate) fn reset_shorthand(styles: &mut Styles, key: &str) {
    let remove: Vec<_> = styles
        .keys()
        .filter(|k| match key {
            "padding" | "margin" => {
                k.as_str() == key
                    || [
                        "Top",
                        "Right",
                        "Bottom",
                        "Left",
                        "Block",
                        "Inline",
                        "BlockStart",
                        "BlockEnd",
                        "InlineStart",
                        "InlineEnd",
                    ]
                    .iter()
                    .any(|s| k.as_str() == format!("{key}{s}"))
            }
            "borderRadius" => k.starts_with("border") && k.ends_with("Radius"),
            "border" => {
                k.as_str() == "border"
                    || k.starts_with("borderImage")
                    || re!(r"^border(?:Top|Right|Bottom|Left)?(?:Width|Style|Color)?$").is_match(k)
            }
            "borderTop" | "borderRight" | "borderBottom" | "borderLeft" => {
                k.as_str() == key
                    || ["Width", "Style", "Color"]
                        .iter()
                        .any(|s| k.as_str() == format!("{key}{s}"))
            }
            "background" => k.starts_with("background"),
            "font" => k.starts_with("font") || k.as_str() == "lineHeight",
            "gap" => ["gap", "rowGap", "columnGap"].contains(&k.as_str()),
            "transform" => k.as_str() == "transform",
            _ => false,
        })
        .cloned()
        .collect();
    for k in remove {
        styles.shift_remove(&k);
    }
}
pub(crate) fn rotation_origin(out: &mut Styles) {
    if out.contains_key("rotate")
        && !re!(r"^-?0(?:deg)?$").is_match(ss(out, "rotate"))
        && !out.contains_key("transformOrigin")
    {
        let v = if ss(out, "position") == "absolute" {
            "0% 0%"
        } else {
            "50% 50%"
        };
        put(out, "transformOrigin", v);
    }
}
fn is_unitless(key: &str) -> bool {
    [
        "opacity",
        "zIndex",
        "fontWeight",
        "flex",
        "flexGrow",
        "flexShrink",
        "order",
        "lineHeight",
        "scale",
        "aspectRatio",
        "gridRow",
        "gridColumn",
        "fillOpacity",
        "strokeOpacity",
        "strokeWidth",
        "stopOpacity",
        "zoom",
    ]
    .contains(&key)
}
pub fn normalize_value(value: &str) -> String {
    // Token-aware enough to leave URL fragments and string contents byte-for-byte intact.
    let mut out = String::new();
    let mut i = 0;
    let bytes = value.as_bytes();
    while i < bytes.len() {
        let c = bytes[i];
        if c == b'\'' || c == b'"' {
            let start = i;
            i += 1;
            while i < bytes.len() {
                if bytes[i] == b'\\' {
                    i = (i + 2).min(bytes.len());
                } else if bytes[i] == c {
                    i += 1;
                    break;
                } else {
                    i += 1;
                }
            }
            out.push_str(&value[start..i]);
            continue;
        }
        if value[i..]
            .get(..4)
            .is_some_and(|x| x.eq_ignore_ascii_case("url("))
        {
            let start = i;
            let mut depth = 1;
            i += 4;
            while i < bytes.len() && depth > 0 {
                if bytes[i] == b'(' {
                    depth += 1;
                } else if bytes[i] == b')' {
                    depth -= 1;
                }
                i += 1;
            }
            out.push_str(&value[start..i]);
            continue;
        }
        if c == b'#' {
            let start = i;
            i += 1;
            while i < bytes.len() && bytes[i].is_ascii_hexdigit() {
                i += 1;
            }
            let h = &value[start + 1..i];
            if [3, 4, 6, 8].contains(&h.len())
                && (i == bytes.len()
                    || !bytes[i].is_ascii_alphanumeric() && bytes[i] != b'_' && bytes[i] != b'-')
            {
                out.push('#');
                for ch in h.chars() {
                    out.push(ch.to_ascii_uppercase());
                    if h.len() <= 4 {
                        out.push(ch.to_ascii_uppercase());
                    }
                }
            } else {
                out.push_str(&value[start..i]);
            }
            continue;
        }
        let ch = value[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}
fn canonical(out: &mut Styles, key: &str, value: &str) {
    let v=if key.starts_with("--"){value.into()}else if key=="color"||key.ends_with("Color"){color::hex(value)}else if key=="boxShadow"||key=="textShadow"{shadow(value)}else if ["overflow","overflowX","overflowY"].contains(&key)&&value=="hidden"{"clip".into()}else if re!(r"^(?:width|height|minWidth|maxWidth|minHeight|maxHeight|top|left|right|bottom|inset|flexBasis|gap|rowGap|columnGap|padding\w*|margin\w*|border\w*Width|border\w*Radius|outlineWidth|outlineOffset|fontSize|textIndent|textUnderlineOffset|textDecorationThickness)$").is_match(key){split(value,None).into_iter().map(|v|if v=="0"{"0px".into()}else{v}).collect::<Vec<_>>().join(" ")}else{value.into()};
    if ["textDecoration", "textDecorationLine"].contains(&key)
        && re!(r"underline|line-through|overline").is_match(&v)
    {
        put(
            out,
            key,
            if v.chars().any(|c| c.is_ascii_digit()) {
                v
            } else {
                format!("{v} 1px")
            },
        );
        put(out, "textUnderlinePosition", "from-font");
    } else {
        put(out, key, v);
    }
}
fn shadow(value: &str) -> String {
    if value == "none" {
        return value.into();
    }
    split(value, Some(','))
        .into_iter()
        .map(|layer| {
            let tokens = split(&layer, None);
            if tokens
                .iter()
                .any(|s| s.starts_with("var(") || s.starts_with("calc("))
            {
                return layer;
            }
            let mut lengths = vec![];
            let mut colors = vec![];
            let mut inset = false;
            for t in tokens {
                if t.eq_ignore_ascii_case("inset") {
                    inset = true;
                } else if re!(r"^-?[\d.]+(?:px|em|rem)?$").is_match(&t) {
                    lengths.push(if t.parse::<f64>().is_ok() {
                        format!("{t}px")
                    } else {
                        t
                    });
                } else {
                    colors.push(color::hex(&t));
                }
            }
            colors.extend(lengths);
            if inset {
                colors.push("inset".into());
            }
            colors.join(" ")
        })
        .collect::<Vec<_>>()
        .join(", ")
}
fn pair(key: &str, value: &str) -> Vec<(String, String)> {
    vec![(key.into(), value.into())]
}
fn expand(key: &str, value: &str) -> Vec<(String, String)> {
    if key.starts_with("--") {
        return pair(key, value);
    }
    if key == "background" {
        return background(value);
    }
    if key == "backgroundImage" {
        return pair(key, &gradient(value));
    }
    if [
        "border",
        "borderTop",
        "borderRight",
        "borderBottom",
        "borderLeft",
    ]
    .contains(&key)
    {
        if value == "none" || value == "0" {
            return pair(&format!("{key}Width"), "0px");
        }
        let p = split(value, None);
        let width = p
            .iter()
            .find(|x| re!(r"^-?[\d.]+(?:px|em|rem)?$|^(?:thin|medium|thick)$").is_match(x));
        let style = p.iter().find(|x| {
            re!(r"^(?:none|hidden|dotted|dashed|solid|double|groove|ridge|inset|outset)$")
                .is_match(x)
        });
        let color = p.iter().find(|x| Some(*x) != width && Some(*x) != style);
        if p.len() > 3 || (p.len() == 1 && p[0].starts_with("var(")) {
            return pair(key, value);
        }
        let mut out = vec![
            (format!("{key}Width"), width.map_or("1px", |s| s).into()),
            (format!("{key}Style"), style.map_or("solid", |s| s).into()),
        ];
        if let Some(c) = color {
            out.push((format!("{key}Color"), c.clone()));
        }
        return out;
    }
    if key == "transform" {
        return transform(value);
    }
    if key == "outline" {
        return pair(
            key,
            &split(value, None)
                .iter()
                .map(|v| color::hex(v))
                .collect::<Vec<_>>()
                .join(" "),
        );
    }
    if key == "inset" {
        let p = split(value, None);
        if (1..=4).contains(&p.len()) {
            let sides = quad(&p);
            return ["top", "right", "bottom", "left"]
                .into_iter()
                .zip(sides)
                .map(|(k, v)| (k.into(), v))
                .collect();
        }
    }
    if key == "gap" {
        let p = split(value, None);
        if p.len() == 2 && p[0] != p[1] {
            return vec![
                ("rowGap".into(), p[0].clone()),
                ("columnGap".into(), p[1].clone()),
            ];
        }
    }
    if key == "gridTemplateColumns" || key == "gridTemplateRows" {
        return pair(key, &re!(r"\s*,\s*").replace_all(value, ", "));
    }
    if key == "flex" {
        match value {
            "none" => {
                return vec![
                    ("flexGrow".into(), "0".into()),
                    ("flexShrink".into(), "0".into()),
                    ("flexBasis".into(), "auto".into()),
                ]
            }
            "auto" | "initial" => {
                return vec![
                    (
                        "flexGrow".into(),
                        if value == "auto" { "1" } else { "0" }.into(),
                    ),
                    ("flexShrink".into(), "1".into()),
                    ("flexBasis".into(), "auto".into()),
                ]
            }
            _ => {}
        }
        if value.starts_with("var(") {
            return pair(key, value);
        }
        let p = split(value, None);
        let nums: Vec<_> = p.iter().filter(|p| p.parse::<f64>().is_ok()).collect();
        let basis = p.iter().find(|p| p.parse::<f64>().is_err());
        return vec![
            ("flexGrow".into(), nums.first().map_or("1", |s| s).into()),
            ("flexShrink".into(), nums.get(1).map_or("1", |s| s).into()),
            (
                "flexBasis".into(),
                basis
                    .map_or(if nums.is_empty() { "auto" } else { "0%" }, |s| s)
                    .into(),
            ),
        ];
    }
    if key == "font" {
        if let Some(c)=re!(r"(?i)^((?:(?:italic|oblique|normal|small-caps|bold|bolder|lighter|\d{3})\s+)*)([\d.]+(?:px|em|rem|%|pt))(?:\s*/\s*([\d.]+(?:px|em|rem|%)?|normal))?\s+(.+)$").captures(value){
            let mut out=vec![("fontSizeAdjust".into(),"none".into()),("fontSize".into(),c[2].into()),("fontFamily".into(),c[4].trim().into())];for t in c[1].split_whitespace(){match t{"italic"|"oblique"=>out.push(("fontStyle".into(),t.into())),"bold"=>out.push(("fontWeight".into(),"700".into())),"small-caps"=>out.push(("fontVariant".into(),t.into())),x if x.parse::<u32>().is_ok()=>out.push(("fontWeight".into(),x.into())),_=>{}}}
            if let Some(h)=c.get(3){if h.as_str()!="normal"{out.extend(expand("lineHeight",h.as_str()));}}return out;
        }
    }
    if key == "lineHeight" {
        if value == "normal" {
            return vec![];
        }
        if re!(r"^-?[\d.]+(?:em)?$").is_match(value) {
            if let Some(n) = parse_number(value) {
                return pair(
                    key,
                    &format!("{}%", number((n * 100_000.0).round() / 1000.0)),
                );
            }
        }
    }
    if key == "animation" {
        return vec![
            ("animationRangeEnd".into(), "normal".into()),
            ("animationRangeStart".into(), "normal".into()),
            ("animationTimeline".into(), "auto".into()),
        ];
    }
    if key.starts_with("animation") || key.starts_with("transition") {
        return vec![];
    }
    if [
        "alignItems",
        "alignSelf",
        "alignContent",
        "justifyContent",
        "justifyItems",
        "justifySelf",
    ]
    .contains(&key)
    {
        return pair(
            key,
            match value {
                "flex-start" => "start",
                "flex-end" => "end",
                v => v,
            },
        );
    }
    pair(key, value)
}
fn background(value: &str) -> Vec<(String, String)> {
    // Complex/layered shorthands retain all attachment, clipping and per-layer sizing semantics.
    let layers = split(value, Some(','));
    if layers.len() != 1 {
        return pair("background", value);
    }
    let tokens = split(value, None);
    let mut out = vec![];
    let mut images = vec![];
    let mut rest = vec![];
    let mut repeat = None;
    for t in tokens {
        if re!(r"(?i)^(?:url|(?:repeating-)?(?:linear|radial|conic)-gradient)\(").is_match(&t) {
            images.push(t);
        } else if [
            "repeat",
            "no-repeat",
            "repeat-x",
            "repeat-y",
            "space",
            "round",
        ]
        .contains(&t.as_str())
        {
            repeat = Some(t);
        } else if color::parse(&t).is_some() {
            out.push(("backgroundColor".into(), color::hex(&t)));
        } else if t.starts_with("var(") && images.is_empty() {
            return pair("background", value);
        } else if [
            "scroll",
            "fixed",
            "local",
            "border-box",
            "padding-box",
            "content-box",
            "text",
        ]
        .contains(&t.as_str())
        {
            return pair("background", value);
        } else {
            rest.push(t);
        }
    }
    if !images.is_empty() {
        out.push(("backgroundImage".into(), gradient(&images.join(", "))));
        let rest = rest.join(" ");
        let p = split(&rest, Some('/'));
        if let Some(pos) = p.first() {
            if !pos.is_empty() {
                let pos = pos
                    .split_whitespace()
                    .map(|p| if p == "center" { "50%" } else { p })
                    .collect::<Vec<_>>()
                    .join(" ");
                out.push((
                    "backgroundPosition".into(),
                    if pos == "50% 50%" { "50%".into() } else { pos },
                ));
            }
        }
        if let Some(size) = p.get(1) {
            out.push((
                "backgroundSize".into(),
                size.strip_suffix(" auto").unwrap_or(size).into(),
            ));
        }
        if let Some(r) = repeat {
            out.push(("backgroundRepeat".into(), r));
        }
    }
    if out.is_empty() {
        pair("background", value)
    } else {
        out
    }
}
/// Canonicalize the simple legacy forms. Every unrecognized layer is preserved verbatim.
fn gradient(value: &str) -> String {
    split(value, Some(','))
        .into_iter()
        .map(|v| gradient_layer(&v).unwrap_or(v))
        .collect::<Vec<_>>()
        .join(", ")
}
fn gradient_layer(value: &str) -> Option<String> {
    let cap = re!(r"(?is)^(linear|radial|conic)-gradient\((.*)\)$").captures(value)?;
    let mut parts = split(&cap[2], Some(','));
    if parts.len() < 2 {
        return None;
    }
    // Existing interpolation, token fallback, color-mix(), repeated stops and hints remain exact.
    if re!(r"(?i)\bin\s+\w|var\(|color-mix\(").is_match(&cap[2]) {
        return Some(value.into());
    }
    let first = split(&parts[0], None);
    let config = if first.first().and_then(|s| color::parse(s)).is_some() {
        String::new()
    } else {
        parts.remove(0)
    };
    let mut stops = vec![];
    for part in parts {
        let p = split(&part, None);
        if p.is_empty() || p.len() > 2 {
            return None;
        }
        let color = color::parse(&p[0])?;
        let pos = if let Some(p) = p.get(1) {
            if !p.ends_with('%') {
                return None;
            }
            Some(parse_number(p)?)
        } else {
            None
        };
        stops.push((color::oklab(color), pos));
    }
    if stops.len() < 2 {
        return None;
    }
    if stops[0].1.is_none() {
        stops[0].1 = Some(0.0);
    }
    let last = stops.len() - 1;
    if stops[last].1.is_none() {
        stops[last].1 = Some(100.0);
    }
    // Follow CSS stop fixup, including descending explicit positions.
    let mut prev = 0;
    for i in 1..stops.len() {
        if let Some(end) = stops[i].1 {
            let start = stops[prev].1.unwrap();
            let end = end.max(start);
            stops[i].1 = Some(end);
            for j in prev + 1..i {
                stops[j].1 = Some(start + (end - start) * (j - prev) as f64 / (i - prev) as f64);
            }
            prev = i;
        }
    }
    let stops = stops
        .into_iter()
        .map(|(c, p)| format!("{c} {}%", number((p.unwrap() * 10000.0).round() / 10000.0)))
        .collect::<Vec<_>>()
        .join(", ");
    match &cap[1] {
        "linear" => {
            let angle = if config.is_empty() {
                180.0
            } else if let Some(side) = config.strip_prefix("to ") {
                match side {
                    "top" => 0.0,
                    "right" => 90.0,
                    "bottom" => 180.0,
                    "left" => 270.0,
                    "top right" | "right top" => 45.0,
                    "bottom right" | "right bottom" => 135.0,
                    "bottom left" | "left bottom" => 225.0,
                    "top left" | "left top" => 315.0,
                    _ => return None,
                }
            } else {
                color::angle(&config)?
            };
            Some(format!(
                "linear-gradient(in oklab {}deg, {stops})",
                number((angle * 10000.0).round() / 10000.0)
            ))
        }
        "radial" => {
            // Do not change ellipse dimensions or geometry.
            let cfg = if config.is_empty() {
                "ellipse farthest-corner at 50% 50%".into()
            } else {
                config
            };
            Some(format!("radial-gradient({cfg} in oklab, {stops})"))
        }
        "conic" => {
            let cfg = if config.is_empty() {
                "from 0deg at 50% 50%".into()
            } else {
                config
            };
            Some(format!("conic-gradient(in oklab {cfg}, {stops})"))
        }
        _ => None,
    }
}
fn transform(value: &str) -> Vec<(String, String)> {
    if value == "none" {
        return pair("transform", "none");
    }
    let captures: Vec<_> = re!(r"(?i)([a-z0-9]+)\(([^()]*)\)")
        .captures_iter(value)
        .collect();
    if captures.len() == 1
        && ["rotate", "rotatez"].contains(&captures[0][1].to_ascii_lowercase().as_str())
    {
        if let Some(a) = color::angle(&captures[0][2]) {
            return pair(
                "rotate",
                &format!("{}deg", number((a * 10000.0).round() / 10000.0)),
            );
        }
    }
    if captures.len() == 1
        && ["translate", "translatex", "translatey"]
            .contains(&captures[0][1].to_ascii_lowercase().as_str())
    {
        let c = &captures[0];
        let args: Vec<_> = c[2]
            .split(|c: char| c == ',' || c.is_whitespace())
            .filter(|s| !s.is_empty())
            .collect();
        if (1..=2).contains(&args.len()) {
            return pair(
                "translate",
                &match c[1].to_ascii_lowercase().as_str() {
                    "translatey" => format!("0px {}", args[0]),
                    _ if args.len() == 2 => format!("{} {}", args[0], args[1]),
                    _ => args[0].into(),
                },
            );
        }
    }
    // Matrix, scale, skew, nested calc/var and composed transforms are not lossy decomposed.
    pair("transform", value)
}
fn quad(p: &[String]) -> [String; 4] {
    [
        p[0].clone(),
        p.get(1).unwrap_or(&p[0]).clone(),
        p.get(2).unwrap_or(&p[0]).clone(),
        p.get(3).or(p.get(1)).unwrap_or(&p[0]).clone(),
    ]
}
fn zero(v: &str) -> bool {
    re!(r"^-?0(?:\.0+)?(?:px|em|rem|%)?$").is_match(v)
}
fn fold_box(styles: &mut Styles, prefix: &str) {
    let suffixes = ["", "Top", "Right", "Bottom", "Left", "Block", "Inline"];
    let keys: Vec<_> = styles
        .keys()
        .filter(|k| suffixes.iter().any(|s| *k == &format!("{prefix}{s}")))
        .cloned()
        .collect();
    if keys.is_empty() {
        return;
    }
    let mut sides: [Option<String>; 4] = if prefix == "padding" {
        std::array::from_fn(|_| Some("0px".into()))
    } else {
        std::array::from_fn(|_| None)
    };
    let mut written = 0;
    // Logical values with variables or CSS-wide keywords cannot safely be expanded.
    if keys.iter().any(|k| {
        let v = ss(styles, k);
        v.contains("var(") || ["inherit", "revert", "revert-layer"].contains(&v)
    }) {
        return;
    }
    for k in &keys {
        let v = ss(styles, k);
        let v = if v == "unset" || v == "initial" {
            "0px"
        } else {
            v
        };
        let p = split(v, None);
        if p.is_empty() || p.len() > 4 {
            return;
        }
        if k == prefix {
            let q = quad(&p);
            sides = q.map(Some);
            if keys.len() == 1 {
                written = p.len();
            }
        } else if k == &format!("{prefix}Block") {
            sides[0] = Some(p[0].clone());
            sides[2] = Some(p.get(1).unwrap_or(&p[0]).clone());
        } else if k == &format!("{prefix}Inline") {
            sides[3] = Some(p[0].clone());
            sides[1] = Some(p.get(1).unwrap_or(&p[0]).clone());
        } else if let Some(i) = ["Top", "Right", "Bottom", "Left"]
            .iter()
            .position(|s| k == &format!("{prefix}{s}"))
        {
            sides[i] = Some(v.into());
        }
    }
    for k in keys {
        styles.shift_remove(&k);
    }
    let mut set = |suffix: &str, v: &str| {
        if !zero(v) {
            put(styles, &format!("{prefix}{suffix}"), v)
        }
    };
    if prefix == "margin" {
        for (i, suffix) in ["Top", "Right", "Bottom", "Left"].iter().enumerate() {
            if let Some(v) = &sides[i] {
                set(suffix, v);
            }
        }
        return;
    }
    let [t, r, b, l] = sides.map(Option::unwrap);
    if t == r && r == b && b == l {
        set("", &t);
    } else if t == b && l == r {
        set("Block", &t);
        set("Inline", &l);
    } else if written == 3 || (written != 4 && l == r) {
        set("Top", &t);
        set("Bottom", &b);
        set("Inline", &l);
    } else {
        for (suffix, v) in ["Top", "Right", "Bottom", "Left"]
            .into_iter()
            .zip([t, r, b, l])
        {
            set(suffix, &v);
        }
    }
}
pub(crate) fn finalize(styles: &mut Styles) {
    fold_box(styles, "padding");
    fold_box(styles, "margin");
    let corners = [
        "borderTopLeftRadius",
        "borderTopRightRadius",
        "borderBottomRightRadius",
        "borderBottomLeftRadius",
    ];
    let keys: Vec<_> = styles
        .keys()
        .filter(|k| k.as_str() == "borderRadius" || corners.contains(&k.as_str()))
        .cloned()
        .collect();
    if !keys.is_empty()
        && !keys
            .iter()
            .any(|k| ss(styles, k).contains('/') || ss(styles, k).contains("var("))
    {
        let mut c = std::array::from_fn::<_, 4, _>(|_| "0px".to_string());
        for k in &keys {
            let v = ss(styles, k);
            if k == "borderRadius" {
                let p = split(v, None);
                if !p.is_empty() && p.len() <= 4 {
                    c = quad(&p);
                }
            } else if let Some(i) = corners.iter().position(|s| *s == k) {
                c[i] = v.into();
            }
        }
        for k in keys {
            styles.shift_remove(&k);
        }
        if c.iter().all(|v| v == &c[0]) {
            if !zero(&c[0]) {
                put(styles, "borderRadius", &c[0]);
            }
        } else {
            for (k, v) in corners.into_iter().zip(c) {
                if !zero(&v) {
                    put(styles, k, v);
                }
            }
        }
    }
    let keys: Vec<_> = styles
        .iter()
        .filter(|(k, v)| {
            is_default(k, v.as_str().unwrap_or("")) || *v == "unset" || *v == "initial"
        })
        .map(|(k, _)| k.clone())
        .collect();
    for k in keys {
        styles.shift_remove(&k);
    }
    if !styles.contains_key("rotate") && ss(styles, "transformOrigin") == "0% 0%" {
        styles.shift_remove("transformOrigin");
    }
    for side in ["", "Top", "Right", "Bottom", "Left"] {
        if zero(ss(styles, &format!("border{side}Width"))) {
            for p in ["Width", "Style", "Color"] {
                styles.shift_remove(&format!("border{side}{p}"));
            }
        }
    }
}
pub fn is_default(k: &str, v: &str) -> bool {
    match k {
        "gap" | "rowGap" | "columnGap" => zero(v),
        "justifyContent" => v == "start" || v == "normal",
        "alignItems" => v == "normal" || v == "stretch",
        "alignContent" => v == "normal",
        "flexDirection" => v == "row",
        "flexWrap" => v == "nowrap",
        "fontStyle" => v == "normal",
        "opacity" => v.parse::<f64>() == Ok(1.0),
        "flexShrink" => v == "1",
        "flexBasis" => v == "auto",
        "textTransform" | "textDecoration" | "filter" | "boxShadow" => v == "none",
        "letterSpacing" => v == "normal" || zero(v),
        "position" => v == "static",
        "overflow" => v == "visible",
        "flexGrow" => v == "0",
        "rotate" => v == "0" || v == "0deg",
        _ => false,
    }
}
pub fn default_line_height(font_size: &str) -> String {
    let px = parse_number(font_size).unwrap_or(16.0);
    format!("{}px", number((px * 1.2 / 2.0).ceil() * 2.0))
}
pub fn font_stack(value: &str) -> String {
    if value.trim().starts_with("var(") {
        return value.trim().into();
    }
    let p = split(value, Some(','));
    if p.is_empty() {
        return "system-ui, sans-serif".into();
    }
    if p.iter().any(|s| {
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
        .contains(&s.trim_matches(['\'', '"']).to_ascii_lowercase().as_str())
    }) {
        return p.join(", ");
    }
    format!(
        "{}, system-ui, sans-serif",
        p.iter()
            .map(|s| format!("\"{}\"", s.trim_matches(['\'', '"'])))
            .collect::<Vec<_>>()
            .join(", ")
    )
}
pub(crate) fn fix_shrink(node: &mut Value, parent_styles: &Styles) {
    let typ = crate::s(node, "type").to_owned();
    let Some(styles) = node.get_mut("styles").and_then(Value::as_object_mut) else {
        return;
    };
    if !ss(parent_styles, "display").contains("flex")
        || ["flexShrink", "flexGrow", "flexBasis"]
            .iter()
            .any(|k| styles.contains_key(*k))
        || ss(styles, "position") == "absolute"
    {
        return;
    }
    let main = ss(
        styles,
        if ss(parent_styles, "flexDirection").contains("column") {
            "height"
        } else {
            "width"
        },
    );
    if typ == "svg" || re!(r"^[\d.]+px$").is_match(main) {
        put(styles, "flexShrink", "0");
    }
}
pub(crate) fn placement(styles: &mut Styles) {
    let keys:Vec<_>=styles.keys().filter(|k|re!(r"^(?:zIndex|cursor|pointerEvents|userSelect|willChange|transition\w*|animation\w*)$").is_match(k)).cloned().collect();
    for k in keys {
        styles.shift_remove(&k);
    }
    if ss(styles, "position") == "relative"
        && !["top", "right", "bottom", "left"]
            .iter()
            .any(|k| styles.contains_key(*k))
    {
        styles.shift_remove("position");
    }
    if ss(styles, "position") == "absolute" {
        for side in ["Top", "Right", "Bottom", "Left"] {
            let key = side.to_ascii_lowercase();
            let margin = format!("margin{side}");
            let m = ss(styles, &margin);
            let v = ss(styles, &key);
            if m.ends_with("px") && v.ends_with("px") {
                if let (Some(m), Some(v)) = (parse_number(m), parse_number(v)) {
                    put(styles, &key, format!("{}px", number(m + v)));
                    styles.shift_remove(&margin);
                }
            }
        }
    }
    if ss(styles, "backgroundImage").contains("gradient")
        && styles
            .keys()
            .any(|k| re!(r"^border(?:Top|Right|Bottom|Left)?Width$").is_match(k))
        && !styles.contains_key("backgroundOrigin")
    {
        put(styles, "backgroundOrigin", "border-box");
    }
}
