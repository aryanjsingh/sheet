# Standalone services integration

Owned implementation: `server/src/{sync,presentations,updates}.rs`. These services
use existing workspace dependencies; no Node/JS process is involved. Export the
three modules from `sheet_server`. Paths named `root` mean the user data directory
(containing `Designs`, `Assets`, `.sheet`); `assets` means bundled renderer assets.

## Team sync

```rust
let (sync, mut events) = sync::start(root.clone(), origin.clone()).await?;
// Keep this consumer running independently of HTTP/workspace mutations:
while let Some(event) = events.recv().await {
    match event {
        sync::SyncEvent::Workspace { op, args, reply } => {
            // Execute under the workspace's normal serialization, then release
            // its lock and reply with Result<Value, String>.
        }
        sync::SyncEvent::Team(team) => { /* broadcast team status */ }
        sync::SyncEvent::Presence(presence) => { /* broadcast cursor */ }
        sync::SyncEvent::Identity { site } => { /* update new-ID site */ }
    }
}
```

Workspace request `op` and required reply:

| op | args | successful reply |
| --- | --- | --- |
| `list` | `{}` | array of full documents, or descriptors containing `id` |
| `get` | `{fileId}` | full document; `null` if absent |
| `put` | `{file}` | any JSON, only after durable save |
| `apply` | `{fileId, patches, origin}` | any JSON, only after durable save |
| `remove` | `{fileId, trash:true, expectedRevision?}` | `false` if revision guard fails; otherwise any JSON after durable trash/save |
| `ensure_open` | `{}` | open a remaining file if all tabs closed; any JSON |

For `apply`, call `sync::apply_patch(&mut file, &patch, Some(origin))` for each
patch, using the workspace's normal remote-edit revision/timestamp/save/event
policy. `sync::diff(before, after)` returns an optional wire patch for local edits.
Do not recursively emit local changes for these remote operations. `put` should
preserve local selection/open-tab state as the existing workspace does.

`SyncHandle` is cloneable. Async methods:

* `team() -> Result<Value,String>`: public config (never teamKey), status, peers,
  pending/rejected counts, error, download progress.
* `configure(input: Value)`, `leave() -> Result<Value,String>`: team endpoints.
  Configuration validates and probes the authenticated server before saving.
* `change(change: Value) -> Result<(),String>`: call in applied-edit order with
  `{fileId, op, source, patch?, file?}`. For creates, starter edits, and every
  patch, include the full document captured at edit time in `file`. `source` is
  `ui`, `tool`, or `remote`. `starter` defers untouched starter files. The call
  durably queues before returning; errors retain entries in memory for retry.
  Under the workspace lock, prefer synchronous `enqueue_change(change)` and
  await its oneshot receipt after releasing that lock. This also records edits
  that race an in-progress remote save, allowing the actor to rebase them and
  catch up the canonical server order. The internal `_syncOrder` field is never
  sent to the cloud or persisted in documents.
* `send_presence(presence: Value) -> Result<(),String>`: validated, coalesced at 34ms.
* `flush()`, `stop()`, `resume() -> Result<(),String>`: flush durable queues;
  stop disconnects without discarding the actor, and is retryable. Failed stop
  must abort server shutdown and resume admission; call resume to reconnect.
* `fetch_asset(id, name) -> Result<Option<Asset>,String>`: verified, bounded,
  atomically cached immutable asset; `Asset { bytes, content_type }`.

Never await a sync method while holding a workspace lock the event consumer needs.
Keep the event consumer alive until `stop()` succeeds. `sync::read_cloud_config`
and protocol validators (`valid_id`, `valid_asset`, `valid_file`, `valid_patch`,
`valid_presence`, `valid_message`) are also public. Existing `.sheet/cloud.json`,
`sync.json`, `outbox/*.jsonl`, `rejected/*.jsonl` remain JSON compatible.
`sync::diff` and `sync::apply_patch` wrap the service worker's pure `crate::patch`
module; no workspace state is imported. `sync.json` adds an optional `fullFetch`
array so rejected-edit recovery also survives a restart before its snapshot.

## Presentation links

```rust
let shares = presentations::Presentations::new(root, assets)?;
shares.list(&file).await;                  // Result<Value, ServiceError>
shares.create(&file, &input).await;        // immutable captured file revision
shares.revoke(id).await;
shares.progress(file_id);                 // Option<Value>
shares.is_publishing();                   // bool: guard reload/shutdown
```

`ServiceError { message, status }` maps to the existing HTTP error shape/status.
`share_request(file,input)` and `presentation_sequence(file,input)` return screen
entries. The publisher uses `crate::render::{layout,export}` with the migration
contract signatures. It supports visible page/all/frames/selected screens,
revision checks, bounded PNG rendering, progress, capabilities, and private
authenticated publish/list/revoke. `create_with` accepts async layout/capture
callbacks for integration testing or alternate renderers.

## Updates

```rust
let updates = updates::Updates::new(env!("CARGO_PKG_VERSION"))?;
let status = updates.check(false).await;   // Value, including safe errors
let archive = updates.download(&root.join(".sheet/updates")).await?;
// archive.path, filename, size, version, content_type, sha256, digest_verified
```

`Updates::with_options(Options)` supports explicit repository/platform/arch and
timeouts. `Options::new(version)` uses the existing repository override and host
platform. Checks are cached and coalesced. `UpdateError { code,message,status }`
maps to existing endpoint errors. Downloads use a unique temporary file, validate
the byte count and published SHA-256 when supplied by GitHub, then atomically
rename. Only return/stream the completed archive; partial downloads are removed.
If GitHub omits its digest, `digest_verified` is false (legacy size-only behavior).
An interrupted download future removes its partial file. Native installer code
consumes the completed archive; these modules never execute an installer.

Credentials come from `SHEET_UPDATE_GITHUB_TOKEN` or the existing github.com CLI
login (with generic CI tokens removed from the subprocess environment), and go
only to `api.github.com`. Redirects are manually checked against GitHub hosts.
No credential or raw server response appears in public status.
