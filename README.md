# Sheet

A local-first design editor for macOS and Windows. Draw a frame, paste HTML, or ask an agent to build a screen through [MCP](https://modelcontextprotocol.io/). Each route gives you editable layers on the same canvas.

[**Download Sheet**](https://github.com/aryanjsingh/sheet/releases/latest) · [Release notes](https://github.com/aryanjsingh/sheet/releases) · [Build from source](#build-from-source) · [MCP tools and shortcuts](docs/editor-reference.md)

![Sheet with a hero section selected, its child layers on the left and the CSS layout controls on the right](docs/images/editor.png)

## Try it

Download the ZIP for your system from [Releases](https://github.com/aryanjsingh/sheet/releases/latest). On macOS, choose **arm64** for Apple silicon or **x64** for Intel, then move the extracted app to Applications. On Windows, extract the **win-x64** archive and run **Sheet.exe** from that folder.

Open **New file** and press **F** to draw a frame. Add text with **T** and use the inspector to adjust the spacing. Select a layer and open Code view to see the JSX for your selection. You can do all of this offline without an account.

Sheet stores designs as JSON in `~/Sheet/Designs`. Images, exports and backups live alongside that folder. To work with others, open **Team**, sign in with GitHub, and create a team or join one with a team ID and a single-use passcode. [How sync works](docs/team-sync.md)

<details>
<summary>See the file browser</summary>

![Sheet dashboard with pinned files, thumbnail previews, search and view controls](docs/images/dashboard.png)

</details>

## Connect an agent

While Sheet is open, its local MCP server listens at `http://127.0.0.1:4317/mcp`. An agent can inspect the current selection, change styles, and take a screenshot to check its work. For example, select a card and ask:

> Make a copy of this card at 320 px wide. Keep the original intact. Check the screenshot and fix any text that wraps onto the price.

**Claude Code**

```sh
claude mcp add --transport http --scope user sheet http://127.0.0.1:4317/mcp
```

**Codex** · Add this entry to `~/.codex/config.toml`.

```toml
[mcp_servers.sheet]
url = "http://127.0.0.1:4317/mcp"
```

Other clients can use the same HTTP endpoint or launch the bundled [stdio bridge](rust/mcp/). See the [tool reference](docs/editor-reference.md) for file, layer, token, comment and export operations.

### Example documents

The [demo script](scripts/demo.mjs) builds these two documents through MCP. The phone layout and the landing page use the same layer and style operations.

<table>
<tr>
<td width="30%"><img src="docs/images/demo-mobile.png" alt="Tidepool mobile screen with tide and swimming conditions"></td>
<td width="70%"><img src="docs/images/demo-landing.png" alt="Ledgerline bookkeeping landing page"></td>
</tr>
</table>

## How it works

The [Tauri shell](desktop/) starts a [Rust service](rust/server/) on the local machine. Both the [WebAssembly editor](rust/ui/) and MCP clients send edits to that service. They share document state and undo history, so you can adjust a layer immediately after an agent creates it.

| Component | Responsibility |
| --- | --- |
| [Document model](rust/core/) | Imports HTML, CSS and SVG, stores the layer tree, and generates JSX and Tailwind output. |
| [Canvas and export](docs/rendering.md) | The system webview draws the interactive canvas. Bundled Chromium renders screenshots and PDFs, and ffmpeg encodes video. |
| [Collaboration](cloud/README.md) | The optional sync service relays edits and presence. Supabase handles GitHub sign-in, team membership and object storage. |
| [Browser extension](extension/) | Copies a page or selected element into Sheet as editable layers. |

## Build from source

Install Rust with rustup and the [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/) for your platform. From the repository root, run:

```sh
rustup target add wasm32-unknown-unknown
cargo install wasm-bindgen-cli --version 0.2.128 --locked
cargo run --locked --manifest-path rust/Cargo.toml -p xtask -- assets
cargo run --locked --manifest-path desktop/Cargo.toml
```

For an isolated session, set `SHEET_DATA_DIR` to an empty directory before starting the app. See the [Rust build guide](rust/README.md) for packaging and renderer dependencies.

### Tests

```sh
cargo test --locked --manifest-path rust/Cargo.toml --workspace
cargo test --locked --manifest-path desktop/Cargo.toml
```

The [runtime checks](rust/verify/README.md) exercise document edits, MCP calls, rendering and the editor against a disposable workspace. The [release workflow](.github/workflows/release.yml) builds all three desktop archives before publishing an update.

[Contributing](CONTRIBUTING.md) · [Report a security issue](SECURITY.md) · [MIT license](LICENSE) · [Third-party notices](third-party/spectrum-ui/)
