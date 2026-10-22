//! All 35 editor/MCP handlers. Native layout/export work is delegated to `render`.
use crate::{
    fonts, render,
    workspace::{array, find, locate, safe_filename, string, Located},
    AppState,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Map, Value};
use std::{
    collections::{BTreeMap, HashSet},
    io::Write,
    path::Path,
};

pub fn text(value: Value) -> Value {
    json!({"type":"text","text":value.as_str().map(str::to_owned).unwrap_or_else(||serde_json::to_string_pretty(&value).unwrap())})
}
pub fn header(file: &Value) -> Value {
    let tokens = if array(&file["tokens"]).is_empty() {
        String::new()
    } else {
        serde_json::to_string(&file["tokens"]).unwrap()
    };
    let mut hash = 0x811c9dc5u32;
    for ch in tokens.encode_utf16() {
        hash ^= ch as u32;
        hash = hash.wrapping_mul(0x01000193);
    }
    text(
        json!({"file":{"id":file["id"],"name":file["name"]},"contentHash":{"tokens":format!("{hash:08x}")}}),
    )
}
pub fn component(node: &Value) -> &'static str {
    match string(&node["type"]) {
        "text" => "Text",
        "rectangle" => "Rectangle",
        "svg" => "SVG",
        "svg-element" => "SVGVisualElement",
        _ => "Frame",
    }
}
fn parent_id(found: &Located<'_>) -> String {
    if found.parent["id"] == found.page["id"] {
        format!("root_node_{}", string(&found.page["id"]))
    } else {
        string(&found.parent["id"]).into()
    }
}
pub fn numeric(v: &Value) -> Option<f64> {
    if let Some(n) = v.as_f64() {
        return Some(n);
    }
    let s = v.as_str()?.trim();
    static RE: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
    let re = RE.get_or_init(|| {
        regex::Regex::new(r"^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?").unwrap()
    });
    re.find(s)?.as_str().parse().ok()
}
fn round(n: f64) -> Value {
    json!((n * 100.).round() / 100.)
}
async fn geometry(state: &AppState, file: &Value, found: &Located<'_>) -> Value {
    let boxes = render::layout(file, string(&found.artboard["id"]), &state.assets_dir)
        .await
        .unwrap_or(json!({}));
    geometry_from(found, &boxes)
}
fn geometry_from(found: &Located<'_>, boxes: &Value) -> Value {
    let n = found.node;
    let b = boxes.get(string(&n["id"]));
    let p = &boxes[string(&found.parent["id"])];
    let ax = numeric(&found.artboard["styles"]["left"]).unwrap_or(0.);
    let ay = numeric(&found.artboard["styles"]["top"]).unwrap_or(0.);
    let dim = |k: &str| {
        b.and_then(|b| b[k].as_f64())
            .filter(|v| n["type"] != "svg-element" || *v != 0.)
            .map(round)
            .unwrap_or(Value::Null)
    };
    let xy = |k: &str, offset: f64| {
        b.and_then(|b| b[k].as_f64())
            .map(|v| round(v + offset))
            .unwrap_or(Value::Null)
    };
    json!({"id":n["id"],"name":n["name"],"component":component(n),"width":dim("width"),"height":dim("height"),"worldX":xy("x",ax),"worldY":xy("y",ay),"x":if n["type"]=="artboard"{json!(ax)}else{xy("x",-numeric(&p["x"]).unwrap_or(0.))},"y":if n["type"]=="artboard"{json!(ay)}else{xy("y",-numeric(&p["y"]).unwrap_or(0.))}})
}
async fn basic_info(state: &AppState, file: &Value, pid: Option<&str>) -> Result<Value, String> {
    let page = sheet_core::page(file, pid)
        .ok_or_else(|| format!("Page not found: {}", pid.unwrap_or("null")))?;
    let mut artboards = Vec::new();
    for n in array(&page["children"]) {
        let boxes = render::layout(file, string(&n["id"]), &state.assets_dir)
            .await
            .unwrap_or(json!({}));
        let b = &boxes[string(&n["id"])];
        artboards.push(json!({"id":n["id"],"name":n["name"],"childCount":array(&n["children"]).len(),"width":numeric(&b["width"]).or_else(||numeric(&n["styles"]["width"])),"height":numeric(&b["height"]).or_else(||numeric(&n["styles"]["height"])),"worldX":numeric(&n["styles"]["left"]).unwrap_or(0.),"worldY":numeric(&n["styles"]["top"]).unwrap_or(0.)}));
    }
    let mut families = Vec::new();
    for n in sheet_core::walk(file) {
        if let Some(f) = n["styles"]["fontFamily"].as_str() {
            if !f.contains("var(") {
                let f = fonts::display_family(f);
                if !families.contains(&f) {
                    families.push(f);
                }
            }
        }
    }
    Ok(
        json!({"fileName":file["name"],"pageName":page["name"],"pageId":page["id"],"url":format!("{}/?file={}&page={}",state.origin,string(&file["id"]),string(&page["id"])),"rootNodeId":format!("root_node_{}",string(&page["id"])),"nodeCount":sheet_core::walk(file).len()+1,"artboardCount":array(&page["children"]).len(),"artboards":artboards,"pages":array(&file["pages"]).iter().map(|p|json!({"id":p["id"],"name":p["name"],"isActive":p["id"]==file["activePageId"]})).collect::<Vec<_>>(),"fontFamilies":families,"tokens":{"items":array(&file["tokens"]).iter().map(|t|json!({"name":t["name"],"type":t["type"],"value":t["value"]})).collect::<Vec<_>>()}}),
    )
}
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
pub async fn call(
    state: &AppState,
    name: &str,
    a: &Value,
    source: &str,
) -> Result<Vec<Value>, String> {
    if MUTATIONS.contains(&name) {
        let result = state.apply(name, a, source).await?;
        let file = state
            .workspace
            .lock()
            .await
            .get_file(a["fileId"].as_str())?;
        return Ok(vec![header(&file), text(result)]);
    }
    match name {
        "get_guide" => {
            let guides: Value = serde_json::from_str(include_str!("guides.json")).unwrap();
            let topic = string(&a["topic"]);
            return Ok(vec![text(guides.get(topic).cloned().unwrap_or_else(
                || {
                    json!(format!(
                        "Unknown topic \"{topic}\". Available: {}",
                        guides
                            .as_object()
                            .unwrap()
                            .keys()
                            .cloned()
                            .collect::<Vec<_>>()
                            .join(", ")
                    ))
                },
            ))]);
        }
        "list_files" => {
            let all = state.workspace.lock().await.list();
            let limit = a["limit"].as_u64().unwrap_or(50).min(200) as usize;
            let files:Vec<_>=all.iter().take(limit).map(|f|{let stamp=|key:&str|chrono::DateTime::parse_from_rfc3339(string(&f[key])).map(|d|json!(d.timestamp_millis())).unwrap_or(Value::Null);let mut out=json!({"id":f["id"],"name":f["name"],"updatedAt":stamp("updatedAt"),"createdAt":stamp("createdAt")});if f["isOpen"]==true{out["open"]=json!(true);out["active"]=json!(true);}out}).collect();
            let mut out = json!({"teamId":"local","teamName":"This computer","files":files,"count":all.len()});
            if all.len() > limit {
                out["truncated"] = json!(true);
                out["truncatedMessage"]=json!(format!("Showing first {limit} of {} files. Pass a larger limit (up to 200) to see more.",all.len()));
            }
            return Ok(vec![text(out)]);
        }
        "create_file" => {
            let file = state
                .workspace
                .lock()
                .await
                .create_file(a["name"].as_str(), a["cloneFileId"].as_str())?;
            return Ok(vec![
                header(&file),
                text(json!({"fileId":file["id"],"name":file["name"]})),
            ]);
        }
        "get_font_family_info" => {
            let info = state.fonts.info(array(&a["familyNames"])).await;
            let mut found = Map::new();
            let mut errors = Vec::new();
            for (k, v) in info["fontsPerFamily"].as_object().unwrap() {
                if array(v).is_empty() {
                    errors.push(format!("Font family \"{k}\" is not available."));
                } else {
                    let mut v = v.clone();
                    for f in v.as_array_mut().unwrap() {
                        f.as_object_mut().unwrap().remove("source");
                    }
                    found.insert(k.clone(), v);
                }
            }
            let mut out = json!({});
            if !errors.is_empty() {
                out["errors"] = json!(errors);
            }
            if !found.is_empty() {
                out["fontsPerFamily"] = json!(found);
            }
            return Ok(vec![text(out)]);
        }
        "open_file" => {
            let target = state
                .workspace
                .lock()
                .await
                .open_reference(string(&a["fileId"]), a["pageId"].as_str())?;
            let file = state
                .workspace
                .lock()
                .await
                .get_file(target["fileId"].as_str())?;
            let mut info = basic_info(state, &file, None).await?;
            if !array(&target["nodeIds"]).is_empty() {
                let mut url =
                    url::Url::parse(&format!("{}/", state.origin)).map_err(|e| e.to_string())?;
                url.query_pairs_mut()
                    .append_pair("file", string(&file["id"]));
                let mut selected = Vec::new();
                for id in array(&target["nodeIds"]) {
                    let f = find(&file, string(id))?;
                    url.query_pairs_mut().append_pair("node", string(id));
                    selected.push(json!({"id":id,"name":f.node["name"],"component":component(f.node),"pageId":f.page["id"],"artboardId":f.artboard["id"],"artboardName":f.artboard["name"]}));
                }
                info["url"] = json!(url.as_str());
                info["selectedNodes"] = json!(selected);
            }
            return Ok(vec![header(&file), text(info)]);
        }
        _ => {}
    }
    let file = state
        .workspace
        .lock()
        .await
        .get_file(a["fileId"].as_str())?;
    let id = string(&a["nodeId"]);
    let result = match name {
        "get_basic_info" => basic_info(state, &file, a["pageId"].as_str()).await?,
        "get_selection" => {
            let mut selected = Vec::new();
            for id in array(&file["selection"]) {
                if let Some(f) = locate(&file, string(id)) {
                    let mut g = geometry(state, &file, &f).await;
                    g["artboardId"] = f.artboard["id"].clone();
                    g["artboardName"] = f.artboard["name"].clone();
                    g["parentId"] = json!(parent_id(&f));
                    g["childCount"] = json!(array(&f.node["children"]).len());
                    selected.push(g);
                }
            }
            json!({"count":selected.len(),"selectedNodes":selected})
        }
        "get_node_info" => {
            let f = find(&file, id)?;
            let n = f.node;
            let mut g = geometry(state, &file, &f).await;
            let fields = json!({"isVisible":n["hidden"]!=true && n["styles"]["display"]!="none","isLocked":n["locked"]==true,"parentId":parent_id(&f),"childIds":array(&n["children"]).iter().map(|n|n["id"].clone()).collect::<Vec<_>>(),"childCount":array(&n["children"]).len(),"artboardId":if n["type"]=="artboard"{Value::Null}else{f.artboard["id"].clone()},"textContent":if n["type"]=="text"{n["text"].clone()}else{Value::Null}});
            g.as_object_mut()
                .unwrap()
                .extend(fields.as_object().unwrap().clone());
            g
        }
        "get_children" => {
            let target = if let Some(found) = locate(&file, id) {
                found.node
            } else if id == "root" {
                sheet_core::page(&file, None).ok_or("Page not found")?
            } else if let Some(pid) = id.strip_prefix("root_node_") {
                sheet_core::page(&file, Some(pid))
                    .ok_or_else(|| format!("Page not found: {pid}"))?
            } else {
                array(&file["pages"])
                    .iter()
                    .find(|p| p["id"] == id)
                    .ok_or_else(|| format!("Node not found: {id}"))?
            };
            let mut children = Vec::new();
            for c in array(&target["children"]) {
                let found = find(&file, string(&c["id"]))?;
                let g = geometry(state, &file, &found).await;
                children.push(json!({"id":c["id"],"name":c["name"],"component":component(c),"childCount":array(&c["children"]).len(),"worldX":g["worldX"],"worldY":g["worldY"],"x":g["x"],"y":g["y"]}));
            }
            json!({"count":children.len(),"children":children})
        }
        "get_tree_summary" => {
            let f = find(&file, id)?;
            let depth = a["depth"].as_f64().unwrap_or(3.).min(10.) as i32;
            let boxes = render::layout(&file, string(&f.artboard["id"]), &state.assets_dir)
                .await
                .unwrap_or(json!({}));
            json!({"summary":tree_summary(f.node,depth,&boxes),"nodeId":id,"depth":depth})
        }
        "get_computed_styles" => {
            let mut styles = Map::new();
            for id in array(&a["nodeIds"]) {
                let n = find(&file, string(id))?.node;
                let mut s = n["styles"].as_object().cloned().unwrap_or_default();
                if let Some(f) = s.get("fontFamily").and_then(Value::as_str) {
                    s.insert("fontFamily".into(), json!(fonts::font_stack(f)));
                }
                if n["type"] == "text" && !s.contains_key("whiteSpace") {
                    s.insert("whiteSpace".into(), json!("pre-wrap"));
                }
                if n["type"] == "artboard" && !s.contains_key("overflow") {
                    s.insert("overflow".into(), json!("clip"));
                }
                if n["type"] == "svg" && n["svg"]["styleSize"] != true {
                    s.remove("width");
                    s.remove("height");
                }
                if let Some(n) = s
                    .get("fontWeight")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty() && s.bytes().all(|c| c.is_ascii_digit()))
                    .and_then(|s| s.parse::<u64>().ok())
                {
                    s.insert("fontWeight".into(), json!(n));
                }
                styles.insert(string(id).into(), json!(s));
            }
            json!({"styles":styles})
        }
        "get_jsx" => json!(sheet_core::render::to_jsx_with_format(
            &file,
            id,
            a["format"].as_str().unwrap_or("tailwind")
        )?),
        "get_screenshot" => {
            let found = find(&file, id)?;
            let mut scale = a["scale"].as_f64().unwrap_or(1.);
            if !scale.is_finite() || scale <= 0. {
                return Err("Scale must be positive".into());
            }
            let boxes =
                render::layout(&file, string(&found.artboard["id"]), &state.assets_dir).await?;
            if let (Some(w), Some(h)) =
                (numeric(&boxes[id]["width"]), numeric(&boxes[id]["height"]))
            {
                scale = scale.min(2000. / w.max(h));
            }
            let bytes = render::export(&file, id, "jpg", scale, &state.assets_dir).await?;
            let (data, _, _) = ai_image(&bytes, 2000)?;
            return Ok(vec![
                header(&file),
                json!({"type":"image","mimeType":"image/jpeg","data":STANDARD.encode(data)}),
            ]);
        }
        "get_fill_image" => {
            let n = find(&file, id)?.node;
            if n["type"] == "svg" {
                return Ok(vec![header(&file),text(json!(format!("Node \"{id}\" is an SVG, not an image fill. Use get_jsx to read the drawing.")))]);
            }
            let re = regex::Regex::new(r#"url\(\s*['"]?([^'")]+)['"]?\s*\)"#).unwrap();
            let Some(c) = re.captures(string(&n["styles"]["backgroundImage"])) else {
                return Ok(vec![
                    header(&file),
                    text(json!(format!(
                        "Node \"{id}\" exists but does not have an image fill."
                    ))),
                ]);
            };
            let url = c[1].to_owned();
            let bytes =
                if let Some(path) = url.strip_prefix(&format!("{}/file-assets/", state.origin)) {
                    let parts: Vec<_> = path.split('/').collect();
                    if parts.len() != 2 {
                        return Err("Invalid asset URL".into());
                    }
                    state
                        .assets
                        .read(parts[0], parts[1])?
                        .ok_or("Image asset not found")?
                        .0
                } else {
                    state.assets.fetch(&url).await?.0
                };
            let (data, original, size) = fill_image(state, &bytes).await?;
            return Ok(vec![
                header(&file),
                json!({"type":"image","mimeType":"image/jpeg","data":STANDARD.encode(data)}),
                text(
                    json!({"nodeId":id,"url":url,"width":size.0,"height":size.1,"originalWidth":original.0,"originalHeight":original.1}),
                ),
            ]);
        }
        "find_nodes" => find_nodes(&file, a)?,
        "get_tokens" => {
            let items: Vec<_> = array(&file["tokens"])
                .iter()
                .filter(|t| {
                    a["namePattern"]
                        .as_str()
                        .is_none_or(|p| wildcard(p, string(&t["name"])))
                        && (array(&a["types"]).is_empty()
                            || array(&a["types"]).contains(&t["type"]))
                })
                .cloned()
                .collect();
            match a["format"].as_str().unwrap_or("json") {
                "css" => {
                    let mut f = file.clone();
                    f["tokens"] = json!(items);
                    let css = sheet_core::render::token_css(&f);
                    json!(if css.is_empty() {
                        ":root{}".into()
                    } else {
                        css
                    })
                }
                "tailwind" => json!(format!(
                    "@theme {{\n{}\n}}",
                    items
                        .iter()
                        .map(|t| format!(
                            "  {}: {};",
                            string(&t["name"]),
                            value_string(&t["value"])
                        ))
                        .collect::<Vec<_>>()
                        .join("\n")
                )),
                _ => {
                    json!({"tokens":items.iter().map(|t|{let mut out=json!({"name":t["name"],"type":t["type"],"value":t["value"]});if t["description"].as_str().is_some_and(|s|!s.is_empty()){out["description"]=t["description"].clone();}out}).collect::<Vec<_>>()})
                }
            }
        }
        "export" => {
            let video = a["type"] == "video";
            let pg = sheet_core::page(&file, a["pageId"].as_str()).ok_or("Page not found")?;
            let targets = if a["nodes"] == "nodes-with-exports-only" {
                let mut t = Map::new();
                for n in sheet_core::walk(&file) {
                    if !array(&n["exports"]).is_empty()
                        && locate(&file, string(&n["id"])).is_some_and(|f| f.page["id"] == pg["id"])
                    {
                        t.insert(string(&n["id"]).into(), n["exports"].clone());
                    }
                }
                t
            } else {
                a["nodes"]
                    .as_object()
                    .cloned()
                    .ok_or("Expected nodes to export")?
            };
            let mut exports = Vec::new();
            for (id, specs) in targets {
                let node = find(&file, &id)?.node;
                let defaults = vec![json!({"format":if video{"mp4"}else{"png"},"scale":"1x"})];
                let specs = if array(&specs).is_empty() {
                    &defaults[..]
                } else {
                    array(&specs)
                };
                for spec in specs {
                    let format = string(&spec["format"]);
                    if video != ["mp4", "webm"].contains(&format) {
                        return Err(if video {
                            format!("Video exports use mp4 or webm, not {format}")
                        } else {
                            format!("{format} is a video format; pass type: \"video\"")
                        });
                    }
                    let bytes = export_bytes(state, &file, &id, spec).await?;
                    let name = format!(
                        "{}{}.{format}",
                        string(&node["name"]),
                        if specs.len() > 1 {
                            format!(" {}", string(&spec["scale"]))
                        } else {
                            String::new()
                        }
                    );
                    let path = save_download(&state.paths.exports, &name, &bytes)?;
                    exports.push(json!({"nodeId":id,"filePath":path}));
                }
            }
            state.workspace.lock().await.log(json!({"name":"export","source":source,"detail":format!("{} file(s)",exports.len())}));
            json!({"exports":exports})
        }
        "export_combined_pdf" => {
            let mut nodes = Vec::new();
            for id in array(&a["nodeIds"]) {
                nodes.push(find(&file, string(id))?.node);
            }
            nodes.sort_by(|a, b| {
                numeric(&a["styles"]["top"])
                    .unwrap_or(0.)
                    .total_cmp(&numeric(&b["styles"]["top"]).unwrap_or(0.))
                    .then(
                        numeric(&a["styles"]["left"])
                            .unwrap_or(0.)
                            .total_cmp(&numeric(&b["styles"]["left"]).unwrap_or(0.)),
                    )
            });
            let mut pdfs = Vec::new();
            for n in &nodes {
                pdfs.push(
                    render::export(&file, string(&n["id"]), "pdf", 1., &state.assets_dir).await?,
                );
            }
            let bytes = combine_pdfs(pdfs)?;
            let path = save_download(
                &state.paths.exports,
                &format!("{}.pdf", string(&file["name"])),
                &bytes,
            )?;
            json!({"filePath":path,"pageCount":nodes.len()})
        }
        "list_comment_threads" => list_comments(&file, a),
        "get_comment_thread" => {
            let c = array(&file["comments"])
                .iter()
                .find(|c| c["id"] == a["commentThreadId"])
                .ok_or_else(|| {
                    format!(
                        "Comment thread not found: {}",
                        string(&a["commentThreadId"])
                    )
                })?;
            json!({"commentThreadId":c["id"],"status":c["status"],"pageId":c["pageId"],"nodeId":c["nodeId"],"nodeName":locate(&file,string(&c["nodeId"])).map(|f|f.node["name"].clone()),"createdAt":c["createdAt"],"updatedAt":c["updatedAt"],"messages":array(&c["messages"]).iter().map(|m|json!({"messageId":m["id"],"authorUserId":m["authorUserId"],"authorName":m["author"],"text":m["text"],"createdAt":m["createdAt"],"reactions":[],"attachments":[]})).collect::<Vec<_>>()})
        }
        "list_comment_thread_authors" => {
            let mut authors = Map::new();
            for c in array(&file["comments"]) {
                if !a["pageId"].is_null() && a["pageId"] != c["pageId"] {
                    continue;
                }
                for (i, m) in array(&c["messages"]).iter().enumerate() {
                    let id = string(&m["authorUserId"]);
                    let author=authors.entry(id).or_insert_with(||json!({"userId":m["authorUserId"],"displayName":m["author"],"threadCount":0,"messageCount":0,"lastActivityAt":m["createdAt"]}));
                    author["messageCount"] =
                        json!(author["messageCount"].as_u64().unwrap_or(0) + 1);
                    if i == 0 {
                        author["threadCount"] =
                            json!(author["threadCount"].as_u64().unwrap_or(0) + 1);
                    }
                    if string(&m["createdAt"]) > string(&author["lastActivityAt"]) {
                        author["lastActivityAt"] = m["createdAt"].clone();
                    }
                }
            }
            json!({"count":authors.len(),"authors":authors.values().collect::<Vec<_>>()})
        }
        "finish_working_on_nodes" => {
            let working: Vec<_> = if array(&a["nodeIds"]).is_empty() {
                vec![]
            } else {
                array(&file["working"])
                    .iter()
                    .filter(|id| !array(&a["nodeIds"]).contains(id))
                    .cloned()
                    .collect()
            };
            state
                .workspace
                .lock()
                .await
                .set_meta(file["id"].as_str(), &json!({"working":working}))?;
            json!("OK")
        }
        _ => return Err(format!("Unknown tool: {name}")),
    };
    Ok(vec![header(&file), text(result)])
}

