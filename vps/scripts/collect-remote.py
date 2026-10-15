#!/usr/bin/env python3
"""Read-only server inventory with credential redaction. Review output before sharing."""
import datetime
import hashlib
import json
import os
import pathlib
import re
import shlex
import subprocess
import urllib.request


def redact(value):
    lines = []
    auth_depth = None
    auth_opened = False
    for line in value.splitlines():
        # Caddy auth entries have no key name: omit the whole block, including hashes.
        if auth_depth is not None or re.match(r"(?i)\s*(?:basic_auth|basicauth)\b", line):
            if auth_depth is None:
                auth_depth = 0
                auth_opened = False
                lines.append("[REDACTED basic authentication block]")
            auth_depth += line.count("{") - line.count("}")
            auth_opened = auth_opened or "{" in line
            if auth_opened and auth_depth <= 0:
                auth_depth = None
            continue
        if re.search(r"(?i)(?:password|secret|token|team[_-]?key|api[_-]?key|authorization)\b[\"']?\s*[=: ]", line):
            # A value can contain '=' padding; preserving its prefix can leak credentials.
            line = "[REDACTED sensitive line]"
        line = re.sub(r"(?i)(https?://)[^\s/@]+:[^\s/@]+@", r"\1[REDACTED]@", line)
        lines.append(line)
    return "\n".join(lines)


def run(command, timeout=25):
    try:
        p = subprocess.run(shlex.split(command), text=True, capture_output=True, timeout=timeout)
        return {"command": command, "exit_code": p.returncode,
                "stdout": redact(p.stdout), "stderr": redact(p.stderr)}
    except Exception as e:
        return {"command": command, "error": str(e)}


def read(path):
    p = pathlib.Path(path)
    try:
        s = p.stat()
        return {"mode": oct(s.st_mode & 0o777), "uid": s.st_uid, "gid": s.st_gid,
                "content": redact(p.read_text())}
    except Exception as e:
        return {"error": str(e)}


