//! The wire of the streamer: newline-delimited JSON on stdin/stdout, like the helper's (see `lib/helper/protocol.ts`).
//! A request has an `id` and is answered with a response of that `id`. What a stream produces comes as notifications,
//! which have no `id`: `unit` (a picture or a piece of video, later also of audio), `format` (the size of the pictures
//! changed) and `ended`. Every notification names its stream, so that one connection can carry several tracks.

use std::io::{self, Write};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

/// The version of this protocol; the driver checks it with `version`
pub const PROTOCOL_VERSION: u32 = 1;

pub const ERROR_PARSE: i32 = -32700;
pub const ERROR_METHOD_NOT_FOUND: i32 = -32601;
pub const ERROR_INVALID_PARAMS: i32 = -32602;
pub const ERROR_INTERNAL: i32 = -32603;
/// The session has no way to stream the screen (no compositor channel, no PipeWire, the compositor refuses)
pub const ERROR_UNAVAILABLE: i32 = -32001;

#[derive(Deserialize)]
pub struct Request {
    pub id: u64,
    pub method: String,
    #[serde(default)]
    pub params: Value,
}

#[derive(Serialize, Debug)]
pub struct RpcError {
    pub code: i32,
    pub message: String,
}

pub fn rpc_error(code: i32, message: impl Into<String>) -> RpcError {
    RpcError {
        code,
        message: message.into(),
    }
}

#[derive(Serialize)]
struct Response {
    id: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    result: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<RpcError>,
}

/// What a line of input is
pub enum Parsed {
    Blank,
    /// Not a request: the answer that says so
    Invalid(String),
    Request(Request),
}

pub fn parse_line(line: &str) -> Parsed {
    if line.trim().is_empty() {
        return Parsed::Blank;
    }
    match serde_json::from_str::<Request>(line) {
        Ok(request) => Parsed::Request(request),
        Err(e) => Parsed::Invalid(respond(
            0,
            Err(rpc_error(ERROR_PARSE, format!("invalid request: {e}"))),
        )),
    }
}

/// @returns The response line for the outcome of a request
pub fn respond(id: u64, outcome: Result<Value, RpcError>) -> String {
    let response = match outcome {
        Ok(result) => Response {
            id,
            result: Some(result),
            error: None,
        },
        Err(error) => Response {
            id,
            result: None,
            error: Some(error),
        },
    };
    serde_json::to_string(&response).expect("responses are serializable")
}

/// @returns A notification line: a message of the streamer that answers no request
pub fn notification(method: &str, params: Value) -> String {
    json!({"method": method, "params": params}).to_string()
}

/// Writes a line to stdout; the threads that write take turns. @returns false if the driver is gone.
pub fn emit(line: &str) -> bool {
    let mut out = io::stdout().lock();
    writeln!(out, "{line}").and_then(|()| out.flush()).is_ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn answers_with_the_id_and_the_result_or_the_error() {
        let ok: Value = serde_json::from_str(&respond(3, Ok(json!({"a": 1})))).unwrap();
        assert_eq!(ok, json!({"id": 3, "result": {"a": 1}}));
        let err: Value =
            serde_json::from_str(&respond(4, Err(rpc_error(ERROR_UNAVAILABLE, "no")))).unwrap();
        assert_eq!(
            err,
            json!({"id": 4, "error": {"code": -32001, "message": "no"}})
        );
    }

    #[test]
    fn tells_a_blank_line_a_request_and_garbage_apart() {
        assert!(matches!(parse_line("  "), Parsed::Blank));
        assert!(matches!(
            parse_line(r#"{"id":1,"method":"version"}"#),
            Parsed::Request(r) if r.id == 1 && r.method == "version" && r.params.is_null()
        ));
        let Parsed::Invalid(reply) = parse_line("nope") else {
            panic!("garbage is not a request")
        };
        let v: Value = serde_json::from_str(&reply).unwrap();
        assert_eq!(v["error"]["code"], ERROR_PARSE);
    }

    #[test]
    fn notifications_have_no_id() {
        let v: Value =
            serde_json::from_str(&notification("ended", json!({"stream": "s"}))).unwrap();
        assert_eq!(v, json!({"method": "ended", "params": {"stream": "s"}}));
    }
}
