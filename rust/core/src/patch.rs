//! Schema-7 whole-node patches, compatible with the existing sync wire format.
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, HashMap, HashSet};

const LOCAL: &[&str] = &[
    "selection",
    "activePageId",
    "revision",
    "updatedAt",
    "nextId",
    "source",
    "createdAt",
    "working",
];
fn array(v: &Value) -> &[Value] {
    v.as_array().map(Vec::as_slice).unwrap_or(&[])
}
fn id(v: &Value) -> &str {
    v["id"].as_str().unwrap_or("")
}
fn fields(v: &Value, page: bool) -> Value {
    // Copy around the children, which on a page are most of the file.
    let out = v.as_object().into_iter().flatten();
    Value::Object(
        out.filter(|(k, _)| *k != "children" && !(page && *k == "id"))
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect(),
    )
}
/// Nodes whose whole subtree is identical, under the same parent, in both files. They can
/// contribute no upsert, removal or order change, so the diff skips them: an edit then costs
/// the path to what changed rather than a copy of every node in a large file.
fn unchanged<'a>(before: &'a Value, after: &'a Value) -> HashSet<&'a str> {
    fn index<'a>(n: &'a Value, parent: &'a str, out: &mut HashMap<&'a str, (&'a str, &'a Value)>) {
        for c in array(&n["children"]) {
            out.insert(id(c), (parent, c));
            index(c, id(c), out);
        }
    }
    fn visit<'a>(
        n: &'a Value,
        parent: &'a str,
        old: &HashMap<&'a str, (&'a str, &'a Value)>,
        out: &mut HashSet<&'a str>,
    ) {
        for c in array(&n["children"]) {
            if old.get(id(c)).is_some_and(|(p, o)| *p == parent && *o == c) {
                out.insert(id(c));
            } else {
                visit(c, id(c), old, out);
            }
        }
    }
    let mut old = HashMap::new();
    for p in array(&before["pages"]) {
        index(p, id(p), &mut old);
    }
    let mut out = HashSet::new();
    for p in array(&after["pages"]) {
        visit(p, id(p), &old, &mut out);
    }
    out
}
fn nodes(file: &Value, skip: &HashSet<&str>) -> BTreeMap<String, Value> {
    fn visit(n: &Value, parent: &str, skip: &HashSet<&str>, out: &mut BTreeMap<String, Value>) {
        if skip.contains(id(n)) {
            return;
        }
        let mut f = fields(n, false);
        f["parent"] = json!(parent);
        out.insert(id(n).to_owned(), f);
        for c in array(&n["children"]) {
            visit(c, id(n), skip, out);
        }
    }
    let mut out = BTreeMap::new();
    for p in array(&file["pages"]) {
        for n in array(&p["children"]) {
            visit(n, id(p), skip, &mut out);
        }
    }
    out
}
fn orders(file: &Value, skip: &HashSet<&str>) -> BTreeMap<String, Vec<String>> {
    fn visit(n: &Value, skip: &HashSet<&str>, out: &mut BTreeMap<String, Vec<String>>) {
        if skip.contains(id(n)) {
            return;
        }
        out.insert(
            id(n).into(),
            array(&n["children"]).iter().map(|c| id(c).into()).collect(),
        );
        for c in array(&n["children"]) {
            visit(c, skip, out);
        }
    }
    let mut out = BTreeMap::new();
    for p in array(&file["pages"]) {
        visit(p, skip, &mut out);
    }
    out
}
pub fn diff(before: &Value, after: &Value) -> Value {
    let mut p = json!({"file":{},"comments":{"upsert":{},"remove":[]},"pages":{"upsert":{},"remove":[]},"nodes":{"upsert":{},"remove":[]},"children":{}});
    let empty = Map::new();
    for k in before
        .as_object()
        .unwrap_or(&empty)
        .keys()
        .chain(after.as_object().unwrap_or(&empty).keys())
    {
        if !LOCAL.contains(&k.as_str())
            && !["pages", "comments"].contains(&k.as_str())
            && before.get(k) != after.get(k)
        {
            p["file"][k] = after.get(k).cloned().unwrap_or(Value::Null);
        }
    }
    let skip = unchanged(before, after);
    for collection in ["comments", "pages", "nodes"] {
        let map = |f: &Value| -> BTreeMap<String, Value> {
            if collection == "nodes" {
                nodes(f, &skip)
            } else {
                array(&f[collection])
                    .iter()
                    .map(|v| {
                        (
                            id(v).into(),
                            if collection == "pages" {
                                fields(v, true)
                            } else {
                                v.clone()
                            },
                        )
                    })
                    .collect()
            }
        };
        let a = map(before);
        let b = map(after);
        for (key, value) in &b {
            if a.get(key) != Some(value) {
                p[collection]["upsert"][key] = value.clone();
            }
        }
        p[collection]["remove"] =
            json!(a.keys().filter(|k| !b.contains_key(*k)).collect::<Vec<_>>());
    }
    let a = orders(before, &skip);
    let b = orders(after, &skip);
    for (key, value) in b {
        if a.get(&key) != Some(&value) {
            p["children"][key] = json!(value);
        }
    }
    let a: Vec<_> = array(&before["pages"]).iter().map(id).collect();
    let b: Vec<_> = array(&after["pages"]).iter().map(id).collect();
    if a != b {
        p["pages"]["order"] = json!(b);
    }
    if p["file"].as_object().unwrap().is_empty()
        && p["children"].as_object().unwrap().is_empty()
        && p["pages"].get("order").is_none()
        && ["comments", "pages", "nodes"].iter().all(|k| {
            p[k]["upsert"].as_object().unwrap().is_empty() && array(&p[k]["remove"]).is_empty()
        })
    {
        Value::Null
    } else {
        p
    }
}
fn merge_order(items: Vec<String>, order: &[Value]) -> Vec<String> {
    let known: HashSet<_> = order.iter().filter_map(Value::as_str).collect();
    let have: HashSet<_> = items.iter().cloned().collect();
    let mut buckets: BTreeMap<String, Vec<String>> = BTreeMap::new();
    let mut anchor = String::new();
    for item in items {
        if known.contains(item.as_str()) {
            anchor = item;
        } else {
            buckets.entry(anchor.clone()).or_default().push(item);
        }
    }
    let mut result = buckets.remove("").unwrap_or_default();
    let mut seen = HashSet::new();
    for key in order.iter().filter_map(Value::as_str) {
        if have.contains(key) && seen.insert(key) {
            result.push(key.into());
            result.extend(buckets.remove(key).unwrap_or_default());
        }
    }
    result
}
/// The comment and file-field parts of a patch, which cannot fail.
fn apply_rest(draft: &mut Value, patch: &Value) {
    let empty = Map::new();
    let removed_comments: HashSet<_> = array(&patch["comments"]["remove"])
        .iter()
        .filter_map(Value::as_str)
        .collect();
    let mut comments: Vec<_> = array(&draft["comments"])
        .iter()
        .filter(|c| !removed_comments.contains(id(c)))
        .cloned()
        .collect();
    for (k, v) in patch["comments"]["upsert"].as_object().unwrap_or(&empty) {
        if let Some(at) = comments.iter().position(|c| id(c) == k) {
            comments[at] = v.clone();
        } else {
            comments.push(v.clone());
        }
    }
    draft["comments"] = json!(comments);
    for (k, v) in patch["file"].as_object().unwrap_or(&empty) {
        if !LOCAL.contains(&k.as_str()) && !["pages", "comments", "id"].contains(&k.as_str()) {
            if v.is_null() {
                draft.as_object_mut().unwrap().remove(k);
            } else {
                draft[k] = v.clone();
            }
        }
    }
}
/// Most edits (renames, styles, text) only change existing nodes where they are. Apply those
/// in place, touching only the nodes named, instead of rebuilding a large document. Returns
/// false, having changed nothing, when the patch adds, removes or moves anything.
fn apply_in_place(file: &mut Value, patch: &Value) -> Result<bool, String> {
    let empty = Map::new();
    let structural = !array(&patch["nodes"]["remove"]).is_empty()
        || !array(&patch["pages"]["remove"]).is_empty()
        || patch["pages"].get("order").is_some()
        || patch["children"].as_object().is_some_and(|c| !c.is_empty());
    if structural {
        return Ok(false);
    }
    let upserts = patch["nodes"]["upsert"].as_object().unwrap_or(&empty);
    let page_upserts = patch["pages"]["upsert"].as_object().unwrap_or(&empty);
    // Where each upserted node is now: its parent and the index path from the pages array.
    fn find(
        n: &Value,
        parent: &str,
        path: &mut Vec<usize>,
        wanted: &Map<String, Value>,
        out: &mut HashMap<String, (String, Vec<usize>)>,
    ) {
        for (i, c) in array(&n["children"]).iter().enumerate() {
            path.push(i);
            if wanted.contains_key(id(c)) {
                out.insert(id(c).to_owned(), (parent.to_owned(), path.clone()));
            }
            find(c, id(c), path, wanted, out);
            path.pop();
        }
    }
    let mut found = HashMap::new();
    let mut page_at = HashMap::new();
    for (i, p) in array(&file["pages"]).iter().enumerate() {
        page_at.insert(id(p).to_owned(), i);
        if !upserts.is_empty() {
            find(p, id(p), &mut vec![i], upserts, &mut found);
        }
    }
    for (k, v) in upserts {
        if !v.is_object() || v["parent"].as_str().is_none() {
            return Err("Invalid node patch parent".into());
        }
        let same_parent = found.get(k).is_some_and(|(p, _)| v["parent"] == p.as_str());
        if !same_parent {
            return Ok(false);
        }
    }
    if page_upserts.keys().any(|k| !page_at.contains_key(k)) {
        return Ok(false);
    }
    // Nothing below can fail. Each node is rebuilt exactly as the full path would: the patch
    // fields without `parent`, then `id`, then the node's existing children.
    for (k, v) in upserts {
        let path = &found[k].1;
        let mut node = &mut file["pages"][path[0]];
        for i in &path[1..] {
            node = &mut node["children"][*i];
        }
        let children = node["children"].take();
        let mut next = fields(v, false);
        next.as_object_mut().unwrap().remove("parent");
        next["id"] = json!(k);
        next["children"] = if children.is_array() { children } else { json!([]) };
        *node = next;
    }
    for (k, v) in page_upserts {
        let page = &mut file["pages"][page_at[k]];
        let children = page["children"].take();
        let mut next = fields(v, true);
        next["id"] = json!(k);
        next["children"] = if children.is_array() { children } else { json!([]) };
        *page = next;
    }
    apply_rest(file, patch);
    Ok(true)
}
pub fn apply(file: &mut Value, patch: &Value) -> Result<(), String> {
    if patch.is_null() {
        return Ok(());
    }
    if !patch.is_object() {
        return Err("Invalid document patch".into());
    }
    if apply_in_place(file, patch)? {
        return Ok(());
    }
    let empty = Map::new();
    let mut ns = nodes(file, &HashSet::new());
    let mut order = orders(file, &HashSet::new());
    let mut pages: BTreeMap<String, Value> = array(&file["pages"])
        .iter()
        .map(|v| (id(v).into(), fields(v, true)))
        .collect();
    let mut page_order: Vec<String> = array(&file["pages"]).iter().map(|v| id(v).into()).collect();
    let removed: HashSet<_> = array(&patch["nodes"]["remove"])
        .iter()
        .filter_map(Value::as_str)
        .collect();
    let removed_pages: HashSet<_> = array(&patch["pages"]["remove"])
        .iter()
        .filter_map(Value::as_str)
        .collect();
    let upserts = patch["nodes"]["upsert"].as_object().unwrap_or(&empty);
    for k in &removed_pages {
        pages.remove(*k);
    }
    page_order.retain(|k| pages.contains_key(k));
    for (k, v) in patch["pages"]["upsert"].as_object().unwrap_or(&empty) {
        if !pages.contains_key(k) {
            page_order.push(k.clone());
        }
        pages.insert(k.clone(), fields(v, true));
    }
    for (k, v) in upserts {
        if !v.is_object() || v["parent"].as_str().is_none() {
            return Err("Invalid node patch parent".into());
        }
        let parent = v["parent"].as_str().unwrap().to_owned();
        let old_parent = ns
            .get(k)
            .and_then(|n| n["parent"].as_str())
            .map(str::to_owned);
        if old_parent.as_deref() != Some(&parent) {
            if let Some(p) = old_parent {
                order.entry(p).or_default().retain(|x| x != k);
            }
        }
        let siblings = order.entry(parent).or_default();
        if !siblings.contains(k) {
            siblings.push(k.clone());
        }
        ns.insert(k.clone(), fields(v, false));
    }
    // Resolve the final parent graph, so reattaching a subtree also retains its
    // unchanged descendants. Keep removed nodes indexed for those descendants,
    // but only an explicit upsert can revive a removed node itself.
    fn survives(
        key: &str,
        ns: &BTreeMap<String, Value>,
        pages: &BTreeMap<String, Value>,
        removed: &HashSet<&str>,
        removed_pages: &HashSet<&str>,
        upserts: &Map<String, Value>,
        resolved: &mut BTreeMap<String, bool>,
        visiting: &mut HashSet<String>,
    ) -> Result<bool, String> {
        if let Some(present) = resolved.get(key) {
            return Ok(*present);
        }
        if removed.contains(key) && !upserts.contains_key(key) {
            resolved.insert(key.into(), false);
            return Ok(false);
        }
        if !visiting.insert(key.into()) {
            return Err("Cyclic document patch".into());
        }
        let parent = ns[key]["parent"]
            .as_str()
            .ok_or("Invalid node patch parent")?;
        let present = if pages.contains_key(parent) {
            // Replacing a removed page starts with empty children, as in the
            // JS implementation; explicit node upserts can attach to it.
            !removed_pages.contains(parent) || upserts.contains_key(key)
        } else if ns.contains_key(parent) {
            survives(
                parent,
                ns,
                pages,
                removed,
                removed_pages,
                upserts,
                resolved,
                visiting,
            )?
        } else {
            false
        };
        visiting.remove(key);
        resolved.insert(key.into(), present);
        Ok(present)
    }
    let mut resolved = BTreeMap::new();
    for k in ns.keys() {
        survives(
            k,
            &ns,
            &pages,
            &removed,
            &removed_pages,
            upserts,
            &mut resolved,
            &mut HashSet::new(),
        )?;
    }
    // Unlike an ignored JS upsert, rejection is atomic for the entire patch.
    // Never commit a move whose destination would make the node disappear.
    if upserts.keys().any(|k| resolved.get(k) != Some(&true)) {
        return Err("Missing or detached node patch parent".into());
    }
    let live: HashSet<String> = resolved
        .into_iter()
        .filter_map(|(k, present)| present.then_some(k))
        .collect();
    for children in order.values_mut() {
        children.retain(|k| live.contains(k));
    }
    for (k, v) in patch["children"].as_object().unwrap_or(&empty) {
        if !v.is_array() {
            return Err("Invalid child order".into());
        }
        let old = order.remove(k).unwrap_or_default();
        order.insert(k.clone(), merge_order(old, array(v)));
    }
    if let Some(v) = patch["pages"].get("order") {
        page_order = merge_order(page_order, array(v));
    }
    fn build(
        k: &str,
        ns: &BTreeMap<String, Value>,
        order: &BTreeMap<String, Vec<String>>,
        live: &HashSet<String>,
        seen: &mut HashSet<String>,
    ) -> Result<Value, String> {
        if !seen.insert(k.into()) {
            return Err("Cyclic document patch".into());
        }
        let mut n = ns.get(k).cloned().ok_or("Missing patch node")?;
        n.as_object_mut().unwrap().remove("parent");
        n["id"] = json!(k);
        let mut children = Vec::new();
        for c in order.get(k).into_iter().flatten() {
            if live.contains(c) && ns[c]["parent"] == k {
                children.push(build(c, ns, order, live, seen)?);
            }
        }
        n["children"] = json!(children);
        seen.remove(k);
        Ok(n)
    }
    let mut rebuilt = Vec::new();
    for k in page_order {
        if let Some(mut page) = pages.remove(&k) {
            page["id"] = json!(k);
            let mut children = Vec::new();
            for c in order.get(&k).into_iter().flatten() {
                if live.contains(c) && ns[c]["parent"] == k {
                    children.push(build(c, &ns, &order, &live, &mut HashSet::new())?);
                }
            }
            page["children"] = json!(children);
            rebuilt.push(page);
        }
    }
    file["pages"] = json!(rebuilt);
    apply_rest(file, patch);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture() -> Value {
        json!({"id":"file","name":"Original","comments":[],"pages":[
            {"id":"P","name":"Page","children":[
                {"id":"A","type":"frame","children":[
                    {"id":"B","type":"frame","children":[
                        {"id":"C","type":"text","text":"Keep this text","children":[]}
                    ]}
                ]}
            ]},
            {"id":"Q","name":"Other page","children":[]}
        ]})
    }

    #[test]
    fn reattached_subtree_survives_diff_replay_undo_and_redo() {
        let before = fixture();
        let mut after = before.clone();
        let subtree = after["pages"][0]["children"][0]["children"][0].clone();
        after["pages"][0]["children"] = json!([subtree]);
        let patch = diff(&before, &after);
        assert!(
            patch["nodes"]["upsert"].get("C").is_none(),
            "Unchanged descendants have no upsert"
        );
        let mut replay = before.clone();
        apply(&mut replay, &patch).unwrap();
        assert_eq!(replay, after);
        apply(&mut replay, &diff(&after, &before)).unwrap();
        assert_eq!(replay, before);
        apply(&mut replay, &patch).unwrap();
        assert_eq!(replay, after);
    }

    #[test]
    fn subtree_can_escape_a_removed_page() {
        let before = fixture();
        let mut file = before.clone();
        apply(&mut file,&json!({"pages":{"remove":["P"]},"nodes":{"upsert":{"B":{"type":"frame","parent":"Q"}}}})).unwrap();
        assert_eq!(file["pages"][0]["id"], "Q");
        assert_eq!(
            file["pages"][0]["children"][0]["children"],
            before["pages"][0]["children"][0]["children"][0]["children"]
        );
    }

    #[test]
    fn explicitly_removed_descendants_stay_removed() {
        let mut file = fixture();
        apply(
            &mut file,
            &json!({"nodes":{"remove":["A","C"],"upsert":{"B":{"type":"frame","parent":"P"}}}}),
        )
        .unwrap();
        assert_eq!(
            file["pages"][0]["children"],
            json!([{"id":"B","type":"frame","children":[]}])
        );
    }

    #[test]
    fn invalid_destinations_and_cycles_reject_the_entire_patch() {
        for upserts in [
            json!({"B":{"parent":"missing"}}),
            json!({"B":{"parent":"B"}}),
            json!({"B":{"parent":"C"}}),
            json!({"B":{"parent":"new"},"new":{"parent":"B"}}),
            json!({"B":{"parent":"new"},"new":{"parent":"missing"}}),
        ] {
            let before = fixture();
            let mut file = before.clone();
            let patch = json!({"file":{"name":"Must not commit"},"pages":{"upsert":{"new-page":{"name":"Must not commit"}}},"nodes":{"upsert":upserts},"comments":{"upsert":{"new":{"id":"new"}}}});
            assert!(apply(&mut file, &patch).is_err());
            assert_eq!(
                file, before,
                "Failed patches must preserve all existing content"
            );
        }
    }

    #[test]
    fn move_to_removed_destination_rejects_atomically() {
        let before = fixture();
        let mut file = before.clone();
        assert!(apply(
            &mut file,
            &json!({"pages":{"remove":["Q"]},"nodes":{"upsert":{"B":{"parent":"Q"}}}})
        )
        .is_err());
        assert_eq!(file, before);
    }

    #[test]
    fn parent_upserts_resolve_independently_of_map_order() {
        let mut file = fixture();
        apply(&mut file,&json!({"nodes":{"remove":["A"],"upsert":{"B":{"type":"frame","parent":"Z"},"Z":{"type":"frame","parent":"P"}}}})).unwrap();
        assert_eq!(file["pages"][0]["children"][0]["id"], "Z");
        assert_eq!(
            file["pages"][0]["children"][0]["children"][0]["children"][0]["text"],
            "Keep this text"
        );
    }

    #[test]
    fn replacing_a_removed_page_does_not_revive_its_old_children() {
        let mut file = fixture();
        apply(
            &mut file,
            &json!({"pages":{"remove":["P"],"upsert":{"P":{"name":"Replacement"}}}}),
        )
        .unwrap();
        let page = file["pages"]
            .as_array()
            .unwrap()
            .iter()
            .find(|p| p["id"] == "P")
            .unwrap();
        assert_eq!(page["children"], json!([]));
    }

    #[test]
    fn pruned_diffs_replay_moves_nesting_reorders_and_deletes_exactly() {
        let base = json!({"id":"file","name":"F","comments":[],"pages":[
            {"id":"P","name":"Page","children":[
                {"id":"A","type":"frame","children":[
                    {"id":"B","type":"frame","children":[{"id":"C","type":"text","text":"c","children":[]}]},
                    {"id":"D","type":"text","text":"d","children":[]}
                ]},
                {"id":"E","type":"frame","children":[{"id":"F","type":"text","text":"f","children":[]}]}
            ]},
            {"id":"Q","name":"Other","children":[]}
        ]});
        let take = |f: &mut Value, path: &[usize]| -> Value {
            let mut n = &mut f["pages"][path[0]];
            for i in &path[1..path.len() - 1] {
                n = &mut n["children"][*i];
            }
            n["children"].as_array_mut().unwrap().remove(path[path.len() - 1])
        };
        let mut edits: Vec<Value> = vec![];
        // Unchanged subtree B moves under another frame; its child C must come along.
        let mut e = base.clone();
        let b = take(&mut e, &[0, 0, 0]);
        e["pages"][0]["children"][1]["children"].as_array_mut().unwrap().push(b);
        edits.push(e);
        // Subtree moves to another page.
        let mut e = base.clone();
        let a = take(&mut e, &[0, 0]);
        e["pages"][1]["children"].as_array_mut().unwrap().push(a);
        edits.push(e);
        // Siblings reorder, a deep rename, and a subtree delete.
        let mut e = base.clone();
        e["pages"][0]["children"][0]["children"].as_array_mut().unwrap().reverse();
        e["pages"][0]["children"][1]["children"][0]["text"] = json!("changed");
        edits.push(e);
        let mut e = base.clone();
        take(&mut e, &[0, 0, 0]);
        edits.push(e);
        for after in edits {
            let mut replay = base.clone();
            apply(&mut replay, &diff(&base, &after)).unwrap();
            assert_eq!(replay, after);
            let mut back = after.clone();
            apply(&mut back, &diff(&after, &base)).unwrap();
            assert_eq!(back, base);
        }
        assert!(diff(&base, &base.clone()).is_null());
    }

    #[test]
    fn in_place_edits_match_a_full_rebuild_byte_for_byte() {
        let before = json!({"id":"file","name":"F","comments":[{"id":"c1","text":"hi"}],"pages":[
            {"id":"P","name":"Page","background":"#000","children":[
                {"id":"A","type":"frame","name":"A","styles":{"width":"10px"},"children":[
                    {"id":"B","type":"text","name":"B","text":"old","children":[]}
                ]},
                {"id":"D","type":"frame","name":"D","children":[]}
            ]}
        ]});
        let mut after = before.clone();
        after["name"] = json!("Renamed file");
        after["pages"][0]["name"] = json!("Renamed page");
        after["pages"][0]["children"][0]["styles"]["width"] = json!("20px");
        after["pages"][0]["children"][0]["children"][0]["text"] = json!("new");
        after["comments"] = json!([{"id":"c1","text":"edited"},{"id":"c2","text":"new"}]);
        let patch = diff(&before, &after);
        let mut fast = before.clone();
        assert!(apply_in_place(&mut fast, &patch).unwrap(), "a field-only edit is applied in place");
        let mut full_patch = patch.clone();
        full_patch["children"]["P"] = json!(["A", "D"]);
        let mut full = before.clone();
        apply(&mut full, &full_patch).unwrap();
        assert_eq!(serde_json::to_string(&fast).unwrap(), serde_json::to_string(&full).unwrap());
        assert_eq!(fast, after);
        // Moves and invalid parents never take the in-place path, and leave the file untouched.
        let mut moved = before.clone();
        let b = moved["pages"][0]["children"][0]["children"].as_array_mut().unwrap().remove(0);
        moved["pages"][0]["children"][1]["children"].as_array_mut().unwrap().push(b);
        let mut copy = before.clone();
        let mut move_patch = diff(&before, &moved);
        move_patch["children"] = json!({});
        assert!(!apply_in_place(&mut copy, &move_patch).unwrap());
        assert_eq!(copy, before);
        let bad = json!({"nodes":{"upsert":{"B":{"id":"B"}}}});
        assert!(apply_in_place(&mut copy, &bad).is_err());
        assert_eq!(copy, before);
    }
}
