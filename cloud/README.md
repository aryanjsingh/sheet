# Sheet Cloud

The production server is **https://sheet.cernan.co**. Team synchronization, assets,
and client presentation links use this origin. The previous sslip.io hostname
remains available for existing clients. See [the domain migration](../docs/custom-domain.md).

Requires Node 22 or newer. From `cloud/`, run `npm ci`, then:

```sh
SHEET_TEAM_KEY='<a secret of at least 32 characters>' npm start
```

Environment variables:

| Variable | Default |
| --- | --- |
| `SHEET_TEAM_KEY` | Optional if Supabase is configured; at least 32 characters for single-team key mode |
| `SUPABASE_URL` | Supabase project URL for multi-tenant accounts, teams, and Storage |
| `SUPABASE_ANON_KEY` | Supabase anon/public key |
| `SUPABASE_SERVICE_ROLE_KEY` | Supabase service role key (server-only) |
| `SUPABASE_STORAGE_BUCKET` | `sheet-designs` |
| `SHEET_PUBLIC_URL` | Public origin used in invite links (e.g. `https://sheet.cernan.co`) |
| `SHEET_CLOUD_PORT` | `7101` |
| `SHEET_CLOUD_HOST` | `127.0.0.1` |
| `SHEET_CLOUD_DATA` | `./data` |

`GET /health` is public. WebSocket `/sync` and asset GET/PUT require
`Authorization: Bearer <team key>`. See [the protocol and server layout](../docs/team-sync.md).
Presentation management (`GET/POST /presentations`, `GET /presentations/capabilities`,
and `DELETE /presentations/:id`) requires the same team key. Recipients use an
unguessable `/p/:id` link to view only the published raster snapshots. Public routes
never return the design tree or team credentials. See [presentation sharing](../docs/presentation-sharing.md)
for limits, expiry, revocation, and verification.
Stored patches carry the cloud's resolved child order. After an acknowledgment,
the sender catches up that order through `subscribe`, so simultaneous inserts
retain both children in the same order on every laptop.

Snapshots and patch logs live under the data directory; shutdown flushes pending snapshots.
Deleted files stay in cloud trash for 30 days. Assets are immutable and cached locally on demand.

From the repository root on the Mac, run `bash cloud/deploy/setup-server.sh` once,
then `bash cloud/deploy/deploy.sh` for each release. Setup preserves other Caddy sites
and an existing team key. The final setup output contains the key: share it privately.
The backup timer retains the latest 14 archives under `/srv/sheet/data-backups`.
The scripts require the existing `ssh aryan` alias and sudo access. They are not run by tests.
