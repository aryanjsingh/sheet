//! Parity cases derived from test/core.test.mjs, plus atomicity and security regressions.
use serde_json::{json, Value};
use sheet_core::{
    apply, find, import_html, new_file, normalize_styles, page, summary, try_normalize_styles, walk,
};
fn setup() -> (Value, String) {
    let mut f = new_file("Test");
    let r = apply(
        &mut f,
        "create_artboard",
        &json!({"name":"Board","styles":{"width":"600px","height":"600px"}}),
    )
    .unwrap();
    (f, r["id"].as_str().unwrap().into())
}
fn write(f: &mut Value, target: &str, html: &str) -> Value {
    apply(
        f,
        "write_html",
        &json!({"targetNodeId":target,"mode":"insert-children","html":html}),
    )
    .unwrap()
}
fn root(f: &mut Value, target: &str, html: &str) -> Value {
    let r = write(f, target, html);
    find(f, r["createdNodes"][0]["id"].as_str().unwrap())
        .unwrap()
        .clone()
}
fn id(n: &Value) -> &str {
    n["id"].as_str().unwrap()
}
fn op(f: &mut Value, name: &str, args: Value) -> Value {
    apply(f, name, &args).unwrap()
}
fn failed_unchanged(f: &mut Value, name: &str, args: Value) {
    let before = f.clone();
    assert!(apply(f, name, &args).is_err(), "{name} should fail");
    assert_eq!(*f, before, "{name} changed state on failure");
}

