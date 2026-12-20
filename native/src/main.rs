//! Native helper of appium-linux-driver.
//!
//! Speaks newline-delimited JSON-RPC on stdin/stdout (see `lib/helper/protocol.ts`); logs go to stderr.
//! Input injection (libei, KWin's `fake_input`) lives in `input`, window geometry (KWin scripting) in `window` and
//! screenshots in `capture`, the clipboard in `clipboard` and the monitors in `display`. Input and capture hand out file descriptors, which Node.js cannot receive.

mod capture;
mod clipboard;
mod compositor;
mod display;
mod input;
mod window;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::io::{self, BufRead, Read, Write};

use capture::{Capture, CaptureError};
use clipboard::{Clipboard, ClipboardError};
use display::{DisplayError, Displays};
use input::{Input, InputError};
use window::{WindowError, Windows};

const PROTOCOL_VERSION: u32 = 10;
const ERROR_METHOD_NOT_FOUND: i32 = -32601;
const ERROR_INVALID_PARAMS: i32 = -32602;
const ERROR_INTERNAL: i32 = -32603;
/// The session has no compositor channel for the request (JSON-RPC server error range)
const ERROR_UNAVAILABLE: i32 = -32001;
/// The window that the request names does not exist
const ERROR_NOT_FOUND: i32 = -32002;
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

/// The domains that answer requests, each with its own backend that is connected when a request needs it
struct Domains {
    input: Input,
    windows: Windows,
    capture: Capture,
    clipboard: Clipboard,
    displays: Displays,
}

impl Domains {
    fn new() -> Self {
        Self {
            input: Input::new(),
            windows: Windows::new(),
            capture: Capture::new(),
            clipboard: Clipboard::new(),
            displays: Displays::new(),
        }
    }
}

fn rpc_error(code: i32, message: String) -> RpcError {
    RpcError { code, message }
}

impl From<InputError> for RpcError {
    fn from(e: InputError) -> Self {
        match e {
            InputError::Unavailable(m) => rpc_error(ERROR_UNAVAILABLE, m),
            InputError::MethodNotFound(m) => rpc_error(ERROR_METHOD_NOT_FOUND, m),
            InputError::InvalidParams(m) => rpc_error(ERROR_INVALID_PARAMS, m),
            InputError::Failed(m) => rpc_error(ERROR_INTERNAL, m),
        }
    }
}

impl From<WindowError> for RpcError {
    fn from(e: WindowError) -> Self {
        match e {
            WindowError::Unavailable(m) => rpc_error(ERROR_UNAVAILABLE, m),
            WindowError::MethodNotFound(m) => rpc_error(ERROR_METHOD_NOT_FOUND, m),
            WindowError::InvalidParams(m) => rpc_error(ERROR_INVALID_PARAMS, m),
            WindowError::NotFound(m) => rpc_error(ERROR_NOT_FOUND, m),
            WindowError::Failed(m) => rpc_error(ERROR_INTERNAL, m),
        }
    }
}

impl From<CaptureError> for RpcError {
    fn from(e: CaptureError) -> Self {
        match e {
            CaptureError::Unavailable(m) => rpc_error(ERROR_UNAVAILABLE, m),
            CaptureError::MethodNotFound(m) => rpc_error(ERROR_METHOD_NOT_FOUND, m),
            CaptureError::InvalidParams(m) => rpc_error(ERROR_INVALID_PARAMS, m),
            CaptureError::NotFound(m) => rpc_error(ERROR_NOT_FOUND, m),
            CaptureError::Failed(m) | CaptureError::Disconnected(m) => rpc_error(ERROR_INTERNAL, m),
        }
    }
}

impl From<ClipboardError> for RpcError {
    fn from(e: ClipboardError) -> Self {
        match e {
            ClipboardError::Unavailable(m) => rpc_error(ERROR_UNAVAILABLE, m),
            ClipboardError::MethodNotFound(m) => rpc_error(ERROR_METHOD_NOT_FOUND, m),
            ClipboardError::InvalidParams(m) => rpc_error(ERROR_INVALID_PARAMS, m),
            ClipboardError::Failed(m) | ClipboardError::Disconnected(m) => {
                rpc_error(ERROR_INTERNAL, m)
            }
        }
    }
}

impl From<DisplayError> for RpcError {
    fn from(e: DisplayError) -> Self {
        match e {
            DisplayError::Unavailable(m) => rpc_error(ERROR_UNAVAILABLE, m),
            DisplayError::MethodNotFound(m) => rpc_error(ERROR_METHOD_NOT_FOUND, m),
            DisplayError::Failed(m) => rpc_error(ERROR_INTERNAL, m),
        }
    }
}

fn handle(domains: &mut Domains, req: &Request) -> Result<Value, RpcError> {
    match req.method.as_str() {
        "ping" => Ok(json!({ "pong": true })),
        "version" => {
            Ok(json!({ "version": env!("CARGO_PKG_VERSION"), "protocol": PROTOCOL_VERSION }))
        }
        method if input::handles(method) => Ok(domains.input.call(method, &req.params)?),
        method if window::handles(method) => Ok(domains.windows.call(method, &req.params)?),
        method if capture::handles(method) => Ok(domains.capture.call(method, &req.params)?),
        method if clipboard::handles(method) => Ok(domains.clipboard.call(method, &req.params)?),
        method if display::handles(method) => Ok(domains.displays.call(method, &req.params)?),
        other => Err(rpc_error(
            ERROR_METHOD_NOT_FOUND,
            format!("method '{other}' is not implemented"),
        )),
    }
}

