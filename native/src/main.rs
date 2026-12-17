//! Native helper of appium-linux-driver.
//!
//! Speaks newline-delimited JSON-RPC on stdin/stdout (see `lib/helper/protocol.ts`); logs go to stderr.
//! Input injection (libei), screen capture (PipeWire) and KWin's `fake_input` are planned here, because
//! they hand out file descriptors, which Node.js cannot receive. Only the protocol skeleton exists so far.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::io::{self, BufRead, Write};

const PROTOCOL_VERSION: u32 = 1;
const ERROR_METHOD_NOT_FOUND: i32 = -32601;
const ERROR_PARSE: i32 = -32700;

#[derive(Deserialize)]
struct Request {
    id: u64,
    method: String,
    #[serde(default)]
    #[allow(dead_code)]
    params: Value,
}

#[derive(Serialize)]
struct RpcError {
    code: i32,
    message: String,
}

#[derive(Serialize)]
struct Response {
    id: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    result: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<RpcError>,
}

fn handle(req: &Request) -> Result<Value, RpcError> {
    match req.method.as_str() {
        "ping" => Ok(json!({ "pong": true })),
        "version" => {
            Ok(json!({ "version": env!("CARGO_PKG_VERSION"), "protocol": PROTOCOL_VERSION }))
        }
        // Reserved namespaces: `input.*` (libei / fake_input) and `capture.*` (PipeWire)
        other => Err(RpcError {
            code: ERROR_METHOD_NOT_FOUND,
            message: format!("method '{other}' is not implemented"),
        }),
    }
}

/// Processes one input line and returns the response line, if any
fn process_line(line: &str) -> Option<String> {
    if line.trim().is_empty() {
        return None;
    }
    let response = match serde_json::from_str::<Request>(line) {
        Ok(req) => match handle(&req) {
            Ok(result) => Response {
                id: req.id,
                result: Some(result),
                error: None,
            },
            Err(error) => Response {
                id: req.id,
                result: None,
                error: Some(error),
            },
        },
        Err(e) => Response {
            id: 0,
            result: None,
            error: Some(RpcError {
                code: ERROR_PARSE,
                message: format!("invalid request: {e}"),
            }),
        },
    };
    Some(serde_json::to_string(&response).expect("responses are serializable"))
}

fn main() {
    let stdin = io::stdin();
    let mut stdout = io::stdout().lock();
    for line in stdin.lock().lines() {
        let Ok(line) = line else { break };
        if let Some(out) = process_line(&line) {
            if writeln!(stdout, "{out}")
                .and_then(|()| stdout.flush())
                .is_err()
            {
                break;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run(line: &str) -> Value {
        serde_json::from_str(&process_line(line).expect("a response")).unwrap()
    }

    #[test]
    fn answers_ping() {
        assert_eq!(
            run(r#"{"id":1,"method":"ping"}"#),
            json!({"id": 1, "result": {"pong": true}})
        );
    }

    #[test]
    fn reports_version_and_protocol() {
        let v = run(r#"{"id":2,"method":"version"}"#);
        assert_eq!(v["result"]["protocol"], PROTOCOL_VERSION);
        assert!(v["result"]["version"].is_string());
    }

    #[test]
    fn rejects_unknown_methods() {
        let v = run(r#"{"id":3,"method":"input.click"}"#);
        assert_eq!(v["error"]["code"], ERROR_METHOD_NOT_FOUND);
    }

    #[test]
    fn reports_garbage_without_crashing() {
        let v = run("not json");
        assert_eq!(v["error"]["code"], ERROR_PARSE);
    }

    #[test]
    fn ignores_blank_lines() {
        assert!(process_line("  ").is_none());
    }
}
