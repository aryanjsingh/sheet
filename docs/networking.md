# Networking: what Sheet connects to

Sheet is a local-first app. The editor, MCP server and rendering all run on
`127.0.0.1`; nothing listens on a public interface. This page lists every
outbound connection so a restricted network (for example a campus that blocks
SSH, SCP, FTP or arbitrary UDP) can be checked against it.

| Connection | Protocol | Port | Required? |
| --- | --- | --- | --- |
| Sheet Cloud (team sync) | HTTPS + WebSocket (`wss`) | 443 | Only when a team is configured |
| GitHub releases (updates) | HTTPS | 443 | Only when checking or installing an update |
| Google Fonts (font picker) | HTTPS | 443 | Only when browsing fonts |
| Remote image URLs in a design | HTTPS | 443 | Only when a design links one |
| Package registries (build only) | HTTPS | 443 | Never at runtime |

Sheet never opens SSH, SCP, SFTP, FTP or raw UDP connections. Team sync is a
WebSocket over TLS to the server address you configure, authenticated with the
team key as a bearer token.

## Team server

The production team server is `https://sheet.cernan.co`, which must resolve to
the VPS (`152.67.10.79`). Caddy terminates TLS and proxies to the Sheet Cloud
service on `127.0.0.1:7101`. The old `https://sheet.152-67-10-79.sslip.io`
address reaches the same service.

If a DNS provider's wildcard record (for example a Vercel `*` record) captures
`sheet`, add an explicit `A` record for `sheet` pointing at the VPS.

## Deploying from a restricted network

A machine that cannot open SSH can still deploy: GitHub Actions connects to
the server on its own. Push to `main` (or run the **Deploy Cloud** workflow
manually) and `.github/workflows/deploy-cloud.yml` runs
`cloud/deploy/deploy.sh` from a runner.

Configure once in the repository:

- Secret `SHEET_DEPLOY_SSH_KEY`: the private key that can log in as the deploy
  user.
- Secret `SHEET_DEPLOY_KNOWN_HOSTS`: the server's `known_hosts` line.
- Variable `SHEET_DEPLOY_HOST`: the server address.
- Variable `SHEET_DEPLOY_USER`: the login user (defaults to `ubuntu`).

Without those, the workflow skips instead of failing.

## If a network blocks WebSockets

Some networks allow HTTPS requests but not WebSocket upgrades. Nothing in
Sheet can change a firewall; the shortest fix is to put the team server behind
a provider whose edge the network allows (Cloudflare is the common choice),
because the client then only speaks ordinary HTTPS/WSS to that edge on 443.
Running the whole session over plain HTTPS long-polling instead of WebSocket
is not implemented yet; open an issue if a network needs it.

## How T3 Connect compares

T3 Code's "T3 Connect" is a Cloudflare tunnel plus an auth relay: the host
machine runs `cloudflared` to Cloudflare's edge (QUIC/UDP on 7844, falling back
to HTTP/2 over TCP when UDP is blocked), the relay only brokers sign-in and
short-lived credentials, and clients talk HTTPS/WSS on 443. It survives
restricted networks because the traffic looks like ordinary HTTPS to a large
CDN, with a TCP fallback. Sheet's sync is already HTTPS/WSS on 443; it has no
UDP path at all, so the same reasoning applies once the server is reachable.
