# Cernan production domain

On October 15, 2026, Sheet Cloud was connected to **https://sheet.cernan.co** on
the existing VPS at **152.67.10.79**. The backend and client presentation viewer
use this origin. The editor and MCP server continue to run locally; this change
does not expose the editor or a list of private design files to the internet.

## DNS and HTTPS

The record was created through the existing Namecheap session in Helium:

| Type | Host | Value | TTL |
| --- | --- | --- | --- |
| A | `sheet` | `152.67.10.79` | Automatic (observed 1,799 seconds) |

Both authoritative nameservers and the Cloudflare, Google, and Quad9 recursive
resolvers returned this address. Existing email and verification records were
preserved.

`/etc/caddy/sites/sheet.caddy` now starts with:

```caddyfile
sheet.cernan.co, sheet.152-67-10-79.sslip.io {
    encode gzip zstd
    reverse_proxy 127.0.0.1:7101
    # Existing access-log configuration is retained.
}
```

Caddy obtained a trusted Let's Encrypt certificate after DNS propagated.
The existing sslip.io address remains available for teammates who have not
changed their Team settings. Both addresses reach the same service and data.
The backend remains bound to loopback; no additional backend port was opened.
`/srv/PORTS.md` and the repository's setup, deployment health check, and live-check
defaults now identify the Cernan address.

## Client links

Clients receive a URL of the form `https://sheet.cernan.co/p/<random-id>`.
Each link shows only the selected screens as a fixed image snapshot. Clients
can navigate, fit screens, inspect them at actual size, and enter fullscreen
without installing Sheet. Later edits require publishing a new snapshot.
Possession of the link grants viewing access until it expires or is revoked.

To publish from the current desktop source build:

1. Open `/Applications/Sheet.app`. This loader runs the current checkout.
2. Confirm the Team server is `https://sheet.cernan.co` using the existing team key.
3. Open the project and click **Share** beside the play button, or **Share**
   while presenting. Choose screens and an expiry, and create the link.
4. Send that project-specific link to the client. Use **Stop sharing** to revoke it.

The previous standalone app predates presentation sharing. It was moved to
the Mac's Trash, and the current source build was moved into
`/Applications/Sheet.app`, leaving one installed copy. The existing team code
was verified against the new domain and remains saved in the private cloud
configuration. Computer Use denied access to Sheet, so opening the updated
native app could not be completed automatically.

A two-screen demo using the repository's Tidepool and Ledgerline example images
was published and opened in Helium. It expires October 22, 2026. Its management
metadata is stored privately on the VPS at
`/srv/sheet/backups/domain-20261015/demo.json`; no client design was published
for the domain verification.

## Desktop configuration and queued edits

This Mac's existing desktop was switched to the new server through its local
Team API, preserving the team key and device identity. It reported `online`
against `https://sheet.cernan.co` after the change.

Before switching, the desktop was already offline with 1,060 pending outbox
entries and a missing font error. Fourteen missing font files were restored
from matching local files or authenticated VPS asset downloads; every restored
file's SHA-256 prefix matched its content-addressed filename. The existing
`cloud.json`, `sync.json`, and outbox were backed up under
`~/Sheet/.sheet/domain-migration-20261015/` with private directory permissions.
The old desktop still reported the queued entries after reconnecting; their
drain has not been verified. Do not delete its outbox or reset its sync state.

## Verification

Live checks against the new origin confirmed:

- Trusted HTTPS and `GET /health` returned 200 with `ok: true`.
- Authenticated presentation listing returned the new demo.
- Presentation management and asset requests without credentials returned 401.
- Both demo screen images and their manifest loaded over HTTPS without credentials.
- Images retained `Cache-Control: no-store`; an unknown presentation manifest returned 404.
- An authenticated WSS `/sync` connection received a `welcome` message with 50 files.
- Helium rendered the two-screen presentation and navigated between its screens.
- The previous hostname remained healthy; Caddy, Sheet Cloud, and Instawaive Go
  remained active.

The 50-file count is a point-in-time value after the desktop reconnected, rather
than the earlier inventory's 49-file count. The domain change did not move or
delete server design data, rotate credentials, or redeploy the application.

Repository validation: deployment shell syntax, `node --check cloud/live-check.mjs`,
and `git diff --check` passed. Dependency installation reported zero known
vulnerabilities, and `npm run build:app` produced the current desktop loader.

## Rollback

The previous Caddy site and port inventory are backed up at
`/srv/sheet/backups/domain-20261015/sheet.caddy` and `PORTS.md`.
The old hostname remains usable without rollback. If restoring the previous
site configuration is necessary, restore that Caddy file, validate the complete
`/etc/caddy/Caddyfile`, and reload Caddy. Revert the repository domain defaults
as well before using the setup script. Keep both local and VPS data intact.

On this Mac, `ssh aryan` uses `~/.ssh/aryan_key` and connects to `ubuntu@152.67.10.79`.
The historical `vps/connect.sh` default key path belongs to the earlier inventory
machine; use `SHEET_VPS_SSH_KEY=~/.ssh/aryan_key ./vps/connect.sh` if using that helper.
