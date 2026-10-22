//! Durable schema-7 workspace. Callers serialize access through `SharedWorkspace`.
use crate::patch;
use chrono::{Local, SecondsFormat, Utc};
use serde_json::{json, Map, Value};
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    fs,
    io::Write,
    path::{Path, PathBuf},
    sync::Arc,
    time::{Duration, Instant},
};
use tokio::sync::{broadcast, Mutex};

pub type SharedWorkspace = Arc<Mutex<Workspace>>;
pub type WorkspaceEvent = Value;
const JOURNAL_LIMIT: usize = 200;
// Fields patches leave out; a delta carries their current values instead.
const DELTA_META: [&str; 7] = [
    "selection",
    "activePageId",
    "updatedAt",
    "nextId",
    "working",
    "createdAt",
    "source",
];
/// The (fileId, revision) an editor holds after receiving `snapshot`.
pub fn holds(snapshot: &Value) -> Option<(String, u64)> {
    let (id, revision) = match snapshot.get("delta") {
        Some(d) => (&d["fileId"], &d["revision"]),
        None => (&snapshot["file"]["id"], &snapshot["file"]["revision"]),
    };
    Some((id.as_str()?.to_owned(), revision.as_u64()?))
}
pub type SyncReceipt = Result<tokio::sync::oneshot::Receiver<Result<Value, String>>, String>;
pub fn now() -> String {
    Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)
}
pub fn string(v: &Value) -> &str {
    v.as_str().unwrap_or("")
}
pub fn array(v: &Value) -> &[Value] {
    v.as_array().map(Vec::as_slice).unwrap_or(&[])
}
pub fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

#[derive(Clone, Debug)]
pub struct Paths {
    pub root: PathBuf,
    pub designs: PathBuf,
    pub assets: PathBuf,
    pub exports: PathBuf,
    pub backups: PathBuf,
    pub system: PathBuf,
}
impl Paths {
    pub fn new(root: PathBuf) -> Self {
        Self {
            designs: root.join("Designs"),
            assets: root.join("Assets"),
            exports: root.join("Exports"),
            backups: root.join("Backups"),
            system: root.join(".sheet"),
            root,
        }
    }
    pub fn prepare(&self) -> Result<(), String> {
        for p in [
            &self.designs,
            &self.assets,
            &self.exports,
            &self.backups,
            &self.system,
        ] {
            fs::create_dir_all(p).map_err(|e| e.to_string())?;
        }
        let _ = fs::write(self.root.join("README.txt"),"This folder holds everything Sheet saves.\n\nDesigns/   your design files, one .json each\nAssets/    images and fonts used in designs\nExports/   exported images, PDFs and videos\nBackups/   daily copies of Designs (last 14 days)\n.sheet/    internal editor state\n\nTo restore a backup, quit Sheet and copy files from Backups/<date>/ into Designs/.\n");
        let today = Local::now().format("%Y-%m-%d").to_string();
        let target = self.backups.join(today);
        let files: Vec<_> = fs::read_dir(&self.designs)
            .map_err(|e| e.to_string())?
            .filter_map(Result::ok)
            .filter(|e| e.path().extension().is_some_and(|x| x == "json"))
            .collect();
        if !files.is_empty() && !target.exists() {
            fs::create_dir(&target).map_err(|e| e.to_string())?;
            for f in files {
                fs::copy(f.path(), target.join(f.file_name())).map_err(|e| e.to_string())?;
            }
        }
        let mut days: Vec<_> = fs::read_dir(&self.backups)
            .map_err(|e| e.to_string())?
            .filter_map(Result::ok)
            .filter(|e| {
                chrono::NaiveDate::parse_from_str(&e.file_name().to_string_lossy(), "%Y-%m-%d")
                    .is_ok()
            })
            .collect();
        days.sort_by_key(|e| e.file_name());
        let excess = days.len().saturating_sub(14);
        for d in days.into_iter().take(excess) {
            fs::remove_dir_all(d.path()).map_err(|e| e.to_string())?;
        }
        Ok(())
    }
}

