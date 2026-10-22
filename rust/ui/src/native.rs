//! Native window actions are Rust handlers, using only Tauri's generated IPC transport.
use crate::dom;
use serde_json::json;
use wasm_bindgen::JsCast;
use wasm_bindgen_futures::JsFuture;
use web_sys::MouseEvent;

async fn invoke(command: &str, args: serde_json::Value) -> Result<(), String> {
    let internals =
        js_sys::Reflect::get(&dom::window(), &"__TAURI_INTERNALS__".into()).map_err(dom::error)?;
    let f = js_sys::Reflect::get(&internals, &"invoke".into())
        .map_err(dom::error)?
        .dyn_into::<js_sys::Function>()
        .map_err(dom::error)?;
    let args = js_sys::JSON::parse(&args.to_string()).map_err(dom::error)?;
    let value = f
        .call2(&internals, &command.into(), &args)
        .map_err(dom::error)?
        .dyn_into::<js_sys::Promise>()
        .map_err(dom::error)?;
    JsFuture::from(value).await.map_err(dom::error)?;
    Ok(())
}
pub fn init() {
    if js_sys::Reflect::get(&dom::window(), &"__TAURI_INTERNALS__".into())
        .map(|v| v.is_undefined())
        .unwrap_or(true)
    {
        return;
    }
    if let Some(strip) = dom::el("strip") {
        dom::listen(strip.as_ref(), "mousedown", |event| {
            let Some(mouse) = event.dyn_ref::<MouseEvent>() else {
                return;
            };
            if mouse.button() != 0 {
                return;
            }
            if dom::closest(
                &event,
                "button,a,input,select,textarea,[contenteditable],#strip-tabs,.file-tab",
            )
            .is_some()
            {
                return;
            }
            event.prevent_default();
            let action = if mouse.detail() == 2 { "zoom" } else { "drag" };
            crate::run(async move { invoke("sheet_window", json!({"action":action})).await });
        });
    }
    dom::listen(dom::document().as_ref(), "click", |event| {
        if let Some(button) = dom::closest(&event, "[data-window-action]") {
            let action = button
                .get_attribute("data-window-action")
                .unwrap_or_default();
            crate::run(async move { invoke("sheet_window", json!({"action":action})).await });
        }
    });
    if dom::window()
        .navigator()
        .user_agent()
        .unwrap_or_default()
        .contains("Windows")
    {
        dom::listen(dom::document().as_ref(), "fullscreenchange", |_| {
            let action = if dom::document().fullscreen_element().is_some() {
                "fullscreen"
            } else {
                "windowed"
            };
            crate::run(async move { invoke("sheet_window", json!({"action":action})).await });
        });
    }
}
