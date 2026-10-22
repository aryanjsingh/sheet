//! Schema-7 rendering shared by the WASM canvas and native exports.
//!
//! This is a serialization boundary: files received through sync do not necessarily
//! pass through the HTML importer. Reconstruct markup and validate declarations here.
use scraper::{ElementRef, Html, Selector};
use serde_json::{Map, Value};
use std::collections::HashSet;

pub const BASE_CSS: &str = r#"
.sheet-root,.sheet-root *{box-sizing:border-box}
.sheet-root{font-family:system-ui,sans-serif;font-size:12px;line-height:16px;-webkit-font-smoothing:antialiased;-moz-osx-font-smoothing:grayscale;font-synthesis:none;overflow-wrap:anywhere;text-underline-position:from-font}
.sheet-root svg{display:block}
.sheet-root [data-hidden],.sheet-root[data-hidden]{display:none!important}"#;

const SVG_TAGS: &str = "svg g a switch path rect circle ellipse line polyline polygon defs linearGradient radialGradient stop clipPath mask pattern use symbol text tspan filter feGaussianBlur feOffset feBlend feColorMatrix feFlood feComposite feMerge feMergeNode feComponentTransfer feFuncR feFuncG feFuncB feFuncA feConvolveMatrix feDiffuseLighting feDisplacementMap feDistantLight feDropShadow feImage feMorphology fePointLight feSpecularLighting feSpotLight feTile feTurbulence image title desc marker";
const SVG_ATTRS: &str = "id viewBox preserveAspectRatio x y x1 y1 x2 y2 dx dy cx cy r rx ry width height d points pathLength transform fill fill-opacity fill-rule stroke stroke-width stroke-linecap stroke-linejoin stroke-dasharray stroke-dashoffset stroke-miterlimit stroke-opacity clip-rule clip-path mask mask-type filter opacity color color-interpolation color-interpolation-filters vector-effect paint-order shape-rendering text-rendering image-rendering visibility display overflow cursor transform-origin gradientUnits gradientTransform spreadMethod offset stop-color stop-opacity patternUnits patternContentUnits patternTransform maskUnits maskContentUnits clipPathUnits marker-start marker-mid marker-end markerWidth markerHeight markerUnits refX refY orient filterUnits primitiveUnits in in2 result stdDeviation mode type values operator k1 k2 k3 k4 scale xChannelSelector yChannelSelector order kernelMatrix divisor bias targetX targetY edgeMode kernelUnitLength preserveAlpha surfaceScale diffuseConstant specularConstant specularExponent limitingConeAngle azimuth elevation pointsAtX pointsAtY pointsAtZ z radius baseFrequency numOctaves seed stitchTiles flood-color flood-opacity lighting-color amplitude exponent intercept slope tableValues textLength lengthAdjust text-anchor dominant-baseline alignment-baseline baseline-shift font-family font-size font-style font-weight font-stretch font-variant letter-spacing word-spacing text-decoration writing-mode direction unicode-bidi rotate startOffset method spacing side xml:space role aria-label aria-hidden focusable";
const PRESENTATION: &[&str] = &[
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
];
const PAINT_ORDER: &[&str] = &[
    "fill",
    "stroke",
    "stroke-width",
    "stroke-linecap",
    "stroke-linejoin",
    "stroke-dasharray",
];

fn string(value: &Value) -> String {
    match value {
        Value::String(s) => s.clone(),
        Value::Null => String::new(),
        _ => value.to_string(),
    }
}
fn field<'a>(value: &'a Value, key: &str) -> &'a str {
    value.get(key).and_then(Value::as_str).unwrap_or("")
}
fn children(node: &Value) -> &[Value] {
    node.get("children")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[])
}
fn hidden(node: &Value) -> bool {
    node.get("hidden").and_then(Value::as_bool).unwrap_or(false)
}
fn canonical<'a>(list: &'a str, name: &str) -> Option<&'a str> {
    list.split_whitespace()
        .find(|s| s.eq_ignore_ascii_case(name))
}

