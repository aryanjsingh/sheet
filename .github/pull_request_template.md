## What changed

<!-- A short description of the change and why. Link related issues. -->

## Tests run

<!-- Paste the commands you ran and their result. -->

- [ ] `cargo test --manifest-path rust/Cargo.toml -p sheet-core -p sheet-server -p sheet-mcp -p xtask`
- [ ] `node --test --test-concurrency=1 "test/*.test.mjs"`
- [ ] `python3 rust/verify/run.py`

## Checklist

- [ ] The diff contains no unrelated files.
- [ ] Behavior changes have tests.
- [ ] No new network egress was added.
- [ ] UI changes include before/after screenshots.
