# Rust migration verification ledger

This ledger separates implemented regression coverage from unverified feature
parity. JavaScript reference tests define expected behavior; they are not a runtime
fallback. A Rust API returning success does not prove the corresponding UI works.

Current execution status: **first native API/rendering run passed 21 checks, with
5 UI checks explicitly skipped**. Run: `python3 rust/verify/run.py --api-only
--assets rust/ui --output rust/verify/out/first-api`; report:
`out/first-api/report.json`. Exit status 2 correctly records incomplete UI coverage.
The run used an isolated workspace and port 4397, then cleaned up its own processes
and temporary data. Python syntax checks and the private Chromium/CDP transport
self-check also pass. The most recent `out/*/report.json` is the authoritative
record of executed checks; update this status after each meaningful verification run.

## Implemented automated checks

| Area | Assertions in `run.py` | Primary reference |
|---|---|---|
| Native runtime | Compiled executable; `health.runtime == rust`; health PID/data match owned process; minimal PATH; no Node/Electron descendants | `test/bundle-smoke.mjs`, migration contract |
| Bootstrap | Bearer token, schema 7, file list, active file, open tabs, pins, history | `test/e2e.mjs`, `src/server/main.mjs` |
| Security | Foreign Origin 403; foreign Host 403; absent/invalid bearer 401; static traversal rejected | `test/e2e.mjs` |
| MCP transport | Initialization, exact set of 35 tools, exact input schemas, stateless GET 405 | `test/e2e.mjs`, `src/server/tool-schemas.json` |
| Rust stdio MCP | Initialize, initialized notification, tools/list and list_files through the native bridge; protocol-only stdout | `test/e2e.mjs` |
| Agent instructions | Existing review checkpoint instructions served | `test/guide.test.mjs` |
| Document creation | New file, artboard, HTML frame/text import, unchanged user artboard color | `test/e2e.mjs`, `test/core.test.mjs` |
| Validation | Unknown tool, missing dimensions, invalid write mode, malformed update, malformed JSON | MCP schemas |
| Atomic failures | Valid first edit + invalid second edit rolls back whole batch and revision; cyclic move rejects without mutation | `test/core.test.mjs`, `test/patch.test.mjs` |
| Import security smoke | Harmless text survives; script/handler/executable URL payloads do not; unsafe CSS URL rejects atomically | `test/core.test.mjs` |
| History | UI update, undo, redo, value and response shape | `test/e2e.mjs` |
| Live changes | SSE initial full snapshot; agent rename delivered to subscribers | `test/editor-deltas.test.mjs` |
| Tokens | Create, rename, reference rewrite, MCP readback | `test/core.test.mjs` |
| Files | Active file, tab deduplication, pin, close tab without deleting document | `test/tabs.test.mjs` |
| Geometry | Text component and actual measured dimensions/coordinates | `test/e2e.mjs` |
| Screenshots | MCP image is JPEG; decoded dimensions 1200×800 | `test/e2e.mjs` |
| Export | PNG signature/dimensions; complete PDF signature/trailer; authenticated routes | `test/e2e.mjs`, `test/browser.test.mjs` |
| Dashboard preview | Real nonempty PNG | `test/file-previews.test.mjs` |
| WASM assets | Dark HTML; Spectrum CSS; generated glue; WASM magic/MIME; no legacy module imports | Migration contract |
| WASM execution | Real Chromium loads WASM and renders created artboard; stored light theme and light OS preference still produce dark UI | `test/spectrum-ui.test.mjs` |
| UI collaboration | MCP text edit reaches live canvas; working indicator clears | `test/e2e.mjs` |
| UI inspector/history | Layer selection, font-size edit seen by server/canvas, keyboard undo | `test/e2e.mjs` |
| Browser health | No runtime exceptions or browser error log entries | `test/e2e.mjs` |
| Durability | Graceful SIGINT stop; schema-7 file equals last snapshot; restart preserves design, active file, tabs, pins | `test/bundle-smoke.mjs`, `test/tabs.test.mjs` |

## Full parity checks still required

All rows below are **unverified**, unless a later report is linked with the exact
scenario. Presence of code, a successful compile, or a simpler related check is not
sufficient evidence.