pub fn escape_html(text: &str) -> String {
    text.chars().fold(String::new(), |mut out, c| {
        out.push_str(match c {
            '&' => "&amp;",
            '<' => "&lt;",
            '>' => "&gt;",
            '"' => "&quot;",
            '\'' => "&#39;",
            _ => {
                out.push(c);
                return out;
            }
        });
        out
    })
}
fn kebab(name: &str) -> String {
    if name.starts_with("--") {
        return name.to_owned();
    }
    let mut out = String::new();
    for c in name.chars() {
        if c.is_ascii_uppercase() {
            out.push('-');
            out.push(c.to_ascii_lowercase());
        } else {
            out.push(c);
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
fn camel(name: &str) -> String {
    if name.starts_with("--") || name.starts_with("aria-") || name.starts_with("data-") {
        return name.to_owned();
    }
    if name == "class" {
        return "className".into();
    }
    if name == "xlink:href" {
        return "xlinkHref".into();
    }
    if name == "xml:space" {
        return "xmlSpace".into();
    }
    let mut upper = false;
    let mut out = String::new();
    for c in name.chars() {
        if c == '-' {
            upper = true;
        } else if upper {
            out.push(c.to_ascii_uppercase());
            upper = false;
        } else {
            out.push(c);
        }
    }
    out
}

/// Asset URLs are intentionally retained; active documents and local filesystem URLs are not.
pub fn safe_url(url: &str) -> bool {
    let url = url.trim();
    if url.chars().any(|c| c.is_control()) {
        return false;
    }
    let lower = url.to_ascii_lowercase();
    if lower.starts_with("https://") || lower.starts_with("http://") {
        return true;
    }
    if url.starts_with('#') {
        return !url
            .chars()
            .any(|c| c.is_whitespace() || matches!(c, '<' | '>'));
    }
    if ["/assets/", "/file-assets/", "/fonts/"]
        .iter()
        .any(|p| url.starts_with(p))
    {
        return !url.contains('\\');
    }
    if let Some(data) = lower.strip_prefix("data:") {
        let mime = data.split([';', ',']).next().unwrap_or("");
        return matches!(
            mime,
            "image/png"
                | "image/jpeg"
                | "image/gif"
                | "image/webp"
                | "image/avif"
                | "image/svg+xml"
                | "image/bmp"
                | "image/x-icon"
                | "font/woff"
                | "font/woff2"
                | "font/ttf"
                | "font/otf"
                | "application/font-woff"
                | "application/x-font-ttf"
                | "application/vnd.ms-fontobject"
        ) && data.contains(',');
    }
    false
}

// Decode CSS escapes and comments before looking for executable constructs. Checking
// only the raw spelling misses u\72l(j\61vascript:...) and comment-split identifiers.
fn decoded_css(value: &str) -> Option<String> {
    let mut chars = value.chars().peekable();
    let mut out = String::new();
    while let Some(c) = chars.next() {
        if c == '/' && chars.peek() == Some(&'*') {
            chars.next();
            let mut ended = false;
            while let Some(c) = chars.next() {
                if c == '*' && chars.peek() == Some(&'/') {
                    chars.next();
                    ended = true;
                    break;
                }
            }
            if !ended {
                return None;
            }
        } else if c == '\\' {
            let mut hex = String::new();
            while hex.len() < 6 && chars.peek().is_some_and(|c| c.is_ascii_hexdigit()) {
                hex.push(chars.next()?);
            }
            if !hex.is_empty() {
                if chars.peek().is_some_and(|c| c.is_ascii_whitespace()) {
                    chars.next();
                }
                out.push(char::from_u32(u32::from_str_radix(&hex, 16).ok()?).unwrap_or('\u{fffd}'));
            } else if let Some(next) = chars.next() {
                if !matches!(next, '\n' | '\r' | '\u{c}') {
                    out.push(next);
                }
            } else {
                return None;
            }
        } else {
            out.push(c);
        }
    }
    Some(out)
}
fn valid_property(name: &str) -> bool {
    let rest = name
        .strip_prefix("--")
        .or_else(|| name.strip_prefix('-'))
        .unwrap_or(name);
    !rest.is_empty()
        && (name.starts_with("--") || rest.as_bytes()[0].is_ascii_alphabetic())
        && rest
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-'))
        && !matches!(
            name.to_ascii_lowercase().as_str(),
            "__proto__" | "behavior" | "-moz-binding" | "mozbinding"
        )
}

/// Validate one value, retaining CSS functions, gradients, variables and data URLs.
pub fn safe_declaration(name: &str, value: &str) -> bool {
    if !valid_property(name) {
        return false;
    }
    let mut quote = None;
    let mut stack = Vec::new();
    let mut chars = value.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\\' {
            if chars.next().is_none() {
                return false;
            }
            continue;
        }
        if let Some(q) = quote {
            if matches!(c, '\n' | '\r' | '\u{c}') {
                return false;
            }
            if c == q {
                quote = None;
            }
            continue;
        }
        match c {
            '\'' | '"' => quote = Some(c),
            '/' if chars.peek() == Some(&'*') => {
                chars.next();
                let mut ended = false;
                while let Some(x) = chars.next() {
                    if x == '*' && chars.peek() == Some(&'/') {
                        chars.next();
                        ended = true;
                        break;
                    }
                }
                if !ended {
                    return false;
                }
            }
            '(' | '[' => stack.push(c),
            ')' => {
                if stack.pop() != Some('(') {
                    return false;
                }
            }
            ']' => {
                if stack.pop() != Some('[') {
                    return false;
                }
            }
            '{' | '}' | '<' | '>' => return false,
            ';' if stack.is_empty() => return false,
            '\0' => return false,
            _ => {}
        }
    }
    if quote.is_some() || !stack.is_empty() {
        return false;
    }
    let Some(decoded) = decoded_css(value) else {
        return false;
    };
    let compact: String = decoded
        .chars()
        .filter(|c| !c.is_whitespace() && !c.is_control())
        .flat_map(char::to_lowercase)
        .collect();
    if [
        "expression(",
        "javascript:",
        "vbscript:",
        "@import",
        "behavior:",
        "-moz-binding",
        "</",
    ]
    .iter()
    .any(|bad| compact.contains(bad))
    {
        return false;
    }
    let lower = decoded.to_ascii_lowercase();
    let mut offset = 0;
    while let Some(start) = lower[offset..].find("url") {
        let start = offset + start;
        offset = start + 3;
        let after = decoded[offset..].trim_start();
        if !after.starts_with('(') {
            continue;
        }
        let after = after[1..].trim_start();
        let url = if let Some(q) = after.chars().next().filter(|c| *c == '\'' || *c == '"') {
            let Some(end) = after[1..].find(q) else {
                return false;
            };
            &after[1..end + 1]
        } else {
            let Some(end) = after.find(')') else {
                return false;
            };
            after[..end].trim()
        };
        if !safe_url(url) {
            return false;
        }
    }
    true
}

fn declarations(text: &str) -> Vec<(String, String)> {
    let mut out = Vec::new();
    let mut start = 0;
    let mut quote = None;
    let mut depth = 0;
    let mut escaped = false;
    let mut comment = false;
    let chars: Vec<_> = text.char_indices().collect();
    for (n, &(i, c)) in chars.iter().enumerate() {
        if comment {
            if n > 0 && chars[n - 1].1 == '*' && c == '/' {
                comment = false;
            }
            continue;
        }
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
            }
            continue;
        }
        if c == '/' && chars.get(n + 1).is_some_and(|(_, c)| *c == '*') {
            comment = true;
            continue;
        }
        match c {
            '\'' | '"' => quote = Some(c),
            '(' | '[' => depth += 1,
            ')' | ']' => depth -= 1,
            ';' if depth == 0 => {
                push_declaration(&text[start..i], &mut out);
                start = i + 1;
            }
            _ => {}
        }
    }
    push_declaration(&text[start..], &mut out);
    out
}
fn push_declaration(text: &str, out: &mut Vec<(String, String)>) {
    if let Some((name, value)) = text.split_once(':') {
        let (name, value) = (name.trim(), value.trim());
        if !value.is_empty() && safe_declaration(name, value) {
            out.push((name.into(), value.into()));
        }
    }
}
fn safe_styles(node: &Value) -> Map<String, Value> {
    node.get("styles")
        .and_then(Value::as_object)
        .into_iter()
        .flatten()
        .filter(|(k, v)| (v.is_string() || v.is_number()) && safe_declaration(k, &string(v)))
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect()
}
fn style_text(styles: &Map<String, Value>) -> String {
    styles
        .iter()
        .filter(|(k, v)| safe_declaration(k, &string(v)))
        .map(|(k, v)| format!("{}:{}", kebab(k), string(v)))
        .collect::<Vec<_>>()
        .join(";")
}
fn font_stack(value: &str) -> String {
    if value.trim_start().starts_with("var(") {
        return value.trim().into();
    }
    let families: Vec<_> = value
        .split(',')
        .map(|s| s.trim().trim_matches(['\'', '"']))
        .filter(|s| !s.is_empty())
        .collect();
    let generic = |s: &str| {
        matches!(
            s.to_ascii_lowercase().as_str(),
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
        )
    };
    if families.iter().any(|f| generic(f)) {
        return value
            .split(',')
            .map(str::trim)
            .collect::<Vec<_>>()
            .join(", ");
    }
    let mut out: Vec<_> = families
        .iter()
        .map(|f| format!("\"{}\"", css_quote(f)))
        .collect();
    out.extend(["system-ui".into(), "sans-serif".into()]);
    out.join(", ")
}
fn pixel_key(k: &str) -> bool {
    matches!(
        k,
        "left"
            | "top"
            | "right"
            | "bottom"
            | "width"
            | "height"
            | "minWidth"
            | "maxWidth"
            | "minHeight"
            | "maxHeight"
            | "gap"
            | "rowGap"
            | "columnGap"
            | "fontSize"
            | "letterSpacing"
            | "outlineWidth"
            | "outlineOffset"
    ) || k.starts_with("padding")
        || k.starts_with("margin")
        || (k.starts_with("border") && (k.ends_with("Width") || k.ends_with("Radius")))
}
pub fn css_for(node: &Value, artboard: bool) -> String {
    let mut s = safe_styles(node);
    if artboard {
        s.shift_remove("left");
        s.shift_remove("top");
        s.insert("position".into(), "relative".into());
        s.entry("overflow").or_insert("clip".into());
        if s.get("height").and_then(Value::as_str) == Some("fit-content") {
            s.insert("height".into(), "auto".into());
        }
    }
    if let Some(v) = s.get_mut("fontFamily") {
        *v = font_stack(&string(v)).into();
    }
    for (k, v) in &mut s {
        if v.is_number() && pixel_key(k) {
            *v = format!("{}px", string(v)).into();
        }
    }
    if field(node, "type") == "text" {
        s.entry("whiteSpace").or_insert("pre-wrap".into());
        if s.get("width").and_then(Value::as_str) == Some("max-content") {
            s.entry("minWidth").or_insert("max-content".into());
        }
    }
    if s.get("backgroundImage")
        .is_some_and(|v| string(v).contains("url("))
    {
        s.entry("backgroundRepeat").or_insert("no-repeat".into());
    }
    if let Some(v) = s.get_mut("textDecoration") {
        let text = string(v);
        if (text.contains("underline") || text.contains("line-through"))
            && !text.chars().any(|c| c.is_ascii_digit())
        {
            *v = format!("{text} 1px").into();
        }
    }
    let mut css = style_text(&s);
    if hidden(node) {
        css.push_str(";display:none!important");
    }
    css
}
fn is_hug_text(node: &Value, parent: Option<&Value>) -> bool {
    if field(node, "type") != "text" {
        return false;
    }
    let s = &node["styles"];
    if field(s, "width") == "max-content" {
        return true;
    }
    if s.get("width").is_some_and(|v| !string(v).is_empty())
        || s.get("flex").is_some()
        || s.get("flexGrow")
            .is_some_and(|v| !matches!(string(v).as_str(), "" | "0"))
    {
        return false;
    }
    if field(s, "position") == "absolute" || field(s, "display") == "inline-block" {
        return true;
    }
    let p = parent.map(|p| &p["styles"]).unwrap_or(&Value::Null);
    if !field(p, "display").contains("flex") {
        return false;
    }
    if !field(p, "flexDirection").contains("column") {
        return true;
    }
    let align = if field(s, "alignSelf").is_empty() {
        field(p, "alignItems")
    } else {
        field(s, "alignSelf")
    };
    !matches!(align, "" | "stretch" | "normal")
}

