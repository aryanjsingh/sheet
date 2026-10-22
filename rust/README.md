# Sheet in Rust

Sheet's desktop application uses a native Tauri window, an in-process Rust
HTTP/MCP service, and a Rust WebAssembly editor. WebKit on macOS (WebView2 on
Windows) renders the actual HTML/CSS design canvas. The interface is dark-only
and adapts Spectrum UI's component patterns.

Application state, editing, persistence, imports, exports, collaboration,
presentations and native window actions are implemented in Rust. The browser
loads wasm-bindgen's generated JavaScript ABI glue and one initialization import.
The standalone app does not run Node, Electron, Playwright, or the legacy editor
modules. Chromium and ffmpeg are external rendering/encoding engines controlled
directly by Rust.

The existing JavaScript source and reference tests remain in the repository for
migration comparisons. They are excluded from the Rust app bundle. The current
verification ledger is [verify/PARITY.md](verify/PARITY.md); source implementation
alone is not a claim that every legacy workflow has passed a regression test.

## Build and open

Install Rust and its WebAssembly target, plus the binding generator matching the
pinned frontend dependency:

```sh
rustup target add wasm32-unknown-unknown
cargo install wasm-bindgen-cli --version 0.2.128 --locked
cargo run --manifest-path rust/Cargo.toml -p xtask -- build
cargo run --manifest-path desktop/Cargo.toml
```

`WASM_BINDGEN` can point to an existing 0.2.128 generator. A repository-local
`rust/.tools/wasm-bindgen` is also detected. No npm step is required.

The standalone service is useful for development and MCP clients:

```sh
cargo run --manifest-path rust/Cargo.toml -p sheet-server -- --assets-dir rust/ui/dist
```

The default user data directory remains `~/Sheet`, with schema-7 JSON files in
`Designs`, images in `Assets`, and exports in `Exports`. Use `--data-dir` and
`--port` for isolated development. The desktop accepts `SHEET_DATA_DIR` and
`SHEET_ASSETS_DIR` for the same purpose. Verification never uses your real data.

## Standalone app

```sh
cargo run --manifest-path rust/Cargo.toml -p xtask -- package --install
```

This creates `dist/rust/Sheet.app` and its release ZIP on macOS, and installs a
copy in `~/Applications`. An existing installed copy is retained as a timestamped
backup. Packaging copies only the compiled editor, native executables, styles,
icons, render engines and attribution files.

Screenshots, previews, PDF and image exports need headless Chromium. Set
`SHEET_CHROMIUM` to a headless Chromium executable; the build also detects the
existing repository `.browsers` distribution. Video and AVIF export need ffmpeg;
set `SHEET_FFMPEG`, or packaging can reuse the existing ffmpeg-static binary.
These executables are bundled, so the installed app does not require them on PATH.

For an already-built development bundle, `package --no-build --debug` uses the
debug native artifacts. Release is the default for normal builds.

## MCP clients

Use `http://127.0.0.1:4317/mcp` for HTTP-capable clients. For stdio-only clients,
use the bundled `Contents/MacOS/sheet-mcp` executable, or build it directly:

```sh
cargo build --manifest-path rust/Cargo.toml -p sheet-mcp --release
rust/target/release/sheet-mcp --url http://127.0.0.1:4317
```

It forwards MCP JSON-RPC over HTTP without a Node runtime and writes only protocol
messages to stdout. `SHEET_URL` is also supported.

## Verification

```sh
cargo test --manifest-path rust/Cargo.toml -p sheet-core -p sheet-server -p sheet-mcp -p xtask
cargo check --manifest-path rust/Cargo.toml -p sheet-ui --target wasm32-unknown-unknown
python3 rust/verify/run.py --help
```

The Python stdlib harness creates a temporary workspace and its own server on
port 4397. It checks the native API/MCP, persistence, rendering and browser-loaded
WASM. API-only runs are explicitly marked incomplete. The legacy browser e2e
suite also accepts `SHEET_RUST_SERVER`, `SHEET_RUST_MCP`, and `SHEET_RUST_ASSETS`
so its user workflows can be compared against the new runtime.
