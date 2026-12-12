use crate::{
    api, canvas, commands,
    dom::*,
    state::{self, array, string},
};
use serde_json::{json, Value};
use std::{
    cell::RefCell,
    collections::{HashMap, HashSet},
};
use wasm_bindgen::JsCast;
use wasm_bindgen_futures::JsFuture;
use web_sys::{DragEvent, HtmlElement, KeyboardEvent, MouseEvent};
#[derive(Default)]
struct Workspace {
    expanded: HashSet<String>,
    tab: String,
    pages_closed: bool,
    filter: bool,
    list: bool,
    previews: HashMap<String, (String, String)>,
    loading: HashSet<String>,
    drag: Option<(String, String)>,
}
thread_local! {static LOCAL:RefCell<Workspace>=RefCell::new(Workspace::default());}
fn attr(e: &web_sys::Element, n: &str) -> String {
    e.get_attribute(n).unwrap_or_default()
}
fn action(op: &str, args: Value) {
    let op = op.to_string();
    crate::run(async move {
        api::ui(&op, args).await?;
        Ok(())
    });
}
pub fn init() {
    for (id, action) in [
        ("strip-files", "dashboard"),
        ("strip-new", "new-file"),
        ("files-new", "new-file"),
        ("files-grid", "grid"),
        ("files-list-toggle", "list"),
        ("files-filter-all", "all"),
        ("files-filter-pinned", "pinned"),
        ("pages-toggle", "pages"),
        ("add-page", "add-page"),
        ("file-menu-button", "file-menu"),
    ] {
        if let Some(e) = el(id) {
            let _ = e.set_attribute("data-workspace-action", action);
        }
    }
    html("files-grid", &icon("grid"));
    html("files-list-toggle", &icon("rows"));
    html("add-page", &icon("plus"));
    html("strip-new", &icon("plus"));
    LOCAL.with(|s| {
        s.borrow_mut().list = window()
            .local_storage()
            .ok()
            .flatten()
            .and_then(|s| s.get_item("sheet:files:view").ok().flatten())
            .as_deref()
            == Some("list")
    });
    listen(document().as_ref(), "click", |e| {
        if let Some(b) = closest(&e, "[data-workspace-action]") {
            close_menu();
            e.prevent_default();
            let act = attr(&b, "data-workspace-action");
            let id = attr(&b, "data-id");
            match act.as_str(){
            "dashboard"=>action("show_files",json!({})),"new-file"=>action("create_file",json!({"name":"Untitled"})),"open"=>action("open_file",json!({"fileId":id})),"close-tab"=>{e.stop_propagation();action("close_tab",json!({"fileId":id}));},"pin"=>{let pinned=state::read(|s|!s.pinned_file_ids.contains(&id));action("set_pinned",json!({"fileId":id,"pinned":pinned}));},
            "grid"|"list"=>{LOCAL.with(|s|s.borrow_mut().list=act=="list");if let Ok(Some(s))=window().local_storage(){let _=s.set_item("sheet:files:view",&act);}render_files();},"all"|"pinned"=>{LOCAL.with(|s|s.borrow_mut().filter=act=="pinned");render_files();},"pages"=>{LOCAL.with(|s|{let mut s=s.borrow_mut();s.pages_closed=!s.pages_closed;});render_left();},"add-page"=>crate::run(async{let n=state::read(|s|array(&s.file["pages"]).len());let r=api::ui("create_page",json!({"name":format!("Page {}",n+1)})).await?;api::ui("set_active_page",json!({"pageId":r["pageId"]})).await?;Ok(())}),"page"=>action("set_active_page",json!({"pageId":id})),
            "file-menu"=>{let r=b.get_bounding_client_rect();file_menu(r.left(),r.bottom(),None);},"rename-file"|"rename-page"|"rename-node"=>rename(&act[7..],&id),"save-rename"=>{let kind=attr(&b,"data-kind");let name=input("rename-input").trim().to_string();if name.is_empty(){toast("Enter a name",true);return;}crate::run(async move{let (op,args)=match kind.as_str(){"page"=>("rename_pages",json!({"updates":[{"pageId":id,"name":name}]})),"node"=>("rename_nodes",json!({"updates":[{"nodeId":id,"name":name}]})),_=>("rename_file",json!({"fileId":id,"name":name}))};api::ui(op,args).await?;close_dialog();Ok(())});},
            "clone-file"=>action("create_file",json!({"cloneFileId":id})),"delete-file"=>open_dialog("Delete file?","<p>This removes the design from this computer. This cannot be undone.</p>",&format!("<button class=button data-close-dialog>Cancel</button><button class=\"button danger\" data-workspace-action=confirm-delete data-id=\"{}\">Delete</button>",esc(&id))),"confirm-delete"=>crate::run(async move{api::ui("delete_file",json!({"fileId":id})).await?;close_dialog();Ok(())}),"delete-page"=>action("delete_page",json!({"pageId":id})),_=>{}}
            return;
        }
        if let Some(t) = closest(&e, "[data-left-tab]") {
            LOCAL.with(|s| s.borrow_mut().tab = attr(&t, "data-left-tab"));
            render_left();
            return;
        }
        if let Some(row) = closest(&e, "[data-layer]") {
            let id = attr(&row, "data-layer");
            let Some(n) = state::node(&id) else { return };
            if closest(&e, ".twisty").is_some() {
                let open = row.get_attribute("aria-expanded").as_deref() == Some("true");
                LOCAL.with(|s| {
                    if open {
                        s.borrow_mut().expanded.remove(&id);
                    } else {
                        s.borrow_mut().expanded.insert(id.clone());
                    }
                });
                if open
                    && state::read(|s| {
                        s.selection
                            .iter()
                            .any(|selected| selected != &id && state::find(&n, selected).is_some())
                    })
                {
                    crate::select(vec![id]);
                } else {
                    render_left();
                }
                return;
            }
            let flag = if closest(&e, ".lock").is_some() {
                Some("locked")
            } else if closest(&e, ".eye").is_some() {
                Some("hidden")
            } else {
                None
            };
            if let Some(flag) = flag {
                let mut args = json!({"nodeIds":[id]});
                args[flag] = json!(!n[flag].as_bool().unwrap_or(false));
                action("set_node_flags", args);
                return;
            }
            let mult = e
                .dyn_ref::<MouseEvent>()
                .map(|e| e.shift_key() || e.ctrl_key() || e.meta_key())
                .unwrap_or(false);
            let mut ids = if mult {
                state::read(|s| s.selection.clone())
            } else {
                vec![]
            };
            if let Some(i) = ids.iter().position(|x| x == &id) {
                ids.remove(i);
            } else {
                ids.push(id);
            }
            crate::select(ids);
        }
    });
    for id in ["files-search", "files-sort"] {
        if let Some(e) = el(id) {
            listen(
                e.as_ref(),
                if id == "files-search" {
                    "input"
                } else {
                    "change"
                },
                |_| render_files(),
            );
        }
    }
    listen(document().as_ref(), "dblclick", |e| {
        if let Some(row) = closest(&e, "[data-layer]") {
            let id = attr(&row, "data-layer");
            if closest(&e, ".icon").is_some() {
                canvas::zoom_to_fit(Some(vec![id]));
            } else if closest(&e, ".actions,.twisty").is_none() {
                rename("node", &id);
            }
        } else if let Some(row) = closest(&e, ".page-row") {
            rename("page", &attr(&row, "data-id"));
        } else if let Some(row) = closest(&e, ".file-tab,.files-row") {
            rename("file", &attr(&row, "data-file-id"));
        } else if closest(&e, "#file-name").is_some() {
            rename("file", &state::read(|s| string(&s.file["id"])));
        }
    });
    listen(document().as_ref(), "contextmenu", |e| {
        let Some(m) = e.dyn_ref::<MouseEvent>() else {
            return;
        };
        if let Some(row) = closest(&e, "[data-layer]") {
            e.prevent_default();
            let id = attr(&row, "data-layer");
            if !state::read(|s| s.selection.contains(&id)) {
                crate::select(vec![id]);
            }
            commands::context_menu(m.client_x() as f64, m.client_y() as f64);
        } else if let Some(row) = closest(&e, ".files-row,.file-tab") {
            e.prevent_default();
            file_menu(
                m.client_x() as f64,
                m.client_y() as f64,
                Some(attr(&row, "data-file-id")),
            );
        } else if let Some(row) = closest(&e, ".page-row") {
            e.prevent_default();
            let id = attr(&row, "data-id");
            let disabled = if state::read(|s| array(&s.file["pages"]).len()) < 2 {
                "disabled"
            } else {
                ""
            };
            menu(m.client_x()as f64,m.client_y()as f64,&format!("<button data-workspace-action=rename-page data-id=\"{}\">Rename</button><hr><button class=danger {disabled} data-workspace-action=delete-page data-id=\"{}\">Delete page</button>",esc(&id),esc(&id)));
        }
    });
    listen(document().as_ref(), "keydown", |e| {
        let Some(k) = e.dyn_ref::<KeyboardEvent>() else {
            return;
        };
        if e.default_prevented() || query("dialog[open]").is_some() {
            return;
        }
        if (k.key() == "Enter" || k.key() == " ")
            && closest(&e, ".file-tab,.page-row,.layer").is_some()
        {
            e.prevent_default();
            if let Some(h) = target(&e).and_then(|x| x.dyn_into::<HtmlElement>().ok()) {
                h.click();
            }
            return;
        }
        if closest(&e, "#layers").is_some() {
            let rows = all("#layers .layer");
            let idx = rows
                .iter()
                .position(|r| Some(r.clone()) == document().active_element())
                .unwrap_or(0);
            if k.key() == "ArrowDown" || k.key() == "ArrowUp" {
                e.prevent_default();
                let next = if k.key() == "ArrowDown" {
                    (idx + 1).min(rows.len().saturating_sub(1))
                } else {
                    idx.saturating_sub(1)
                };
                if let Some(r) = rows.get(next) {
                    crate::select(vec![attr(r, "data-layer")]);
                    if let Some(h) = all("#layers .layer")
                        .get(next)
                        .and_then(|e| e.dyn_ref::<HtmlElement>())
                    {
                        let _ = h.focus();
                    }
                }
            } else if k.key() == "ArrowRight" || k.key() == "ArrowLeft" {
                e.prevent_default();
                if let Some(row) = rows.get(idx) {
                    let id = attr(row, "data-layer");
                    LOCAL.with(|s| {
                        if k.key() == "ArrowRight" {
                            s.borrow_mut().expanded.insert(id);
                        } else {
                            s.borrow_mut().expanded.remove(&id);
                        }
                    });
                    render_left();
                }
            }
        }
    });
    listen(document().as_ref(), "dragstart", |e| {
        let Some(d) = e.dyn_ref::<DragEvent>() else {
            return;
        };
        let info = closest(&e, "[data-layer]")
            .map(|r| ("layer".into(), attr(&r, "data-layer")))
            .or_else(|| closest(&e, ".file-tab").map(|r| ("tab".into(), attr(&r, "data-file-id"))));
        if let Some((kind, id)) = info {
            if let Some(dt) = d.data_transfer() {
                let _ = dt.set_data("text/plain", &id);
                dt.set_effect_allowed("move");
            }
            LOCAL.with(|s| s.borrow_mut().drag = Some((kind, id)));
        }
    });
    listen(document().as_ref(), "dragover", |e| {
        if LOCAL.with(|s| s.borrow().drag.is_some())
            && closest(&e, "[data-layer],.file-tab").is_some()
        {
            e.prevent_default();
        }
    });
    listen(document().as_ref(), "drop", |e| {
        let Some(d) = e.dyn_ref::<DragEvent>() else {
            return;
        };
        let info = LOCAL.with(|s| s.borrow_mut().drag.take());
        let Some((kind, id)) = info else {
            return;
        };
        e.prevent_default();
        if kind == "tab" {
            if let Some(t) = closest(&e, ".file-tab") {
                let before = attr(&t, "data-file-id");
                if id == before {
                    return;
                }
                let mut order = state::read(|s| s.open_tabs.clone());
                order.retain(|i| i != &id);
                let pos = order
                    .iter()
                    .position(|i| i == &before)
                    .unwrap_or(order.len());
                order.insert(pos, id);
                action("reorder_tabs", json!({"openTabs":order}));
            }
        } else if let Some(t) = closest(&e, "[data-layer]") {
            let tid = attr(&t, "data-layer");
            if tid == id {
                return;
            }
            let r = t.get_bounding_client_rect();
            let frac = (d.client_y() as f64 - r.top()) / r.height();
            let container = state::node(&tid)
                .map(|n| n["type"] == "frame" || n["type"] == "artboard")
                .unwrap_or(false);
            let mut movement = json!({"nodeId":id});
            movement[if container && (0.25..0.75).contains(&frac) {
                "parentId"
            } else if frac < 0.5 {
                "before"
            } else {
                "after"
            }] = json!(tid);
            action("move_nodes", json!({"moves":[movement]}));
        }
    });
    listen(document().as_ref(), "dragend", |_| {
        LOCAL.with(|s| s.borrow_mut().drag = None)
    });
    listen(document().as_ref(), "auxclick", |e| {
        if e.dyn_ref::<MouseEvent>()
            .map(|m| m.button() == 1)
            .unwrap_or(false)
        {
            if let Some(t) = closest(&e, ".file-tab") {
                e.prevent_default();
                action("close_tab", json!({"fileId":attr(&t,"data-file-id")}));
            }
        }
    });
}
pub fn render(reason: &str) {
    let s = state::read(Clone::clone);
    let dashboard = s.active_file_id.is_none();
    set_hidden("files-view", !dashboard);
    for id in ["left", "right", "canvas", "rail"] {
        if let Some(e) = el(id) {
            if dashboard {
                let _ = e.set_attribute("inert", "");
            } else {
                let _ = e.remove_attribute("inert");
            }
        }
    }
    document().set_title(&if dashboard {
        "Dashboard — Sheet".into()
    } else {
        format!("{} — Sheet", s.file["name"].as_str().unwrap_or("Untitled"))
    });
    let mut tabs = String::new();
    for id in &s.open_tabs {
        if let Some(f) = s.files.iter().find(|f| f["id"].as_str() == Some(id)) {
            let active = false;
            tabs+=&format!("<div class=\"file-tab {}\" role=tab tabindex=0 aria-selected={active} draggable=true data-file-id=\"{}\" data-workspace-action=open data-id=\"{}\" title=\"{}\"><span class=tab-name>{}</span><button class=tab-close aria-label=\"Close tab\" data-workspace-action=close-tab data-id=\"{}\">{}</button></div>",if active{"active"}else{""},esc(id),esc(id),esc(&string(&f["name"])),esc(&string(&f["name"])),esc(id),icon("close"));
        }
    }
    html("strip-tabs", &tabs);
    for row in all("#strip-tabs .file-tab") {
        let active = s.active_file_id.as_deref() == Some(attr(&row, "data-file-id").as_str());
        let _ = row.class_list().toggle_with_force("active", active);
        let _ = row.set_attribute("aria-selected", &active.to_string());
    }

    if let Some(e) = el("strip-files") {
        let _ = e.class_list().toggle_with_force("active", dashboard);
    }
    if dashboard {
        render_files();
    } else if !matches!(reason, "connection" | "team" | "tool") {
        render_left();
    }
    text("file-name", s.file["name"].as_str().unwrap_or("Untitled"));
}
fn format_edited(iso: &str) -> String {
    if iso.is_empty() {
        return String::new();
    }
    let ms = js_sys::Date::parse(iso);
    if !ms.is_finite() {
        return iso.to_string();
    }
    let diff = (js_sys::Date::now() - ms) / 1000.0;
    if diff < 60.0 {
        "Edited just now".into()
    } else if diff < 3600.0 {
        format!("Edited {}m ago", (diff / 60.0).floor() as u64)
    } else if diff < 86400.0 {
        format!("Edited {}h ago", (diff / 3600.0).floor() as u64)
    } else if diff < 172800.0 {
        "Edited yesterday".into()
    } else if diff < 604800.0 {
        format!("Edited {}d ago", (diff / 86400.0).floor() as u64)
    } else {
        let d = js_sys::Date::new(&wasm_bindgen::JsValue::from_f64(ms));
        const MONTHS: [&str; 12] = [
            "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
        ];
        let m = MONTHS.get(d.get_month() as usize).copied().unwrap_or("");
        let day = d.get_date();
        let now_year = js_sys::Date::new_0().get_full_year();
        let year = d.get_full_year();
        if year == now_year {
            format!("Edited {m} {day}")
        } else {
            format!("Edited {m} {day}, {year}")
        }
    }
}
fn preview_key(f: &Value) -> String {
    format!("{}:{}:{}", f["revision"], f["updatedAt"], f["activePageId"])
}
fn render_files() {
    let s = state::read(Clone::clone);
    if s.active_file_id.is_some() {
        return;
    }
    let q = input("files-search").trim().to_lowercase();
    let by_name = input("files-sort") == "name";
    let (pinned_only, list) = LOCAL.with(|s| (s.borrow().filter, s.borrow().list));
    text("files-count-all", &s.files.len().to_string());
    text("files-count-pinned", &s.pinned_file_ids.len().to_string());
    for (id, on) in [
        ("files-filter-all", !pinned_only),
        ("files-filter-pinned", pinned_only),
        ("files-grid", !list),
        ("files-list-toggle", list),
    ] {
        if let Some(e) = el(id) {
            let _ = e.set_attribute("aria-pressed", &on.to_string());
        }
    }
    if let Some(e) = el("files-list") {
        let _ = e.class_list().toggle_with_force("list-view", list);
    }
    let mut files: Vec<_> = s
        .files
        .iter()
        .filter(|f| {
            string(&f["name"]).to_lowercase().contains(&q)
                && (!pinned_only || s.pinned_file_ids.contains(&string(&f["id"])))
        })
        .collect();
    files.sort_by(|a, b| {
        let ap = s.pinned_file_ids.contains(&string(&a["id"]));
        let bp = s.pinned_file_ids.contains(&string(&b["id"]));
        bp.cmp(&ap).then_with(|| {
            if by_name {
                string(&a["name"])
                    .to_lowercase()
                    .cmp(&string(&b["name"]).to_lowercase())
            } else {
                string(&b["updatedAt"]).cmp(&string(&a["updatedAt"]))
            }
        })
    });
    text(
        "files-results",
        &format!(
            "{} files{}",
            files.len(),
            if q.is_empty() {
                " in your workspace"
            } else {
                " found"
            }
        ),
    );
    let mut markup = String::new();
    for f in files {
        let id = string(&f["id"]);
        let name = string(&f["name"]);
        let pinned = s.pinned_file_ids.contains(&id);
        let key = preview_key(f);
        let preview = LOCAL.with(|s| {
            s.borrow()
                .previews
                .get(&id)
                .filter(|p| p.0 == key)
                .map(|p| p.1.clone())
        });
        let image=match preview{Some(url)if !url.is_empty()=>format!("<img alt=\"\" src=\"{}\">",esc(&url)),Some(_)=>format!("<span class=files-preview-placeholder>{}<span>Preview unavailable</span></span>",icon("artboard")),None=>format!("<span class=files-preview-placeholder>{}</span>",icon("artboard"))};
        let pages = f["pageCount"].as_u64().unwrap_or(1);
        let details = format!(
            "{}{}",
            format_edited(&string(&f["updatedAt"])),
            if pages > 1 {
                format!(" · {pages} pages")
            } else {
                String::new()
            }
        );
        markup+=&format!("<div class=files-row data-file-id=\"{}\"><button class=files-open data-workspace-action=open data-id=\"{}\" title=\"{}\"><span class=files-preview aria-hidden=true>{}</span><span class=files-meta><span class=files-name>{}</span><span class=files-edited>{}</span></span></button><button class=\"files-pin icon-button\" data-workspace-action=pin data-id=\"{}\" aria-pressed={} aria-label=\"{} {}\">{}</button></div>",esc(&id),esc(&id),esc(&name),image,esc(&name),esc(&details),esc(&id),pinned,if pinned{"Unpin"}else{"Pin"},esc(&name),icon("pin"));
    }
    if markup.is_empty() {
        let (title, hint) = if !q.is_empty() {
            ("No matching files", "Try another name or clear the search.")
        } else if pinned_only {
            ("No pinned files", "Pin a file to keep it at the top of your workspace.")
        } else {
            ("No files yet", "Create a file to start designing.")
        };
        let create = if q.is_empty() && !pinned_only {
            "<button class=button data-workspace-action=new-file>New file</button>"
        } else {
            ""
        };
        markup = format!(
            "<div class=files-empty>{}<h2>{title}</h2><p>{hint}</p>{create}</div>",
            icon(if q.is_empty() { "page" } else { "search" })
        );
    }
    html("files-list", &markup);
    load_previews();
}
fn load_previews() {
    let files = state::read(|s| {
        if s.active_file_id.is_none() {
            s.files.clone()
        } else {
            vec![]
        }
    });
    for f in files {
        let id = string(&f["id"]);
        let key = preview_key(&f);
        let load = LOCAL.with(|s| {
            let mut s = s.borrow_mut();
            if s.loading.len() >= 2
                || s.loading.contains(&id)
                || s.previews.get(&id).map(|p| p.0 == key).unwrap_or(false)
            {
                false
            } else {
                s.loading.insert(id.clone());
                true
            }
        });
        if !load {
            continue;
        }
        crate::run(async move {
            let result = async {
                let r = api::response(
                    &format!("/api/file-preview?fileId={}", api::encode(&id)),
                    "GET",
                    None,
                )
                .await?;
                let b = JsFuture::from(r.blob().map_err(error)?)
                    .await
                    .map_err(error)?
                    .dyn_into::<web_sys::Blob>()
                    .map_err(error)?;
                web_sys::Url::create_object_url_with_blob(&b).map_err(error)
            }
            .await;
            let url = result.unwrap_or_default();
            LOCAL.with(|s| {
                let mut s = s.borrow_mut();
                s.loading.remove(&id);
                if let Some((_, old)) = s.previews.insert(id, (key, url)) {
                    if !old.is_empty() {
                        let _ = web_sys::Url::revoke_object_url(&old);
                    }
                }
            });
            render_files();
            Ok(())
        });
    }
}
fn render_left() {
    let s = state::read(Clone::clone);
    let p = state::page();
    let (tab, closed, mut expanded) = LOCAL.with(|s| {
        let s = s.borrow();
        (s.tab.clone(), s.pages_closed, s.expanded.clone())
    });
    for id in &s.selection {
        let mut id = id.clone();
        while let Some(parent) = state::find_parent(&s.file, &id) {
            id = string(&parent["id"]);
            if id.is_empty() {
                break;
            }
            expanded.insert(id.clone());
        }
    }
    for b in all("[data-left-tab]") {
        let on = attr(&b, "data-left-tab") == if tab == "theme" { "theme" } else { "design" };
        let _ = b.set_attribute("aria-selected", &on.to_string());
        let _ = b.class_list().toggle_with_force("active", on);
    }
    set_hidden("design-tab", tab == "theme");
    set_hidden("theme-tab", tab != "theme");
    set_hidden("pages", closed);
    if let Some(e) = el("pages-toggle") {
        let _ = e.set_attribute("aria-expanded", &(!closed).to_string());
    }
    let pages=state::items(&s.file["pages"]).iter().map(|p|{let id=string(&p["id"]);let on=false;format!("<div class=\"page-row {}\" role=option aria-selected={} tabindex=0 data-workspace-action=page data-id=\"{}\"><span class=page-icon>{}</span><span class=page-name>{}</span></div>",if on{"active"}else{""},on,esc(&id),icon("page"),esc(&string(&p["name"])))}).collect::<String>();
    html("pages", &pages);
    for row in all("#pages .page-row") {
        let active = s.file["activePageId"].as_str() == Some(attr(&row, "data-id").as_str());
        let _ = row.class_list().toggle_with_force("active", active);
        let _ = row.set_attribute("aria-selected", &active.to_string());
    }

    let mut tree = String::new();
    for n in state::items(&p["children"]) {
        layer(n, 0, &s.selection, &expanded, &mut tree);
    }
    if tree.is_empty() {
        tree = "<div class=theme-empty>No layers yet. Create an artboard to begin.</div>".into();
    }
    html("layers", &tree);
    for row in all("#layers [data-layer]") {
        let selected = s.selection.contains(&attr(&row, "data-layer"));
        let _ = row.class_list().toggle_with_force("selected", selected);
        let _ = row.set_attribute("aria-selected", &selected.to_string());
    }

    if tab == "theme" {
        crate::inspector::render_tokens();
    }
}
fn layer(
    n: &Value,
    depth: usize,
    selection: &[String],
    expanded: &HashSet<String>,
    out: &mut String,
) {
    let id = string(&n["id"]);
    let kids = state::items(&n["children"]);
    let open = expanded.contains(&id);
    let selected = false;
    let hidden = n["hidden"] == true;
    let locked = n["locked"] == true;
    let is_artboard = n["type"] == "artboard";
    out.push_str(&format!("<div class=\"layer {} {} {} {} {}\" data-layer=\"{}\" tabindex=0 role=treeitem aria-level={} aria-selected={} {} draggable=true style=\"padding-left:{}px;--indent:{}px\"><button class=twisty tabindex=-1 aria-label=\"Toggle children\">{}</button><span class=icon>{}</span><span class=name>{}</span><span class=actions><button class=\"lock {}\" aria-label=\"{}\">{}</button><button class=\"eye {}\" aria-label=\"{}\">{}</button></span></div>",if selected{"selected"}else{""},if is_artboard{"artboard"}else{""},if hidden{"hidden-layer"}else{""},if locked{"locked"}else{""},if open{""}else{"collapsed"},esc(&id),depth+1,selected,if kids.is_empty(){String::new()}else{format!("aria-expanded={open}")},depth*16,24+depth*16,if kids.is_empty(){""}else{"<span class=chev></span>"},icon(n["type"].as_str().unwrap_or("frame")),esc(&string(&n["name"])),if locked{"on"}else{""},if locked{"Unlock"}else{"Lock"},icon(if locked{"lock"}else{"unlock"}),if hidden{"on"}else{""},if hidden{"Show"}else{"Hide"},icon(if hidden{"eyeOff"}else{"eye"})));
    if open {
        for c in kids {
            layer(c, depth + 1, selection, expanded, out);
        }
    }
}
pub fn rename(kind: &str, id: &str) {
    let name = if kind == "file" {
        state::read(|s| {
            s.files
                .iter()
                .find(|f| f["id"].as_str() == Some(id))
                .map(|f| string(&f["name"]))
                .unwrap_or_default()
        })
    } else if kind == "page" {
        state::read(|s| {
            state::items(&s.file["pages"])
                .iter()
                .find(|p| p["id"].as_str() == Some(id))
                .map(|p| string(&p["name"]))
                .unwrap_or_default()
        })
    } else {
        state::node(id)
            .map(|n| string(&n["name"]))
            .unwrap_or_default()
    };
    open_dialog(&format!("Rename {kind}"),&format!("<label for=rename-input>Name</label><input id=rename-input value=\"{}\" maxlength=200>",esc(&name)),&format!("<button class=button data-close-dialog>Cancel</button><button class=\"button primary\" data-workspace-action=save-rename data-kind=\"{}\" data-id=\"{}\">Rename</button>",esc(kind),esc(id)));
    if let Some(e) = el("rename-input").and_then(|e| e.dyn_into::<web_sys::HtmlInputElement>().ok())
    {
        e.select();
    }
}
fn file_menu(x: f64, y: f64, id: Option<String>) {
    let s = state::read(Clone::clone);
    let id = id.unwrap_or_else(|| string(&s.file["id"]));
    menu(x,y,&format!("<button data-workspace-action=new-file>New file<span class=shortcut>⌘T</span></button><button data-workspace-action=clone-file data-id=\"{id}\">Duplicate file</button><button data-workspace-action=rename-file data-id=\"{id}\">Rename…</button><hr><button class=danger {} data-workspace-action=delete-file data-id=\"{id}\">Delete file…</button>",if s.files.len()<2{"disabled"}else{""},id=esc(&id)));
}
