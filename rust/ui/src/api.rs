use crate::{dom, state};
use futures::lock::Mutex;
use serde_json::{json, Value};
use std::{
    cell::{Cell, RefCell},
    rc::Rc,
};
use wasm_bindgen::{JsCast, JsValue};
use wasm_bindgen_futures::JsFuture;
use web_sys::{EventSource, MessageEvent, RequestInit, Response};
thread_local! {
    static WRITES: Rc<Mutex<()>> = Rc::new(Mutex::new(()));
    static SOURCE: RefCell<Option<EventSource>> = const {RefCell::new(None)};
    static PENDING: Cell<u32> = const {Cell::new(0)};
    static FAILURES: Cell<u64> = const {Cell::new(0)};
    // A whole-state reload is in flight, and whether another must follow it.
    static RESYNC: Cell<(bool, bool)> = const {Cell::new((false, false))};
}
/// Applies a state update from the server, rendering only when something changed.
fn receive(snapshot: &Value) {
    let changed = state::update(|s| s.apply(snapshot));
    if state::read(|s| s.stale) {
        resync();
    } else if changed {
        crate::render("remote");
    }
}
/// Reloads the whole state after a missed edit. Never overlaps: a later request waits for
/// the one in flight, so an older answer cannot land after a newer one.
fn resync() {
    if RESYNC.with(|r| r.replace((true, r.get().0))).0 {
        return;
    }
    crate::run(async {
        loop {
            let result = get("/api/bootstrap").await;
            if let Ok(v) = &result {
                if state::update(|s| s.apply(v)) {
                    crate::render("remote");
                }
            }
            let again = RESYNC.with(|r| {
                let again = r.get().1;
                r.set((again, false));
                again
            });
            if !again {
                return result.map(|_| ());
            }
        }
    });
}
fn known() -> Value {
    state::read(|s| s.known())
        .map(|(id, revision)| json!([{"fileId":id,"revision":revision}]))
        .unwrap_or(json!([]))
}
pub fn pending() -> u32 {
    PENDING.with(Cell::get)
}
pub fn failures() -> u64 {
    FAILURES.with(Cell::get)
}
pub async fn drain(checkpoint: u64) -> Result<(), String> {
    let lock = WRITES.with(Clone::clone);
    let _guard = lock.lock().await;
    if failures() != checkpoint {
        return Err("A change could not be saved. Resolve the error before continuing.".into());
    }
    Ok(())
}
pub async fn response(path: &str, method: &str, body: Option<Value>) -> Result<Response, String> {
    let opts = RequestInit::new();
    opts.set_method(method);
    let headers = web_sys::Headers::new().map_err(dom::error)?;
    let token = state::read(|s| s.token.clone());
    if !token.is_empty() {
        headers
            .set("Authorization", &format!("Bearer {token}"))
            .map_err(dom::error)?;
    }
    if let Some(body) = body {
        headers
            .set("Content-Type", "application/json")
            .map_err(dom::error)?;
        opts.set_body(&JsValue::from_str(&body.to_string()));
    }
    opts.set_headers(&headers);
    let controller = web_sys::AbortController::new().map_err(dom::error)?;
    opts.set_signal(Some(&controller.signal()));
    let c = controller.clone();
    let timer = wasm_bindgen::closure::Closure::once(move || c.abort());
    let timer_id = dom::window()
        .set_timeout_with_callback_and_timeout_and_arguments_0(
            timer.as_ref().unchecked_ref(),
            120000,
        )
        .map_err(dom::error)?;
    let result = JsFuture::from(dom::window().fetch_with_str_and_init(path, &opts)).await;
    dom::window().clear_timeout_with_handle(timer_id);
    let response = result
        .map_err(|e| format!("Connection failed: {}", dom::error(e)))?
        .dyn_into::<Response>()
        .map_err(dom::error)?;
    if !response.ok() {
        let code = response.status();
        let text = JsFuture::from(response.text().map_err(dom::error)?)
            .await
            .ok()
            .and_then(|x| x.as_string())
            .unwrap_or_default();
        let message = serde_json::from_str::<Value>(&text)
            .ok()
            .and_then(|v| v["error"].as_str().map(str::to_string))
            .unwrap_or_else(|| {
                format!(
                    "Request failed ({code}): {}",
                    text.chars().take(200).collect::<String>()
                )
            });
        return Err(message);
    }
    Ok(response)
}
pub async fn request(path: &str, method: &str, body: Option<Value>) -> Result<Value, String> {
    let r = response(path, method, body).await?;
    let text = JsFuture::from(r.text().map_err(dom::error)?)
        .await
        .map_err(dom::error)?
        .as_string()
        .unwrap_or_default();
    if text.is_empty() {
        return Ok(Value::Null);
    }
    serde_json::from_str(&text).map_err(|e| format!("Invalid server response: {e}"))
}
pub async fn get(path: &str) -> Result<Value, String> {
    request(path, "GET", None).await
}
pub async fn post(path: &str, body: Value) -> Result<Value, String> {
    request(path, "POST", Some(body)).await
}
pub async fn ui(op: &str, mut args: Value) -> Result<Value, String> {
    if !args.is_object() {
        args = json!({});
    }
    if args.get("fileId").is_none() {
        if let Some(id) = state::read(|s| s.file["id"].as_str().map(str::to_string)) {
            args["fileId"] = json!(id);
        }
    }
    PENDING.with(|p| p.set(p.get() + 1));
    let lock = WRITES.with(Clone::clone);
    let guard = lock.lock().await;
    let result = post("/api/ui", json!({"op":op,"args":args,"known":known()})).await;
    drop(guard);
    PENDING.with(|p| p.set(p.get().saturating_sub(1)));
    match result {
        Ok(data) => {
            if !data["snapshot"].is_null() {
                receive(&data["snapshot"]);
            }
            Ok(data["result"].clone())
        }
        Err(e) => {
            FAILURES.with(|f| f.set(f.get() + 1));
            Err(e)
        }
    }
}
pub async fn tool(name: &str, mut args: Value) -> Result<Value, String> {
    if args.get("fileId").is_none() {
        args["fileId"] = state::read(|s| s.file["id"].clone());
    }
    let data = post("/api/tool", json!({"name":name,"args":args})).await?;
    let last = data["content"]
        .as_array()
        .and_then(|c| c.iter().rev().find(|c| c["type"] == "text"))
        .and_then(|x| x["text"].as_str())
        .unwrap_or("");
    if data["isError"] == true {
        return Err(last.into());
    }
    Ok(serde_json::from_str(last).unwrap_or_else(|_| json!(last)))
}
pub fn encode(s: &str) -> String {
    let mut out = String::new();
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&b) {
            out.push(b as char);
        } else {
            use std::fmt::Write;
            let _ = write!(out, "%{b:02X}");
        }
    }
    out
}
#[cfg(test)]
mod tests {
    #[test]
    fn encodes_unicode_and_query_delimiters() {
        assert_eq!(super::encode("a&b= 你好"), "a%26b%3D%20%E4%BD%A0%E5%A5%BD");
    }
}
pub async fn bootstrap() -> Result<(), String> {
    let data = get("/api/bootstrap").await?;
    if !state::update(|s| s.apply(&data)) {
        return Err("Server did not provide a document snapshot".into());
    }
    crate::render("state");
    connect()?;
    let search = dom::window().location().search().unwrap_or_default();
    if search.contains("file=") {
        let reference = dom::window().location().href().unwrap_or_default();
        match ui("open_reference", json!({"reference":reference})).await {
            Ok(r) => {
                let ids = state::strings(&r["nodeIds"]);
                crate::select(ids.clone());
                if !ids.is_empty() {
                    dom::later(0, move || crate::canvas::zoom_to_fit(Some(ids)));
                }
            }
            Err(e) => dom::toast(&e, true),
        }
    }
    Ok(())
}
pub fn connect() -> Result<(), String> {
    SOURCE.with(|s| {
        if let Some(s) = s.borrow_mut().take() {
            s.close();
        }
    });
    let url = match state::read(|s| s.known()) {
        Some((id, revision)) => format!("/api/events?deltas=1&file={}&revision={revision}", encode(&id)),
        None => "/api/events?deltas=1".into(),
    };
    let source = EventSource::new(&url).map_err(dom::error)?;
    dom::listen(source.as_ref(), "message", |e| {
        let Some(e) = e.dyn_ref::<MessageEvent>() else {
            return;
        };
        if let Some(text) = e.data().as_string() {
            match serde_json::from_str::<Value>(&text) {
                Ok(v) => {
                    state::update(|s| s.connected = true);
                    receive(&v);
                }
                Err(_) => dom::toast("An update could not be read. Reconnecting…", true),
            }
        }
    });
    dom::listen(source.as_ref(), "open", |_| {
        state::update(|s| s.connected = true);
        crate::services::render();
    });
    dom::listen(source.as_ref(), "error", |_| {
        state::update(|s| s.connected = false);
        crate::services::render();
    });
    dom::listen(source.as_ref(), "team", |e| {
        if let Some(e) = e.dyn_ref::<MessageEvent>() {
            if let Some(t) = e.data().as_string() {
                if let Ok(v) = serde_json::from_str(&t) {
                    state::update(|s| s.team = v);
                    crate::services::render();
                }
            }
        }
    });
    dom::listen(source.as_ref(), "presence", |e| {
        if let Some(e) = e.dyn_ref::<MessageEvent>() {
            if let Some(t) = e.data().as_string() {
                if let Ok(v) = serde_json::from_str(&t) {
                    crate::services::presence(v);
                }
            }
        }
    });
    SOURCE.with(|s| *s.borrow_mut() = Some(source));
    Ok(())
}
