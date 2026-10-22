use reqwest::blocking::{Client, Response};
use serde_json::{json, Value};
use sheet_server::Server;
use std::{
    fs,
    io::{BufRead, BufReader},
    sync::Arc,
    time::Duration,
};

struct Fixture {
    _dir: tempfile::TempDir,
    server: Arc<Server>,
    client: Client,
    token: String,
    initial: Value,
}
impl Fixture {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let assets = dir.path().join("ui");
        fs::create_dir(&assets).unwrap();
        fs::write(
            assets.join("index.html"),
            "<!doctype html><title>Rust Sheet</title>",
        )
        .unwrap();
        let cache = dir.path().join(".sheet/cache");
        fs::create_dir_all(&cache).unwrap();
        fs::write(
            cache.join("google-fonts.json"),
            r#"{"familyMetadataList":[]}"#,
        )
        .unwrap();
        let server = Arc::new(Server::start(dir.path().into(), assets, 0).unwrap());
        let client = Client::builder()
            .timeout(Duration::from_secs(90))
            .build()
            .unwrap();
        let initial: Value = client
            .get(format!("{}/api/bootstrap", server.origin))
            .send()
            .unwrap()
            .json()
            .unwrap();
        let token = initial["token"].as_str().unwrap().into();
        Self {
            _dir: dir,
            server,
            client,
            token,
            initial,
        }
    }
    fn post(&self, path: &str, input: Value) -> Response {
        self.client
            .post(format!("{}{path}", self.server.origin))
            .bearer_auth(&self.token)
            .json(&input)
            .send()
            .unwrap()
    }
    fn ui(&self, op: &str, args: Value) -> Value {
        let r = self.post("/api/ui", json!({"op":op,"args":args}));
        let status = r.status();
        let v: Value = r.json().unwrap();
        assert_eq!(status, 200, "{op}: {v}");
        v
    }
    fn tool(&self, name: &str, args: Value) -> Value {
        let r = self.post("/api/tool", json!({"name":name,"args":args}));
        let status = r.status();
        let v: Value = r.json().unwrap();
        assert_eq!(status, 200, "{name}: {v}");
        assert!(v["content"].is_array(), "{name}: {v}");
        v
    }
}
fn payload(v: Value) -> Value {
    let t = v["content"].as_array().unwrap().last().unwrap()["text"]
        .as_str()
        .unwrap();
    serde_json::from_str(t).unwrap_or(json!(t))
}
#[test]
fn http_auth_origin_host_static_sse_and_stateless_mcp() {
    let f = Fixture::new();
    let origin = &f.server.origin;
    assert_eq!(f.initial["file"]["schema"], 7);
    assert_eq!(f.initial["tools"].as_array().unwrap().len(), 35);
    for field in [
        "activeFileId",
        "openTabs",
        "pinnedFileIds",
        "files",
        "history",
        "activity",
        "root",
        "origin",
        "token",
    ] {
        assert!(f.initial.get(field).is_some(), "{field}");
    }
    assert_eq!(
        f.client
            .post(format!("{origin}/api/ui"))
            .json(&json!({"op":"create_file"}))
            .send()
            .unwrap()
            .status(),
        401
    );
    assert_eq!(
        f.client
            .get(format!("{origin}/api/bootstrap"))
            .header("Origin", "https://evil.example")
            .send()
            .unwrap()
            .status(),
        403
    );
    assert_eq!(
        f.client
            .get(format!("{origin}/api/bootstrap"))
            .header("Host", "evil.example")
            .send()
            .unwrap()
            .status(),
        403
    );
    assert_eq!(
        f.client.get(format!("{origin}/")).send().unwrap().status(),
        200
    );
    assert_eq!(
        f.client
            .get(format!("{origin}/%2e%2e%2f.sheet/token"))
            .send()
            .unwrap()
            .status(),
        403
    );
    let response = f.client.get(format!("{origin}/api/events")).send().unwrap();
    assert_eq!(response.headers()["content-type"], "text/event-stream");
    let mut reader = BufReader::new(response);
    let mut line = String::new();
    reader.read_line(&mut line).unwrap();
    assert!(line.starts_with("data: "));
    let event: Value = serde_json::from_str(line.trim_start_matches("data: ")).unwrap();
    assert_eq!(event["file"]["id"], f.initial["file"]["id"]);
    drop(reader);
    let rpc=f.post("/mcp",json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"rust-test","version":"1"}}}));
    let rpc: Value = rpc.json().unwrap();
    assert_eq!(rpc["result"]["protocolVersion"], "2025-03-26");
    assert!(rpc["result"]["instructions"]
        .as_str()
        .unwrap()
        .contains("Copy link"));
    let list: Value = f
        .post(
            "/mcp",
            json!({"jsonrpc":"2.0","id":2,"method":"tools/list"}),
        )
        .json()
        .unwrap();
    assert_eq!(list["result"]["tools"].as_array().unwrap().len(), 35);
    let missing:Value=f.post("/mcp",json!({"jsonrpc":"2.0","id":"a","method":"tools/call","params":{"name":"get_node_info","arguments":{"nodeId":"missing"}}})).json().unwrap();
    assert_eq!(missing["result"]["isError"], true);
    assert_eq!(missing["id"], "a");
    assert_eq!(
        f.post(
            "/mcp",
            json!({"jsonrpc":"2.0","method":"notifications/initialized"})
        )
        .status(),
        202
    );
    assert_eq!(
        f.client
            .get(format!("{origin}/mcp"))
            .send()
            .unwrap()
            .status(),
        405
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            fs::metadata(f.server.paths.system.join("token"))
                .unwrap()
                .permissions()
                .mode()
                & 0o777,
            0o600
        );
    }
    f.server.stop().unwrap();
}
#[test]
fn tools_and_ui_share_real_schema7_mutations_and_response_shapes() {
    let f = Fixture::new();
    let made = payload(f.tool("create_file", json!({"name":"Protocol fixture"})));
    let fid = made["fileId"].as_str().unwrap();
    let basic = payload(f.tool("get_basic_info", json!({"fileId":fid})));
    assert_eq!(basic["fileName"], "Protocol fixture");
    assert_eq!(basic["nodeCount"], 1);
    assert!(
        payload(f.tool("list_files", json!({})))["count"]
            .as_u64()
            .unwrap()
            >= 2
    );
    let page = payload(f.tool("create_page", json!({"fileId":fid,"name":"Second"})));
    let pid = page["pageId"].as_str().unwrap();
    f.tool(
        "rename_pages",
        json!({"fileId":fid,"updates":[{"pageId":pid,"name":"Renamed page"}]}),
    );
    let b=payload(f.tool("create_artboard",json!({"fileId":fid,"pageId":pid,"name":"Board","styles":{"width":"100px","height":"80px","backgroundColor":"#FFFFFF"}})));
    let bid = b["id"].as_str().unwrap();
    let written=payload(f.tool("write_html",json!({"fileId":fid,"targetNodeId":bid,"mode":"insert-children","html":"<p>Hello Rust</p><svg width=\"10\" height=\"10\"><rect width=\"10\" height=\"10\" fill=\"red\"/></svg>"})));
    let tid = written["createdNodes"][0]["id"].as_str().unwrap();
    f.tool(
        "set_text_content",
        json!({"fileId":fid,"updates":[{"nodeId":tid,"textContent":"Native text"}]}),
    );
    f.tool(
        "rename_nodes",
        json!({"fileId":fid,"updates":[{"nodeId":tid,"name":"Label"}]}),
    );
    f.tool("update_styles",json!({"fileId":fid,"updates":[{"nodeIds":[tid],"styles":{"color":"#123456","fontSize":"12px"}}]}));
    let styles = payload(f.tool("get_computed_styles", json!({"fileId":fid,"nodeIds":[tid]})));
    assert_eq!(styles["styles"][tid]["color"], "#123456");
    let found = payload(f.tool("find_nodes", json!({"fileId":fid,"textValue":"Native*"})));
    assert_eq!(found["count"], 1);
    let jsx = payload(f.tool(
        "get_jsx",
        json!({"fileId":fid,"nodeId":tid,"format":"inline-styles"}),
    ));
    assert!(jsx.as_str().unwrap().contains("Native text"));
    f.tool(
        "create_tokens",
        json!({"fileId":fid,"tokens":[{"type":"color","name":"--color-brand","value":"#F00"}]}),
    );
    f.tool(
        "set_tokens",
        json!({"fileId":fid,"tokens":[{"name":"--color-brand","value":"#00F"}]}),
    );
    assert_eq!(
        payload(f.tool("get_tokens", json!({"fileId":fid})))["tokens"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    let dup = payload(f.tool(
        "duplicate_nodes",
        json!({"fileId":fid,"nodes":[{"id":tid}]}),
    ));
    assert!(dup.is_object());
    let snapshot = f.ui("select", json!({"fileId":fid,"nodeIds":[tid]}));
    assert!(snapshot["snapshot"].is_null());
    let link = format!("{}?file={fid}&node={tid}", format!("{}/", f.server.origin));
    let opened = f.ui("open_reference", json!({"reference":link}));
    assert_eq!(opened["result"]["nodeIds"], json!([tid]));
    assert_eq!(opened["snapshot"]["file"]["activePageId"], pid);
    let comment = f.ui(
        "add_comment",
        json!({"fileId":fid,"nodeId":tid,"text":"Please review"}),
    );
    let cid = comment["result"]["commentThreadId"].as_str().unwrap();
    f.ui(
        "reply_comment",
        json!({"fileId":fid,"commentThreadId":cid,"text":"Done"}),
    );
    assert_eq!(
        payload(f.tool("list_comment_threads", json!({"fileId":fid})))["count"],
        1
    );
    assert_eq!(
        payload(f.tool(
            "get_comment_thread",
            json!({"fileId":fid,"commentThreadId":cid})
        ))["messages"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    assert_eq!(
        payload(f.tool("list_comment_thread_authors", json!({"fileId":fid})))["count"],
        1
    );
    f.tool(
        "set_comment_thread_status",
        json!({"fileId":fid,"commentThreadId":cid,"status":"resolved"}),
    );
    f.tool(
        "move_nodes",
        json!({"fileId":fid,"moves":[{"nodeId":tid,"parentId":bid,"index":0}]}),
    );
    f.tool("finish_working_on_nodes", json!({"fileId":fid}));
    f.tool(
        "get_font_family_info",
        json!({"familyNames":["sans-serif"]}),
    );
    assert!(
        payload(f.tool("get_guide", json!({"topic":"sheet-mcp-instructions"})))
            .as_str()
            .unwrap()
            .contains("Design")
    );
    let revision = opened["snapshot"]["file"]["revision"].as_u64().unwrap();
    f.tool("delete_nodes", json!({"fileId":fid,"nodeIds":[tid]}));
    let undone = f.ui("undo", json!({"fileId":fid}));
    assert!(undone["snapshot"]["file"]["revision"].as_u64().unwrap() > revision);
    assert!(sheet_core::find(&undone["snapshot"]["file"], tid).is_some());
    f.server.stop().unwrap();
}
#[test]
fn reload_gates_work_and_recovers_from_failed_saves() {
    let f = Fixture::new();
    f.server.prepare_reload().unwrap();
    let blocked = f.post("/api/ui", json!({"op":"create_file"}));
    assert_eq!(blocked.status(), 503);
    assert_eq!(blocked.headers()["retry-after"], "1");
    assert_eq!(
        f.client
            .get(format!("{}/api/health", f.server.origin))
            .send()
            .unwrap()
            .status(),
        200
    );
    assert_eq!(f.post("/mcp", json!({})).status(), 503);
    f.server.cancel_reload();
    f.ui("rename_file", json!({"name":"Before failure"}));
    let designs = f.server.paths.designs.clone();
    let parked = designs.with_extension("parked");
    fs::rename(&designs, &parked).unwrap();
    fs::write(&designs, b"unavailable").unwrap();
    assert_eq!(
        f.post(
            "/api/ui",
            json!({"op":"rename_file","args":{"name":"Retained"}})
        )
        .status(),
        400
    );
    assert!(f
        .server
        .prepare_reload()
        .unwrap_err()
        .contains("could not be saved"));
    assert!(f.server.stop().is_err());
    fs::remove_file(&designs).unwrap();
    fs::rename(parked, &designs).unwrap();
    let saved = f.ui("rename_file", json!({"name":"Recovered"}));
    assert_eq!(saved["snapshot"]["file"]["name"], "Recovered");
    f.server.prepare_reload().unwrap();
    f.server.cancel_reload();
    f.server.stop().unwrap();
    f.server.stop().unwrap();
}
#[test]
fn concurrent_http_mutations_are_serial_and_durable() {
    let f = Fixture::new();
    let mut tasks = Vec::new();
    for i in 0..12 {
        let client = f.client.clone();
        let origin = f.server.origin.clone();
        let token = f.token.clone();
        tasks.push(std::thread::spawn(move||{let r=client.post(format!("{origin}/api/tool")).bearer_auth(token).json(&json!({"name":"create_tokens","args":{"tokens":[{"type":"spacing","name":format!("--spacing-{i}"),"value":format!("{}px",i+1)}]}})).send().unwrap();assert_eq!(r.status(),200,"{}",r.text().unwrap());}));
    }
    for t in tasks {
        t.join().unwrap();
    }
    let result = payload(f.tool("get_tokens", json!({})));
    assert_eq!(result["tokens"].as_array().unwrap().len(), 12);
    let snapshot = f.ui("show_files", json!({}));
    assert_eq!(snapshot["snapshot"]["file"]["revision"], 12);
    f.server.stop().unwrap();
}

#[test]
fn inspection_images_exports_and_all_native_tool_routes() {
    use base64::Engine;
    let f = Fixture::new();
    let board=payload(f.tool("create_artboard",json!({"name":"Render fixture","styles":{"width":"64px","height":"48px","backgroundColor":"#FF0000"}})));
    let id = board["id"].as_str().unwrap();
    let fid = f.initial["file"]["id"].as_str().unwrap();
    let mut png = std::io::Cursor::new(Vec::new());
    image::DynamicImage::ImageRgba8(image::RgbaImage::from_pixel(
        8,
        4,
        image::Rgba([0, 0, 255, 255]),
    ))
    .write_to(&mut png, image::ImageFormat::Png)
    .unwrap();
    let b64 = base64::engine::general_purpose::STANDARD.encode(png.into_inner());
    let written=payload(f.tool("write_html",json!({"targetNodeId":id,"mode":"insert-children","html":format!("<div style=\"width:8px;height:4px;background-image:url('data:image/png;base64,{b64}')\"></div><svg width=\"10\" height=\"10\"><rect width=\"10\" height=\"10\" fill=\"green\"/></svg>")})));
    let image_id = written["createdNodes"][0]["id"].as_str().unwrap();
    let state = f.ui("select", json!({"nodeIds":[image_id]}));
    assert!(state["snapshot"].is_null());
    assert_eq!(
        payload(f.tool("get_node_info", json!({"nodeId":id})))["childCount"],
        2
    );
    assert_eq!(
        payload(f.tool("get_children", json!({"nodeId":id})))["count"],
        2
    );
    assert_eq!(payload(f.tool("get_selection", json!({})))["count"], 1);
    assert!(
        payload(f.tool("get_tree_summary", json!({"nodeId":id})))["summary"]
            .as_str()
            .unwrap()
            .contains("Render fixture")
    );
    let opened = payload(f.tool(
        "open_file",
        json!({"fileId":format!("{}/?file={fid}&node={image_id}",f.server.origin)}),
    ));
    assert_eq!(opened["selectedNodes"][0]["id"], image_id);
    let fill = f.tool("get_fill_image", json!({"nodeId":image_id}));
    assert_eq!(fill["content"][1]["type"], "image");
    let info = payload(fill);
    assert_eq!(info["originalWidth"], 8);
    assert_eq!(info["originalHeight"], 4);
    let asset = f
        .client
        .get(info["url"].as_str().unwrap())
        .header("Origin", "https://other.example")
        .send()
        .unwrap();
    assert_eq!(asset.status(), 200);
    assert_eq!(asset.headers()["access-control-allow-origin"], "*");
    let file = f.server.workspace().blocking_lock().get_file(None).unwrap();
    let svg = sheet_core::walk(&file)
        .into_iter()
        .find(|n| n["type"] == "svg")
        .unwrap()["id"]
        .as_str()
        .unwrap();
    let exported = payload(f.tool(
        "export",
        json!({"nodes":{svg:[{"format":"svg","scale":"1x"}]}}),
    ));
    let path = exported["exports"][0]["filePath"].as_str().unwrap();
    assert!(fs::read_to_string(path).unwrap().contains("<svg"));
    let has_renderer =
        sheet_server::render::chromium_executable(&f.server.paths.root.join("ui")).is_ok();
    let capture = f.post(
        "/api/tool",
        json!({"name":"get_screenshot","args":{"nodeId":id}}),
    );
    if has_renderer {
        assert_eq!(capture.status(), 200);
        let capture: Value = capture.json().unwrap();
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(capture["content"][1]["data"].as_str().unwrap())
            .unwrap();
        let image = image::load_from_memory(&bytes).unwrap();
        assert_eq!((image.width(), image.height()), (64, 48));
    } else {
        assert_eq!(capture.status(), 400);
        assert!(capture.text().unwrap().contains("Chromium"));
    }
    let pdf = f.post(
        "/api/tool",
        json!({"name":"export_combined_pdf","args":{"nodeIds":[id,id]}}),
    );
    if has_renderer {
        assert_eq!(pdf.status(), 200);
        let exported = payload(pdf.json().unwrap());
        assert_eq!(exported["pageCount"], 2);
        let pdf = lopdf::Document::load(exported["filePath"].as_str().unwrap()).unwrap();
        assert_eq!(pdf.get_pages().len(), 2);
    } else {
        assert_eq!(pdf.status(), 400);
        assert!(pdf.text().unwrap().contains("Chromium"));
    }
    f.server.stop().unwrap();
}
