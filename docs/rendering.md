# Rendering: what is Rust today, and what a native renderer would take

## Today

- `rust/core` parses HTML, CSS and SVG into Sheet's document model and builds
  the HTML for every render. Import, style normalization and JSX export are all
  Rust.
- Pixels come from a real browser engine: the system WebView (WKWebView on
  macOS, WebView2 on Windows) for the editor, and a bundled headless Chromium
  over the DevTools protocol for screenshots, exports, PDF and video frames.
  The render page runs with `script-src 'none'`; no JavaScript executes a
  design.
- One document model and one renderer feed the canvas, the agent's screenshots
  and the exports, so they agree by construction.

The bundled Chromium is most of the app's ~260 MB. Dropping it would be the
single largest size win, but only if the replacement is trustworthy.

## What a fully native renderer needs

CSS layout, line breaking, font shaping, SVG, gradients, filters and
animations. Options:

| Approach | Crates | State |
| --- | --- | --- |
| Embedded Servo | `servo` / Verso | A full engine, very large, fast-moving API |
| Blitz (Dioxus Labs) | `stylo` + `taffy` + `parley` + `vello` | Promising, incomplete CSS surface |
| Hand-rolled | `stylo`, `taffy`, `parley`/`fontique`, `vello`/`tiny-skia` | Most control, most work |

Text shaping, web fonts, line breaking and SVG filters are where parity gets
hard. A migration should be incremental:

1. Keep Chromium as the reference implementation and add a golden-image
   harness (`bench/` and `rust/verify/`) that compares candidate renders.
2. Prototype a native renderer for simple frames (rectangles, text, images)
   behind a flag.
3. Move export formats one by one only when the pixel diff is acceptable.

Until then, heat and size are managed by reusing renders (2.0.1's thumbnail
fix) and by limiting concurrency (`SHEET_RENDER_SLOTS`, one on small
machines).
