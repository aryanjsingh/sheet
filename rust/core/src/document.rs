use crate::{css, html, label, number, order, parse_number, put, re, s, ss, string, svg, Styles};
use chrono::{SecondsFormat, Utc};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};

pub const MUTATIONS: &[&str] = &[
    "add_fonts",
    "create_page",
    "rename_pages",
    "delete_page",
    "set_page_background",
    "create_artboard",
    "write_html",
    "update_styles",
    "remove_styles",
    "set_text_content",
    "rename_nodes",
    "delete_nodes",
    "duplicate_nodes",
    "move_nodes",
    "create_tokens",
    "set_tokens",
    "add_comment",
    "reply_comment",
    "set_comment_thread_status",
    "set_node_flags",
    "group_nodes",
    "ungroup_nodes",
    "rename_file",
    "set_exports",
    "replace_color",
    "import_tree",
];
fn now() -> String {
    Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)
}
pub fn new_file(name: &str) -> Value {
    let time = now();
    json!({"id":uuid::Uuid::new_v4().simple().to_string().to_uppercase(),"schema":7,"name":name,"pages":[{"id":"p-1-0","name":"Page 1","background":"#1E1E1E","children":[]}],"tokens":[],"comments":[],"selection":[],"working":[],"revision":0,"nextId":1,"createdAt":time,"updatedAt":time,"activePageId":"p-1-0"})
}
pub(crate) fn array<'a>(v: &'a Value, key: &str) -> Result<&'a Vec<Value>, String> {
    v.get(key)
        .and_then(Value::as_array)
        .ok_or_else(|| format!("{key} must be an array"))
}
pub(crate) fn required<'a>(v: &'a Value, key: &str) -> Result<&'a str, String> {
    v.get(key)
        .and_then(Value::as_str)
        .ok_or_else(|| format!("{key} must be a string"))
}
pub(crate) fn children(v: &Value) -> &[Value] {
    v.get("children")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[])
}
fn children_mut(v: &mut Value) -> Result<&mut Vec<Value>, String> {
    let m = v.as_object_mut().ok_or("Container must be an object")?;
    m.entry("children")
        .or_insert(json!([]))
        .as_array_mut()
        .ok_or("children must be an array".into())
}
fn collection_mut<'a>(v: &'a mut Value, key: &str) -> Result<&'a mut Vec<Value>, String> {
    let m = v.as_object_mut().ok_or("Document must be an object")?;
    m.entry(key)
        .or_insert(json!([]))
        .as_array_mut()
        .ok_or_else(|| format!("{key} must be an array"))
}
pub(crate) fn styles(v: &Value) -> Styles {
    v.get("styles")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default()
}
fn styles_mut(v: &mut Value) -> Result<&mut Styles, String> {
    let m = v.as_object_mut().ok_or("Node must be an object")?;
    m.entry("styles")
        .or_insert(json!({}))
        .as_object_mut()
        .ok_or("styles must be an object".into())
}
pub fn walk(file: &Value) -> Vec<&Value> {
    let mut out = vec![];
    let mut pending: Vec<_> = file
        .get("pages")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .rev()
        .flat_map(|p| children(p).iter().rev())
        .collect();
    while let Some(n) = pending.pop() {
        out.push(n);
        pending.extend(children(n).iter().rev());
    }
    out
}
pub fn find<'a>(file: &'a Value, id: &str) -> Option<&'a Value> {
    walk(file).into_iter().find(|n| s(n, "id") == id)
}
pub fn page<'a>(file: &'a Value, id: Option<&str>) -> Option<&'a Value> {
    let id = id.unwrap_or_else(|| s(file, "activePageId"));
    file.get("pages")?
        .as_array()?
        .iter()
        .find(|p| s(p, "id") == id)
}
pub fn summary(file: &Value) -> Value {
    let pages = file
        .get("pages")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    let active = page(file, None);
    let visible = |p: &&Value| {
        children(p)
            .iter()
            .any(|n| n.get("hidden") != Some(&Value::Bool(true)))
    };
    let preview = active
        .filter(visible)
        .or_else(|| pages.iter().find(|p| visible(p)))
        .or(active)
        .or(pages.first());
    json!({"id":file["id"],"name":file["name"],"updatedAt":file["updatedAt"],"createdAt":file.get("createdAt").unwrap_or(&file["updatedAt"]),"pageCount":pages.len(),"activePageId":file["activePageId"],"revision":file["revision"],"preview":preview.map(|p|json!({"id":p["id"],"background":p["background"]}))})
}
pub fn component(node: &Value) -> &'static str {
    match s(node, "type") {
        "rectangle" => "Rectangle",
        "text" => "Text",
        "svg" => "SVG",
        "svg-element" => "SVGVisualElement",
        _ => "Frame",
    }
}
type Path = Vec<usize>;
fn node_path(file: &Value, id: &str) -> Option<Path> {
    let mut pending = vec![];
    for (i, p) in file.get("pages")?.as_array()?.iter().enumerate().rev() {
        for (j, c) in children(p).iter().enumerate().rev() {
            pending.push((c, vec![i, j]));
        }
    }
    while let Some((n, p)) = pending.pop() {
        if s(n, "id") == id {
            return Some(p);
        }
        for (i, c) in children(n).iter().enumerate().rev() {
            let mut q = p.clone();
            q.push(i);
            pending.push((c, q));
        }
    }
    None
}
fn locate(file: &Value, id: &str) -> Result<Path, String> {
    node_path(file, id).ok_or_else(|| {
        format!("Node not found: {id}. Use get_basic_info or get_tree_summary to read current ids.")
    })
}
fn at<'a>(file: &'a Value, path: &[usize]) -> &'a Value {
    let mut n = &file["pages"][path[0]];
    for i in &path[1..] {
        n = &n["children"][*i];
    }
    n
}
fn at_mut<'a>(file: &'a mut Value, path: &[usize]) -> &'a mut Value {
    let mut n = &mut file["pages"][path[0]];
    for i in &path[1..] {
        n = &mut n["children"][*i];
    }
    n
}
fn page_path(file: &Value, id: Option<&str>) -> Result<Path, String> {
    let id = id.unwrap_or_else(|| s(file, "activePageId"));
    let i = array(file, "pages")?
        .iter()
        .position(|p| s(p, "id") == id)
        .ok_or_else(|| format!("Page not found: {id}"))?;
    Ok(vec![i])
}
fn container(file: &Value, id: &str, svg_ok: bool) -> Result<Path, String> {
    if id == "root" {
        return page_path(file, None);
    }
    if let Some(id) = id.strip_prefix("root_node_") {
        return page_path(file, Some(id));
    }
    if let Ok(p) = page_path(file, Some(id)) {
        return Ok(p);
    }
    let p = locate(file, id)?;
    let n = at(file, &p);
    match s(n, "type") {
        "text" => Err("Text layers cannot contain other layers".into()),
        "rectangle" => Err(format!(
            "Node \"{}\" (Rectangle) cannot have children",
            s(n, "name")
        )),
        "svg" | "svg-element" if !svg_ok => Err("SVG layers cannot contain HTML layers".into()),
        "svg-element" if !svg::is_group(s(n, "tag")) => {
            Err("Only SVG groups can contain SVG elements".into())
        }
        _ => Ok(p),
    }
}
fn container_id(file: &Value, path: &[usize]) -> String {
    let id = s(at(file, path), "id");
    if path.len() == 1 {
        format!("root_node_{id}")
    } else {
        id.into()
    }
}
fn remove(file: &mut Value, id: &str) -> Result<Value, String> {
    let p = locate(file, id)?;
    let i = *p.last().unwrap();
    Ok(children_mut(at_mut(file, &p[..p.len() - 1]))?.remove(i))
}
fn id_list(v: &Value, key: &str) -> Result<Vec<String>, String> {
    array(v, key)?
        .iter()
        .map(|id| {
            id.as_str()
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
                .ok_or_else(|| format!("{key} must contain nonempty string IDs"))
        })
        .collect()
}
pub(crate) fn validate(file: &Value) -> Result<(), String> {
    if !file.is_object() {
        return Err("Document must be an object".into());
    }
    if array(file, "pages")?.is_empty() {
        return Err("A file needs at least one page".into());
    }
    let mut ids = HashSet::new();
    let mut pending = vec![];
    for p in array(file, "pages")? {
        pending.push((p, 0));
    }
    let mut count = 0;
    while let Some((n, depth)) = pending.pop() {
        count += 1;
        if count > 200_000 || depth > 256 {
            return Err("Document exceeds 200,000 nodes or 256 levels".into());
        }
        let id = required(n, "id")?;
        if id.is_empty() || !ids.insert(id) {
            return Err(format!("Duplicate or empty document ID: {id}"));
        }
        if let Some(c) = n.get("children") {
            if !c.is_array() {
                return Err("children must be an array".into());
            }
        }
        if let Some(st) = n.get("styles") {
            if !st.is_object() {
                return Err("styles must be an object".into());
            }
        }
        pending.extend(children(n).iter().map(|n| (n, depth + 1)));
    }
    for k in ["tokens", "comments", "selection", "working", "fonts"] {
        if file.get(k).is_some_and(|v| !v.is_array()) {
            return Err(format!("{k} must be an array"));
        }
    }
    Ok(())
}
/// Compatible legacy IDs, skipping any IDs already present in synced/older files.
pub(crate) struct Ids {
    next: u64,
    used: HashSet<String>,
}
impl Ids {
    pub(crate) fn new(file: &Value) -> Self {
        let mut used: HashSet<String> = walk(file).iter().map(|n| s(n, "id").into()).collect();
        if let Some(pages) = file.get("pages").and_then(Value::as_array) {
            used.extend(pages.iter().map(|p| s(p, "id").into()));
        }
        Self {
            next: file
                .get("nextId")
                .and_then(Value::as_u64)
                .unwrap_or(1)
                .max(1),
            used,
        }
    }
    pub(crate) fn next(&mut self) -> String {
        loop {
            let id = if self.next == u64::MAX {
                uuid::Uuid::new_v4().simple().to_string().to_uppercase()
            } else {
                let mut n = self.next;
                let mut digits = vec![];
                while n > 0 {
                    digits.push(b"0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ"[(n % 36) as usize] as char);
                    n /= 36;
                }
                self.next += 1;
                format!("{}-0", digits.into_iter().rev().collect::<String>())
            };
            if self.used.insert(id.clone()) {
                return id;
            }
        }
    }
    pub(crate) fn page_id(&mut self) -> String {
        loop {
            let id = format!("p-{}", self.next());
            if self.used.insert(id.clone()) {
                return id;
            }
        }
    }
    pub(crate) fn save(&self, file: &mut Value) {
        file["nextId"] = json!(self.next);
    }
}
fn reid(node: &mut Value, ids: &mut Ids, map: &mut Styles) {
    let old = s(node, "id").to_owned();
    let id = ids.next();
    map.insert(old, json!(id));
    node["id"] = json!(id);
    if let Some(c) = node.get_mut("children").and_then(Value::as_array_mut) {
        for n in c {
            reid(n, ids, map);
        }
    }
}
pub fn placement(file: &Value, node: &Value) -> Value {
    fn position(file: &Value, p: &[usize]) -> Option<(f64, f64, f64, f64)> {
        let n = at(file, p);
        let st = styles(n);
        if s(n, "type") == "artboard" {
            let x = parse_number(ss(&st, "left")).unwrap_or(0.0);
            let y = parse_number(ss(&st, "top")).unwrap_or(0.0);
            return Some((x, y, x, y));
        }
        if p.len() < 2
            || ss(&st, "position") != "absolute"
            || !ss(&st, "left").ends_with("px")
            || !ss(&st, "top").ends_with("px")
        {
            return None;
        }
        let x = parse_number(ss(&st, "left"))?;
        let y = parse_number(ss(&st, "top"))?;
        let (px, py, _, _) = position(file, &p[..p.len() - 1])?;
        Some((px + x, py + y, x, y))
    }
    match node_path(file, s(node, "id")).and_then(|p| position(file, &p)) {
        Some((wx, wy, x, y)) => json!({"worldX":wx,"worldY":wy,"x":x,"y":y}),
        None => json!({"worldX":null,"worldY":null,"x":null,"y":null}),
    }
}
fn created(file: &Value, nodes: &[Value]) -> Vec<Value> {
    let mut out = vec![];
    let mut stack: Vec<_> = nodes.iter().rev().collect();
    while let Some(n) = stack.pop() {
        let mut x = json!({"id":n["id"],"name":n["name"],"component":component(n)});
        x.as_object_mut()
            .unwrap()
            .extend(placement(file, n).as_object().unwrap().clone());
        out.push(x);
        stack.extend(children(n).iter().rev());
    }
    out
}
fn default_position(page: &Value, width: f64) -> (f64, f64) {
    if children(page).is_empty() {
        return ((-width / 2.0 + 0.5).floor(), -450.0);
    }
    let right = children(page)
        .iter()
        .map(|n| {
            parse_number(s(&n["styles"], "left")).unwrap_or(0.0)
                + parse_number(s(&n["styles"], "width")).unwrap_or(0.0)
        })
        .fold(f64::NEG_INFINITY, f64::max);
    let top = children(page)
        .iter()
        .map(|n| parse_number(s(&n["styles"], "top")).unwrap_or(0.0))
        .fold(f64::INFINITY, f64::min);
    ((right + 80.5).floor(), (top + 0.5).floor())
}
fn clean_selection(file: &mut Value) {
    let ids: HashSet<_> = walk(file).iter().map(|n| s(n, "id").to_owned()).collect();
    for key in ["selection", "working"] {
        if let Some(a) = file.get_mut(key).and_then(Value::as_array_mut) {
            a.retain(|v| v.as_str().is_some_and(|id| ids.contains(id)));
        }
    }
}
/// Atomic even for sequential bulk operations: errors leave every field and ID counter intact.
/// Revisions, file timestamps and history belong to the service, not this function.
pub fn apply(file: &mut Value, op: &str, args: &Value) -> Result<Value, String> {
    validate(file)?;
    if !args.is_object() {
        return Err("Operation arguments must be an object".into());
    }
    let mut draft = file.clone();
    let result = mutate(&mut draft, op, args)?;
    validate(&draft)?;
    *file = draft;
    Ok(result)
}
/// `apply` for a caller that owns a copy and discards it on error: no second copy, and the
/// result is still validated. On error `draft` may be partly changed.
pub fn apply_to_draft(draft: &mut Value, op: &str, args: &Value) -> Result<Value, String> {
    let result = mutate(draft, op, args)?;
    validate(draft)?;
    Ok(result)
}
fn mutate(file: &mut Value, op: &str, a: &Value) -> Result<Value, String> {
    if !a.is_object() {
        return Err("Operation arguments must be an object".into());
    }
    match op {
        "batch" => {
            let mut results = vec![];
            for item in array(a, "operations")? {
                results.push(mutate(
                    file,
                    required(item, "op")?,
                    item.get("args").unwrap_or(&json!({})),
                )?);
            }
            Ok(json!({"results":results}))
        }
        "create_page" => {
            let mut ids = Ids::new(file);
            let id = ids.page_id();
            ids.save(file);
            let n = array(file, "pages")?.len() + 1;
            let name = a
                .get("name")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
                .unwrap_or_else(|| format!("Page {n}"));
            collection_mut(file, "pages")?
                .push(json!({"id":id,"name":name,"background":"#1E1E1E","children":[]}));
            Ok(json!({"pageId":id,"name":name}))
        }
        "rename_pages" => {
            let mut updates = vec![];
            for u in array(a, "updates")? {
                let id = required(u, "pageId")?;
                let name = required(u, "name")?;
                let p = page_path(file, Some(id))?;
                at_mut(file, &p)["name"] = json!(name);
                updates.push(json!({"pageId":id,"name":name}));
            }
            Ok(json!({"updates":updates}))
        }
        "delete_page" => {
            if array(file, "pages")?.len() == 1 {
                return Err("A file needs at least one page".into());
            }
            let p = page_path(file, Some(required(a, "pageId")?))?;
            collection_mut(file, "pages")?.remove(p[0]);
            if page(file, None).is_none() {
                file["activePageId"] = file["pages"][0]["id"].clone();
            }
            clean_selection(file);
            Ok(json!({}))
        }
        "set_page_background" => {
            let p = page_path(file, a.get("pageId").and_then(Value::as_str))?;
            let b = required(a, "background")?;
            css::assert_safe_value("background", b)?;
            at_mut(file, &p)["background"] = json!(b);
            Ok(json!({}))
        }
        "create_artboard" => {
            let p = page_path(file, a.get("pageId").and_then(Value::as_str))?;
            let mut input = json!({"display":"flex","overflow":"clip"});
            if let Some(st) = a.get("styles") {
                input
                    .as_object_mut()
                    .unwrap()
                    .extend(st.as_object().ok_or("styles must be an object")?.clone());
            }
            let mut st = css::normalize(&input)?;
            let direction = st.contains_key("flexDirection");
            css::finalize(&mut st);
            if !direction {
                put(&mut st, "flexDirection", "column");
            }
            st = order::board(st);
            if !re!(r"^\d+px$").is_match(ss(&st, "width"))
                || !(re!(r"^\d+px$").is_match(ss(&st, "height"))
                    || ss(&st, "height") == "fit-content")
            {
                return Err("Artboards need whole-pixel width and height, e.g. {\"width\":\"1440px\",\"height\":\"900px\"}".into());
            }
            let width = parse_number(ss(&st, "width")).ok_or("Invalid artboard width")?;
            let height = parse_number(ss(&st, "height"));
            let (left, top) = default_position(at(file, &p), width);
            if !st.contains_key("left") {
                put(&mut st, "left", format!("{}px", number(left)));
            }
            if !st.contains_key("top") {
                put(&mut st, "top", format!("{}px", number(top)));
            }
            let mut ids = Ids::new(file);
            let id = ids.next();
            ids.save(file);
            let name = a
                .get("name")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .unwrap_or("Artboard");
            let result = json!({"id":id,"name":name,"worldX":parse_number(ss(&st,"left")),"worldY":parse_number(ss(&st,"top")),"width":width,"height":height});
            children_mut(at_mut(file, &p))?
                .push(json!({"id":id,"type":"artboard","name":name,"styles":st,"children":[]}));
            Ok(result)
        }
        "write_html" => {
            let target = required(a, "targetNodeId")?;
            let mode = a
                .get("mode")
                .and_then(Value::as_str)
                .unwrap_or("insert-children");
            if !["insert-children", "replace"].contains(&mode) {
                return Err(format!("Unsupported write_html mode: {mode}"));
            }
            let (p, index) = if mode == "replace" {
                let mut p = locate(file, target)?;
                if s(at(file, &p), "type") == "artboard" {
                    return Err(
                        "Replace an artboard's children instead of the artboard itself".into(),
                    );
                }
                if s(at(file, &p), "type") == "svg-element" {
                    return Err(
                        "Replace the enclosing SVG instead of a drawing element with HTML".into(),
                    );
                }
                let i = p.pop().unwrap();
                (p, Some(i))
            } else {
                (container(file, target, false)?, None)
            };
            let st = styles(at(file, &p));
            let (nodes, warnings) = html::import_into(file, required(a, "html")?, &st, false)?;
            let destination = children_mut(at_mut(file, &p))?;
            if let Some(i) = index {
                destination.splice(i..i + 1, nodes.clone());
            } else {
                destination.extend(nodes.clone());
            }
            let parent = at_mut(file, &p);
            let absolute = children(parent)
                .iter()
                .any(|n| s(&n["styles"], "position") == "absolute");
            if s(parent, "type") == "frame"
                && s(&parent["styles"], "position").is_empty()
                && absolute
            {
                put(styles_mut(parent)?, "position", "relative");
            }
            let mut seen_absolute = false;
            let mut flow_after = false;
            for c in children(parent) {
                if s(&c["styles"], "position") == "absolute" {
                    seen_absolute = true;
                } else if seen_absolute {
                    flow_after = true;
                }
            }
            if flow_after {
                for c in children_mut(parent)? {
                    if s(&c["styles"], "position").is_empty() {
                        put(styles_mut(c)?, "position", "relative");
                    }
                }
            }
            clean_selection(file);
            let mut out = json!({"createdNodes":created(file,&nodes)});
            if !warnings.is_empty() {
                out["warnings"] = json!(warnings);
            }
            Ok(out)
        }
        "update_styles" => {
            let mut updates = vec![];
            for u in array(a, "updates")? {
                let incoming = css::normalize(u.get("styles").ok_or("styles are required")?)?;
                for id in id_list(u, "nodeIds")? {
                    let p = locate(file, &id)?;
                    let ps = styles(at(file, &p[..p.len() - 1]));
                    let n = at_mut(file, &p);
                    let typ = s(n, "type").to_owned();
                    let mut merged = styles(n);
                    let before = merged.clone();
                    for key in u["styles"].as_object().unwrap().keys() {
                        let key = css::camel(key);
                        if key == "transform" {
                            for part in ["rotate", "translate"] {
                                merged.shift_remove(part);
                            }
                            if ["0% 0%", "50% 50%"].contains(&ss(&merged, "transformOrigin")) {
                                merged.shift_remove("transformOrigin");
                            }
                        }
                        if key != "font" || ["text", "svg", "svg-element"].contains(&typ.as_str()) {
                            css::reset_shorthand(&mut merged, &key);
                        }
                    }
                    let mut ignored = vec![];
                    for (k, v) in &incoming {
                        if typ == "svg-element" && svg::set_paint(n, k, Some(v))? {
                            continue;
                        }
                        if css::TEXT_PROPS.contains(&k.as_str())
                            && !["text", "svg", "svg-element"].contains(&typ.as_str())
                        {
                            ignored.push(k.clone());
                            continue;
                        }
                        merged.insert(k.clone(), v.clone());
                    }
                    let mut after = merged.clone();
                    css::finalize(&mut after);
                    n["styles"] = json!(order::keep(&before, after));
                    if p.len() > 2 {
                        css::fix_shrink(n, &ps);
                    }
                    let mut result = json!({"nodeId":id});
                    if !ignored.is_empty() {
                        result["ignoredStyles"] = json!(ignored);
                    }
                    updates.push(result);
                }
            }
            Ok(json!({"updates":updates}))
        }
        "remove_styles" => {
            let props = id_list(a, "properties")?;
            for id in id_list(a, "nodeIds")? {
                let p = locate(file, &id)?;
                let n = at_mut(file, &p);
                for k in &props {
                    let key = css::camel(k);
                    styles_mut(n)?.shift_remove(&key);
                    if s(n, "type") == "svg-element" {
                        svg::set_paint(n, k, None)?;
                    }
                }
            }
            Ok(json!({}))
        }
        "set_text_content" => {
            let mut updates = vec![];
            for u in array(a, "updates")? {
                let id = required(u, "nodeId")?;
                let text = u.get("textContent").ok_or("textContent is required")?;
                let text = string(text);
                let p = locate(file, id)?;
                let n = at_mut(file, &p);
                if s(n, "type") != "text" {
                    return Err(format!(
                        "set_text_content only works on Text nodes; {id} is a {}",
                        component(n)
                    ));
                }
                n["text"] = json!(text);
                if n.get("customName") != Some(&json!(true)) {
                    n["name"] = json!(label(&text, 20));
                }
                updates.push(json!({"nodeId":id,"textContent":text}));
            }
            Ok(json!({"updates":updates}))
        }
        "rename_nodes" => {
            let mut updates = vec![];
            for u in array(a, "updates")? {
                let id = required(u, "nodeId")?;
                let name = required(u, "name")?;
                let p = locate(file, id)?;
                let n = at_mut(file, &p);
                n["name"] = json!(name);
                n["customName"] = json!(true);
                updates.push(json!({"nodeId":id,"name":name}));
            }
            Ok(json!({"updates":updates}))
        }
        "delete_nodes" => {
            let mut deleted = vec![];
            for id in id_list(a, "nodeIds")? {
                if node_path(file, &id).is_some() {
                    remove(file, &id)?;
                    deleted.push(id);
                }
            }
            if deleted.is_empty() {
                return Err("None of those nodes exist".into());
            }
            clean_selection(file);
            Ok(json!({"deletedNodeIds":deleted}))
        }
        "duplicate_nodes" => duplicate(file, a),
        "move_nodes" => move_nodes(file, a),
        "group_nodes" => group(file, a),
        "ungroup_nodes" => ungroup(file, a),
        "create_tokens" | "set_tokens" => tokens(file, op, a),
        "add_comment" | "reply_comment" | "set_comment_thread_status" => comments(file, op, a),
        "set_node_flags" => {
            for key in ["hidden", "locked"] {
                if a.get(key).is_some_and(|v| !v.is_boolean()) {
                    return Err(format!("{key} must be boolean"));
                }
            }
            for id in id_list(a, "nodeIds")? {
                let p = locate(file, &id)?;
                let n = at_mut(file, &p).as_object_mut().unwrap();
                for key in ["hidden", "locked"] {
                    if let Some(v) = a.get(key) {
                        if v == true {
                            n.insert(key.into(), json!(true));
                        } else {
                            n.shift_remove(key);
                        }
                    }
                }
            }
            Ok(json!({}))
        }
        "rename_file" => {
            let name = required(a, "name")?.trim();
            if !name.is_empty() {
                file["name"] = json!(name);
            }
            Ok(json!({}))
        }
        "import_tree" => import_tree(file, a),
        "add_fonts" => fonts(file, a),
        "set_exports" => {
            let p = locate(file, required(a, "nodeId")?)?;
            let empty = vec![];
            let exports=a.get("exports").map(|_|array(a,"exports")).transpose()?.unwrap_or(&empty).iter().map(|e|{let format=s(e,"format");let scale=s(e,"scale");json!({"format":if ["png","jpg","webp","avif","pdf","svg","mp4","webm"].contains(&format){format}else{"png"},"scale":if re!(r"^\d+(?:\.\d+)?x$").is_match(scale)&&parse_number(scale).is_some_and(|v|v>0.0){scale}else{"1x"}})}).collect::<Vec<_>>();
            let n = at_mut(file, &p);
            if exports.is_empty() {
                n.as_object_mut().unwrap().shift_remove("exports");
            } else {
                n["exports"] = json!(exports);
            }
            Ok(json!({"exports":exports}))
        }
        "replace_color" => replace_color(file, a),
        _ => Err(format!("Unknown operation: {op}")),
    }
}
fn duplicate(file: &mut Value, a: &Value) -> Result<Value, String> {
    let mut out = vec![];
    let mut last = HashMap::<String, String>::new();
    let mut ids = Ids::new(file);
    for item in array(a, "nodes")? {
        let id = required(item, "id")?;
        let p = locate(file, id)?;
        let parent = &p[..p.len() - 1];
        let target = if let Some(id) = item.get("parentId").and_then(Value::as_str) {
            container(file, id, true)?
        } else {
            parent.to_vec()
        };
        let target_id = container_id(file, &target);
        let mut copy = at(file, &p).clone();
        let copy_svg = s(&copy, "type") == "svg-element";
        let into_svg = ["svg", "svg-element"].contains(&s(at(file, &target), "type"));
        if copy_svg != into_svg {
            return Err(if copy_svg {
                "SVG elements can only duplicate within an SVG"
            } else {
                "Layers cannot duplicate into an SVG"
            }
            .into());
        }
        let mut map = Styles::new();
        reid(&mut copy, &mut ids, &mut map);
        map.shift_remove(id);
        svg::remap_subtree(&mut copy);
        let mut index = children(at(file, &target)).len();
        if s(&copy, "type") == "artboard" && target.len() == 1 {
            let width = parse_number(s(&copy["styles"], "width")).unwrap_or(0.0);
            let (x, y) = default_position(at(file, &target), width);
            let st = styles_mut(&mut copy)?;
            put(st, "left", format!("{}px", number(x)));
            put(st, "top", format!("{}px", number(y)));
        } else {
            if s(&copy, "type") == "artboard" {
                copy["type"] = json!("frame");
                let st = styles_mut(&mut copy)?;
                st.shift_remove("left");
                st.shift_remove("top");
            }
            if target == parent {
                let after = last.get(id).map(String::as_str).unwrap_or(id);
                if let Some(i) = children(at(file, &target))
                    .iter()
                    .position(|n| s(n, "id") == after)
                {
                    index = i + 1;
                }
            }
            last.insert(id.into(), s(&copy, "id").into());
        }
        children_mut(at_mut(file, &target))?.insert(index, copy.clone());
        let mut result = json!({"sourceId":id,"newId":copy["id"],"name":copy["name"],"component":component(&copy),"descendantIdMap":map});
        result
            .as_object_mut()
            .unwrap()
            .extend(placement(file, &copy).as_object().unwrap().clone());
        out.push(result);
        let _ = target_id;
    }
    ids.save(file);
    Ok(json!({"duplicatedNodes":out}))
}
fn move_nodes(file: &mut Value, a: &Value) -> Result<Value, String> {
    let mut moves = vec![];
    let mut affected = vec![];
    for m in array(a, "moves")? {
        let id = required(m, "nodeId")?;
        let p = locate(file, id)?;
        let parent = &p[..p.len() - 1];
        let old_parent = container_id(file, parent);
        let old = *p.last().unwrap();
        if m.get("before").is_some() && m.get("after").is_some() {
            return Err("Specify before or after, not both".into());
        }
        let (target, mut index) = if let Some(sibling) = m.get("before").or(m.get("after")) {
            let sibling = sibling.as_str().ok_or("Sibling ID must be a string")?;
            if sibling == id {
                return Err("Cannot move a node before or after itself".into());
            }
            let sp = locate(file, sibling)?;
            (
                sp[..sp.len() - 1].to_vec(),
                sp.last().unwrap() + usize::from(m.get("after").is_some()),
            )
        } else {
            let parent_id = required(m, "parentId")?;
            let t = if parent_id == "root" {
                vec![p[0]]
            } else {
                container(file, parent_id, true)?
            };
            let i = if let Some(i) = m.get("index") {
                i.as_u64()
                    .ok_or("index must be a nonnegative integer")?
                    .min(usize::MAX as u64) as usize
            } else {
                children(at(file, &t)).len()
            };
            (t, i)
        };
        if target.starts_with(&p) {
            return Err("Cannot move a node inside itself".into());
        }
        let n = at(file, &p);
        let is_svg = s(n, "type") == "svg-element";
        let target_svg = ["svg", "svg-element"].contains(&s(at(file, &target), "type"));
        if is_svg != target_svg {
            return Err(if is_svg {
                "SVG elements can only move within an SVG"
            } else {
                "Layers cannot move into an SVG"
            }
            .into());
        }
        let target_id = container_id(file, &target);
        let is_page = target.len() == 1;
        let same = target == parent;
        let mut n = remove(file, id)?;
        // Explicit indices describe the final order; sibling anchors refer to the old order.
        if same && old < index && (m.get("index").is_none()) {
            index = index.saturating_sub(1);
        }
        if is_page && s(&n, "type") != "artboard" {
            // Text and SVG remain renderable inside a promoted artboard instead of losing content.
            if ["text", "svg"].contains(&s(&n, "type")) {
                let mut content = n.clone();
                let mut ids = Ids::new(file);
                let mut pending = vec![&n];
                while let Some(node) = pending.pop() {
                    ids.used.insert(s(node, "id").into());
                    pending.extend(children(node));
                }
                content["id"] = json!(ids.next());
                ids.save(file);
                let mut frame_styles = Styles::new();
                for key in [
                    "left",
                    "top",
                    "width",
                    "height",
                    "minWidth",
                    "minHeight",
                    "maxWidth",
                    "maxHeight",
                ] {
                    if let Some(v) = n["styles"].get(key) {
                        frame_styles.insert(key.into(), v.clone());
                    }
                }
                let content_styles = styles_mut(&mut content)?;
                for key in ["position", "left", "right", "top", "bottom"] {
                    content_styles.shift_remove(key);
                }
                let fields = n.as_object_mut().unwrap();
                for key in ["text", "svg", "attrs", "tag", "content"] {
                    fields.shift_remove(key);
                }
                n["styles"] = json!(frame_styles);
                n["children"] = json!([content]);
            }
            n["type"] = json!("artboard");
            let st = styles_mut(&mut n)?;
            for (key, arg) in [("left", "worldX"), ("top", "worldY")] {
                if let Some(v) = m.get(arg) {
                    let v = v
                        .as_f64()
                        .filter(|v| v.is_finite())
                        .ok_or("World coordinates must be finite numbers")?;
                    put(st, key, format!("{}px", number((v + 0.5).floor())));
                } else if !st.contains_key(key) {
                    put(st, key, "0px");
                }
            }
            if !st.contains_key("display") {
                put(st, "display", "flex");
            }
            if !st.contains_key("flexDirection") {
                put(st, "flexDirection", "column");
            }
            st.shift_remove("position");
        } else if !is_page && s(&n, "type") == "artboard" {
            n["type"] = json!("frame");
            let st = styles_mut(&mut n)?;
            st.shift_remove("left");
            st.shift_remove("top");
        }
        let t = container(file, &target_id, true)?;
        let dest = children_mut(at_mut(file, &t))?;
        let index = index.min(dest.len());
        dest.insert(index, n);
        moves.push(json!({"nodeId":id,"parentId":target_id,"index":index}));
        for parent in [target_id, old_parent] {
            if !affected.contains(&parent) {
                affected.push(parent);
            }
        }
    }
    let parents=affected.into_iter().filter_map(|id|container(file,&id,true).ok().map(|p|json!({"parentId":id,"childIds":children(at(file,&p)).iter().map(|n|n["id"].clone()).collect::<Vec<_>>()}))).collect::<Vec<_>>();
    Ok(json!({"moves":moves,"affectedParents":parents}))
}
fn group(file: &mut Value, a: &Value) -> Result<Value, String> {
    let ids = id_list(a, "nodeIds")?;
    if ids.is_empty() {
        return Err("Select at least one layer to group".into());
    }
    if ids.iter().collect::<HashSet<_>>().len() != ids.len() {
        return Err("A group cannot contain the same layer twice".into());
    }
    let paths: Vec<_> = ids
        .iter()
        .map(|id| locate(file, id))
        .collect::<Result<_, _>>()?;
    let parent = paths[0][..paths[0].len() - 1].to_vec();
    let mut indices = vec![];
    for p in &paths {
        if p[..p.len() - 1] != parent {
            return Err("Group layers that share the same parent".into());
        }
        match s(at(file, p), "type") {
            "artboard" => return Err("Artboards cannot be grouped".into()),
            "svg-element" => return Err("SVG elements cannot be grouped into a frame".into()),
            _ => {}
        }
        indices.push(*p.last().unwrap());
    }
    indices.sort_unstable();
    let ps = styles(at(file, &parent));
    let column =
        ss(&ps, "flexDirection").contains("column") || !ss(&ps, "display").contains("flex");
    let mut selected = indices
        .iter()
        .map(|i| children(at(file, &parent))[*i].clone())
        .collect::<Vec<_>>();
    let mut st=json!({"display":"flex","flexDirection":if column{"column"}else{"row"},"gap":"0px","flexShrink":"0"}).as_object().unwrap().clone();
    if a.get("flex") != Some(&json!(true))
        && selected
            .iter()
            .all(|n| s(&n["styles"], "position") == "absolute")
    {
        let left = selected
            .iter()
            .map(|n| parse_number(s(&n["styles"], "left")).unwrap_or(0.0))
            .fold(f64::INFINITY, f64::min);
        let top = selected
            .iter()
            .map(|n| parse_number(s(&n["styles"], "top")).unwrap_or(0.0))
            .fold(f64::INFINITY, f64::min);
        put(&mut st, "position", "absolute");
        put(&mut st, "left", format!("{}px", number(left)));
        put(&mut st, "top", format!("{}px", number(top)));
        put(&mut st, "display", "block");
        for k in ["width", "height"] {
            if let Some(v) = a.get(k) {
                let n = v
                    .as_f64()
                    .filter(|n| n.is_finite() && *n >= 0.0)
                    .ok_or("Group dimensions must be nonnegative numbers")?;
                put(&mut st, k, format!("{}px", number(n)));
            }
        }
        for n in &mut selected {
            let ns = styles_mut(n)?;
            for (k, base) in [("left", left), ("top", top)] {
                let v = parse_number(ss(ns, k)).unwrap_or(0.0) - base;
                put(ns, k, format!("{}px", number(v)));
            }
        }
    }
    let mut ids = Ids::new(file);
    let id = ids.next();
    ids.save(file);
    let group = json!({"id":id,"type":"frame","name":a.get("name").and_then(Value::as_str).filter(|s|!s.is_empty()).unwrap_or("Frame"),"styles":st,"children":selected});
    let dest = children_mut(at_mut(file, &parent))?;
    for i in indices.iter().rev() {
        dest.remove(*i);
    }
    dest.insert(indices[0], group);
    Ok(json!({"id":id}))
}
fn ungroup(file: &mut Value, a: &Value) -> Result<Value, String> {
    let mut out = vec![];
    for id in id_list(a, "nodeIds")? {
        let p = locate(file, &id)?;
        let n = at(file, &p);
        if s(n, "type") != "frame" || children(n).is_empty() {
            continue;
        }
        let st = styles(n);
        let mut kids = children(n).to_vec();
        // Inverse of an absolute group: keep the children's canvas positions.
        if ss(&st, "position") == "absolute"
            && kids
                .iter()
                .all(|n| s(&n["styles"], "position") == "absolute")
        {
            for n in &mut kids {
                let ns = styles_mut(n)?;
                for k in ["left", "top"] {
                    if let (Some(a), Some(b)) = (parse_number(ss(&st, k)), parse_number(ss(ns, k)))
                    {
                        put(ns, k, format!("{}px", number(a + b)));
                    }
                }
            }
        }
        out.extend(kids.iter().map(|n| n["id"].clone()));
        let i = *p.last().unwrap();
        children_mut(at_mut(file, &p[..p.len() - 1]))?.splice(i..i + 1, kids);
    }
    clean_selection(file);
    Ok(json!({"nodeIds":out}))
}
fn token_name(name: &str) -> Result<(), String> {
    if !re!(r"^--[A-Za-z0-9_-]+$").is_match(name) {
        return Err(format!(
            "Token names are CSS custom properties, e.g. --color-primary (got {name})"
        ));
    }
    Ok(())
}
fn rewrite_token(value: &mut Value, from: &str, to: &str) {
    match value {
        Value::String(v) => {
            let pattern = format!(r"var\((\s*){}(\s*)([,\)])", regex::escape(from));
            if let Ok(re) = regex::Regex::new(&pattern) {
                *v = re
                    .replace_all(v, |c: &regex::Captures| {
                        format!("var({}{}{}{}", &c[1], to, &c[2], &c[3])
                    })
                    .into_owned();
            }
        }
        Value::Array(a) => {
            for v in a {
                rewrite_token(v, from, to);
            }
        }
        Value::Object(m) => {
            for (_, v) in m {
                rewrite_token(v, from, to);
            }
        }
        _ => {}
    }
}
fn rewrite_node_tokens(n: &mut Value, from: &str, to: &str) {
    for k in ["styles", "attrs", "svg", "content"] {
        if let Some(v) = n.get_mut(k) {
            rewrite_token(v, from, to);
        }
    }
    if let Some(kids) = n.get_mut("children").and_then(Value::as_array_mut) {
        for c in kids {
            rewrite_node_tokens(c, from, to);
        }
    }
}
fn tokens(file: &mut Value, op: &str, a: &Value) -> Result<Value, String> {
    let mut results = vec![];
    for t in array(a, "tokens")? {
        let name = required(t, "name")?;
        token_name(name)?;
        if op == "create_tokens" {
            if collection_mut(file, "tokens")?
                .iter()
                .any(|t| s(t, "name") == name)
            {
                return Err(format!("Token already exists: {name}"));
            }
            let value = string(t.get("value").ok_or("Token value is required")?);
            css::assert_safe_value(name, &value)?;
            let mut token = json!({"name":name,"type":t.get("type").cloned().unwrap_or(json!("string")),"value":value});
            if t.get("description")
                .is_some_and(|v| !v.is_null() && v != "")
            {
                token["description"] = t["description"].clone();
            }
            collection_mut(file, "tokens")?.push(token);
            results.push(json!({"name":name,"result":"created"}));
            continue;
        }
        let i = collection_mut(file, "tokens")?
            .iter()
            .position(|t| s(t, "name") == name)
            .ok_or_else(|| format!("Token not found: {name}"))?;
        if t.get("delete") == Some(&json!(true)) {
            collection_mut(file, "tokens")?.remove(i);
            results.push(json!({"name":name,"result":"deleted"}));
            continue;
        }
        let new = t
            .get("newName")
            .and_then(Value::as_str)
            .filter(|n| !n.is_empty())
            .unwrap_or(name);
        token_name(new)?;
        if new != name {
            if collection_mut(file, "tokens")?
                .iter()
                .any(|t| s(t, "name") == new)
            {
                return Err(format!("Token already exists: {new}"));
            }
            for p in collection_mut(file, "pages")? {
                for n in children_mut(p)? {
                    rewrite_node_tokens(n, name, new);
                }
            }
            for t in collection_mut(file, "tokens")? {
                if let Some(v) = t.get_mut("value") {
                    rewrite_token(v, name, new);
                }
            }
        }
        let token = &mut collection_mut(file, "tokens")?[i];
        token["name"] = json!(new);
        if let Some(value) = t.get("value") {
            let value = string(value);
            css::assert_safe_value(new, &value)?;
            token["value"] = json!(value);
        }
        if let Some(d) = t.get("description") {
            if d.is_null() || d == "" {
                token.as_object_mut().unwrap().shift_remove("description");
            } else {
                token["description"] = d.clone();
            }
        }
        results.push(json!({"name":new,"result":"updated"}));
    }
    Ok(json!({"count":results.len(),"tokens":results}))
}
fn comments(file: &mut Value, op: &str, a: &Value) -> Result<Value, String> {
    let time = now();
    if op == "set_comment_thread_status" {
        let id = required(a, "commentThreadId")?;
        let status = required(a, "status")?;
        if !["open", "resolved"].contains(&status) {
            return Err("Comment status must be open or resolved".into());
        }
        let thread = collection_mut(file, "comments")?
            .iter_mut()
            .find(|t| s(t, "id") == id)
            .ok_or("Comment thread not found")?;
        thread["status"] = json!(status);
        thread["updatedAt"] = json!(time);
        return Ok(json!({"commentThreadId":id,"status":status}));
    }
    let text = required(a, "text")?.trim();
    if text.is_empty() {
        return Err("Write a comment first".into());
    }
    let message = json!({"id":format!("m-{}",uuid::Uuid::new_v4().simple()),"authorUserId":a.get("userId").or(a.get("authorUserId")).and_then(Value::as_str).unwrap_or("local-user"),"author":a.get("userName").or(a.get("author")).and_then(Value::as_str).unwrap_or("You"),"text":text,"createdAt":time});
    if op == "reply_comment" {
        let id = required(a, "commentThreadId")?;
        let thread = collection_mut(file, "comments")?
            .iter_mut()
            .find(|t| s(t, "id") == id)
            .ok_or("Comment thread not found")?;
        collection_mut(thread, "messages")?.push(message);
        thread["updatedAt"] = json!(time);
        return Ok(json!({}));
    }
    let node = a
        .get("nodeId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty());
    let page_id = if let Some(id) = node {
        let p = locate(file, id)?;
        file["pages"][p[0]]["id"].clone()
    } else {
        page(file, a.get("pageId").and_then(Value::as_str)).ok_or("Page not found")?["id"].clone()
    };
    let id = format!("c-{}", uuid::Uuid::new_v4().simple());
    let thread = json!({"id":id,"nodeId":node,"pageId":page_id,"status":"open","createdAt":time,"updatedAt":time,"messages":[message]});
    collection_mut(file, "comments")?.push(thread);
    Ok(json!({"commentThreadId":id}))
}
fn fonts(file: &mut Value, a: &Value) -> Result<Value, String> {
    let mut added = 0;
    let empty = vec![];
    let list = a
        .get("fonts")
        .map(|_| array(a, "fonts"))
        .transpose()?
        .unwrap_or(&empty);
    for f in list {
        let family = s(f, "family");
        let url = s(f, "url");
        if family.is_empty() || url.is_empty() {
            continue;
        }
        if !crate::render::safe_url(url) {
            return Err("Unsupported font URL".into());
        }
        let weight = f
            .get("weight")
            .map(string)
            .filter(|s| !s.is_empty())
            .unwrap_or("400".into());
        let style = f
            .get("style")
            .map(string)
            .filter(|s| !s.is_empty())
            .unwrap_or("normal".into());
        for (k, v) in [
            ("fontWeight", weight.as_str()),
            ("fontStyle", style.as_str()),
            ("fontStretch", s(f, "stretch")),
            ("unicodeRange", s(f, "unicodeRange")),
        ] {
            css::assert_safe_value(k, v)?;
        }
        let mut face = json!({"family":family,"url":url,"weight":weight,"style":style});
        for k in ["stretch", "unicodeRange"] {
            let v = s(f, k);
            if !v.is_empty() && !["normal", "100%", "U+0-10FFFF"].contains(&v) {
                face[k] = json!(v);
            }
        }
        let key = |v: &Value| {
            ["family", "weight", "style", "stretch", "unicodeRange"].map(|k| s(v, k).to_owned())
        };
        if collection_mut(file, "fonts")?
            .iter()
            .any(|f| key(f) == key(&face))
        {
            continue;
        }
        collection_mut(file, "fonts")?.push(face);
        added += 1;
    }
    Ok(json!({"added":added,"fonts":collection_mut(file,"fonts")?.len()}))
}
fn replace_color(file: &mut Value, a: &Value) -> Result<Value, String> {
    let from = required(a, "from")?;
    let to = required(a, "to")?;
    if !re!(r"^#(?:[A-Fa-f0-9]{3}|[A-Fa-f0-9]{4}|[A-Fa-f0-9]{6}|[A-Fa-f0-9]{8})$").is_match(from) {
        return Err("from must be a hex color".into());
    }
    if crate::color::parse(to).is_none() {
        return Err("to must be a CSS color".into());
    }
    css::assert_safe_value("color", to)?;
    let pattern =
        regex::Regex::new(&format!("(?i){}", regex::escape(from))).map_err(|e| e.to_string())?;
    let mut count = 0;
    fn replace(v: &mut Value, pattern: &regex::Regex, to: &str, count: &mut usize) {
        match v {
            Value::String(s) => {
                let mut next = String::new();
                let mut pos = 0;
                for m in pattern.find_iter(s) {
                    if s.as_bytes().get(m.end()).is_some_and(u8::is_ascii_hexdigit) {
                        continue;
                    }
                    next.push_str(&s[pos..m.start()]);
                    next.push_str(to);
                    pos = m.end();
                    *count += 1;
                }
                next.push_str(&s[pos..]);
                *s = next;
            }
            Value::Array(a) => {
                for v in a {
                    replace(v, pattern, to, count);
                }
            }
            Value::Object(o) => {
                for (_, v) in o {
                    replace(v, pattern, to, count);
                }
            }
            _ => {}
        }
    }
    fn visit(n: &mut Value, p: &regex::Regex, to: &str, count: &mut usize) {
        for k in ["styles", "attrs", "svg", "content"] {
            if let Some(v) = n.get_mut(k) {
                replace(v, p, to, count);
            }
        }
        if let Some(kids) = n.get_mut("children").and_then(Value::as_array_mut) {
            for n in kids {
                visit(n, p, to, count);
            }
        }
    }
    let ids = id_list(a, "nodeIds")?;
    let mut selected = HashSet::new();
    for id in &ids {
        locate(file, id)?;
        selected.insert(id.as_str());
    }
    for id in ids.iter() {
        let p = locate(file, id)?;
        if (2..p.len()).any(|i| selected.contains(s(at(file, &p[..i]), "id"))) {
            continue;
        }
        visit(at_mut(file, &p), &pattern, to, &mut count);
    }
    Ok(json!({"replaced":count}))
}
fn import_tree(file: &mut Value, a: &Value) -> Result<Value, String> {
    let page = page_path(file, a.get("pageId").and_then(Value::as_str))?;
    let mut count = 0;
    let mut out = vec![];
    fn build(
        file: &mut Value,
        t: &Value,
        top: bool,
        depth: usize,
        count: &mut usize,
    ) -> Result<Value, String> {
        *count += 1;
        if *count > 20_000 || depth > 120 {
            return Err("Tree exceeds 20,000 nodes or 120 levels".into());
        }
        if !t.is_object() {
            return Err("Imported tree nodes must be objects".into());
        }
        if t.get("children").is_some_and(|v| !v.is_array()) {
            return Err("Imported children must be an array".into());
        }
        let typ = required(t, "type")?;
        if ![
            "artboard",
            "frame",
            "rectangle",
            "text",
            "svg",
            "svg-element",
        ]
        .contains(&typ)
        {
            return Err(format!("Unsupported layer type: {typ}"));
        }
        let st = t.get("styles").cloned().unwrap_or(json!({}));
        for (k, v) in st.as_object().ok_or("styles must be an object")? {
            if !v.is_string() && !v.is_number() {
                return Err("Stored styles must be strings or numbers".into());
            }
            css::assert_safe_value(k, &string(v))?;
        }
        let mut n = if typ == "svg" && t.get("svgMarkup").is_some() {
            let (mut nodes, _) =
                html::import_into(file, required(t, "svgMarkup")?, &Styles::new(), true)?;
            if nodes.len() != 1 || s(&nodes[0], "type") != "svg" {
                return Err(format!("Could not read the SVG \"{}\"", s(t, "name")));
            }
            let mut svg = nodes.remove(0);
            for (key, value) in t.as_object().unwrap() {
                if ![
                    "id",
                    "type",
                    "children",
                    "styles",
                    "svg",
                    "svgMarkup",
                    "styleSize",
                ]
                .contains(&key.as_str())
                {
                    svg[key] = value.clone();
                }
            }
            let parsed = styles(&svg);
            svg["styles"] = st.clone();
            for key in ["width", "height"] {
                if svg["styles"].get(key).is_none() {
                    if let Some(v) = parsed.get(key) {
                        svg["styles"][key] = v.clone();
                    }
                }
            }
            if t.get("styleSize") == Some(&json!(true)) {
                svg["svg"]["styleSize"] = json!(true);
            } else {
                svg["svg"]
                    .as_object_mut()
                    .unwrap()
                    .shift_remove("styleSize");
            }
            svg
        } else {
            let mut n = t.clone();
            let mut ids = Ids::new(file);
            n["id"] = json!(ids.next());
            ids.save(file);
            n["styles"] = st;
            n["children"] = json!([]);
            if typ == "text" {
                n["text"] = json!(t.get("text").map(string).unwrap_or_default());
            }
            if top && !["text", "svg", "svg-element"].contains(&typ) {
                n["type"] = json!("artboard");
            } else if top && typ == "svg-element" {
                return Err("SVG elements cannot be imported outside an SVG".into());
            }
            n
        };
        n["name"] = json!(required(t, "name")?);
        n["customName"] = json!(true);
        for key in ["hidden", "locked"] {
            if let Some(v) = t.get(key) {
                n[key] = v.clone();
            }
        }
        if !(typ == "svg" && t.get("svgMarkup").is_some()) {
            let mut kids = vec![];
            for c in children(t) {
                if (s(c, "type") == "svg-element") != ["svg", "svg-element"].contains(&typ) {
                    return Err("SVG drawing elements must stay inside an SVG".into());
                }
                kids.push(build(file, c, false, depth + 1, count)?);
            }
            if typ == "text" && !kids.is_empty() {
                return Err("Text layers cannot contain children".into());
            }
            n["children"] = json!(kids);
            if typ == "svg" || typ == "svg-element" {
                svg::sanitize_tree(&mut n)?;
            }
        }
        // Copy SVG references with a fresh namespace so two imports never collide.
        if typ == "svg" {
            svg::remap_subtree(&mut n);
        }
        Ok(n)
    }
    for t in array(a, "artboards")? {
        let n = build(file, t, true, 0, &mut count)?;
        out.push(n["id"].clone());
        children_mut(at_mut(file, &page))?.push(n);
    }
    Ok(json!({"artboardIds":out,"nodeCount":count}))
}
