# Sheet VPS handoff

**Current domain:** the October 15 domain migration adds **https://sheet.cernan.co**
as the production address, with the existing sslip.io address retained for compatibility.
See [the migration record](../docs/custom-domain.md). The inventory below remains historical.

Sheet Cloud currently runs on an **Oracle Cloud Infrastructure (OCI) VM in Mumbai**, at **152.67.10.79**, behind Caddy at **https://sheet.152-67-10-79.sslip.io**. The Sheet editor and MCP server run locally on each computer; this VPS stores and synchronizes team designs and assets.

This is a read-only snapshot from **15 October 2026, 16:10–16:12 IST (10:40–10:42 UTC)**. No server configuration, deployment, service, firewall, or application data was changed. Private keys, team-key values, application records, and access-log contents are excluded. Infrastructure IDs are included in the evidence for identification; they are not login credentials.

**Historical inventory:** this snapshot predates the presentation-sharing deployment later on 15 October. The captured service state, file hashes, routes, and storage inventory describe the server at collection time. See [the later presentation deployment and verification](../docs/presentation-sharing.md) for public presentation routes, the `presentations/` data directory, and the deployment backup. The original evidence files have been preserved.

Start with this handoff or the [structured summary](summary.json). The [connection helper](connect.sh) uses the existing SSH key, and [ssh-config.example](ssh-config.example) provides an optional `sheet-vps` alias without changing the Mac's SSH configuration. The [inventory collector](scripts/collect-remote.py) is the read-only script used for the main server snapshot, with its redaction subsequently strengthened; the additional checks are separate evidence. Review newly collected output before sharing it.

## Evidence and verification

- [Server inventory](evidence/server-inventory.json): command outputs, Oracle instance metadata, live service state, redacted configuration, filesystem sizes, backup inventory, counts, and selected deployed-code hashes. The JSON records each command's result or error.
- [Local checks](evidence/local-checks.json): local client configuration, SSH resolution, DNS, and public reachability evidence.
- [Additional checks](evidence/additional-checks.json): backup integrity and journal summary, memory breakdown, non-secret environment settings, service accounts, host public-key fingerprints, and deployed source hashes.
- [Code parity](evidence/code-parity.json): deployed JavaScript/JSON comparison against the local checkout at collection time, before the presentation deployment.
- Repository references: [cloud README](../cloud/README.md), [deployment script](../cloud/deploy/deploy.sh), [server setup script](../cloud/deploy/setup-server.sh), and [team-sync design](../docs/team-sync.md).

