# Security Policy

## Supported versions

Only the latest public release of Sheet receives security fixes. If you are on an
older version, update first and check whether the issue is already resolved.

## Reporting a vulnerability

Please do not open a public issue for security problems.

- Preferred: use GitHub private vulnerability reporting at
  <https://github.com/aryanjsingh/sheet/security/advisories/new>.
- Alternatively, email aryanjsingh06@gmail.com with the details.

Include what you were doing, the version and platform, steps to reproduce, and any
proof-of-concept files. We aim to acknowledge reports within a few business days.

This project asks for a 90-day disclosure window: please give us 90 days from the
report to fix and ship a release before publishing details. We will coordinate with
you on the advisory and credit.

## Scope

In scope:

- The local HTTP/MCP server (`127.0.0.1:4317`) and the native stdio MCP bridge.
- The Sheet Cloud team sync server in `cloud/`.
- The renderer sandbox used for the canvas, screenshots and exports.
- The desktop shell and updater in `desktop/`.

Out of scope: vulnerabilities in third-party dependencies without a Sheet-specific
impact (report those upstream), and issues that require a user to paste malicious
content into a design they intentionally open.

## Security model

- **Loopback only.** The local server binds to `127.0.0.1:4317`. It is not exposed
  to the network.
- **Bearer tokens.** Requests to the local server and to Sheet Cloud are
  authenticated with bearer secrets. Sheet Cloud uses one shared team key; there
  are no per-user accounts.
- **Sandboxed rendering.** The design canvas renders untrusted HTML/CSS in a
  sandboxed web view, and exports run in headless Chromium.
- **No telemetry.** Sheet has no analytics or telemetry. It sends data only to a
  user-run Sheet Cloud server for team sync, to GitHub for updates, to Google Fonts
  for fonts, and to remote image URLs a user pastes.

## Team key

The team key is a shared secret, not an account. Anyone who holds it can read and
write the team's files, so treat it like a password: share it only over a trusted
channel, do not commit it, and rotate it on the server if it leaks.
