//! Public-API regressions derived from test/{core,patch,render-security}.test.mjs.
use serde_json::{json, Value};
use sheet_core::render::{render_document, render_node, token_css};
use sheet_core::{apply, find, import_html, new_file, page, summary, walk};

fn layer(id: &str, kind: &str, children: Vec<Value>) -> Value {
    json!({"id": id, "type": kind, "name": id, "styles": {}, "children": children})
}

fn fixture() -> Value {
    let mut file = new_file("Compatibility");
    let mut a = layer("a", "text", vec![]);
    a["text"] = json!("A & B <literal>");
    file["pages"][0]["children"] = json!([layer(
        "board",
        "artboard",
        vec![
            layer(
                "left",
                "frame",
                vec![
                    a,
                    layer("b", "rectangle", vec![]),
                    layer("c", "rectangle", vec![])
                ]
            ),
            layer("right", "frame", vec![layer("d", "rectangle", vec![])])
        ]
    )]);
    file["revision"] = json!(41);
    file["updatedAt"] = json!("2024-01-02T03:04:05.000Z");
    file
}

fn ids(file: &Value, parent: &str) -> Vec<String> {
    find(file, parent).unwrap()["children"]
        .as_array()
        .unwrap()
        .iter()
        .map(|n| n["id"].as_str().unwrap().to_owned())
        .collect()
}

fn rejects_unchanged(file: &mut Value, op: &str, args: Value) {
    let before = serde_json::to_vec(file).unwrap();
    assert!(
        apply(file, op, &args).is_err(),
        "{op} unexpectedly succeeded"
    );
    assert_eq!(
        serde_json::to_vec(file).unwrap(),
        before,
        "{op} partially mutated the file"
    );
}

#[test]
fn schema7_json_reload_preserves_extension_fields_and_service_metadata() {
    let mut original = fixture();
    original["vendorExtension"] = json!({"version": 3, "opaque": [null, "λ", {"n": 7}]});
    original["pages"][0]["children"][0]["exports"] = json!([{"format": "png", "scale": "2x"}]);
    original["pages"][0]["children"][0]["extension"] = json!({"keep": true});
    let mut loaded: Value =
        serde_json::from_slice(&serde_json::to_vec(&original).unwrap()).unwrap();
    apply(&mut loaded, "rename_file", &json!({"name": "Reloaded"})).unwrap();
    let mut expected = original.clone();
    expected["name"] = json!("Reloaded");
    assert_eq!(
        loaded, expected,
        "document mutations must preserve unknown fields and server metadata"
    );
    assert_eq!(loaded["schema"], 7);
    assert_eq!(summary(&loaded)["revision"], 41);
    assert_eq!(page(&loaded, None).unwrap()["id"], loaded["activePageId"]);
    assert_eq!(find(&loaded, "a").unwrap()["text"], "A & B <literal>");
}

#[test]
fn import_tree_allocates_fresh_ids_and_survives_json_reload() {
    let mut file = fixture();
    // Old files may have nextId behind an existing legacy ID.
    file["pages"][0]["children"]
        .as_array_mut()
        .unwrap()
        .push(layer("1-0", "artboard", vec![]));
    file["nextId"] = json!(1);
    let tree = json!({"artboards": [{"id": "board", "type": "frame", "name": "Imported", "styles": {"width": "300px", "height": "200px"}, "children": [
        {"id": "a", "type": "text", "name": "Greeting", "text": "こんにちは & <world>", "styles": {}, "children": []}
    ]}]});
    let result = apply(&mut file, "import_tree", &tree).unwrap();
    let imported_id = result["artboardIds"][0].as_str().unwrap();
    let imported = find(&file, imported_id).unwrap();
    assert_eq!(imported["type"], "artboard");
    assert_eq!(imported["children"][0]["text"], "こんにちは & <world>");
    assert_ne!(imported["children"][0]["id"], "a");
    let all_ids: Vec<_> = walk(&file)
        .iter()
        .map(|n| n["id"].as_str().unwrap())
        .collect();
    assert_eq!(
        all_ids
            .iter()
            .collect::<std::collections::HashSet<_>>()
            .len(),
        all_ids.len()
    );
    let reload: Value = serde_json::from_slice(&serde_json::to_vec(&file).unwrap()).unwrap();
    assert_eq!(find(&reload, imported_id), Some(imported));
    assert_eq!(reload["revision"], 41);
}

