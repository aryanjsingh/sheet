//! Stateless JSON-RPC transport and validation of the shipped MCP schemas.
use crate::{tools, AppState};
use serde_json::{json, Value};
use std::sync::OnceLock;

pub const INSTRUCTIONS: &str = include_str!("instructions.txt");
pub fn definitions() -> &'static Vec<Value> {
    static TOOLS: OnceLock<Vec<Value>> = OnceLock::new();
    TOOLS.get_or_init(|| {
        let mut tools: Vec<Value> =
            serde_json::from_str(include_str!("../../../src/server/tool-schemas.json"))
                .expect("tool schemas");
        let descriptions: Value = serde_json::from_str(include_str!("tool-descriptions.json"))
            .expect("tool descriptions");
        for t in &mut tools {
            t["description"] = descriptions[t["name"].as_str().unwrap()].clone();
        }
        tools
    })
}
pub fn validate(schema: &Value, value: &Value, path: &str) -> Result<(), String> {
    if schema == &Value::Bool(false) {
        return Err(format!("{path} is not permitted"));
    }
    if let Some(options) = schema["anyOf"].as_array() {
        if !options.iter().any(|s| validate(s, value, path).is_ok()) {
            return Err(format!("{path} must match an allowed argument shape"));
        }
    }
    if let Some(t) = schema["type"].as_str() {
        let valid = match t {
            "object" => value.is_object(),
            "array" => value.is_array(),
            "string" => value.is_string(),
            "number" => value.is_number(),
            "integer" => {
                value.as_i64().is_some()
                    || value.as_u64().is_some()
                    || value.as_f64().is_some_and(|v| v.fract() == 0.)
            }
            "boolean" => value.is_boolean(),
            "null" => value.is_null(),
            _ => false,
        };
        if !valid {
            return Err(format!("{path} must be {t}"));
        }
    }
    if let Some(choices) = schema["enum"].as_array() {
        if !choices.contains(value) {
            return Err(format!("{path} must be one of {choices:?}"));
        }
    }
    if schema.get("const").is_some_and(|v| v != value) {
        return Err(format!("{path} must equal {}", schema["const"]));
    }
    if let Some(n) = value.as_f64() {
        if schema["minimum"].as_f64().is_some_and(|min| n < min)
            || schema["maximum"].as_f64().is_some_and(|max| n > max)
        {
            return Err(format!("{path} is outside the allowed range"));
        }
    }
    if let Some(s) = value.as_str() {
        let len = s.chars().count() as u64;
        if schema["minLength"].as_u64().is_some_and(|n| len < n)
            || schema["maxLength"].as_u64().is_some_and(|n| len > n)
        {
            return Err(format!("{path} has an invalid length"));
        }
        if let Some(pattern) = schema["pattern"].as_str() {
            let re = regex::Regex::new(pattern).map_err(|e| e.to_string())?;
            if !re.is_match(s) {
                return Err(format!("{path} must match {pattern}"));
            }
        }
    }
    if let Some(items) = value.as_array() {
        if schema["minItems"]
            .as_u64()
            .is_some_and(|n| items.len() < (n as usize))
        {
            return Err(format!("{path} has too few items"));
        }
        if let Some(s) = schema.get("items") {
            for (i, v) in items.iter().enumerate() {
                validate(s, v, &format!("{path}[{i}]"))?;
            }
        }
    }
    if let Some(object) = value.as_object() {
        for key in crate::workspace::array(&schema["required"]) {
            let key = key.as_str().unwrap_or("");
            if !object.contains_key(key) {
                return Err(format!("{path} must have required property '{key}'"));
            }
        }
        for (key, v) in object {
            if let Some(s) = schema.get("propertyNames") {
                validate(s, &json!(key), path)?;
            }
            if let Some(s) = schema["properties"].get(key) {
                validate(s, v, &format!("{path}.{key}"))?;
            } else if let Some(s) = schema.get("additionalProperties") {
                if s == &Value::Bool(false) {
                    return Err(format!("{path} has unknown property '{key}'"));
                }
                if s.is_object() {
                    validate(s, v, &format!("{path}.{key}"))?;
                }
            }
        }
    }
    Ok(())
}
pub async fn call_tool(
    state: &AppState,
    name: &str,
    mut args: Value,
    source: &str,
) -> Result<Value, String> {
    let def = definitions()
        .iter()
        .find(|t| t["name"] == name)
        .ok_or_else(|| format!("Unknown tool: {name}"))?;
    if !args.is_object() {
        return Err(format!(
            "Invalid arguments for {name}: arguments must be an object"
        ));
    }
    let schema = &def["inputSchema"];
    if schema["properties"].get("fileId").is_some() {
        if name != "open_file"
            && (args.get("fileId").is_none()
                || args["fileId"].is_null()
                || args["fileId"].as_str() == Some(""))
        {
            let id = state.workspace.lock().await.resolve_id(None)?;
            args["fileId"] = json!(id);
        }
    } else {
        args.as_object_mut().unwrap().remove("fileId");
    }
    validate(schema, &args, "arguments")
        .map_err(|e| format!("Invalid arguments for {name}: {e}"))?;
    let start = std::time::Instant::now();
    let result = match tools::call(state, name, &args, source).await {
        Ok(content) => state.settle_sync().await.map(|_| content),
        Err(e) => Err(e),
    };
    if source == "agent" {
        let mut entry = json!({"name":name,"source":source,"ms":start.elapsed().as_millis()});
        if let Err(ref e) = result {
            entry["error"] = json!(e);
        }
        state.workspace.lock().await.log(entry);
    }
    result.map(|content| json!({"content":content}))
}
pub async fn dispatch(state: &AppState, request: Value) -> Option<Value> {
    let id = request.get("id").cloned().unwrap_or(Value::Null);
    let error = |code: i32, message: &str| {
        Some(json!({"jsonrpc":"2.0","id":id,"error":{"code":code,"message":message}}))
    };
    if !request.is_object()
        || request["jsonrpc"] != "2.0"
        || request["method"].as_str().is_none()
        || (request.get("id").is_some() && !(id.is_string() || id.is_number() || id.is_null()))
    {
        return error(-32600, "Invalid Request");
    }
    let method = request["method"].as_str().unwrap();
    if request.get("id").is_none() {
        return None;
    }
    let result = match method {
        "initialize" => {
            let requested = request["params"]["protocolVersion"].as_str().unwrap_or("");
            let supported = ["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"];
            json!({"protocolVersion":if supported.contains(&requested){requested}else{"2025-11-25"},"capabilities":{"tools":{}},"serverInfo":{"name":"sheet","version":env!("CARGO_PKG_VERSION")},"instructions":INSTRUCTIONS})
        }
        "ping" => json!({}),
        "tools/list" => json!({"tools":definitions()}),
        "tools/call" => {
            let Some(name) = request["params"]["name"].as_str() else {
                return error(-32602, "Missing tool name");
            };
            match call_tool(
                state,
                name,
                request["params"]
                    .get("arguments")
                    .cloned()
                    .unwrap_or(json!({})),
                "agent",
            )
            .await
            {
                Ok(result) => result,
                Err(e) => json!({"isError":true,"content":[{"type":"text","text":e}]}),
            }
        }
        _ => return error(-32601, "Method not found"),
    };
    Some(json!({"jsonrpc":"2.0","id":id,"result":result}))
}
