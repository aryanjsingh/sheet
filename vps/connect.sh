#!/bin/sh
# Uses the existing private key outside this folder. No credentials are copied here.
set -eu
key_path="${SHEET_VPS_SSH_KEY:-$HOME/.ssh/agni-rsi}"
if [ ! -r "$key_path" ]; then
  printf '%s\n' "SSH key is missing or unreadable: $key_path" >&2
  exit 1
fi
exec ssh -i "$key_path" -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes ubuntu@152.67.10.79 "$@"