#[test]
fn late_bulk_errors_roll_back_changes_and_id_allocation() {
    let mut file = fixture();
    for (op, args) in [
        (
            "update_styles",
            json!({"updates": [{"nodeIds": ["a"], "styles": {"color": "red"}}, {"nodeIds": ["missing"], "styles": {"color": "blue"}}]}),
        ),
        (
            "duplicate_nodes",
            json!({"nodes": [{"id": "left"}, {"id": "missing"}]}),
        ),
        (
            "move_nodes",
            json!({"moves": [{"nodeId": "a", "parentId": "right"}, {"nodeId": "board", "parentId": "right"}]}),
        ),
        (
            "import_tree",
            json!({"artboards": [{"type": "frame", "name": "Valid", "children": []}, {"type": "invalid", "name": "Invalid"}]}),
        ),
        (
            "create_tokens",
            json!({"tokens": [{"name": "--valid", "value": "red"}, {"name": "not-a-token", "value": "blue"}]}),
        ),
    ] {
        rejects_unchanged(&mut file, op, args);
    }
}

#[test]
fn multi_node_moves_recompute_paths_and_keep_sibling_order() {
    let mut file = fixture();
    apply(
        &mut file,
        "move_nodes",
        &json!({"moves": [
            {"nodeId": "a", "before": "d"}, {"nodeId": "b", "before": "d"}
        ]}),
    )
    .unwrap();
    assert_eq!(ids(&file, "left"), ["c"]);
    assert_eq!(ids(&file, "right"), ["a", "b", "d"]);
    apply(
        &mut file,
        "move_nodes",
        &json!({"moves": [
            {"nodeId": "d", "before": "a"}, {"nodeId": "a", "after": "b"}
        ]}),
    )
    .unwrap();
    assert_eq!(ids(&file, "right"), ["d", "b", "a"]);
    let moved = apply(
        &mut file,
        "move_nodes",
        &json!({"moves": [
            {"nodeId": "d", "parentId": "right", "index": 2}
        ]}),
    )
    .unwrap();
    assert_eq!(ids(&file, "right"), ["b", "a", "d"]);
    assert_eq!(
        moved["moves"][0]["index"], 2,
        "the tool schema specifies the final index"
    );
    // Moving an earlier ancestor changes the destination's original index.
    apply(
        &mut file,
        "move_nodes",
        &json!({"moves": [{"nodeId": "left", "parentId": "right"}]}),
    )
    .unwrap();
    assert_eq!(ids(&file, "board"), ["right"]);
    assert_eq!(ids(&file, "right"), ["b", "a", "d", "left"]);
    assert!(find(&file, "c").is_some());
}

#[test]
fn root_move_uses_source_page_even_when_another_page_is_active() {
    let mut file = fixture();
    file["pages"].as_array_mut().unwrap().push(json!({
        "id": "p-other", "name": "Other", "background": "#FFFFFF", "children": []
    }));
    file["activePageId"] = json!("p-other");
    let source_page = file["pages"][0]["id"].as_str().unwrap().to_owned();
    apply(
        &mut file,
        "move_nodes",
        &json!({"moves": [{"nodeId": "left", "parentId": "root"}]}),
    )
    .unwrap();
    assert!(page(&file, Some(&source_page)).unwrap()["children"]
        .as_array()
        .unwrap()
        .iter()
        .any(|n| n["id"] == "left"));
    assert!(page(&file, Some("p-other")).unwrap()["children"]
        .as_array()
        .unwrap()
        .is_empty());
}

