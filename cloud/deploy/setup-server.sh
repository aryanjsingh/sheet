#!/usr/bin/env bash
set -euo pipefail
target="${SHEET_DEPLOY_TARGET:?Set SHEET_DEPLOY_TARGET to your SSH host or alias}"
domain="${SHEET_DOMAIN:?Set SHEET_DOMAIN to your public hostname (e.g. sheet.example.com)}"
printf 'Configuring Sheet Cloud on %s (%s)\n' "$target" "$domain"
ssh "$target" "SHEET_DOMAIN=$(printf '%q' "$domain") sudo -E bash -s" <<'REMOTE'
set -euo pipefail
domain="${SHEET_DOMAIN}"
printf '%s\n' 'Writing the shared Caddy imports and Sheet site'
install -d -m 0755 /etc/caddy/sites
cat > /etc/caddy/Caddyfile <<'CADDY'
import /etc/caddy/sites/*.caddy
CADDY
cat > /etc/caddy/sites/sheet.caddy <<CADDY
${domain} {
    encode gzip zstd
    reverse_proxy 127.0.0.1:7101
    log {
        output file /var/log/caddy/sheet-access.log {
            roll_size 10MiB
            roll_keep 10
            roll_keep_for 720h
        }
    }
}
CADDY
install -d -o caddy -g caddy /var/log/caddy
printf '%s\n' 'Recording the internal port'
touch /srv/PORTS.md
if ! grep -q 'Sheet Cloud' /srv/PORTS.md; then
    if [[ ! -s /srv/PORTS.md ]]; then printf '| Product | Internal address | Public host |\n| --- | --- | --- |\n' > /srv/PORTS.md; fi
    printf '| Sheet Cloud | 127.0.0.1:7101 | %s |\n' "$domain" >> /srv/PORTS.md
fi
printf '%s\n' 'Preparing private environment and data directories'
install -d -o sheet -g sheet -m 0750 /srv/sheet/data /srv/sheet/data-backups
if [[ ! -f /srv/sheet/sheet.env ]]; then
    umask 077
    team_key="$(openssl rand -hex 48)"
    printf 'SHEET_CLOUD_PORT=7101\nSHEET_CLOUD_HOST=127.0.0.1\nSHEET_CLOUD_DATA=/srv/sheet/data\nSHEET_TEAM_KEY=%s\n' "$team_key" > /srv/sheet/sheet.env
fi
if ! grep -q '^SHEET_TEAM_KEY=.' /srv/sheet/sheet.env; then
    printf 'SHEET_TEAM_KEY=%s\n' "$(openssl rand -hex 48)" >> /srv/sheet/sheet.env
fi
chown sheet:sheet /srv/sheet/sheet.env
chmod 0600 /srv/sheet/sheet.env
printf '%s\n' 'Writing the hardened service and daily backup timer'
cat > /etc/systemd/system/sheet-cloud.service <<'UNIT'
[Unit]
Description=Sheet Cloud
After=network.target
[Service]
User=sheet
Group=sheet
WorkingDirectory=/srv/sheet/app/cloud
EnvironmentFile=/srv/sheet/sheet.env
Environment=NODE_OPTIONS=--max-old-space-size=2048
ExecStart=/srv/sheet/node/bin/node /srv/sheet/app/cloud/server.mjs
ProtectSystem=strict
ReadWritePaths=/srv/sheet/data
NoNewPrivileges=true
PrivateTmp=true
ProtectHome=true
MemoryMax=3G
Restart=always
RestartSec=3
[Install]
WantedBy=multi-user.target
UNIT
cat > /etc/systemd/system/sheet-cloud-backup.service <<'UNIT'
[Unit]
Description=Sheet Cloud daily backup
[Service]
Type=oneshot
User=sheet
Group=sheet
ExecStart=/bin/bash -c 'set -euo pipefail; umask 077; target="/srv/sheet/data-backups/$(date -u +%%Y-%%m-%%d-%%H%%M%%S).tar.gz"; tar -czf "$target.tmp" -C /srv/sheet data; mv "$target.tmp" "$target"; find /srv/sheet/data-backups -maxdepth 1 -type f -name "*.tar.gz" -printf "%%f\\n" | sort -r | tail -n +15 | while IFS= read -r name; do rm -- "/srv/sheet/data-backups/$name"; done'
ProtectSystem=strict
ReadWritePaths=/srv/sheet/data-backups
NoNewPrivileges=true
PrivateTmp=true
ProtectHome=true
UNIT
cat > /etc/systemd/system/sheet-cloud-backup.timer <<'UNIT'
[Unit]
Description=Back up Sheet Cloud daily
[Timer]
OnCalendar=daily
Persistent=true
RandomizedDelaySec=15m
[Install]
WantedBy=timers.target
UNIT
caddy validate --config /etc/caddy/Caddyfile
# Validating as root can create log files caddy itself then can't open.
chown -R caddy:caddy /var/log/caddy
systemctl reload caddy
systemctl daemon-reload
systemctl enable sheet-cloud.service
systemctl enable --now sheet-cloud-backup.timer
if [[ -f /srv/sheet/app/cloud/server.mjs ]]; then systemctl restart sheet-cloud.service; fi
printf 'Team key: %s\n' "$(sed -n 's/^SHEET_TEAM_KEY=//p' /srv/sheet/sheet.env | tail -n 1)"
printf 'Public URL: https://%s\n' "$domain"
REMOTE
