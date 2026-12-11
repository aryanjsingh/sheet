# Contributing

Thanks for helping improve Sheet. Bug reports, fixes and focused features are welcome.

## Development setup

Sheet is a Rust + Tauri desktop app with a Rust/WASM editor.

1. Install Rust with [rustup](https://rustup.rs).
2. Add the WebAssembly target:
   ```sh
   rustup target add wasm32-unknown-unknown
   ```
3. Install the binding generator matching the pinned dependency:
   ```sh
   cargo install wasm-bindgen-cli --version 0.2.128 --locked
   ```
4. Install Node.js 22 or newer, then install JavaScript dependencies:
   ```sh
   npm ci
   ```

Build the editor assets and run the service:

```sh
cargo run --manifest-path rust/Cargo.toml -p xtask -- assets
cargo run --manifest-path rust/Cargo.toml -p sheet-server -- --assets-dir rust/ui/dist
```

See [rust/README.md](rust/README.md) for packaging the desktop app.

## Running tests

```sh
# Rust unit and integration tests
cargo test --manifest-path rust/Cargo.toml -p sheet-core -p sheet-server -p sheet-mcp -p xtask

# JavaScript tests (serial, they share ports and data directories)
node --test --test-concurrency=1 "test/*.test.mjs"

# End-to-end verification
python3 rust/verify/run.py
```

Also check the WASM editor compiles:

```sh
cargo check --manifest-path rust/Cargo.toml -p sheet-ui --target wasm32-unknown-unknown
```

## Coding expectations

- Keep changes small and focused; one concern per pull request.
- Add or update tests for any behavior change.
- Keep the editor, MCP server and HTTP server in Rust. The legacy JavaScript in
  `src/` and `app/` is a migration reference, not a place for new features.
- Do not add new network egress. Sheet talks to loopback, a user-run Sheet Cloud
  server, GitHub for updates, Google Fonts and user-provided image URLs only.
- Match the surrounding style, naming and structure.

## Opening a pull request

1. Fork the repository and create a branch.
2. Make your change and run the tests above.
3. Fill in the pull request template: what changed, which tests you ran, and
   screenshots for UI changes.
4. Keep the diff limited to files related to the change.

By submitting a pull request you agree that your contribution is provided under
the repository's terms.