#[test]
fn self_sibling_moves_are_rejected_without_mutation() {
    let mut file = fixture();
    rejects_unchanged(
        &mut file,
        "move_nodes",
        json!({"moves": [{"nodeId": "a", "before": "a"}]}),
    );
    rejects_unchanged(
        &mut file,
        "move_nodes",
        json!({"moves": [{"nodeId": "a", "after": "a"}]}),
    );
}

#[test]
fn multi_delete_handles_overlapping_subtrees_and_duplicate_ids() {
    let mut file = fixture();
    apply(
        &mut file,
        "delete_nodes",
        &json!({"nodeIds": ["left", "a", "d", "left"]}),
    )
    .unwrap();
    for id in ["left", "a", "b", "c", "d"] {
        assert!(find(&file, id).is_none(), "{id} survived deletion");
    }
    assert_eq!(ids(&file, "board"), ["right"]);
    assert!(ids(&file, "right").is_empty());
    rejects_unchanged(&mut file, "delete_nodes", json!({"nodeIds": ["missing"]}));
}

#[test]
fn token_rename_updates_exact_references_and_rejects_collisions_atomically() {
    let mut file = fixture();
    apply(
        &mut file,
        "create_tokens",
        &json!({"tokens": [
            {"name": "--ink", "type": "color", "value": "#123456"},
            {"name": "--ink-muted", "value": "var(--ink, #000)"}
        ]}),
    )
    .unwrap();
    apply(&mut file, "update_styles", &json!({"updates": [{"nodeIds": ["a"], "styles": {"color": "var(--ink)", "borderColor": "var(--ink-muted)"}}]})).unwrap();
    apply(
        &mut file,
        "set_tokens",
        &json!({"tokens": [{"name": "--ink", "newName": "--text"}]}),
    )
    .unwrap();
    let styles = &find(&file, "a").unwrap()["styles"];
    assert_eq!(styles["color"], "var(--text)");
    assert_eq!(styles["borderColor"], "var(--ink-muted)");
    assert_eq!(file["tokens"][1]["value"], "var(--text, #000)");
    rejects_unchanged(
        &mut file,
        "set_tokens",
        json!({"tokens": [{"name": "--text", "newName": "--ink-muted"}]}),
    );
}

#[test]
fn comment_thread_roundtrip_preserves_author_text_and_status() {
    let mut file = fixture();
    let boards = file["pages"][0]["children"].take();
    file["pages"][0]["children"] = json!([]);
    file["pages"].as_array_mut().unwrap().push(json!({
        "id": "p-other", "name": "Other", "background": "#FFFFFF", "children": boards
    }));
    let result = apply(&mut file, "add_comment", &json!({"nodeId": "a", "text": "  <b>Keep literal</b>  ", "userId": "u1", "userName": "Ada"})).unwrap();
    let thread = result["commentThreadId"].as_str().unwrap();
    apply(
        &mut file,
        "reply_comment",
        &json!({"commentThreadId": thread, "text": "Reply", "userId": "u2", "userName": "Grace"}),
    )
    .unwrap();
    apply(
        &mut file,
        "set_comment_thread_status",
        &json!({"commentThreadId": thread, "status": "resolved"}),
    )
    .unwrap();
    let loaded: Value = serde_json::from_slice(&serde_json::to_vec(&file).unwrap()).unwrap();
    let comment = &loaded["comments"][0];
    assert_eq!(comment["nodeId"], "a");
    assert_ne!(file["activePageId"], "p-other");
    assert_eq!(
        comment["pageId"], "p-other",
        "comments belong to the node's page"
    );
    assert_eq!(comment["status"], "resolved");
    assert_eq!(comment["messages"].as_array().unwrap().len(), 2);
    assert_eq!(comment["messages"][0]["text"], "<b>Keep literal</b>");
    assert_eq!(comment["messages"][0]["authorUserId"], "u1");
    assert_eq!(comment["messages"][1]["author"], "Grace");
    rejects_unchanged(
        &mut file,
        "set_comment_thread_status",
        json!({"commentThreadId": thread, "status": "invalid"}),
    );
    rejects_unchanged(
        &mut file,
        "reply_comment",
        json!({"commentThreadId": "missing", "text": "Reply"}),
    );
}

