//! HTML5 import with shared, OS-independent parsing for native and WASM.
use crate::{
    css,
    document::{self, Ids},
    label, order, put, re, s, ss, svg, Styles,
};
use scraper::{ElementRef, Html, Selector};
use serde_json::{json, Value};
use std::collections::HashSet;

#[derive(Clone, Debug)]
pub(crate) struct Dom {
    pub tag: String,
    pub text: String,
    pub attrs: Vec<(String, String)>,
    pub children: Vec<Dom>,
    pub own: Styles,
    pub source: Vec<String>,
}
impl Dom {
    pub(crate) fn attr(&self, name: &str) -> Option<&str> {
        self.attrs
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.as_str())
    }
    pub(crate) fn text_content(&self) -> String {
        if self.tag == "#text" {
            return self.text.clone();
        }
        self.children.iter().map(Self::text_content).collect()
    }
}
struct Rule {
    selector: Selector,
    specificity: u32,
    declarations: Vec<css::Declaration>,
}
fn specificity(selector: &str) -> Result<u32, String> {
    let mut input = cssparser::ParserInput::new(selector);
    let mut parser = cssparser::Parser::new(&mut input);
    let list = selectors::parser::SelectorList::parse(
        &scraper::selector::Parser,
        &mut parser,
        selectors::parser::ParseRelative::No,
    )
    .map_err(|_| format!("Unsupported CSS selector: {selector}"))?;
    Ok(list
        .slice()
        .iter()
        .map(|s| s.specificity())
        .max()
        .unwrap_or(0))
}
fn rules(source: &str) -> Result<Vec<Rule>, String> {
    let mut out = vec![];
    let mut start = 0;
    let mut open = None;
    let mut depth = 0;
    let mut quote = None;
    let mut escaped = false;
    let mut comment = false;
    let b = source.as_bytes();
    let mut i = 0;
    while i < b.len() {
        let c = b[i] as char;
        if comment {
            if c == '*' && b.get(i + 1) == Some(&b'/') {
                comment = false;
                i += 2;
                continue;
            }
            i += 1;
            continue;
        }
        if escaped {
            escaped = false;
            i += 1;
            continue;
        }
        if c == '\\' {
            escaped = true;
            i += 1;
            continue;
        }
        if let Some(q) = quote {
            if c == q {
                quote = None;
            }
            i += 1;
            continue;
        }
        if c == '\'' || c == '"' {
            quote = Some(c);
            i += 1;
            continue;
        }
        if c == '/' && b.get(i + 1) == Some(&b'*') {
            comment = true;
            i += 2;
            continue;
        }
        if c == '{' {
            if depth == 0 {
                open = Some(i);
            }
            depth += 1;
        } else if c == '}' {
            if depth == 0 {
                return Err("Unbalanced stylesheet".into());
            }
            depth -= 1;
            if depth == 0 {
                let open = open.take().unwrap();
                let sel = re!(r"(?s)/\*.*?\*/").replace_all(&source[start..open], "");
                let sel = sel.trim();
                if sel.starts_with('@') {
                    return Err(format!(
                        "Stylesheet at-rule is not supported by the static importer: {}",
                        sel.split_whitespace().next().unwrap_or(sel)
                    ));
                }
                let declarations = css::declarations(&source[open + 1..i])?;
                for part in css::split(sel, Some(',')) {
                    if part.len() > 16_384
                        || part.chars().filter(|c| *c == '(' || *c == '[').count() > 128
                    {
                        return Err("CSS selector exceeds the import complexity limit".into());
                    }
                    let selector = Selector::parse(&part)
                        .map_err(|_| format!("Unsupported CSS selector: {part}"))?;
                    let specificity = specificity(&part)?;
                    out.push(Rule {
                        selector,
                        specificity,
                        declarations: declarations.clone(),
                    });
                }
                start = i + 1;
            }
        } else if c == ';' && depth == 0 && !source[start..i].trim().is_empty() {
            return Err("External CSS imports and statement at-rules are not supported".into());
        }
        i += 1;
    }
    if depth != 0 || quote.is_some() || comment {
        return Err("Unterminated stylesheet".into());
    }
    if !re!(r"(?s)/\*.*?\*/")
        .replace_all(&source[start..], "")
        .trim()
        .is_empty()
    {
        return Err("Invalid trailing stylesheet content".into());
    }
    Ok(out)
}
fn resolve_fallbacks(value: &str, tokens: &HashSet<String>) -> String {
    let mut out = String::new();
    let mut start = 0;
    let mut scan = 0;
    while let Some(pos) = value[scan..].find("var(") {
        let begin = scan + pos;
        let mut depth = 1;
        let mut end = begin + 4;
        let bytes = value.as_bytes();
        let mut quote = None;
        let mut escaped = false;
        while end < bytes.len() && depth > 0 {
            let c = bytes[end] as char;
            if escaped {
                escaped = false;
            } else if c == '\\' {
                escaped = true;
            } else if let Some(q) = quote {
                if c == q {
                    quote = None;
                }
            } else if c == '\'' || c == '"' {
                quote = Some(c);
            } else if c == '(' {
                depth += 1;
            } else if c == ')' {
                depth -= 1;
            }
            end += 1;
        }
        if depth != 0 {
            break;
        }
        let args = css::split(&value[begin + 4..end - 1], Some(','));
        out.push_str(&value[start..begin]);
        if args.len() >= 2 && !tokens.contains(args[0].trim()) {
            out.push_str(&resolve_fallbacks(&args[1..].join(", "), tokens));
        } else {
            out.push_str(&value[begin..end]);
        }
        start = end;
        scan = end;
    }
    out.push_str(&value[start..]);
    out
}
fn dom(
    el: ElementRef,
    rules: &[Rule],
    tokens: &HashSet<String>,
    warnings: &mut Vec<String>,
    depth: usize,
    count: &mut usize,
) -> Result<Dom, String> {
    *count += 1;
    if *count > 20_000 || depth > 120 {
        return Err("HTML exceeds 20,000 nodes or 120 levels of nesting".into());
    }
    let mut declarations = vec![];
    for (order, rule) in rules.iter().enumerate() {
        if rule.selector.matches(&el) {
            for d in &rule.declarations {
                declarations.push((d.important, rule.specificity, order, d.clone()));
            }
        }
    }
    if let Some(style) = el.attr("style") {
        for d in css::declarations(style)? {
            declarations.push((d.important, u32::MAX, usize::MAX, d));
        }
    }
    declarations
        .sort_by_key(|(important, specificity, order, _)| (*important, *specificity, *order));
    let mut own = Styles::new();
    let mut known = tokens.clone();
    let explicit_origin = declarations
        .iter()
        .any(|(_, _, _, d)| css::camel(&d.name) == "transformOrigin");
    let explicit_transform_parts = declarations
        .iter()
        .any(|(_, _, _, d)| ["rotate", "translate", "scale"].contains(&d.name.as_str()));
    for (_, _, _, d) in &declarations {
        if d.name.starts_with("--") {
            known.insert(d.name.clone());
        }
    }
    for (_, _, _, d) in declarations {
        if let Err(e) = css::assert_safe_value(&css::camel(&d.name), &d.value) {
            warnings.push(format!("{}: {e} (declaration removed)", el.value().name()));
            continue;
        }
        let value = resolve_fallbacks(&d.value, &known);
        let normalized = if d.name == "transform" && explicit_transform_parts {
            Ok([(String::from("transform"), json!(value))]
                .into_iter()
                .collect())
        } else {
            css::normalize(&json!({d.name.clone():value}))
        };
        match normalized {
            Ok(st) => {
                css::reset_shorthand(&mut own, &css::camel(&d.name));
                if d.name == "transform" && !explicit_transform_parts {
                    own.shift_remove("rotate");
                    own.shift_remove("translate");
                    if !explicit_origin {
                        own.shift_remove("transformOrigin");
                    }
                }
                for (k, v) in st {
                    // Rotation's default origin must not replace an explicit transform-origin.
                    if k == "transformOrigin" && explicit_origin && css::camel(&d.name) != k {
                        continue;
                    }
                    // Later shorthand declarations must override earlier expanded members.
                    if ["padding", "margin", "borderRadius"].contains(&k.as_str()) {
                        let prefix = if k == "borderRadius" { "border" } else { &k };
                        let old: Vec<_> = own
                            .keys()
                            .filter(|old| {
                                old.starts_with(prefix)
                                    && (k != "borderRadius" || old.ends_with("Radius"))
                            })
                            .cloned()
                            .collect();
                        for key in old {
                            own.shift_remove(&key);
                        }
                    }
                    own.shift_remove(&k);
                    own.insert(k, v);
                }
            }
            Err(e) => warnings.push(format!("{}: {e} (declaration removed)", el.value().name())),
        }
    }
    if !explicit_origin && own.contains_key("rotate") {
        own.shift_remove("transformOrigin");
        css::rotation_origin(&mut own);
    }
    let source = own.keys().cloned().collect();
    let text_resets: Styles = own
        .iter()
        .filter(|(k, _)| css::TEXT_PROPS.contains(&k.as_str()))
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect();
    css::finalize(&mut own);
    // Text resets must override an ancestor's baked typography during import.
    own.extend(text_resets);
    let attrs = el
        .value()
        .attrs
        .iter()
        .map(|(k, v)| {
            (
                if let Some(prefix) = &k.prefix {
                    format!("{}:{}", prefix, k.local)
                } else {
                    k.local.to_string()
                },
                v.to_string(),
            )
        })
        .collect();
    let mut children = vec![];
    for child in el.children() {
        if let Some(el) = ElementRef::wrap(child) {
            children.push(dom(el, rules, &known, warnings, depth + 1, count)?);
        } else if let Some(t) = child.value().as_text() {
            *count += 1;
            if *count > 20_000 {
                return Err("HTML exceeds 20,000 nodes".into());
            }
            children.push(Dom {
                tag: "#text".into(),
                text: t.to_string(),
                attrs: vec![],
                children: vec![],
                own: Styles::new(),
                source: vec![],
            });
        }
    }
    Ok(Dom {
        tag: el.value().name().to_ascii_lowercase(),
        text: String::new(),
        attrs,
        children,
        own,
        source,
    })
}
/// Import detached nodes, allocating IDs only after the entire import succeeds.
pub fn import_html(file: &mut Value, html: &str) -> Result<Vec<Value>, String> {
    import_html_with_svg_ids(file, html, false)
}
/// Migrate existing SVG markup without invalidating its fragment references.
pub fn import_html_preserving_svg_ids(file: &mut Value, html: &str) -> Result<Vec<Value>, String> {
    import_html_with_svg_ids(file, html, true)
}
fn import_html_with_svg_ids(
    file: &mut Value,
    html: &str,
    keep_svg_ids: bool,
) -> Result<Vec<Value>, String> {
    document::validate(file)?;
    let mut draft = file.clone();
    let (nodes, _) = import_into(
        &mut draft,
        html,
        &json!({"display":"flex","flexDirection":"column"})
            .as_object()
            .unwrap()
            .clone(),
        keep_svg_ids,
    )?;
    *file = draft;
    Ok(nodes)
}
pub(crate) fn import_into(
    file: &mut Value,
    html: &str,
    parent: &Styles,
    keep_svg_ids: bool,
) -> Result<(Vec<Value>, Vec<String>), String> {
    if html.len() > 5_000_000 {
        return Err("HTML must be a string under 5 MB".into());
    }
    let full = re!(r"(?i)<!doctype|<html(?:\s|>)|<body(?:\s|>)|<head(?:\s|>)").is_match(html);
    let parsed = if full {
        Html::parse_document(html)
    } else {
        Html::parse_fragment(html)
    };
    let mut rules_ = vec![];
    for el in parsed.select(&Selector::parse("style").unwrap()) {
        rules_.extend(rules(&el.text().collect::<String>())?);
    }
    let tokens: HashSet<String> = file
        .get("tokens")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .map(|t| s(t, "name").into())
        .collect();
    let mut warnings = vec![];
    if parsed
        .select(&Selector::parse("link[rel=stylesheet]").unwrap())
        .next()
        .is_some()
    {
        return Err("External stylesheets require fetching and inlining before import".into());
    }
    let root = if full {
        parsed
            .select(&Selector::parse("body").unwrap())
            .next()
            .unwrap_or(parsed.root_element())
    } else {
        parsed.root_element()
    };
    let mut count = 0;
    let mut roots = vec![];
    if full {
        let mut document = dom(
            parsed.root_element(),
            &rules_,
            &tokens,
            &mut warnings,
            0,
            &mut count,
        )?;
        if !document.own.is_empty() {
            roots.push(document);
        } else if let Some(i) = document.children.iter().position(|n| n.tag == "body") {
            let body = document.children.remove(i);
            if body.own.is_empty() {
                roots.extend(body.children);
            } else {
                roots.push(body);
            }
        }
    } else {
        for node in root.children() {
            if let Some(el) = ElementRef::wrap(node) {
                roots.push(dom(el, &rules_, &tokens, &mut warnings, 0, &mut count)?);
            } else if let Some(t) = node.value().as_text() {
                roots.push(Dom {
                    tag: "#text".into(),
                    text: t.to_string(),
                    attrs: vec![],
                    children: vec![],
                    own: Styles::new(),
                    source: vec![],
                });
            }
        }
    }
    let mut ctx = Context {
        ids: Ids::new(file),
        source: file,
        warnings,
        keep_svg_ids,
    };
    let mut nodes = vec![];
    for dom in roots {
        if let Some(n) = convert(&dom, &Styles::new(), parent, &mut ctx)? {
            nodes.push(n);
        }
    }
    if nodes.is_empty() {
        return Err("No supported elements found in the HTML".into());
    }
    let Context { ids, warnings, .. } = ctx;
    ids.save(file);
    Ok((nodes, warnings))
}
pub(crate) struct Context<'a> {
    pub ids: Ids,
    pub source: &'a Value,
    pub warnings: Vec<String>,
    pub keep_svg_ids: bool,
}
const INLINE: &[&str] = &[
    "span", "strong", "em", "b", "i", "a", "small", "code", "sup", "sub", "mark", "u", "s",
    "label", "abbr", "cite", "q", "time", "kbd", "var", "del", "ins",
];
const SKIP: &[&str] = &[
    "script", "style", "link", "meta", "iframe", "object", "embed", "template", "noscript", "head",
    "title", "base", "form", "video", "audio", "canvas",
];
fn collapse(text: &str) -> String {
    re!(r"[ \t\r\n\x0C]+").replace_all(text, " ").into_owned()
}
fn text_only(el: &Dom) -> bool {
    el.children.iter().all(|c| {
        c.tag == "#text" || c.tag == "br" || (INLINE.contains(&c.tag.as_str()) && text_only(c))
    })
}
fn flatten(el: &Dom, pre: bool) -> String {
    fn visit(el: &Dom, pre: bool, out: &mut String) {
        for c in &el.children {
            if c.tag == "#text" {
                out.push_str(&if pre {
                    c.text.clone()
                } else {
                    collapse(&c.text)
                });
            } else if c.tag == "br" {
                out.push('\n');
            } else if !SKIP.contains(&c.tag.as_str()) {
                visit(c, pre, out);
            }
        }
    }
    let mut out = String::new();
    visit(el, pre, &mut out);
    if pre {
        return out.strip_prefix('\n').unwrap_or(&out).into();
    }
    out.split('\n')
        .map(|line| {
            re!(r" +")
                .replace_all(line, " ")
                .trim_matches(' ')
                .to_owned()
        })
        .collect::<Vec<_>>()
        .join("\n")
        .trim_matches('\n')
        .into()
}
fn first_color(el: &Dom) -> Option<String> {
    for c in &el.children {
        if let Some(v) = c.own.get("color").and_then(Value::as_str) {
            return Some(v.into());
        }
        if let Some(v) = first_color(c) {
            return Some(v);
        }
    }
    None
}
fn styled_runs(el: &Dom) -> bool {
    el.children
        .iter()
        .any(|c| c.tag != "#text" && (!c.own.is_empty() || styled_runs(c)))
}
// Schema-7 text nodes each have one style. Styled inline runs are represented with
// ordinary inline Text layers, so content and span styling both remain editable.
fn rich_runs(
    el: &Dom,
    inherited: &Styles,
    parent: &Styles,
    ctx: &mut Context,
    out: &mut Vec<Value>,
    pre: bool,
) -> Result<(), String> {
    for child in &el.children {
        if child.tag == "#text" || child.tag == "br" {
            let text = if child.tag == "br" {
                "\n".into()
            } else if pre {
                child.text.clone()
            } else {
                collapse(&child.text)
            };
            if !text.is_empty() {
                let extra = json!({"display":"inline"}).as_object().unwrap().clone();
                out.push(text_node(ctx, &text, inherited, &extra, parent, None));
            }
        } else if INLINE.contains(&child.tag.as_str()) {
            if child
                .own
                .keys()
                .any(|k| !css::TEXT_PROPS.contains(&k.as_str()) && !k.starts_with("--"))
            {
                if let Some(n) = convert(child, inherited, parent, ctx)? {
                    out.push(n);
                }
            } else {
                let mut typography = inherited.clone();
                typography.extend(child.own.clone());
                rich_runs(
                    child,
                    &typography,
                    parent,
                    ctx,
                    out,
                    pre || ss(&typography, "whiteSpace").starts_with("pre"),
                )?;
            }
        }
    }
    Ok(())
}
fn text_node(
    ctx: &mut Context,
    text: &str,
    typography: &Styles,
    extra: &Styles,
    parent: &Styles,
    name: Option<&str>,
) -> Value {
    let mut st=json!({"color":"#000000","fontFamily":"system-ui, sans-serif","fontSize":"16px","fontWeight":"400"}).as_object().unwrap().clone();
    st.extend(typography.clone());
    st.extend(extra.clone());
    if !st.contains_key("lineHeight") {
        let line = css::default_line_height(ss(&st, "fontSize"));
        put(&mut st, "lineHeight", line);
    }
    if ["nowrap", "pre"].contains(&ss(&st, "whiteSpace")) {
        put(&mut st, "width", "max-content");
        put(
            &mut st,
            "whiteSpace",
            if ss(parent, "display").contains("flex")
                && !ss(parent, "flexDirection").contains("column")
            {
                "pre-wrap"
            } else {
                "pre"
            },
        );
    }
    if !st.contains_key("whiteSpace") {
        put(&mut st, "whiteSpace", "pre-wrap");
    }
    let justify = match ss(&st, "textAlign") {
        "center" => Some("center"),
        "right" | "end" => Some("end"),
        _ => None,
    };
    if let Some(j) = justify {
        if !st.contains_key("display") {
            put(&mut st, "display", "flex");
            put(&mut st, "flexWrap", "wrap");
            put(&mut st, "justifyContent", j);
        }
    }
    let flat = re!(r"\s*\n\s*").replace_all(text, " ");
    let name = name
        .map(str::to_owned)
        .unwrap_or_else(|| label(flat.trim(), 20));
    let mut n = json!({"id":ctx.ids.next(),"type":"text","name":name,"styles":st,"text":text,"children":[]});
    css::fix_shrink(&mut n, parent);
    n
}
fn empty(ctx: &mut Context, name: Option<&str>, st: Styles, parent: &Styles, named: bool) -> Value {
    let image = re!(r#"url\(\s*['"]?([^'")]+)"#)
        .captures(ss(&st, "backgroundImage"))
        .map(|c| image_name(&c[1]));
    let mut n = json!({"id":ctx.ids.next(),"type":if named{"frame"}else{"rectangle"},"name":name.map(str::to_owned).or(image.filter(|s|!s.is_empty())).unwrap_or("Rectangle".into()),"styles":st,"children":[]});
    css::fix_shrink(&mut n, parent);
    n
}
fn convert(
    el: &Dom,
    inherited: &Styles,
    parent: &Styles,
    ctx: &mut Context,
) -> Result<Option<Value>, String> {
    let mut n = match convert_node(el, inherited, parent, ctx)? {
        Some(n) => n,
        None => return Ok(None),
    };
    if s(&n, "type") != "svg-element" {
        n["styles"] = json!(order::styles(
            document::styles(&n),
            &el.source,
            s(&n, "type") == "text"
        ));
    }
    if el
        .attr("layer-name")
        .or(el.attr("data-name"))
        .is_some_and(|name| !name.is_empty())
    {
        n["customName"] = json!(true);
    }
    Ok(Some(n))
}
fn convert_node(
    el: &Dom,
    inherited: &Styles,
    parent: &Styles,
    ctx: &mut Context,
) -> Result<Option<Value>, String> {
    let tag = el.tag.as_str();
    if tag == "#text" {
        let text = if ss(inherited, "whiteSpace").starts_with("pre") {
            el.text.clone()
        } else {
            collapse(&el.text).trim_matches(' ').into()
        };
        return Ok((!text.trim_matches(' ').is_empty()).then(|| {
            text_node(
                ctx,
                &text,
                inherited,
                &json!({"display":"inline-block"})
                    .as_object()
                    .unwrap()
                    .clone(),
                parent,
                None,
            )
        }));
    }
    if SKIP.contains(&tag) {
        if tag != "style" {
            ctx.warnings
                .push(format!("<{tag}> is not supported and was removed"));
        }
        return Ok(None);
    }
    if tag == "x-sheet-clone" {
        let id = el.attr("node-id").unwrap_or("");
        let Some(source) = document::find(ctx.source, id) else {
            ctx.warnings
                .push(format!("x-sheet-clone: node {id} not found"));
            return Ok(None);
        };
        let mut copy = source.clone();
        fn reid(n: &mut Value, ctx: &mut Context) {
            n["id"] = json!(ctx.ids.next());
            if let Some(c) = n.get_mut("children").and_then(Value::as_array_mut) {
                for n in c {
                    reid(n, ctx);
                }
            }
        }
        reid(&mut copy, ctx);
        svg::remap_subtree(&mut copy);
        copy.as_object_mut().unwrap().shift_remove("artboard");
        if s(&copy, "type") == "artboard" {
            copy["type"] = json!("frame");
        }
        let mut st = document::styles(&copy);
        st.extend(el.own.clone());
        copy["styles"] = json!(st);
        if let Some(name) = el.attr("layer-name") {
            copy["name"] = json!(name);
            copy["customName"] = json!(true);
        }
        return Ok(Some(copy));
    }
    let name = el
        .attr("layer-name")
        .or(el.attr("data-name"))
        .or(if tag == "button" {
            Some("Button")
        } else {
            None
        });
    let mut text = inherited.clone();
    text.extend(
        el.own
            .iter()
            .filter(|(k, _)| css::inherited_text(k))
            .map(|(k, v)| (k.clone(), v.clone())),
    );
    if tag == "pre" && !text.contains_key("whiteSpace") {
        put(&mut text, "whiteSpace", "pre");
    }
    let mut box_st: Styles = el
        .own
        .iter()
        .filter(|(k, _)| !css::TEXT_PROPS.contains(&k.as_str()))
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect();
    let decoration: Styles = el
        .own
        .iter()
        .filter(|(k, _)| css::TEXT_PROPS.contains(&k.as_str()) && !css::inherited_text(k))
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect();
    css::placement(&mut box_st);
    if tag == "svg" {
        for (key, value) in &text {
            box_st.insert(key.clone(), value.clone());
        }
        return Ok(Some(svg::import(el, ctx, box_st, name, parent)?));
    }
    if tag == "img" {
        return image_node(el, ctx, box_st, name, parent);
    }
    if ["input", "textarea", "select"].contains(&tag) {
        return Ok(form_node(el, ctx, box_st, &text, name, parent));
    }
    if tag == "br" {
        return Ok(None);
    }
    if tag == "hr" {
        let mut st = json!({"height":"1px","backgroundColor":"#E5E5E5"})
            .as_object()
            .unwrap()
            .clone();
        st.extend(box_st);
        return Ok(Some(empty(
            ctx,
            name.or(Some("Divider")),
            st,
            parent,
            false,
        )));
    }
    let kids: Vec<_> = el
        .children
        .iter()
        .filter(|c| c.tag != "#text" || !c.text.trim().is_empty() || c.text.contains('\u{a0}'))
        .collect();
    let elements = el.children.iter().filter(|c| c.tag != "#text").count();
    let layout =
        re!(r"^(?:inline-)?(?:flex|grid)$").is_match(ss(&box_st, "display")) && elements > 0;
    let own_text = el
        .children
        .iter()
        .any(|c| c.tag == "#text" && !c.text.trim().is_empty());
    if !layout && text_only(el) && (own_text || elements != 1) {
        let pre = tag == "pre" || ss(&text, "whiteSpace").starts_with("pre");
        let flat = flatten(el, pre);
        if flat.is_empty() || (!pre && flat.trim_matches(' ').is_empty()) {
            return Ok(Some(empty(
                ctx,
                name,
                box_st,
                parent,
                el.attr("layer-name").is_some(),
            )));
        }
        if styled_runs(el) {
            let mut frame = json!({"id":ctx.ids.next(),"type":"frame","name":name.unwrap_or("Frame"),"styles":box_st,"children":[]});
            css::fix_shrink(&mut frame, parent);
            let mut typography = text.clone();
            typography.extend(decoration);
            let mut runs = vec![];
            rich_runs(el, &typography, &box_st, ctx, &mut runs, pre)?;
            if !pre {
                if let Some(first) = runs.first_mut() {
                    if let Some(t) = first["text"].as_str() {
                        first["text"] = json!(t.trim_start_matches(' '));
                    }
                }
                if let Some(last) = runs.last_mut() {
                    if let Some(t) = last["text"].as_str() {
                        last["text"] = json!(t.trim_end_matches(' '));
                    }
                }
            }
            frame["children"] = json!(runs);
            return Ok(Some(frame));
        }
        if !el.own.contains_key("color") {
            if let Some(c) = first_color(el) {
                put(&mut text, "color", c);
            }
        }
        let has_box = box_st.keys().any(|k| {
            re!(r"^(?:padding|background|border|boxShadow|outline|backdropFilter|overflow)")
                .is_match(k)
        }) || (ss(&text, "whiteSpace") == "nowrap"
            && box_st.contains_key("width")
            && ss(&box_st, "width") != "max-content");
        if !has_box {
            let mut extra = box_st;
            extra.extend(decoration);
            let mut n = text_node(ctx, &flat, &text, &extra, parent, name);
            if INLINE.contains(&tag) && tag != "label" && s(&n["styles"], "display").is_empty() {
                n["styles"]["display"] = json!("inline-block");
            }
            return Ok(Some(n));
        }
        let mut frame = json!({"id":ctx.ids.next(),"type":"frame","name":name.unwrap_or("Frame"),"styles":box_st,"children":[]});
        css::fix_shrink(&mut frame, parent);
        let mut extra = decoration;
        let display = ss(&box_st, "display");
        if display.starts_with("inline") {
            put(&mut extra, "display", "inline-block");
        } else if display.contains("flex") {
            put(&mut extra, "display", "flex");
        }
        let mut child = text_node(ctx, &flat, &text, &extra, &box_st, None);
        child["styles"] = json!(order::styles(document::styles(&child), &el.source, true));
        if let Some(j) = match s(&child["styles"], "textAlign") {
            "center" => Some("center"),
            "right" | "end" => Some("end"),
            _ => None,
        } {
            frame["styles"]["justifyItems"] = json!(j);
        }
        frame["children"] = json!([child]);
        return Ok(Some(frame));
    }
    if kids.is_empty() {
        return Ok(Some(empty(
            ctx,
            name,
            box_st,
            parent,
            el.attr("layer-name").is_some(),
        )));
    }
    let mut frame = json!({"id":ctx.ids.next(),"type":"frame","name":name.unwrap_or("Frame"),"styles":box_st,"children":[]});
    css::fix_shrink(&mut frame, parent);
    let mut nodes = vec![];
    for kid in kids {
        if let Some(n) = convert(kid, &text, &box_st, ctx)? {
            nodes.push(n);
        }
    }
    let absolute = nodes
        .iter()
        .any(|n| s(&n["styles"], "position") == "absolute");
    nodes.sort_by_key(|n| s(&n["styles"], "position") == "absolute");
    if absolute && s(&frame["styles"], "position").is_empty() {
        frame["styles"]["position"] = json!("relative");
    }
    frame["children"] = json!(nodes);
    Ok(Some(frame))
}
fn image_name(src: &str) -> String {
    if src.starts_with("data:") || src.is_empty() {
        return String::new();
    }
    let base = src
        .split(['?', '#'])
        .next()
        .unwrap_or("")
        .rsplit('/')
        .find(|p| !p.is_empty())
        .unwrap_or("");
    let file = percent_encoding::percent_decode_str(base).decode_utf8_lossy();
    let base = re!(r"(?i)\.[a-z0-9]{2,5}$").replace(&file, "");
    if re!(r"(?i)^\d+$|^(?:photo-)?[\da-f]{8,}(?:-[\da-f]+)*$|^[\w-]{20,}$").is_match(&base) {
        "Image".into()
    } else {
        base.into_owned()
    }
}
fn image_node(
    el: &Dom,
    ctx: &mut Context,
    mut st: Styles,
    name: Option<&str>,
    parent: &Styles,
) -> Result<Option<Value>, String> {
    let src = el.attr("src").unwrap_or("");
    if !css::safe_image_url(src) {
        ctx.warnings
            .push("<img> skipped: src must be an HTTP(S), local asset or data:image URL".into());
        return Ok(None);
    }
    let fit = st
        .shift_remove("objectFit")
        .and_then(|v| v.as_str().map(str::to_owned));
    let position = st
        .shift_remove("objectPosition")
        .and_then(|v| v.as_str().map(str::to_owned));
    let escaped = src.replace('\\', "\\\\").replace('"', "\\\"");
    let url = if src
        .chars()
        .any(|c| c.is_whitespace() || ['\'', '"', '(', ')', '\\'].contains(&c))
    {
        format!("url(\"{escaped}\")")
    } else {
        format!("url({src})")
    };
    css::assert_safe_value("backgroundImage", &url)?;
    put(&mut st, "backgroundImage", url);
    put(
        &mut st,
        "backgroundSize",
        match fit.as_deref() {
            Some("cover") => "cover",
            Some("contain") => "contain",
            _ => "100% 100%",
        },
    );
    put(
        &mut st,
        "backgroundPosition",
        position.unwrap_or("50%".into()),
    );
    if fit.as_deref() != Some("cover") {
        put(&mut st, "backgroundRepeat", "no-repeat");
    }
    for k in ["width", "height"] {
        if !st.contains_key(k) {
            if let Some(v) = el.attr(k) {
                if v.parse::<f64>().is_ok() {
                    put(&mut st, k, format!("{v}px"));
                }
            }
        }
    }
    let label = name
        .map(str::to_owned)
        .or_else(|| {
            el.attr("alt")
                .filter(|v| !v.trim().is_empty())
                .map(|v| v.trim().into())
        })
        .unwrap_or_else(|| {
            let n = image_name(src);
            if n.is_empty() {
                "Rectangle".into()
            } else {
                n
            }
        });
    let mut n = json!({"id":ctx.ids.next(),"type":"rectangle","name":label,"alt":el.attr("alt").unwrap_or(""),"styles":st,"children":[]});
    css::fix_shrink(&mut n, parent);
    Ok(Some(n))
}
fn form_node(
    el: &Dom,
    ctx: &mut Context,
    box_st: Styles,
    text: &Styles,
    name: Option<&str>,
    parent: &Styles,
) -> Option<Value> {
    let tag = el.tag.as_str();
    let typ = el.attr("type").unwrap_or("text").to_ascii_lowercase();
    if tag == "input"
        && [
            "hidden", "range", "file", "color", "image", "submit", "reset", "button",
        ]
        .contains(&typ.as_str())
    {
        ctx.warnings.push(format!(
            "input type={typ} is not represented in the static document"
        ));
        return None;
    }
    if tag == "input" && ["checkbox", "radio"].contains(&typ.as_str()) {
        let checked = el.attr("checked").is_some();
        let radio = typ == "radio";
        let mut st=json!({"width":"13px","height":"13px","display":"inline-flex","alignItems":"center","justifyContent":"center","marginTop":"3px","marginRight":"3px","marginLeft":if radio{"5px"}else{"4px"},"borderRadius":if radio{"calc(infinity * 1px)"}else{"2px"},"flexShrink":"0","backgroundColor":if checked{"#007AFF"}else{"#FFFFFF"},"borderWidth":"1px","borderStyle":"solid","borderColor":if checked{"#007AFF"}else{"#C7C7C7"}}).as_object().unwrap().clone();
        if !radio {
            put(&mut st, "marginBottom", "3px");
        }
        st.extend(box_st);
        let mut kids = vec![];
        if checked {
            let styles = if radio {
                json!({"width":"7px","height":"7px","borderRadius":"calc(infinity * 1px)","flexShrink":"0","backgroundColor":"#007AFF","outline":"2px solid #FFFFFF"})
            } else {
                json!({"width":"5px","height":"9px","marginBottom":"2px","rotate":"45deg","flexShrink":"0","borderBottomWidth":"2px","borderBottomStyle":"solid","borderBottomColor":"#FFFFFF","borderRightWidth":"2px","borderRightStyle":"solid","borderRightColor":"#FFFFFF","transformOrigin":"50% 50%"})
            };
            kids.push(json!({"id":ctx.ids.next(),"type":"rectangle","name":"Rectangle","styles":styles,"children":[]}));
        }
        return Some(
            json!({"id":ctx.ids.next(),"type":if checked{"frame"}else{"rectangle"},"name":name.unwrap_or("Input"),"styles":st,"children":kids}),
        );
    }
    fn options<'a>(el: &'a Dom, out: &mut Vec<&'a Dom>) {
        for c in &el.children {
            if c.tag == "option" {
                out.push(c);
            } else {
                options(c, out);
            }
        }
    }
    let value = if tag == "select" {
        let mut opts = vec![];
        options(el, &mut opts);
        opts.iter()
            .find(|o| o.attr("selected").is_some())
            .or(opts.first())
            .map(|o| o.text_content().trim().to_owned())
            .unwrap_or_default()
    } else if tag == "textarea" {
        el.text_content()
    } else {
        el.attr("value").unwrap_or("").into()
    };
    let placeholder = value.is_empty() && el.attr("placeholder").is_some();
    let line = if placeholder {
        el.attr("placeholder").unwrap().to_owned()
    } else {
        value
    };
    let mut st = Styles::new();
    if tag != "textarea" {
        put(&mut st, "display", "flex");
        put(&mut st, "alignItems", "center");
    }
    st.extend(box_st);
    let id = ctx.ids.next();
    let mut inner_st = json!({"height":"fit-content","width":"100%","overflow":"clip"})
        .as_object()
        .unwrap()
        .clone();
    if placeholder {
        put(&mut inner_st, "opacity", "0.5");
    }
    let inner_id = ctx.ids.next();
    let mut kids = vec![];
    if !line.is_empty() {
        let extra=json!({"display":"-webkit-box","WebkitBoxOrient":"vertical","WebkitLineClamp":"1","overflow":"clip"}).as_object().unwrap().clone();
        kids.push(text_node(ctx, &line, text, &extra, &inner_st, None));
    }
    let inner =
        json!({"id":inner_id,"type":"frame","name":"Frame","styles":inner_st,"children":kids});
    let mut n = json!({"id":id,"type":"frame","name":name.unwrap_or(match tag{"textarea"=>"Text Area","select"=>"Select",_=>"Input"}),"styles":st,"children":[inner]});
    css::fix_shrink(&mut n, parent);
    Some(n)
}