/// Replace a JSON file only after all bytes have reached disk. The temporary file
/// is in the same directory, so a successful rename is atomic.
pub fn atomic_write(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let dir = path.parent().ok_or("Missing parent directory")?;
    fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let mut temp = tempfile::NamedTempFile::new_in(dir).map_err(|e| e.to_string())?;
    temp.write_all(bytes)
        .and_then(|_| temp.as_file().sync_all())
        .map_err(|e| e.to_string())?;
    temp.persist(path).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    {
        fs::File::open(dir)
            .and_then(|f| f.sync_all())
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}
pub fn safe_filename(name: &str) -> String {
    let mut out = String::new();
    let mut previous = false;
    for c in name.chars() {
        let invalid = c.is_control() || "/\\:*?\"<>|".contains(c);
        if invalid {
            if !previous {
                out.push('-');
            }
        } else {
            out.push(c);
        }
        previous = invalid;
    }
    let mut out: String = out.chars().take(120).collect();
    out = out.trim_end_matches(['.', ' ']).to_owned();
    if out.is_empty() {
        out = "Untitled".into();
    }
    let stem = out
        .split(['.', ' '])
        .next()
        .unwrap_or("")
        .to_ascii_lowercase();
    if ["con", "prn", "aux", "nul"].contains(&stem.as_str())
        || ((stem.starts_with("com") || stem.starts_with("lpt"))
            && stem.len() == 4
            && matches!(stem.as_bytes()[3], b'1'..=b'9'))
    {
        out.insert(0, '_');
    }
    out
}
fn disk_name(file: &Value) -> String {
    let name = safe_filename(string(&file["name"]));
    let name: String = name
        .trim_start_matches('.')
        .trim()
        .chars()
        .take(80)
        .collect();
    format!(
        "{} ({}).json",
        if name.is_empty() { "Untitled" } else { &name },
        string(&file["id"])
    )
}

#[derive(Default)]
struct History {
    past: Vec<(Value, Value)>,
    future: Vec<(Value, Value)>,
}
pub struct Workspace {
    pub paths: Paths,
    pub origin: String,
    pub active_file_id: Option<String>,
    pub open_tabs: Vec<String>,
    pub pinned_file_ids: Vec<String>,
    pub events: broadcast::Sender<WorkspaceEvent>,
    pub sync_handle: Option<crate::sync::SyncHandle>,
    pub site: String,
    sync_receipts: std::sync::Mutex<Vec<SyncReceipt>>,
    // fileId → recent (revision, patches), consecutive revisions, oldest first. Editors that
    // hold a recent revision receive these edits instead of the whole file.
    journal: std::sync::Mutex<HashMap<String, Vec<(u64, Value)>>>,
    // Files whose selection, page or working state changed since they were last saved.
    lazy: HashMap<String, Instant>,
    files: HashMap<String, Value>,
    summaries: BTreeMap<String, Value>,
    file_names: HashMap<String, String>,
    used: HashMap<String, Instant>,
    history: HashMap<String, History>,
    activity: Vec<Value>,
    persistence_errors: HashMap<String, String>,
}
impl Workspace {
    pub fn new(data_dir: PathBuf, origin: String) -> Result<Self, String> {
        Self::open_paths(Paths::new(data_dir), origin)
    }
    pub fn open_paths(paths: Paths, origin: String) -> Result<Self, String> {
        paths.prepare()?;
        let (events, _) = broadcast::channel(256);
        let mut ws = Self {
            paths,
            origin,
            active_file_id: None,
            open_tabs: vec![],
            pinned_file_ids: vec![],
            events,
            sync_handle: None,
            site: "0".into(),
            sync_receipts: std::sync::Mutex::new(Vec::new()),
            journal: std::sync::Mutex::new(HashMap::new()),
            lazy: HashMap::new(),
            files: HashMap::new(),
            summaries: BTreeMap::new(),
            file_names: HashMap::new(),
            used: HashMap::new(),
            history: HashMap::new(),
            activity: vec![],
            persistence_errors: HashMap::new(),
        };
        for entry in fs::read_dir(&ws.paths.designs).map_err(|e| e.to_string())? {
            let entry = entry.map_err(|e| e.to_string())?;
            if entry.path().extension().is_none_or(|x| x != "json") {
                continue;
            }
            let loaded = (|| {
                let bytes = fs::read(entry.path()).map_err(|e| e.to_string())?;
                let mut file: Value = serde_json::from_slice(&bytes).map_err(|e| e.to_string())?;
                migrate(&mut file)?;
                validate_file(&file)?;
                Ok::<_, String>(file)
            })();
            match loaded {
                Ok(file) => {
                    let id = string(&file["id"]).to_owned();
                    let name = entry.file_name().to_string_lossy().into_owned();
                    ws.file_names.insert(id.clone(), name);
                    ws.summaries.insert(id, sheet_core::summary(&file));
                }
                Err(e) => eprintln!("Skipping unreadable file {}: {e}", entry.path().display()),
            }
        }
        let index: Value = fs::read(ws.paths.system.join("workspace.json"))
            .ok()
            .and_then(|b| serde_json::from_slice(&b).ok())
            .unwrap_or(json!({}));
        if ws.summaries.is_empty() {
            let f = sheet_core::new_file("Untitled");
            ws.keep(f.clone());
            ws.persist(&f)?;
        }
        let known: HashSet<_> = ws.summaries.keys().cloned().collect();
        let filter = |v: &Value| {
            let mut seen = HashSet::new();
            array(v)
                .iter()
                .filter_map(|v| v.as_str())
                .filter(|id| known.contains(*id) && seen.insert((*id).to_owned()))
                .map(str::to_owned)
                .collect::<Vec<_>>()
        };
        ws.pinned_file_ids = filter(&index["pinnedFileIds"]);
        if index["openTabs"].is_array() {
            ws.open_tabs = filter(&index["openTabs"]);
            ws.active_file_id = if index["activeFileId"].is_null() {
                None
            } else {
                index["activeFileId"]
                    .as_str()
                    .filter(|id| ws.open_tabs.iter().any(|x| x == id))
                    .map(str::to_owned)
                    .or_else(|| ws.open_tabs.first().cloned())
            };
        } else {
            ws.active_file_id = index["activeFileId"]
                .as_str()
                .filter(|id| ws.has(id))
                .map(str::to_owned)
                .or_else(|| ws.newest());
            ws.open_tabs = ws.active_file_id.iter().cloned().collect();
        }
        ws.save_index()?;
        Ok(ws)
    }
    pub fn has(&self, id: &str) -> bool {
        self.summaries.contains_key(id)
    }
    pub fn loaded(&self) -> Vec<String> {
        self.files.keys().cloned().collect()
    }
    fn newest(&self) -> Option<String> {
        self.list()
            .first()
            .and_then(|f| f["id"].as_str())
            .map(str::to_owned)
    }
    pub fn resolve_id(&self, id: Option<&str>) -> Result<String, String> {
        id.filter(|s| !s.is_empty())
            .map(str::to_owned)
            .or_else(|| self.active_file_id.clone())
            .or_else(|| self.open_tabs.first().cloned())
            .or_else(|| self.newest())
            .filter(|id| self.has(id))
            .ok_or_else(|| {
                format!(
                    "File not found: {}. Call list_files to see available files.",
                    id.unwrap_or("null")
                )
            })
    }
    pub fn get_file(&mut self, id: Option<&str>) -> Result<Value, String> {
        let id = self.load(id)?;
        Ok(self.files[&id].clone())
    }
    /// Ensures the file is in memory and returns its ID, without copying the document.
    fn load(&mut self, id: Option<&str>) -> Result<String, String> {
        let id = self.resolve_id(id)?;
        self.used.insert(id.clone(), Instant::now());
        if !self.files.contains_key(&id) {
            let bytes = fs::read(self.paths.designs.join(&self.file_names[&id]))
                .map_err(|e| format!("Could not read file {id}: {e}"))?;
            let mut file: Value = serde_json::from_slice(&bytes).map_err(|e| e.to_string())?;
            migrate(&mut file)?;
            rewrite_asset_origins(&mut file, &self.origin);
            self.files.insert(id.clone(), file);
        }
        Ok(id)
    }
    pub fn summary(&self, id: &str) -> Result<Value, String> {
        self.files
            .get(id)
            .map(sheet_core::summary)
            .or_else(|| self.summaries.get(id).cloned())
            .ok_or_else(|| format!("File not found: {id}"))
    }
    pub fn list(&self) -> Vec<Value> {
        let mut list: Vec<_> = self
            .summaries
            .keys()
            .filter_map(|id| self.summary(id).ok())
            .collect();
        list.sort_by(|a, b| string(&b["updatedAt"]).cmp(string(&a["updatedAt"])));
        for f in &mut list {
            f.as_object_mut().unwrap().remove("preview");
            f["isOpen"] = json!(self.active_file_id.as_deref() == f["id"].as_str());
        }
        list
    }
    pub fn activity(&self) -> Vec<Value> {
        self.activity.clone()
    }
    pub fn log(&mut self, mut entry: Value) {
        entry["time"] = json!(now());
        self.activity.insert(0, entry);
        self.activity.truncate(60);
        self.emit(json!({"event":"activity"}));
    }
    pub fn can_undo(&self, id: &str) -> Value {
        let h = self.history.get(id);
        json!({"undo":h.is_some_and(|h|!h.past.is_empty()),"redo":h.is_some_and(|h|!h.future.is_empty())})
    }
    pub fn snapshot(&mut self) -> Result<Value, String> {
        self.snapshot_for(&[])
    }
    /// The editor state. For a file the editor already `held` at a recent revision, `delta`
    /// carries only the edits since then: serializing a large file costs far more than an edit.
    pub fn snapshot_for(&mut self, held: &[(String, u64)]) -> Result<Value, String> {
        let id = match self.active_file_id.clone().or_else(|| self.newest()) {
            Some(id) => Some(self.load(Some(&id))?),
            None => None,
        };
        let mut out = json!({"activeFileId":self.active_file_id,"openTabs":self.open_tabs,"pinnedFileIds":self.pinned_file_ids,"files":self.list(),"history":id.as_deref().map(|id|self.can_undo(id)).unwrap_or(json!({"undo":false,"redo":false})),"activity":self.activity.iter().take(30).collect::<Vec<_>>()});
        let Some(id) = id else {
            out["file"] = sheet_core::new_file("Untitled");
            return Ok(out);
        };
        let file = &self.files[&id];
        let revision = file["revision"].as_u64().unwrap_or(0);
        if let Some((_, known)) = held.iter().find(|(f, _)| *f == id) {
            let meta: Map<String, Value> = DELTA_META
                .iter()
                .filter_map(|k| file.get(*k).map(|v| (k.to_string(), v.clone())))
                .collect();
            if *known == revision {
                out["delta"] = json!({"fileId":id,"from":known,"revision":revision,"entries":[],"meta":meta});
                return Ok(out);
            }
            // The journal can trail the file by an edit still being recorded; send what it has.
            let journal = self.journal.lock().unwrap_or_else(|e| e.into_inner());
            let entries: Vec<_> = journal
                .get(&id)
                .map(|e| e.iter().filter(|(r, _)| r > known).collect())
                .unwrap_or_default();
            if entries.first().is_some_and(|(r, _)| *r == known + 1) {
                let last = entries.last().map(|(r, _)| *r).unwrap_or(revision);
                let entries: Vec<_> = entries
                    .iter()
                    .map(|(r, p)| json!({"revision":r,"patches":p}))
                    .collect();
                out["delta"] = json!({"fileId":id,"from":known,"revision":last,"entries":entries,"meta":meta});
                return Ok(out);
            }
        }
        out["file"] = file.clone();
        Ok(out)
    }
    fn record(&self, event: &Value) {
        let op = event["op"].as_str().unwrap_or("");
        if op == "meta" || op == "starter" {
            return;
        }
        let id = string(&event["fileId"]);
        let mut journal = self.journal.lock().unwrap_or_else(|e| e.into_inner());
        let revision = self.files.get(id).and_then(|f| f["revision"].as_u64());
        let Some(revision) = revision.filter(|_| !["put", "create", "delete"].contains(&op)) else {
            journal.remove(id);
            return;
        };
        let patches = if event["patches"].is_array() {
            event["patches"].clone()
        } else if event["patch"].is_null() {
            json!([])
        } else {
            json!([event["patch"]])
        };
        let entries = journal.entry(id.to_owned()).or_default();
        if entries.last().is_some_and(|(r, _)| r + 1 != revision) {
            entries.clear();
        }
        entries.push((revision, patches));
        if entries.len() > JOURNAL_LIMIT {
            entries.drain(..entries.len() - JOURNAL_LIMIT);
        }
    }
    fn keep(&mut self, file: Value) {
        let id = string(&file["id"]).to_owned();
        self.summaries
            .insert(id.clone(), sheet_core::summary(&file));
        self.used.insert(id.clone(), Instant::now());
        // Freeing a large replaced document takes milliseconds; keep it off the request path.
        if let Some(old) = self.files.insert(id, file) {
            std::thread::spawn(move || drop(old));
        }
    }
    pub fn emit(&self, event: Value) {
        if event["event"] == "change" {
            self.record(&event);
            if let Some(sync) = &self.sync_handle {
                let mut change = event.clone();
                if event["op"] != "meta" && event["source"] != "remote" {
                    if let Some(file) = self.files.get(string(&event["fileId"])) {
                        change["file"] = file.clone();
                    }
                }
                self.sync_receipts
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .push(sync.enqueue_change(change));
            }
        }
        let _ = self.events.send(event);
    }
    pub fn take_sync_receipts(&self) -> Vec<SyncReceipt> {
        std::mem::take(&mut *self.sync_receipts.lock().unwrap_or_else(|e| e.into_inner()))
    }
    pub fn persist(&mut self, file: &Value) -> Result<(), String> {
        validate_file(file)?;
        let id = string(&file["id"]);
        let key = format!("file:{id}");
        let name = disk_name(file);
        let previous = self.file_names.get(id).cloned();
        let target = self.paths.designs.join(&name);
        let result = (|| {
            atomic_write(
                &target,
                &serde_json::to_vec(file).map_err(|e| e.to_string())?,
            )?;
            if let Some(old) = previous {
                if old != name {
                    let old = self.paths.designs.join(old);
                    if old.exists() && !same_file(&old, &target) {
                        fs::remove_file(old).map_err(|e| e.to_string())?;
                    }
                }
            }
            Ok::<_, String>(())
        })();
        match result {
            Ok(()) => {
                self.lazy.remove(id);
                self.file_names.insert(id.into(), name);
                self.persistence_errors.remove(&key);
                Ok(())
            }
            Err(e) => {
                self.persistence_errors.insert(key, e.clone());
                Err(e)
            }
        }
    }
    pub fn save_index(&mut self) -> Result<(), String> {
        let bytes=serde_json::to_vec(&json!({"activeFileId":self.active_file_id,"openTabs":self.open_tabs,"pinnedFileIds":self.pinned_file_ids})).map_err(|e|e.to_string())?;
        match atomic_write(&self.paths.system.join("workspace.json"), &bytes) {
            Ok(()) => {
                self.persistence_errors.remove("index");
                Ok(())
            }
            Err(e) => {
                self.persistence_errors.insert("index".into(), e.clone());
                Err(e)
            }
        }
    }
    /// Saves files whose local-only fields changed at least `after` ago.
    pub fn save_lazy(&mut self, after: Duration) {
        let due: Vec<_> = self
            .lazy
            .iter()
            .filter(|(_, at)| at.elapsed() >= after)
            .map(|(id, _)| id.clone())
            .collect();
        for id in due {
            self.lazy.remove(&id);
            if let Some(file) = self.files.remove(&id) {
                let _ = self.persist(&file);
                self.files.insert(id, file);
            }
        }
    }
    pub fn flush(&mut self) -> Result<(), String> {
        self.save_lazy(Duration::ZERO);
        if !self.persistence_errors.is_empty() {
            return Err("Some changes could not be saved. Check available disk space and folder access, then save the affected design again before reloading.".into());
        }
        Ok(())
    }
    pub fn trim(&mut self, idle: Duration) {
        let drop: Vec<_> = self
            .files
            .keys()
            .filter(|id| {
                !self.open_tabs.contains(id)
                    && !self.lazy.contains_key(*id)
                    && !self.persistence_errors.contains_key(&format!("file:{id}"))
                    && self.used.get(*id).is_some_and(|t| t.elapsed() >= idle)
            })
            .cloned()
            .collect();
        for id in drop {
            self.files.remove(&id);
            self.used.remove(&id);
        }
    }
    pub fn apply(
        &mut self,
        file_id: Option<&str>,
        op: &str,
        args: &Value,
        source: &str,
    ) -> Result<Value, String> {
        self.apply_with(file_id, op, args, source, |_, _| Ok(()))
    }
    pub fn apply_with<F>(
        &mut self,
        file_id: Option<&str>,
        op: &str,
        args: &Value,
        source: &str,
        prepare: F,
    ) -> Result<Value, String>
    where
        F: FnOnce(&mut Value, &Value) -> Result<(), String>,
    {
        let id = self.load(file_id)?;
        // One copy of the document per edit: the stored file stays the `before` side of the diff.
        let mut draft = self.files[&id].clone();
        let mut result = sheet_core::apply_to_draft(&mut draft, op, args)?;
        prepare(&mut draft, &result)?;
        let before = &self.files[&id];
        assign_site_ids(before, &mut draft, &mut result, &self.site);
        draft["revision"] = json!(before["revision"].as_u64().unwrap_or(0) + 1);
        draft["updatedAt"] = json!(now());
        if source == "agent" {
            mark_working(&mut draft, args, &result);
        }
        let change = patch::diff(before, &draft);
        if !change.is_null() {
            let undo = patch::diff(&draft, before);
            let h = self.history.entry(id.clone()).or_default();
            h.past.push((undo, change.clone()));
            h.future.clear();
            if h.past.len() > 150 {
                h.past.remove(0);
            }
        }
        // Keep a failed save visible, and remember the failure until a later save succeeds.
        let saved = self.persist(&draft);
        self.keep(draft);
        saved?;
        self.emit(json!({"event":"change","fileId":id,"op":op,"source":source,"patch":change}));
        Ok(result)
    }
    pub fn set_meta(&mut self, file_id: Option<&str>, meta: &Value) -> Result<Value, String> {
        let fields = meta.as_object().ok_or("Expected metadata object")?;
        // Selection, page and working state change on every click: update them in place and
        // save shortly after, rather than copying and rewriting a large file each time.
        if !fields.is_empty() && fields.keys().all(|k| ["selection", "activePageId", "working"].contains(&k.as_str())) {
            let id = self.load(file_id)?;
            let f = self.files.get_mut(&id).ok_or("File not found")?;
            for (k, v) in fields {
                f[k] = v.clone();
            }
            repair_meta(f);
            self.lazy.entry(id.clone()).or_insert_with(Instant::now);
            self.emit(json!({"event":"change","fileId":id,"op":"meta","source":"ui","transient":true,"keys":fields.keys().collect::<Vec<_>>(),"patch":null}));
            return Ok(Value::Null);
        }
        let mut f = self.get_file(file_id)?;
        for (k, v) in fields {
            if !["selection", "activePageId", "working", "source"].contains(&k.as_str()) {
                return Err(format!("Unsupported metadata field: {k}"));
            }
            f[k] = v.clone();
        }
        repair_meta(&mut f);
        let id = string(&f["id"]).to_owned();
        self.keep(f.clone());
        self.persist(&f)?;
        self.emit(json!({"event":"change","fileId":id,"op":"meta","source":"ui","transient":true,"keys":fields.keys().collect::<Vec<_>>(),"patch":null}));
        Ok(Value::Null)
    }
    pub fn undo(&mut self, file_id: Option<&str>, redo: bool) -> Result<Value, String> {
        let mut f = self.get_file(file_id)?;
        let id = string(&f["id"]).to_owned();
        let entry = {
            let h = self.history.entry(id.clone()).or_default();
            if redo { h.future.last() } else { h.past.last() }
                .cloned()
                .ok_or_else(|| format!("Nothing to {}", if redo { "redo" } else { "undo" }))?
        };
        let before = f.clone();
        patch::apply(&mut f, if redo { &entry.1 } else { &entry.0 })?;
        f["revision"] = json!(before["revision"].as_u64().unwrap_or(0) + 1);
        f["updatedAt"] = json!(now());
        repair_meta(&mut f);
        self.keep(f.clone());
        self.persist(&f)?;
        let h = self.history.get_mut(&id).unwrap();
        if redo {
            h.future.pop();
            h.past.push(entry);
        } else {
            h.past.pop();
            h.future.push(entry);
        }
        self.emit(json!({"event":"change","fileId":id,"op":if redo{"redo"}else{"undo"},"source":"ui","patch":patch::diff(&before,&f)}));
        Ok(json!({"revision":f["revision"]}))
    }
    pub fn create_file(
        &mut self,
        name: Option<&str>,
        clone_from: Option<&str>,
    ) -> Result<Value, String> {
        let f = if let Some(id) = clone_from {
            let mut f = self.get_file(Some(id))?;
            f["id"] = sheet_core::new_file("Untitled")["id"].clone();
            f["name"] = json!(name
                .map(str::to_owned)
                .unwrap_or_else(|| format!("{} copy", string(&f["name"]))));
            f["revision"] = json!(0);
            f["working"] = json!([]);
            f["selection"] = json!([]);
            f
        } else {
            sheet_core::new_file(name.filter(|n| !n.is_empty()).unwrap_or("Untitled"))
        };
        let id = string(&f["id"]).to_owned();
        self.keep(f.clone());
        self.persist(&f)?;
        self.focus_tab(&id);
        self.save_index()?;
        self.emit(json!({"event":"change","fileId":id,"op":"create","source":"ui","patch":null}));
        Ok(f)
    }
    pub fn put_file(&mut self, mut file: Value) -> Result<Value, String> {
        validate_file(&file)?;
        repair_meta(&mut file);
        self.persist(&file)?;
        let id = string(&file["id"]).to_owned();
        self.keep(file.clone());
        self.history.remove(&id);
        self.emit(json!({"event":"change","fileId":id,"op":"put","source":"remote","patch":null}));
        Ok(file)
    }
    pub fn apply_remote(&mut self, file_id: &str, patches: &Value) -> Result<Value, String> {
        let mut f = self.get_file(Some(file_id))?;
        let mut patches = patches.clone();
        rewrite_asset_origins(&mut patches, &self.origin);
        if patches.is_array() {
            for p in array(&patches) {
                patch::apply(&mut f, p)?;
            }
        } else {
            patch::apply(&mut f, &patches)?;
        }
        f["revision"] = json!(f["revision"].as_u64().unwrap_or(0) + 1);
        f["updatedAt"] = json!(now());
        repair_meta(&mut f);
        self.persist(&f)?;
        self.keep(f.clone());
        self.emit(json!({"event":"change","fileId":file_id,"op":"patch","source":"remote","patch":if patches.is_array(){Value::Null}else{patches.clone()},"patches":if patches.is_array(){patches}else{json!([patches])}}));
        Ok(f)
    }
    pub fn remove_file(
        &mut self,
        id: &str,
        trash: bool,
        expected_revision: Option<u64>,
    ) -> Result<Value, String> {
        if !valid_id(id) {
            return Err("Invalid file ID".into());
        }
        let f = self.get_file(Some(id))?;
        if expected_revision.is_some_and(|r| f["revision"].as_u64() != Some(r)) {
            return Ok(json!(false));
        }
        let target = self.paths.designs.join(
            self.file_names
                .get(id)
                .cloned()
                .unwrap_or_else(|| disk_name(&f)),
        );
        if trash {
            let dir = self.paths.system.join("trash");
            fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
            fs::rename(
                &target,
                dir.join(format!(
                    "{}-{}",
                    Utc::now().timestamp_millis(),
                    target.file_name().unwrap().to_string_lossy()
                )),
            )
            .map_err(|e| e.to_string())?;
        } else {
            fs::remove_file(&target).map_err(|e| e.to_string())?;
        }
        self.files.remove(id);
        self.lazy.remove(id);
        self.summaries.remove(id);
        self.history.remove(id);
        self.file_names.remove(id);
        self.used.remove(id);
        self.persistence_errors.remove(&format!("file:{id}"));
        self.remove_tab(id);
        self.pinned_file_ids.retain(|x| x != id);
        if self.summaries.is_empty() {
            let f = sheet_core::new_file("Untitled");
            let fid = string(&f["id"]).to_owned();
            self.keep(f.clone());
            self.persist(&f)?;
            self.focus_tab(&fid);
            self.emit(
                json!({"event":"change","fileId":fid,"op":"starter","source":"ui","patch":null}),
            );
        }
        self.save_index()?;
        self.emit(json!({"event":"change","fileId":id,"op":"delete","source":if trash{"remote"}else{"ui"},"patch":null}));
        Ok(Value::Null)
    }
    pub fn delete_file(&mut self, id: &str) -> Result<Value, String> {
        self.remove_file(id, false, None)
    }
    fn focus_tab(&mut self, id: &str) {
        if !self.open_tabs.iter().any(|x| x == id) {
            let at = self
                .active_file_id
                .as_ref()
                .and_then(|active| self.open_tabs.iter().position(|x| x == active))
                .map(|x| x + 1)
                .unwrap_or(self.open_tabs.len());
            self.open_tabs.insert(at, id.into());
        }
        self.active_file_id = Some(id.into());
    }
    fn remove_tab(&mut self, id: &str) {
        if let Some(i) = self.open_tabs.iter().position(|x| x == id) {
            self.open_tabs.remove(i);
            if self.active_file_id.as_deref() == Some(id) {
                self.active_file_id = self
                    .open_tabs
                    .get(i)
                    .or_else(|| i.checked_sub(1).and_then(|j| self.open_tabs.get(j)))
                    .cloned();
            }
        }
    }
    fn index_changed(&mut self) -> Result<Value, String> {
        self.save_index()?;
        self.emit(json!({"event":"files"}));
        Ok(Value::Null)
    }
    pub fn open(&mut self, id: &str) -> Result<Value, String> {
        if !valid_id(id) {
            return Err("Invalid file ID".into());
        }
        self.resolve_id(Some(id))?;
        self.focus_tab(id);
        self.index_changed()
    }
    pub fn close_tab(&mut self, id: Option<&str>) -> Result<Value, String> {
        let id = id
            .map(str::to_owned)
            .or_else(|| self.active_file_id.clone());
        if let Some(id) = id {
            self.remove_tab(&id);
        }
        self.index_changed()
    }
    pub fn show_files(&mut self) -> Result<Value, String> {
        self.active_file_id = None;
        self.index_changed()
    }
    pub fn reorder_tabs(&mut self, ids: &Value) -> Result<Value, String> {
        let ids: Vec<String> = ids
            .as_array()
            .ok_or("Expected every open tab exactly once")?
            .iter()
            .map(|x| {
                x.as_str()
                    .map(str::to_owned)
                    .ok_or("Expected every open tab exactly once")
            })
            .collect::<Result<_, _>>()?;
        let unique: HashSet<_> = ids.iter().collect();
        if ids.len() != self.open_tabs.len()
            || unique.len() != ids.len()
            || ids.iter().any(|id| !self.open_tabs.contains(id))
        {
            return Err("Expected every open tab exactly once".into());
        }
        self.open_tabs = ids;
        self.index_changed()
    }
    pub fn set_pinned(&mut self, id: &str, pinned: &Value) -> Result<Value, String> {
        if !valid_id(id) {
            return Err("Invalid file ID".into());
        }
        self.resolve_id(Some(id))?;
        let pinned = pinned
            .as_bool()
            .ok_or("Expected pinned to be true or false")?;
        if pinned == self.pinned_file_ids.iter().any(|x| x == id) {
            return Ok(Value::Null);
        }
        if pinned {
            self.pinned_file_ids.push(id.into());
        } else {
            self.pinned_file_ids.retain(|x| x != id);
        }
        self.index_changed()
    }
    pub fn open_reference(
        &mut self,
        reference: &str,
        page_id: Option<&str>,
    ) -> Result<Value, String> {
        let target = parse_reference(reference)?;
        let mut f = self.get_file(Some(&target.file_id))?;
        let mut found_page = None;
        for id in &target.node_ids {
            let located=locate(&f,id).ok_or_else(||format!("Linked layer not found: {id}. It may have been deleted. Copy a new link from Sheet."))?;
            let p = string(&located.page["id"]);
            if found_page.as_deref().is_some_and(|prev| prev != p) {
                return Err(
                    "Linked layers are now on different pages. Copy a new link for each page."
                        .into(),
                );
            }
            found_page = Some(p.to_owned());
        }
        let wanted = page_id
            .or(found_page.as_deref())
            .or(target.page_id.as_deref());
        let pg = sheet_core::page(&f, wanted)
            .ok_or_else(|| format!("Page not found: {}", wanted.unwrap_or("null")))?;
        let pid = string(&pg["id"]).to_owned();
        if found_page.as_deref().is_some_and(|p| p != pid) {
            return Err("Linked layers do not belong to the requested page.".into());
        }
        if !target.node_ids.is_empty() || f["activePageId"] != pid {
            f["selection"] = json!(target.node_ids);
        }
        f["activePageId"] = json!(pid);
        self.persist(&f)?;
        self.keep(f);
        self.focus_tab(&target.file_id);
        self.index_changed()?;
        Ok(json!({"fileId":target.file_id,"pageId":pid,"nodeIds":target.node_ids}))
    }
}

fn same_file(a: &Path, b: &Path) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if let (Ok(a), Ok(b)) = (fs::metadata(a), fs::metadata(b)) {
            return a.dev() == b.dev() && a.ino() == b.ino();
        }
    }
    #[cfg(not(unix))]
    {
        if let (Ok(a), Ok(b)) = (fs::canonicalize(a), fs::canonicalize(b)) {
            return a == b;
        }
    }
    false
}
pub fn validate_file(f: &Value) -> Result<(), String> {
    if !f.is_object() || !valid_id(string(&f["id"])) || !f["pages"].is_array() {
        return Err("Invalid Sheet design file".into());
    }
    if f["schema"].as_u64().is_some_and(|v| v > 7) {
        return Err("This file uses a newer Sheet schema".into());
    }
    Ok(())
}
pub fn repair_meta(f: &mut Value) {
    let selection: Vec<_> = array(&f["selection"])
        .iter()
        .filter(|id| sheet_core::find(f, string(id)).is_some())
        .cloned()
        .collect();
    f["selection"] = json!(selection);
    if !array(&f["pages"])
        .iter()
        .any(|p| p["id"] == f["activePageId"])
    {
        f["activePageId"] = f["pages"][0]["id"].clone();
    }
}
fn migrate(f: &mut Value) -> Result<(), String> {
    validate_file(f)?;
    let schema = f["schema"].as_u64().unwrap_or(1);
    if schema < 7 {
        fn visit(n: &mut Value, normalize: bool) {
            if normalize && n["styles"].is_object() {
                n["styles"] = sheet_core::normalize_styles(&n["styles"]);
            }
            if let Some(children) = n["children"].as_array_mut() {
                for c in children {
                    visit(c, normalize);
                }
            }
        }
        for p in f["pages"].as_array_mut().unwrap() {
            if schema <= 5 && ["#1B1A19", "#282828"].contains(&string(&p["background"])) {
                p["background"] = json!("#1E1E1E");
            }
            if let Some(children) = p["children"].as_array_mut() {
                for n in children {
                    visit(n, schema < 2);
                    if schema <= 2 && n["styles"]["overflow"].is_null() {
                        n["styles"]["overflow"] = json!("clip");
                    }
                }
            }
        }
        crate::legacy_svg::migrate(f)?;
        f["schema"] = json!(7);
    }
    for k in ["selection", "working", "tokens", "comments"] {
        if f[k].is_null() {
            f[k] = json!([]);
        }
    }
    Ok(())
}
pub fn rewrite_asset_origins(v: &mut Value, origin: &str) {
    // Compiled once: a document holds tens of thousands of strings.
    static PATTERN: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
    let pattern = PATTERN.get_or_init(|| {
        regex::Regex::new(r"http://(?:127\.0\.0\.1|localhost):\d+/file-assets/").unwrap()
    });
    let replacement = format!("{}/file-assets/", origin.trim_end_matches('/'));
    fn visit(v: &mut Value, pattern: &regex::Regex, replacement: &str) {
        match v {
            Value::String(s) => {
                if s.contains("/file-assets/") {
                    if let std::borrow::Cow::Owned(r) = pattern.replace_all(s, replacement) {
                        *s = r;
                    }
                }
            }
            Value::Array(a) => a.iter_mut().for_each(|v| visit(v, pattern, replacement)),
            Value::Object(o) => o.values_mut().for_each(|v| visit(v, pattern, replacement)),
            _ => {}
        }
    }
    visit(v, pattern, replacement.as_str());
}
pub struct Located<'a> {
    pub node: &'a Value,
    pub parent: &'a Value,
    pub page: &'a Value,
    pub artboard: &'a Value,
}
pub fn locate<'a>(f: &'a Value, id: &str) -> Option<Located<'a>> {
    fn visit<'a>(
        n: &'a Value,
        parent: &'a Value,
        p: &'a Value,
        board: &'a Value,
        id: &str,
    ) -> Option<Located<'a>> {
        if n["id"] == id {
            return Some(Located {
                node: n,
                parent,
                page: p,
                artboard: board,
            });
        }
        array(&n["children"])
            .iter()
            .find_map(|c| visit(c, n, p, board, id))
    }
    for p in array(&f["pages"]) {
        for n in array(&p["children"]) {
            if let Some(found) = visit(n, p, p, n, id) {
                return Some(found);
            }
        }
    }
    None
}
pub fn find<'a>(f: &'a Value, id: &str) -> Result<Located<'a>, String> {
    locate(f, id).ok_or_else(|| {
        format!("Node not found: {id}. Use get_basic_info or get_tree_summary to read current ids.")
    })
}
fn mark_working(f: &mut Value, args: &Value, result: &Value) {
    let mut ids = Vec::new();
    for k in ["targetNodeId", "nodeId"] {
        if let Some(id) = args[k].as_str() {
            ids.push(id.to_owned());
        }
    }
    for id in array(&args["nodeIds"]) {
        ids.push(string(id).into());
    }
    for u in array(&args["updates"]).iter().chain(array(&args["moves"])) {
        if let Some(id) = u["nodeId"].as_str() {
            ids.push(id.into());
        }
        for id in array(&u["nodeIds"]) {
            ids.push(string(id).into());
        }
    }
    if let Some(id) = result["id"].as_str() {
        ids.push(id.into());
    }
    let mut working = array(&f["working"]).to_vec();
    for id in ids {
        if let Some(found) = locate(f, &id) {
            let b = found.artboard["id"].clone();
            if !working.contains(&b) {
                working.push(b);
            }
        }
    }
    f["working"] = json!(working);
}
pub struct Reference {
    pub file_id: String,
    pub page_id: Option<String>,
    pub node_ids: Vec<String>,
}
pub fn parse_reference(reference: &str) -> Result<Reference, String> {
    let reference = reference.trim();
    if reference.is_empty() {
        return Err("Expected a Sheet file ID or link.".into());
    }
    if valid_id(reference) {
        return Ok(Reference {
            file_id: reference.into(),
            page_id: None,
            node_ids: vec![],
        });
    }
    let url = url::Url::parse(reference)
        .map_err(|_| "Invalid Sheet link. Copy the link from a board or layer.")?;
    if !["http", "https"].contains(&url.scheme()) {
        return Err("Expected an HTTP or HTTPS Sheet link.".into());
    }
    let query: Vec<_> = url.query_pairs().collect();
    let files: Vec<_> = query.iter().filter(|(k, _)| k == "file").collect();
    let path: Vec<_> = url.path().trim_matches('/').split('/').collect();
    let legacy = path.first() == Some(&"file") && (2..=3).contains(&path.len());
    let file = files.first().map(|(_, v)| v.to_string()).or_else(|| {
        if legacy {
            Some(
                percent_encoding::percent_decode_str(path[1])
                    .decode_utf8_lossy()
                    .into_owned(),
            )
        } else {
            None
        }
    });
    if file.as_ref().is_none_or(|s| s.is_empty()) || files.len() > 1 {
        return Err("Sheet link must identify exactly one file.".into());
    }
    let page_id = query
        .iter()
        .find(|(k, _)| k == "page")
        .map(|(_, v)| v.to_string())
        .or_else(|| {
            if legacy && path.len() == 3 {
                Some(
                    percent_encoding::percent_decode_str(path[2])
                        .decode_utf8_lossy()
                        .into_owned(),
                )
            } else {
                None
            }
        });
    let mut node_ids = Vec::new();
    for (_, v) in query.iter().filter(|(k, _)| k == "node") {
        if v.is_empty() {
            return Err("Sheet link contains an empty layer ID.".into());
        }
        if !node_ids.contains(&v.to_string()) {
            node_ids.push(v.to_string());
        }
    }
    Ok(Reference {
        file_id: file.unwrap(),
        page_id,
        node_ids,
    })
}