The public [health endpoint](https://sheet.152-67-10-79.sslip.io/health) returned HTTP **200** with `{"ok":true,"files":49,"online":1}` in Google Chrome. The same response was obtained from the server's internal `http://127.0.0.1:7101/health` endpoint. The current Mac's `~/Sheet/.sheet/cloud.json` selects the same public server. Counts and utilization are point-in-time values.

## Connect from this Mac

```sh
ssh -i ~/.ssh/agni-rsi -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes ubuntu@152.67.10.79
```

From the repository root, `./vps/connect.sh` opens the same connection. For a read-only service check:

```sh
./vps/connect.sh 'systemctl is-active sheet-cloud.service caddy.service instawaive-go.service'
```

| Connection field | Value |
| --- | --- |
| Public IPv4 | `152.67.10.79` |
| SSH port | `22/tcp` |
| Login user | `ubuntu` |
| Local identity path | `~/.ssh/agni-rsi` — existing private key; not copied into this folder |
| Server hostname | `aryan` |
| Authentication | Public-key authentication enabled; password and keyboard-interactive authentication disabled |
| Host-key handling | Command above requires an already trusted host key |
| Privilege escalation | Passwordless sudo verified for `ubuntu` |

The SSH host key matched the Mac's existing `known_hosts` entry. The server ED25519 public-key fingerprint is `SHA256:/ngakvbYlScADxwSGjSqRTnTqPhZl6soSjFK+uIyWKY`; all three captured host public-key fingerprints are in [additional-checks.json](evidence/additional-checks.json). These are fingerprints, not private keys.

**Deployment caveat:** the repository scripts use `ssh aryan` and `aryan:` as the transfer destination. On this Mac, `ssh -G aryan` resolves to hostname `aryan`, user `dixi`, and identity `id_ed25519`; it does **not** currently resolve to the verified VPS connection above. Do not assume those scripts are ready to run unchanged. The SSH configuration was not changed during this inventory.

## OCI instance and capacity

Source: `oracle_metadata`, `commands.cpu`, `commands.memory`, `commands.disk_bytes`, and `commands.block_devices` in [server-inventory.json](evidence/server-inventory.json).

| Field | Verified value |
| --- | --- |
| Provider | Oracle Cloud Infrastructure |
| Region | `ap-mumbai-1` / `BOM` — Mumbai |
| Availability domain | `PVRz:AP-MUMBAI-1-AD-1` |
| Fault domain | `FAULT-DOMAIN-2` |
| Display name | `instance-20260825-2340` |
| Shape | `VM.Standard.A1.Flex` |
| OCPUs | `2` |
| CPU architecture / model | `aarch64` / ARM Neoverse-N1; 2 CPUs, 1 thread per core |
| Configured memory | `12 GB` as reported by OCI metadata |
| OS-visible memory | `12,506,689,536` bytes (approximately 11.65 GiB) |
| Memory available at inventory | `10,352,848,896` bytes (approximately 9.64 GiB) |
| Swap | None configured |
| Configured network bandwidth | `2 Gbps` in OCI shape metadata; throughput was not benchmarked |
| Maximum VNIC attachments | `2` |
| Boot disk | `/dev/sda`, `214,748,364,800` bytes (200 GiB) |
| Root filesystem | `/dev/sda1`, ext4; approximately 192.69 GiB filesystem capacity |
| Root filesystem use | `13,497,065,472` bytes used; `193,386,438,656` bytes available; 7% used |
| Boot partitions | Separate ext4 `/boot` and vfat `/boot/efi` |
| Instance creation | 25 August 2026, 18:13:55 UTC / 23:43:55 IST |
| Boot time | 25 August 2026, 18:14:41 UTC / 23:44:41 IST |
| Uptime at inventory | 50 days, 16 hours, 25 minutes |

Full OCI **instance OCID, image OCID, compartment ID, and VNIC OCID** are stored under `oracle_metadata` in [server-inventory.json](evidence/server-inventory.json). The metadata's `compartmentId` is a tenancy-form OCID. No OCI API key or cloud-console credentials were exported.

## Network and operating system

| Field | Verified value |
| --- | --- |
| OS | Ubuntu 24.04.4 LTS, Noble Numbat |
| Kernel | `6.17.0-1018-oracle` |
| Virtualization | KVM / QEMU |
| Main interface | `enp0s6`, MTU 9000 |
| Private IPv4 | `10.0.0.223/24` |
| Subnet | `10.0.0.0/24` |
| Default gateway | `10.0.0.1` |
| MAC address | `02:00:17:00:FF:51` |
| IPv6 | Link-local address observed; no global IPv6 address in the captured interface inventory |
| Caddy | `v2.11.7` |
| Sheet Node runtime | `/srv/sheet/node/bin/node`, `v24.11.0` |
| Instawaive Go Node runtime | `/srv/instawaive-go/node/bin/node`, `v24.11.0` |
| Python | `3.12.3` |
| OpenSSH server package | `1:9.6p1-3ubuntu13.20` |
| rsync package | `3.2.7-1ubuntu1.5` |
| curl package | `8.5.0-2ubuntu10.16` |

`git`, `docker`, `oci`, `ufw`, and `crontab` commands were unavailable in the inventory environment. The package query did not find system `nodejs`, `npm`, or `docker.io` packages; Sheet uses its dedicated Node runtime. These observations do not establish that no alternate installations exist anywhere on disk.

## Hosted applications, services, and ports

The host is shared. Caddy serves several applications from `/etc/caddy/sites/*.caddy` through the top-level `/etc/caddy/Caddyfile` import.

| Application | Public host | Backend / files | Observed state |
| --- | --- | --- | --- |
| Sheet Cloud | `sheet.152-67-10-79.sslip.io` | `127.0.0.1:7101`; `/srv/sheet/app/cloud` | `sheet-cloud.service` active and enabled; public and internal health passed |
| Instawaive Expo Go / Metro | `instawaive-go.152-67-10-79.sslip.io` | `127.0.0.1:7102`; `/srv/instawaive-go/app/apps/mobile` | `instawaive-go.service` active and enabled; separate application behavior not tested |
| Instawaive web | `instawaive.152-67-10-79.sslip.io` | Caddy static site rooted at `/srv/instawaive/web`; current link resolves to `/srv/instawaive/releases/b2b2c64` | Caddy configuration present; no separate app listener required; application behavior not tested |
| Lighty | Not established by this inventory | `/srv/lighty/source` | Directory present; no corresponding active service or Caddy site identified in captured inventory |
| Agni-RSI | Not established by this inventory | `/home/ubuntu/Agni-RSI` | Directory present; approximately 37.44 MiB; no corresponding app listener identified |

| Address / port | Owner and purpose |
| --- | --- |
| `0.0.0.0:22`, `[::]:22` TCP | SSH |
| `*:80` TCP | Caddy HTTP listener; listener presence alone does not establish external reachability |
| `*:443` TCP | Caddy HTTPS; Sheet public health verified |
| `*:443` UDP | Caddy QUIC listener; external QUIC reachability not established |
| `127.0.0.1:2019` TCP | Caddy administration endpoint, loopback only |
| `127.0.0.1:7101` TCP | Sheet Cloud, loopback only |
| `127.0.0.1:7102` TCP | Instawaive Metro, loopback only |
| `127.0.0.53:53`, `127.0.0.54:53` TCP/UDP | Local systemd DNS resolver |
| `10.0.0.223:68` UDP | DHCP client |

The inventory reported zero failed systemd units. Other active platform services include Oracle Cloud Agent/updater, Oracle unified monitoring, SSH, unattended upgrades, systemd networking/DNS/time synchronization, snapd, and iSCSI support. The full captured list is in [server-inventory.json](evidence/server-inventory.json).

## Sheet service, storage, and authentication

| Item | Location or behavior |
| --- | --- |
| Service unit | `/etc/systemd/system/sheet-cloud.service` |
| Service account | `sheet:sheet` |
| Working directory | `/srv/sheet/app/cloud` |
| Launch command | `/srv/sheet/node/bin/node /srv/sheet/app/cloud/server.mjs` |
| Environment file | `/srv/sheet/sheet.env`, mode `0600`; secret values redacted in evidence |
| Non-secret environment | `SHEET_CLOUD_PORT=7101`, `SHEET_CLOUD_HOST=127.0.0.1`, `SHEET_CLOUD_DATA=/srv/sheet/data`; separately verified in additional evidence |
| Application code | `/srv/sheet/app/cloud` and shared modules `/srv/sheet/app/src/core` |
| Data root | `/srv/sheet/data` |
| Design snapshots | `/srv/sheet/data/files/*.json` |
| Patch logs | `/srv/sheet/data/log/*.jsonl` |
| Assets | `/srv/sheet/data/assets/<fileId>/...` |
| Deleted design snapshots | `/srv/sheet/data/trash`; source implementation retains recoverable trash for 30 days |
| Deletion history | `/srv/sheet/data/tombstones.json` |
| Reverse proxy | `/etc/caddy/sites/sheet.caddy` → `127.0.0.1:7101` |
| Access-log path | `/var/log/caddy/sheet-access.log`; 10 MiB rotation, 10 retained files, 720-hour maximum age |
| Service restart policy | Always, 3-second delay |
| Service memory limit | `MemoryMax=1G` (1,073,741,824 bytes) |
| Hardening | `ProtectSystem=strict`, writable `/srv/sheet/data`, `NoNewPrivileges=true`, `PrivateTmp=true`, `ProtectHome=true` |

The service was active since **3 October 2026, 17:34:45 UTC / 23:04:45 IST**, with `NRestarts=0` in the captured unit state. `MemoryCurrent` was **1,016,889,344 bytes** (approximately 970 MiB) against a 1 GiB limit. The cgroup breakdown was approximately **549 MiB anonymous memory, 145 MiB file memory, and 276 MiB kernel memory**, including reclaimable slab. This accounting is not a measurement of JavaScript heap. The cumulative `memory.events` counters recorded `max=387277`, `oom=0`, and `oom_kill=0`: the cgroup had encountered its memory limit, but no out-of-memory event or kill was recorded in these counters. See [additional-checks.json](evidence/additional-checks.json).

| Storage measurement | Bytes | Approximate size |
| --- | ---: | ---: |
| Entire `/srv/sheet` | 1,429,937,659 | 1.33 GiB |
| `/srv/sheet/data` | 268,095,329 | 255.68 MiB |
| `/srv/sheet/data-backups` | 960,902,920 | 916.39 MiB |
| `/srv/sheet/node` | 200,607,077 | 191.31 MiB |
| `/srv/sheet/app` | 332,139 | 324.35 KiB |

The captured counts were **49 design snapshots, 49 patch logs, 606 assets, and 8 trash entries**. File contents were not exported.

Sheet has a shared team key rather than individual cloud accounts. The key is supplied as `Authorization: Bearer ...` for WebSocket `/sync` and asset GET/PUT requests; `/health` is public. The source enforces a key length of at least 32 characters and uses constant-time comparison. See [cloud server](../cloud/server.mjs) and [team-sync documentation](../docs/team-sync.md).

Each computer stores its server choice and private team key in `~/Sheet/.sheet/cloud.json` with mode `0600`. `SHEET_DATA_DIR` can change the local data-root path. The Team dialog sets the server; the runtime client connects to that configured origin at `/sync` using WSS for HTTPS. Local designs, assets, backups, and offline outbox remain on the computer. See [client synchronization](../src/server/sync.mjs) and [local paths](../src/server/paths.mjs). The server and client team-key values are intentionally absent from this folder.

## Backups and recovery evidence

`sheet-cloud-backup.timer` is **enabled, active, and waiting**. It invokes `/etc/systemd/system/sheet-cloud-backup.service`, a oneshot service running as `sheet:sheet`. The timer uses `OnCalendar=daily`, `Persistent=true`, and a randomized delay of up to 15 minutes. On this server, the captured schedule is shortly after midnight UTC (05:30–05:45 IST).

The configured job archives `/srv/sheet/data` into `/srv/sheet/data-backups/<UTC timestamp>.tar.gz.tmp`, renames a successful archive to `.tar.gz`, and retains the latest 14 final `.tar.gz` archives. These are **same-server backups**. The captured inventory does not establish any off-server backup copy or OCI boot-volume backup policy.

Latest final archive at capture:

```text
/srv/sheet/data-backups/2026-10-15-001350.tar.gz
129,642,835 bytes
Modified: 2026-10-15 00:13:56 UTC / 05:43:56 IST
```

The latest backup service result was `success`, exit status `0`, and **`gzip -t` passed** for the 15 October archive. This verifies the gzip stream, not a complete restore. The inventory contained **9 final archives and 3 `.tmp` files**. The backup journal confirms that the **12, 13, and 14 October 2026** runs exited with status `1` after tar reported **“file changed as we read it”**. Their temporary files remain present and were not modified. Full filenames, sizes, and timestamps are in [server-inventory.json](evidence/server-inventory.json); integrity and journal evidence are in [additional-checks.json](evidence/additional-checks.json).

The backup contains the Sheet data directory, not the complete VM, application runtime, Caddy configuration, or private environment file. A restore was not performed during this inventory. Source behavior also preserves the latest 2,000 patches per design and flushes pending snapshots during graceful shutdown.

## Firewall and exposure

The captured host firewall uses **iptables-nft**. For IPv4, explicit inbound permits include TCP **22, 80, 443, 25555**, UDP **25555**, established/related traffic, ICMP, and loopback; a subsequent reject rule rejects other inbound traffic. IPv6 input defaults to drop, with loopback, established/related traffic, ICMPv6, TCP 22, and TCP 443 permitted. Oracle instance-service rules cover metadata and link-local storage/service traffic.

Port **25555** is allowed by host rules but had **no listener in the captured socket inventory**. UDP 443 had a Caddy listener, but the captured IPv4 host rules did not include an explicit UDP 443 permit. UFW was unavailable. Listener state, host firewall rules, and OCI network rules are separate layers.

The Instawaive Go Caddy file contains an existing comment that the OCI security list blocks port 80. That is a configuration comment, not independently verified cloud-console policy. **OCI security lists, network security groups, internet-gateway configuration, and public-IP reservation status were not inspected.** Do not infer internet exposure solely from the local socket or firewall tables. Public HTTPS for Sheet was directly verified.

From this Mac, public TCP connections to **22 and 443 succeeded**; connections to **80, 7101, 7102, and 2019 timed out**. The timeouts do not identify which network layer caused them. The Sheet hostname resolved to `152.67.10.79`. TLS **1.3** was negotiated, and certificate trust and hostname validation passed. The certificate issuer is **Let's Encrypt YE1**, with validity ending **1 January 2027, 14:00:01 UTC / 19:30:01 IST**. See [local-checks.json](evidence/local-checks.json) for full certificate and connection evidence.

## Deployment reference

The repository's [deployment script](../cloud/deploy/deploy.sh) transfers `cloud/` and `src/core/` to `/srv/sheet/app`, installs production dependencies using `/srv/sheet/node/bin/npm`, makes deployed code non-writable, restarts `sheet-cloud.service`, and polls the public health endpoint. It excludes local `node_modules` and `data` from the cloud-code transfer. Its SSH alias caveat is documented above; the script was not executed.

The [setup script](../cloud/deploy/setup-server.sh) writes Caddy and systemd configuration, prepares the private environment/data paths, and enables the cloud and backup services. It is a server-changing setup operation, not an inventory command, and was not executed. It expects prerequisites such as service accounts, Caddy, and the dedicated Node runtime to already exist.

At collection time, all **15 compared deployed JavaScript and JSON files** under `cloud/` and `src/core/`, excluding `node_modules`, matched the local checkout then at `main` commit `d24dcd298db4a55cf205542584d1942162e27c0a`, with remote `https://github.com/aryanjsingh/sheet.git`. The complete compared-file list and zero mismatches are recorded in [code-parity.json](evidence/code-parity.json). This historical comparison does not establish parity with the current checkout or the later presentation deployment. **A deployed Git commit was not established**, because no Git release marker was available in the collected deployment. No deployment, restart, commit, or push occurred during the inventory collection; the [later presentation rollout](../docs/presentation-sharing.md) is documented separately.

## Not established by this inventory

- OCI console access, billing account, current charges, credits, free-tier eligibility, resource limits, and renewal terms.
- Cloud security-list/NSG rules, public-IP reservation, and full VCN/subnet/gateway resource IDs beyond guest metadata.
- OCI boot-volume backup policy, off-server backup destinations, and successful full restore behavior.
- End-to-end behavior of the other applications hosted on this shared server.
- Any credential values: retain the existing SSH private key and obtain the shared team key through its current private channel.

The evidence is a timestamped operational handoff. Recheck dynamic values such as public health, clients online, free capacity, service state, and backups before relying on them for a later deployment or migration.
