use std::cell::RefCell;
use wasm_bindgen::{closure::Closure, JsCast, JsValue};
use wasm_bindgen_futures::JsFuture;
use web_sys::*;

pub fn window() -> Window {
    web_sys::window().expect("browser window")
}
pub fn document() -> Document {
    window().document().expect("browser document")
}
pub fn el(id: &str) -> Option<Element> {
    document().get_element_by_id(id)
}
pub fn query(selector: &str) -> Option<Element> {
    document().query_selector(selector).ok().flatten()
}
pub fn all(selector: &str) -> Vec<Element> {
    document()
        .query_selector_all(selector)
        .map(|n| {
            (0..n.length())
                .filter_map(|i| n.item(i)?.dyn_into().ok())
                .collect()
        })
        .unwrap_or_default()
}
thread_local! { static HTML_CACHE: RefCell<std::collections::HashMap<String,(Element,String)>> = RefCell::new(std::collections::HashMap::new()); }
pub fn html(id: &str, content: &str) {
    if let Some(el) = el(id) {
        let same = HTML_CACHE.with(|c| {
            c.borrow()
                .get(id)
                .map(|(old, text)| old == &el && text == content)
                .unwrap_or(false)
        });
        if !same {
            el.set_inner_html(content);
            HTML_CACHE.with(|c| {
                c.borrow_mut().insert(id.into(), (el, content.into()));
            });
        }
    }
}
pub fn text(id: &str, content: &str) {
    if let Some(el) = el(id) {
        el.set_text_content(Some(content));
    }
}
pub fn esc(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&#39;")
}
pub fn listen(target: &EventTarget, event: &str, handler: impl FnMut(Event) + 'static) {
    let cb = Closure::wrap(Box::new(handler) as Box<dyn FnMut(Event)>);
    let opts = AddEventListenerOptions::new();
    opts.set_passive(false);
    let _ = target.add_event_listener_with_callback_and_add_event_listener_options(
        event,
        cb.as_ref().unchecked_ref(),
        &opts,
    );
    cb.forget();
}
pub fn value(el: &Element) -> String {
    if let Some(i) = el.dyn_ref::<HtmlInputElement>() {
        i.value()
    } else if let Some(i) = el.dyn_ref::<HtmlTextAreaElement>() {
        i.value()
    } else if let Some(i) = el.dyn_ref::<HtmlSelectElement>() {
        i.value()
    } else {
        el.text_content().unwrap_or_default()
    }
}
pub fn input(id: &str) -> String {
    el(id).map(|e| value(&e)).unwrap_or_default()
}
pub fn target(event: &Event) -> Option<Element> {
    event.target()?.dyn_into::<Element>().ok()
}
pub fn closest(event: &Event, selector: &str) -> Option<Element> {
    target(event)?.closest(selector).ok().flatten()
}
pub fn set_hidden(id: &str, hidden: bool) {
    if let Some(e) = el(id) {
        if hidden {
            let _ = e.set_attribute("hidden", "");
        } else {
            let _ = e.remove_attribute("hidden");
        }
    }
}
pub fn focus(id: &str) {
    if let Some(e) = el(id).and_then(|e| e.dyn_into::<HtmlElement>().ok()) {
        let _ = e.focus();
    }
}
pub fn later(ms: i32, f: impl FnOnce() + 'static) {
    let cb = Closure::once_into_js(f);
    let _ = window().set_timeout_with_callback_and_timeout_and_arguments_0(cb.unchecked_ref(), ms);
}
pub fn error(e: impl Into<JsValue>) -> String {
    let e: JsValue = e.into();
    e.as_string()
        .or_else(|| {
            js_sys::Reflect::get(&e, &"message".into())
                .ok()?
                .as_string()
        })
        .unwrap_or_else(|| format!("{e:?}"))
}
thread_local! { static TOAST: RefCell<u64> = const {RefCell::new(0)}; static PREVIOUS: RefCell<Option<HtmlElement>> = const {RefCell::new(None)}; }
pub fn toast(message: &str, error: bool) {
    if let Some(e) = el("toast") {
        e.set_text_content(Some(message));
        e.set_class_name(if error { "show error" } else { "show" });
        if error {
            if let Some(x) = query("#dialog[open] .dialog-error") {
                x.set_text_content(Some(message));
            }
        }
        let version = TOAST.with(|v| {
            *v.borrow_mut() += 1;
            *v.borrow()
        });
        later(if error { 8000 } else { 4200 }, move || {
            if TOAST.with(|v| *v.borrow() == version) {
                if let Some(e) = el("toast") {
                    e.set_class_name("");
                }
            }
        });
    }
}
pub fn open_dialog(title: &str, body: &str, actions: &str) {
    close_menu();
    let Some(d) = el("dialog").and_then(|x| x.dyn_into::<HtmlDialogElement>().ok()) else {
        return;
    };
    if !d.open() {
        PREVIOUS.with(|p| {
            *p.borrow_mut() = document().active_element().and_then(|x| x.dyn_into().ok())
        });
    }
    d.set_inner_html(&format!("<header class=dialog-head><h2>{}</h2><button class=icon-button data-close-dialog aria-label=Close>{}</button></header><div class=dialog-body>{}</div><p class=\"dialog-error team-error\" role=alert></p><footer class=\"dialog-foot dialog-actions\">{}</footer>",esc(title),icon("close"),body,actions));
    if !d.open() {
        let _ = d.show_modal();
    }
    // Start on the first visible field, then the main action. Never on Close, which only draws a
    // focus ring around the way out.
    for selector in [
        ".dialog-body :is(input:not([type=hidden]),textarea,select)",
        ".dialog-foot .button.primary",
        ".dialog-foot .button",
    ] {
        let Ok(found) = d.query_selector_all(selector) else {
            continue;
        };
        // Fields inside a closed disclosure cannot take focus, so check that it arrived.
        let focused = (0..found.length()).any(|i| {
            let Some(e) = found
                .item(i)
                .and_then(|n| n.dyn_into::<HtmlElement>().ok())
            else {
                return false;
            };
            let _ = e.focus();
            document().active_element().as_ref() == Some(e.as_ref())
        });
        if focused {
            break;
        }
    }
}
pub fn close_dialog() {
    if let Some(d) = el("dialog").and_then(|e| e.dyn_into::<HtmlDialogElement>().ok()) {
        d.close();
    }
}
pub fn close_menu() {
    html("menu-layer", "");
}
pub fn menu(x: f64, y: f64, body: &str) {
    html(
        "menu-layer",
        &format!(
            "<div class=menu role=menu style=\"position:fixed;left:{}px;top:{}px\">{body}</div>",
            x.max(4.),
            y.max(4.)
        ),
    );
    if let Some(m) = query("#menu-layer .menu") {
        let r = m.get_bounding_client_rect();
        let w = window()
            .inner_width()
            .ok()
            .and_then(|v| v.as_f64())
            .unwrap_or(1200.);
        let h = window()
            .inner_height()
            .ok()
            .and_then(|v| v.as_f64())
            .unwrap_or(800.);
        if let Some(m) = m.dyn_ref::<HtmlElement>() {
            let _ = m
                .style()
                .set_property("left", &format!("{}px", x.min(w - r.width() - 8.).max(4.)));
            let _ = m
                .style()
                .set_property("top", &format!("{}px", y.min(h - r.height() - 8.).max(4.)));
        }
        if let Ok(Some(b)) = m.query_selector("button:not(:disabled)") {
            if let Some(b) = b.dyn_ref::<HtmlElement>() {
                let _ = b.focus();
            }
        }
    }
}
pub async fn copy(text: &str) -> Result<(), String> {
    JsFuture::from(window().navigator().clipboard().write_text(text))
        .await
        .map_err(error)?;
    toast("Copied to clipboard", false);
    Ok(())
}
pub fn download(blob: &Blob, name: &str) -> Result<(), String> {
    let url = Url::create_object_url_with_blob(blob).map_err(error)?;
    let a = document()
        .create_element("a")
        .map_err(error)?
        .dyn_into::<HtmlAnchorElement>()
        .map_err(error)?;
    a.set_href(&url);
    a.set_download(name);
    document().body().unwrap().append_child(&a).map_err(error)?;
    a.click();
    a.remove();
    later(4000, move || {
        let _ = Url::revoke_object_url(&url);
    });
    Ok(())
}
pub fn text_blob(text: &str, mime: &str) -> Result<Blob, String> {
    let a = js_sys::Array::new();
    a.push(&JsValue::from_str(text));
    let opts = BlobPropertyBag::new();
    opts.set_type(mime);
    Blob::new_with_str_sequence_and_options(&a, &opts).map_err(error)
}
pub fn icon(name: &str) -> String {
    crate::icons::icon(name)
}
pub fn init() {
    listen(document().as_ref(), "click", |e| {
        if closest(&e, "[data-close-dialog]").is_some() {
            close_dialog();
        }
        if closest(&e, ".menu").is_none() && closest(&e, "[aria-haspopup=menu]").is_none() {
            close_menu();
        }
    });
    if let Some(d) = el("dialog") {
        listen(d.as_ref(), "close", |_| {
            PREVIOUS.with(|p| {
                if let Some(e) = p.borrow_mut().take() {
                    if e.is_connected() {
                        let _ = e.focus();
                    }
                }
            });
        });
    }
    listen(document().as_ref(), "keydown", |e| {
        let Some(k) = e.dyn_ref::<KeyboardEvent>() else {
            return;
        };
        if query(".menu").is_some() {
            match k.key().as_str() {
                "Escape" => {
                    e.prevent_default();
                    close_menu();
                    focus("canvas");
                }
                "ArrowDown" | "ArrowUp" => {
                    e.prevent_default();
                    let b = all(".menu button:not(:disabled)");
                    if b.is_empty() {
                        return;
                    }
                    let idx = b
                        .iter()
                        .position(|b| Some(b.clone()) == document().active_element())
                        .unwrap_or(0);
                    let i = if k.key() == "ArrowDown" {
                        (idx + 1) % b.len()
                    } else {
                        (idx + b.len() - 1) % b.len()
                    };
                    if let Some(h) = b[i].dyn_ref::<HtmlElement>() {
                        let _ = h.focus();
                    }
                }
                _ => {}
            }
        }
    });
}