// The core deliberately has no process-global identity. Namespace newly issued
// IDs at the workspace boundary so concurrent team clients cannot collide.
fn assign_site_ids(before: &Value, after: &mut Value, result: &mut Value, site: &str) {
    if site == "0" || !valid_id(site) {
        return;
    }
    let old: HashSet<String> = sheet_core::walk(before)
        .into_iter()
        .chain(array(&before["pages"]))
        .map(|n| string(&n["id"]).to_owned())
        .collect();
    let mut remap = HashMap::new();
    let used: HashSet<_> = sheet_core::walk(after)
        .into_iter()
        .chain(array(&after["pages"]))
        .map(|n| string(&n["id"]).to_owned())
        .collect();
    for id in &used {
        if !old.contains(id) {
            if let Some(stem) = id.strip_suffix("-0") {
                let candidate = format!("{stem}-{site}");
                remap.insert(
                    id.clone(),
                    if used.contains(&candidate) {
                        uuid::Uuid::new_v4().simple().to_string().to_uppercase()
                    } else {
                        candidate
                    },
                );
            }
        }
    }
    fn rewrite(value: &mut Value, map: &HashMap<String, String>, identity: bool) {
        match value {
            Value::String(s) => {
                if let Some(new) = map.get(s).filter(|_| identity) {
                    *s = new.clone();
                }
            }
            Value::Array(a) => {
                for v in a {
                    rewrite(v, map, identity)
                }
            }
            Value::Object(o) => {
                let keys: Vec<_> = o.keys().cloned().collect();
                for k in keys {
                    if [
                        "name",
                        "text",
                        "html",
                        "styles",
                        "svg",
                        "attrs",
                        "content",
                        "tokens",
                        "description",
                    ]
                    .contains(&k.as_str())
                    {
                        continue;
                    }
                    let mut v = o.remove(&k).unwrap();
                    let lower = k.to_ascii_lowercase();
                    rewrite(
                        &mut v,
                        map,
                        identity
                            || lower.ends_with("id")
                            || lower.ends_with("ids")
                            || ["selection", "working", "descendantIdMap"].contains(&k.as_str()),
                    );
                    o.insert(map.get(&k).unwrap_or(&k).clone(), v);
                }
            }
            _ => {}
        }
    }
    rewrite(after, &remap, false);
    rewrite(result, &remap, false);
}
