#!/usr/bin/env bash
set -euo pipefail
repo_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)"
printf '%s\n' 'Deploying Sheet Cloud and shared document modules'
ssh aryan 'sudo install -d -o ubuntu -g ubuntu /srv/sheet/app/cloud /srv/sheet/app/src/core && sudo chown -R ubuntu:ubuntu /srv/sheet/app && sudo chmod -R u+w /srv/sheet/app'
rsync -az --delete --exclude=node_modules --exclude=data "$repo_dir/cloud/" 'aryan:/srv/sheet/app/cloud/'
rsync -az --delete "$repo_dir/src/core/" 'aryan:/srv/sheet/app/src/core/'
ssh aryan 'bash -s' <<'REMOTE'
set -euo pipefail
cd /srv/sheet/app/cloud
export PATH="/srv/sheet/node/bin:$PATH"
/srv/sheet/node/bin/npm ci --omit=dev
sudo chmod -R a-w /srv/sheet/app
sudo systemctl restart sheet-cloud.service
REMOTE
printf '%s\n' 'Waiting for the public health check'
for attempt in {1..30}; do
    if curl --fail --silent --show-error --max-time 5 'https://sheet.152-67-10-79.sslip.io/health' | python3 -c 'import json,sys; sys.exit(0 if json.load(sys.stdin).get("ok") is True else 1)'; then
        printf '%s\n' 'Sheet Cloud is healthy'
        exit 0
    fi
    sleep 2
done
printf '%s\n' 'Health check timed out' >&2
exit 1
