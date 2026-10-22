# UI worker integration contract

Only edit your assigned modules. Main worker owns lib.rs, state.rs, dom.rs, workspace.rs, commands.rs, presentation.rs, services.rs, Cargo.toml, index.html/CSS. Do not change core/server/public.

Shared API (being implemented now):
- `crate::state::{read, update, State, page, node, parent}`. `read(|s: &State| -> R)`, `update(|s: &mut State| -> R)`. State has `file: serde_json::Value`, `files: Vec<Value>`, `selection: Vec<String>`, `tool: String`, `token: String`, `origin: String`, `root: String`, `active_file_id: Option<String>`, `history: Value`, `team: Value`, `activity: Vec<Value>`, `connected: bool`, `open_tabs: Vec<String>`, `pinned_file_ids: Vec<String>`. `page() -> Value` returns active page clone; `node(id: &str) -> Option<Value>`; `parent(id: &str) -> Option<Value>`.
- `crate::api::{ui, get, post, tool}` async -> Result<Value,String>. ui(op:&str,args:Value) adds fileId if missing, serializes mutations, applies snapshot, calls crate::render("remote"). get(path:&str), post(path:&str,body:Value), tool(name:&str,args:Value). No core mutation in UI needed; server owns undo/revisions.
- `crate::select(ids: Vec<String>)` updates selection, calls render("selection"), queues server select. `crate::render(reason:&str)` renders modules, must not run inside state borrow.
- `crate::run(future: impl Future<Output=Result<(),String>>+'static)` spawn_local with errors via toast.
- `crate::dom::{document, window, el, query, all, html, text, esc, listen, value, input, toast, open_dialog, close_dialog, copy, download, icon, set_hidden, target, closest}`.
  - document() -> Document, window() -> Window
  - el(id:&str)->Option<Element>; query(selector:&str)->Option<Element>; all(selector:&str)->Vec<Element>
  - html(id:&str,content:&str); text(id:&str,content:&str); esc(&str)->String
  - listen(target:&web_sys::EventTarget,event:&str,handler:impl FnMut(web_sys::Event)+'static) (persistent handlers only; use delegation on existing container)
  - value(el:&Element)->String; input(id:&str)->String
  - toast(message:&str,error:bool)
  - open_dialog(title:&str,body:&str,actions:&str) renders shared dialog with .dialog-body and .dialog-error, actions HTML. Buttons data-close-dialog close. Other actions require your delegated handler. Dialog stays open on errors. close_dialog().
  - async copy(text:&str)->Result<(),String>; download(blob:&Blob,name:&str)->Result<(),String>
  - icon(name:&str)->String (legacy names: select,hand,frameTool,rectangle,pen,textTool,insert,comment,plus,code,eye,lock,unlock,etc)
  - set_hidden(id:&str,hidden:bool); target(&Event)->Option<Element>; closest(&Event,selector:&str)->Option<Element>
- `crate::commands::execute(action:&str)` dispatch existing document operations and UI commands; `crate::commands::insert_html(html:String)` async Result<Vec<String>,String>; `crate::commands::connect_dialog()`.
- Core rendering contract from MIGRATION.md is available via sheet_core::render.

Canvas worker owns `src/canvas.rs` (and canvas tests within module) only:
Export init(), render(reason:&str), set_tool(tool:&str), zoom_to_fit(ids:Option<Vec<String>>), set_zoom(f64), zoom()->f64, element_for(id:&str)->Option<Element>, start_editing(id:&str), async finish_editing()->Result<(),String>, async finish_pen(closed:bool)->Result<(),String>, is_editing()->bool. Use own thread_local view/gesture state. Parent binds canvas context menu and most hotkeys; canvas binds Space, wheel, pointer, doubleclick and pen Enter/Escape. Parent may call inspector::open_comments(). Preserve DOM/CSS, safe render, artboard positioning, overlays/resize handles, text edit, free move + flow reorder, draw frame/rect/text, pen, comments, zoom/pan, view per file/page, labels/pins. No handwritten JS. Don't change other owned modules; communicate additional needs in final. Study legacy full canvas.mjs.

Inspector worker owns `src/inspector.rs` (and inspector tests within module) only:
Export init(), render(reason:&str), open_comments(), toggle_code(), render_tokens(). Handle inspector CSS/text/attrs/SVG/image/fill/stroke/effects/auto-layout/sizing/multi-selection, comments add/reply/resolve/delete, tokens add/edit/delete, code panel. Use delegation on #inspector, #theme-tab, #dialog with namespaced data-inspector-action fields; no colliding main data-action. Main owns export dialogs. Inspect full inspector.mjs and token portion of left-panel.mjs. Main renders theme tab through render_tokens(). No placeholder panels. Do not write Cargo.toml; report needed web-sys features. No handwritten JS.

Compile blockers may be present in core because another worker is writing it; don't edit it. Native unit tests for pure helpers useful. Use `rustfmt --edition 2021 <your module>`; do NOT format whole workspace. No commits/reverts.

Integration update: parent corrected canvas empty state (set_hidden true for nonempty pages), fixed selection-link query parameters, HTML cache and stable layer selection. All shared modules exist. Cargo target/debug build lock has other worker native builds; parent's active isolated wasm32 check target directory is /tmp/sheet-ui-wasm-check. Parent will collect compiler diagnostics and integrate. Preserve these parent fixes.
Parent integration update: main shared cargo check now compiling (pid52996, session88357) after lock. Also isolated parent target /tmp/sheet-ui-wasm-check nearing sheet-core. Avoid starting additional whole dependency rebuilds; parent handles final shared build/test. Parent will report errors via /tmp/sheet-ui-progress.txt. Please finish own code and handoff promptly.
Parent wasm32 check reached UI: only compile error was inspector font search `let body` inferred str; parent fixed it to `let body: String`. No canvas compilation errors. Release build still running. Please do not start more compile dependency trees.
