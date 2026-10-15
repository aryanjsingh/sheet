# Presentation sharing and security review

Presentation sharing publishes a fixed, view-only snapshot of selected visible screens. Click **Share** beside the play button in the design toolbar, or **Share** inside presentation mode. The dialog provides screen scope, title, expiry, creation progress, the full link, and actions to copy, open, or stop sharing. Sharing from presentation mode starts with the screen set being presented. The existing **MCP → Share presentation** section remains available. Recipients can review each screen on desktop or mobile without installing Sheet.

The toolbar commits pending text, drawing, and inspector edits before opening sharing. Closing the Share dialog preserves the presentation and any accepted publication; switching designs closes the dialog and rejects stale responses from the previous design. Escape dismisses sharing first, and copying or typing in the dialog does not trigger presentation navigation.

## Sharing behavior

Choose the current page, all pages, selected screens, or direct frames within a selected overview board. Hidden screens are excluded. The server checks the file revision before rendering and copies the source into an immutable in-memory snapshot. Changing a design later does not update an existing link; create a new link to publish the changes.

The default expiry is seven days, with 30 days and no expiry also available. Anyone possessing the link can view and save its images. Stop sharing blocks future requests for the manifest and every image; it cannot erase copies a recipient has already saved. Links do not provide accounts, passwords, or per-recipient permissions.

## Reviewed security boundaries

The October 15, 2026 review covered local presentation rendering, the local sharing API, cloud management and public routes, PNG processing, recipient UI, and dependency advisories. Implementation and independent review found and fixed the following issues.

| Finding | Resolution | Evidence |
| --- | --- | --- |
| Raw synced SVG markup could insert active content into another teammate's editor. | Reconstruct SVG from inert tag and attribute allowlists; discard scripts, event handlers, active URLs, animation, and foreign objects. | Adversarial renderer tests and a hostile fixture in Chrome; existing gradients and icons still render. |
| Tokens and font descriptors could escape their CSS declaration or style element. | Validate declaration boundaries, escape font strings, and prevent HTML raw-text termination. | Token and font attack regressions; exact existing JSX export fixtures pass. |
| MCP SDK 1.30.1 had a published high-severity advisory. | Updated to 1.32.1. The advisory concerns OAuth clients; this app's server-only use did not demonstrate that exploit path. | Root and cloud dependency audits report zero known vulnerabilities. [Official advisory](https://github.com/modelcontextprotocol/typescript-sdk/security/advisories/GHSA-6qxp-vccf-f47h). |
| A sharing server could return an unbounded JSON response. | Stream and cancel responses above 128 KiB; validate returned metadata and cap listings at 50. | Oversized-response regression. |
| Changing files or entering Dashboard during sharing could leave stale loading or publication state. | Cancel requests with generation guards and reconcile on returning to a file. Reopening sharing refreshes external link changes. | Three UI lifecycle regressions and Chrome form interaction checks. |

Local management requires the editor bearer token and rejects cross-origin requests. Cloud creation, listing, and revocation require the existing team key. That key stays on the local server; requests cannot follow redirects. Public IDs contain 32 random bytes, encoded as 43 base64url characters. A public manifest contains only the title and screen names, dimensions, and image paths.

The cloud validates PNG structure, CRCs, dimensions, compressed pixel bounds, and scanline filters, then re-encodes the image without metadata. It rejects unsupported or malformed files. Completed snapshots become visible through an atomic directory rename; failed uploads do not expose partial presentations.

Public responses use no-store, noindex, no-referrer, nosniff, same-origin resource policy, and a restrictive Content Security Policy. The recipient viewer loads no third-party assets, fonts, scripts, or analytics. This review is scoped to presentation and sharing; it is not a full operating-system or network penetration test.

## Resource limits

| Limit | Value |
| --- | --- |
| Screens per snapshot | 100 |
| PNG per screen | 4 MiB |
| Aggregate PNG data | 24 MiB |
| Upload request | 34 MiB |
| PNG dimensions | Maximum 8192 per edge and 16 million pixels |
| Active shared snapshots | 50 per team server |
| Concurrent publication | One per local server and one per cloud server |
| Title and screen name | 160 characters |

The local renderer reduces large screens to at most 4096 pixels per edge and approximately 12 million pixels. Sharing individual frames gives a clearer result than shrinking a large overview board. Published files live in the cloud data directory under `presentations/`; stopping a link removes that snapshot. Expired snapshots are inaccessible immediately and are pruned during access, management requests, and startup.

## Verification on October 15 2026

- **109 focused tests passed**, covering presentation scopes, navigation, rendering security, local authorization and origin checks, PNG attacks, upload limits, immutable snapshots, restart persistence, expiry, revocation, dashboard request cancellation, existing editor behavior, and MCP integration.
- Chrome verified the actual create/open/navigation/zoom/stop-sharing flow with synthetic screens. The public viewer was checked at desktop, 390 × 844, and 320 × 640; the narrow layout had no horizontal overflow.
- The native Electron app was restarted with `/Users/dixi/Sheet` and verified against the existing Instawaive design: 48 screens, fullscreen, screen selection, arrow navigation, and return to the editor.
- The five changed cloud files were deployed to the existing HTTPS server and their SHA-256 hashes matched the reviewed local files. A synthetic two-screen presentation opened in Chrome over HTTPS. Unauthorized management returned 401; after revocation its manifest and image returned 404. Existing cloud health remained healthy with 49 design files and two connected clients at verification time.
- No user design was published for testing. Evidence is saved locally under `test-results/presentation-sharing/`; the synthetic public link was revoked.

## Deployment and rollback

The rollout changed only `cloud/server.mjs`, `cloud/presentations.mjs`, and the three `cloud/public/presentation-viewer.*` files. No team key, Caddy configuration, sync protocol, or existing design data changed. The service runs as `sheet`, with a read-only application directory, writable data directory, and a 1 GiB memory limit.

The previous cloud directory is backed up at `/srv/sheet/backups/cloud-before-presentations-20261015`. Restoring its `server.mjs` to `/srv/sheet/app/cloud/server.mjs` and restarting `sheet-cloud.service` restores the prior server routes; retain the presentation data for recovery. The new desktop changes are running from this checkout. Publishing a packaged desktop release is a separate step from updating the repository.
