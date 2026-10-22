<div align="center">

# Sheet

**A design canvas where AI agents design in real HTML and CSS, and you refine what they make.**

Sheet runs on macOS and Windows. Agents work through an [MCP](https://modelcontextprotocol.io) server with 35 design tools, and you watch every layer appear live. Then you polish the result in a full visual editor and export production-ready React code.

![Platform: macOS and Windows](https://img.shields.io/badge/platform-macOS%20%7C%20Windows-2C2C2C.svg)
![Node 22+](https://img.shields.io/badge/node-%E2%89%A522-2C2C2C.svg)
![MCP tools: 35](https://img.shields.io/badge/MCP%20tools-35-0C8CE9.svg)

<img src="docs/images/editor.png" alt="The Sheet editor: pages and layers on the left beside the tool rail, a mobile screen and a landing page on the canvas, and the design panel on the right" width="100%">

</div>

## Why Sheet

Most AI design output looks generic because the agent never sees what it made and has nothing to push it toward taste. Sheet fixes both:

- **The canvas is the code.** Every layer is real HTML and CSS rendered by Chromium. What the agent writes is what you see, and what you export is what you ship.
- **The agent sees its work.** Agents take screenshots, read exact computed styles and measure layouts, so they review their own design the way a designer would.
- **A built-in design playbook.** Before building, the agent reads a guide that teaches good practice:
  - a design brief first, then real fonts and small visible steps;
  - palettes derived from a "mood";
  - aligned lanes in repeated rows;
  - a screenshot review against a checklist after every section.
- **You stay in control.** Everything an agent makes is editable by hand. You get auto layout, typography, fills, borders, effects, tokens, comments, undo and export.

## Designed through the MCP

Both screens were built by a script that calls Sheet's MCP tools exactly as an agent would ([`scripts/demo.mjs`](scripts/demo.mjs)).

<table>
<tr>
<td width="30%"><img src="docs/images/demo-mobile.png" alt="Tidepool: a mobile tide and swim-conditions screen"></td>
<td width="70%"><img src="docs/images/demo-landing.png" alt="Ledgerline: a bookkeeping landing page"></td>
</tr>
</table>

## Copy any web page

Sheet comes with **Copy to Sheet**, a browser extension that copies a live web page, or one part of it, and pastes it into Sheet as editable layers.

- **Copy full page**, **Copy visible area**, or **Pick an element** (hover and click, <kbd>⌥⇧S</kbd>), then press <kbd>⌘V</kbd> in Sheet.
- **Layout:** positions and sizes come from the rendered page. Flex rows and columns stay auto layout; everything else is pinned in place.
- **Text:** text keeps its fonts, including the page's own web fonts, which are stored with your file. Mixed styles (bold words, colored links) stay exact.
- **Images, SVG icons and gradients** come along. WebGL canvases, videos and embeds are copied as images with their transparency.

**Install:** open `chrome://extensions` in Chrome, Edge, Arc or Brave. Turn on **Developer mode**, then **Load unpacked** and choose the `extension/` folder. In Sheet, **Insert → Web page…** shows the same steps.

How close the copy is (the original page vs. Sheet's render of the pasted artboard, 1280px wide, pixel diff):

| Page | Layers | Pixels that differ |
|---|---|---|
| Landing page fixture (`bench/web/landing.html`) | 84 | 0.41% |
| Dashboard fixture (`bench/web/dashboard.html`) | 62 | 0.17% |
| example.com | 11 | 0.29% |
| news.ycombinator.com | 368 | 0.74% |
| en.wikipedia.org/wiki/Typography | 1,379 | 4.6% |
| github.com | 740 | 7.9% |
| stripe.com | 1,351 | 10.8% |

Most of the difference on the last two comes from animations (WebGL art and carousels caught at a different moment). Run `npm run bench:web -- --url https://…` to measure any page.

## Features

**Editor**
- A canvas between docked panels, with a tool rail: move, hand, frame, rectangle, pen, text, insert and comment.
- Paste a copied web page (see above) and it becomes an artboard at the page's exact size.
- Click selects, double-click drills into groups, ⌘-click selects the deepest layer. Drag to move or reorder; resize with handles.
- **Layers panel:** collapsible tree with drag-to-nest, inline rename, and hide and lock toggles.
- **Copy link:** right-click a selected board or layer (or several selections) to copy an exact reference. Open it while Sheet is running to select and zoom to those layers, or give it to an agent: `open_file` accepts the entire URL and returns the referenced nodes. Links use existing IDs, survive renames and moves within a file, and require the file locally or through team sync; they are not public sharing links.
- **Present boards:** use the play button in the design toolbar, **View → Present Boards**, or `⌘Enter` / `Ctrl+Enter` to review one screen at a time. Start from the selected artboard or frame, choose the current page, all pages, frames inside a board, or selected screens, and navigate with `←` / `→` or the screen list. Screens follow page and layer order; hidden screens are skipped. Selecting a frame inside an overview board starts with that board's direct frames; select a subset to leave out headers or alternate versions. Fit the whole screen, inspect at actual size with scrolling, or enter fullscreen. `Esc` leaves fullscreen first; outside fullscreen it returns to the editor with its selection and canvas position preserved.
- **Share presentation:** click **Share** beside the play button, or use **Share** inside presentation mode. Choose screens, a title, and an expiry, then create a view-only link anyone can open. Sharing from presentation mode starts with its current screen set. Links contain a fixed image snapshot; later edits, hidden layers, source files, and team credentials are not included. Copy or open a link, or stop sharing it from the same dialog. The MCP section also provides sharing controls. Requires an updated Sheet Cloud server. See [sharing and security details](docs/presentation-sharing.md).
- **Design panel sections:**
  - Layout (Fixed / Fit / Fill sizing, rotation, flip);
  - Flex (a 3×3 alignment grid, gap, padding);
  - Radius, Blending, Fill (solid / gradient / image);
  - Text (live font picker), Underline, Border, Shadow, Inner shadow, Filters;
  - Selection colors and Export presets.
- **Canvas feedback:** a dashed parent outline, gap and padding marks, and a size badge that shows sizing ("358 × Fill 1006.5").
- **More:** design tokens in the Theme tab, comment threads, undo and redo across your edits and the agent's, and a live code view.

**For agents (MCP)**
- **35 tools** over streamable HTTP at `http://127.0.0.1:4317/mcp`, plus a stdio bridge (`mcp.mjs`).
- A **working indicator** shows which boards an agent is editing, and recent agent calls appear in the panel.
- Images from local paths, remote URLs or data URLs are copied into your files, so designs never break when links change.

**Export**
- React JSX with **inline styles** or **Tailwind v4** classes (`pt-6.75`, `text-sm/4.5`, `rounded-md` and so on).
- PNG, JPG, WebP, AVIF, PDF and SVG, plus **MP4 / WebM** video (frame-exact, encoded with a bundled ffmpeg).
- Multi-board PDFs, and export presets saved per layer.

## Quick start

Download a standalone app from [GitHub Releases](https://github.com/aryanjsingh/sheet/releases). It is a small native app (Rust, [Tauri](https://tauri.app)) that shows the editor in the system web view and carries its own Node, rendering browser and video encoder, so Node and a project checkout are not required. See [release-notes.md](release-notes.md) for installation and joining a team.

To run from source, use macOS or Windows and [Node.js](https://nodejs.org) 22 or newer. The setup command below installs the local Mac loader; on Windows, run `npm ci`, `npx playwright install --only-shell chromium`, and `npm run app`.

```bash
git clone https://github.com/aryanjsingh/sheet.git
cd sheet
npm run setup      # installs dependencies and the rendering engine, then builds Sheet.app
```

Then open **Sheet** from `~/Applications` (or Spotlight).

- Opening the app starts the editor and the MCP server.
- Quitting stops both, so nothing runs in the background.

Prefer the browser? Run `npm start` and open <http://127.0.0.1:4317>.

## Connect an agent

Sheet's MCP server is live while the app is open.

**Claude Code**
```bash
claude mcp add --transport http --scope user sheet http://127.0.0.1:4317/mcp
```

**Codex** (`~/.codex/config.toml`)
```toml
[mcp_servers.sheet]
url = "http://127.0.0.1:4317/mcp"
```

**Cursor, Windsurf and other clients**
```json
{ "mcpServers": { "sheet": { "type": "http", "url": "http://127.0.0.1:4317/mcp" } } }
```

Clients that only launch stdio servers can run `node /path/to/sheet/mcp.mjs`.

Then ask your agent something like:

> Read the Sheet guide, then design the home screen of a mobile app for a neighborhood bakery.

## Team sync

Several people can work in the same files at once, each in their own Sheet: every change, made by hand or by an agent through MCP, reaches everyone's canvas within a moment, and each person's cursor shows on the others' screens with their name.

- Each laptop keeps a full copy in `~/Sheet`, so agents stay fast and work done offline is sent when the connection returns.
- A small server, **Sheet Cloud** (`cloud/`), orders the changes and stores the files. Access is one shared team key; there are no accounts.
- Undo only reverts your own changes. Deleted files stay in the server's trash for 30 days.

**Join a team:** open **Sheet → Team…** on Mac, or click the team status pill at the bottom of the left panel (on any system), enter the server address, the team key and your name, and pick a colour. Your files are shared with the team and theirs appear in your Dashboard.

**Run your own server:** see [`cloud/README.md`](cloud/README.md) and [`docs/team-sync.md`](docs/team-sync.md). `cloud/deploy/setup-server.sh` prepares an Ubuntu server (Caddy for HTTPS, a hardened service, daily backups) and `cloud/deploy/deploy.sh` ships updates.

## How it works

```mermaid
flowchart LR
    A[AI agent] -- MCP over HTTP --> S[Sheet server<br/>127.0.0.1:4317]
    E[Editor<br/>Sheet.app window] -- edits + live updates --> S
    S -- layout, screenshots, exports --> C[Headless Chromium]
    S -- JSON + images --> D[(~/Sheet)]
```

- **One document model, one renderer.** The editor, screenshots and exports all render layers with the same function (`src/core/render.mjs`), so the canvas, the agent's screenshots and your exports always agree.
- **HTML goes in, layers come out.** `write_html` parses an agent's HTML into editable layers: frames, text, rectangles and SVGs. Styles are normalized into a clean stored form, for example gradients in `oklab`, hex colors, and padding folded into the smallest set of properties.
- **Pixel-accurate text.** Text baselines and hug widths are snapped the way a design tool expects, not left to browser rounding.

## Your files

Everything Sheet saves lives in one folder, `~/Sheet` (File → Show Files in Finder):

| Folder | What's inside |
|---|---|
| `Designs/` | one `.json` per design, named `<design name> (<id>).json` |
| `Assets/` | images used in your designs |
| `Exports/` | everything exported, from the editor or by agents |
| `Backups/` | a daily copy of `Designs/`, kept for 14 days |

## MCP tools

| Area | Tools |
|---|---|
| Files & pages | `list_files` `open_file` `create_file` `create_page` `rename_pages` |
| Reading | `get_basic_info` `get_selection` `get_node_info` `get_children` `get_tree_summary` `get_computed_styles` `find_nodes` `get_fill_image` `get_font_family_info` `get_guide` |
| Seeing | `get_screenshot` `get_jsx` |
| Writing | `create_artboard` `write_html` `update_styles` `set_text_content` `rename_nodes` `duplicate_nodes` `move_nodes` `delete_nodes` `finish_working_on_nodes` |
| Tokens | `get_tokens` `create_tokens` `set_tokens` |
| Comments | `list_comment_threads` `get_comment_thread` `list_comment_thread_authors` `set_comment_thread_status` |
| Export | `export` `export_combined_pdf` |

Guides for agents (`get_guide`): `sheet-mcp-instructions`, `mobile-status-bar`, `figma-import`, `image-generation`.

## Keyboard shortcuts

| Keys | Action | Keys | Action |
|---|---|---|---|
| `V` `H` | Move, hand | `⌘D` | Duplicate |
| `F` `R` `P` `T` | Frame, rectangle, pen, text | `⌘G` / `⇧⌘G` | Group / ungroup |
| `C` | Comment | `⇧A` | Wrap in flex |
| `⇧1` / `⇧2` | Zoom to fit / to selection | `⌥C` | Clip content |
| `⌘Z` / `⇧⌘Z` | Undo / redo | `⌘⌥C` | Code view |
| `⌘\` | Hide panels | `⇧⌘K` | Add image |
| `⌘Enter` / `Ctrl+Enter` | Present boards | `←` / `→` | Previous / next screen in presentation |
| `Home` / `End` | First / last presented screen | `Esc` | Exit presentation |

On Windows, the app's menu commands use shortcuts: `Ctrl+T` new file, `Ctrl+W` close tab, `Ctrl+Shift+W` close window, `Ctrl+R` reload Sheet, `Ctrl+Shift+O` show files in Explorer, `F11` fullscreen, `Ctrl+Shift+I` developer tools.

## Development

```bash
npm start          # server + editor in the browser
npm run app        # the Electron desktop app from source
npm run desktop    # the Rust (Tauri) desktop app from source (needs Rust)
npm test           # 32 unit tests: import rules, normalization, JSX/Tailwind export, web fonts
npm run verify     # 29 end-to-end checks: real server, MCP agent, mouse and keyboard in Chromium
npm run test:app   # the desktop app: opens with the MCP, shortcuts work, quitting stops the server
npm run test:desktop  # the Rust app's window: editor, MCP, crash recovery, save on quit (port 4317 free)
npm run test:bundle   # a packaged Rust app: bundled server, MCP drawing, updater install
npm run test:extension  # the browser extension: copy a page and an element, paste both into Sheet
npm run bench      # rendering regression: pixel-diff two benchmark boards against reference renders
npm run bench:web  # web page copies: pixel-diff pasted pages against the originals
npm run package    # standalone zip for this host in dist/release (requires downloads)
npm run build:app  # rebuild ~/Applications/Sheet.app (only needed after moving the folder or updating Electron)
npm run demo       # build the demo file shown above
```

The benchmark boards (`bench/`) render within **0.105%** and **0.193%** of their reference images. What's left is anti-aliasing on rotated text.

### Project layout

```
desktop/      Rust (Tauri) shell used by releases: window, menu, server process, updates
app/          Electron shell, the server bridge both shells start (node-server.mjs), updater
extension/    Copy to Sheet: the browser extension (capture script, popup, element picker)
public/       the editor (vanilla ES modules, no build step)
src/core/     shared by server and editor: document model, HTML import, CSS normalization,
              rendering, JSX + Tailwind export, gradients
src/server/   HTTP server, MCP tools and guides, workspace (files, undo), assets, fonts,
              headless Chromium (layout, screenshots, exports), media encoding
scripts/      build-app, demo, export-jsx, mcp-call (use the MCP from a shell)
test/         unit, end-to-end and app tests; reference exports and renders in fixtures/
bench/        rendering benchmark boards and runner; web/ holds the page-copy fixtures
```

`npm run package -- --arch arm64` or `--arch x64` stages only the runtime inputs in `dist/stage`, installs production dependencies, builds the Rust shell (`cargo` must be installed), adds an official Node 24 build checked against its published checksum, and creates a zip in `dist/release`. Add `--shell electron` to package the older Electron app instead. Build on a host with the matching Node architecture; Windows releases use x64. The release workflow builds all three downloads, attaches them to a tagged release, or creates a draft named after the package version for a manual run. `npm run build:app` continues to install the local Mac loader that runs this checkout in place.

Everything the project needs stays inside the project folder:
- Electron and ffmpeg install into `node_modules/`.
- The Rust shell builds into `desktop/target/`.
- The headless Chromium goes to `.browsers/`.

## Roadmap

- Components and instances
- Editing pen paths point by point
- Sharing beyond the team
- Linux builds

## License

© aryanjsingh. All rights reserved.