fn parsed_attrs(source: &Value) -> Vec<(String, String)> {
    if let Some(pairs) = source.as_array() {
        return pairs
            .iter()
            .filter_map(|pair| Some((pair.get(0)?.as_str()?.into(), string(pair.get(1)?))))
            .collect();
    }
    let fragment = Html::parse_fragment(&format!("<svg {}></svg>", source.as_str().unwrap_or("")));
    let selector = Selector::parse("svg").expect("constant selector");
    fragment
        .select(&selector)
        .next()
        .map(element_attrs)
        .unwrap_or_default()
}
fn element_attrs(el: ElementRef<'_>) -> Vec<(String, String)> {
    el.value()
        .attrs
        .iter()
        .map(|(name, value)| {
            let name = match &name.prefix {
                Some(prefix) => format!("{prefix}:{}", name.local),
                None => name.local.to_string(),
            };
            (name, value.to_string())
        })
        .collect()
}
fn safe_attrs(
    pairs: impl IntoIterator<Item = (String, String)>,
    tag: &str,
) -> Vec<(String, String)> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for (name, value) in pairs {
        let mut lower = name.to_ascii_lowercase();
        // SVG 2 href works in browsers and standalone XML without an undeclared
        // xlink prefix. Preserve xml:space, whose namespace is predefined in XML.
        if lower == "xlink:href" {
            lower = "href".into();
        }
        if !seen.insert(lower.clone()) {
            continue;
        }
        if lower == "href" {
            let fragment = value.starts_with('#') && safe_url(&value);
            let image = matches!(tag, "image" | "feImage")
                && value.to_ascii_lowercase().starts_with("data:image/")
                && safe_url(&value);
            if fragment || image {
                out.push((lower, value));
            }
        } else if lower == "style" {
            let css = declarations(&value)
                .into_iter()
                .map(|(k, v)| format!("{k}:{v}"))
                .collect::<Vec<_>>()
                .join(";");
            if !css.is_empty() {
                out.push((lower, css));
            }
        } else if let Some(key) = canonical(SVG_ATTRS, &name) {
            if matches!(
                key,
                "id" | "role" | "aria-label" | "aria-hidden" | "focusable" | "xml:space"
            ) || safe_declaration("value", &value)
            {
                out.push((key.into(), value));
            }
        }
    }
    out
}
fn write_attrs(attrs: &[(String, String)]) -> String {
    attrs
        .iter()
        .map(|(k, v)| format!(" {k}=\"{}\"", escape_html(v)))
        .collect()
}

/// Sanitize definitions and text content through a real HTML parser (including SVG
/// integration points), then emit only the allowed SVG vocabulary.
pub fn safe_svg_markup(source: &str) -> String {
    let fragment = Html::parse_fragment(&format!("<svg>{source}</svg>"));
    let selector = Selector::parse("svg").expect("constant selector");
    let Some(root) = fragment.select(&selector).next() else {
        return String::new();
    };
    serialize_svg_children(root)
}
fn serialize_svg_children(root: ElementRef<'_>) -> String {
    let mut out = String::new();
    for child in root.children() {
        if let Some(text) = child.value().as_text() {
            out.push_str(&escape_html(text));
        } else if let Some(el) = ElementRef::wrap(child) {
            out.push_str(&serialize_svg_element(el));
        }
    }
    out
}
fn serialize_svg_element(el: ElementRef<'_>) -> String {
    let Some(tag) = canonical(SVG_TAGS, el.value().name()) else {
        return String::new();
    };
    let attrs = safe_attrs(element_attrs(el), tag);
    // title/desc are HTML integration points. Their contents must remain text.
    let inner = if matches!(tag, "title" | "desc") {
        escape_html(&el.text().collect::<String>())
    } else {
        serialize_svg_children(el)
    };
    format!("<{tag}{}>{inner}</{tag}>", write_attrs(&attrs))
}
fn svg_layer(node: &Value, editing: bool) -> String {
    if hidden(node) {
        return String::new();
    }
    let Some(tag) = canonical(SVG_TAGS, field(node, "tag")) else {
        return String::new();
    };
    let mut attrs = safe_attrs(parsed_attrs(&node["attrs"]), tag);
    let style = style_text(&safe_styles(node));
    if !style.is_empty() {
        let original = attrs
            .iter()
            .find(|(k, _)| k == "style")
            .map(|(_, v)| format!("{v};"))
            .unwrap_or_default();
        attrs.retain(|(k, _)| k != "style");
        attrs.push(("style".into(), format!("{original}{style}")));
    }
    if editing {
        attrs.push(("data-id".into(), field(node, "id").into()));
    }
    let inner = if !children(node).is_empty() {
        children(node)
            .iter()
            .map(|c| svg_layer(c, editing))
            .collect()
    } else {
        safe_svg_markup(field(node, "content"))
    };
    format!("<{tag}{}>{inner}</{tag}>", write_attrs(&attrs))
}
pub fn svg_inner(node: &Value, editing: bool) -> String {
    safe_svg_markup(field(&node["svg"], "defs"))
        + &children(node)
            .iter()
            .map(|c| svg_layer(c, editing))
            .collect::<String>()
}

/// Render a canvas subtree. The UI places artboards in world space outside this HTML.
pub fn render_node(node: &Value, editing: bool) -> String {
    render_node_inner(node, editing, field(node, "type") == "artboard", None, true)
}
fn render_node_inner(
    node: &Value,
    editing: bool,
    artboard: bool,
    parent: Option<&Value>,
    root: bool,
) -> String {
    if field(node, "type") == "svg-element" {
        return svg_layer(node, editing);
    }
    let mut attrs = Vec::new();
    if root && field(node, "type") == "artboard" {
        attrs.push(("class".into(), "sheet-root".into()));
    }
    if editing {
        attrs.push(("data-id".into(), field(node, "id").into()));
    }
    if hidden(node) {
        attrs.push(("data-hidden".into(), String::new()));
    }
    if is_hug_text(node, parent) {
        attrs.push((
            "data-hug".into(),
            if field(&node["styles"], "width") == "max-content" {
                "max-content"
            } else {
                ""
            }
            .into(),
        ));
    }
    if field(node, "type") == "svg" {
        attrs.insert(0, ("xmlns".into(), "http://www.w3.org/2000/svg".into()));
        let mut svg_attrs = safe_attrs(parsed_attrs(&node["svg"]["attrs"]), "svg");
        // A stored style attribute and layer styles share one attribute, with layer styles winning.
        let old = svg_attrs
            .iter()
            .find(|(k, _)| k == "style")
            .map(|(_, v)| format!("{v};"))
            .unwrap_or_default();
        svg_attrs.retain(|(k, _)| k != "style");
        attrs.extend(svg_attrs);
        attrs.push(("style".into(), format!("{old}{}", css_for(node, artboard))));
        return format!(
            "<svg{}>{}</svg>",
            write_attrs(&attrs),
            svg_inner(node, editing)
        );
    }
    if field(node, "type") == "text" {
        attrs.push(("data-text".into(), String::new()));
    }
    if !field(node, "alt").is_empty() {
        attrs.push(("role".into(), "img".into()));
        attrs.push(("aria-label".into(), field(node, "alt").into()));
    }
    attrs.push(("style".into(), css_for(node, artboard)));
    let content = if field(node, "type") == "text" {
        escape_html(field(node, "text"))
    } else {
        children(node)
            .iter()
            .map(|c| render_node_inner(c, editing, false, Some(node), false))
            .collect()
    };
    format!("<div{}>{content}</div>", write_attrs(&attrs))
}

fn find_node<'a>(node: &'a Value, id: &str) -> Option<&'a Value> {
    if field(node, "id") == id && node.get("type").is_some() {
        return Some(node);
    }
    for key in ["pages", "children"] {
        if let Some(nodes) = node.get(key).and_then(Value::as_array) {
            for n in nodes {
                if let Some(found) = find_node(n, id) {
                    return Some(found);
                }
            }
        }
    }
    None
}
pub fn token_css(file: &Value) -> String {
    let tokens = file.get("tokens").unwrap_or(file);
    let declarations = tokens
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|t| {
            let name = field(t, "name");
            let value = string(&t["value"]);
            (name.starts_with("--") && safe_declaration(name, &value))
                .then(|| format!("{name}:{value}"))
        })
        .collect::<Vec<_>>();
    if declarations.is_empty() {
        String::new()
    } else {
        format!(":root{{{}}}", declarations.join(";")).replace('<', "\\3c ")
    }
}
fn css_quote(text: &str) -> String {
    text.chars()
        .map(|c| match c {
            '\\' => "\\\\".into(),
            '"' => "\\\"".into(),
            '\n' | '\r' | '\u{c}' | '<' => format!("\\{:x} ", c as u32),
            _ => c.to_string(),
        })
        .collect()
}
pub fn font_face_css(file: &Value) -> String {
    let mut rules = Vec::new();
    for font in file
        .get("fonts")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        if !font["family"].is_string() || !font["url"].is_string() || !safe_url(field(font, "url"))
        {
            continue;
        }
        if ["weight", "style", "stretch", "unicodeRange"]
            .iter()
            .any(|k| {
                font.get(k)
                    .is_some_and(|v| !safe_declaration(k, &string(v)))
            })
        {
            continue;
        }
        let descriptor = |k: &str, default: &str| {
            font.get(k)
                .map(string)
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| default.into())
        };
        let mut css=format!("@font-face{{font-family:\"{}\";src:url(\"{}\");font-weight:{};font-style:{};font-display:block",css_quote(field(font,"family")),css_quote(field(font,"url")),descriptor("weight","400"),descriptor("style","normal"));
        for (key, name) in [
            ("stretch", "font-stretch"),
            ("unicodeRange", "unicode-range"),
        ] {
            if let Some(v) = font.get(key) {
                css.push_str(&format!(";{name}:{}", string(v)));
            }
        }
        css.push('}');
        rules.push(css);
    }
    rules.join("\n")
}
pub fn render_document(file: &Value, node_id: &str) -> Result<String, String> {
    render_document_with_ids(file, node_id, false)
}
pub fn render_document_with_ids(file: &Value, node_id: &str, ids: bool) -> Result<String, String> {
    let node = find_node(file, node_id).ok_or_else(|| format!("Node {node_id} not found"))?;
    let css = format!(
        "{}\n{}\nhtml,body{{margin:0;padding:0;background:transparent}}{BASE_CSS}",
        font_face_css(file),
        token_css(file)
    )
    .replace('<', "\\3c ");
    Ok(format!("<!doctype html><html><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><title>{}</title><style>{css}</style></head><body><div class=\"sheet-root\" style=\"display:inline-block\">{}</div></body></html>",escape_html(field(node,"name")),render_node_inner(node,ids,true,None,false)))
}