fn value_string(v: &Value) -> String {
    v.as_str()
        .map(str::to_owned)
        .unwrap_or_else(|| v.to_string())
}
pub fn wildcard(pattern: &str, value: &str) -> bool {
    let re = format!(
        "(?is)^{}$",
        pattern
            .split('*')
            .map(regex::escape)
            .collect::<Vec<_>>()
            .join(".*")
    );
    regex::Regex::new(&re).is_ok_and(|r| r.is_match(value))
}
fn kebab(value: &str) -> String {
    let mut out = String::new();
    for c in value.chars() {
        if c.is_ascii_uppercase() {
            out.push('-');
            out.push(c.to_ascii_lowercase());
        } else {
            out.push(c);
        }
    }
    out
}
fn find_nodes(file: &Value, a: &Value) -> Result<Value, String> {
    let mut ids = None;
    if let Some(root) = a["nodeId"].as_str() {
        let root = find(file, root)?.node;
        fn collect(n: &Value, set: &mut HashSet<String>) {
            set.insert(string(&n["id"]).into());
            for c in array(&n["children"]) {
                collect(c, set);
            }
        }
        let mut set = HashSet::new();
        collect(root, &mut set);
        ids = Some(set);
    }
    let filters: Vec<_> = array(&a["filters"])
        .iter()
        .map(|f| {
            let mut value = f["styleValue"].as_str().unwrap_or("").to_owned();
            if value.starts_with("--") {
                value = format!("var({value})");
            }
            if !value.is_empty() && !value.contains('*') && !value.starts_with("var(") {
                let n = sheet_core::normalize_styles(&json!({"color":value}));
                if let Some(v) = n["color"].as_str() {
                    value = v.into();
                }
            }
            (string(&f["styleName"]).to_owned(), value)
        })
        .collect();
    let tokens: BTreeMap<_, _> = array(&file["tokens"])
        .iter()
        .map(|t| {
            (
                format!("var({})", string(&t["name"])),
                value_string(&t["value"]).to_uppercase(),
            )
        })
        .collect();
    let mut matches = Vec::new();
    for n in sheet_core::walk(file) {
        if ids
            .as_ref()
            .is_some_and(|ids| !ids.contains(string(&n["id"])))
        {
            continue;
        }
        if ids.is_none()
            && a["pageId"]
                .as_str()
                .is_some_and(|p| locate(file, string(&n["id"])).is_none_or(|f| f.page["id"] != p))
        {
            continue;
        }
        if let Some(pattern) = a["textValue"].as_str().filter(|s| !s.is_empty()) {
            if n["type"] != "text" || !wildcard(pattern, string(&n["text"])) {
                continue;
            }
        }
        let mut matched = Map::new();
        let mut ok = true;
        for (name, value) in &filters {
            let hit = n["styles"].as_object().and_then(|s| {
                s.iter().find(|(k, v)| {
                    (name.is_empty() || wildcard(name, k) || wildcard(name, &kebab(k)))
                        && (value.is_empty()
                            || wildcard(value, &value_string(v))
                            || value.eq_ignore_ascii_case(&value_string(v))
                            || tokens
                                .get(&value_string(v))
                                .is_some_and(|t| t == &value.to_uppercase()))
                })
            });
            if let Some((k, v)) = hit {
                matched.insert(k.clone(), v.clone());
            } else {
                ok = false;
                break;
            }
        }
        if ok {
            let mut matched: Vec<_> = matched
                .iter()
                .map(|(k, v)| json!({"styleName":k,"styleValue":v}))
                .collect();
            if a["textValue"].as_str().is_some_and(|s| !s.is_empty()) {
                matched.push(json!({"textValue":n["text"]}));
            }
            matches.push(
                json!({"id":n["id"],"name":n["name"],"component":component(n),"matched":matched}),
            );
        }
    }
    let count = matches.len();
    matches.truncate(500);
    Ok(json!({"nodes":matches,"count":count}))
}
fn tree_summary(node: &Value, depth: i32, boxes: &Value) -> String {
    let size = boxes.get(string(&node["id"]));
    let dim = |key: &str| {
        size.and_then(|s| numeric(&s[key]))
            .filter(|v| node["type"] != "svg-element" || *v != 0.)
            .map(|v| format!("{:.0}", v.round()))
            .unwrap_or("?".into())
    };
    let mut label = format!(
        "{} \"{}\" ({}) {}×{}{}",
        component(node),
        string(&node["name"]),
        string(&node["id"]),
        dim("width"),
        dim("height"),
        if node["hidden"] == true {
            " hidden"
        } else {
            ""
        }
    );
    if node["type"] == "text" {
        let t = string(&node["text"]);
        label.push_str(&format!(
            " \"{}{}\"",
            t.chars().take(40).collect::<String>(),
            if t.chars().count() > 40 { "…" } else { "" }
        ));
    }
    let children = array(&node["children"]);
    if !children.is_empty() {
        if depth <= 0 {
            label.push_str(&format!("\n  ... {} children", children.len()));
        } else {
            for c in children {
                for line in tree_summary(c, depth - 1, boxes).lines() {
                    label.push_str("\n  ");
                    label.push_str(line);
                }
            }
        }
    }
    label
}
fn list_comments(file: &Value, a: &Value) -> Value {
    let status = a["status"].as_str().unwrap_or("open");
    let page = a["pageId"].as_str().or_else(|| {
        if a["currentPageOnly"] == true {
            file["activePageId"].as_str()
        } else {
            None
        }
    });
    let me = |s: &str| {
        if s == "current-user" {
            "local-user".to_owned()
        } else {
            s.to_owned()
        }
    };
    let search = a["search"].as_str().unwrap_or("").to_lowercase();
    let mut threads: Vec<_> = array(&file["comments"])
        .iter()
        .filter(|c| {
            let messages = array(&c["messages"]);
            (status == "all" || c["status"] == status)
                && page.is_none_or(|p| c["pageId"] == p)
                && a["nodeId"].as_str().is_none_or(|id| c["nodeId"] == id)
                && a["threadAuthorUserId"]
                    .as_str()
                    .is_none_or(|id| c["messages"][0]["authorUserId"] == me(id))
                && a["participantUserId"]
                    .as_str()
                    .is_none_or(|id| messages.iter().any(|m| m["authorUserId"] == me(id)))
                && (search.is_empty()
                    || messages
                        .iter()
                        .take(if a["searchScope"] == "first-message" {
                            1
                        } else {
                            usize::MAX
                        })
                        .any(|m| {
                            string(&m["text"]).to_lowercase().contains(&search)
                                || string(&m["author"]).to_lowercase().contains(&search)
                        }))
        })
        .collect();
    let field = a["sortField"].as_str().unwrap_or("page");
    threads.sort_by(|x, y| {
        let ord = if field == "page" {
            let pi = |c: &Value| {
                array(&file["pages"])
                    .iter()
                    .position(|p| p["id"] == c["pageId"])
            };
            pi(x)
                .cmp(&pi(y))
                .then(string(&x["createdAt"]).cmp(string(&y["createdAt"])))
        } else {
            string(&x[field]).cmp(string(&y[field]))
        };
        if a["sortDirection"] == "desc" {
            ord.reverse()
        } else {
            ord
        }
    });
    let count = threads.len();
    let offset = a["offset"].as_u64().unwrap_or(0) as usize;
    let limit = a["limit"].as_u64().unwrap_or(50) as usize;
    let preview = a["previewLength"].as_u64().unwrap_or(240) as usize;
    json!({"commentThreads":threads.into_iter().skip(offset).take(limit).map(|c|json!({"commentThreadId":c["id"],"status":c["status"],"pageId":c["pageId"],"nodeId":c["nodeId"],"nodeName":locate(file,string(&c["nodeId"])).map(|f|f.node["name"].clone()),"authorUserId":c["messages"][0]["authorUserId"],"authorName":c["messages"][0]["author"],"preview":string(&c["messages"][0]["text"]).chars().take(preview).collect::<String>(),"replyCount":array(&c["messages"]).len().saturating_sub(1),"createdAt":c["createdAt"],"updatedAt":c["updatedAt"]})).collect::<Vec<_>>(),"count":count,"offset":offset})
}

