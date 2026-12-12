use crate::{
    api, commands,
    dom::*,
    state::{self, array, string},
};
use serde_json::{json, Value};
use std::cell::RefCell;
use wasm_bindgen::JsCast;
use web_sys::{
    HtmlDialogElement, HtmlElement, HtmlIFrameElement, HtmlSelectElement, KeyboardEvent,
};
#[derive(Clone, Debug)]
pub struct Screen {
    pub node: Value,
    pub page_id: String,
    pub page_name: String,
    pub board_id: String,
    pub parent: Option<Value>,
}
#[derive(Clone, Default)]
struct Present {
    open: bool,
    scope: String,
    selected: Vec<String>,
    frame_board: String,
    page_id: String,
    file_id: String,
    index: usize,
    actual: bool,
    sidebar: bool,
    sequence: Vec<Screen>,
    render_key: String,
    opener: Option<HtmlElement>,
}
thread_local! {static PRESENT:RefCell<Present>=RefCell::new(Present::default());static SHARE:RefCell<Value>=const{RefCell::new(Value::Null)};}
pub fn visible(n: &Value) -> bool {
    n["hidden"] != true
        && !string(&n["styles"]["display"])
            .trim()
            .eq_ignore_ascii_case("none")
        && !matches!(
            string(&n["styles"]["visibility"])
                .trim()
                .to_lowercase()
                .as_str(),
            "hidden" | "collapse"
        )
}
pub fn selected_screens(file: &Value, selection: &[String]) -> Vec<String> {
    fn visit(
        n: &Value,
        screen: &str,
        wanted: &[String],
        out: &mut std::collections::HashMap<String, String>,
    ) {
        if !visible(n) {
            return;
        }
        let id = string(&n["id"]);
        if wanted.contains(&id) {
            out.insert(id, screen.into());
        }
        for c in crate::state::items(&n["children"]) {
            visit(&c, screen, wanted, out);
        }
    }
    let mut found = std::collections::HashMap::new();
    for p in crate::state::items(&file["pages"]) {
        if !visible(&p) {
            continue;
        }
        for b in crate::state::items(&p["children"]) {
            if b["type"] != "artboard" || !visible(&b) {
                continue;
            }
            let id = string(&b["id"]);
            if selection.contains(&id) {
                found.insert(id.clone(), id.clone());
            }
            for c in crate::state::items(&b["children"]) {
                let screen = if c["type"] == "frame" {
                    string(&c["id"])
                } else {
                    id.clone()
                };
                visit(&c, &screen, selection, &mut found);
            }
        }
    }
    let mut out = vec![];
    for id in selection {
        if let Some(id) = found.get(id) {
            if !out.contains(id) {
                out.push(id.clone());
            }
        }
    }
    out
}
pub fn sequence(
    file: &Value,
    scope: &str,
    page: &str,
    selected: &[String],
    frame_board: &str,
) -> Vec<Screen> {
    let mut out = Vec::new();
    for p in crate::state::items(&file["pages"]) {
        let pid = string(&p["id"]);
        if !visible(&p) || (scope == "page" && pid != page) {
            continue;
        }
        for b in crate::state::items(&p["children"]) {
            if b["type"] != "artboard" || !visible(&b) {
                continue;
            }
            let bid = string(&b["id"]);
            let entry = |node: Value, parent: Option<Value>| Screen {
                node,
                page_id: pid.clone(),
                page_name: string(&p["name"]),
                board_id: bid.clone(),
                parent,
            };
            if scope != "frames" && (scope != "selected" || selected.contains(&bid)) {
                out.push(entry(b.clone(), None));
            }
            if (scope == "frames" && bid == frame_board) || scope == "selected" {
                for f in crate::state::items(&b["children"]) {
                    if f["type"] == "frame"
                        && visible(&f)
                        && (scope != "selected" || selected.contains(&string(&f["id"])))
                    {
                        out.push(entry(f.clone(), Some(b.clone())));
                    }
                }
            }
        }
    }
    out
}
fn initial() -> Present {
    let (file, selection) = state::read(|s| (s.file.clone(), s.selection.clone()));
    let selected = selected_screens(&file, &selection);
    let selected_entries = sequence(&file, "selected", "", &selected, "");
    let first = selected.first().and_then(|id| {
        selected_entries
            .iter()
            .find(|s| s.node["id"].as_str() == Some(id))
    });
    let frame_board = first.map(|s| s.board_id.clone()).unwrap_or_default();
    let scope = if selected.len() > 1 {
        "selected"
    } else if first.map(|s| s.parent.is_some()).unwrap_or(false) {
        "frames"
    } else {
        "page"
    };
    let page_id = string(&file["activePageId"]);
    let sequence = sequence(&file, scope, &page_id, &selected, &frame_board);
    let index = selected
        .first()
        .and_then(|id| {
            sequence
                .iter()
                .position(|s| s.node["id"].as_str() == Some(id))
        })
        .unwrap_or(0);
    Present {
        open: true,
        scope: scope.into(),
        selected,
        frame_board,
        page_id,
        file_id: string(&file["id"]),
        sequence,
        index,
        sidebar: true,
        ..Present::default()
    }
}
pub fn is_open() -> bool {
    PRESENT.with(|p| p.borrow().open)
}
pub fn init() {
    let Ok(d) = document().create_element("dialog") else {
        return;
    };
    d.set_id("presentation");
    d.set_class_name("presentation");
    let _ = d.set_attribute("aria-label", "Design presentation");
    d.set_inner_html(&format!("<header class=presentation-toolbar><div class=presentation-toolbar-start><button class=presentation-icon data-present=sidebar aria-label=\"Toggle screen list\">{}</button><span class=presentation-label>Present</span><span class=presentation-file id=present-file></span></div><div class=presentation-heading><strong id=present-title></strong><span id=present-page></span></div><div class=presentation-toolbar-end><button class=presentation-share-button data-present=share>{}Share</button><div class=presentation-modes><button data-present=fit aria-pressed=true>Fit</button><button data-present=actual aria-pressed=false>100%</button></div><button class=presentation-icon data-present=fullscreen aria-label=\"Enter fullscreen\">{}</button><button class=presentation-icon data-present=close aria-label=\"Exit presentation\">{}</button></div></header><div class=presentation-body><div class=presentation-sidebar-scrim data-present=sidebar></div><aside class=presentation-sidebar id=presentation-screens><div class=presentation-scope><label for=presentation-scope>Presentation set</label><select id=presentation-scope><option value=page>This page</option><option value=all>All pages</option><option value=frames>Frames in board</option><option value=selected>Selected screens</option></select><p id=present-detail></p></div><div class=presentation-list-label>Screens</div><nav class=presentation-list id=present-list aria-label=\"Choose a screen\"></nav></aside><section class=presentation-stage id=present-stage tabindex=0 aria-label=\"Presented design\"><div class=presentation-surface id=present-surface><div class=presentation-board id=present-board><iframe id=present-frame class=\"presentation-frame presentation-frame-ready\" sandbox=allow-same-origin title=\"Presented design\"></iframe></div></div><div class=presentation-empty id=present-empty hidden><strong>No visible screens in this set</strong><p>Choose another set or make a board visible on the canvas.</p></div></section></div><footer class=presentation-footer><span class=presentation-help>← → to navigate</span><div class=presentation-navigation><button class=\"presentation-icon presentation-previous\" data-present=previous aria-label=\"Previous screen\">{}</button><span class=presentation-count id=present-count role=status aria-live=polite></span><button class=presentation-icon data-present=next aria-label=\"Next screen\">{}</button></div><span class=\"presentation-help presentation-exit-hint\">Esc to exit</span></footer>",icon("sidebar"),icon("link"),icon("fit"),icon("close"),icon("arrowRight"),icon("arrowRight")));
    let _ = document().body().unwrap().append_child(&d);
    listen(d.as_ref(), "click", |e| {
        if let Some(b) = closest(&e, "[data-present]") {
            let action = b.get_attribute("data-present").unwrap_or_default();
            match action.as_str() {
                "close" => close(),
                "next" => navigate(1),
                "previous" => navigate(-1),
                "fit" | "actual" => {
                    PRESENT.with(|p| p.borrow_mut().actual = action == "actual");
                    render();
                }
                "sidebar" => {
                    PRESENT.with(|p| {
                        let mut p = p.borrow_mut();
                        p.sidebar = !p.sidebar;
                    });
                    render();
                }
                "fullscreen" => {
                    if document().fullscreen_element().is_some() {
                        document().exit_fullscreen();
                    } else if let Some(d) = el("presentation") {
                        if let Err(e) = d.request_fullscreen() {
                            toast(&error(e), true);
                        }
                    }
                }
                "share" => crate::run(share()),
                _ => {}
            }
        } else if let Some(b) = closest(&e, "[data-present-index]") {
            if let Ok(i) = b
                .get_attribute("data-present-index")
                .unwrap_or_default()
                .parse()
            {
                PRESENT.with(|p| p.borrow_mut().index = i);
                render();
            }
        }
    });
    listen(d.as_ref(), "cancel", |e| {
        e.prevent_default();
        close();
    });
    listen(d.as_ref(), "keydown", |e| {
        if crate::commands::is_typing(&e) {
            return;
        }
        let Some(k) = e.dyn_ref::<KeyboardEvent>() else {
            return;
        };
        match k.key().as_str() {
            "ArrowRight" | "ArrowDown" | "PageDown" | " " => {
                e.prevent_default();
                navigate(1);
            }
            "ArrowLeft" | "ArrowUp" | "PageUp" => {
                e.prevent_default();
                navigate(-1);
            }
            "Home" => {
                e.prevent_default();
                PRESENT.with(|p| p.borrow_mut().index = 0);
                render();
            }
            "End" => {
                e.prevent_default();
                PRESENT.with(|p| {
                    let n = p.borrow().sequence.len();
                    p.borrow_mut().index = n.saturating_sub(1);
                });
                render();
            }
            "f" | "1" => {
                e.prevent_default();
                PRESENT.with(|p| p.borrow_mut().actual = k.key() == "1");
                render();
            }
            "Escape" => {
                e.prevent_default();
                close();
            }
            _ => {}
        }
    });
    if let Some(e) = el("presentation-scope") {
        listen(e.as_ref(), "change", |_| {
            PRESENT.with(|p| {
                let mut p = p.borrow_mut();
                p.scope = input("presentation-scope");
                p.index = 0;
            });
            render();
        });
    }
    if let Some(e) = el("present-frame") {
        listen(e.as_ref(), "load", |_| layout());
    }
    listen(window().as_ref(), "resize", |_| layout());
    listen(document().as_ref(), "click", |e| {
        if let Some(b) = closest(&e, "[data-share-action]") {
            let a = b.get_attribute("data-share-action").unwrap_or_default();
            let id = b.get_attribute("data-share-id").unwrap_or_default();
            match a.as_str() {
                "refresh" => crate::run(share()),
                "team" => {
                    close_dialog();
                    commands::execute("team");
                }
                "create" => {
                    if b.has_attribute("disabled") {
                        return;
                    }
                    let _ = b.set_attribute("disabled", "");
                    crate::run(async move {
                        let result = create_share().await;
                        if let Err(ref e) = result {
                            if let Some(b) = query("[data-share-action=create]") {
                                let _ = b.remove_attribute("disabled");
                            }
                            toast(e, true);
                        }
                        result
                    });
                }
                "copy" | "open" => {
                    let url = SHARE.with(|s| {
                        array(&s.borrow()["presentations"])
                            .iter()
                            .find(|p| p["id"].as_str() == Some(&id))
                            .map(|p| string(&p["url"]))
                            .unwrap_or_default()
                    });
                    if safe_url(&url) {
                        if a == "copy" {
                            crate::run(async move { copy(&url).await });
                        } else {
                            let _ = window().open_with_url_and_target_and_features(
                                &url,
                                "_blank",
                                "noopener,noreferrer",
                            );
                        }
                    }
                }
                "revoke" => {
                    open_dialog("Stop sharing this link?","<p>People with the link will no longer be able to open this presentation.</p>",&format!("<button class=button data-share-action=refresh>Cancel</button><button class=\"button danger\" data-share-action=confirm-revoke data-share-id=\"{}\">Stop sharing</button>",esc(&id)));
                }
                "confirm-revoke" => crate::run(async move {
                    api::request(
                        &format!("/api/presentations/{}", api::encode(&id)),
                        "DELETE",
                        None,
                    )
                    .await?;
                    share().await
                }),
                _ => {}
            }
        }
    });
}
pub fn open() {
    if is_open() || state::read(|s| s.active_file_id.is_none()) {
        return;
    }
    let mut p = initial();
    p.opener = document().active_element().and_then(|e| e.dyn_into().ok());
    PRESENT.with(|s| *s.borrow_mut() = p);
    if let Some(d) = el("presentation").and_then(|e| e.dyn_into::<HtmlDialogElement>().ok()) {
        let _ = d.show_modal();
    }
    render();
    focus("present-stage");
}
fn close() {
    if document().fullscreen_element().is_some() {
        document().exit_fullscreen();
    }
    if let Some(d) = el("presentation").and_then(|e| e.dyn_into::<HtmlDialogElement>().ok()) {
        d.close();
    }
    PRESENT.with(|p| {
        let mut p = p.borrow_mut();
        p.open = false;
        if let Some(e) = p.opener.take() {
            if e.is_connected() {
                let _ = e.focus();
            }
        }
    });
}
fn navigate(delta: isize) {
    PRESENT.with(|p| {
        let mut p = p.borrow_mut();
        p.index = (p.index as isize + delta).clamp(0, p.sequence.len().saturating_sub(1) as isize)
            as usize;
    });
    render();
}
pub fn render() {
    if !is_open() {
        return;
    }
    let file = state::read(|s| s.file.clone());
    let mut p = PRESENT.with(|p| p.borrow().clone());
    if state::read(|s| s.active_file_id.as_deref() != Some(&p.file_id)) {
        close();
        return;
    }
    let previous = p.sequence.get(p.index).map(|s| string(&s.node["id"]));
    p.sequence = sequence(&file, &p.scope, &p.page_id, &p.selected, &p.frame_board);
    p.index = previous
        .and_then(|id| p.sequence.iter().position(|s| s.node["id"] == id))
        .unwrap_or(p.index)
        .min(p.sequence.len().saturating_sub(1));
    text("present-file", &string(&file["name"]));
    text(
        "present-count",
        &format!(
            "{} / {}",
            if p.sequence.is_empty() {
                0
            } else {
                p.index + 1
            },
            p.sequence.len()
        ),
    );
    text(
        "present-detail",
        match p.scope.as_str() {
            "all" => "Visible boards across every page.",
            "frames" => "Visible frames inside the selected board.",
            "selected" => "Screens selected when presentation began.",
            _ => "Visible boards on the current page.",
        },
    );
    if let Some(e) = el("presentation-scope").and_then(|e| e.dyn_into::<HtmlSelectElement>().ok()) {
        e.set_value(&p.scope);
    }
    if let Some(e) = el("presentation") {
        let _ = e
            .class_list()
            .toggle_with_force("presentation-sidebar-hidden", !p.sidebar);
        let _ = e
            .class_list()
            .toggle_with_force("presentation-actual", p.actual);
    }
    for b in all("[data-present]") {
        let a = b.get_attribute("data-present").unwrap_or_default();
        if a == "next" || a == "previous" {
            let disabled = if a == "next" {
                p.sequence.is_empty() || p.index + 1 >= p.sequence.len()
            } else {
                p.index == 0
            };
            if disabled {
                let _ = b.set_attribute("disabled", "");
            } else {
                let _ = b.remove_attribute("disabled");
            }
        }
        if a == "fit" || a == "actual" {
            let _ = b.set_attribute("aria-pressed", &((a == "actual") == p.actual).to_string());
        }
        if a == "sidebar" {
            let _ = b.set_attribute("aria-expanded", &p.sidebar.to_string());
        }
    }
    let list=p.sequence.iter().enumerate().map(|(i,s)|format!("<button class=presentation-screen data-present-index={i} {}><span class=presentation-screen-number>{:02}</span><span class=presentation-screen-name><strong>{}</strong><span>{}</span></span></button>",if i==p.index{"aria-current=step"}else{""},i+1,esc(&string(&s.node["name"])),esc(&s.page_name))).collect::<String>();
    html("present-list", &list);
    set_hidden("present-empty", !p.sequence.is_empty());
    set_hidden("present-surface", p.sequence.is_empty());
    if let Some(screen) = p.sequence.get(p.index) {
        text("present-title", &string(&screen.node["name"]));
        text("present-page", &screen.page_name);
        let key = format!("{}:{}", file["revision"], screen.node["id"]);
        if p.render_key != key {
            p.render_key = key;
            // Everything but the pages, which are replaced by this one screen below.
            let mut projected: Value = file
                .as_object()
                .map(|o| o.iter().filter(|(k, _)| *k != "pages").map(|(k, v)| (k.clone(), v.clone())).collect())
                .unwrap_or_default();
            let mut board = screen.node.clone();
            board["type"] = json!("artboard");
            if let Some(parent) = &screen.parent {
                let mut inherited = serde_json::Map::new();
                if let Some(styles) = parent["styles"].as_object() {
                    for (k, v) in styles {
                        if k.starts_with("--")
                            || [
                                "color",
                                "fontFamily",
                                "fontSize",
                                "fontWeight",
                                "lineHeight",
                                "letterSpacing",
                                "textAlign",
                            ]
                            .contains(&k.as_str())
                        {
                            inherited.insert(k.clone(), v.clone());
                        }
                    }
                }
                if let Some(styles) = board["styles"].as_object() {
                    inherited.extend(styles.clone());
                }
                board["styles"] = Value::Object(inherited);
            }
            projected["pages"] = json!([{"id":"presentation-page","children":[board]}]);
            match sheet_core::render::render_document(&projected, &string(&screen.node["id"])) {
                Ok(html) => {
                    if let Some(frame) =
                        el("present-frame").and_then(|e| e.dyn_into::<HtmlIFrameElement>().ok())
                    {
                        frame.set_srcdoc(&html);
                    }
                }
                Err(e) => toast(&e, true),
            }
        }
    } else {
        text("present-title", "No screens");
        text("present-page", "");
    }
    PRESENT.with(|s| *s.borrow_mut() = p);
    layout();
}
fn pixels(v: &Value) -> Option<f64> {
    v.as_f64()
        .or_else(|| v.as_str()?.trim().trim_end_matches("px").parse().ok())
        .filter(|n| n.is_finite() && *n > 0.)
}
pub fn scale(width: f64, height: f64, area_w: f64, area_h: f64, actual: bool) -> f64 {
    if actual {
        1.
    } else {
        (area_w.max(1.) / width.max(1.))
            .min(area_h.max(1.) / height.max(1.))
            .min(1.)
    }
}
fn layout() {
    let p = PRESENT.with(|p| p.borrow().clone());
    if !p.open {
        return;
    }
    let Some(screen) = p.sequence.get(p.index) else {
        return;
    };
    let Some(frame) = el("present-frame").and_then(|e| e.dyn_into::<HtmlIFrameElement>().ok())
    else {
        return;
    };
    let Some(stage) = el("present-stage") else {
        return;
    };
    let mut w = pixels(&screen.node["styles"]["width"]).unwrap_or(1440.);
    let mut h = pixels(&screen.node["styles"]["height"]).unwrap_or(900.);
    if let Some(d) = frame.content_document() {
        if let Ok(Some(root)) = d.query_selector(".sheet-root,[data-id]") {
            let r = root.get_bounding_client_rect();
            if r.width() > 0. {
                w = r.width();
            }
            if r.height() > 0. {
                h = r.height();
            }
        }
    }
    let z = scale(
        w,
        h,
        stage.client_width() as f64 - 64.,
        stage.client_height() as f64 - 64.,
        p.actual,
    );
    let _ = frame.style().set_property("width", &format!("{w}px"));
    let _ = frame.style().set_property("height", &format!("{h}px"));
    let _ = frame
        .style()
        .set_property("transform", &format!("scale({z})"));
    if let Some(b) = el("present-board").and_then(|e| e.dyn_into::<HtmlElement>().ok()) {
        let _ = b.style().set_property("width", &format!("{}px", w * z));
        let _ = b.style().set_property("height", &format!("{}px", h * z));
    }
}
pub fn safe_url(url: &str) -> bool {
    let rest = if let Some(s) = url.strip_prefix("https://") {
        s
    } else if let Some(s) = url.strip_prefix("http://") {
        let host = s
            .split('/')
            .next()
            .unwrap_or_default()
            .split(':')
            .next()
            .unwrap_or_default();
        if host != "localhost" && host != "127.0.0.1" {
            return false;
        }
        s
    } else {
        return false;
    };
    !rest.is_empty()
        && !rest.split('/').next().unwrap_or_default().contains('@')
        && !url.contains(['\n', '\r', '\\'])
}
pub async fn share() -> Result<(), String> {
    let (file, id) = state::read(|s| (s.file.clone(), string(&s.file["id"])));
    let data = api::get(&format!("/api/presentations?fileId={}", api::encode(&id))).await?;
    SHARE.with(|s| *s.borrow_mut() = data.clone());
    let body = if data["available"] == true {
        let p = if is_open() {
            PRESENT.with(|p| p.borrow().clone())
        } else {
            initial()
        };
        let mut options = String::new();
        for (scope, label) in [
            ("page", "This page"),
            ("all", "All pages"),
            ("frames", "Frames in board"),
            ("selected", "Selected screens"),
        ] {
            let count = sequence(&file, scope, &p.page_id, &p.selected, &p.frame_board).len();
            options += &format!(
                "<option value={scope} {} {}>{label} ({count})</option>",
                if count == 0 { "disabled" } else { "" },
                if scope == p.scope { "selected" } else { "" }
            );
        }
        let links=array(&data["presentations"]).iter().map(|l|{let id=esc(&string(&l["id"]));let url=string(&l["url"]);format!("<div class=presentation-share-link><strong>{}</strong><p>{}</p><p class=hint>{}</p><div class=presentation-share-link-actions><button class=button {} data-share-action=copy data-share-id=\"{id}\">Copy link</button><button class=button {} data-share-action=open data-share-id=\"{id}\">Open</button><button class=\"button danger\" data-share-action=revoke data-share-id=\"{id}\">Stop sharing</button></div></div>",esc(&string(&l["title"])),esc(&url),esc(&string(&l["expiresAt"])),if safe_url(&url){""}else{"disabled"},if safe_url(&url){""}else{"disabled"})}).collect::<String>();
        format!("<label for=share-title>Title</label><input id=share-title maxlength=160 value=\"{}\"><label for=share-scope>Screens</label><select id=share-scope>{options}</select><label for=share-expiry>Link expires</label><select id=share-expiry><option value=7>7 days</option><option value=30>30 days</option><option value=0>Never</option></select><p id=share-progress role=status></p><button class=\"button primary\" data-share-action=create>Create link</button><h3>Active links</h3>{}",esc(&string(&file["name"])),if links.is_empty(){"<p>No active links for this file.</p>".into()}else{links})
    } else if data["configured"] != true {
        "<p>Connect a team server to publish presentation links.</p><button class=button data-share-action=team>Team settings</button>".into()
    } else {
        format!(
            "<p>{}</p>",
            esc(data["error"]
                .as_str()
                .unwrap_or(if data["needsUpdate"] == true {
                    "The team server needs an update to support presentation links."
                } else {
                    "Sharing is unavailable. Check your team connection and retry."
                }))
        )
    };
    open_dialog("Share presentation",&body,"<button class=button data-share-action=refresh>Refresh</button><button class=button data-close-dialog>Done</button>");
    Ok(())
}
async fn create_share() -> Result<(), String> {
    let title = input("share-title").trim().to_string();
    if title.is_empty() {
        return Err("Enter a presentation title".into());
    }
    let p = if is_open() {
        PRESENT.with(|p| p.borrow().clone())
    } else {
        initial()
    };
    let file = state::read(|s| s.file.clone());
    let scope = input("share-scope");
    if sequence(&file, &scope, &p.page_id, &p.selected, &p.frame_board).is_empty() {
        return Err("Choose a set with visible screens".into());
    }
    text("share-progress", "Preparing presentation…");
    let polling = std::rc::Rc::new(std::cell::Cell::new(true));
    poll_progress(string(&file["id"]), polling.clone());
    let created=api::post("/api/presentations",json!({"fileId":file["id"],"revision":file["revision"],"title":title,"scope":scope,"pageId":p.page_id,"boardIds":p.selected,"frameBoardId":p.frame_board,"expiresInDays":input("share-expiry").parse::<u32>().unwrap_or(7)})).await;
    polling.set(false);
    let created = created?;
    if !safe_url(&string(&created["url"])) {
        return Err("The server returned an invalid presentation URL".into());
    }
    share().await?;
    toast("Presentation link created", false);
    Ok(())
}
fn poll_progress(id: String, active: std::rc::Rc<std::cell::Cell<bool>>) {
    later(700, move || {
        if !active.get() {
            return;
        }
        crate::run(async move {
            if let Ok(v) = api::get(&format!(
                "/api/presentations/progress?fileId={}",
                api::encode(&id)
            ))
            .await
            {
                if active.get() {
                    let p = &v["publishing"];
                    text(
                        "share-progress",
                        &format!(
                            "Preparing {} of {} screens…",
                            p["done"].as_u64().unwrap_or(0),
                            p["total"].as_u64().unwrap_or(0)
                        ),
                    );
                }
            }
            if active.get() {
                poll_progress(id, active);
            }
            Ok(())
        });
    });
}
#[cfg(test)]
mod tests {
    use super::*;
    fn file() -> Value {
        json!({"activePageId":"p","pages":[{"id":"p","children":[{"id":"a","type":"artboard","children":[{"id":"f","type":"frame","children":[{"id":"t","type":"text"}]}]},{"id":"hidden","type":"artboard","hidden":true}]}]})
    }
    #[test]
    fn excludes_hidden_screens() {
        assert_eq!(sequence(&file(), "page", "p", &[], "").len(), 1);
    }
    #[test]
    fn nested_selection_maps_to_frame() {
        assert_eq!(selected_screens(&file(), &["t".into()]), vec!["f"]);
        assert_eq!(sequence(&file(), "frames", "p", &[], "a").len(), 1);
    }
    #[test]
    fn fit_never_upscales_and_actual_preserves_size() {
        assert_eq!(scale(100., 100., 500., 500., false), 1.);
        assert_eq!(scale(1000., 500., 500., 500., false), 0.5);
        assert_eq!(scale(1000., 500., 500., 500., true), 1.);
    }
    #[test]
    fn rejects_executable_and_credential_share_urls() {
        for s in [
            "javascript:alert(1)",
            "https://user:pass@host/",
            "http://example.com/",
        ] {
            assert!(!safe_url(s));
        }
        assert!(safe_url("https://example.com/p/abc"));
        assert!(safe_url("http://127.0.0.1:3000/p/a"));
    }
}
