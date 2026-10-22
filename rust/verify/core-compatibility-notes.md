# Core compatibility checks

Focused integration tests in `../core/tests/compatibility.rs`, using the public
contract in `../MIGRATION.md`. Legacy references: `test/core.test.mjs`,
`test/patch.test.mjs`, and `test/render-security.test.mjs`.

Coverage: schema-7 JSON reload and unknown fields; imported tree IDs; rollback
after late bulk-operation failures (including allocated IDs); sibling/ancestor
index changes in moves; overlapping deletes; exact token-reference renaming;
comment authors/status/text; hostile imported HTML and persisted SVG/token data.

Persistence here means JSON serialization/reload. Server disk transactions,
revision increments, and undo are outside this core-only test target.

Run: `cargo test --locked --manifest-path rust/Cargo.toml -p sheet-core --test compatibility`.

Reviewer checked the tests against legacy fixtures and the public tool schema.
The explicit move-index test follows `src/server/tool-schemas.json` (final index).
Legacy `src/core/document.mjs` decrements a forward same-parent index, contradicting
that schema; the Rust implementation intentionally follows the published schema.

Validation: rustfmt succeeded. The targeted Cargo command was started, but is
currently blocked waiting for the shared build-directory lock held by concurrent
workers. No test result or core compile failure has been observed yet.

## Review findings requiring core-owner follow-up

Two regression tests expose apparent contract violations by source inspection;
these are not claimed as executed failures while compilation is blocked:

- `root_move_uses_source_page_even_when_another_page_is_active`: `container()`
  currently resolves `root` using `activePageId`. The `move_nodes.parentId`
  description in `src/server/tool-schemas.json` requires the node's current page.
- `self_sibling_moves_are_rejected_without_mutation`: the current move loop has
  no rejection for `nodeId == before/after`. `src/server/tool-descriptions.mjs`
  says the sibling cannot be the node being moved.

Only the test file and these notes were edited. Core-owner fixes remain separate.
