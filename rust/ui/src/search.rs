// Spectrum Command Search adapted to native Rust/web-sys DOM.
use crate::{
    api, canvas, commands,
    dom::*,
    state::{self, string},
};
use serde_json::{json, Value};
use std::cell::RefCell;
use wasm_bindgen::JsCast;
use web_sys::{HtmlDialogElement, HtmlElement, HtmlInputElement, KeyboardEvent};
#[derive(Clone)]
struct Item {
    group: String,
    label: String,
    icon: String,
    action: String,
    id: String,
}
#[derive(Default)]
struct Search {
    items: Vec<Item>,
    selected: usize,
    opener: Option<HtmlElement>,
}
thread_local! {static SEARCH:RefCell<Search>=RefCell::new(Search::default());}
pub fn init() {
    if let Ok(d) = document().create_element("dialog") {
        d.set_id("command-dialog");
        let _ = d.set_attribute("aria-label", "Search commands and files");
        d.set_inner_html(&format!("<div class=command-search>{}<input id=command-input role=combobox aria-label=\"Search commands, files, and layers\" aria-autocomplete=list aria-controls=command-results aria-expanded=true autocomplete=off spellcheck=false placeholder=\"Search commands, files, and layers…\"><button data-search-close aria-label=\"Close search\"><kbd>esc</kbd></button></div><div id=command-results role=listbox aria-label=\"Search results\"></div><div class=command-footer><span><kbd>↑</kbd><kbd>↓</kbd> to navigate <kbd>↵</kbd> to open</span><span>Sheet commands</span></div>", icon("search")));
        let _ = document().body().unwrap().append_child(&d);
        listen(d.as_ref(), "click", |e| {
            if target(&e).is_some_and(|t| t.id() == "command-dialog") {
                close();
                return;
            }
            if closest(&e, "[data-search-close]").is_some() {
                close();
            }
            if let Some(b) = closest(&e, "[data-search-index]") {
                if let Ok(i) = b
                    .get_attribute("data-search-index")
                    .unwrap_or_default()
                    .parse()
                {
                    activate(i);
                }
            }
        });
        listen(d.as_ref(), "close", |_| {
            if let Some(b) = el("command-button") {
                let _ = b.set_attribute("aria-expanded", "false");
            }
            SEARCH.with(|s| {
                if let Some(e) = s.borrow_mut().opener.take() {
                    if e.is_connected() {
                        let _ = e.focus();
                    }
                }
            });
        });
        listen(d.as_ref(), "keydown", |e| {
            let Some(k) = e.dyn_ref::<KeyboardEvent>() else {
                return;
            };
            match k.key().as_str() {
                "Escape" => {
                    e.prevent_default();
                    close();
                }
                "ArrowDown" | "ArrowUp" => {
                    e.prevent_default();
                    let (count, index) = SEARCH.with(|s| {
                        let s = s.borrow();
                        (s.items.len(), s.selected)
                    });
                    if count > 0 {
                        set_selected(if k.key() == "ArrowDown" {
                            (index + 1) % count
                        } else {
                            (index + count - 1) % count
                        });
                    }
                }
                "Enter" => {
                    if !k.is_composing() && closest(&e, "[data-search-close]").is_none() {
                        e.prevent_default();
                        activate(SEARCH.with(|s| s.borrow().selected));
                    }
                }
                _ => {}
            }
        });
    }
    if let Some(e) = el("command-input") {
        listen(e.as_ref(), "input", |_| render());
    }
}
fn walk(n: &Value, q: &str, items: &mut Vec<Item>) {
    if items.len() >= 160 {
        return;
    }
    if !q.is_empty() && string(&n["name"]).to_lowercase().contains(q) {
        items.push(Item {
            group: "Layers".into(),
            label: string(&n["name"]),
            icon: string(&n["type"]),
            action: "layer".into(),
            id: string(&n["id"]),
        });
    }
    for child in crate::state::items(&n["children"]) {
        walk(&child, q, items);
    }
}
fn candidates(q: &str) -> Vec<Item> {
    let mut out = Vec::new();
    for (group, action, label, ico) in [
        ("Workspace", "dashboard", "Go to Dashboard", "grid"),
        ("Workspace", "new-file", "Create a new file", "plus"),
        ("Workspace", "shortcuts", "Keyboard shortcuts", "code"),
        ("Workspace", "connect", "Connect your AI agent", "agent"),
        ("Workspace", "team", "Team settings", "agent"),
        ("Canvas", "artboard", "Create an artboard", "artboard"),
        ("Canvas", "image", "Insert image", "image"),
        ("Canvas", "html", "Insert HTML or SVG", "code"),
        ("Canvas", "zoom-fit", "Zoom to fit", "fit"),
        ("Canvas", "toggle-ui", "Toggle panels", "sidebar"),
        ("Canvas", "present", "Present boards", "play"),
        ("Canvas", "share", "Share presentation", "link"),
        ("Canvas", "export", "Export design", "download"),
        ("Canvas", "code", "Show code", "code"),
        ("Canvas", "comments", "Comments", "comment"),
        ("Canvas", "undo", "Undo", "undo"),
        ("Canvas", "redo", "Redo", "rotate"),
    ] {
        if group == "Canvas" && state::read(|s| s.active_file_id.is_none()) {
            continue;
        }
        if (action == "undo" || action == "redo")
            && !state::read(|s| s.history[action].as_bool().unwrap_or(false))
        {
            continue;
        }
        out.push(Item {
            group: group.into(),
            label: label.into(),
            action: action.into(),
            icon: ico.into(),
            id: String::new(),
        });
    }
    state::read(|s| {
        for f in &s.files {
            out.push(Item {
                group: "Files".into(),
                label: string(&f["name"]),
                action: "file".into(),
                id: string(&f["id"]),
                icon: "page".into(),
            });
        }
    });
    if state::read(|s| s.active_file_id.is_some()) {
        walk(&state::page(), q, &mut out);
    }
    out.into_iter()
        .filter(|i| {
            format!("{} {}", i.label, i.group)
                .to_lowercase()
                .contains(q)
        })
        .take(70)
        .collect()
}
fn render() {
    let items = candidates(&input("command-input").trim().to_lowercase());
    let mut group = String::new();
    let mut markup = String::new();
    for (i, item) in items.iter().enumerate() {
        if group != item.group {
            group = item.group.clone();
            markup += &format!(
                "<div class=command-group role=presentation>{}</div>",
                esc(&group)
            );
        }
        markup+=&format!("<button class=command-result id=command-result-{i} role=option tabindex=-1 data-search-index={i} aria-selected=false>{}<span>{}</span></button>",icon(&item.icon),esc(&item.label));
    }
    if markup.is_empty() {
        markup =
            "<div class=command-empty role=status>No results. Try a file name or command.</div>"
                .into();
    }
    html("command-results", &markup);
    SEARCH.with(|s| {
        s.borrow_mut().items = items;
    });
    set_selected(0);
}
fn set_selected(i: usize) {
    SEARCH.with(|s| s.borrow_mut().selected = i);
    for (b, row) in all(".command-result").iter().enumerate() {
        let _ = row.set_attribute("aria-selected", &(b == i).to_string());
    }
    if let Some(input) = el("command-input") {
        if let Some(row) = el(&format!("command-result-{i}")) {
            let _ = input.set_attribute("aria-activedescendant", &row.id());
            row.scroll_into_view_with_bool(false);
        } else {
            let _ = input.remove_attribute("aria-activedescendant");
        }
    }
}
pub fn open() {
    if let Some(d) = el("command-dialog").and_then(|e| e.dyn_into::<HtmlDialogElement>().ok()) {
        if d.open() {
            close();
            return;
        }
        if query("dialog[open]").is_some() {
            return;
        }
        SEARCH.with(|s| {
            s.borrow_mut().opener = document().active_element().and_then(|e| e.dyn_into().ok())
        });
        if let Some(i) = el("command-input").and_then(|e| e.dyn_into::<HtmlInputElement>().ok()) {
            i.set_value("");
        }
        render();
        let _ = d.show_modal();
        focus("command-input");
        if let Some(b) = el("command-button") {
            let _ = b.set_attribute("aria-expanded", "true");
        }
    }
}
fn close() {
    if let Some(d) = el("command-dialog").and_then(|e| e.dyn_into::<HtmlDialogElement>().ok()) {
        d.close();
    }
}
fn activate(i: usize) {
    let Some(item) = SEARCH.with(|s| s.borrow().items.get(i).cloned()) else {
        return;
    };
    close();
    later(0, move || match item.action.as_str() {
        "file" => crate::run(async move {
            api::ui("open_file", json!({"fileId":item.id})).await?;
            Ok(())
        }),
        "layer" => {
            crate::select(vec![item.id.clone()]);
            canvas::zoom_to_fit(Some(vec![item.id]));
        }
        _ => commands::execute(&item.action),
    });
}
