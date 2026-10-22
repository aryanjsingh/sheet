//! Editable SVG layers, passive markup, and collision-free fragment references.
use crate::{
    color, css, document, escape,
    html::{Context, Dom},
    put, re, s, ss, string, Styles,
};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
pub(crate) const PRESENTATION: &[&str] = &[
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
const PAINT: &[&str] = &[
    "fill",
    "stroke",
    "stroke-width",
    "stroke-linecap",
    "stroke-linejoin",
    "stroke-dasharray",
];
const TAGS:&str="svg g a switch path rect circle ellipse line polyline polygon defs linearGradient radialGradient stop clipPath mask pattern use symbol text tspan textPath filter feGaussianBlur feOffset feBlend feColorMatrix feFlood feComposite feMerge feMergeNode feComponentTransfer feFuncR feFuncG feFuncB feFuncA feConvolveMatrix feDiffuseLighting feDisplacementMap feDistantLight feDropShadow feImage feMorphology fePointLight feSpecularLighting feSpotLight feTile feTurbulence image title desc marker";
const ATTRS:&str="id viewBox preserveAspectRatio x y x1 y1 x2 y2 dx dy cx cy r rx ry width height d points pathLength transform fill fill-opacity fill-rule stroke stroke-width stroke-linecap stroke-linejoin stroke-dasharray stroke-dashoffset stroke-miterlimit stroke-opacity clip-rule clip-path mask mask-type filter opacity color color-interpolation color-interpolation-filters vector-effect paint-order shape-rendering text-rendering image-rendering visibility display overflow cursor transform-origin gradientUnits gradientTransform spreadMethod offset stop-color stop-opacity patternUnits patternContentUnits patternTransform maskUnits maskContentUnits clipPathUnits marker-start marker-mid marker-end markerWidth markerHeight markerUnits refX refY orient filterUnits primitiveUnits in in2 result stdDeviation mode type values operator k1 k2 k3 k4 scale xChannelSelector yChannelSelector order kernelMatrix divisor bias targetX targetY edgeMode kernelUnitLength preserveAlpha surfaceScale diffuseConstant specularConstant specularExponent limitingConeAngle azimuth elevation pointsAtX pointsAtY pointsAtZ z radius baseFrequency numOctaves seed stitchTiles flood-color flood-opacity lighting-color amplitude exponent intercept slope tableValues textLength lengthAdjust text-anchor dominant-baseline alignment-baseline baseline-shift font-family font-size font-style font-weight font-stretch font-variant letter-spacing word-spacing text-decoration writing-mode direction unicode-bidi rotate startOffset method spacing side xml:space role aria-label aria-hidden focusable";
fn canonical<'a>(list: &'a str, key: &str) -> Option<&'a str> {
    list.split_whitespace()
        .find(|s| s.eq_ignore_ascii_case(key))
}
pub(crate) fn is_group(tag: &str) -> bool {
    ["g", "a", "switch", "svg"].contains(&tag.to_ascii_lowercase().as_str())
}
fn raw_tag(tag: &str) -> bool {
    [
        "defs",
        "lineargradient",
        "radialgradient",
        "clippath",
        "mask",
        "pattern",
        "filter",
        "symbol",
        "title",
        "desc",
        "marker",
    ]
    .contains(&tag)
}
fn visual(tag: &str) -> bool {
    [
        "g", "a", "switch", "path", "rect", "circle", "ellipse", "line", "polyline", "polygon",
        "text", "use", "svg", "image",
    ]
    .contains(&tag)
}
fn paint(key: &str, v: &str) -> String {
    if [
        "fill",
        "stroke",
        "stop-color",
        "flood-color",
        "lighting-color",
        "color",
    ]
    .contains(&key)
    {
        color::hex(&css::normalize_value(v))
    } else {
        v.into()
    }
}
fn safe_attr(tag: &str, key: &str, value: &str) -> Option<(String, String)> {
    if key.eq_ignore_ascii_case("href") || key.eq_ignore_ascii_case("xlink:href") {
        let safe = (value.starts_with('#')
            && !value
                .chars()
                .any(|c| c.is_whitespace() || ['<', '>', '"', '\''].contains(&c)))
            || (["image", "feimage"].contains(&tag.to_ascii_lowercase().as_str())
                && css::safe_image_url(value));
        return safe.then(|| ("href".into(), value.into()));
    }
    let key = canonical(ATTRS, key)?;
    if css::assert_safe_value(key, value).is_err() {
        return None;
    }
    Some((key.into(), paint(key, value)))
}
fn rewrite_refs(value: &str, map: &HashMap<String, String>) -> String {
    re!(r#"(?i)url\(\s*['"]?#([^\s)'" ]+)['"]?\s*\)"#)
        .replace_all(value, |c: &regex::Captures| {
            map.get(&c[1])
                .map(|id| format!("url(#{id})"))
                .unwrap_or_else(|| c[0].into())
        })
        .into_owned()
}
fn attr(
    el: &Dom,
    key: &str,
    value: &str,
    map: &HashMap<String, String>,
) -> Option<(String, String)> {
    let (k, mut v) = safe_attr(&el.tag, key, value)?;
    v = if k == "id" {
        map.get(&v).cloned().unwrap_or(v)
    } else if k == "href" {
        v.strip_prefix('#')
            .and_then(|id| map.get(id))
            .map(|id| format!("#{id}"))
            .unwrap_or(v)
    } else {
        rewrite_refs(&v, map)
    };
    Some((k, v))
}
fn markup(el: &Dom, map: &HashMap<String, String>) -> String {
    if el.tag == "#text" {
        return escape(&el.text);
    }
    let Some(tag) = canonical(TAGS, &el.tag) else {
        return String::new();
    };
    let mut attrs = el
        .attrs
        .iter()
        .filter_map(|(k, v)| attr(el, k, v, map))
        .map(|(k, v)| format!(" {k}=\"{}\"", escape(&v)))
        .collect::<String>();
    let style = el
        .own
        .iter()
        .filter_map(|(k, v)| {
            let v = string(v);
            css::assert_safe_value(k, &v)
                .ok()
                .map(|_| format!("{}:{}", css::kebab(k), rewrite_refs(&v, map)))
        })
        .collect::<Vec<_>>()
        .join(";");
    if !style.is_empty() {
        attrs.push_str(&format!(" style=\"{}\"", escape(&style)));
    }
    let content = el
        .children
        .iter()
        .map(|c| markup(c, map))
        .collect::<String>();
    format!("<{tag}{attrs}>{content}</{tag}>")
}
fn name(el: &Dom) -> String {
    el.attr("layer-name")
        .or(el.attr("data-name"))
        .map(str::to_owned)
        .unwrap_or_else(|| match el.tag.as_str() {
            "g" | "a" | "switch" => "Group".into(),
            "svg" => "SVG".into(),
            "text" => {
                let text = el.text_content();
                let flat = text.split_whitespace().collect::<Vec<_>>().join(" ");
                if flat.is_empty() {
                    "Text".into()
                } else {
                    flat.chars().take(40).collect()
                }
            }
            tag => {
                let mut chars = tag.chars();
                format!(
                    "{}{}",
                    chars.next().unwrap_or(' ').to_ascii_uppercase(),
                    chars.as_str()
                )
            }
        })
}
fn layer(
    el: &Dom,
    ctx: &mut Context,
    map: &HashMap<String, String>,
    inherited: &Styles,
    defs: &mut String,
) -> Result<Option<Value>, String> {
    let tag = el.tag.as_str();
    if raw_tag(tag) {
        defs.push_str(&markup(el, map));
        return Ok(None);
    }
    if !visual(tag) {
        if tag != "#text" && tag != "style" {
            ctx.warnings.push(format!("SVG <{tag}> was removed"));
        }
        return Ok(None);
    }
    let mut own = vec![];
    let mut paint_ = Styles::new();
    let mut styles = Styles::new();
    for (k, v) in &el.attrs {
        if let Some((k, v)) = attr(el, k, v, map) {
            if k == "opacity" {
                put(
                    &mut styles,
                    &k,
                    crate::parse_number(&v).map(crate::number).unwrap_or(v),
                );
            } else if PAINT.contains(&k.as_str()) {
                put(&mut paint_, &k, paint(&k, &v));
            } else {
                own.push((k, v));
            }
        }
    }
    for (k, v) in &el.own {
        let key = css::kebab(k);
        let value = rewrite_refs(&string(v), map);
        if PRESENTATION.contains(&key.as_str()) {
            put(&mut paint_, &key, paint(&key, &value));
        } else {
            put(&mut styles, k, value);
        }
    }
    let id = ctx.ids.next();
    if is_group(tag) {
        let mut down = inherited.clone();
        down.extend(
            own.iter()
                .filter(|(k, _)| PRESENTATION.contains(&k.as_str()))
                .map(|(k, v)| (k.clone(), json!(v))),
        );
        down.extend(paint_);
        let attrs: Vec<_> = own
            .into_iter()
            .filter(|(k, _)| !PRESENTATION.contains(&k.as_str()))
            .map(|(k, v)| json!([k, v]))
            .collect();
        let mut kids = vec![];
        for c in &el.children {
            if let Some(n) = layer(c, ctx, map, &down, defs)? {
                kids.push(n);
            }
        }
        return Ok(Some(
            json!({"id":id,"type":"svg-element","tag":canonical(TAGS,tag).unwrap(),"name":name(el),"attrs":attrs,"styles":styles,"children":kids}),
        ));
    }
    let own_keys: HashSet<_> = own
        .iter()
        .map(|(k, _)| k.as_str())
        .chain(paint_.keys().map(String::as_str))
        .collect();
    let mut pushed = vec![];
    for (k, v) in inherited {
        if !own_keys.contains(k.as_str()) && !PAINT.contains(&k.as_str()) {
            pushed.push((k.clone(), string(v)));
        }
    }
    let mut fill: Styles = inherited
        .iter()
        .filter(|(k, _)| PAINT.contains(&k.as_str()))
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect();
    fill.extend(paint_);
    if ["path", "rect", "circle", "ellipse", "polyline", "polygon"].contains(&tag)
        && !fill.contains_key("fill")
    {
        put(&mut fill, "fill", "#000000");
    }
    if tag == "line" {
        fill.shift_remove("fill");
    }
    if ss(&fill, "stroke-width") == "1" {
        fill.shift_remove("stroke-width");
    }
    let mut attrs: Vec<_> = own
        .into_iter()
        .chain(pushed)
        .map(|(k, v)| json!([k, v]))
        .collect();
    for key in PAINT {
        if let Some(v) = fill.get(*key) {
            attrs.push(json!([key, v]));
        }
    }
    for (k, v) in &fill {
        if !PAINT.contains(&k.as_str()) && !attrs.iter().any(|a| a[0] == k.as_str()) {
            attrs.push(json!([k, v]));
        }
    }
    let mut n = json!({"id":id,"type":"svg-element","tag":canonical(TAGS,tag).unwrap(),"name":name(el),"attrs":attrs,"styles":styles,"children":[]});
    if tag == "text" {
        let content = el
            .children
            .iter()
            .map(|c| markup(c, map))
            .collect::<String>();
        if !content.is_empty() {
            n["content"] = json!(content);
        }
    }
    Ok(Some(n))
}
pub(crate) fn import(
    el: &Dom,
    ctx: &mut Context,
    mut styles: Styles,
    name_: Option<&str>,
    parent: &Styles,
) -> Result<Value, String> {
    // SVG typography is inherited by drawing text. HTML's frame/text split does
    // not apply inside an SVG viewport.
    for (k, v) in &el.own {
        if css::TEXT_PROPS.contains(&k.as_str()) {
            styles.insert(k.clone(), v.clone());
        }
    }
    let mut map = HashMap::new();
    let prefix = format!("_{}", &uuid::Uuid::new_v4().simple().to_string()[..12]);
    let mut pending = vec![el];
    while let Some(el) = pending.pop() {
        if el.tag == "textpath" {
            return Err("SVG textPath requires conversion to outlines before import".into());
        }
        if let Some(id) = el.attr("id") {
            if map.contains_key(id) {
                return Err(format!("Duplicate SVG id: {id}"));
            }
            map.insert(
                id.into(),
                if ctx.keep_svg_ids {
                    id.into()
                } else {
                    format!("{prefix}{}", map.len())
                },
            );
        }
        pending.extend(el.children.iter().rev());
    }
    let mut root_order = vec![];
    let mut root_attrs = vec![];
    let mut root_paint = Styles::new();
    for (k, v) in &el.attrs {
        if k == "xmlns" {
            root_order.push(json!(["xmlns", v]));
            continue;
        }
        if let Some((k, v)) = attr(el, k, v, &map) {
            root_order.push(json!([k, v]));
            if k == "width" || k == "height" {
                continue;
            }
            if PRESENTATION.contains(&k.as_str()) {
                put(&mut root_paint, &k, paint(&k, &v));
            } else {
                root_attrs.push(format!("{k}=\"{}\"", escape(&v)));
            }
        }
    }
    for (k, v) in &el.own {
        let key = css::kebab(k);
        if PRESENTATION.contains(&key.as_str()) {
            put(
                &mut root_paint,
                &key,
                paint(&key, &rewrite_refs(&string(v), &map)),
            );
            styles.shift_remove(k);
        }
    }
    let style_size = styles.contains_key("width") || styles.contains_key("height");
    for key in ["width", "height"] {
        if !styles.contains_key(key) {
            if let Some(v) = el.attr(key) {
                if css::assert_safe_value(key, v).is_ok() {
                    put(
                        &mut styles,
                        key,
                        if v.parse::<f64>().is_ok() {
                            format!("{v}px")
                        } else {
                            v.into()
                        },
                    );
                }
            }
        }
    }
    for (_, v) in &mut styles {
        if let Some(st) = v.as_str() {
            *v = json!(rewrite_refs(st, &map));
        }
    }
    let mut defs = String::new();
    let mut children = vec![];
    for c in &el.children {
        if let Some(n) = layer(c, ctx, &map, &root_paint, &mut defs)? {
            children.push(n);
        }
    }
    let mut svg = json!({"attrs":root_attrs.join(" "),"defs":defs,"rootOrder":root_order});
    if style_size {
        svg["styleSize"] = json!(true);
    }
    let mut n = json!({"id":ctx.ids.next(),"type":"svg","name":name_.unwrap_or("SVG"),"styles":styles,"svg":svg,"children":children});
    css::fix_shrink(&mut n, parent);
    Ok(n)
}
pub(crate) fn set_paint(
    node: &mut Value,
    key: &str,
    value: Option<&Value>,
) -> Result<bool, String> {
    let k = css::kebab(key);
    if !PRESENTATION.contains(&k.as_str()) {
        return Ok(false);
    }
    let mut attrs = node
        .get("attrs")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    attrs.retain(|a| a[0] != k);
    if let Some(v) = value {
        let v = string(v);
        css::assert_safe_value(&k, &v)?;
        attrs.push(json!([k, paint(&k, &v)]));
    }
    attrs.sort_by_key(|a| {
        PAINT
            .iter()
            .position(|k| a[0] == *k)
            .map(|i| i + 1)
            .unwrap_or(0)
    });
    node["attrs"] = json!(attrs);
    Ok(true)
}
pub(crate) fn sanitize_tree(n: &mut Value) -> Result<(), String> {
    if s(n, "type") == "svg-element" {
        let tag = s(n, "tag").to_owned();
        let Some(canonical) = canonical(TAGS, &tag) else {
            return Err(format!("Unsupported SVG element: {tag}"));
        };
        n["tag"] = json!(canonical);
        let mut attrs = vec![];
        for a in n
            .get("attrs")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
        {
            if let (Some(k), Some(v)) = (a[0].as_str(), a[1].as_str()) {
                if let Some((k, v)) = safe_attr(&tag, k, v) {
                    attrs.push(json!([k, v]));
                }
            }
        }
        n["attrs"] = json!(attrs);
        if let Some(c) = n.get("content").and_then(Value::as_str) {
            n["content"] = json!(crate::render::safe_svg_markup(c));
        }
    }
    if let Some(svg) = n.get_mut("svg").and_then(Value::as_object_mut) {
        if let Some(defs) = svg.get("defs").and_then(Value::as_str) {
            let safe = crate::render::safe_svg_markup(defs);
            svg.insert("defs".into(), json!(safe));
        }
        if let Some(attrs) = svg.get("attrs").and_then(Value::as_str) {
            let safe = crate::render::safe_svg_markup(&format!("<svg {attrs}></svg>"));
            let attrs = safe
                .strip_prefix("<svg")
                .and_then(|s| s.split_once('>'))
                .map(|(s, _)| s.trim())
                .unwrap_or("");
            svg.insert("attrs".into(), json!(attrs));
        }
        if let Some(list) = svg.get_mut("rootOrder").and_then(Value::as_array_mut) {
            list.retain(|a| {
                a[0] == "xmlns"
                    || a[0]
                        .as_str()
                        .zip(a[1].as_str())
                        .is_some_and(|(k, v)| safe_attr("svg", k, v).is_some())
            });
        }
    }
    if let Some(kids) = n.get_mut("children").and_then(Value::as_array_mut) {
        for n in kids {
            sanitize_tree(n)?;
        }
    }
    Ok(())
}
pub(crate) fn remap_subtree(n: &mut Value) {
    fn collect(n: &Value, ids: &mut HashSet<String>) {
        for a in n
            .get("attrs")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
        {
            if a[0] == "id" {
                if let Some(id) = a[1].as_str() {
                    ids.insert(id.into());
                }
            }
        }
        if let Some(svg) = n.get("svg") {
            for key in ["attrs", "defs"] {
                for c in re!(r#"\bid\s*=\s*["']([^"']+)["']"#).captures_iter(s(svg, key)) {
                    ids.insert(c[1].into());
                }
            }
        }
        for c in re!(r#"\bid\s*=\s*["']([^"']+)["']"#).captures_iter(s(n, "content")) {
            ids.insert(c[1].into());
        }
        for c in document::children(n) {
            collect(c, ids);
        }
    }
    fn markup_refs(v: &str, map: &HashMap<String, String>) -> String {
        let v = rewrite_refs(v, map);
        re!(r#"(?i)(\b(?:id|href|xlink:href)\s*=\s*)(["'])([^"']+)(["'])"#)
            .replace_all(&v, |c: &regex::Captures| {
                let id = if c[1].trim().starts_with("id") {
                    c[3].to_owned()
                } else {
                    c[3].strip_prefix('#').unwrap_or("").into()
                };
                let next = map
                    .get(&id)
                    .map(|n| {
                        if c[3].starts_with('#') {
                            format!("#{n}")
                        } else {
                            n.clone()
                        }
                    })
                    .unwrap_or(c[3].into());
                format!("{}{}{}{}", &c[1], &c[2], next, &c[4])
            })
            .into_owned()
    }
    fn visit(n: &mut Value, map: &HashMap<String, String>) {
        if let Some(st) = n.get_mut("styles").and_then(Value::as_object_mut) {
            for (_, v) in st {
                if let Some(text) = v.as_str() {
                    *v = json!(rewrite_refs(text, map));
                }
            }
        }
        if let Some(a) = n.get_mut("attrs").and_then(Value::as_array_mut) {
            for a in a {
                if a[0] == "id" {
                    if let Some(id) = a[1].as_str().and_then(|s| map.get(s)) {
                        a[1] = json!(id);
                    }
                } else if a[0] == "href" || a[0] == "xlink:href" {
                    if let Some(id) = a[1]
                        .as_str()
                        .and_then(|s| s.strip_prefix('#'))
                        .and_then(|s| map.get(s))
                    {
                        a[1] = json!(format!("#{id}"));
                    }
                } else if let Some(s) = a[1].as_str() {
                    a[1] = json!(rewrite_refs(s, map));
                }
            }
        }
        if let Some(svg) = n.get_mut("svg").and_then(Value::as_object_mut) {
            for key in ["attrs", "defs"] {
                if let Some(v) = svg.get(key).and_then(Value::as_str) {
                    svg.insert(key.into(), json!(markup_refs(v, map)));
                }
            }
            if let Some(order) = svg.get_mut("rootOrder").and_then(Value::as_array_mut) {
                for a in order {
                    if a[0] == "id" {
                        if let Some(id) = a[1].as_str().and_then(|s| map.get(s)) {
                            a[1] = json!(id);
                        }
                    } else if let Some(v) = a[1].as_str() {
                        a[1] = json!(rewrite_refs(v, map));
                    }
                }
            }
        }
        if let Some(v) = n.get("content").and_then(Value::as_str) {
            n["content"] = json!(markup_refs(v, map));
        }
        if let Some(kids) = n.get_mut("children").and_then(Value::as_array_mut) {
            for c in kids {
                visit(c, map);
            }
        }
    }
    let mut ids = HashSet::new();
    collect(n, &mut ids);
    let prefix = format!("_{}", uuid::Uuid::new_v4().simple());
    let map = ids
        .into_iter()
        .enumerate()
        .map(|(i, id)| (id, format!("{prefix}{i}")))
        .collect();
    visit(n, &map);
}
