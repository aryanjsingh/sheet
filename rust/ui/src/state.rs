use serde_json::{json, Value};
use std::{cell::RefCell, rc::Rc};

#[derive(Clone, Default)]
pub struct State {
    /// Shared so renders and handlers can hold the document without copying it.
    pub file: Rc<Value>,
    pub files: Vec<Value>,
    pub selection: Vec<String>,
    pub tool: String,
    pub token: String,
    pub origin: String,
    pub root: String,
    pub active_file_id: Option<String>,
    pub open_tabs: Vec<String>,
    pub pinned_file_ids: Vec<String>,
    pub history: Value,
    pub team: Value,
    pub activity: Vec<Value>,
    pub connected: bool,
    /// A delta could not be applied (a missed edit, or another file): reload the whole state.
    pub stale: bool,
}
thread_local! { static STATE: RefCell<State> = RefCell::new(State { tool: "select".into(), team: json!({"status":"off","peers":[],"pending":0}), ..State::default() }); }
pub fn read<R>(f: impl FnOnce(&State) -> R) -> R {
    STATE.with(|s| f(&s.borrow()))
}
pub fn update<R>(f: impl FnOnce(&mut State) -> R) -> R {
    STATE.with(|s| f(&mut s.borrow_mut()))
}
pub fn string(v: &Value) -> String {
    v.as_str().unwrap_or_default().to_string()
}
pub fn strings(v: &Value) -> Vec<String> {
    v.as_array()
        .map(|a| {
            a.iter()
                .filter_map(Value::as_str)
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default()
}
pub fn array(v: &Value) -> Vec<Value> {
    v.as_array().cloned().unwrap_or_default()
}
/// `array` without the copy, for reading large parts of the document.
pub fn items(v: &Value) -> &[Value] {
    v.as_array().map(Vec::as_slice).unwrap_or(&[])
}
pub fn find<'a>(tree: &'a Value, id: &str) -> Option<&'a Value> {
    if tree["id"].as_str() == Some(id) {
        return Some(tree);
    }
    for key in ["pages", "children"] {
        if let Some(a) = tree[key].as_array() {
            for n in a {
                if let Some(n) = find(n, id) {
                    return Some(n);
                }
            }
        }
    }
    None
}
pub fn find_parent<'a>(tree: &'a Value, id: &str) -> Option<&'a Value> {
    for key in ["pages", "children"] {
        if let Some(a) = tree[key].as_array() {
            for n in a {
                if n["id"].as_str() == Some(id) {
                    return Some(tree);
                }
                if let Some(p) = find_parent(n, id) {
                    return Some(p);
                }
            }
        }
    }
    None
}
pub fn node(id: &str) -> Option<Value> {
    read(|s| find(&s.file, id).cloned())
}
pub fn parent(id: &str) -> Option<Value> {
    read(|s| find_parent(&s.file, id).cloned())
}
/// The active page, read through the shared document rather than copied: on a large file
/// the page is most of the document, and renders look it up many times.
pub struct Page {
    file: Rc<Value>,
    index: Option<usize>,
}
impl std::ops::Deref for Page {
    type Target = Value;
    fn deref(&self) -> &Value {
        static EMPTY: std::sync::OnceLock<Value> = std::sync::OnceLock::new();
        match self.index {
            Some(i) => &self.file["pages"][i],
            None => EMPTY.get_or_init(|| json!({"children":[]})),
        }
    }
}
pub fn page() -> Page {
    read(|s| {
        let pages = s.file["pages"].as_array();
        let index = pages.and_then(|p| {
            p.iter()
                .position(|p| p["id"] == s.file["activePageId"])
                .or_else(|| (!p.is_empty()).then_some(0))
        });
        Page {
            file: s.file.clone(),
            index,
        }
    })
}