#[test]
fn schema_ids_and_revision_ownership() {
    let (mut f, b) = setup();
    assert_eq!(f["schema"], 7);
    assert_eq!(f["pages"][0]["id"], "p-1-0");
    assert_eq!(b, "1-0");
    let before = (f["revision"].clone(), f["updatedAt"].clone());
    op(&mut f, "rename_file", json!({"name":" New name "}));
    assert_eq!(f["name"], "New name");
    assert_eq!((f["revision"].clone(), f["updatedAt"].clone()), before);
}
#[test]
fn page_lifecycle_and_preview_fallback() {
    let (mut f, b) = setup();
    let first = f["activePageId"].clone();
    let p = op(&mut f, "create_page", json!({"name":"Second"}));
    assert_ne!(p["pageId"], first);
    f["activePageId"] = p["pageId"].clone();
    assert_eq!(summary(&f)["preview"]["id"], first);
    op(
        &mut f,
        "rename_pages",
        json!({"updates":[{"pageId":p["pageId"],"name":"Renamed"}]}),
    );
    op(
        &mut f,
        "set_page_background",
        json!({"pageId":p["pageId"],"background":"#123456"}),
    );
    assert_eq!(page(&f, None).unwrap()["background"], "#123456");
    op(&mut f, "delete_page", json!({"pageId":p["pageId"]}));
    assert_eq!(f["activePageId"], first);
    assert!(find(&f, &b).is_some());
    failed_unchanged(&mut f, "delete_page", json!({"pageId":first}));
}
#[test]
fn artboard_position_dimensions_and_defaults() {
    let (mut f, b) = setup();
    let n = find(&f, &b).unwrap();
    assert_eq!(n["styles"]["left"], "-300px");
    assert_eq!(n["styles"]["top"], "-450px");
    assert_eq!(n["styles"]["flexDirection"], "column");
    let second = op(
        &mut f,
        "create_artboard",
        json!({"styles":{"width":200,"height":"fit-content","flexDirection":"row"}}),
    );
    assert_eq!(second["worldX"], 380.0);
    assert!(second["height"].is_null());
    assert!(find(&f, second["id"].as_str().unwrap()).unwrap()["styles"]
        .get("flexDirection")
        .is_none());
    failed_unchanged(
        &mut f,
        "create_artboard",
        json!({"styles":{"width":"20.5px","height":"40px"}}),
    );
}
#[test]
fn text_defaults_and_explicit_inheritance() {
    let (mut f, b) = setup();
    for tag in ["h1", "p", "button"] {
        let n = root(&mut f, &b, &format!("<{tag}>Hello</{tag}>"));
        assert_eq!(n["type"], "text");
        assert_eq!(n["styles"]["fontSize"], "16px");
        assert_eq!(n["styles"]["lineHeight"], "20px");
        assert_eq!(n["styles"]["color"], "#000000");
    }
    let n=root(&mut f,&b,"<div style='color:blue;font-size:20px;font-family:Georgia;text-align:right;text-decoration:underline;opacity:.5'><div>child</div></div>");
    assert_eq!(n["type"], "frame");
    assert_eq!(n["styles"], json!({"opacity":".5"}));
    let t = &n["children"][0];
    assert_eq!(t["styles"]["fontFamily"], "Georgia");
    assert_eq!(t["styles"]["lineHeight"], "24px");
    assert!(t["styles"].get("textDecoration").is_none());
}
#[test]
fn rich_text_keeps_text_and_span_styles_in_compatible_layers() {
    let (mut f, b) = setup();
    let n=root(&mut f,&b,"<div style='font-family:Inter;font-size:14px;color:#333'>A <span style='color:red;font-weight:700'>B</span> C</div>");
    assert_eq!(n["type"], "frame");
    let kids = n["children"].as_array().unwrap();
    assert_eq!(
        kids.iter()
            .map(|n| n["text"].as_str().unwrap())
            .collect::<String>(),
        "A B C"
    );
    assert_eq!(kids[0]["styles"]["fontWeight"], "400");
    assert_eq!(kids[1]["styles"]["fontWeight"], "700");
    assert_eq!(kids[1]["styles"]["color"], "#FF0000");
    assert_eq!(kids[2]["styles"]["color"], "#333333");
    assert_eq!(kids[1]["styles"]["display"], "inline");
}
#[test]
fn boxes_layout_and_empty_named_frames() {
    let (mut f, b) = setup();
    let n=root(&mut f,&b,"<div style='padding:1px 4px;background:#B3E0A8;border-radius:3px;font-size:11px'>New</div>");
    assert_eq!(n["type"], "frame");
    assert_eq!(n["styles"]["paddingBlock"], "1px");
    assert_eq!(n["styles"]["paddingInline"], "4px");
    assert_eq!(n["children"][0]["styles"]["fontSize"], "11px");
    for html in ["<div></div>", "<div style='display:flex'></div>"] {
        assert_eq!(root(&mut f, &b, html)["type"], "rectangle");
    }
    assert_eq!(
        root(&mut f, &b, "<div layer-name='Empty'></div>")["type"],
        "frame"
    );
}
#[test]
fn fixed_axis_shrink_and_text_layout() {
    let (mut f, b) = setup();
    let n = root(&mut f, &b, "<div style='height:20px;width:50px'></div>");
    assert_eq!(n["styles"]["flexShrink"], "0");
    let n = root(&mut f, &b, "<div style='width:50px'></div>");
    assert!(n["styles"].get("flexShrink").is_none());
    let row=root(&mut f,&b,"<div style='display:flex;gap:40px'><span>Coffee</span><span style='color:#2f6f62'>Subscriptions</span></div>");
    assert_eq!(row["children"].as_array().unwrap().len(), 2);
    assert_eq!(row["children"][1]["styles"]["color"], "#2F6F62");
}
#[test]
fn text_whitespace_entities_and_unicode_survive() {
    let (mut f, b) = setup();
    let n = root(
        &mut f,
        &b,
        "<div>  Develop   your apps<br>with .local   domains &amp; नमस्ते 😀</div>",
    );
    assert_eq!(
        n["text"],
        "Develop your apps\nwith .local domains & नमस्ते 😀"
    );
    let n = root(&mut f, &b, "<pre>\n  a\t b\n    c</pre>");
    assert_eq!(n["text"], "  a\t b\n    c");
    assert_eq!(n["styles"]["whiteSpace"], "pre");
    op(
        &mut f,
        "set_text_content",
        json!({"updates":[{"nodeId":n["id"],"textContent":"😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀"}]}),
    );
    assert_eq!(
        find(&f, id(&n)).unwrap()["name"]
            .as_str()
            .unwrap()
            .chars()
            .count(),
        21
    );
}
#[test]
fn nowrap_lone_inline_tables_and_absolute_margins() {
    let (mut f, b) = setup();
    let n = root(
        &mut f,
        &b,
        "<div style='white-space:nowrap;width:60px'>Brand</div>",
    );
    assert_eq!(n["type"], "frame");
    assert_eq!(n["styles"]["width"], "60px");
    assert_eq!(n["children"][0]["styles"]["width"], "max-content");
    let n = root(&mut f, &b, "<div><span>alone</span></div>");
    assert_eq!(n["type"], "frame");
    assert_eq!(n["children"][0]["styles"]["display"], "inline-block");
    let n = root(&mut f, &b, "<table><tr><td>A</td><td>B</td></tr></table>");
    assert_eq!(n["children"][0]["children"][0]["children"][1]["text"], "B");
    let n=root(&mut f,&b,"<div style='position:relative;width:20px;height:20px'><div style='position:absolute;left:0;top:0;margin:5px;width:4px;height:4px;background:red'></div></div>");
    assert_eq!(n["styles"]["position"], "relative");
    assert_eq!(n["children"][0]["styles"]["left"], "5px");
    assert!(n["children"][0]["styles"].get("marginLeft").is_none());
}
#[test]
fn forms_images_and_asset_urls() {
    let (mut f, b) = setup();
    let n = root(&mut f, &b, "<textarea>Line 1&#10;&amp; Line 2</textarea>");
    assert_eq!(n["children"][0]["children"][0]["text"], "Line 1\n& Line 2");
    let n = root(
        &mut f,
        &b,
        "<select><option>A</option><option selected>B &amp; C</option></select>",
    );
    assert_eq!(n["children"][0]["children"][0]["text"], "B & C");
    let n = root(&mut f, &b, "<input placeholder='Name'>");
    assert_eq!(n["children"][0]["styles"]["opacity"], "0.5");
    let n = root(
        &mut f,
        &b,
        "<img src='/file-assets/F/a.png' width='20' height='30' alt='A' style='object-fit:cover'>",
    );
    assert_eq!(n["name"], "A");
    assert_eq!(n["styles"]["width"], "20px");
    assert_eq!(n["styles"]["backgroundImage"], "url(/file-assets/F/a.png)");
    let r = write(
        &mut f,
        &b,
        "<img src='https://example.com/a.jpg'><img src='javascript:alert(1)'>",
    );
    assert_eq!(r["createdNodes"].as_array().unwrap().len(), 1);
    assert!(!r["warnings"].as_array().unwrap().is_empty());
}
#[test]
fn declaration_parser_keeps_functions_strings_and_data_urls() {
    assert_eq!(
        sheet_core::css::parse_declarations(
            "background:url(data:image/png;base64,AA==);font-family:\"A;B\", serif"
        )
        .unwrap(),
        vec![
            (
                "background".into(),
                "url(data:image/png;base64,AA==)".into()
            ),
            ("font-family".into(), "\"A;B\", serif".into())
        ]
    );
    let s = normalize_styles(
        &json!({"color":"#0f0","background-color":"rgb(255, 0, 0)","width":12,"opacity":0.5,"line-height":1.2,"inset":"2px 3px","gap":"4px 8px"}),
    );
    assert_eq!(s["color"], "#00FF00");
    assert_eq!(s["backgroundColor"], "#FF0000");
    assert_eq!(s["width"], "12px");
    assert_eq!(s["lineHeight"], "120%");
    assert_eq!(s["left"], "3px");
    assert_eq!(s["rowGap"], "4px");
}
#[test]
fn stylesheet_cascade_important_specificity_and_inline() {
    let (mut f, b) = setup();
    let n=root(&mut f,&b,"<style>div {color: red; padding: 1px} .card {padding: 2px; color: blue} #card {color: green!important} .card {padding-left: 8px}</style><div id='card' class='card' style='color:purple'>text</div>");
    assert_eq!(n["type"], "frame");
    assert_eq!(n["styles"]["paddingLeft"], "8px");
    assert_eq!(n["children"][0]["styles"]["color"], "#008000");
}
#[test]
fn unsupported_stylesheets_fail_instead_of_losing_rules() {
    let (mut f, b) = setup();
    for html in [
        "<style>@media (min-width: 20px) { div { color:red } }</style><div>x</div>",
        "<link rel=stylesheet href='https://example.com/a.css'><div>x</div>",
    ] {
        failed_unchanged(&mut f, "write_html", json!({"targetNodeId":b,"html":html}));
    }
}
#[test]
fn advanced_css_values_survive() {
    let input = json!({"backgroundImage":"repeating-linear-gradient(45deg, #000 0 2px, transparent 2px 6px)","transform":"translate(5px, 6px) rotate(0.5turn) scale(2)","scale":"2","color":"color(display-p3 1 0.2 0)","background":"url(https://x/a) left/20px 30px no-repeat, linear-gradient(red, blue) center/cover fixed", "fontVariationSettings":"\"wght\" 567","--literal":"\"#abc\""});
    let n = try_normalize_styles(&input).unwrap();
    assert_eq!(n["transform"], input["transform"]);
    assert_eq!(n["scale"], "2");
    assert_eq!(n["color"], input["color"]);
    assert_eq!(n["background"], input["background"]);
    assert_eq!(n["--literal"], input["--literal"]);
    // The later background shorthand resets the earlier backgroundImage.
    assert!(n.get("backgroundImage").is_none());
    let repeating = normalize_styles(&json!({"backgroundImage": input["backgroundImage"]}));
    assert!(repeating["backgroundImage"]
        .as_str()
        .unwrap()
        .starts_with("repeating-linear-gradient"));
    assert_eq!(
        normalize_styles(&json!({"backgroundImage":"url(https://example.com/#abc)"}))
            ["backgroundImage"],
        "url(https://example.com/#abc)"
    );
}
#[test]
fn rotation_and_simple_gradient_normalization() {
    assert_eq!(
        normalize_styles(&json!({"position":"absolute","transform":"rotate(20deg)"})),
        json!({"position":"absolute","rotate":"20deg","transformOrigin":"0% 0%"})
    );
    assert_eq!(
        normalize_styles(&json!({"transform":"translateY(-50%)"}))["translate"],
        "0px -50%"
    );
    assert_eq!(
        normalize_styles(&json!({"backgroundImage":"linear-gradient(90deg,#fff,#000)"}))
            ["backgroundImage"],
        "linear-gradient(in oklab 90deg, oklab(100% 0 0) 0%, oklab(0% 0 0) 100%)"
    );
}
#[test]
fn css_injection_and_escaped_schemes_fail() {
    for v in [
        "url(javascript:alert(1))",
        r"u\72l(j\61vascript:alert(1))",
        "url(java/**/script:alert(1))",
        "red;--other:blue",
        "red}body{display:none}",
        "red/*(*/}body{display:none}/*)*/",
        "'bad\n}body{display:none}/*'",
        "url(file:///etc/passwd)",
        "expression(alert(1))",
    ] {
        assert!(
            try_normalize_styles(&json!({"background":v})).is_err(),
            "{v}"
        );
    }
    let safe = normalize_styles(&json!({"color":"red","backgroundImage":"url(javascript:bad)"}));
    assert_eq!(safe, json!({"color":"#FF0000"}));
}
#[test]
fn import_never_keeps_active_markup() {
    let (mut f, b) = setup();
    let n=root(&mut f,&b,"<script>alert(1)</script><div onclick='alert(1)' style='color:red;background:url(javascript:bad)'>Safe</div>");
    assert_eq!(n["text"], "Safe");
    assert_eq!(n["styles"]["color"], "#FF0000");
    assert!(!serde_json::to_string(&n).unwrap().contains("javascript"));
    let n=root(&mut f,&b,"<svg onload='bad()'><script>bad()</script><foreignObject><iframe src='https://evil'></iframe></foreignObject><a href='&#106;avascript:bad()'><path d='M0 0' onclick='bad()'/></a></svg>");
    let out = sheet_core::render::render_node(&n, true);
    assert!(!out.contains("script"));
    assert!(!out.contains("onclick"));
    assert!(!out.contains("iframe"));
}
#[test]
fn svg_layers_paint_definitions_and_ids() {
    let (mut f, b) = setup();
    let html="<svg width='28' height='36' viewBox='0 0 28 36' fill='none' stroke='#111'><defs><linearGradient id='lc'><stop offset='0' stop-color='#B26BFF'/></linearGradient></defs><path d='M3 7v22' stroke='url(#lc)'/><g opacity='.5' fill='blue'><circle cx='4' cy='4' r='2'/></g><text x='1' y='30'>Hi &amp; bye</text><image href='data:image/png;base64,AA=='/></svg>";
    let a = root(&mut f, &b, html);
    let c = root(&mut f, &b, html);
    assert_eq!(a["styles"]["width"], "28px");
    assert_eq!(a["styles"]["flexShrink"], "0");
    assert_ne!(a["svg"]["defs"], c["svg"]["defs"]);
    assert!(!a["svg"]["attrs"].as_str().unwrap().contains("stroke"));
    assert_eq!(a["children"][1]["styles"]["opacity"], "0.5");
    assert_eq!(
        a["children"][1]["children"][0]["attrs"]
            .as_array()
            .unwrap()
            .last()
            .unwrap(),
        &json!(["stroke", "#111111"])
    );
    assert_eq!(a["children"][3]["tag"], "image");
    let defs = a["svg"]["defs"].as_str().unwrap();
    let reference = a["children"][0]["attrs"]
        .as_array()
        .unwrap()
        .last()
        .unwrap()[1]
        .as_str()
        .unwrap();
    let id = reference
        .strip_prefix("url(#")
        .unwrap()
        .strip_suffix(')')
        .unwrap();
    assert!(defs.contains(&format!("id=\"{id}\"")));
}
#[test]
fn svg_edits_moves_and_duplicate_references() {
    let (mut f, b) = setup();
    let svg=root(&mut f,&b,"<svg width='10' height='10'><defs><linearGradient id='paint'><stop stop-color='red'/></linearGradient></defs><circle cx='5' cy='5' r='4' fill='url(#paint)'/><rect width='2' height='2'/></svg>");
    let circle = svg["children"][0]["id"].clone();
    let rect = svg["children"][1]["id"].clone();
    op(
        &mut f,
        "update_styles",
        json!({"updates":[{"nodeIds":[circle],"styles":{"fill":"red","stroke":"green","opacity":"0.3"}}]}),
    );
    let c = find(&f, circle.as_str().unwrap()).unwrap();
    assert_eq!(c["styles"], json!({"opacity":"0.3"}));
    assert_eq!(
        c["attrs"].as_array().unwrap().last().unwrap(),
        &json!(["stroke", "#008000"])
    );
    op(
        &mut f,
        "move_nodes",
        json!({"moves":[{"nodeId":rect,"before":circle}]}),
    );
    assert_eq!(find(&f, id(&svg)).unwrap()["children"][0]["id"], rect);
    failed_unchanged(
        &mut f,
        "move_nodes",
        json!({"moves":[{"nodeId":circle,"parentId":b}]}),
    );
    let copy = op(
        &mut f,
        "duplicate_nodes",
        json!({"nodes":[{"id":svg["id"]}]}),
    );
    let copy = find(&f, copy["duplicatedNodes"][0]["newId"].as_str().unwrap()).unwrap();
    assert_ne!(copy["svg"]["defs"], svg["svg"]["defs"]);
}
#[test]
fn clone_macro_reids_and_style_overrides() {
    let (mut f, b) = setup();
    let n = root(
        &mut f,
        &b,
        "<div layer-name='Card' style='display:flex;padding:8px'><div>Hi</div></div>",
    );
    let copy = root(
        &mut f,
        &b,
        &format!(
            "<x-sheet-clone node-id='{}' style='padding:20px'></x-sheet-clone>",
            id(&n)
        ),
    );
    assert_eq!(copy["name"], "Card");
    assert_eq!(copy["styles"]["padding"], "20px");
    assert_ne!(n["children"][0]["id"], copy["children"][0]["id"]);
}
#[test]
fn styles_ignored_typography_and_stored_key_order() {
    let (mut f, b) = setup();
    let n = root(
        &mut f,
        &b,
        "<div style='display:flex;padding:8px'><div>x</div></div>",
    );
    let r = op(
        &mut f,
        "update_styles",
        json!({"updates":[{"nodeIds":[n["id"]],"styles":{"fontSize":"20px","gap":"4px"}}]}),
    );
    assert_eq!(r["updates"][0]["ignoredStyles"], json!(["fontSize"]));
    op(
        &mut f,
        "remove_styles",
        json!({"nodeIds":[n["id"]],"properties":["gap"]}),
    );
    assert!(find(&f, id(&n)).unwrap()["styles"].get("gap").is_none());
}
#[test]
fn bulk_failures_are_atomic_including_id_counters() {
    let (mut f, b) = setup();
    let n = root(&mut f, &b, "<div>x</div>");
    failed_unchanged(
        &mut f,
        "rename_nodes",
        json!({"updates":[{"nodeId":n["id"],"name":"Edited"},{"nodeId":"missing","name":"Fail"}]}),
    );
    failed_unchanged(
        &mut f,
        "duplicate_nodes",
        json!({"nodes":[{"id":n["id"]},{"id":"missing"}]}),
    );
    failed_unchanged(
        &mut f,
        "update_styles",
        json!({"updates":[{"nodeIds":[n["id"]],"styles":{"color":"blue"}},{"nodeIds":[n["id"]],"styles":{"background":"url(javascript:bad)"}}]}),
    );
    failed_unchanged(
        &mut f,
        "batch",
        json!({"operations":[{"op":"create_page","args":{}},{"op":"unknown","args":{}}]}),
    );
    failed_unchanged(
        &mut f,
        "set_text_content",
        json!({"updates":[{"nodeId":n["id"],"textContent":"Changed"},{"nodeId":b,"textContent":"Fail"}]}),
    );
}
#[test]
fn move_cycles_and_duplicate_map_order() {
    let (mut f, b) = setup();
    let n = root(
        &mut f,
        &b,
        "<div style='display:flex'><div style='display:flex'><div>x</div></div></div>",
    );
    failed_unchanged(
        &mut f,
        "move_nodes",
        json!({"moves":[{"nodeId":n["id"],"parentId":n["children"][0]["id"]}]}),
    );
    let r = op(
        &mut f,
        "duplicate_nodes",
        json!({"nodes":[{"id":n["id"]},{"id":n["id"]}]}),
    );
    assert!(r["duplicatedNodes"][0]["descendantIdMap"]
        .get(n["children"][0]["children"][0]["id"].as_str().unwrap())
        .is_some());
    assert_eq!(
        find(&f, &b).unwrap()["children"][1]["id"],
        r["duplicatedNodes"][0]["newId"]
    );
    assert_eq!(
        find(&f, &b).unwrap()["children"][2]["id"],
        r["duplicatedNodes"][1]["newId"]
    );
    let ids: std::collections::HashSet<_> = walk(&f).iter().map(|n| n["id"].clone()).collect();
    assert_eq!(ids.len(), walk(&f).len());
}
#[test]
fn explicit_move_index_and_cross_page_promotion() {
    let (mut f, b) = setup();
    let r = write(
        &mut f,
        &b,
        "<div layer-name='A'></div><div layer-name='B'></div><div layer-name='C'></div>",
    );
    let ids = &r["createdNodes"];
    let moved = op(
        &mut f,
        "move_nodes",
        json!({"moves":[{"nodeId":ids[0]["id"],"parentId":b,"index":2}]}),
    );
    assert_eq!(moved["moves"][0]["index"], 2);
    assert_eq!(find(&f, &b).unwrap()["children"][2]["id"], ids[0]["id"]);
    let p = op(&mut f, "create_page", json!({}));
    op(
        &mut f,
        "move_nodes",
        json!({"moves":[{"nodeId":ids[0]["id"],"parentId":p["pageId"],"worldX":100,"worldY":200}]}),
    );
    assert_eq!(
        find(&f, ids[0]["id"].as_str().unwrap()).unwrap()["type"],
        "artboard"
    );
    assert_eq!(
        find(&f, ids[0]["id"].as_str().unwrap()).unwrap()["styles"]["left"],
        "100px"
    );
}
#[test]
fn group_ungroup_order_and_absolute_positions() {
    let (mut f, b) = setup();
    let r = write(&mut f, &b, "<div>a</div><div>b</div><div>c</div>");
    let ids = &r["createdNodes"];
    let g = op(
        &mut f,
        "group_nodes",
        json!({"nodeIds":[ids[1]["id"],ids[0]["id"]]}),
    );
    assert_eq!(
        find(&f, g["id"].as_str().unwrap()).unwrap()["children"][0]["id"],
        ids[0]["id"]
    );
    op(&mut f, "ungroup_nodes", json!({"nodeIds":[g["id"]]}));
    assert_eq!(find(&f, &b).unwrap()["children"][1]["id"], ids[1]["id"]);
    failed_unchanged(&mut f, "group_nodes", json!({"nodeIds":[]}));
    let r=write(&mut f,&b,"<div style='position:absolute;left:20px;top:30px;width:10px;height:10px'></div><div style='position:absolute;left:40px;top:50px;width:10px;height:10px'></div>");
    let ids = &r["createdNodes"];
    let g = op(
        &mut f,
        "group_nodes",
        json!({"nodeIds":[ids[0]["id"],ids[1]["id"]],"width":30,"height":30}),
    );
    assert_eq!(
        find(&f, ids[1]["id"].as_str().unwrap()).unwrap()["styles"]["left"],
        "20px"
    );
    op(&mut f, "ungroup_nodes", json!({"nodeIds":[g["id"]]}));
    assert_eq!(
        find(&f, ids[1]["id"].as_str().unwrap()).unwrap()["styles"]["left"],
        "40px"
    );
}
#[test]
fn tokens_rename_fallbacks_svg_and_atomic_errors() {
    let (mut f, b) = setup();
    op(
        &mut f,
        "create_tokens",
        json!({"tokens":[{"name":"--color-a","type":"color","value":"#fff"},{"name":"--alias","type":"color","value":"var( --color-a , #000)"}]}),
    );
    let n = root(
        &mut f,
        &b,
        "<div style='background:var(--missing, #123);color:var(--color-a, #fff)'>x</div>",
    );
    assert_eq!(n["styles"]["backgroundColor"], "#112233");
    assert_eq!(
        n["children"][0]["styles"]["color"],
        "var(--color-a, #FFFFFF)"
    );
    op(
        &mut f,
        "set_tokens",
        json!({"tokens":[{"name":"--color-a","newName":"--brand"}]}),
    );
    assert_eq!(f["tokens"][1]["value"], "var( --brand , #000)");
    assert_eq!(
        find(&f, id(&n)).unwrap()["children"][0]["styles"]["color"],
        "var(--brand, #FFFFFF)"
    );
    failed_unchanged(
        &mut f,
        "create_tokens",
        json!({"tokens":[{"name":"--ok","value":"red"},{"name":"--bad","value":"red;--other:blue"}]}),
    );
    op(
        &mut f,
        "set_tokens",
        json!({"tokens":[{"name":"--alias","delete":true}]}),
    );
    assert_eq!(f["tokens"].as_array().unwrap().len(), 1);
}
#[test]
fn comments_status_flags_names_and_delete_cleanup() {
    let (mut f, b) = setup();
    let n = root(&mut f, &b, "<div>Hello</div>");
    let r = op(
        &mut f,
        "add_comment",
        json!({"nodeId":n["id"],"text":" Review ","userId":"u1","userName":"Aryan"}),
    );
    assert_eq!(f["comments"][0]["messages"][0]["text"], "Review");
    assert_eq!(f["comments"][0]["messages"][0]["authorUserId"], "u1");
    op(
        &mut f,
        "reply_comment",
        json!({"commentThreadId":r["commentThreadId"],"text":"Done"}),
    );
    op(
        &mut f,
        "set_comment_thread_status",
        json!({"commentThreadId":r["commentThreadId"],"status":"resolved"}),
    );
    failed_unchanged(
        &mut f,
        "reply_comment",
        json!({"commentThreadId":r["commentThreadId"],"text":" "}),
    );
    op(
        &mut f,
        "rename_nodes",
        json!({"updates":[{"nodeId":n["id"],"name":"Custom"}]}),
    );
    op(
        &mut f,
        "set_text_content",
        json!({"updates":[{"nodeId":n["id"],"textContent":"New text"}]}),
    );
    assert_eq!(find(&f, id(&n)).unwrap()["name"], "Custom");
    op(
        &mut f,
        "set_node_flags",
        json!({"nodeIds":[n["id"]],"hidden":true,"locked":true}),
    );
    op(
        &mut f,
        "set_node_flags",
        json!({"nodeIds":[n["id"]],"hidden":false}),
    );
    assert!(find(&f, id(&n)).unwrap().get("hidden").is_none());
    f["selection"] = json!([n["id"]]);
    f["working"] = json!([n["id"]]);
    op(&mut f, "delete_nodes", json!({"nodeIds":[n["id"]]}));
    assert_eq!(f["selection"], json!([]));
    assert_eq!(f["working"], json!([]));
}
#[test]
fn fonts_exports_and_color_replacement() {
    let (mut f, b) = setup();
    let font = json!({"family":"Brand Sans","url":"http://127.0.0.1:4317/file-assets/X/abc.woff2","weight":"300 700","style":"normal","unicodeRange":"U+0000-00FF"});
    let r = op(
        &mut f,
        "add_fonts",
        json!({"fonts":[font,font,{"family":"No File"}]}),
    );
    assert_eq!(r, json!({"added":1,"fonts":1}));
    failed_unchanged(
        &mut f,
        "add_fonts",
        json!({"fonts":[{"family":"Unsafe","url":"javascript:bad"}]}),
    );
    let n = root(
        &mut f,
        &b,
        "<div style='background:#123456;box-shadow:0 1px 2px #123456'>x</div>",
    );
    op(
        &mut f,
        "set_exports",
        json!({"nodeId":n["id"],"exports":[{"format":"png","scale":"2x"},{"format":"bad","scale":"bad"}]}),
    );
    assert_eq!(
        find(&f, id(&n)).unwrap()["exports"][1],
        json!({"format":"png","scale":"1x"})
    );
    let r = op(
        &mut f,
        "replace_color",
        json!({"nodeIds":[n["id"],n["children"][0]["id"]],"from":"#123456","to":"#ABCDEF"}),
    );
    assert_eq!(r["replaced"], 2);
    op(
        &mut f,
        "set_exports",
        json!({"nodeId":n["id"],"exports":[]}),
    );
    assert!(find(&f, id(&n)).unwrap().get("exports").is_none());
}
#[test]
fn exact_tree_import_preserves_fields_styles_text_svg() {
    let (mut f, _) = setup();
    let tree = json!({"type":"artboard","name":"Copy","styles":{"height":"fit-content","width":"200px","--weird":"\"A;B\"","transform":"scale(2)"},"jsxSize":false,"metadata":{"future":[1,2]},"children":[{"type":"text","name":"Message","text":" A\n\tB 😀 ","styles":{"fontFamily":"Brand, serif","color":"color(display-p3 1 0 0)"}},{"type":"svg","name":"Vector","styles":{},"styleSize":false,"svgMarkup":"<svg width='20' height='30'><defs><clipPath id='clip'><rect width='10' height='10'/></clipPath></defs><path clip-path='url(#clip)' d='M0 0'/></svg>"}]});
    let r = op(&mut f, "import_tree", json!({"artboards":[tree]}));
    let n = find(&f, r["artboardIds"][0].as_str().unwrap()).unwrap();
    assert_eq!(n["metadata"], tree["metadata"]);
    assert_eq!(n["styles"], tree["styles"]);
    assert_eq!(n["jsxSize"], false);
    assert_eq!(n["children"][0]["text"], tree["children"][0]["text"]);
    assert_eq!(n["children"][1]["styles"]["width"], "20px");
    assert_eq!(r["nodeCount"], 3);
}
#[test]
fn replacement_and_detached_import_failure_are_atomic() {
    let (mut f, b) = setup();
    let n = root(&mut f, &b, "<div>old</div>");
    failed_unchanged(
        &mut f,
        "write_html",
        json!({"targetNodeId":n["id"],"mode":"replace","html":"<script>bad()</script>"}),
    );
    let r = op(
        &mut f,
        "write_html",
        json!({"targetNodeId":n["id"],"mode":"replace","html":"<p>new</p><p>next</p>"}),
    );
    assert_eq!(r["createdNodes"].as_array().unwrap().len(), 2);
    assert!(find(&f, id(&n)).is_none());
    let before = f.clone();
    assert!(import_html(&mut f, "<svg><g id='a'></g><g id='a'></g></svg>").is_err());
    assert_eq!(f, before);
}
#[test]
fn imported_ids_skip_legacy_and_synced_collisions() {
    let (mut f, b) = setup();
    f["nextId"] = json!(1);
    let n = root(&mut f, &b, "<div>x</div>");
    assert_ne!(id(&n), b);
    assert_eq!(id(&n), "2-0");
    let p = op(&mut f, "create_page", json!({}));
    assert_ne!(p["pageId"], "p-1-0");
}
#[test]
fn malformed_arguments_and_unknown_operations_do_not_panic() {
    let (mut f, b) = setup();
    for (name, args) in [
        ("rename_nodes", json!({})),
        ("create_artboard", json!({"styles":[]})),
        ("group_nodes", json!({"nodeIds":[]})),
        (
            "move_nodes",
            json!({"moves":[{"nodeId":b,"parentId":"root","index":-1}]}),
        ),
        (
            "update_styles",
            json!({"updates":[{"nodeIds":[b],"styles":{"width":{}}}]}),
        ),
        ("not_real", json!({})),
        ("create_page", Value::Null),
    ] {
        failed_unchanged(&mut f, name, args);
    }
}

