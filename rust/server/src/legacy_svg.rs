//! Lossless migration of pre-schema-7 SVG drawings into editable drawing layers.
use serde_json::Value;

pub fn migrate(file: &mut Value) -> Result<(), String> {
    let mut draft = file.clone();
    migrate_in_place(&mut draft)?;
    *file = draft;
    Ok(())
}
fn migrate_in_place(file: &mut Value) -> Result<(), String> {
    let legacy: Vec<Value> = sheet_core::walk(file).into_iter()
        .filter(|n| n["type"] == "svg" && n["svg"].get("inner").is_some()).cloned().collect();
    for old in legacy {
        let id = old["id"].as_str().ok_or("Legacy SVG has no layer ID")?;
        let attrs = old["svg"]["attrs"].as_str().unwrap_or("");
        let inner = old["svg"]["inner"].as_str().ok_or("Legacy SVG markup is not text")?;
        let size = if old["svg"]["styleSize"] == true { String::new() } else {
            let dimension = |key: &str| old["styles"][key].as_str().unwrap_or("").trim_end_matches("px").parse::<f64>().ok().filter(|n| n.is_finite() && *n > 0.).map(|n| n.to_string()).unwrap_or_default();
            format!(" width=\"{}\" height=\"{}\"", dimension("width"), dimension("height"))
        };
        let markup = format!("<svg{size} {attrs}>{inner}</svg>");
        let mut imported = sheet_core::import_html_preserving_svg_ids(file, &markup)
            .map_err(|e| format!("Could not migrate SVG layer {id}; the original file was retained: {e}"))?;
        let fresh = imported.iter_mut().find(|n| n["type"] == "svg").ok_or_else(|| format!("SVG layer {id} could not be migrated without losing its drawing"))?;
        if old["svg"].get("rootOrder").is_some() { fresh["svg"]["rootOrder"] = old["svg"]["rootOrder"].clone(); }
        if old["svg"]["styleSize"] == true { fresh["svg"]["styleSize"] = Value::Bool(true); }
        let node = find_mut(file, id).ok_or_else(|| format!("SVG layer {id} disappeared during migration"))?;
        node["svg"] = fresh["svg"].clone();
        node["children"] = fresh["children"].clone();
    }
    Ok(())
}
fn find_mut<'a>(value: &'a mut Value, id: &str) -> Option<&'a mut Value> {
    if value["id"].as_str() == Some(id) { return Some(value); }
    for (key, children) in value.as_object_mut()? {
        if key != "pages" && key != "children" { continue; }
        for child in children.as_array_mut()? {
            if let Some(found) = find_mut(child, id) { return Some(found); }
        }
    }
    None
}
#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test] fn legacy_drawing_survives_migration_and_reload() {
        let mut file=sheet_core::new_file("Legacy");
        file["schema"]=json!(6);
        file["pages"][0]["children"]=json!([{"id":"old-svg","type":"svg","name":"Logo","styles":{"width":"80px","height":"80px"},"children":[],"svg":{"attrs":"viewBox=\"0 0 80 80\"","inner":"<circle cx=\"40\" cy=\"40\" r=\"32\" fill=\"#123456\"/>"}}]);
        migrate(&mut file).unwrap();
        let drawing=sheet_core::find(&file,"old-svg").unwrap();
        assert!(!drawing["children"].as_array().unwrap().is_empty());
        assert!(drawing["svg"].get("inner").is_none());
        let saved=serde_json::to_string(&file).unwrap();
        let reopened:Value=serde_json::from_str(&saved).unwrap();
        assert!(sheet_core::render::render_document(&reopened,"old-svg").unwrap().contains("circle"));
    }

    #[test] fn migration_preserves_fragment_ids_and_root_metadata() {
        let mut file = sheet_core::new_file("Legacy references");
        file["schema"] = json!(6);
        let root_order = json!([["viewBox","0 0 80 80"],["clip-path","url(#clip)"]]);
        let styles = json!({"width":"80px","height":"80px","fill":"url(#paint)"});
        file["pages"][0]["children"] = json!([{
            "id":"old-svg","type":"svg","name":"Logo","styles":styles,"children":[],
            "extension":{"keep":true},"svg":{
                "attrs":"viewBox=\"0 0 80 80\" clip-path=\"url(#clip)\"",
                "rootOrder":root_order,"styleSize":true,
                "inner":"<defs><linearGradient id=\"paint\"><stop offset=\"0\" stop-color=\"red\"/></linearGradient><clipPath id=\"clip\"><rect width=\"80\" height=\"80\"/></clipPath></defs><circle id=\"drawing\" cx=\"40\" cy=\"40\" r=\"32\" fill=\"url(#paint)\"/><use href=\"#drawing\"/>"
            }
        }]);
        migrate(&mut file).unwrap();
        let node = sheet_core::find(&file,"old-svg").unwrap();
        assert_eq!(node["styles"],styles);
        assert_eq!(node["svg"]["rootOrder"],root_order);
        assert_eq!(node["svg"]["styleSize"],true);
        assert_eq!(node["extension"],json!({"keep":true}));
        let markup = sheet_core::render::render_document(&file,"old-svg").unwrap();
        for fragment in ["id=\"paint\"", "id=\"clip\"", "id=\"drawing\"", "href=\"#drawing\"", "url(#paint)", "url(#clip)"] {
            assert!(markup.contains(fragment), "Missing preserved SVG reference: {fragment}");
        }
        let jsx = sheet_core::render::to_jsx(&file,"old-svg").unwrap();
        assert!(jsx.contains("url(#clip)"));
        assert!(jsx.contains("id=\"clip\""));
    }

    #[test] fn failed_migration_rolls_back_all_drawings_and_id_allocation() {
        let mut file = sheet_core::new_file("Atomic migration");
        file["schema"] = json!(6);
        file["pages"][0]["children"] = json!([
            {"id":"first","type":"svg","styles":{},"children":[],"svg":{"inner":"<circle r=\"10\"/>"}},
            {"id":"second","type":"svg","styles":{},"children":[],"svg":{"inner":"<rect id=\"duplicate\"/><circle id=\"duplicate\"/>"}}
        ]);
        let before = file.clone();
        assert!(migrate(&mut file).is_err());
        assert_eq!(file,before);
    }

    #[test] fn regular_import_still_namespaces_svg_fragments() {
        let markup = "<svg><defs><clipPath id=\"clip\"><rect width=\"10\" height=\"10\"/></clipPath></defs><circle clip-path=\"url(#clip)\" r=\"10\"/></svg>";
        let mut file = sheet_core::new_file("Imports");
        let ordinary = sheet_core::import_html(&mut file,markup).unwrap();
        assert!(!ordinary[0]["svg"]["defs"].as_str().unwrap().contains("id=\"clip\""));
        let preserved = sheet_core::import_html_preserving_svg_ids(&mut file,markup).unwrap();
        assert!(preserved[0]["svg"]["defs"].as_str().unwrap().contains("id=\"clip\""));
    }
}