impl State {
    /// The (fileId, revision) this editor holds, so the server can send only later edits.
    pub fn known(&self) -> Option<(String, u64)> {
        Some((
            self.file["id"].as_str()?.to_owned(),
            self.file["revision"].as_u64()?,
        ))
    }
    /// Applies the edits since the revision this editor holds. None means they do not
    /// follow on from it and the whole file must be reloaded; Some(changed) otherwise.
    fn apply_delta(&mut self, delta: &Value) -> Option<bool> {
        if self.file["id"].as_str() != Some(delta["fileId"].as_str()?) {
            return None;
        }
        let current = self.file["revision"].as_u64()?;
        let revision = delta["revision"].as_u64()?;
        if revision < current {
            return Some(false); // an earlier answer; this copy is already ahead
        }
        let next: Vec<&Value> = delta["entries"]
            .as_array()?
            .iter()
            .filter(|e| e["revision"].as_u64().unwrap_or(0) > current)
            .collect();
        let follows = match next.first() {
            Some(e) => e["revision"].as_u64() == Some(current + 1),
            None => revision == current,
        };
        if !follows {
            return None;
        }
        for entry in &next {
            for p in entry["patches"].as_array()? {
                sheet_core::patch::apply(Rc::make_mut(&mut self.file), p).ok()?;
            }
        }
        let mut changed = !next.is_empty();
        for (k, v) in delta["meta"].as_object()? {
            if self.file.get(k) != Some(v) {
                Rc::make_mut(&mut self.file)[k] = v.clone();
                changed = true;
            }
        }
        Rc::make_mut(&mut self.file)["revision"] = json!(revision);
        Some(changed)
    }
    /// Returns whether anything visible changed.
    pub fn apply(&mut self, snapshot: &Value) -> bool {
        if snapshot["file"].is_null()
            && snapshot.get("delta").is_none()
            && !snapshot["activeFileId"].is_null()
        {
            return false;
        }
        let old_id = self.file["id"].clone();
        let old_page = self.file["activePageId"].clone();
        if snapshot.get("token").is_some() {
            self.token = string(&snapshot["token"]);
        }
        if snapshot.get("origin").is_some() {
            self.origin = string(&snapshot["origin"]);
        }
        if snapshot.get("root").is_some() {
            self.root = string(&snapshot["root"]);
        }
        let mut changed = true;
        if let Some(delta) = snapshot.get("delta") {
            match self.apply_delta(delta) {
                Some(c) => changed = c,
                None => {
                    self.stale = true;
                    return false;
                }
            }
        } else if let Some(file) = snapshot.get("file") {
            // A delayed snapshot of the same file must never roll back a newer revision.
            if old_id == file["id"]
                && file["revision"].as_u64().unwrap_or(0)
                    < self.file["revision"].as_u64().unwrap_or(0)
            {
                return false;
            }
            self.file = Rc::new(file.clone());
        }
        let files = array(&snapshot["files"]);
        let open_tabs = strings(&snapshot["openTabs"]);
        let pinned = strings(&snapshot["pinnedFileIds"]);
        let active = snapshot["activeFileId"].as_str().map(str::to_string);
        let activity = array(&snapshot["activity"]);
        changed |= files != self.files
            || open_tabs != self.open_tabs
            || pinned != self.pinned_file_ids
            || active != self.active_file_id
            || snapshot["history"] != self.history
            || activity != self.activity;
        self.files = files;
        self.open_tabs = open_tabs;
        self.pinned_file_ids = pinned;
        self.active_file_id = active;
        self.history = snapshot["history"].clone();
        self.activity = activity;
        if let Some(team) = snapshot.get("team") {
            changed |= *team != self.team;
            self.team = team.clone();
        }
        if old_id != self.file["id"] || old_page != self.file["activePageId"] {
            self.selection = strings(&self.file["selection"]);
            changed = true;
        }
        let selected = self.selection.len();
        self.selection.retain(|id| find(&self.file, id).is_some());
        self.stale = false;
        changed || selected != self.selection.len()
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn stale_snapshot_does_not_revert_document() {
        let mut s = State::default();
        assert!(s.apply(&json!({"file":{"id":"a","revision":3},"activeFileId":"a"})));
        assert!(!s.apply(&json!({"file":{"id":"a","revision":2},"activeFileId":"a"})));
        assert_eq!(s.file["revision"], 3);
    }
    #[test]
    fn deltas_apply_in_order_skip_echoes_and_flag_gaps() {
        let mut s = State::default();
        let page = json!({"id":"p","name":"Page","children":[{"id":"b","type":"artboard","name":"Old","styles":{},"children":[]}]});
        let snap = json!({"file":{"id":"a","revision":1,"activePageId":"p","pages":[page]},"activeFileId":"a"});
        assert!(s.apply(&snap));
        let rest = json!({"activeFileId":"a"});
        let echo = json!({"activeFileId":"a","delta":{"fileId":"a","revision":1,"entries":[],"meta":{"activePageId":"p"}}});
        assert!(!s.apply(&echo), "an edit this editor already has must not re-render");
        let mut after = (*s.file).clone();
        after["pages"][0]["children"][0]["name"] = json!("New");
        let renamed = sheet_core::patch::diff(&s.file, &after);
        let mut delta = rest.clone();
        delta["delta"] = json!({"fileId":"a","revision":2,"entries":[{"revision":2,"patches":[renamed]}],"meta":{}});
        assert!(s.apply(&delta));
        assert_eq!(find(&s.file, "b").unwrap()["name"], "New");
        assert_eq!(s.file["revision"], 2);
        assert!(!s.apply(&delta), "a repeated delta is already applied");
        let mut gap = rest.clone();
        gap["delta"] = json!({"fileId":"a","revision":5,"entries":[{"revision":5,"patches":[]}],"meta":{}});
        assert!(!s.apply(&gap));
        assert!(s.stale);
        assert_eq!(s.file["revision"], 2);
        assert!(s.apply(&json!({"file":{"id":"a","revision":5,"pages":[]},"activeFileId":"a"})));
        assert!(!s.stale);
    }
    #[test]
    fn dashboard_without_file_is_valid() {
        let mut s = State::default();
        assert!(s.apply(&json!({"file":null,"activeFileId":null,"files":[]})));
        assert!(s.active_file_id.is_none());
    }
    #[test]
    fn removes_deleted_selection_and_preserves_user_selection_on_remote_edits() {
        let mut s = State::default();
        let snap = json!({"file":{"id":"a","revision":1,"pages":[{"id":"p","children":[{"id":"n"}]}]},"activeFileId":"a"});
        s.apply(&snap);
        s.selection = vec!["n".into(), "removed".into()];
        s.apply(&snap);
        assert_eq!(s.selection, vec!["n"]);
    }
    #[test]
    fn finds_nested_parent_without_losing_unknown_schema_fields() {
        let f = json!({"pages":[{"id":"p","children":[{"id":"b","children":[{"id":"n","custom":true}]}]}]});
        assert_eq!(find_parent(&f, "n").unwrap()["id"], "b");
        assert_eq!(find(&f, "n").unwrap()["custom"], true);
    }
}
