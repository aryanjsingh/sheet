# Networking: what Sheet connects to

Sheet is a local-first app. The editor, MCP server and rendering all run on
`127.0.0.1`; nothing listens on a public interface. This page lists every
outbound connection so a restricted network (for example a campus or corporate
firewall that blocks SSH, SCP, FTP or arbitrary UDP) can be checked against it.

| Connection | Protocol | Port | Required? |
| --- | --- | --- | --- |
| Sheet Cloud (team sync & sign-in) | HTTPS + WebSocket (`wss`) | 443 | Only when team sync is configured |
| GitHub releases (updates) | HTTPS | 443 | Only when checking or installing an update |
| Google Fonts (font picker) | HTTPS | 443 | Only when browsing fonts |
| Remote image URLs in a design | HTTPS | 443 | Only when a design links one |
| Package registries (build only) | HTTPS | 443 | Never at runtime |

Sheet never opens SSH, SCP, SFTP, FTP or raw UDP connections. Team sync runs
over WebSocket over TLS (`wss://` on port 443) to the configured Sheet Cloud
server, authenticated with either your Sheet Cloud session token or a
self-hosted team key.

## Self-hosted Sheet Cloud

Sheet Cloud runs behind a reverse proxy (such as Caddy) that terminates TLS on
port 443 and forwards traffic to `127.0.0.1:7101`. Point an explicit DNS `A`
or `AAAA` record for your domain (for example `sheet.example.com`) at your
server.

## Deploying from a restricted network

A machine that cannot open SSH can still deploy Sheet Cloud: GitHub Actions
connects to the server directly. Push to `main` (or trigger the **Deploy
Cloud** workflow manually) and `.github/workflows/deploy-cloud.yml` runs
`cloud/deploy/deploy.sh` from a runner.

Configure once in the repository:

- Secret `SHEET_DEPLOY_SSH_KEY`: the private key that can log in as the deploy
  user.
- Secret `SHEET_DEPLOY_KNOWN_HOSTS`: the server's `known_hosts` line.
- Variable `SHEET_DEPLOY_HOST`: the server address.
- Variable `SHEET_DEPLOY_USER`: the login user (defaults to `ubuntu`).

Without those, the workflow skips instead of failing.

## If a network blocks WebSockets

Some networks allow HTTPS requests but block WebSocket upgrades. Placing your
Sheet Cloud server behind a CDN/edge proxy that the network allows (such as
Cloudflare) ensures clients only talk standard HTTPS/WSS on port 443.