| Workflow | Required observable outcome | Reference |
|---|---|---|
| Canvas selection | Click selects top-level frame; double-click drills into text; modifier-click selects deepest layer; Escape exits inline edit | `test/e2e.mjs` |
| Inline text | Native input replaces text; commit reaches MCP; focus and selection recover | `test/e2e.mjs` |
| Flex reorder | Pointer drag moves child after sibling and persists new tree order | `test/e2e.mjs` |
| Artboard positioning | Label drag changes world coordinates without moving nested content incorrectly | `test/e2e.mjs` |
| Resize | Handles change width/height; zoom scale is accounted for | `test/e2e.mjs`, `test/viewport.test.mjs` |
| Drawing | Rectangle tool creates positioned node; Backspace deletes it | `test/e2e.mjs` |
| Duplicate/rename | Keyboard duplicate gets fresh descendant IDs; layer rename commits | `test/e2e.mjs`, `test/core.test.mjs` |
| HTML insertion dialog | Paste HTML/SVG creates editable layers through the Rust UI | `test/e2e.mjs` |
| Auto layout | Inspector direction/gap controls affect actual layout; Shift+A wraps selection | `test/e2e.mjs` |
| Pen tool | Pointer curve gestures and Enter produce editable curved SVG path | `test/e2e.mjs` |
| Export presets | UI settings persist on layer; MCP `nodes-with-exports-only` produces expected files | `test/e2e.mjs` |
| Tokens UI | Create/edit/delete forms, validation, reference rendering and focus behavior | `test/e2e.mjs` |
| Pan/zoom | Wheel/pinch/pan, zoom to selection/fit, resize/drag under transforms | `test/viewport.test.mjs` |
| Agent connection/commands | Dialog displays actual native bridge/HTTP setup; command palette actions work | `test/e2e.mjs` |
| Dashboard | Search, grid/list, sorting, pins, preview invalidation, file duplication/deletion, empty state | `test/files-ui.test.mjs`, `test/file-previews.test.mjs` |
| Tabs | Reordering, middle-click close, keyboard switching, overflow, last-tab close, persistence | `test/tabs.test.mjs`, `test/tabs-smoke.mjs` |
| Pages/layers | Add/rename/delete, active-page persistence, nesting, hidden/locked flags, grouping | `test/core.test.mjs` |
| Comments | Pin, reply, resolve/reopen, author filters, page/node filtering | MCP schemas and document model |
| Import fidelity | Rich text, whitespace, sizing, inherited CSS, image sources, SVG gradients/clips/filters, cloned subtrees | `test/core.test.mjs` |
| CSS normalization | Gradient canonicalization, transforms, shorthands, typography defaults, invalid values | `test/core.test.mjs`, `test/inspector-css.test.mjs` |
| Render security | Malformed SVG, SVG HTML integration points, encoded executable URLs, event handlers, raw synced fields, CSS token/font injection | `test/render-security.test.mjs` |
| JSX export | Inline/Tailwind formats and reference fixture equivalence | `test/core.test.mjs`, `test/fixtures/reference` |
| Remaining render formats | JPEG/WebP/AVIF/SVG, combined PDF order, video frame timing/MP4/WebM, export limits | `test/browser.test.mjs` |
| Fonts | Catalog, matching, remote resolution/cache, custom font assets and offline behavior | `test/fonts.test.mjs` |
| Assets | Upload/import, per-file paths, opaque URL access, safe MIME/CSP, traversal, missing assets | `src/server/assets.mjs`, cloud tests |
| Selection/deep links | File/page/node URL forms, multiple selections, wrong/missing targets | `test/links*.test.mjs` |
| Collaboration | Join/leave, presence, transport reconnect, conflict handling, durability and asset fetch | `test/sync*.test.mjs`, `test/team.test.mjs`, `test/cursors.test.mjs` |
| Presentations | Ordering, viewer keys, publishing/progress/revoke, safe share assets, reload while publishing | `test/presentation*.test.mjs` |
| Updates | Version checks, verified download, install/relaunch, rejection paths, partial downloads | `test/updates*.test.mjs`, `test/updater.test.mjs` |
| Reload lifecycle | Drain in-flight writes/renders, atomic save, cancel/restart, error UI; no lost work | `test/reload*.test.mjs` |
| Native desktop | WebKit/WebView2 runtime, native chrome, IPC permissions, close/reopen, single instance, app-wide dark preference | `test/desktop-app.mjs`, `test/desktop.test.mjs` |
| Standalone bundle | App runs from outside checkout with minimal PATH, bundled engines, no JS runtime, correct signing/metadata, install over safe copy | `test/bundle-smoke.mjs`, `test/package.test.mjs` |

The old desktop crash-restart test deliberately kills its test server. The new
desktop owns an in-process Rust service, so that test needs a revised lifecycle
contract rather than being run unchanged against the user's app.