fn is_default(key: &str, value: &str) -> bool {
    let zero = matches!(value, "0" | "0px" | "0em" | "0rem" | "0%" | "0.0" | "0.0px");
    match key {
        "gap" | "rowGap" | "columnGap" => zero,
        "justifyContent" => matches!(value, "start" | "normal"),
        "alignItems" => matches!(value, "normal" | "stretch"),
        "alignContent" | "fontStyle" => value == "normal",
        "flexDirection" => value == "row",
        "flexWrap" => value == "nowrap",
        "opacity" => value.parse::<f64>() == Ok(1.0),
        "flexShrink" => value == "1",
        "flexBasis" => value == "auto",
        "textTransform" | "textDecoration" | "filter" | "boxShadow" => value == "none",
        "letterSpacing" => zero || value == "normal",
        "position" => value == "static",
        "flexGrow" => value == "0",
        "rotate" => matches!(value, "0" | "0deg"),
        "fontWeight" => matches!(value, "400" | "normal"),
        "textAlign" => matches!(value, "left" | "start"),
        _ => {
            (key.starts_with("padding") || key.starts_with("margin") || key.ends_with("Radius"))
                && zero
        }
    }
}
fn has_text(node: &Value) -> bool {
    field(node, "type") == "text" || children(node).iter().any(|c| !hidden(c) && has_text(c))
}
fn has_inline(node: &Value) -> bool {
    children(node).iter().any(|c| {
        !hidden(c) && (field(&c["styles"], "display").starts_with("inline") || has_inline(c))
    })
}
fn export_styles(node: &Value, root: bool, lift: bool) -> Map<String, Value> {
    let mut s = Map::new();
    s.insert("boxSizing".into(), "border-box".into());
    s.extend(safe_styles(node));
    s.retain(|k, v| !is_default(k, &string(v)));
    if field(node, "type") == "artboard" {
        s.shift_remove("left");
        s.shift_remove("top");
        let omit = node["jsxSize"] == false
            || (node.get("jsxSize").is_none()
                && s.get("position") == Some(&Value::String("absolute".into()))
                && ["width", "height"]
                    .iter()
                    .all(|k| s.get(*k).is_some_and(|v| string(v).ends_with("px"))));
        if omit {
            s.shift_remove("width");
            s.shift_remove("height");
        }
    }
    if root {
        for key in [
            "position", "left", "top", "right", "bottom", "inset", "zIndex",
        ] {
            if key != "position" || s.get(key) != Some(&Value::String("relative".into())) {
                s.shift_remove(key);
            }
        }
    }
    if !s.contains_key("position")
        && (lift
            || children(node)
                .iter()
                .any(|c| !hidden(c) && field(&c["styles"], "position") == "absolute"))
    {
        s.insert("position".into(), "relative".into());
    }
    if let Some(v) = s.get_mut("fontFamily") {
        *v = font_stack(&string(v)).into();
    }
    if field(node, "type") == "text"
        && !field(node, "text").contains('\n')
        && s.get("whiteSpace")
            .is_some_and(|v| matches!(string(v).as_str(), "pre" | "pre-wrap"))
    {
        s.shift_remove("whiteSpace");
    }
    if root && field(node, "type") != "text" && has_text(node) {
        for (k, v) in [
            ("fontSynthesis", "none"),
            ("WebkitFontSmoothing", "antialiased"),
            ("MozOsxFontSmoothing", "grayscale"),
            ("overflowWrap", "anywhere"),
        ] {
            s.insert(k.into(), v.into());
        }
    }
    if root && field(node, "type") != "text" && has_inline(node) {
        s.entry("fontSize").or_insert("12px".into());
        s.entry("lineHeight").or_insert("16px".into());
    }
    s
}
fn js_string(value: &str) -> String {
    format!(
        "'{}'",
        value
            .replace('\\', "\\\\")
            .replace('\'', "\\'")
            .replace('\n', "\\n")
            .replace('\r', "\\r")
            .replace('\u{2028}', "\\u2028")
            .replace('\u{2029}', "\\u2029")
            .replace('<', "\\u003c")
    )
}
fn js_key(key: &str) -> String {
    if key.chars().enumerate().all(|(i, c)| {
        c == '_' || c == '$' || c.is_ascii_alphabetic() || (i > 0 && c.is_ascii_digit())
    }) {
        key.into()
    } else {
        js_string(key)
    }
}
fn jsx_style(styles: &Map<String, Value>, sorted: bool) -> String {
    if styles.is_empty() {
        return String::new();
    }
    let mut entries: Vec<_> = styles.iter().collect();
    if sorted {
        entries.sort_by_key(|(k, _)| k.to_ascii_lowercase());
    }
    format!(
        " style={{{{ {} }}}}",
        entries
            .into_iter()
            .map(|(k, v)| {
                let text = string(v);
                let value = if v.is_number()
                    || (k == "fontWeight"
                        && !text.is_empty()
                        && text.chars().all(|c| c.is_ascii_digit()))
                {
                    text
                } else {
                    js_string(&text)
                };
                format!("{}: {value}", js_key(k))
            })
            .collect::<Vec<_>>()
            .join(", ")
    )
}
fn jsx_text(text: &str) -> String {
    escape_html(text)
        .replace('{', "&#123;")
        .replace('}', "&#125;")
}
fn jsx_attribute(text: &str) -> String {
    // Apostrophes are safe inside double-quoted JSX attributes. In particular,
    // Tailwind's scanner needs to see font-['Inter',...] literally in source.
    escape_html(text).replace("&#39;", "'")
}
fn compact_value(text: &str) -> String {
    text.split_whitespace()
        .collect::<Vec<_>>()
        .join("_")
        .replace(",_", ",")
}
fn token(value: &str, namespace: Option<&str>) -> Option<String> {
    let name = value.strip_prefix("var(--")?.strip_suffix(')')?;
    if !name
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-'))
    {
        return None;
    }
    if let Some(ns) = namespace {
        if let Some(v) = name.strip_prefix(&format!("{ns}-")) {
            return Some(v.into());
        }
    }
    Some(format!("(--{name})"))
}
fn spacing(value: &str) -> String {
    match value {
        "0px" => return "0".into(),
        "1px" => return "px".into(),
        "100%" => return "full".into(),
        "fit-content" => return "fit".into(),
        "max-content" => return "max".into(),
        "min-content" => return "min".into(),
        "auto" => return "auto".into(),
        "100vw" | "100vh" => return "screen".into(),
        _ => {}
    }
    if let Some(number) = value.strip_suffix("px").and_then(|v| v.parse::<f64>().ok()) {
        if number.fract() == 0.0 {
            return (number / 4.0).to_string();
        }
    }
    token(value, None).unwrap_or_else(|| format!("[{}]", compact_value(value)))
}
fn color_class(value: &str) -> String {
    match value {
        "#000000" => "black".into(),
        "#FFFFFF" => "white".into(),
        _ => token(value, Some("color")).unwrap_or_else(|| format!("[{}]", compact_value(value))),
    }
}
fn negative(prefix: &str, value: &str) -> String {
    if let Some(v) = value.strip_prefix('-') {
        format!("-{prefix}-{}", spacing(v))
    } else {
        format!("{prefix}-{}", spacing(value))
    }
}
fn arbitrary(key: &str, value: &str) -> String {
    format!("[{}:{}]", kebab(key), compact_value(value))
}
fn mapped<'a>(value: &str, pairs: &[(&str, &'a str)]) -> Option<&'a str> {
    pairs.iter().find(|(k, _)| *k == value).map(|(_, v)| *v)
}
fn radius(value: &str) -> String {
    mapped(
        value,
        &[
            ("2px", "xs"),
            ("4px", "sm"),
            ("6px", "md"),
            ("8px", "lg"),
            ("12px", "xl"),
            ("16px", "2xl"),
            ("24px", "3xl"),
            ("32px", "4xl"),
            ("9999px", "full"),
        ],
    )
    .map(str::to_owned)
    .or_else(|| token(value, Some("radius")))
    .unwrap_or_else(|| format!("[{}]", compact_value(value)))
}
fn class_for(key: &str, value: &str, s: &Map<String, Value>) -> Option<String> {
    let prefix = match key {
        "width" => Some("w"),
        "height" => Some("h"),
        "minWidth" => Some("min-w"),
        "maxWidth" => Some("max-w"),
        "minHeight" => Some("min-h"),
        "maxHeight" => Some("max-h"),
        "gap" => Some("gap"),
        "rowGap" => Some("gap-y"),
        "columnGap" => Some("gap-x"),
        "flexBasis" => Some("basis"),
        "paddingInline" => Some("px"),
        "paddingBlock" => Some("py"),
        "paddingTop" => Some("pt"),
        "paddingRight" => Some("pr"),
        "paddingBottom" => Some("pb"),
        "paddingLeft" => Some("pl"),
        "padding" if !value.contains(char::is_whitespace) => Some("p"),
        _ => None,
    };
    if let Some(prefix) = prefix {
        return Some(format!("{prefix}-{}", spacing(value)));
    }
    let prefix = match key {
        "marginInline" => Some("mx"),
        "marginBlock" => Some("my"),
        "marginTop" => Some("mt"),
        "marginRight" => Some("mr"),
        "marginBottom" => Some("mb"),
        "marginLeft" => Some("ml"),
        "margin" if !value.contains(char::is_whitespace) => Some("m"),
        "left" | "top" | "right" | "bottom" | "inset" => Some(key),
        _ => None,
    };
    if let Some(prefix) = prefix {
        return Some(negative(prefix, value));
    }
    let direct = match key {
        "display" => mapped(
            value,
            &[
                ("flex", "flex"),
                ("block", "block"),
                ("inline-block", "inline-block"),
                ("inline-flex", "inline-flex"),
                ("grid", "grid"),
                ("none", "hidden"),
                ("inline", "inline"),
            ],
        ),
        "flexDirection" => mapped(
            value,
            &[
                ("column", "flex-col"),
                ("row", "flex-row"),
                ("column-reverse", "flex-col-reverse"),
                ("row-reverse", "flex-row-reverse"),
            ],
        ),
        "flexWrap" => mapped(
            value,
            &[
                ("wrap", "flex-wrap"),
                ("nowrap", "flex-nowrap"),
                ("wrap-reverse", "flex-wrap-reverse"),
            ],
        ),
        "backgroundOrigin" => mapped(
            value,
            &[
                ("border-box", "bg-origin-border"),
                ("padding-box", "bg-origin-padding"),
                ("content-box", "bg-origin-content"),
            ],
        ),
        "overflowWrap" => mapped(
            value,
            &[
                ("anywhere", "wrap-anywhere"),
                ("break-word", "wrap-break-word"),
                ("normal", "wrap-normal"),
            ],
        ),
        "backgroundRepeat" => mapped(
            value,
            &[
                ("no-repeat", "bg-no-repeat"),
                ("repeat", "bg-repeat"),
                ("repeat-x", "bg-repeat-x"),
                ("repeat-y", "bg-repeat-y"),
            ],
        ),
        "fontStyle" => mapped(value, &[("italic", "italic"), ("normal", "not-italic")]),
        "textAlign" => mapped(
            value,
            &[
                ("left", "text-left"),
                ("center", "text-center"),
                ("right", "text-right"),
                ("justify", "text-justify"),
                ("start", "text-start"),
                ("end", "text-end"),
            ],
        ),
        "textTransform" => mapped(
            value,
            &[
                ("uppercase", "uppercase"),
                ("lowercase", "lowercase"),
                ("capitalize", "capitalize"),
                ("none", "normal-case"),
            ],
        ),
        _ => None,
    };
    if let Some(direct) = direct {
        return Some(direct.into());
    }
    if let Some(prefix) = mapped(
        key,
        &[
            ("alignItems", "items"),
            ("justifyContent", "justify"),
            ("justifyItems", "justify-items"),
            ("alignSelf", "self"),
            ("alignContent", "content"),
        ],
    ) {
        let align = mapped(
            value,
            &[
                ("start", "start"),
                ("end", "end"),
                ("center", "center"),
                ("flex-start", "start"),
                ("flex-end", "end"),
                ("baseline", "baseline"),
                ("stretch", "stretch"),
                ("space-between", "between"),
                ("space-around", "around"),
                ("space-evenly", "evenly"),
                ("normal", "normal"),
            ],
        )?;
        return Some(format!("{prefix}-{align}"));
    }
    Some(match key {
        "position"
            if matches!(
                value,
                "absolute" | "relative" | "fixed" | "sticky" | "static"
            ) =>
        {
            value.into()
        }
        "flexGrow" | "flexShrink" => {
            let prefix = if key == "flexGrow" { "grow" } else { "shrink" };
            match value {
                "1" => prefix.into(),
                "0" => format!("{prefix}-0"),
                _ => format!("{prefix}-[{value}]"),
            }
        }
        "zIndex" if value.parse::<i64>().is_ok() => {
            if let Some(v) = value.strip_prefix('-') {
                format!("-z-{v}")
            } else {
                format!("z-{value}")
            }
        }
        "overflow" => format!("overflow-{value}"),
        "overflowX" => format!("overflow-x-{value}"),
        "overflowY" => format!("overflow-y-{value}"),
        "gridTemplateColumns" => format!("grid-cols-[{}]", compact_value(value)),
        "gridTemplateRows" => format!("grid-rows-[{}]", compact_value(value)),
        "borderRadius" if !value.contains(char::is_whitespace) => {
            format!("rounded-{}", radius(value))
        }
        "borderTopLeftRadius" => format!("rounded-tl-{}", radius(value)),
        "borderTopRightRadius" => format!("rounded-tr-{}", radius(value)),
        "borderBottomRightRadius" => format!("rounded-br-{}", radius(value)),
        "borderBottomLeftRadius" => format!("rounded-bl-{}", radius(value)),
        "backgroundColor" => format!("bg-{}", color_class(value)),
        "color" => format!("text-{}", color_class(value)),
        "opacity" => {
            let pct = value.parse::<f64>().ok()? * 100.0;
            if ((pct * 1e6).round() / 1e6).fract() == 0.0 {
                format!("opacity-{}", pct.round())
            } else {
                format!("opacity-[{value}]")
            }
        }
        "transformOrigin" => format!(
            "origin-{}",
            mapped(
                value,
                &[
                    ("0% 0%", "top-left"),
                    ("50% 50%", "center"),
                    ("100% 0%", "top-right"),
                    ("0% 100%", "bottom-left"),
                    ("100% 100%", "bottom-right")
                ]
            )
            .map(str::to_owned)
            .unwrap_or_else(|| format!("[{}]", compact_value(value)))
        ),
        "fontSize" => {
            let size = mapped(
                value,
                &[
                    ("12px", "xs"),
                    ("14px", "sm"),
                    ("16px", "base"),
                    ("18px", "lg"),
                    ("20px", "xl"),
                    ("24px", "2xl"),
                    ("30px", "3xl"),
                    ("36px", "4xl"),
                    ("48px", "5xl"),
                    ("60px", "6xl"),
                    ("72px", "7xl"),
                    ("96px", "8xl"),
                    ("128px", "9xl"),
                ],
            )
            .map(str::to_owned)
            .or_else(|| token(value, Some("text")))
            .unwrap_or_else(|| format!("[{value}]"));
            match s.get("lineHeight").map(string) {
                Some(lh) if lh.ends_with("px") => format!("text-{size}/{}", spacing(&lh)),
                Some(_) => format!("text-[{value}]"),
                None => format!("text-{size}"),
            }
        }
        "lineHeight" if s.contains_key("fontSize") && value.ends_with("px") => String::new(),
        "lineHeight" => {
            if value.ends_with("px") {
                format!("leading-{}", spacing(value))
            } else {
                format!("leading-[{value}]")
            }
        }
        "mixBlendMode" => format!("mix-blend-{value}"),
        "filter" => format!("filter-[{}]", compact_value(value)),
        "aspectRatio" => match value {
            "1" | "1 / 1" => "aspect-square".into(),
            "16 / 9" => "aspect-video".into(),
            _ => format!("aspect-[{}]", value.replace(' ', "")),
        },
        "backgroundSize" => {
            if matches!(value, "cover" | "contain" | "auto") {
                format!("bg-{value}")
            } else {
                format!("bg-size-[{}]", compact_value(value))
            }
        }
        "backgroundPosition" => format!("bg-position-[{}]", compact_value(value)),
        "fontWeight" => format!(
            "font-{}",
            mapped(
                value,
                &[
                    ("100", "thin"),
                    ("200", "extralight"),
                    ("300", "light"),
                    ("400", "normal"),
                    ("500", "medium"),
                    ("600", "semibold"),
                    ("700", "bold"),
                    ("800", "extrabold"),
                    ("900", "black")
                ]
            )
            .map(str::to_owned)
            .unwrap_or_else(|| format!("[{value}]"))
        ),
        "fontFamily" => {
            if value.replace(' ', "") == "system-ui,sans-serif" {
                "font-sans".into()
            } else {
                format!(
                    "font-{}",
                    token(value, Some("font")).unwrap_or_else(|| format!(
                        "[{}]",
                        compact_value(&value.replace('"', "'"))
                    ))
                )
            }
        }
        "letterSpacing" => format!(
            "tracking-{}",
            mapped(
                value,
                &[
                    ("-0.05em", "tighter"),
                    ("-0.025em", "tight"),
                    ("0em", "normal"),
                    ("0.025em", "wide"),
                    ("0.05em", "wider"),
                    ("0.1em", "widest")
                ]
            )
            .map(str::to_owned)
            .or_else(|| token(value, Some("tracking")))
            .unwrap_or_else(|| format!("[{value}]"))
        ),
        "whiteSpace" => format!("whitespace-{value}"),
        k if k.starts_with("border") => {
            let suffix = ["Width", "Style", "Color"]
                .iter()
                .find(|suffix| k.ends_with(**suffix))?;
            let side = &k[6..k.len() - suffix.len()];
            let side = if side.is_empty() {
                ""
            } else {
                mapped(
                    side,
                    &[
                        ("Top", "-t"),
                        ("Right", "-r"),
                        ("Bottom", "-b"),
                        ("Left", "-l"),
                    ],
                )?
            };
            match *suffix {
                "Width" if value == "1px" => format!("border{side}"),
                "Width" => format!(
                    "border{side}-{}",
                    value.strip_suffix("px")?.parse::<u32>().ok()?
                ),
                "Style" => format!("border{side}-{value}"),
                _ => format!(
                    "border{side}-{}",
                    token(value, Some("color"))
                        .unwrap_or_else(|| format!("[{}]", compact_value(value)))
                ),
            }
        }
        _ => return None,
    })
}
fn tailwind(node: &Value, styles: &Map<String, Value>, root: bool) -> (String, Map<String, Value>) {
    let mut s = styles.clone();
    s.shift_remove("boxSizing");
    let mut lead = Vec::new();
    let mut tail = Vec::new();
    if root {
        if let Some(v) = s.shift_remove("fontSynthesis") {
            lead.push(arbitrary("fontSynthesis", &string(&v)));
        }
        if s.get("overflowWrap") == Some(&Value::String("anywhere".into())) {
            lead.push("wrap-anywhere".into());
            s.shift_remove("overflowWrap");
        }
        if s.get("WebkitFontSmoothing") == Some(&Value::String("antialiased".into())) {
            tail.push("antialiased".into());
        }
        s.shift_remove("WebkitFontSmoothing");
        s.shift_remove("MozOsxFontSmoothing");
    }
    let mut skip = HashSet::new();
    let mut margins = Vec::new();
    let mut paddings = Vec::new();
    for (prefix, short, out) in [
        ("margin", "m", &mut margins),
        ("padding", "p", &mut paddings),
    ] {
        for (a, b, axis) in [("Top", "Bottom", "y"), ("Left", "Right", "x")] {
            let a = format!("{prefix}{a}");
            let b = format!("{prefix}{b}");
            if let Some(v) = s.get(&a) {
                if s.get(&b) == Some(v) {
                    out.push(negative(&format!("{short}{axis}"), &string(v)));
                    skip.insert(a);
                    skip.insert(b);
                }
            }
        }
    }
    let mut size = None;
    if !children(node).iter().any(|c| !hidden(c)) {
        if let Some(w) = s.get("width") {
            if s.get("height") == Some(w) {
                let v = spacing(&string(w));
                if matches!(v.as_str(), "full" | "px")
                    || v.parse::<f64>()
                        .is_ok_and(|n| n >= 0.0 && (n * 2.0).fract() == 0.0)
                {
                    size = Some(format!("size-{v}"));
                    skip.insert("width".into());
                    skip.insert("height".into());
                }
            }
        }
    }
    let mut text = None;
    if let (Some(font), Some(lh)) = (s.get("fontSize"), s.get("lineHeight")) {
        if string(lh)
            .strip_suffix("px")
            .is_some_and(|v| v.parse::<f64>().is_ok())
        {
            text = class_for("fontSize", &string(font), &s);
            skip.insert("fontSize".into());
            skip.insert("lineHeight".into());
        }
    }
    let mut classes = Vec::new();
    let mut rest = Map::new();
    for (k, v) in &s {
        if skip.contains(k) {
            continue;
        }
        if matches!(
            k.as_str(),
            "rotate" | "translate" | "scale" | "backgroundImage"
        ) {
            rest.insert(k.clone(), v.clone());
            continue;
        }
        if root && field(node, "type") != "text" && matches!(k.as_str(), "fontSize" | "lineHeight")
        {
            continue;
        }
        let class = class_for(k, &string(v), &s).unwrap_or_else(|| arbitrary(k, &string(v)));
        if !class.is_empty() {
            classes.push(class);
        }
    }
    if root && field(node, "type") != "text" && text.is_none() {
        if let Some(font) = s.get("fontSize") {
            text = class_for("fontSize", &string(font), &s);
        }
    }
    lead.extend(classes);
    lead.extend(margins);
    lead.extend(size);
    lead.extend(paddings);
    lead.extend(tail);
    lead.extend(text);
    (lead.join(" "), rest)
}