fn assert_inert(html: &str) {
    let document = scraper::Html::parse_document(html);
    let active =
        scraper::Selector::parse("script,iframe,object,embed,foreignObject,animate,set").unwrap();
    assert_eq!(document.select(&active).count(), 0, "active markup: {html}");
    for element in document.select(&scraper::Selector::parse("*").unwrap()) {
        for (name, value) in element.value().attrs() {
            assert!(
                !name.to_ascii_lowercase().starts_with("on"),
                "event attribute {name}"
            );
            let compact: String = value
                .chars()
                .filter(|c| !c.is_ascii_whitespace() && !c.is_control())
                .collect();
            assert!(
                !compact.to_ascii_lowercase().contains("javascript:"),
                "executable URL: {value}"
            );
        }
    }
}

#[test]
fn imported_html_is_inert_and_retains_safe_text_and_graphics() {
    let mut file = fixture();
    let nodes = import_html(&mut file, r##"<script>alert(1)</script><div onclick="alert(1)">Safe &amp; sound</div><img src="javascript:alert(1)"><svg viewBox="0 0 20 20" onload="alert(1)"><defs><linearGradient id="gold"><stop offset="0" stop-color="#fff"/></linearGradient></defs><path d="M0 0h20v20z" fill="url(#gold)" onclick="alert(1)"/><foreignObject><iframe src="x"></iframe></foreignObject></svg>"##).unwrap();
    let html: String = nodes.iter().map(|n| render_node(n, true)).collect();
    assert_inert(&html);
    assert!(html.contains("Safe &amp; sound"));
    assert!(html.contains("linearGradient"));
    assert!(html.contains("url(#"));
    let before = file.clone();
    assert!(import_html(&mut file, "<style>div {</style><div>x</div>").is_err());
    assert_eq!(file, before, "failed import consumed IDs");
}

#[test]
fn persisted_svg_and_tokens_cannot_bypass_import_security() {
    let mut file = fixture();
    file["tokens"] = json!([
        {"name": "--safe", "value": "var(--other, #FFF)"},
        {"name": "--bad", "value": "red}</style><script>alert(1)</script><style>"},
        {"name": "--declaration", "value": "red;--other:blue"},
        {"name": "--bad}body{", "value": "red"}
    ]);
    assert_eq!(token_css(&file), ":root{--safe:var(--other, #FFF)}");
    file["pages"][0]["children"][0]["children"].as_array_mut().unwrap().push(json!({
        "id": "svg", "name": "Vector", "type": "svg", "styles": {},
        "svg": {"attrs": "viewBox=\"0 0 20 20\" onload=\"alert(1)\"", "defs": "</svg><script>alert(1)</script><svg>"},
        "children": [{"id": "path", "name": "Path", "type": "svg-element", "tag": "path", "styles": {}, "attrs": [["d", "M0 0L20 20"], ["onclick", "alert(1)"], ["href", "javascript:alert(1)"]]},
                     {"id": "evil", "name": "Script", "type": "svg-element", "tag": "script", "styles": {}, "attrs": [], "content": "alert(1)"}]
    }));
    let before = file.clone();
    let html = render_document(&file, "board").unwrap();
    assert_inert(&html);
    assert!(html.contains("M0 0L20 20"), "safe drawing was lost");
    assert!(html.contains("A &amp; B &lt;literal&gt;"));
    assert_eq!(file, before, "rendering mutated persisted state");
}