/// Processes one input line and returns the response line, if any
fn process_line(domains: &mut Domains, line: &str) -> Option<String> {
    if line.trim().is_empty() {
        return None;
    }
    let response = match serde_json::from_str::<Request>(line) {
        Ok(req) => match handle(domains, &req) {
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
            error: Some(rpc_error(ERROR_PARSE, format!("invalid request: {e}"))),
        },
    };
    Some(serde_json::to_string(&response).expect("responses are serializable"))
}

/// A request line longer than this is refused, so that a client cannot make the helper buffer without end
const MAX_LINE_BYTES: u64 = 8 << 20;

enum Line {
    Text(String),
    /// The id that the line starts with, 0 if it does not
    TooLong(u64),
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
        let id = read_leading_id(buf);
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
        return Ok(Line::TooLong(id));
    }
    Ok(Line::Text(String::from_utf8_lossy(buf).into_owned()))
}

/// The number of `{"id":<number>` at the start of a request line, which the driver writes first; 0 if there is none
fn read_leading_id(line: &[u8]) -> u64 {
    let digits = line
        .strip_prefix(br#"{"id":"#)
        .map(|rest| rest.iter().take_while(|b| b.is_ascii_digit()).count());
    match digits {
        Some(count @ 1..=19) => std::str::from_utf8(&line[6..6 + count])
            .ok()
            .and_then(|n| n.parse().ok())
            .unwrap_or(0),
        _ => 0,
    }
}

/// The answer to a line that was too long to read. It carries the id of the request, so that the driver fails it at
/// once instead of waiting for its timeout.
fn too_long_response(id: u64) -> String {
    let response = Response {
        id,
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
    let mut domains = Domains::new();
    let mut buf = Vec::new();
    loop {
        let out = match read_line(&mut stdin, &mut buf) {
            Ok(Line::Text(line)) => process_line(&mut domains, &line),
            Ok(Line::TooLong(id)) => Some(too_long_response(id)),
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
        serde_json::from_str(&process_line(&mut Domains::new(), line).expect("a response")).unwrap()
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
        assert!(matches!(next(&mut reader), Line::TooLong(0)));
        assert!(matches!(next(&mut reader), Line::Text(t) if t == "second\n"));
        assert!(matches!(next(&mut reader), Line::Eof));
    }

    #[test]
    fn answers_a_line_that_is_too_long_with_its_id() {
        let long = "x".repeat(MAX_LINE_BYTES as usize + 10);
        let data = format!("{{\"id\":42,\"method\":\"m\",\"params\":\"{long}\"}}\n");
        let mut reader = io::Cursor::new(data.into_bytes());
        let line = read_line(&mut reader, &mut Vec::new()).unwrap();
        assert!(matches!(line, Line::TooLong(42)));
        let v: Value = serde_json::from_str(&too_long_response(42)).unwrap();
        assert_eq!(v["id"], 42);
        assert_eq!(v["error"]["code"], ERROR_PARSE);
    }

    #[test]
    fn reads_the_id_at_the_start_of_a_line() {
        assert_eq!(read_leading_id(br#"{"id":7,"method":"x"}"#), 7);
        assert_eq!(read_leading_id(br#"{"method":"x","id":7}"#), 0);
        assert_eq!(read_leading_id(br#"{"id":-1}"#), 0);
        assert_eq!(read_leading_id(br#"{"id":99999999999999999999}"#), 0);
        assert_eq!(read_leading_id(b""), 0);
    }

    #[test]
    fn reports_an_unknown_window_method_as_not_found() {
        let v = run(r#"{"id":5,"method":"window.nope"}"#);
        assert_eq!(v["error"]["code"], ERROR_METHOD_NOT_FOUND);
    }

    #[test]
    fn reports_invalid_window_params() {
        let v = run(r#"{"id":6,"method":"window.update","params":{"id":"{a}"}}"#);
        assert_eq!(v["error"]["code"], ERROR_INVALID_PARAMS);
    }

    #[test]
    fn rejects_unknown_methods() {
        let v = run(r#"{"id":3,"method":"nope"}"#);
        assert_eq!(v["error"]["code"], ERROR_METHOD_NOT_FOUND);
    }

    #[test]
    fn reports_an_unknown_capture_method_as_not_found() {
        let v = run(r#"{"id":7,"method":"capture.nope"}"#);
        assert_eq!(v["error"]["code"], ERROR_METHOD_NOT_FOUND);
    }

    #[test]
    fn reports_an_invalid_capture_area() {
        let v = run(
            r#"{"id":8,"method":"capture.screenshot","params":{"area":{"x":0,"y":0,"width":0,"height":5}}}"#,
        );
        assert_eq!(v["error"]["code"], ERROR_INVALID_PARAMS);
    }

    #[test]
    fn reports_an_unknown_clipboard_method_as_not_found() {
        let v = run(r#"{"id":9,"method":"clipboard.nope"}"#);
        assert_eq!(v["error"]["code"], ERROR_METHOD_NOT_FOUND);
    }

    #[test]
    fn reports_a_clipboard_text_with_a_nul_as_invalid() {
        let v = run(r#"{"id":10,"method":"clipboard.setText","params":{"text":"a\u0000b"}}"#);
        assert_eq!(v["error"]["code"], ERROR_INVALID_PARAMS);
    }

    #[test]
    fn reports_garbage_without_crashing() {
        let v = run("not json");
        assert_eq!(v["error"]["code"], ERROR_PARSE);
    }

    #[test]
    fn ignores_blank_lines() {
        assert!(process_line(&mut Domains::new(), "  ").is_none());
    }
}
