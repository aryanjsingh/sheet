<div align="center">

# Sheet

**A local-first design canvas where AI agents design in real HTML & CSS, and you refine what they make.**

Sheet is a native Rust + WebAssembly desktop app for macOS and Windows. AI agents build directly on your canvas through a built-in [MCP](https://modelcontextprotocol.io) server with 35 design tools while you watch every layer appear live—then you polish the layout visually, collaborate with your team in real time, and export production-ready React, Tailwind, PNG, PDF, or video.

[![License: MIT](https://img.shields.io/badge/license-MIT-2C2C2C.svg)](LICENSE)
![Platform: macOS and Windows](https://img.shields.io/badge/platform-macOS%20%7C%20Windows-2C2C2C.svg)
![Rust + WASM](https://img.shields.io/badge/Rust%20%2B%20WASM-2C2C2C.svg)
![MCP tools: 35](https://img.shields.io/badge/MCP%20tools-35-0C8CE9.svg)

<br>

<img src="docs/images/editor.png" alt="Sheet editor: layers and pages on the left, Tidepool mobile screen and Ledgerline landing page on the canvas, floating tool dock at the bottom, and the properties inspector on the right" width="100%">

</div>

---

## Why Sheet

Most AI design output feels generic because agents never see what they built and have no visual feedback loop. Sheet solves both:

- **The canvas is the code.** Every layer is real HTML and CSS rendered natively by the system WebView, with bundled headless Chromium used for pixel-exact exports. What the agent writes is what you see, and what you export is what you ship.
- **The agent sees its work.** Agents take screenshots, read exact computed styles, and inspect layout geometry—reviewing and iterating on their own work like a designer.
- **Built-in design playbook.** Agents read an included guide covering visual briefs, real typography, mood-driven palettes, aligned lanes, and section-by-section screenshot reviews.
- **You stay in full control.** Everything an agent creates is immediately editable by hand with auto layout, typography, fills, gradients, borders, shadows, design tokens, comments, shared undo/redo, and one-click code export.

## Designed through MCP

Both screens below were built end-to-end by calling Sheet's MCP tools ([`scripts/demo.mjs`](scripts/demo.mjs)):

<table>
<tr>
<td width="30%"><img src="docs/images/demo-mobile.png" alt="Tidepool: a mobile tide and swim-conditions screen"></td>
<td width="70%"><img src="docs/images/demo-landing.png" alt="Ledgerline: a bookkeeping landing page"></td>
</tr>
</table>

## Workspace Dashboard

Manage every design in one fast, local-first workspace with live rendered previews, search, pinning, sorting, and grid or list views:

<img src="docs/images/dashboard.png" alt="Sheet Dashboard showing live preview cards for Solstice Brand Kit, Pulse Analytics, and Sheet demo" width="100%">

## Features

**Editor**
- **Native Rust + WASM speed:** Tauri desktop shell, in-process Rust HTTP/MCP server, and a WebAssembly editor with no Node or Electron runtime overhead.
- **Dark Spectrum UI:** Floating bottom tool dock, collapsible panels (`⌘\` with an instant on-canvas restore pill), refreshed layers/pages tree, and a full properties inspector.
- **Command search (`⌘K` / `Ctrl+K`):** Jump to any command, file, or nested layer on the current page.
- **Direct manipulation:** Click to select, double-click to drill into frames, `⌘`-click to pick the deepest layer, drag to move or reorder in flex containers, and resize with live dimension badges.
- **Properties inspector:** Layout (Fixed / Fit / Fill, rotation, flip, min/max constraints), Auto Layout (3×3 alignment grid, gap, padding, wrap), Radius, Blending, Fills (solid / gradient / image), Typography with live Google Fonts picker, Borders, Shadows, Filters, Design Tokens, Comments, and live Code view.
- **Present & share:** Press `⌘Enter` / `Ctrl+Enter` to present artboards or frames with keyboard navigation, fit/100% toggle, and fullscreen. Click **Share** to publish view-only snapshot links with configurable expiry and instant revocation ([details](docs/presentation-sharing.md)).
- **Copy link:** Right-click any layer or selection to copy a direct link that opens Sheet straight to those nodes—or hand the link to an agent via `open_file`.

**For AI agents (MCP)**
- **35 design tools** served over streamable HTTP at `http://127.0.0.1:4317/mcp`, plus a native `sheet-mcp` stdio bridge.
- Live **working indicators** on boards an agent is actively editing and an activity log in the panel.
- Local, remote, and data-URL images are copied directly into `~/Sheet/Assets/` so designs stay self-contained.

**Export**
- **Code:** React JSX with inline styles or Tailwind v4 classes, HTML, and CSS.
- **Media:** PNG, JPG, WebP, AVIF, SVG, single or multi-board PDF, and frame-exact MP4 / WebM video via bundled ffmpeg.

## Copy any web page

Sheet includes **Copy to Sheet**, a Chrome/Arc/Brave/Edge extension that copies any live web page—or a single element—and pastes it directly into Sheet as editable layers.

- **Copy full page**, **Copy visible area**, or **Pick an element** (<kbd>⌥⇧S</kbd>), then paste with <kbd>⌘V</kbd> in Sheet.
- Preserves flex layouts, rendered geometry, web fonts, mixed text runs, images, SVGs, and gradients.
- **Install:** open `chrome://extensions`, enable **Developer mode**, click **Load unpacked**, and select the [`extension/`](extension/) folder.

## Quick start

### Build & install the desktop app

Install Rust with the WebAssembly target and `wasm-bindgen-cli`:

```sh
rustup target add wasm32-unknown-unknown
cargo install wasm-bindgen-cli --version 0.2.128 --locked
cargo run --manifest-path rust/Cargo.toml -p xtask -- package --install
```

Set `SHEET_CHROMIUM` and `SHEET_FFMPEG` if you want to bundle existing local Chromium/ffmpeg binaries. See [rust/README.md](rust/README.md) for full build options and [docs/release-signing.md](docs/release-signing.md) for macOS Developer ID signing and notarization.

### Run in browser (development)

```sh
cargo run --manifest-path rust/Cargo.toml -p xtask -- assets
cargo run --manifest-path rust/Cargo.toml -p sheet-server -- --assets-dir rust/ui/dist
```

Then open <http://127.0.0.1:4317>.

## Connect an AI agent

Sheet's MCP server runs automatically while the app is open (`http://127.0.0.1:4317/mcp`).

**Claude Code**
```bash
claude mcp add --transport http --scope user sheet http://127.0.0.1:4317/mcp
```

**Codex** (`~/.codex/config.toml`)
```toml
[mcp_servers.sheet]
url = "http://127.0.0.1:4317/mcp"
```

**Cursor, Windsurf, and other MCP clients**
```json
{
  "mcpServers": {
    "sheet": {
      "type": "http",
      "url": "http://127.0.0.1:4317/mcp"
    }
  }
}
```

Clients that only support stdio can launch the bundled `sheet-mcp` binary (`Contents/MacOS/sheet-mcp` on macOS).

Try asking your agent:
> Read the Sheet guide, then design a mobile home screen for a neighborhood coffee roaster.

## Team sync & Sheet Cloud

Collaborate in real time across multiple machines—manual edits and MCP agent edits sync automatically with live teammate cursors and offline-first durability:

- **GitHub sign-in & teams:** Open **Team** from the status pill (bottom-left of the editor or top of the Dashboard) and sign in with GitHub via Sheet Cloud (backed by Supabase Auth & Storage).
- **Team ID + one-time passcode:** Creating a team generates a **Team ID** and a one-time **Team Passcode**. Share both with a teammate to let them join; passcodes are consumed on use and can be regenerated anytime by team owners/admins.
- **Local-first & offline-ready:** Every machine keeps a full local copy in `~/Sheet`. Edits made offline replay automatically on reconnect, undo reverts only your own changes, and deleted files remain in cloud trash for 30 days.
- **Self-hosted mode:** You can also point Sheet at your own `cloud/` instance using either Supabase or a simple shared team key. See [`cloud/README.md`](cloud/README.md), [`docs/team-sync.md`](docs/team-sync.md), and [`docs/networking.md`](docs/networking.md).

## Architecture

```mermaid
flowchart LR
    A[AI Agent] -- MCP over HTTP / stdio --> S[Sheet Server<br/>127.0.0.1:4317]
    E[Sheet Desktop<br/>Tauri + Rust/WASM UI] -- edits + live SSE --> S
    S -- screenshots & exports --> C[Headless Chromium + ffmpeg]
    S -- JSON + Assets --> D[(~/Sheet)]
    S -- optional WSS / HTTPS --> CL[Sheet Cloud + Supabase]
```

- **One document model, one renderer.** The canvas, agent screenshots, presentation viewer, and image/PDF/JSX exports all render from [`rust/core/src/render.rs`](rust/core/src/render.rs), so what you see always matches what exports.
- **Local storage (`~/Sheet`):** `Designs/` (one JSON file per design), `Assets/` (embedded images), `Exports/`, and `Backups/` (14-day rolling daily backups).

## MCP tools

| Area | Tools |
| --- | --- |
| Files & pages | `list_files` `open_file` `create_file` `create_page` `rename_pages` |
| Reading | `get_basic_info` `get_selection` `get_node_info` `get_children` `get_tree_summary` `get_computed_styles` `find_nodes` `get_fill_image` `get_font_family_info` `get_guide` |
| Seeing | `get_screenshot` `get_jsx` |
| Writing | `create_artboard` `write_html` `update_styles` `set_text_content` `rename_nodes` `duplicate_nodes` `move_nodes` `delete_nodes` `finish_working_on_nodes` |
| Tokens | `get_tokens` `create_tokens` `set_tokens` |
| Comments | `list_comment_threads` `get_comment_thread` `list_comment_thread_authors` `set_comment_thread_status` |
| Export | `export` `export_combined_pdf` |

## Keyboard shortcuts

| Keys | Action | Keys | Action |
| --- | --- | --- | --- |
| `V` `H` | Move, Hand | `⌘K` | Command search |
| `F` `R` `P` `T` | Frame, Rectangle, Pen, Text | `⌘T` / `⌘W` | New file / Close tab |
| `C` | Comment | `⌘D` | Duplicate |
| `⇧1` / `⇧2` / `⌘0` | Fit all / Fit selection / 100% | `⌘G` / `⇧⌘G` | Group / Ungroup |
| `⌘Z` / `⇧⌘Z` | Undo / Redo | `⇧A` | Wrap in auto layout |
| `⌘\` | Hide / show panels | `⌘⌥C` | Toggle code view |
| `⌘Enter` | Present boards | `Esc` | Exit presentation / select parent |

Use `Ctrl` in place of `⌘` on Windows.

## Development

```sh
cargo test --manifest-path rust/Cargo.toml -p sheet-core -p sheet-server -p sheet-mcp -p sheet-ui -p xtask
cargo check --manifest-path rust/Cargo.toml -p sheet-ui --target wasm32-unknown-unknown
npm test
```

### Project layout

```
rust/core/      Document model, HTML/CSS/SVG import, rendering, and JSX/Tailwind export
rust/server/    Native HTTP/MCP server, persistence, undo, assets, team sync, and rendering
rust/ui/        Rust/WASM editor, canvas, inspector, dashboard, and presentation UI
rust/mcp/       Native stdio-to-HTTP MCP bridge
rust/xtask/     Build, asset bundling, signing, notarization, and packaging CLI
desktop/        Tauri native shell, menus, window chrome, and auto-updater
cloud/          Sheet Cloud real-time sync, GitHub/Supabase auth, and presentation server
supabase/       Database schema and RLS migrations for multi-tenant teams & storage
extension/      "Copy to Sheet" browser extension
docs/           Architecture, sync, networking, signing, and rendering documentation
```

## Contributing & Security

- Contributions are welcome—see [CONTRIBUTING.md](CONTRIBUTING.md) and [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).
- To report a vulnerability, see [SECURITY.md](SECURITY.md).

## License

MIT © [aryanjsingh](https://github.com/aryanjsingh). The Spectrum UI tokens adapted into the interface are Apache-2.0; see [third-party/spectrum-ui](third-party/spectrum-ui).