def main():
    out = {"checked_at_utc": datetime.datetime.now(datetime.timezone.utc).isoformat(),
           "scope": "Read-only inventory; no private keys, secret values, application records or access logs exported."}
    commands = {
        "identity": "hostnamectl", "os": "cat /etc/os-release", "cpu": "lscpu",
        "memory": "free -b", "uptime": "uptime", "boot": "uptime -s",
        "disk_bytes": "df -B1 -T", "block_devices": "lsblk -b -o NAME,SIZE,TYPE,FSTYPE,MOUNTPOINTS",
        "network": "ip -j address", "routes": "ip -j route", "listeners": "ss -lntup",
        "active_services": "systemctl list-units --type=service --state=running --no-pager",
        "failed_services": "systemctl --failed --no-pager", "timers": "systemctl list-timers --all --no-pager",
        "ufw": "ufw status verbose", "iptables": "iptables -S", "ip6tables": "ip6tables -S",
        "nftables": "nft list ruleset", "ssh_effective": "sshd -T",
        "caddy_version": "caddy version", "node_version": "/srv/sheet/node/bin/node --version",
        "python_version": "python3 --version", "git_version": "git --version",
        "docker_version": "docker --version", "oci_version": "oci --version",
        "package_versions": "dpkg-query -W openssh-server caddy python3 rsync curl nodejs npm git docker.io",
        "srv_paths": "find /srv -maxdepth 2 -type d", "root_crontab": "crontab -l",
        "ubuntu_crontab": "crontab -u ubuntu -l",
    }
    out["commands"] = {k: run(v) for k, v in commands.items()}
    out["commands"]["ssh_effective"]["stdout"] = "\n".join(
        line for line in out["commands"]["ssh_effective"].get("stdout", "").splitlines()
        if line.split(" ", 1)[0] in {"port", "listenaddress", "permitrootlogin", "passwordauthentication",
                                    "pubkeyauthentication", "kbdinteractiveauthentication", "allowusers", "allowgroups"})
    properties = ["ActiveState", "SubState", "UnitFileState", "User", "Group", "WorkingDirectory", "MainPID",
                  "FragmentPath", "ActiveEnterTimestamp", "MemoryCurrent", "MemoryMax", "CPUUsageNSec",
                  "NRestarts", "Result", "ExecMainCode", "ExecMainStatus", "Restart", "RestartUSec"]
    out["services"] = {}
    for name in ["sheet-cloud.service", "caddy.service", "instawaive-go.service", "sheet-cloud-backup.service", "sheet-cloud-backup.timer"]:
        out["services"][name] = run("systemctl show " + name + " " + " ".join("-p " + p for p in properties))

    config_paths = ["/etc/caddy/Caddyfile", "/etc/systemd/system/sheet-cloud.service",
                    "/etc/systemd/system/instawaive-go.service", "/etc/systemd/system/sheet-cloud-backup.service",
                    "/etc/systemd/system/sheet-cloud-backup.timer", "/srv/sheet/app/cloud/package.json"]
    config_paths += [str(p) for p in pathlib.Path("/etc/caddy/sites").glob("*.caddy")]
    out["configurations"] = {p: read(p) for p in config_paths}
    env_path = pathlib.Path("/srv/sheet/sheet.env")
    if env_path.exists():
        st = env_path.stat()
        out["sheet_environment"] = {"path": str(env_path), "mode": oct(st.st_mode & 0o777), "uid": st.st_uid, "gid": st.st_gid, "values": {}}
        for line in env_path.read_text().splitlines():
            if not line or line.startswith("#") or "=" not in line:
                continue
            key, value = line.split("=", 1)
            out["sheet_environment"]["values"][key] = value if key in {"PORT", "HOST", "DATA_DIR", "SHEET_PORT", "SHEET_HOST", "SHEET_DATA_DIR", "SHEET_CLOUD_PORT", "SHEET_CLOUD_HOST", "SHEET_CLOUD_DATA", "NODE_ENV"} else "[REDACTED]"

    out["storage"] = {}
    for path in ["/srv/sheet", "/srv/sheet/data", "/srv/sheet/app", "/srv/sheet/node", "/srv/sheet/data-backups", "/home/ubuntu/Agni-RSI"]:
        out["storage"][path] = run("du -sb " + shlex.quote(path), timeout=40)
    out["backups"] = [{"name": p.name, "bytes": p.stat().st_size,
                        "modified_utc": datetime.datetime.fromtimestamp(p.stat().st_mtime, datetime.timezone.utc).isoformat()}
                       for p in sorted(pathlib.Path("/srv/sheet/data-backups").glob("*")) if p.is_file()]
    out["data_counts"] = {part: sum(1 for p in (pathlib.Path("/srv/sheet/data") / part).rglob("*") if p.is_file())
                          for part in ["files", "assets", "log", "trash"]}
    out["code_hashes"] = {}
    for path in ["/srv/sheet/app/cloud/server.mjs", "/srv/sheet/app/cloud/package.json", "/srv/sheet/app/cloud/package-lock.json"]:
        p = pathlib.Path(path)
        if p.is_file():
            out["code_hashes"][path] = hashlib.sha256(p.read_bytes()).hexdigest()
    for path in ["/srv/sheet/backup.sh", "/srv/sheet/backup-data.sh", "/usr/local/bin/sheet-cloud-backup"]:
        if pathlib.Path(path).is_file():
            out["configurations"][path] = read(path)

    out["oracle_metadata"] = {}
    for resource in ["instance/", "vnics/"]:
        try:
            req = urllib.request.Request("http://169.254.169.254/opc/v2/" + resource, headers={"Authorization": "Bearer Oracle"})
            with urllib.request.urlopen(req, timeout=5) as response:
                data = json.load(response)
            if resource == "instance/":
                data = {k: v for k, v in data.items() if k in {"availabilityDomain", "compartmentId", "displayName", "faultDomain", "id", "image", "region", "canonicalRegionName", "shape", "shapeConfig", "timeCreated", "regionInfo"}}
            out["oracle_metadata"][resource] = data
        except Exception as e:
            out["oracle_metadata"][resource] = {"error": str(e)}
    out["local_sheet_health"] = run("curl --max-time 10 --fail --silent --show-error http://127.0.0.1:7101/health")
    print(json.dumps(out, indent=2))


if __name__ == "__main__":
    main()
