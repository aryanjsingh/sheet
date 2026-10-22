//! Preserve written order while placing generated properties consistently with schema 7.
use crate::{ss, Styles};
use std::collections::HashMap;
fn stage(
    key: &str,
    styles: &Styles,
    text: bool,
    source: &HashMap<&str, usize>,
) -> Option<(usize, usize)> {
    let index = |list: &[&str]| list.iter().position(|k| *k == key);
    if key.starts_with("padding") {
        return Some(
            if key == "paddingInline"
                && (styles.contains_key("paddingTop") || styles.contains_key("paddingBottom"))
            {
                (60, 0)
            } else {
                (
                    10,
                    index(&[
                        "padding",
                        "paddingBlock",
                        "paddingInline",
                        "paddingTop",
                        "paddingRight",
                        "paddingBottom",
                        "paddingLeft",
                    ])
                    .unwrap_or(0),
                )
            },
        );
    }
    if let Some(i) = index(&[
        "borderRadius",
        "borderTopLeftRadius",
        "borderTopRightRadius",
        "borderBottomRightRadius",
        "borderBottomLeftRadius",
    ]) {
        return Some((20, i));
    }
    if ["overflow", "overflowX", "overflowY"].contains(&key) {
        return Some((30, 0));
    }
    if let Some(i) = index(&["gap", "columnGap", "rowGap"]) {
        return Some((40, i));
    }
    if let Some(i) = index(&["rotate", "translate"]) {
        return Some((45, i));
    }
    if key == "position" && ss(styles, "position") == "relative" && !source.contains_key(key) {
        return Some((50, 0));
    }
    if key == "flexShrink" && !source.contains_key(key) {
        return Some((70, 0));
    }
    const SEQ: &[&str] = &[
        "fontSize",
        "width",
        "whiteSpace",
        "fontFamily",
        "fontWeight",
        "fontStyle",
        "fontVariationSettings",
        "lineHeight",
        "display",
        "justifyContent",
        "flexWrap",
        "textUnderlinePosition",
        "textDecoration",
        "textDecorationLine",
        "textDecorationColor",
        "textDecorationStyle",
        "textDecorationThickness",
        "textUnderlineOffset",
        "textShadow",
        "color",
    ];
    const ALWAYS: &[&str] = &[
        "whiteSpace",
        "fontFamily",
        "fontWeight",
        "fontStyle",
        "fontVariationSettings",
        "textUnderlinePosition",
        "textDecoration",
        "textDecorationLine",
        "textDecorationColor",
        "textDecorationStyle",
        "textDecorationThickness",
        "textUnderlineOffset",
        "textShadow",
        "color",
    ];
    if text
        && (ALWAYS.contains(&key)
            || (SEQ.contains(&key) && !source.contains_key(key))
            || (key == "width" && ss(styles, key) == "max-content"))
    {
        if key == "display" && ss(styles, key) == "inline-block" {
            return Some((5, 0));
        }
        if key == "width" && ss(styles, key) != "max-content" {
            return None;
        }
        return Some((80, index(SEQ).unwrap_or(99)));
    }
    if key == "boxShadow" {
        return Some((90, 0));
    }
    if let Some(i) = index(&["filter", "backdropFilter"]) {
        return Some((100, i));
    }
    if let Some(i) = index(&[
        "backgroundColor",
        "backgroundImage",
        "backgroundSize",
        "backgroundPosition",
        "backgroundRepeat",
        "backgroundOrigin",
        "backgroundClip",
        "backgroundBlendMode",
    ]) {
        return Some((110, i));
    }
    if key.starts_with("border") && ["Width", "Style", "Color"].iter().any(|s| key.ends_with(s)) {
        let p = ["Width", "Style", "Color"]
            .iter()
            .position(|s| key.ends_with(s))
            .unwrap();
        let family = &key[..key.len() - ["Width", "Style", "Color"][p].len()];
        return Some((
            120,
            if family == "border" {
                p
            } else {
                (1 + source
                    .get(family)
                    .or(source.get(key))
                    .copied()
                    .unwrap_or(50))
                    * 3
                    + p
            },
        ));
    }
    if key.starts_with("outline") {
        return Some((130, 0));
    }
    if key == "transformOrigin" {
        return Some((140, 0));
    }
    None
}
pub(crate) fn styles(styles: Styles, source: &[String], text: bool) -> Styles {
    let mut source_map = HashMap::new();
    for (i, k) in source.iter().enumerate() {
        source_map.entry(k.as_str()).or_insert(i);
    }
    let mut entries: Vec<_> = styles
        .iter()
        .enumerate()
        .map(|(i, (k, v))| {
            let rank = if let Some((a, b)) = stage(k, &styles, text, &source_map) {
                (a, b * 10, i)
            } else if let Some(n) = source_map.get(k.as_str()) {
                (0, n * 10, i)
            } else if k.starts_with("margin") && source_map.contains_key("margin") {
                (
                    0,
                    source_map["margin"] * 10
                        + ["Top", "Right", "Bottom", "Left", "Block", "Inline"]
                            .iter()
                            .position(|s| k.ends_with(s))
                            .unwrap_or(0),
                    i,
                )
            } else {
                (1, 0, i)
            };
            (k.clone(), v.clone(), rank)
        })
        .collect();
    entries.sort_by_key(|e| e.2);
    entries.into_iter().map(|(k, v, _)| (k, v)).collect()
}
pub(crate) fn board(styles_: Styles) -> Styles {
    let mut first = Styles::new();
    let mut rest = styles_;
    for k in ["display", "overflow", "width", "height", "position"] {
        if let Some(v) = rest.shift_remove(k) {
            first.insert(k.into(), v);
        }
    }
    let source = rest.keys().cloned().collect::<Vec<_>>();
    first.extend(styles(rest, &source, false));
    first
}
pub(crate) fn keep(before: &Styles, after: Styles) -> Styles {
    let family = |k: &str| {
        if k.starts_with("padding") {
            Some("padding")
        } else if k.starts_with("margin") {
            Some("margin")
        } else if k.starts_with("border") && k.ends_with("Radius") {
            Some("radius")
        } else {
            None
        }
    };
    let mut entries: Vec<_> = after
        .into_iter()
        .enumerate()
        .map(|(i, (k, v))| {
            let at = before
                .keys()
                .position(|old| old == &k)
                .map(|n| n * 2)
                .or_else(|| {
                    family(&k).and_then(|f| {
                        before
                            .keys()
                            .position(|old| family(old) == Some(f))
                            .map(|n| n * 2 + 1)
                    })
                })
                .unwrap_or(before.len() * 2 + i + 2);
            (k, v, at)
        })
        .collect();
    entries.sort_by_key(|e| e.2);
    entries.into_iter().map(|(k, v, _)| (k, v)).collect()
}
