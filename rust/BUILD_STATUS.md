# Build coordination

Root is consolidating builds in rust/target and desktop/target. The machine has
8 CPUs; isolated duplicate Cargo targets caused severe contention. Parent stopped
only duplicate temporary check builds; this is not a code/test failure. Please use
shared workspace targets, and do not start additional isolated dependency builds.
All sources now exist, so temporary stub crates are no longer necessary. Root will
run combined native/API/browser checks. Report code completion and any known issues.

Native base build passed 11 tests (8 render, 1 MCP, 2 xtask). Standalone patch replay
suite passed 7. Compatibility suite passed 9/11; root delegated the two move fixes
(source-page root alias and self-sibling) to patch_repair. Native updater 3 tests pass.

Root update: desktop build reached server; worker fixed ws borrow already. patch_repair now owns adding core import_html_preserving_svg_ids wrapper/reexport and consolidating workspace legacy SVG migration into legacy_svg.rs, preserving fragment IDs and atomic failures. Do not overwrite those specific changes. Native updater worker owns desktop main/updater/build/capability and UI services::updates only. Root updated default package.json commands and README to Rust. Preserve them.
