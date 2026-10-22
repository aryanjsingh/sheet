//! Sheet's application logic lives in Rust. The only browser JavaScript is the
//! wasm-bindgen-generated ABI and the single initialization import in index.html.
pub mod api;
pub mod native;
pub mod canvas;
pub mod commands;
pub mod dom;
mod icons;
pub mod inspector;
pub mod presentation;
pub mod search;
pub mod services;
pub mod state;
pub mod workspace;
use serde_json::json;
use std::{cell::Cell,future::Future};
use wasm_bindgen::prelude::*;
thread_local!{static SELECTION_VERSION:Cell<u64>=const{Cell::new(0)};static RENDERING:Cell<bool>=const{Cell::new(false)};}
pub fn run(future:impl Future<Output=Result<(),String>>+'static){wasm_bindgen_futures::spawn_local(async move{if let Err(error)=future.await{dom::toast(&error,true);}});}
pub fn render(reason:&str){if RENDERING.with(|r|r.replace(true)){return;}workspace::render(reason);canvas::render(reason);inspector::render(reason);commands::render();services::render();presentation::render();RENDERING.with(|r|r.set(false));}
pub fn select(mut ids:Vec<String>){ids.retain(|id|state::node(id).is_some());let mut unique=std::collections::HashSet::new();ids.retain(|id|unique.insert(id.clone()));state::update(|s|s.selection=ids.clone());render("selection");let version=SELECTION_VERSION.with(|v|{v.set(v.get()+1);v.get()});let file=state::read(|s|s.file["id"].clone());dom::later(120,move||{if SELECTION_VERSION.with(|v|v.get())!=version||state::read(|s|s.file["id"]!=file){return;}run(async move{api::ui("select",json!({"fileId":file,"nodeIds":ids})).await?;Ok(())});});}
#[wasm_bindgen(start)]
pub fn start()->Result<(),JsValue>{console_error_panic_hook::set_once();dom::init();native::init();workspace::init();canvas::init();inspector::init();commands::init();search::init();presentation::init();services::init();run(async{if let Err(error)=api::bootstrap().await{dom::open_dialog("Sheet couldn’t connect",&format!("<p>{}</p><p>Your files are still saved on this computer. Retry when the service is available.</p>",dom::esc(&error)),"<button class=\"button primary\" data-action=retry-bootstrap>Retry</button>");}Ok(())});Ok(())}