#[test]
fn full_html_body_styles_and_text_resets_survive() {
    let (mut f, b) = setup();
    let n = root(&mut f, &b, "<!doctype html><html><head><style>body { background: #123; font-size: 24px; color: red; font-style: italic } .normal { font-style: normal }</style></head><body><div class='normal'>Hello</div></body></html>");
    assert_eq!(n["styles"]["backgroundColor"], "#112233");
    assert_eq!(n["children"][0]["styles"]["fontSize"], "24px");
    assert_eq!(n["children"][0]["styles"]["fontStyle"], "normal");
}
#[test]
fn move_text_to_page_preserves_editable_content() {
    let (mut f, b) = setup();
    let text = root(&mut f, &b, "<p style='color:red'>Keep me</p>");
    op(
        &mut f,
        "move_nodes",
        json!({"moves":[{"nodeId":text["id"],"parentId":"root","worldX":20,"worldY":30}]}),
    );
    let board = find(&f, id(&text)).unwrap();
    assert_eq!(board["type"], "artboard");
    assert_eq!(board["children"][0]["text"], "Keep me");
    assert_eq!(board["children"][0]["styles"]["color"], "#FF0000");
    assert_ne!(board["children"][0]["id"], text["id"]);
}
#[test]
fn svg_stylesheet_paint_and_typography_are_preserved() {
    let (mut f, b) = setup();
    let svg = root(&mut f, &b, "<svg style='color:blue;font-family:Georgia'><style>.shape { fill: red; stroke-width: 2 }</style><path class='shape' d='M0 0h10'/><text x='1'>Label</text></svg>");
    assert_eq!(svg["styles"]["fontFamily"], "Georgia");
    assert!(svg["children"][0]["attrs"]
        .as_array()
        .unwrap()
        .contains(&json!(["fill", "#FF0000"])));
    op(
        &mut f,
        "update_styles",
        json!({"updates":[{"nodeIds":[svg["children"][1]["id"]],"styles":{"fontSize":"20px","color":"green"}}]}),
    );
    assert_eq!(
        find(&f, svg["children"][1]["id"].as_str().unwrap()).unwrap()["styles"]["fontSize"],
        "20px"
    );
}

