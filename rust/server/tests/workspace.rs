use serde_json::{json, Value};
use sheet_server::{
    assets::Assets,
    mcp, patch,
    workspace::{parse_reference, Workspace},
};
use std::fs;

fn workspace() -> (tempfile::TempDir, Workspace) {
    let dir = tempfile::tempdir().unwrap();
    let ws = Workspace::new(dir.path().into(), "http://127.0.0.1:4317".into()).unwrap();
    (dir, ws)
}
fn board(ws: &mut Workspace) -> String {
    ws.apply(
        None,
        "create_artboard",
        &json!({"name":"Screen","styles":{"width":"300px","height":"200px"}}),
        "ui",
    )
    .unwrap()["id"]
        .as_str()
        .unwrap()
        .into()
}
#[test]
fn failed_bulk_is_atomic_and_undo_preserves_selection_and_revision() {
    let (_dir, mut ws) = workspace();
    let id = board(&mut ws);
    let before = ws.get_file(None).unwrap();
    assert!(ws
        .apply(
            None,
            "rename_nodes",
            &json!({"updates":[{"nodeId":id,"name":"Changed"},{"nodeId":"missing","name":"No"}]}),
            "agent"
        )
        .is_err());
    assert_eq!(ws.get_file(None).unwrap(), before);
    ws.apply(
        None,
        "rename_nodes",
        &json!({"updates":[{"nodeId":id,"name":"Changed"}]}),
        "agent",
    )
    .unwrap();
    ws.set_meta(None, &json!({"selection":[id]})).unwrap();
    assert_eq!(ws.undo(None, false).unwrap()["revision"], 3);
    let f = ws.get_file(None).unwrap();
    assert_eq!(f["selection"], json!([id]));
    assert_eq!(sheet_core::find(&f, &id).unwrap()["name"], "Screen");
    assert_eq!(ws.undo(None, true).unwrap()["revision"], 4);
    assert_eq!(
        sheet_core::find(&ws.get_file(None).unwrap(), &id).unwrap()["name"],
        "Changed"
    );
}
#[test]
fn tabs_pins_and_schema7_persist_across_restart() {
    let (dir, mut ws) = workspace();
    let a = ws.active_file_id.clone().unwrap();
    let b = ws.create_file(Some("Second"), None).unwrap()["id"]
        .as_str()
        .unwrap()
        .to_owned();
    ws.open(&a).unwrap();
    let c = ws.create_file(Some("Third"), None).unwrap()["id"]
        .as_str()
        .unwrap()
        .to_owned();
    assert_eq!(ws.open_tabs, vec![a.clone(), c.clone(), b.clone()]);
    assert!(ws.reorder_tabs(&json!([a, a, b])).is_err());
    ws.set_pinned(&c, &json!(true)).unwrap();
    ws.set_pinned(&a, &json!(true)).unwrap();
    ws.set_pinned(&c, &json!(true)).unwrap();
    ws.reorder_tabs(&json!([b, c, a])).unwrap();
    ws.close_tab(Some(&c)).unwrap();
    ws.show_files().unwrap();
    ws.flush().unwrap();
    drop(ws);
    let mut ws = Workspace::new(dir.path().into(), "http://127.0.0.1:9999".into()).unwrap();
    assert_eq!(ws.active_file_id, None);
    assert_eq!(ws.open_tabs, vec![b, a.clone()]);
    assert_eq!(ws.pinned_file_ids, vec![c.clone(), a]);
    ws.delete_file(&c).unwrap();
    assert_eq!(ws.pinned_file_ids.len(), 1);
    assert_eq!(ws.get_file(None).unwrap()["schema"], 7);
}
#[test]
fn reference_validation_does_not_change_active_file_on_error() {
    let (_dir, mut ws) = workspace();
    let id = board(&mut ws);
    let file = ws.get_file(None).unwrap();
    let fid = file["id"].as_str().unwrap();
    let other = ws.create_file(Some("Other"), None).unwrap();
    let link = format!("https://example.com/?file={fid}&node={id}");
    let opened = ws.open_reference(&link, None).unwrap();
    assert_eq!(opened["nodeIds"], json!([id]));
    ws.open(other["id"].as_str().unwrap()).unwrap();
    assert!(ws
        .open_reference(&format!("{link}&node=missing"), None)
        .is_err());
    assert_eq!(ws.active_file_id.as_deref(), other["id"].as_str());
    for bad in [
        "",
        "javascript:alert(1)",
        "https://x/?file=a&file=b",
        "https://x/?file=a&node=",
    ] {
        assert!(parse_reference(bad).is_err(), "{bad}");
    }
}
#[test]
fn failed_save_keeps_document_and_blocks_flush_until_recovered() {
    let (_dir, mut ws) = workspace();
    let file = ws.get_file(None).unwrap();
    let designs = ws.paths.designs.clone();
    let parked = designs.with_extension("parked");
    fs::rename(&designs, &parked).unwrap();
    fs::write(&designs, b"not a directory").unwrap();
    assert!(ws
        .apply(None, "rename_file", &json!({"name":"Pending"}), "ui")
        .is_err());
    assert_eq!(ws.get_file(None).unwrap()["name"], "Pending");
    assert!(ws.flush().is_err());
    fs::remove_file(&designs).unwrap();
    fs::rename(parked, &designs).unwrap();
    ws.apply(None, "rename_file", &json!({"name":"Recovered"}), "ui")
        .unwrap();
    ws.flush().unwrap();
    let saved: Value = serde_json::from_slice(
        &fs::read(designs.join(format!("Recovered ({}).json", file["id"].as_str().unwrap())))
            .unwrap(),
    )
    .unwrap();
    assert_eq!(saved["name"], "Recovered");
}
#[test]
fn undo_preserves_unrelated_remote_nodes() {
    let (_dir, mut ws) = workspace();
    let id = board(&mut ws);
    ws.apply(
        None,
        "rename_nodes",
        &json!({"updates":[{"nodeId":id,"name":"Local"}]}),
        "ui",
    )
    .unwrap();
    let f = ws.get_file(None).unwrap();
    let mut remote = f.clone();
    sheet_core::apply(
        &mut remote,
        "create_artboard",
        &json!({"name":"Remote","styles":{"width":"10px","height":"10px"}}),
    )
    .unwrap();
    let p = patch::diff(&f, &remote);
    ws.apply_remote(f["id"].as_str().unwrap(), &p).unwrap();
    ws.undo(None, false).unwrap();
    let after = ws.get_file(None).unwrap();
    assert_eq!(after["pages"][0]["children"].as_array().unwrap().len(), 2);
    assert_eq!(sheet_core::find(&after, &id).unwrap()["name"], "Screen");
}
#[test]
fn schema_validation_covers_unions_nested_properties_and_limits() {
    let defs = mcp::definitions();
    assert_eq!(defs.len(), 35);
    for (name, args) in [
        (
            "create_artboard",
            json!({"fileId":"x","name":"a","styles":{"width":"1px"}}),
        ),
        ("list_files", json!({"limit":201})),
        (
            "move_nodes",
            json!({"fileId":"x","moves":[{"nodeId":"a","before":"b","after":"c"}]}),
        ),
        (
            "create_tokens",
            json!({"fileId":"x","tokens":[{"type":"color","name":"bad","value":"red"}]}),
        ),
    ] {
        let schema = &defs.iter().find(|t| t["name"] == name).unwrap()["inputSchema"];
        assert!(mcp::validate(schema, &args, "arguments").is_err(), "{name}");
    }
}
#[tokio::test]
async fn uploaded_data_is_content_addressed_and_cannot_escape_assets() {
    let (dir, mut ws) = workspace();
    let assets = Assets::new(ws.paths.assets.clone(), ws.origin.clone()).unwrap();
    let file = ws.get_file(None).unwrap();
    let id = file["id"].as_str().unwrap();
    let input = "<img src=\"data:image/png;base64,aGVsbG8=\">";
    let (html, _) = assets.externalize(id, input).await.unwrap();
    assert!(!html.contains("base64"));
    let url = assets.save(id, b"hello", "image/png").unwrap();
    assert!(html.contains(&url));
    let name = url.rsplit('/').next().unwrap();
    assert_eq!(assets.read(id, name).unwrap().unwrap().0, b"hello");
    assert!(assets.save("../escape", b"x", "image/png").is_err());
    assert!(assets.read(id, "../../token").unwrap().is_none());
    assert!(!dir.path().join("escape").exists());
}
#[test]
fn namespaced_ids_do_not_collide_between_team_sites() {
    let (_dir, mut ws) = workspace();
    ws.site = "a".into();
    let id = board(&mut ws);
    assert!(id.ends_with("-a"));
    let f = ws.get_file(None).unwrap();
    assert!(sheet_core::find(&f, &id).is_some());
}
#[test]
fn editors_holding_a_recent_revision_receive_only_the_edits_since() {
    let (_dir, mut ws) = workspace();
    let id = board(&mut ws);
    let full = ws.snapshot().unwrap();
    let file_id = full["file"]["id"].as_str().unwrap().to_owned();
    let held = vec![(file_id.clone(), full["file"]["revision"].as_u64().unwrap())];

    let echo = ws.snapshot_for(&held).unwrap();
    assert!(echo.get("file").is_none(), "an up-to-date editor gets no document");
    assert_eq!(echo["delta"]["entries"], json!([]));
    assert_eq!(echo["delta"]["meta"]["activePageId"], full["file"]["activePageId"]);

    ws.apply(None, "rename_nodes", &json!({"updates":[{"nodeId":id,"name":"One"}]}), "ui").unwrap();
    ws.undo(None, false).unwrap();
    ws.apply_remote(&file_id, &json!([])).unwrap();
    let delta = ws.snapshot_for(&held).unwrap();
    assert!(delta.get("file").is_none());
    let entries = delta["delta"]["entries"].as_array().unwrap();
    assert_eq!(entries.len(), 3);
    // Replaying the entries on the held copy reproduces the server's document.
    let mut copy = full["file"].clone();
    for e in entries {
        for p in e["patches"].as_array().unwrap() {
            patch::apply(&mut copy, p).unwrap();
        }
    }
    let current = ws.get_file(None).unwrap();
    assert_eq!(patch::diff(&copy, &current), patch::diff(&current, &current));
    assert_eq!(delta["delta"]["revision"], current["revision"]);

    // A revision the journal cannot bridge, or another file, gets the whole document.
    assert!(ws.snapshot_for(&[(file_id.clone(), 999)]).unwrap()["file"].is_object());
    assert!(ws.snapshot_for(&[("other".into(), 1)]).unwrap()["file"].is_object());
    ws.put_file(current.clone()).unwrap();
    assert!(ws.snapshot_for(&held).unwrap()["file"].is_object(), "a replaced file resets the journal");
}
#[test]
fn selection_changes_save_lazily_and_flush_before_stopping() {
    let (dir, mut ws) = workspace();
    let id = board(&mut ws);
    let file_id = ws.get_file(None).unwrap()["id"].as_str().unwrap().to_owned();
    let on_disk = || -> Value {
        let path = fs::read_dir(dir.path().join("Designs")).unwrap().next().unwrap().unwrap().path();
        serde_json::from_slice(&fs::read(path).unwrap()).unwrap()
    };
    let revision = ws.get_file(None).unwrap()["revision"].clone();
    ws.set_meta(None, &json!({"selection":[id, "missing"]})).unwrap();
    assert_eq!(ws.get_file(None).unwrap()["selection"], json!([id]), "unknown ids are dropped");
    assert_eq!(ws.get_file(None).unwrap()["revision"], revision, "selection is not an edit");
    assert_eq!(on_disk()["selection"], json!([]), "not written on every click");
    ws.trim(std::time::Duration::ZERO);
    ws.close_tab(Some(&file_id)).ok();
    ws.trim(std::time::Duration::ZERO);
    assert_eq!(ws.get_file(Some(&file_id)).unwrap()["selection"], json!([id]), "unsaved state is never evicted");
    ws.flush().unwrap();
    assert_eq!(on_disk()["selection"], json!([id]));
}
