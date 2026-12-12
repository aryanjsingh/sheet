use crate::{
    api, canvas,
    dom::*,
    state::{self, array, string, strings},
};
use serde_json::{json, Value};
use std::{cell::RefCell, rc::Rc};
use wasm_bindgen::{closure::Closure, JsCast, JsValue};
use wasm_bindgen_futures::JsFuture;
use web_sys::{
    ClipboardEvent, Event, HtmlElement, HtmlImageElement, HtmlInputElement, KeyboardEvent,
    MouseEvent,
};
thread_local! {static CLIPBOARD: RefCell<Option<(String, Vec<String>, String)>> = const{RefCell::new(None)};}
fn ids() -> Vec<String> {
    state::read(|s| s.selection.clone())
}
fn nodes() -> Vec<Value> {
    ids().iter().filter_map(|id| state::node(id)).collect()
}
fn attr(e: &web_sys::Element, name: &str) -> String {
    e.get_attribute(name).unwrap_or_default()
}
pub fn is_typing(e: &Event) -> bool {
    closest(
        e,
        "input,textarea,select,[contenteditable=true],[contenteditable=plaintext-only]",
    )
    .is_some()
}
fn button(action: &str, label: &str) -> String {
    format!(
        "<button class=button data-action=\"{}\">{}</button>",
        esc(action),
        esc(label)
    )
}
fn menu_item(action: &str, label: &str, shortcut: &str) -> String {
    if shortcut.is_empty() {
        format!(
            "<button role=menuitem data-action=\"{}\"><span>{}</span></button>",
            esc(action),
            esc(label)
        )
    } else {
        format!(
            "<button role=menuitem data-action=\"{}\"><span>{}</span><span class=shortcut>{}</span></button>",
            esc(action),
            esc(label),
            esc(shortcut)
        )
    }
}
pub fn init() {
    for (id, act, ico) in [
        ("toggle-ui", "toggle-ui", "sidebar"),
        ("restore-ui", "toggle-ui", ""),
        ("sidebar-toggle", "sidebar", "sidebar"),
        ("inspector-toggle", "inspector", "tune"),
        ("export-button", "export", "download"),
        ("code-button", "code", "code"),
        ("present-button", "present", "play"),
        ("share-button", "share", ""),
        ("zoom-button", "zoom-menu", ""),
        ("empty-artboard", "artboard", ""),
        ("empty-connect", "connect", ""),
        ("shortcuts-button", "shortcuts", ""),
        ("connection", "team", ""),
        ("files-team-status", "team", ""),
        ("command-button", "search", ""),
    ] {
        if let Some(b) = el(id) {
            let _ = b.set_attribute("data-action", act);
            if !ico.is_empty() {
                b.set_inner_html(&icon(ico));
            }
        }
    }
    if let Some(e) = el("restore-ui") {
        e.set_inner_html(&format!("{}<span>Panels</span>", icon("sidebar")));
    }
    if let Some(e) = query(".command-icon") {
        e.set_inner_html(&icon("search"));
    }
    if let Some(e) = query(".reload-icon") {
        e.set_inner_html(&icon("rotate"));
    }
    if let Some(e) = query(".update-icon") {
        e.set_inner_html(&icon("download"));
    }
    let mut rail = String::new();
    for (tool, label, key, ico) in [
        ("select", "Move", "V", "select"),
        ("hand", "Hand", "H", "hand"),
        ("frame", "Frame", "F", "frame"),
        ("rectangle", "Rectangle", "R", "rectangle"),
        ("pen", "Pen", "P", "pen"),
        ("text", "Text", "T", "text"),
        ("insert", "Insert", "", "insert"),
        ("comment", "Comment", "C", "comment"),
    ] {
        let tip = if key.is_empty() {
            label.to_string()
        } else {
            format!("{label}  {key}")
        };
        rail+=&format!("<button class=tool data-tool={tool} aria-label=\"{label}\" title=\"{tip}\" aria-pressed=false>{}</button>",icon(ico));
    }
    html("rail", &rail);
    listen(document().as_ref(), "click", |e| {
        if let Some(t) = closest(&e, "[data-tool]") {
            let tool = attr(&t, "data-tool");
            if tool == "insert" {
                let r = t.get_bounding_client_rect();
                menu(
                    r.left(),
                    r.top() - 136.,
                    &format!(
                        "{}{}{}{}",
                        menu_item("image", "Image…", "⇧⌘K"),
                        menu_item("html", "HTML or SVG…", ""),
                        menu_item("web-page", "Web page…", ""),
                        menu_item("artboard", "Artboard…", "")
                    ),
                );
            } else {
                canvas::set_tool(&tool);
            }
            return;
        }
        if let Some(b) = closest(&e, "[data-action]") {
            if b.has_attribute("disabled") {
                return;
            }
            let action = attr(&b, "data-action");
            close_menu();
            if [
                "create-artboard",
                "insert-html",
                "insert-image",
                "export-go",
            ]
            .contains(&action.as_str())
            {
                let _ = b.set_attribute("disabled", "");
                crate::run(async move {
                    let result = dispatch(&action).await;
                    let _ = b.remove_attribute("disabled");
                    result
                });
            } else {
                execute(&action);
            }
        }
    });
    listen(document().as_ref(), "change", |e| {
        if closest(&e, "#ab-preset").is_some() {
            let v = input("ab-preset");
            if let Some((name, size)) = v.split_once(':') {
                if let Some((w, h)) = size.split_once('x') {
                    for (id, v) in [("ab-name", name), ("ab-width", w), ("ab-height", h)] {
                        if let Some(e) = el(id).and_then(|e| e.dyn_into::<HtmlInputElement>().ok())
                        {
                            e.set_value(v);
                        }
                    }
                }
            }
        }
        if let Some(e) =
            closest(&e, "#file-input").and_then(|e| e.dyn_into::<HtmlInputElement>().ok())
        {
            if let Some(f) = e.files().and_then(|f| f.get(0)) {
                crate::run(async move {
                    insert_image_file(f).await?;
                    close_dialog();
                    Ok(())
                });
            }
            e.set_value("");
        }
    });
    if let Some(c) = el("canvas") {
        listen(c.as_ref(), "contextmenu", |e| {
            e.prevent_default();
            if let Some(n) = closest(&e, "[data-id]") {
                let id = attr(&n, "data-id");
                if !ids().contains(&id) {
                    crate::select(vec![id]);
                }
            }
            if let Some(m) = e.dyn_ref::<MouseEvent>() {
                context_menu(m.client_x() as f64, m.client_y() as f64);
            }
        });
        listen(c.as_ref(), "pointerdown", |_| {
            if let Some(a) = el("app") {
                let _ = a.class_list().remove_2("nav-open", "inspector-open");
            }
            for id in ["sidebar-toggle", "inspector-toggle"] {
                if let Some(b) = el(id) {
                    let _ = b.set_attribute("aria-expanded", "false");
                }
            }
        });
    }
    listen(document().as_ref(), "keydown", keyboard);
    listen(document().as_ref(), "paste", |e| {
        if is_typing(&e)
            || query("dialog[open]").is_some()
            || state::read(|s| s.active_file_id.is_none())
        {
            return;
        }
        let Some(p) = e.dyn_ref::<ClipboardEvent>() else {
            return;
        };
        let Some(data) = p.clipboard_data() else {
            return;
        };
        e.prevent_default();
        if let Some(files) = data.files() {
            for i in 0..files.length() {
                if let Some(f) = files.get(i) {
                    if f.type_().starts_with("image/") {
                        crate::run(async move {
                            insert_image_file(f).await?;
                            Ok(())
                        });
                        return;
                    }
                }
            }
        }
        let html = data
            .get_data("text/html")
            .ok()
            .filter(|s| !s.is_empty())
            .or_else(|| data.get_data("text/plain").ok())
            .unwrap_or_default();
        if !html.trim().is_empty() {
            crate::run(async move {
                paste(html).await?;
                Ok(())
            });
        }
    });
    for (event, action) in [
        ("sheet:new-file", "new-file"),
        ("sheet:show-files", "dashboard"),
        ("sheet:close-tab", "close-tab"),
        ("sheet:present", "present"),
        ("sheet:reload", "reload"),
        ("sheet:team", "team"),
        ("sheet:wrap-flex", "wrap-flex"),
    ] {
        let action = action.to_string();
        listen(document().as_ref(), event, move |_| execute(&action));
    }
    listen(document().as_ref(), "keydown", |e| {
        let Some(k) = e.dyn_ref::<KeyboardEvent>() else {
            return;
        };
        if !e.default_prevented()
            && k.key() == "Enter"
            && !k.shift_key()
            && !k.is_composing()
            && closest(&e, "#dialog input").is_some()
        {
            if let Some(b) = query("#dialog .dialog-actions .primary:not(:disabled)")
                .and_then(|e| e.dyn_into::<HtmlElement>().ok())
            {
                e.prevent_default();
                b.click();
            }
        }
    });
}
pub fn render() {
    let s = state::read(Clone::clone);
    for b in all("[data-tool]") {
        let on = attr(&b, "data-tool") == s.tool;
        let _ = b.set_attribute("aria-pressed", &on.to_string());
        let _ = b.class_list().toggle_with_force("active", on);
    }
    for id in [
        "present-button",
        "share-button",
        "sidebar-toggle",
        "inspector-toggle",
        "export-button",
        "code-button",
    ] {
        if let Some(b) = el(id) {
            if s.active_file_id.is_some() {
                let _ = b.remove_attribute("disabled");
            } else {
                let _ = b.set_attribute("disabled", "");
            }
        }
    }
}
pub fn execute(action: &str) {
    let action = action.to_string();
    crate::run(async move { dispatch(&action).await });
}
pub async fn dispatch(action: &str) -> Result<(), String> {
    match action{
    "search"=>crate::search::open(),"new-file"=>{api::ui("create_file",json!({"name":"Untitled"})).await?;},"dashboard"=>{api::ui("show_files",json!({})).await?;},"close-tab"=>{if let Some(id)=state::read(|s|s.active_file_id.clone()){api::ui("close_tab",json!({"fileId":id})).await?;}},
    "toggle-ui"|"sidebar"|"inspector"=>{
        if let Some(a)=el("app"){
            if action=="toggle-ui"{
                let hidden=a.class_list().toggle("ui-hidden").unwrap_or(false);
                let _=a.class_list().remove_2("nav-open","inspector-open");
                for id in ["sidebar-toggle","inspector-toggle"]{
                    if let Some(b)=el(id){let _=b.set_attribute("aria-expanded","false");}
                }
                let expanded=(!hidden).to_string();
                let label=if hidden{"Show panels"}else{"Hide panels"};
                let tip=if hidden{"Show panels  ⌘\\"}else{"Hide panels  ⌘\\"};
                for id in ["toggle-ui","restore-ui"]{
                    if let Some(b)=el(id){
                        let _=b.set_attribute("aria-expanded",&expanded);
                        let _=b.set_attribute("aria-label",label);
                        let _=b.set_attribute("title",tip);
                    }
                }
            }else{
                let (class,other_class,btn_id,other_btn)=if action=="sidebar"{
                    ("nav-open","inspector-open","sidebar-toggle","inspector-toggle")
                }else{
                    ("inspector-open","nav-open","inspector-toggle","sidebar-toggle")
                };
                let was_hidden=a.class_list().contains("ui-hidden");
                let _=a.class_list().remove_1("ui-hidden");
                let open=if was_hidden{
                    let _=a.class_list().add_1(class);
                    true
                }else{
                    a.class_list().toggle(class).unwrap_or(false)
                };
                if open{
                    let _=a.class_list().remove_1(other_class);
                    if let Some(b)=el(other_btn){let _=b.set_attribute("aria-expanded","false");}
                }
                if let Some(b)=el(btn_id){let _=b.set_attribute("aria-expanded",&open.to_string());}
                for id in ["toggle-ui","restore-ui"]{
                    if let Some(b)=el(id){let _=b.set_attribute("aria-expanded","true");}
                }
            }
        }
    },
    "undo"|"redo"=>{api::ui(action,json!({})).await?;},"delete"=>{let selected=ids();if !selected.is_empty(){api::ui("delete_nodes",json!({"nodeIds":selected})).await?;crate::select(vec![]);}},"duplicate"=>{if !ids().is_empty(){let r=api::ui("duplicate_nodes",json!({"nodes":ids().iter().map(|id|json!({"id":id})).collect::<Vec<_>>()})).await?;crate::select(array(&r["duplicatedNodes"]).iter().map(|n|string(&n["newId"])).collect());}},
    "group"|"wrap-flex"=>{if !ids().is_empty(){let (width,height)=selection_size();let r=api::ui("group_nodes",json!({"nodeIds":ids(),"name":"Frame","flex":action=="wrap-flex","width":width,"height":height})).await?;crate::select(vec![string(&r["id"])]);}},"ungroup"=>{let r=api::ui("ungroup_nodes",json!({"nodeIds":ids()})).await?;crate::select(strings(&r["nodeIds"]));},"forward"=>reorder(1).await?,"backward"=>reorder(-1).await?,"hide"|"lock"=>{let ns=nodes();if let Some(n)=ns.first(){let flag=if action=="hide"{"hidden"}else{"locked"};let mut args=json!({"nodeIds":ids()});args[flag]=json!(!n[flag].as_bool().unwrap_or(false));api::ui("set_node_flags",args).await?;}},"clip"=>{let ns=nodes();let clipped=ns.iter().all(|n|matches!(n["styles"]["overflow"].as_str(),Some("hidden"|"clip")));api::ui("update_styles",json!({"updates":[{"nodeIds":ids(),"styles":{"overflow":if clipped{"visible"}else{"clip"}}}]})).await?;},
    "select-all"=>{let n=ids().first().and_then(|id|state::node(id));let container=if n.as_ref().map(|n|n["type"]!="artboard").unwrap_or(false){ids().first().and_then(|id|state::parent(id)).unwrap_or_else(|| (*state::page()).clone())}else{(*state::page()).clone()};crate::select(array(&container["children"]).iter().map(|n|string(&n["id"])).collect());},
    "copy"|"cut"=>{copy_selection().await?;if action=="cut"&&!ids().is_empty(){api::ui("delete_nodes",json!({"nodeIds":ids()})).await?;crate::select(vec![]);}},"copy-link"=>{let (origin,file)=state::read(|s|(s.origin.clone(),string(&s.file["id"])));copy(&format!("{origin}/?file={}{}",api::encode(&file),ids().iter().map(|id|format!("&node={}",api::encode(id))).collect::<String>())).await?;},"copy-jsx"|"copy-tailwind"=>{if let Some(id)=ids().first(){let r=api::tool("get_jsx",json!({"nodeId":id,"format":if action=="copy-jsx"{"inline-styles"}else{"tailwind"}})).await?;copy(r.as_str().unwrap_or(&r.to_string())).await?;}},
    "zoom-menu"=>{if let Some(b)=el("zoom-button"){let r=b.get_bounding_client_rect();menu(r.left()-120.,r.bottom()+4.,&[("zoom-in","Zoom in","⌘+"),("zoom-out","Zoom out","⌘−"),("zoom-fit","Zoom to fit","⇧1"),("zoom-selection","Zoom to selection","⇧2"),("zoom-half","50%",""),("zoom-one","100%","⌘0"),("zoom-double","200%","")].iter().map(|(a,b,k)|menu_item(a,b,k)).collect::<String>());}},"zoom-in"=>canvas::set_zoom(canvas::zoom()*1.25),"zoom-out"=>canvas::set_zoom(canvas::zoom()/1.25),"zoom-fit"=>canvas::zoom_to_fit(None),"zoom-selection"=>canvas::zoom_to_fit(Some(ids())),"zoom-half"=>canvas::set_zoom(0.5),"zoom-one"=>canvas::set_zoom(1.),"zoom-double"=>canvas::set_zoom(2.),
    "artboard"=>artboard_dialog(),"create-artboard"=>{let width=input("ab-width").parse::<u32>().map_err(|_|"Enter a valid width")?;let height=input("ab-height").parse::<u32>().map_err(|_|"Enter a valid height")?;if width==0||height==0||width>100000||height>100000{return Err("Dimensions must be between 1 and 100000".into());}let r=api::ui("create_artboard",json!({"name":input("ab-name"),"styles":{"width":format!("{width}px"),"height":format!("{height}px"),"backgroundColor":"#FFFFFF"}})).await?;let id=string(&r["id"]);close_dialog();crate::select(vec![id.clone()]);later(0,move||canvas::zoom_to_fit(Some(vec![id])));},
    "html"=>open_dialog("Insert HTML or SVG","<p>HTML and inline CSS become editable layers.</p><textarea id=html-in spellcheck=false placeholder=\"<div style='padding:32px'>Hello</div>\"></textarea>",&format!("<button class=button data-close-dialog>Cancel</button><button class=\"button primary\" data-action=insert-html>Insert</button>")),"insert-html"=>{insert_html(input("html-in")).await?;close_dialog();},"image"=>open_dialog("Add image","<label for=img-url>Image URL</label><input id=img-url type=url placeholder=https://example.com/image.png><p class=hint>Or choose an image up to 8 MB.</p><button class=button data-action=image-file>Choose file…</button>","<button class=button data-close-dialog>Cancel</button><button class=\"button primary\" data-action=insert-image>Add image</button>"),"image-file"=>{if let Some(f)=el("file-input").and_then(|e|e.dyn_into::<HtmlElement>().ok()){f.click();}},"insert-image"=>{let url=input("img-url");if !url.starts_with("https://"){return Err("Use an https:// image URL".into());}insert_image_url(&url).await?;close_dialog();},"web-page"=>web_dialog(),"copy-extension"=>{copy(&state::read(|s|format!("{}/extension",s.root))).await?;},
    "export"=>export_dialog(),"export-go"=>export().await?,"code"=>crate::inspector::toggle_code(),"connect"=>connect_dialog(),"copy-mcp"=>{copy(&state::read(|s|format!("{}/mcp",s.origin))).await?;},"copy-token"=>{copy(&state::read(|s|s.token.clone())).await?;},"shortcuts"=>shortcuts_dialog(),"comments"=>crate::inspector::open_comments(),
    "present"=>{flush_editors().await?;crate::presentation::open();},"share"=>{flush_editors().await?;crate::presentation::share().await?;},"team"=>crate::services::open_team().await?,"reload"=>crate::services::reload().await?,"updates"=>crate::services::updates().await?,"retry-bootstrap"=>{api::bootstrap().await?;close_dialog();},_=>{}}
    Ok(())
}
pub async fn flush_editors() -> Result<(), String> {
    let checkpoint = api::failures();
    canvas::finish_editing().await?;
    canvas::finish_pen(false).await?;
    if let Some(e) = document()
        .active_element()
        .and_then(|e| e.dyn_into::<HtmlElement>().ok())
    {
        let _ = e.blur();
    }
    JsFuture::from(js_sys::Promise::resolve(&JsValue::UNDEFINED))
        .await
        .map_err(error)?;
    api::drain(checkpoint).await
}
fn selection_size() -> (f64, f64) {
    let rects: Vec<_> = ids()
        .iter()
        .filter_map(|id| canvas::element_for(id).map(|e| e.get_bounding_client_rect()))
        .collect();
    if rects.is_empty() {
        return (100., 100.);
    }
    let left = rects.iter().map(|r| r.left()).fold(f64::INFINITY, f64::min);
    let top = rects.iter().map(|r| r.top()).fold(f64::INFINITY, f64::min);
    let right = rects
        .iter()
        .map(|r| r.right())
        .fold(f64::NEG_INFINITY, f64::max);
    let bottom = rects
        .iter()
        .map(|r| r.bottom())
        .fold(f64::NEG_INFINITY, f64::max);
    (
        ((right - left) / canvas::zoom()).round().max(1.),
        ((bottom - top) / canvas::zoom()).round().max(1.),
    )
}
pub async fn reorder(delta: i32) -> Result<(), String> {
    let Some(id) = ids().first().cloned() else {
        return Ok(());
    };
    let Some(parent) = state::parent(&id) else {
        return Ok(());
    };
    let siblings = array(&parent["children"]);
    let i = siblings
        .iter()
        .position(|n| n["id"].as_str() == Some(&id))
        .unwrap_or(0) as i32;
    let j = i + delta;
    if j < 0 || j >= siblings.len() as i32 {
        return Ok(());
    }
    let mut movement = json!({"nodeId":id});
    movement[if delta > 0 { "after" } else { "before" }] = siblings[j as usize]["id"].clone();
    api::ui("move_nodes", json!({"moves":[movement]})).await?;
    Ok(())
}
pub async fn insert_html(html: String) -> Result<Vec<String>, String> {
    if html.trim().is_empty() {
        return Err("Enter HTML or SVG to insert".into());
    }
    let target = ids().first().and_then(|id| state::node(id)).and_then(|n| {
        if n["type"] == "artboard" || n["type"] == "frame" {
            Some(string(&n["id"]))
        } else {
            state::parent(&string(&n["id"])).map(|p| string(&p["id"]))
        }
    });
    let target = if let Some(t) = target {
        t
    } else {
        let n = array(&state::page()["children"]).len() + 1;
        let r=api::ui("create_artboard",json!({"name":format!("Artboard {n}"),"styles":{"width":"1440px","height":"fit-content","backgroundColor":"#FFFFFF"}})).await?;
        string(&r["id"])
    };
    let r = api::ui(
        "write_html",
        json!({"targetNodeId":target,"mode":"insert-children","html":html}),
    )
    .await?;
    let created = array(&r["createdNodes"]);
    let all: Vec<String> = created.iter().map(|n| string(&n["id"])).collect();
    let roots: Vec<String> = all
        .iter()
        .filter(|id| {
            state::parent(id)
                .map(|p| !all.contains(&string(&p["id"])))
                .unwrap_or(true)
        })
        .cloned()
        .collect();
    crate::select(roots.clone());
    if let Some(w) = array(&r["warnings"]).first() {
        toast(
            w.as_str().unwrap_or("Some imported elements were skipped"),
            false,
        );
    }
    Ok(roots)
}
async fn copy_selection() -> Result<(), String> {
    let selected = ids();
    if selected.is_empty() {
        return Ok(());
    }
    let html = nodes()
        .iter()
        .map(|node| {
            let mut n = node.clone();
            if n["type"] == "artboard" {
                n["type"] = json!("frame");
                if let Some(s) = n["styles"].as_object_mut() {
                    s.remove("left");
                    s.remove("top");
                }
            }
            sheet_core::render::render_node(&n, false)
        })
        .collect::<Vec<_>>()
        .join("\n");
    copy(&html).await?;
    CLIPBOARD
        .with(|c| *c.borrow_mut() = Some((state::read(|s| string(&s.file["id"])), selected, html)));
    Ok(())
}
async fn paste(html: String) -> Result<(), String> {
    let saved = CLIPBOARD.with(|c| c.borrow().clone());
    if let Some((file, ids, old)) = saved {
        if state::read(|s| s.file["id"] == file)
            && html == old
            && ids.iter().all(|id| state::node(id).is_some())
        {
            let r = api::ui(
                "duplicate_nodes",
                json!({"nodes":ids.iter().map(|id|json!({"id":id})).collect::<Vec<_>>()}),
            )
            .await?;
            crate::select(
                array(&r["duplicatedNodes"])
                    .iter()
                    .map(|n| string(&n["newId"]))
                    .collect(),
            );
            return Ok(());
        }
    }
    let parsed = web_sys::DomParser::new()
        .map_err(error)?
        .parse_from_string(&html, web_sys::SupportedType::TextHtml)
        .map_err(error)?;
    if let Ok(Some(root)) = parsed.query_selector("[data-sheet-fonts]") {
        if let Ok(fonts) = serde_json::from_str::<Value>(&attr(&root, "data-sheet-fonts")) {
            if fonts.as_array().map(|x| !x.is_empty()).unwrap_or(false) {
                api::ui("add_fonts", json!({"fonts":fonts})).await?;
            }
        }
    }
    if ids().is_empty() {
        if let Ok(Some(root)) = parsed.query_selector("[data-sheet-page]") {
            let style = root.dyn_ref::<HtmlElement>().map(|e| e.style());
            let dim = |k: &str, default: &str| {
                style
                    .as_ref()
                    .and_then(|s| s.get_property_value(k).ok())
                    .filter(|v| !v.is_empty())
                    .unwrap_or_else(|| default.into())
            };
            let r=api::ui("create_artboard",json!({"name":attr(&root,"data-sheet-page"),"styles":{"width":dim("width","1440px"),"height":dim("height","900px"),"backgroundColor":dim("background-color","#FFFFFF")}})).await?;
            api::ui(
                "write_html",
                json!({"targetNodeId":r["id"],"mode":"insert-children","html":root.inner_html()}),
            )
            .await?;
            let id = string(&r["id"]);
            crate::select(vec![id.clone()]);
            canvas::zoom_to_fit(Some(vec![id]));
            return Ok(());
        }
    }
    if html.trim_start().starts_with('<') {
        let body = parsed.body().map(|b| b.inner_html()).unwrap_or(html);
        insert_html(body).await?;
    } else if let Some(n) = nodes().first().filter(|n| n["type"] == "text") {
        api::ui(
            "set_text_content",
            json!({"updates":[{"nodeId":n["id"],"textContent":html}]}),
        )
        .await?;
    } else {
        insert_html(format!(
            "<div style=\"font-family:Inter;font-size:16px;color:#111111\">{}</div>",
            esc(&html)
        ))
        .await?;
    }
    Ok(())
}
async fn insert_image_url(url: &str) -> Result<(), String> {
    let img = HtmlImageElement::new().map_err(error)?;
    img.set_src(url);
    JsFuture::from(img.decode())
        .await
        .map_err(|_| "That image could not be loaded".to_string())?;
    let scale = (640. / img.natural_width().max(1) as f64).min(1.);
    insert_html(format!(
        "<img layer-name=\"Image\" src=\"{}\" style=\"width:{}px;height:{}px;object-fit:cover\">",
        esc(url),
        (img.natural_width() as f64 * scale).round(),
        (img.natural_height() as f64 * scale).round()
    ))
    .await?;
    Ok(())
}
async fn insert_image_file(file: web_sys::File) -> Result<(), String> {
    if file.size() > 8_000_000. {
        return Err("Images up to 8 MB can be added".into());
    }
    let reader = web_sys::FileReader::new().map_err(error)?;
    let (tx, rx) = futures::channel::oneshot::channel();
    let sender = Rc::new(RefCell::new(Some(tx)));
    let r = reader.clone();
    let s = sender.clone();
    let loaded = Closure::wrap(Box::new(move |_: Event| {
        if let Some(tx) = s.borrow_mut().take() {
            let _ = tx.send(
                r.result()
                    .ok()
                    .and_then(|v| v.as_string())
                    .ok_or_else(|| "Unable to read image".to_string()),
            );
        }
    }) as Box<dyn FnMut(Event)>);
    let s = sender;
    let failed = Closure::wrap(Box::new(move |_: Event| {
        if let Some(tx) = s.borrow_mut().take() {
            let _ = tx.send(Err("Unable to read image".into()));
        }
    }) as Box<dyn FnMut(Event)>);
    reader.set_onload(Some(loaded.as_ref().unchecked_ref()));
    reader.set_onerror(Some(failed.as_ref().unchecked_ref()));
    reader.read_as_data_url(&file).map_err(error)?;
    let result = rx.await.map_err(|_| "Image read was cancelled")?;
    reader.set_onload(None);
    reader.set_onerror(None);
    insert_image_url(&result?).await
}
fn artboard_dialog() {
    open_dialog("New artboard","<label for=ab-preset>Preset</label><select id=ab-preset><option value=Desktop:1440x900>Desktop · 1440 × 900</option><option value=Laptop:1280x800>Laptop · 1280 × 800</option><option value=Tablet:768x1024>Tablet · 768 × 1024</option><option value=Mobile:390x844>Mobile · 390 × 844</option><option value=Social:1200x630>Social · 1200 × 630</option><option value=Square:1080x1080>Square · 1080 × 1080</option></select><label for=ab-name>Name</label><input id=ab-name value=Desktop><div class=field-grid><label>Width<input type=number id=ab-width min=1 max=100000 value=1440></label><label>Height<input type=number id=ab-height min=1 max=100000 value=900></label></div>","<button class=button data-close-dialog>Cancel</button><button class=\"button primary\" data-action=create-artboard>Create</button>");
}
fn web_dialog() {
    let folder = state::read(|s| format!("{}/extension", s.root));
    open_dialog("Copy a web page",&format!("<p>Use the Copy to Sheet browser extension to copy a page, its images, and fonts into editable layers.</p><ol class=steps><li>Open chrome://extensions and enable Developer mode.</li><li>Choose Load unpacked and select this folder:<div class=copy-box><pre>{}</pre>{}</div></li><li>Choose Copy full page, Copy visible area, or Pick an element.</li><li>Paste into Sheet with ⌘V / Ctrl+V.</li></ol>",esc(&folder),button("copy-extension","Copy folder path")),"<button class=\"button primary\" data-close-dialog>Done</button>");
}
pub fn connect_dialog() {
    let (origin, token) = state::read(|s| (s.origin.clone(), s.token.clone()));
    open_dialog("Connect your AI agent",&format!("<p>Connect an MCP client to Sheet to create and edit this canvas.</p><label>MCP URL</label><div class=copy-box><pre>{}/mcp</pre>{}</div><label>Authorization header</label><div class=copy-box><pre>Bearer {}</pre>{}</div><p class=hint>Keep this local token private. The agent uses the same design document and undo history.</p>",esc(&origin),button("copy-mcp","Copy URL"),esc(&token),button("copy-token","Copy token")),"<button class=\"button primary\" data-close-dialog>Done</button>");
}
fn shortcuts_dialog() {
    let rows = [
        (
            "Tools",
            "V Move · H Hand · F Frame · R Rectangle · P Pen · T Text · C Comment",
        ),
        ("Pan / Zoom", "Space + drag / ⌘ or Ctrl + scroll"),
        ("Fit / Selection / 100%", "Shift+1 / Shift+2 / ⌘0"),
        ("Undo / Redo", "⌘Z / Shift+⌘Z"),
        ("Copy / Cut / Paste", "⌘C / ⌘X / ⌘V"),
        ("Duplicate / Delete", "⌘D / Delete"),
        ("Group / Ungroup / Auto layout", "⌘G / Shift+⌘G / Shift+A"),
        ("Hide / Lock", "Shift+⌘H / Shift+⌘L"),
        ("Bring forward / Send backward", "⌘] / ⌘["),
        ("Nudge / Large nudge", "Arrow keys / Shift+Arrow keys"),
        ("Select children / Parent", "Enter / Escape"),
        ("Search / New file / Close tab", "⌘K / ⌘T / ⌘W"),
        ("Presentation / Exit", "⌘Enter / Escape"),
        ("Next / Previous tab", "Ctrl+Tab / Ctrl+Shift+Tab"),
        ("Toggle panels", "⌘\\"),
    ];
    open_dialog("Keyboard shortcuts",&format!("<p class=hint>Use Ctrl instead of ⌘ on Windows and Linux.</p><div class=shortcut-grid>{}</div>",rows.iter().map(|(a,b)|format!("<span>{a}</span><span>{b}</span>")).collect::<String>()),"<button class=button data-close-dialog>Done</button>");
}
fn export_dialog() {
    let targets = if ids().is_empty() {
        array(&state::page()["children"])
    } else {
        nodes()
    };
    if targets.is_empty() {
        toast("Create an artboard or select a layer to export", false);
        return;
    }
    let item_word = if targets.len() == 1 { "item" } else { "items" };
    open_dialog("Export design",&format!("<label for=ex-format>Format</label><select id=ex-format><option value=png>PNG</option><option value=jpg>JPG</option><option value=webp>WebP</option><option value=avif>AVIF</option><option value=pdf>PDF</option><option value=mp4>MP4 video</option><option value=webm>WebM transparent video</option><option value=html>HTML</option><option value=jsx-inline>JSX, inline styles</option><option value=jsx>React, Tailwind</option><option value=json>Sheet JSON</option></select><label for=ex-scale>Scale</label><select id=ex-scale><option value=1x>1×</option><option value=2x selected>2×</option><option value=3x>3×</option></select><p class=hint>{} selected {item_word}</p>",targets.len()),"<button class=button data-close-dialog>Cancel</button><button class=\"button primary\" data-action=export-go>Export</button>");
}
async fn export() -> Result<(), String> {
    flush_editors().await?;
    let format = input("ex-format");
    let scale = input("ex-scale");
    let file = state::read(|s| s.file.clone());
    let targets = if ids().is_empty() {
        array(&state::page()["children"])
    } else {
        nodes()
    };
    if format == "json" {
        download(
            &text_blob(
                &serde_json::to_string_pretty(&*file).map_err(|e| e.to_string())?,
                "application/json",
            )?,
            &format!("{}.sheet.json", string(&file["name"])),
        )?;
    } else {
        for n in &targets {
            let id = string(&n["id"]);
            let blob = match format.as_str() {
                "html" => text_blob(
                    &sheet_core::render::render_document(&file, &id)?,
                    "text/html",
                )?,
                "jsx" | "jsx-inline" => {
                    let r=api::tool("get_jsx",json!({"nodeId":id,"format":if format=="jsx"{"tailwind"}else{"inline-styles"}})).await?;
                    {
                        let jsx = r
                            .as_str()
                            .map(str::to_string)
                            .unwrap_or_else(|| r.to_string());
                        let code = if format == "jsx" {
                            format!("export default function Design() {{\n  return ({jsx});\n}}\n")
                        } else {
                            jsx
                        };
                        text_blob(&code, "text/javascript")?
                    }
                }
                _ => {
                    let r = api::response(
                        &format!(
                            "/api/export?fileId={}&nodeId={}&format={}&scale={}",
                            api::encode(&string(&file["id"])),
                            api::encode(&id),
                            api::encode(&format),
                            api::encode(&scale)
                        ),
                        "GET",
                        None,
                    )
                    .await?;
                    JsFuture::from(r.blob().map_err(error)?)
                        .await
                        .map_err(error)?
                        .dyn_into()
                        .map_err(error)?
                }
            };
            download(
                &blob,
                &format!(
                    "{}.{}",
                    string(&n["name"]),
                    if format.starts_with("jsx") {
                        "jsx"
                    } else {
                        &format
                    }
                ),
            )?;
        }
    }
    close_dialog();
    toast("Export complete", false);
    Ok(())
}
pub fn context_menu(x: f64, y: f64) {
    let has = !ids().is_empty();
    // An empty action is a divider between groups.
    let items = [
        ("copy", "Copy", "⌘C"),
        ("cut", "Cut", "⌘X"),
        ("duplicate", "Duplicate", "⌘D"),
        ("html", "Paste HTML…", ""),
        ("copy-link", "Copy link", ""),
        ("copy-jsx", "Copy JSX, inline styles", ""),
        ("copy-tailwind", "Copy React, Tailwind", ""),
        ("", "", ""),
        ("group", "Group", "⌘G"),
        ("ungroup", "Ungroup", "⇧⌘G"),
        ("wrap-flex", "Wrap in auto layout", "⇧A"),
        ("", "", ""),
        ("forward", "Bring forward", "⌘]"),
        ("backward", "Send backward", "⌘["),
        ("hide", "Hide / Show", "⇧⌘H"),
        ("lock", "Lock / Unlock", "⇧⌘L"),
        ("zoom-selection", "Zoom to selection", "⇧2"),
        ("", "", ""),
        ("delete", "Delete", "⌫"),
    ];
    menu(
        x,
        y,
        &items
            .iter()
            .map(|(action, label, key)| {
                if action.is_empty() {
                    return "<hr>".into();
                }
                format!(
                    "<button role=menuitem {} {} data-action={action}><span>{label}</span><span class=shortcut>{key}</span></button>",
                    if *action == "delete" { "class=danger" } else { "" },
                    if !has && *action != "html" {
                        "disabled"
                    } else {
                        ""
                    }
                )
            })
            .collect::<String>(),
    );
}
fn keyboard(e: Event) {
    let Some(k) = e.dyn_ref::<KeyboardEvent>() else {
        return;
    };
    if e.default_prevented() || k.is_composing() || crate::presentation::is_open() {
        return;
    }
    let key = k.key().to_lowercase();
    let modifier = k.ctrl_key() || k.meta_key();
    if modifier && key == "k" && !k.shift_key() && !k.alt_key() {
        e.prevent_default();
        crate::search::open();
        return;
    }
    if query("dialog[open],.menu").is_some() {
        return;
    }
    if modifier && !k.alt_key() && !k.shift_key() {
        let act = match key.as_str() {
            "t" => Some("new-file"),
            "w" => Some("close-tab"),
            _ => None,
        };
        if let Some(a) = act {
            e.prevent_default();
            execute(a);
            return;
        }
    }
    if k.ctrl_key() && key == "tab" {
        e.prevent_default();
        let (tabs, active) = state::read(|s| (s.open_tabs.clone(), s.active_file_id.clone()));
        if !tabs.is_empty() {
            let i = tabs
                .iter()
                .position(|id| Some(id) == active.as_ref())
                .unwrap_or(0);
            let next = if k.shift_key() {
                (i + tabs.len() - 1) % tabs.len()
            } else {
                (i + 1) % tabs.len()
            };
            let id = tabs[next].clone();
            crate::run(async move {
                api::ui("open_file", json!({"fileId":id})).await?;
                Ok(())
            });
        }
        return;
    }
    if is_typing(&e) {
        return;
    }
    if modifier && !k.shift_key() && !k.alt_key() {
        if let Ok(n) = key.parse::<usize>() {
            if (1..=9).contains(&n) {
                e.prevent_default();
                if let Some(id) = state::read(|s| s.open_tabs.get(n - 1).cloned()) {
                    crate::run(async move {
                        api::ui("open_file", json!({"fileId":id})).await?;
                        Ok(())
                    });
                }
                return;
            }
        }
    }
    if state::read(|s| s.active_file_id.is_none()) {
        return;
    }
    let action = if modifier {
        match key.as_str() {
            "enter" => Some("present"),
            "z" => Some(if k.shift_key() { "redo" } else { "undo" }),
            "y" => Some("redo"),
            "c" => Some(if k.alt_key() { "code" } else { "copy" }),
            "x" => Some("cut"),
            "d" => Some("duplicate"),
            "a" => Some("select-all"),
            "g" => Some(if k.shift_key() { "ungroup" } else { "group" }),
            "]" => Some("forward"),
            "[" => Some("backward"),
            "h" if k.shift_key() => Some("hide"),
            "l" if k.shift_key() => Some("lock"),
            "k" if k.shift_key() => Some("image"),
            "\\" => Some("toggle-ui"),
            "=" | "+" => Some("zoom-in"),
            "-" => Some("zoom-out"),
            "0" => Some("zoom-one"),
            _ => None,
        }
    } else {
        match key.as_str() {
            "backspace" | "delete" => Some("delete"),
            "a" if k.shift_key() => Some("wrap-flex"),
            "c" if k.alt_key() => Some("clip"),
            "?" => Some("shortcuts"),
            _ => match k.code().as_str() {
                "Digit1" if k.shift_key() => Some("zoom-fit"),
                "Digit2" if k.shift_key() => Some("zoom-selection"),
                "Digit0" if k.shift_key() => Some("zoom-one"),
                _ => None,
            },
        }
    };
    if let Some(a) = action {
        e.prevent_default();
        execute(a);
        return;
    }
    if modifier {
        return;
    }
    match key.as_str() {
        "escape" => {
            e.prevent_default();
            if state::read(|s| s.tool != "select") {
                canvas::set_tool("select");
            } else {
                let p = ids().first().and_then(|id| state::parent(id));
                crate::select(
                    p.filter(|p| p.get("children").is_some() && p["id"] != state::page()["id"])
                        .map(|p| vec![string(&p["id"])])
                        .unwrap_or_default(),
                );
            }
        }
        "enter" => {
            if let Some(n) = nodes().first() {
                e.prevent_default();
                if n["type"] == "text" {
                    canvas::start_editing(&string(&n["id"]));
                } else {
                    crate::select(
                        array(&n["children"])
                            .iter()
                            .map(|n| string(&n["id"]))
                            .collect(),
                    );
                }
            }
        }
        "tab" => {
            if let Some(id) = ids().first() {
                if let Some(p) = state::parent(id) {
                    let siblings = array(&p["children"]);
                    if !siblings.is_empty() {
                        e.prevent_default();
                        let i = siblings
                            .iter()
                            .position(|n| n["id"].as_str() == Some(id))
                            .unwrap_or(0);
                        let j = if k.shift_key() {
                            (i + siblings.len() - 1) % siblings.len()
                        } else {
                            (i + 1) % siblings.len()
                        };
                        crate::select(vec![string(&siblings[j]["id"])]);
                    }
                }
            }
        }
        key if key.starts_with("arrow") && !ids().is_empty() => {
            e.prevent_default();
            let step = if k.shift_key() { 10. } else { 1. };
            let (dx, dy) = match key {
                "arrowleft" => (-step, 0.),
                "arrowright" => (step, 0.),
                "arrowup" => (0., -step),
                _ => (0., step),
            };
            crate::run(async move {
                let free: Vec<_> = nodes()
                    .into_iter()
                    .filter(|n| {
                        n["locked"] != true
                            && (n["type"] == "artboard" || n["styles"]["position"] == "absolute")
                    })
                    .collect();
                if !free.is_empty() {
                    let num = |v: &Value| {
                        v.as_f64().unwrap_or_else(|| {
                            v.as_str()
                                .unwrap_or("0")
                                .trim_end_matches("px")
                                .parse()
                                .unwrap_or(0.)
                        })
                    };
                    api::ui("update_styles",json!({"updates":free.iter().map(|n|json!({"nodeIds":[n["id"]],"styles":{"left":format!("{}px",num(&n["styles"]["left"])+dx),"top":format!("{}px",num(&n["styles"]["top"])+dy)}})).collect::<Vec<_>>()})).await?;
                } else {
                    let p = ids()
                        .first()
                        .and_then(|id| state::parent(id))
                        .unwrap_or(Value::Null);
                    let column = string(&p["styles"]["flexDirection"]).contains("column");
                    let delta = if column { dy } else { dx };
                    if delta != 0. {
                        reorder(if delta > 0. { 1 } else { -1 }).await?;
                    }
                }
                Ok(())
            });
        }
        _ => {
            if !k.alt_key() && !k.shift_key() {
                let tool = match key.as_str() {
                    "v" => Some("select"),
                    "h" => Some("hand"),
                    "f" | "a" => Some("frame"),
                    "r" => Some("rectangle"),
                    "p" => Some("pen"),
                    "t" => Some("text"),
                    "c" => Some("comment"),
                    _ => None,
                };
                if let Some(t) = tool {
                    e.prevent_default();
                    canvas::set_tool(t);
                }
            }
        }
    }
}