#[test]
fn later_shorthands_reset_stored_longhands_without_stale_styles() {
    let (mut f, b) = setup();
    let n=root(&mut f,&b,"<div style='padding-left:30px;border-left:2px solid red;transform:rotate(20deg);background-image:url(https://example.com/a.png)'>x</div>");
    op(
        &mut f,
        "update_styles",
        json!({"updates":[{"nodeIds":[n["id"]],"styles":{"padding":"10px","border":"none","transform":"none","background":"blue"}}]}),
    );
    let st = &find(&f, id(&n)).unwrap()["styles"];
    assert_eq!(st["padding"], "10px");
    assert_eq!(st["backgroundColor"], "#0000FF");
    for key in [
        "paddingLeft",
        "borderLeftWidth",
        "borderLeftColor",
        "backgroundImage",
        "rotate",
        "transformOrigin",
    ] {
        assert!(st.get(key).is_none(), "stale {key}: {st}");
    }
    assert_eq!(st["transform"], "none");
    let n=root(&mut f,&b,"<div style='border-left:2px solid red;border:1px solid blue;padding-left:20px;padding:2px'>x</div>");
    assert_eq!(n["styles"]["padding"], "2px");
    assert!(n["styles"].get("borderLeftWidth").is_none());
}
#[test]
fn excessively_nested_css_and_html_fail_without_state_changes() {
    let (mut f, b) = setup();
    let nested = format!("{}1px{}", "calc(".repeat(200), ")".repeat(200));
    failed_unchanged(
        &mut f,
        "update_styles",
        json!({"updates":[{"nodeIds":[b],"styles":{"width":nested}}]}),
    );
    let html = format!("{}text{}", "<div>".repeat(125), "</div>".repeat(125));
    failed_unchanged(&mut f, "write_html", json!({"targetNodeId":b,"html":html}));
}

