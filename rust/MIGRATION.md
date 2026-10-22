# Rust implementation contract

The shipping app is Rust: native Tauri desktop, an in-process Rust HTTP/MCP service,
and a Rust WebAssembly editor using WebKit's real DOM/CSS renderer. Static HTML/CSS
are assets. wasm-bindgen's generated JavaScript ABI glue is infrastructure, not
handwritten application logic. No Node or Electron is needed in the new bundle.

Preserve schema-7 design files and the existing HTTP endpoint/MCP shapes. Legacy
JavaScript remains reference material during migration, never a runtime fallback.
Dark mode is the only UI appearance. Preserve user artboard colors.

## Ownership

- core worker: `core/`, except `core/src/render.rs`.
- service worker: `server/`, except `render.rs`, `sync.rs`, `presentations.rs`, `updates.rs`.
- rendering worker: `core/src/render.rs`, `server/src/render.rs`.
- UI worker: all `ui/`; may split its own work through Codex CLI with file ownership.
- services worker: `server/src/sync.rs`, `presentations.rs`, `updates.rs`.
- root: `desktop/`, `xtask/`, workspace, docs, integration tests, packaging.

## Core contract

Use `serde_json::Value` matching existing schema, not a lossy replacement model.
Export these functions from sheet_core:

```rust
pub fn new_file(name: &str) -> Value;
pub fn apply(file: &mut Value, op: &str, args: &Value) -> Result<Value, String>;
pub fn find<'a>(file: &'a Value, id: &str) -> Option<&'a Value>;
pub fn page<'a>(file: &'a Value, id: Option<&str>) -> Option<&'a Value>;
pub fn summary(file: &Value) -> Value;
pub fn walk(file: &Value) -> Vec<&Value>;
pub fn normalize_styles(styles: &Value) -> Value;
pub fn import_html(file: &mut Value, html: &str) -> Result<Vec<Value>, String>;
```

`apply` must be atomic on error and handles document operations, not file-list/UI
workspace operations. Server owns revision increments, timestamps, undo history,
selection persistence and disk transactions. Core IDs remain compatible with IDs
in existing files. New-file IDs may be UUIDs without hyphens. No OS-specific code
in core; must compile to wasm32.

Rendering worker implements/reexports through `sheet_core::render`:

```rust
pub fn render_node(node: &Value, editing: bool) -> String;
pub fn render_document(file: &Value, node_id: &str) -> Result<String, String>;
pub fn to_jsx(file: &Value, node_id: &str) -> Result<String, String>;
pub fn token_css(file: &Value) -> String;
```

`editing` nodes have `data-id` attributes and the existing canvas-compatible
classes; artboard world position is applied by the UI outside screenshot HTML.
Treat imported HTML/SVG/styles as untrusted data; no scripts/events/executable URLs.

## Server contract

`sheet_server::Server::start(data_dir: PathBuf, assets_dir: PathBuf, port: u16)`
returns `Result<Server, String>`, starts an owned background Tokio runtime thread,
binds only loopback, and exposes `prepare_reload(&self)->Result<(),String>`,
`cancel_reload(&self)`, `stop(&self)->Result<(),String>`. Stop drains work and saves.
Binary `sheet-server` supports `--data-dir`, `--assets-dir`, `--port` and Ctrl-C.

HTTP APIs retain `/api/bootstrap`, `/api/events` SSE full snapshots, `/api/ui`
`{op,args}` -> `{result,snapshot}`, `/api/tool`, `/api/health`, `/mcp` JSON-RPC
streamable HTTP, `/api/export`, `/api/file-preview`, `/file-assets/...`.
Preserve origin/Host validation, bearer-token protection, atomic save/undo and
input validation. MCP schemas live at existing `src/server/tool-schemas.json`.

Optional services communicate via standalone async functions, avoiding shared
workspace locks. Root will wire them after primary server compiles.

Rendering native API:

```rust
pub async fn export(file: &Value, node_id: &str, format: &str, scale: f64,
                    assets_dir: &Path) -> Result<Vec<u8>, String>;
pub async fn layout(file: &Value, node_id: &str, assets_dir: &Path)
                    -> Result<Value, String>;
```

Locate renderer executable via `SHEET_CHROMIUM`, assets_dir's `renderer/`, then
repository `.browsers/`. Chromium and ffmpeg are bundled external render engines,
controlled directly from Rust. Do not depend on Playwright or Node.

## Frontend contract

Rust WASM uses the existing dark Spectrum HTML/CSS and HTTP JSON APIs. Make a
script-free `ui/index.html` from `public/index.html`; the only module script loads
generated `pkg/sheet_ui.js` and initializes WASM. No legacy `.mjs` imports.
Bind UI events in Rust. Preserve file dashboard/search/pins/tabs, layer/page/tree
navigation, actual HTML canvas with pan/zoom/selection/drag/resize, inspector,
tools, tokens, comments, undo/redo, import/export, presentation and command search.
Show recoverable errors and keyboard/focus behavior. Use SSE remote updates.

## Build

`cargo build --manifest-path rust/Cargo.toml -p sheet-ui --target wasm32-unknown-unknown --release`
and wasm-bindgen 0.2.128 `--target web --out-dir rust/ui/pkg` generate browser assets.
Native desktop links sheet-server directly. `xtask` is the Rust build/packaging
tool. Production assets contain CSS, HTML, WASM/glue, icons and licenses, never
legacy editor/server `.mjs` or node_modules.