fn jsx_svg_element(
    el: ElementRef<'_>,
    pad: usize,
    pushed: &[(String, String)],
    top: bool,
) -> String {
    let tag = canonical(SVG_TAGS, el.value().name()).unwrap_or("g");
    let mut attrs = safe_attrs(element_attrs(el), tag);
    if top
        && !matches!(
            tag,
            "defs"
                | "linearGradient"
                | "radialGradient"
                | "clipPath"
                | "mask"
                | "pattern"
                | "filter"
                | "symbol"
                | "title"
                | "desc"
                | "marker"
        )
    {
        for (k, v) in pushed {
            if !attrs.iter().any(|(name, _)| name == k) {
                attrs.push((k.clone(), v.clone()));
            }
        }
    }
    if top
        && matches!(
            tag,
            "path" | "rect" | "circle" | "ellipse" | "polyline" | "polygon"
        )
        && !attrs.iter().any(|(k, _)| k == "fill")
    {
        attrs.push(("fill".into(), "#000000".into()));
    }
    attrs.retain(|(k, v)| !(k == "stroke-width" && v == "1"));
    let mut styles = Map::new();
    for (k, v) in &attrs {
        if k == "style" {
            for (name, value) in declarations(v) {
                styles.insert(camel(&name), value.into());
            }
        } else if k == "opacity" {
            styles.insert(k.clone(), v.clone().into());
        }
    }
    attrs.retain(|(k, _)| k != "style" && k != "opacity");
    attrs.sort_by_key(|(k, _)| {
        PAINT_ORDER
            .iter()
            .position(|p| *p == k)
            .map(|n| n + 1)
            .unwrap_or(0)
    });
    let p = " ".repeat(pad);
    let head = format!(
        "{p}<{tag}{}{}",
        attrs
            .iter()
            .map(|(k, v)| format!(" {}=\"{}\"", camel(k), escape_html(v)))
            .collect::<String>(),
        jsx_style(&styles, false)
    );
    let mut kids = Vec::new();
    for child in el.children() {
        if let Some(text) = child.value().as_text() {
            if !text.trim().is_empty() {
                kids.push(format!("{}{}", " ".repeat(pad + 2), jsx_text(text)));
            }
        } else if let Some(el) = ElementRef::wrap(child) {
            kids.push(jsx_svg_element(el, pad + 2, &[], false));
        }
    }
    if kids.is_empty() {
        format!("{head} />")
    } else {
        format!("{head}>\n{}\n{p}</{tag}>", kids.join("\n"))
    }
}
fn jsx_svg(node: &Value, pad: usize) -> String {
    let attrs = safe_attrs(parsed_attrs(&node["svg"]["attrs"]), "svg");
    let pushed: Vec<_> = attrs
        .iter()
        .filter(|(k, _)| PRESENTATION.contains(&k.as_str()))
        .cloned()
        .collect();
    let order = node["svg"].get("rootOrder").filter(|v| v.is_array());
    let mut head = if let Some(order) = order {
        safe_attrs(parsed_attrs(order), "svg")
    } else {
        attrs.clone()
    };
    head.retain(|(k, _)| !PRESENTATION.contains(&k.as_str()) && k != "style" && k != "xmlns");
    if node["svg"]["styleSize"] != true {
        for key in ["width", "height"] {
            if let Some(size) = parse_length(&string(&node["styles"][key])) {
                if let Some((_, v)) = head.iter_mut().find(|(k, _)| k == key) {
                    *v = size.to_string();
                } else if order.is_none() {
                    let index = usize::from(
                        key == "height" && head.first().is_some_and(|(k, _)| k == "width"),
                    );
                    head.insert(index, (key.into(), size.to_string()));
                }
            }
        }
    }
    let mut styles = safe_styles(node);
    styles.retain(|k, v| {
        k != "boxSizing"
            && !is_default(k, &string(v))
            && (node["svg"]["styleSize"] == true || !matches!(k.as_str(), "width" | "height"))
    });
    let markup = format!("<svg>{}</svg>", svg_inner(node, false));
    let fragment = Html::parse_fragment(&markup);
    let selector = Selector::parse("svg").expect("constant selector");
    let kids = fragment
        .select(&selector)
        .next()
        .map(|svg| {
            svg.children()
                .filter_map(ElementRef::wrap)
                .map(|el| jsx_svg_element(el, pad + 2, &pushed, true))
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    let p = " ".repeat(pad);
    format!(
        "{p}<svg{} xmlns=\"http://www.w3.org/2000/svg\"{}>{}</svg>",
        head.iter()
            .map(|(k, v)| format!(" {}=\"{}\"", camel(k), escape_html(v)))
            .collect::<String>(),
        jsx_style(&styles, false),
        if kids.is_empty() {
            String::new()
        } else {
            format!("\n{}\n{p}", kids.join("\n"))
        }
    )
}
/// Parse CSS pixel-like sizes only for SVG width/height attributes, never for layout.
fn parse_length(value: &str) -> Option<f64> {
    let end = value
        .char_indices()
        .find(|(_, c)| !matches!(c, '0'..='9' | '.' | '+' | '-'))
        .map(|(i, _)| i)
        .unwrap_or(value.len());
    value[..end].parse::<f64>().ok().filter(|n| n.is_finite())
}
fn jsx_walk(node: &Value, pad: usize, root: bool, lift: bool, inline: bool) -> String {
    if hidden(node) {
        return String::new();
    }
    if field(node, "type") == "svg" {
        return jsx_svg(node, pad);
    }
    let styles = export_styles(
        node,
        root,
        lift && field(&node["styles"], "position") != "absolute",
    );
    let attr = if inline {
        jsx_style(&styles, true)
    } else {
        let (classes, rest) = tailwind(node, &styles, root);
        format!(
            "{}{}",
            if classes.is_empty() {
                String::new()
            } else {
                format!(" className=\"{}\"", jsx_attribute(&classes))
            },
            jsx_style(&rest, false)
        )
    };
    let p = " ".repeat(pad);
    if field(node, "type") == "svg-element" {
        let Some(tag) = canonical(SVG_TAGS, field(node, "tag")) else {
            return String::new();
        };
        let attrs = safe_attrs(parsed_attrs(&node["attrs"]), tag)
            .into_iter()
            .filter(|(k, _)| !PRESENTATION.contains(&k.as_str()) && k != "style")
            .map(|(k, v)| format!(" {}=\"{}\"", camel(&k), escape_html(&v)))
            .collect::<String>();
        let kids = children(node)
            .iter()
            .filter(|c| !hidden(c))
            .map(|c| jsx_walk(c, pad + 2, false, false, inline))
            .collect::<Vec<_>>();
        let content = if !field(node, "content").is_empty() {
            let html = Html::parse_fragment(&safe_svg_markup(field(node, "content")));
            format!(
                "{}{}",
                " ".repeat(pad + 2),
                jsx_text(&html.root_element().text().collect::<String>())
            )
        } else {
            kids.join("\n")
        };
        return if content.is_empty() {
            format!("{p}<{tag}{attrs}{attr} />")
        } else {
            format!("{p}<{tag}{attrs}{attr}>\n{content}\n{p}</{tag}>")
        };
    }
    let aria = if field(node, "alt").is_empty() {
        String::new()
    } else {
        format!(
            " role=\"img\" aria-label=\"{}\"",
            escape_html(field(node, "alt"))
        )
    };
    if field(node, "type") == "text" {
        return format!(
            "{p}<div{attr}{aria}>\n{p}  {}\n{p}</div>",
            field(node, "text")
                .split('\n')
                .map(jsx_text)
                .collect::<Vec<_>>()
                .join("<br />")
        );
    }
    let kids: Vec<_> = children(node).iter().filter(|c| !hidden(c)).collect();
    if kids.is_empty() {
        return format!("{p}<div{attr}{aria} />");
    }
    let lift = kids
        .iter()
        .position(|c| field(&c["styles"], "position") == "absolute")
        .is_some_and(|first| {
            kids[first..]
                .iter()
                .any(|c| field(&c["styles"], "position") != "absolute")
        });
    format!(
        "{p}<div{attr}{aria}>\n{}\n{p}</div>",
        kids.into_iter()
            .map(|c| jsx_walk(c, pad + 2, false, lift, inline))
            .collect::<Vec<_>>()
            .join("\n")
    )
}
pub fn to_jsx(file: &Value, node_id: &str) -> Result<String, String> {
    to_jsx_with_format(file, node_id, "tailwind")
}
/// The contract's default remains Tailwind; callers requesting legacy inline JSX
/// can use this additive entry point without changing the document schema.
pub fn to_jsx_with_format(file: &Value, node_id: &str, format: &str) -> Result<String, String> {
    if !matches!(format, "tailwind" | "inline-styles") {
        return Err(format!("Unsupported JSX format {format}"));
    }
    let node = find_node(file, node_id).ok_or_else(|| format!("Node {node_id} not found"))?;
    if hidden(node) {
        return Ok("null".into());
    }
    let inline = format == "inline-styles";
    let bare = !matches!(field(node, "type"), "text" | "svg")
        && !children(node).iter().any(|c| !hidden(c));
    Ok(if bare {
        jsx_walk(node, 0, true, false, inline)
    } else {
        format!("(\n{}\n  )", jsx_walk(node, 4, true, false, inline))
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    fn file(node: Value) -> Value {
        json!({"pages":[{"id":"page","children":[node]}],"tokens":[],"fonts":[]})
    }
    fn board() -> Value {
        json!({"id":"board","type":"artboard","name":"A <board>","styles":{"width":"320px","height":"fit-content","left":"500px","top":"900px","display":"flex","flexDirection":"column","gap":"8px"},"children":[]})
    }
    #[test]
    fn canvas_ids_origin_hiding_and_text_defaults() {
        let mut n = board();
        n["children"] = json!([{"id":"text\"<&","type":"text","text":"A < B & C","styles":{"width":"max-content","fontSize":16}},{"id":"hidden","type":"frame","hidden":true,"styles":{"display":"flex"}}]);
        let before = n.clone();
        let rendered = render_node(&n, true);
        assert!(rendered.contains("class=\"sheet-root\""));
        assert!(rendered.contains("data-id=\"text&quot;&lt;&amp;\""));
        assert!(!rendered.contains("left:500px"));
        assert!(rendered.contains("height:auto"));
        assert!(rendered.contains("font-size:16px"));
        assert!(rendered.contains("white-space:pre-wrap"));
        assert!(rendered.contains("min-width:max-content"));
        assert!(rendered.contains("display:none!important"));
        assert!(rendered.contains("A &lt; B &amp; C"));
        assert_eq!(before, n);
        assert!(!render_node(&n, false).contains("data-id="));
    }
    #[test]
    fn css_keeps_real_css_and_blocks_executable_or_broken_declarations() {
        for (key, value) in [
            (
                "backgroundImage",
                "linear-gradient(in oklab, var(--brand), #fff)",
            ),
            (
                "backgroundImage",
                "url(\"data:image/svg+xml,%3Csvg%3E%3C/svg%3E\")",
            ),
            ("filter", "drop-shadow(0 2px 4px #0008)"),
            ("gridTemplateColumns", "repeat(2, minmax(0, 1fr))"),
            ("width", "calc(100% - 20px)"),
            ("backgroundImage", "url(/file-assets/file/image.png)"),
            ("fontVariationSettings", "\"wght\" 567"),
            ("--content", "\"a;b\""),
        ] {
            assert!(safe_declaration(key, value), "{key}: {value}");
        }
        for value in [
            "red;display:none",
            "red}body{display:none",
            "url(javascript:alert(1))",
            r"u\72l(j\61vascript:alert(1))",
            r"url(jav/**/ascript:alert(1))",
            "url(file:///etc/passwd)",
            "url(data:text/html,evil)",
            "expression(alert(1))",
            "red/*",
            "'bad\nvalue'",
            "</style><script>evil</script>",
        ] {
            assert!(!safe_declaration("background", value), "{value}");
        }
        assert!(!safe_declaration(
            "-moz-binding",
            "url(https://example.com/a)"
        ));
        assert!(!safe_declaration("color;position", "red"));
    }
    #[test]
    fn svg_reconstruction_preserves_graphics_and_rejects_html() {
        let raw = r##"<defs><linearGradient id="gold" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="#CBA135"/></linearGradient><clipPath id="clip"><rect width="20"/></clipPath><filter id="shadow"><feGaussianBlur stdDeviation="2"/></filter></defs><g clip-path="url(#clip)"><path d="M0 0h20v20z" fill="url(#gold)" filter="url(#shadow)"/><use href="#shape"/><text><tspan>A &amp; B</tspan></text></g><script>alert(1)</script><foreignObject><img src="x" onerror="evil()"/></foreignObject><a href="&#x6a;avascript:alert(1)"><path onclick="evil()"/></a>"##;
        let clean = safe_svg_markup(raw);
        assert!(clean.contains("gradientUnits=\"userSpaceOnUse\""));
        assert!(clean.contains("stdDeviation=\"2\""));
        assert!(clean.contains("filter=\"url(#shadow)\""));
        assert!(clean.contains("href=\"#shape\""));
        assert!(clean.contains("A &amp; B"));
        for bad in [
            "script",
            "foreignObject",
            "onerror",
            "onclick",
            "javascript:",
            "<img",
        ] {
            assert!(!clean.contains(bad), "{clean}");
        }
        assert!(!safe_svg_markup("</svg><script>alert(1)</script><svg>").contains("script"));
        assert!(
            !safe_svg_markup(r#"<title><image src="x" onerror="evil()"/></title>"#)
                .contains("onerror")
        );
    }
    #[test]
    fn svg_layer_ids_hidden_shapes_and_safe_attrs() {
        let n = json!({"id":"v","type":"svg","styles":{"width":"10px","height":"10px"},"svg":{"attrs":"viewBox=\"0 0 10 10\" onload=\"evil()\""},"children":[{"id":"p","type":"svg-element","tag":"path","attrs":[["d","M0 0h10v10z"],["fill","red"]],"styles":{}},{"id":"h","hidden":true,"type":"svg-element","tag":"rect"}]});
        let html = render_node(&n, true);
        assert!(html.contains("data-id=\"p\""));
        assert!(!html.contains("data-id=\"h\""));
        assert!(!html.contains("onload"));
        assert!(html.contains("viewBox=\"0 0 10 10\""));
    }
    #[test]
    fn token_font_and_document_boundaries() {
        let mut f = file(board());
        f["tokens"] = json!([{"name":"--safe","value":"var(--other, #FFF)"},{"name":"--bad","value":"red;--safe:blue"},{"name":"--attack","value":"red}</style><script>evil()</script>"}]);
        f["fonts"] = json!([{"family":"Brand","url":"https://example.com/font.woff2","weight":"100 900"},{"family":"Bad","url":"javascript:evil()"},{"family":"Bad2","url":"https://example.com/font.woff2","weight":"400}body{display:none}"}]);
        assert_eq!(token_css(&f), ":root{--safe:var(--other, #FFF)}");
        let html = render_document(&f, "board").unwrap();
        assert!(html.contains("font-weight:100 900"));
        assert!(!html.contains("Bad"));
        assert_eq!(html.matches("<style>").count(), 1);
        assert!(!html.contains("<script"));
        assert!(html.contains("A &lt;board&gt;"));
        assert!(render_document(&f, "missing").is_err());
    }
    #[test]
    fn jsx_preserves_stacking_inline_mode_and_escapes_text() {
        let mut n = board();
        n["children"] = json!([{"id":"absolute","type":"frame","styles":{"position":"absolute","left":"4px","width":"16px","height":"16px"}},{"id":"text","type":"text","text":"<img /> {danger}\nNext & last","styles":{"fontWeight":"600","fontSize":"14px","lineHeight":"18px"}},{"id":"hidden","type":"text","hidden":true,"text":"HIDDEN","styles":{}}]);
        let f = file(n);
        let jsx = to_jsx(&f, "board").unwrap();
        assert!(jsx.contains("size-4"));
        assert!(jsx.contains("text-sm/4.5"));
        assert!(jsx.contains("font-semibold"));
        assert!(jsx.contains("&#123;danger&#125;"));
        assert!(jsx.contains("&lt;img /&gt;"));
        assert!(!jsx.contains("HIDDEN"));
        assert!(!jsx.contains("left-125"));
        let inline = to_jsx_with_format(&f, "board", "inline-styles").unwrap();
        assert!(inline.contains("fontWeight: 600"));
        assert!(inline.contains("position: 'relative'"));
        assert!(inline.contains("boxSizing: 'border-box'"));
        assert!(!inline.contains("className"));
    }
    #[test]
    fn jsx_svg_has_geometry_paint_and_safe_react_attributes() {
        let n = json!({"id":"v","type":"svg","styles":{"width":"20px","height":"10px"},"svg":{"attrs":"viewBox=\"0 0 20 10\" fill=\"red\"","defs":"<defs><linearGradient id=\"g\"><stop stop-color=\"red\"/></linearGradient></defs>"},"children":[{"id":"p","type":"svg-element","tag":"path","styles":{},"attrs":[["d","M0 0h20"],["stroke-width","1"]]}]});
        let jsx = to_jsx(&file(n), "v").unwrap();
        assert!(jsx.contains("width=\"20\" height=\"10\""));
        assert!(jsx.contains("fill=\"red\""));
        assert!(jsx.contains("stopColor=\"red\""));
        assert!(!jsx.contains("strokeWidth=\"1\""));
    }
    #[test]
    fn svg_namespaces_and_tailwind_font_literals_survive() {
        let svg = safe_svg_markup(
            r##"<text xml:space="preserve" aria-label="Don't collapse spaces">  A  B  </text><use xlink:href="#shape"/>"##,
        );
        assert!(svg.contains("xml:space=\"preserve\""));
        assert!(svg.contains("aria-label=\"Don&#39;t collapse spaces\""));
        assert!(svg.contains("href=\"#shape\""));
        assert!(!svg.contains("xlink:"));
        let f =
            file(json!({"id":"text","type":"text","styles":{"fontFamily":"Inter"},"text":"Safe"}));
        let jsx = to_jsx(&f, "text").unwrap();
        assert!(jsx.contains("font-['Inter',system-ui,sans-serif]"));
    }
    #[test]
    fn removing_canvas_position_preserves_shorthand_cascade_and_jsx_order() {
        let n: Value = serde_json::from_str(r#"{"id":"n","type":"artboard","styles":{"left":"100px","paddingLeft":"4px","padding":"8px","top":"200px","marginLeft":"2px","margin":"6px"}}"#).unwrap();
        let css = css_for(&n, true);
        assert!(
            css.starts_with("padding-left:4px;padding:8px;margin-left:2px;margin:6px;"),
            "{css}"
        );
        let n: Value = serde_json::from_str(r#"{"id":"n","type":"frame","styles":{"display":"flex","flexDirection":"column","width":"32px"}}"#).unwrap();
        assert!(to_jsx(&file(n), "n")
            .unwrap()
            .contains("className=\"flex flex-col w-8\""));
    }
}