#[test]
fn explicit_origins_independent_transforms_and_named_text_are_kept() {
    let styles = json!({"transformOrigin":"10% 20%","rotate":"30deg","transform":"scale(2)"});
    let normalized = try_normalize_styles(&styles).unwrap();
    assert_eq!(normalized["transformOrigin"], "10% 20%");
    assert_eq!(normalized["transform"], "scale(2)");
    assert_eq!(normalized["rotate"], "30deg");
    let (mut f, b) = setup();
    let n=root(&mut f,&b,"<div layer-name='Headline' style='transform-origin:10% 20%;rotate:30deg;transform:scale(2)'>&nbsp;Hello&nbsp;</div>");
    assert_eq!(n["text"], "\u{a0}Hello\u{a0}");
    assert_eq!(n["styles"]["transformOrigin"], "10% 20%");
    assert_eq!(n["styles"]["rotate"], "30deg");
    op(
        &mut f,
        "set_text_content",
        json!({"updates":[{"nodeId":n["id"],"textContent":"Updated"}]}),
    );
    assert_eq!(find(&f, id(&n)).unwrap()["name"], "Headline");
}
#[test]
fn svg_current_color_inherits_and_unsupported_text_paths_fail() {
    let (mut f, b) = setup();
    let n = root(
        &mut f,
        &b,
        "<div style='color:red'><svg><path fill='currentColor' d='M0 0'/></svg></div>",
    );
    assert_eq!(n["children"][0]["styles"]["color"], "#FF0000");
    failed_unchanged(
        &mut f,
        "write_html",
        json!({"targetNodeId":b,"html":"<svg><text><textPath href='#shape'>Text</textPath></text></svg>"}),
    );
    failed_unchanged(
        &mut f,
        "import_tree",
        json!({"artboards":[{"type":"frame","name":"Bad","children":{}}]}),
    );
}
