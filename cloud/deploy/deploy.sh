#!/usr/bin/env bash
set -euo pipefail
repo_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)"
# An SSH alias (aryan) locally, or a configured host name in CI.
target="${SHEET_DEPLOY_TARGET:-aryan}"
printf '%s\n' 'Deploying Sheet Cloud and shared document modules'
ssh "$target" 'sudo install -d -o ubuntu -g ubuntu /srv/sheet/app/cloud /srv/sheet/app/src/core && sudo chown -R ubuntu:ubuntu /srv/sheet/app && sudo chmod -R u+w /srv/sheet/app'
rsync -az --delete --exclude=node_modules --exclude=data "$repo_dir/cloud/" "$target:/srv/sheet/app/cloud/"
rsync -az --delete "$repo_dir/src/core/" "$target:/srv/sheet/app/src/core/"
ssh "$target" 'bash -s' <<'REMOTE'
set -euo pipefail
cd /srv/sheet/app/cloud
export PATH="/srv/sheet/node/bin:$PATH"
/srv/sheet/node/bin/npm ci --omit=dev
sudo chmod -R a-w /srv/sheet/app
sudo systemctl restart sheet-cloud.service
REMOTE
health_url="${SHEET_HEALTH_URL:-https://sheet.cernan.co/health}"
printf '%s\n' "Waiting for the health check at $health_url"
for attempt in {1..30}; do
    if curl --fail --silent --max-time 5 "$health_url" | python3 -c 'import json,sys; sys.exit(0 if json.load(sys.stdin).get("ok") is True else 1)' 2>/dev/null; then
        printf '%s\n' 'Sheet Cloud is healthy'
        exit 0
    fi
    sleep 2
done
printf '%s\n' 'Health check timed out' >&2
exit 1
