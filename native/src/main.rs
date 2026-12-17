//! Native helper of appium-linux-driver.
//!
//! Speaks newline-delimited JSON-RPC on stdin/stdout (see `lib/helper/protocol.ts`); logs go to stderr.
//! Input injection (libei) lives in `input`; screen capture (PipeWire) and KWin's `fake_input` are planned.
//! They hand out file descriptors, which Node.js cannot receive.

mod input;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::io::{self, BufRead, Read, Write};

use input::{Input, InputError};

const PROTOCOL_VERSION: u32 = 1;
const ERROR_METHOD_NOT_FOUND: i32 = -32601;
const ERROR_INVALID_PARAMS: i32 = -32602;
const ERROR_INTERNAL: i32 = -32603;
/// The session has no compositor channel for the request (JSON-RPC server error range)
const ERROR_UNAVAILABLE: i32 = -32001;
const ERROR_PARSE: i32 = -32700;

#[derive(Deserialize)]
struct Request {
    id: u64,
    method: String,
    #[serde(default)]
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

fn handle(input: &mut Input, req: &Request) -> Result<Value, RpcError> {
    match req.method.as_str() {
        "ping" => Ok(json!({ "pong": true })),
        "version" => {
            Ok(json!({ "version": env!("CARGO_PKG_VERSION"), "protocol": PROTOCOL_VERSION }))
        }
        method if input::handles(method) => input.call(method, &req.params).map_err(|e| match e {
            InputError::Unavailable(message) => RpcError {
                code: ERROR_UNAVAILABLE,
                message,
            },
            InputError::MethodNotFound(message) => RpcError {
                code: ERROR_METHOD_NOT_FOUND,
                message,
            },
            InputError::InvalidParams(message) => RpcError {
                code: ERROR_INVALID_PARAMS,
                message,
            },
            InputError::Failed(message) => RpcError {
                code: ERROR_INTERNAL,
                message,
            },
        }),
        // Reserved namespace: `capture.*` (PipeWire)
        other => Err(RpcError {
            code: ERROR_METHOD_NOT_FOUND,
            message: format!("method '{other}' is not implemented"),
        }),
    }
}

/// Processes one input line and returns the response line, if any
fn process_line(input: &mut Input, line: &str) -> Option<String> {
    if line.trim().is_empty() {
        return None;
    }
    let response = match serde_json::from_str::<Request>(line) {
        Ok(req) => match handle(input, &req) {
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

/// A request line longer than this is refused, so that a client cannot make the helper buffer without end
const MAX_LINE_BYTES: u64 = 1 << 20;

enum Line {
    Text(String),
    TooLong,
    Eof,
}

/// Reads one line of at most `MAX_LINE_BYTES`; the rest of a longer one is skipped
fn read_line(reader: &mut impl BufRead, buf: &mut Vec<u8>) -> io::Result<Line> {
    buf.clear();
    let read = reader
        .by_ref()
        .take(MAX_LINE_BYTES + 1)
        .read_until(b'\n', buf)?;
    if read == 0 {
        return Ok(Line::Eof);
    }
    if buf.len() as u64 > MAX_LINE_BYTES && buf.last() != Some(&b'\n') {
        loop {
            buf.clear();
            let read = reader
                .by_ref()
                .take(MAX_LINE_BYTES)
                .read_until(b'\n', buf)?;
            if read == 0 || buf.last() == Some(&b'\n') {
                break;
            }
        }
        return Ok(Line::TooLong);
    }
    Ok(Line::Text(String::from_utf8_lossy(buf).into_owned()))
}

fn too_long_response() -> String {
    let response = Response {
        id: 0,
        result: None,
        error: Some(RpcError {
            code: ERROR_PARSE,
            message: format!("the request is longer than {MAX_LINE_BYTES} bytes"),
        }),
    };
    serde_json::to_string(&response).expect("responses are serializable")
}

fn main() {
    let mut stdin = io::stdin().lock();
    let mut stdout = io::stdout().lock();
    let mut input = Input::new();
    let mut buf = Vec::new();
    loop {
        let out = match read_line(&mut stdin, &mut buf) {
            Ok(Line::Text(line)) => process_line(&mut input, &line),
            Ok(Line::TooLong) => Some(too_long_response()),
            Ok(Line::Eof) | Err(_) => break,
        };
        if let Some(out) = out {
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
        let mut input = Input::new();
        serde_json::from_str(&process_line(&mut input, line).expect("a response")).unwrap()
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
    fn reports_an_unknown_input_method_as_not_found() {
        let v = run(r#"{"id":4,"method":"input.nope"}"#);
        assert_eq!(v["error"]["code"], ERROR_METHOD_NOT_FOUND);
    }

    #[test]
    fn reads_lines_and_skips_the_excess_of_a_long_one() {
        let long = "x".repeat(MAX_LINE_BYTES as usize + 10);
        let data = format!("first\n{long}\nsecond\n");
        let mut reader = io::Cursor::new(data.into_bytes());
        let mut buf = Vec::new();
        let mut next = |reader: &mut io::Cursor<Vec<u8>>| read_line(reader, &mut buf).unwrap();
        assert!(matches!(next(&mut reader), Line::Text(t) if t == "first\n"));
        assert!(matches!(next(&mut reader), Line::TooLong));
        assert!(matches!(next(&mut reader), Line::Text(t) if t == "second\n"));
        assert!(matches!(next(&mut reader), Line::Eof));
    }

    #[test]
    fn rejects_unknown_methods() {
        let v = run(r#"{"id":3,"method":"capture.screenshot"}"#);
        assert_eq!(v["error"]["code"], ERROR_METHOD_NOT_FOUND);
    }

    #[test]
    fn reports_garbage_without_crashing() {
        let v = run("not json");
        assert_eq!(v["error"]["code"], ERROR_PARSE);
    }

    #[test]
    fn ignores_blank_lines() {
        assert!(process_line(&mut Input::new(), "  ").is_none());
    }
}
