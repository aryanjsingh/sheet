//! MCP stdio transport for clients which cannot connect directly to Sheet over HTTP.
//! Protocol messages are the only content on stdout. This executable requires no Node.
use reqwest::{blocking::Client, redirect::Policy};
use serde_json::{json, Value};
use std::{
    io::{self, BufRead, Write},
    time::Duration,
};

fn main() {
    if let Err(error) = run() {
        eprintln!("Sheet MCP: {error}");
        std::process::exit(1);
    }
}
fn run() -> Result<(), Box<dyn std::error::Error>> {
    let mut base = std::env::var("SHEET_URL").unwrap_or_else(|_| "http://127.0.0.1:4317".into());
    let mut args = std::env::args().skip(1);
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--url" => base = args.next().ok_or("--url needs an HTTP URL")?,
            "--help" | "-h" => {
                eprintln!("Usage: sheet-mcp [--url http://127.0.0.1:4317]");
                return Ok(());
            }
            _ => return Err(format!("Unknown option: {arg}").into()),
        }
    }
    let mut url = reqwest::Url::parse(&base)?;
    if !matches!(url.scheme(), "http" | "https")
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err("Use an HTTP(S) URL without embedded credentials".into());
    }
    url.set_path("/mcp");
    url.set_query(None);
    url.set_fragment(None);
    let client = Client::builder()
        .timeout(Duration::from_secs(120))
        .redirect(Policy::none())
        .build()?;
    let mut out = io::stdout().lock();
    for line in io::stdin().lock().lines() {
        let line = line?;
        if line.trim().is_empty() {
            continue;
        }
        if line.len() > 12_000_000 {
            writeln!(
                out,
                "{}",
                rpc_error(Value::Null, -32700, "Request exceeds 12 MB")
            )?;
            out.flush()?;
            continue;
        }
        let request: Value = match serde_json::from_str(&line) {
            Ok(v) => v,
            Err(_) => {
                writeln!(out, "{}", rpc_error(Value::Null, -32700, "Parse error"))?;
                out.flush()?;
                continue;
            }
        };
        if request["jsonrpc"] != "2.0" || !request["method"].is_string() {
            writeln!(
                out,
                "{}",
                rpc_error(request["id"].clone(), -32600, "Invalid JSON-RPC request")
            )?;
            out.flush()?;
            continue;
        }
        let has_id = request.get("id").is_some();
        let reply = client
            .post(url.clone())
            .header("Accept", "application/json, text/event-stream")
            .header("MCP-Protocol-Version", "2025-03-26")
            .json(&request)
            .send();
        if !has_id {
            continue;
        }
        let response = match reply {
            Ok(response) if response.status().is_success() => {
                response.json::<Value>().unwrap_or_else(|_| {
                    rpc_error(
                        request["id"].clone(),
                        -32603,
                        "Sheet returned an invalid JSON response",
                    )
                })
            }
            Ok(response) => rpc_error(
                request["id"].clone(),
                -32603,
                &format!("Sheet returned HTTP {}", response.status().as_u16()),
            ),
            Err(_) => rpc_error(
                request["id"].clone(),
                -32001,
                &format!(
                    "Sheet is unavailable at {}. Open the Sheet app first.",
                    url.origin().ascii_serialization()
                ),
            ),
        };
        writeln!(out, "{response}")?;
        out.flush()?;
    }
    Ok(())
}
fn rpc_error(id: Value, code: i32, message: &str) -> Value {
    json!({"jsonrpc":"2.0","id":id,"error":{"code":code,"message":message}})
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn failures_preserve_request_ids_and_use_protocol_errors() {
        let value = rpc_error(json!("request-4"), -32001, "Unavailable");
        assert_eq!(value["id"], "request-4");
        assert_eq!(value["jsonrpc"], "2.0");
        assert!(value.get("result").is_none());
        assert_eq!(value["error"]["code"], -32001);
    }
}
