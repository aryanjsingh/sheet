# sheet-core

The schema-7 document engine is shared Rust for native and WebAssembly callers.
Documents remain ordered `serde_json::Value` objects. Mutations preserve extension
fields, existing IDs, text, style order, SVG definitions and service metadata.
`apply` clones the document, performs the complete operation, validates tree IDs,
and only then replaces the caller's value. Any error preserves the original value,
including `nextId`. The service owns revisions, file timestamps and history.

The public API in `src/lib.rs` implements the migration contract. `MUTATIONS` lists
all legacy document operations. `apply("batch", {"operations":[{"op":...,"args":...}]})`
also supports an atomic sequence. `walk` visits layers in page/tree order; `find`
returns a layer and `page` returns a page. `summary` returns file-card metadata.
`import_html` returns detached nodes and reserves their IDs without attaching them.
`write_html` attaches imported nodes and returns import warnings.

Use `try_normalize_styles` for edits that must reject invalid/unsafe CSS. The
infallible `normalize_styles` contract is a sanitizing view: it omits invalid
individual declarations. Every mutation uses the checked path. No legacy JS,
Node process, browser parser, network access or native OS service runs in this crate.
`render.rs` is owned by the rendering worker and is exposed as `sheet_core::render`.

HTML import uses HTML5 parsing. It supports inline styles and embedded static
stylesheets with selectors, specificity, declaration order and `!important`.
It materializes text inheritance, keeps preformatted text, maps images/form fields
to editable layers, and represents SVG groups/shapes as `svg-element` layers.
SVG IDs and references are remapped together for imports, clones and duplicates.
Unsafe elements, event handlers and executable URLs are excluded. Valid safe CSS
is retained when a precise canonical conversion is unavailable.

Intentional corrections to lossy legacy behavior:

- Styled rich text becomes ordinary inline Text layers with its colors, weights
  and whitespace retained. Unstyled inline text can remain a single Text layer.
- Complex transforms (including scale/skew), repeating/advanced gradients, wide
  gamut colors, layered background shorthands and custom properties are preserved.
- Explicit move indices mean the final sibling index. `parentId: "root"` for a
  move means the source page; before/after-self and containment cycles are errors.
- Moving Text or SVG to a page wraps the content in an artboard instead of losing
  its text/drawing when its type changes. The old ID names the artboard.
- Absolute grouping/ungrouping reverses the pixel offset adjustment.
- Duplicate token names and token rename collisions are errors. Renames update
  fallback-bearing `var()` references, other tokens, and SVG paint as well.

## Boundaries

This is a static design importer, not a browser page capture engine. External
stylesheets, CSS at-rules (including media/container queries, keyframes and
`@font-face`), pseudo-elements and unsupported interactive selectors fail
explicitly; callers can inline computed styles first. Web fonts can be registered
through `add_fonts`. CSS classes without supplied rules do not supply styles.
HTML element defaults follow Sheet's neutral typography rather than browser
heading/button defaults. Links and form controls are static design content.
Video/audio/canvas, embedded documents and active SVG animations are not imported.
Animations/transitions follow the legacy static-document normalization rules.
SVG foreignObject and external document references are removed; embedded image
and local fragment references remain supported. SVG `textPath` requires conversion
to outlines and is rejected explicitly. Images are not downloaded, and
responsive `picture`/`srcset` source selection is not evaluated.

The importer does not measure layout. Placement is known for artboards and
pixel-positioned absolute descendants. Rich text uses separate schema-7 layers,
not a new rich-text schema. Browser-dependent line breaking, font resolution and
arbitrary CSS cascade/reset behavior should be checked in the real renderer.
HTML is limited to 5 MB, 20,000 parsed nodes and 120 nesting levels; document
mutations validate a maximum of 200,000 tree entries and 256 nesting levels.
CSS values/selectors also have nesting/complexity limits.

## Verification

```sh
cargo test --manifest-path rust/Cargo.toml -p sheet-core --locked
cargo check --manifest-path rust/Cargo.toml -p sheet-core --target wasm32-unknown-unknown --locked
```

`tests/document.rs` derives its cases from `test/core.test.mjs` and adds rollback,
malformed input, full HTML/CSS, import preservation and injection regressions.
`tests/compatibility.rs` adds schema reload, remote metadata, and multi-move checks.
Renderer tests are maintained by the rendering worker.
