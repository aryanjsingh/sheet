# Sheet Cloud

Sheet Cloud is the real-time team sync, authentication, asset storage, and
presentation-sharing server for Sheet.

It supports two modes:
- **Multi-tenant accounts & teams (Supabase):** GitHub OAuth sign-in, Team ID +
  one-time regeneratable Team Passcode invites, role-based membership, and
  Supabase Storage persistence with local write-through caching.
- **Self-hosted shared team key:** Single-team mode authenticated with a shared
  `SHEET_TEAM_KEY` (no database required).

Requires Node 22 or newer. From `cloud/`, run `npm ci`, then:

```sh
SHEET_TEAM_KEY='<a secret of at least 32 characters>' npm start
```

## Environment variables

| Variable | Default / Description |
| --- | --- |
| `SHEET_TEAM_KEY` | Optional if Supabase is configured; at least 32 characters for single-team key mode |
| `SUPABASE_URL` | Supabase project URL for multi-tenant accounts, teams, and Storage |
| `SUPABASE_ANON_KEY` | Supabase anon/public key |
| `SUPABASE_SERVICE_ROLE_KEY` | Supabase service role key (server-only) |
| `SUPABASE_STORAGE_BUCKET` | `sheet-designs` |
| `SHEET_PUBLIC_URL` | Public origin used in auth redirects and presentation links (e.g. `https://sheet.example.com`) |
| `SHEET_CLOUD_PORT` | `7101` |
| `SHEET_CLOUD_HOST` | `127.0.0.1` |
| `SHEET_CLOUD_DATA` | `./data` |

## Routes & storage

- `GET /health` is public.
- WebSocket `/sync` and asset `GET`/`PUT` require `Authorization: Bearer <token>`.
  See [the protocol and server layout](../docs/team-sync.md).
- Presentation management (`GET/POST /presentations`, `GET /presentations/capabilities`,
  and `DELETE /presentations/:id`) requires authentication. Recipients use an
  unguessable `/p/:id` link to view only the published raster snapshots. Public
  routes never return the design tree or team credentials. See
  [presentation sharing](../docs/presentation-sharing.md).
- Snapshots and patch logs live under the data directory (and sync to Supabase
  Storage when configured). Deleted files stay in cloud trash for 30 days.

## Deployment

Apply the SQL migrations in `supabase/migrations/` if using Supabase Auth &
Teams. Then provision a Linux host once and deploy releases:

```sh
SHEET_DEPLOY_TARGET=my-server SHEET_DOMAIN=sheet.example.com bash cloud/deploy/setup-server.sh
SHEET_DEPLOY_TARGET=my-server SHEET_HEALTH_URL=https://sheet.example.com/health bash cloud/deploy/deploy.sh
```

`setup-server.sh` configures Caddy, a hardened systemd unit (`MemoryMax=3G`),
and a daily backup timer (14-day retention under `/srv/sheet/data-backups`).