pub async fn export_bytes(
    state: &AppState,
    file: &Value,
    node_id: &str,
    spec: &Value,
) -> Result<Vec<u8>, String> {
    let found = find(file, node_id)?;
    let format = spec["format"].as_str().unwrap_or("png");
    if ![
        "png", "jpg", "jpeg", "webp", "avif", "svg", "pdf", "mp4", "webm",
    ]
    .contains(&format)
    {
        return Err(format!("Unsupported export format: {format}"));
    }
    let raw = spec["scale"].as_str().unwrap_or("1x");
    let re = regex::Regex::new(r"^(\d+(?:\.\d+)?)(x|w|h|p)$").unwrap();
    let m = re
        .captures(raw)
        .ok_or_else(|| format!("Invalid scale \"{raw}\". Use 1x, 2x, 512w, 720h or 1080p."))?;
    let v: f64 = m[1].parse().map_err(|_| "Invalid scale")?;
    let scale = if &m[2] == "x" {
        v
    } else {
        let boxes = render::layout(file, string(&found.artboard["id"]), &state.assets_dir).await?;
        let w = numeric(&boxes[node_id]["width"]).ok_or("Node width unavailable")?;
        let h = numeric(&boxes[node_id]["height"]).ok_or("Node height unavailable")?;
        match &m[2] {
            "w" => v / w,
            "h" => v / h,
            _ => v / w.min(h),
        }
    };
    if !scale.is_finite() || scale <= 0. {
        return Err("Export scale must be positive".into());
    }
    if ["mp4", "webm"].contains(&format) {
        render::export_video(
            file,
            node_id,
            format,
            scale,
            spec["durationSeconds"].as_f64().unwrap_or(10.),
            30,
            &state.assets_dir,
        )
        .await
    } else {
        render::export(file, node_id, format, scale, &state.assets_dir).await
    }
}
fn save_download(dir: &Path, name: &str, bytes: &[u8]) -> Result<String, String> {
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let safe = safe_filename(name);
    let path = Path::new(&safe);
    let ext = path.extension().and_then(|s| s.to_str()).unwrap_or("");
    let stem = path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("Untitled");
    for n in 1..100_000 {
        let target = dir.join(if n == 1 {
            safe.clone()
        } else {
            format!("{stem} {n}.{ext}")
        });
        match std::fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(&target)
        {
            Ok(mut f) => {
                if let Err(e) = f.write_all(bytes).and_then(|_| f.sync_all()) {
                    let _ = std::fs::remove_file(&target);
                    return Err(e.to_string());
                }
                return Ok(target.to_string_lossy().into_owned());
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(e.to_string()),
        }
    }
    Err("Could not allocate an export filename".into())
}
fn ai_image(bytes: &[u8], max_edge: u32) -> Result<(Vec<u8>, (u32, u32), (u32, u32)), String> {
    use image::GenericImageView;
    let mut reader = image::ImageReader::new(std::io::Cursor::new(bytes))
        .with_guessed_format()
        .map_err(|e| e.to_string())?;
    let mut limits = image::Limits::default();
    limits.max_alloc = Some(256 * 1024 * 1024);
    reader.limits(limits);
    let mut img = reader
        .decode()
        .map_err(|e| format!("Could not decode image: {e}"))?;
    let original = img.dimensions();
    if original.0 > max_edge || original.1 > max_edge {
        img = img.resize(max_edge, max_edge, image::imageops::FilterType::Lanczos3);
    }
    let rgba = img.to_rgba8();
    let mut rgb = image::RgbImage::new(rgba.width(), rgba.height());
    for (x, y, pixel) in rgba.enumerate_pixels() {
        let alpha = pixel[3] as u32;
        rgb.put_pixel(
            x,
            y,
            image::Rgb(
                [0, 1, 2]
                    .map(|i| ((pixel[i] as u32 * alpha + 255 * (255 - alpha) + 127) / 255) as u8),
            ),
        );
    }
    let mut data = Vec::new();
    for quality in [90, 75, 60, 45] {
        data.clear();
        image::codecs::jpeg::JpegEncoder::new_with_quality(&mut data, quality)
            .encode_image(&rgb)
            .map_err(|e| e.to_string())?;
        if data.len() <= 3_500_000 {
            break;
        }
    }
    Ok((data, original, img.dimensions()))
}
async fn fill_image(
    state: &AppState,
    bytes: &[u8],
) -> Result<(Vec<u8>, (u32, u32), (u32, u32)), String> {
    match ai_image(bytes, 1568) {
        Ok(v) => return Ok(v),
        Err(error) => {
            let svg = std::str::from_utf8(bytes)
                .ok()
                .filter(|s| s.contains("<svg"));
            let (kind, width, height) = if let Some(svg) = svg {
                let tag = svg
                    .split_once("<svg")
                    .and_then(|(_, s)| s.split_once('>'))
                    .map(|(s, _)| s)
                    .ok_or("Invalid SVG image")?;
                let dimension = |key: &str| {
                    regex::Regex::new(&format!(r#"\b{key}\s*=\s*["']([0-9.]+)(?:px)?["']"#))
                        .ok()
                        .and_then(|r| r.captures(tag))
                        .and_then(|c| c[1].parse::<f64>().ok())
                };
                let view = regex::Regex::new(r#"viewBox\s*=\s*["']([^"']+)["']"#)
                    .unwrap()
                    .captures(tag)
                    .map(|c| {
                        c[1].split(|c: char| c.is_whitespace() || c == ',')
                            .filter(|s| !s.is_empty())
                            .filter_map(|s| s.parse::<f64>().ok())
                            .collect::<Vec<_>>()
                    })
                    .unwrap_or_default();
                (
                    "image/svg+xml",
                    dimension("width")
                        .or_else(|| view.get(2).copied())
                        .unwrap_or(300.),
                    dimension("height")
                        .or_else(|| view.get(3).copied())
                        .unwrap_or(150.),
                )
            } else if bytes
                .windows(4)
                .take(64)
                .any(|w| w == b"avif" || w == b"avis")
            {
                let at = bytes
                    .windows(4)
                    .position(|w| w == b"ispe")
                    .ok_or_else(|| error.clone())?;
                let width = bytes
                    .get(at + 8..at + 12)
                    .and_then(|b| b.try_into().ok())
                    .map(u32::from_be_bytes)
                    .ok_or_else(|| error.clone())?;
                let height = bytes
                    .get(at + 12..at + 16)
                    .and_then(|b| b.try_into().ok())
                    .map(u32::from_be_bytes)
                    .ok_or_else(|| error.clone())?;
                ("image/avif", width as f64, height as f64)
            } else {
                return Err(error);
            };
            if !width.is_finite()
                || !height.is_finite()
                || width <= 0.
                || height <= 0.
                || width > 1_000_000.
                || height > 1_000_000.
            {
                return Err("Invalid image dimensions".into());
            }
            let k = (1568. / width.max(height)).min(1.);
            let w = (width * k).round().max(1.) as u32;
            let h = (height * k).round().max(1.) as u32;
            let mut file = sheet_core::new_file("Image fill");
            file["pages"][0]["children"] = json!([{"id":"fill-image","type":"artboard","name":"Image fill","styles":{"width":format!("{w}px"),"height":format!("{h}px"),"backgroundColor":"#FFFFFF","backgroundImage":format!("url(\"data:{kind};base64,{}\")",STANDARD.encode(bytes)),"backgroundSize":"100% 100%","backgroundRepeat":"no-repeat"},"children":[]}]);
            let data = render::export(&file, "fill-image", "jpg", 1., &state.assets_dir).await?;
            let (data, _, size) = ai_image(&data, 1568)?;
            Ok((data, (width.round() as u32, height.round() as u32), size))
        }
    }
}
fn combine_pdfs(pdfs: Vec<Vec<u8>>) -> Result<Vec<u8>, String> {
    use lopdf::{dictionary, Document, Object};
    let mut output = Document::with_version("1.5");
    let pages_id = output.new_object_id();
    let mut children = Vec::new();
    let mut next = output.max_id + 1;
    for bytes in pdfs {
        let mut doc = Document::load_mem(&bytes).map_err(|e| e.to_string())?;
        doc.renumber_objects_with(next);
        next = doc.max_id + 1;
        for (_, id) in doc.get_pages() {
            let mut page = doc
                .get_object(id)
                .and_then(Object::as_dict)
                .map_err(|e| e.to_string())?
                .clone();
            for key in [b"Resources".as_slice(), b"MediaBox", b"CropBox", b"Rotate"] {
                if page.get(key).is_err() {
                    let mut parent = page.get(b"Parent").ok().and_then(|o| o.as_reference().ok());
                    let mut seen = HashSet::new();
                    while let Some(pid) = parent {
                        if !seen.insert(pid) {
                            break;
                        }
                        let p = doc
                            .get_object(pid)
                            .and_then(Object::as_dict)
                            .map_err(|e| e.to_string())?;
                        if let Ok(value) = p.get(key) {
                            page.set(key, value.clone());
                            break;
                        }
                        parent = p.get(b"Parent").ok().and_then(|o| o.as_reference().ok());
                    }
                }
            }
            page.set("Parent", pages_id);
            doc.objects.insert(id, Object::Dictionary(page));
            children.push(Object::Reference(id));
        }
        output.objects.extend(doc.objects);
    }
    output.max_id = next;
    output.objects.insert(
        pages_id,
        Object::Dictionary(
            dictionary! {"Type"=>"Pages","Kids"=>children.clone(),"Count"=>children.len()as i64},
        ),
    );
    let catalog = output.add_object(dictionary! {"Type"=>"Catalog","Pages"=>pages_id});
    output.trailer.set("Root", catalog);
    output.compress();
    let mut bytes = Vec::new();
    output.save_to(&mut bytes).map_err(|e| e.to_string())?;
    Ok(bytes)
}
