# Team sync, live cursors and file tabs

Sheet is used by a small internal team (3 people, ~6 laptops). Every laptop runs its own Sheet
(editor + MCP server on 127.0.0.1:4317). With team sync turned on, every design file also lives on
a shared **Sheet Cloud** server, and every change made on any laptop — by a person in the editor or
by an agent through MCP — reaches every other laptop within a moment. Each person's cursor is shown
live on the others' canvases.

Nothing here replaces the local-first model: each laptop keeps a full local copy in `~/Sheet`,
MCP agents keep talking to the local server at full speed, and work done offline is sent when the
connection comes back.

## Pieces

| Piece | Where | What it does |
|---|---|---|
| `src/core/patch.mjs` | shared (local + cloud) | `diff(before, after)` → patch, `applyPatch(file, patch)`, `invert`. Node-level last-writer-wins. |
| `src/server/sync.mjs` | local server | Connects to the cloud over WebSocket, sends local patches, applies remote ones, keeps an offline outbox, relays presence. |
| `cloud/` | the server | Sheet Cloud: orders patches per file, stores files and assets, fans out patches and presence. |
| `public/app/cursors.mjs` | editor | Draws other people's cursors with a name label. |
| `public/app/tabs.mjs` | editor | The file tab strip. |

## Identity and access

There are no accounts. A team shares one **team key** (a long random secret). Each laptop stores,
in `~/Sheet/.sheet/cloud.json` (mode 0600):

```json
{ "server": "https://sheet.example", "teamKey": "…", "name": "Aryan", "color": "#F24822", "deviceId": "d_k3x9q2", "site": "k3x9" }
```

- `deviceId` is random per laptop and never changes; `site` is a short base-36 code derived from it
  (used in node ids, see below).
- The editor's **Team** dialog (menu *Sheet → Team…* on Mac, *File → Team…* on Windows, and the status pill at the bottom left) sets
  server, key and name. The colour is picked from a fixed palette and can be changed.
- The cloud rejects any connection without the right key (`Authorization: Bearer <teamKey>`).

## Node ids are unique per laptop

`nextId(file)` returns `<counter>-<site>` where `site` is this laptop's code (default `0` when team
sync is off, which keeps existing ids and tests unchanged). Two laptops creating layers at the same
moment can never produce the same id. `file.nextId` is not synced as a value; on receiving a patch a
laptop keeps `max(local, remote)`.

## Patches

A patch describes what changed between two versions of one file, at the level of whole nodes:

```js
{
  file: { name, tokens, fonts, exports, … },           // changed file-level fields (LWW per field)
  comments: { upsert: { [threadId]: thread }, remove: [threadId] },
  pages: { upsert: { [pageId]: { name, background } }, remove: [pageId], order: [pageId…] },
  nodes: { upsert: { [nodeId]: { parent, …fields except children } }, remove: [nodeId] },
  children: { [parentId]: [childId…] },                // new child order for parents whose list changed
}
```

- Local-only fields are never part of a patch: `selection`, `activePageId`, `revision`, `updatedAt`,
  `nextId`, `source`, `createdAt` (after creation).
- Applying a `children` order keeps any child that exists locally but is neither in the new order
  nor removed (someone else added it concurrently); it stays after its previous sibling.
- An upsert whose parent does not exist is dropped (the parent was deleted elsewhere).
- Asset URLs are written as `http://127.0.0.1:<port>/file-assets/…`; on apply they are rewritten to
  this laptop's origin.

## Undo

History holds inverse patches instead of whole-file snapshots. Undo applies the inverse of your own
last change to the current file, so it never reverts a teammate's work. The undo itself is a normal
change and syncs like any other.

## Wire protocol (WebSocket `wss://<server>/sync`)

All messages are JSON objects with a `t` field.

Client → cloud

| `t` | fields | meaning |
|---|---|---|
| `hello` | `deviceId, site, name, color, app` | first message |
| `subscribe` | `files: [{ id, seq }]` | files this laptop has, with the last cloud sequence it has seen |
| `create` | `file` | upload a whole file the cloud doesn't have |
| `patch` | `fileId, clientSeq, patch` | a local change |
| `delete` | `fileId` | delete a file for everyone (cloud keeps it in its trash for 30 days) |
| `presence` | `fileId, pageId, x, y` (world coords) or `fileId: null` | cursor |

Cloud → client

| `t` | fields | meaning |
|---|---|---|
| `welcome` | `files: [{ id, name, seq, updatedAt }], peers` | the cloud's file list |
| `file` | `file, seq` | whole file (new to this laptop, or too far behind for patches) |
| `patch` | `fileId, seq, patch, deviceId` | someone else's change |
| `ack` | `fileId, clientSeq, seq` | your patch was stored as `seq` |
| `deleted` | `fileId` | a file was deleted |
| `presence` | `deviceId, name, color, fileId, pageId, x, y` | a peer's cursor |
| `peer` | `deviceId, name, color, online` | a peer joined or left |

The cloud is the single orderer: each file has a sequence number that increases by one for every
stored patch. It keeps the latest 2,000 patches per file so a laptop that was briefly away catches
up with patches; otherwise it gets the whole file.

## Offline

Local patches that have not been acknowledged are kept in `~/Sheet/.sheet/outbox/<fileId>.jsonl`
and re-sent, in order, after reconnecting. Remote patches are applied on top of local state; where
both changed the same node field, the later one to reach the cloud wins everywhere.

## Assets

Assets are content-addressed (`<sha256>.ext`), so they never change. The local server uploads a new
asset to `PUT /assets/<fileId>/<name>` before sending the patch that uses it. When the editor asks
the local server for an asset it doesn't have, the local server fetches it from the cloud, caches it
in `~/Sheet/Assets` and serves it.

## Server layout (`ssh aryan`)

Each product on the shared server is isolated so they never interfere:

```
/srv/<product>/            owned by system user <product>, no login shell
  app/                     deployed code (read-only to the service)
  data/                    the product's state (only writable path)
  node/                    the product's own Node runtime
  <product>.env            secrets, mode 0600
/etc/systemd/system/<product>.service   hardened unit (ProtectSystem=strict, NoNewPrivileges, MemoryMax)
/etc/caddy/sites/<product>.caddy        its own HTTPS site, imported by the shared Caddyfile
/srv/PORTS.md              which internal port each product uses
```

Sheet Cloud: user `sheet`, internal port `7101` on 127.0.0.1, public at
`https://sheet.cernan.co` (the previous `https://sheet.152-67-10-79.sslip.io`
address remains available for existing clients). A daily timer copies `data/` to `data-backups/` (14 days).
