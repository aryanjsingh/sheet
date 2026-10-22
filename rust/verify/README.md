# Rust runtime regression checks

This suite launches the compiled Rust HTTP/MCP server with a newly created temporary
data directory and port **4397**. It never attaches to a running Sheet instance and
refuses port 4317 or any occupied port. Every process it stops was created by the
test run. Python and Chromium are development verification tools; the shipping
application does not depend on Python, Node, npm, Electron, or Playwright.

Build the Rust server and WASM assets before running:

```sh
cargo build --manifest-path rust/Cargo.toml -p sheet-server -p sheet-mcp
cargo run --manifest-path rust/Cargo.toml -p xtask -- assets
python3 rust/verify/run.py
```

To test a release server and staged assets:

```sh
python3 rust/verify/run.py \
  --server rust/target/release/sheet-server \
  --assets rust/ui/dist
```

The default Chromium lookup uses the existing project `.browsers` cache, then the
previous packaged application's browser cache. `--chromium /absolute/path` or
`SHEET_CHROMIUM` can select another existing executable. No browser downloads occur.
The browser uses a private temporary profile and an ephemeral local debugging port.
The native server starts with `/usr/bin:/bin` as its PATH on macOS/Linux.
The native `sheet-mcp` bridge is selected beside the server binary; `--mcp` can
override it. Its test sends initialize, initialized notification, tools/list and
list_files in order and checks that stdout contains only the expected responses.

Each run creates a timestamped directory below `rust/verify/out/` with `report.json`,
server/browser logs, assertion traces, and screenshots/export artifacts. Temporary
workspace files and browser profiles are removed after the run. `--output` selects
a different report directory.

Exit status:

- `0`: every implemented check passed.
- `1`: at least one check failed or was blocked by a failed prerequisite.
- `2`: no failures, but explicit omissions remain, such as `--api-only`.

A failed prerequisite marks dependent checks **blocked**, never passed. Missing
WASM, unavailable rendering, placeholder responses, and missing executable files
are failures. `--api-only` is useful while building the frontend; its browser
checks are recorded as skipped and the run remains incomplete.

The harness uses direct HTTP/JSON-RPC and a small stdlib WebSocket/CDP client. Test
page evaluation is test instrumentation; it does not add application code to the
shipping bundle. The browser check proves Chromium execution of the compiled WASM
editor. Native WebKit/Windows WebView2 behavior still requires the desktop checks
listed in [PARITY.md](PARITY.md).

Passing this suite is a migration gate, **not a claim of full feature parity**.
[PARITY.md](PARITY.md) lists the legacy workflows that still need explicit coverage.
