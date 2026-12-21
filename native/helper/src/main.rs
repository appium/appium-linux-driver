//! Native helper of appium-linux-driver.
//!
//! Speaks newline-delimited JSON-RPC on stdin/stdout (see `lib/helper/protocol.ts`); logs go to stderr.
//! Input injection (libei, KWin's `fake_input`) lives in `input`, window geometry (KWin scripting) in `window` and
//! screenshots in `capture`, the clipboard in `clipboard` and the monitors in `display`. Input and capture hand out file descriptors, which Node.js cannot receive.
//! The requests of `capture` run on a thread of their own, as a picture takes as long as the compositor needs, and the
//! others are answered meanwhile; so the answers do not come in the order of the requests, which the driver tells by `id`.

mod capture;
mod clipboard;
mod compositor;
mod display;
mod input;
mod window;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::io::{self, BufRead, Read, Write};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc::{self, Sender};
use std::sync::Arc;
use std::thread;

use capture::{Capture, CaptureError};
use clipboard::{Clipboard, ClipboardError};
use display::{DisplayError, Displays};
use input::{Input, InputError};
use window::{WindowError, Windows};

const PROTOCOL_VERSION: u32 = 11;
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

/// The domains that answer requests on the main thread, each with its own backend that is connected when a request
/// needs it. `capture` has a thread of its own.
struct Domains {
    input: Input,
    windows: Windows,
    clipboard: Clipboard,
    displays: Displays,
}

impl Domains {
    fn new() -> Self {
        Self {
            input: Input::new(),
            windows: Windows::new(),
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
        method if clipboard::handles(method) => Ok(domains.clipboard.call(method, &req.params)?),
        method if display::handles(method) => Ok(domains.displays.call(method, &req.params)?),
        other => Err(rpc_error(
            ERROR_METHOD_NOT_FOUND,
            format!("method '{other}' is not implemented"),
        )),
    }
}

/// What a line of input is
enum Parsed {
    Blank,
    /// Not a request: the answer that says so
    Invalid(String),
    Request(Request),
}

fn parse_line(line: &str) -> Parsed {
    if line.trim().is_empty() {
        return Parsed::Blank;
    }
    match serde_json::from_str::<Request>(line) {
        Ok(req) => Parsed::Request(req),
        Err(e) => Parsed::Invalid(encode(&Response {
            id: 0,
            result: None,
            error: Some(rpc_error(ERROR_PARSE, format!("invalid request: {e}"))),
        })),
    }
}

fn encode(response: &Response) -> String {
    serde_json::to_string(response).expect("responses are serializable")
}

/// @returns The response line for the outcome of a request
fn respond(id: u64, outcome: Result<Value, RpcError>) -> String {
    encode(&match outcome {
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
    })
}

/// Answers a request of the domains of the main thread
fn run_request(domains: &mut Domains, req: &Request) -> String {
    respond(req.id, handle(domains, req))
}

/// Answers a request of the capture domain
fn run_capture(capture: &mut Capture, req: &Request) -> String {
    respond(
        req.id,
        capture
            .call(&req.method, &req.params)
            .map_err(RpcError::from),
    )
}

/// Writes one line to stdout; the threads that answer take turns. @returns false if the driver is gone.
fn emit(line: &str) -> bool {
    let mut out = io::stdout().lock();
    writeln!(out, "{line}").and_then(|()| out.flush()).is_ok()
}

/// How many captures wait for the capture thread besides the one that it works on. A picture takes up to a second on a
/// large screen, so a queue without a limit would hold the requests of clients that have given up, and make the
/// others wait behind them; one that finds the queue full is answered at once.
const CAPTURE_QUEUE: usize = 16;
/// The same for the pictures of a stream, which come all the time and are worth nothing when late: fewer wait
const FRAME_QUEUE: usize = 2;

/// Counts the captures that the capture thread has not answered yet
#[derive(Clone, Default)]
struct Pending {
    all: Arc<AtomicUsize>,
    frames: Arc<AtomicUsize>,
}

impl Pending {
    /// @returns Whether the request is a picture for a stream
    fn is_frame(req: &Request) -> bool {
        req.method == "capture.screenshot"
            && req.params.get("format").and_then(Value::as_str) == Some("jpeg")
    }

    /// @returns Whether the capture may wait; if so, `leave` has to follow
    fn enter(&self, frame: bool) -> bool {
        if self.all.fetch_add(1, Ordering::SeqCst) > CAPTURE_QUEUE {
            self.all.fetch_sub(1, Ordering::SeqCst);
            return false;
        }
        if frame && self.frames.fetch_add(1, Ordering::SeqCst) > FRAME_QUEUE {
            self.frames.fetch_sub(1, Ordering::SeqCst);
            self.all.fetch_sub(1, Ordering::SeqCst);
            return false;
        }
        true
    }

    fn leave(&self, frame: bool) {
        self.all.fetch_sub(1, Ordering::SeqCst);
        if frame {
            self.frames.fetch_sub(1, Ordering::SeqCst);
        }
    }
}

/// Takes a place in `Pending` back when it goes out of scope, also if the request panics
struct Leave<'a>(&'a Pending, bool);

impl Drop for Leave<'_> {
    fn drop(&mut self) {
        self.0.leave(self.1);
    }
}

/// The requests of the capture domain on their way to the capture thread, as many as it may have
struct CaptureQueue {
    pending: Pending,
    worker: Sender<Request>,
}

impl CaptureQueue {
    fn start() -> Self {
        let pending = Pending::default();
        let answered = pending.clone();
        let worker = spawn_worker(
            "capture",
            Capture::new,
            move |capture, req| {
                let _leave = Leave(&answered, Pending::is_frame(req));
                run_capture(capture, req)
            },
            emit,
        );
        Self { pending, worker }
    }

    /// Hands the request to the capture thread, which answers it when the picture is taken.
    ///
    /// @returns The answer, if the request is refused: the queue is full, or the thread has stopped
    fn submit(&self, req: Request) -> Option<String> {
        let (id, frame) = (req.id, Pending::is_frame(&req));
        let refusal = if !self.pending.enter(frame) {
            "the helper is taking pictures already; try again"
        } else if self.worker.send(req).is_err() {
            self.pending.leave(frame);
            "the capture thread has stopped"
        } else {
            return None;
        };
        Some(respond(id, Err(rpc_error(ERROR_INTERNAL, refusal.into()))))
    }
}

/// Starts a thread that answers the requests that are sent to it, one after the other, in the order of arrival, with a state that it makes
/// itself (the backends are not `Send`). A request that panics is answered with an error, and the state is made again.
fn spawn_worker<S: 'static>(
    name: &str,
    make: impl Fn() -> S + Send + 'static,
    run: impl Fn(&mut S, &Request) -> String + Send + 'static,
    emit: impl Fn(&str) -> bool + Send + 'static,
) -> Sender<Request> {
    let (tx, rx) = mpsc::channel::<Request>();
    thread::Builder::new()
        .name(name.into())
        .spawn(move || {
            let mut state = make();
            for req in rx {
                let line =
                    catch_unwind(AssertUnwindSafe(|| run(&mut state, &req))).unwrap_or_else(|_| {
                        state = make();
                        respond(
                            req.id,
                            Err(rpc_error(
                                ERROR_INTERNAL,
                                "the request failed unexpectedly".into(),
                            )),
                        )
                    });
                if !emit(&line) {
                    break;
                }
            }
        })
        .expect("the thread starts");
    tx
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
    let captures = CaptureQueue::start();
    let mut domains = Domains::new();
    let mut buf = Vec::new();
    loop {
        let out = match read_line(&mut stdin, &mut buf) {
            Ok(Line::Text(line)) => match parse_line(&line) {
                Parsed::Blank => None,
                Parsed::Invalid(reply) => Some(reply),
                Parsed::Request(req) if capture::handles(&req.method) => captures.submit(req),
                Parsed::Request(req) => Some(run_request(&mut domains, &req)),
            },
            Ok(Line::TooLong(id)) => Some(too_long_response(id)),
            Ok(Line::Eof) | Err(_) => break,
        };
        if let Some(out) = out {
            if !emit(&out) {
                break;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Mutex};
    use std::time::{Duration, Instant};

    fn run(line: &str) -> Value {
        let reply = match parse_line(line) {
            Parsed::Invalid(reply) => reply,
            Parsed::Request(req) if capture::handles(&req.method) => {
                run_capture(&mut Capture::new(), &req)
            }
            Parsed::Request(req) => run_request(&mut Domains::new(), &req),
            Parsed::Blank => panic!("a blank line has no answer"),
        };
        serde_json::from_str(&reply).unwrap()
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
        assert!(matches!(parse_line("  "), Parsed::Blank));
    }

    fn request(id: u64) -> Request {
        Request {
            id,
            method: "capture.screenshot".into(),
            params: Value::Null,
        }
    }

    /// Collects what a worker writes
    fn collector() -> (
        Arc<Mutex<Vec<String>>>,
        impl Fn(&str) -> bool + Send + 'static,
    ) {
        let lines = Arc::new(Mutex::new(Vec::new()));
        let sink = lines.clone();
        (lines, move |line: &str| {
            sink.lock().unwrap().push(line.to_string());
            true
        })
    }

    fn wait_for(lines: &Arc<Mutex<Vec<String>>>, count: usize) {
        for _ in 0..200 {
            if lines.lock().unwrap().len() >= count {
                return;
            }
            thread::sleep(Duration::from_millis(10));
        }
        panic!("expected {count} answers, got {:?}", lines.lock().unwrap());
    }

    #[test]
    fn a_worker_answers_in_the_background_one_request_after_the_other() {
        let (lines, emit) = collector();
        let tx = spawn_worker(
            "test",
            || (),
            |_, req| {
                thread::sleep(Duration::from_millis(100));
                respond(req.id, Ok(json!(req.id)))
            },
            emit,
        );
        let begun = Instant::now();
        tx.send(request(1)).unwrap();
        tx.send(request(2)).unwrap();
        assert!(
            begun.elapsed() < Duration::from_millis(50),
            "sending waits for the work"
        );
        // Meanwhile the thread that sends is free to answer others
        assert!(lines.lock().unwrap().is_empty());
        wait_for(&lines, 2);
        let ids: Vec<u64> = lines
            .lock()
            .unwrap()
            .iter()
            .map(|l| {
                serde_json::from_str::<Value>(l).unwrap()["id"]
                    .as_u64()
                    .unwrap()
            })
            .collect();
        assert_eq!(ids, [1, 2]);
    }

    #[test]
    fn only_so_many_captures_wait_and_fewer_pictures_for_a_stream() {
        let pending = Pending::default();
        let frames = (0..10).filter(|_| pending.enter(true)).count();
        assert_eq!(frames, FRAME_QUEUE + 1);
        let others = (0..100).filter(|_| pending.enter(false)).count();
        assert_eq!(others, CAPTURE_QUEUE + 1 - frames);
        pending.leave(true);
        assert!(pending.enter(true), "a place is free again");
        let frame = |params: Value| Request {
            id: 1,
            method: "capture.screenshot".into(),
            params,
        };
        assert!(Pending::is_frame(&frame(json!({"format": "jpeg"}))));
        assert!(!Pending::is_frame(&frame(json!({}))));
        assert!(!Pending::is_frame(&frame(json!({"format": "png"}))));
    }

    #[test]
    fn a_worker_answers_a_request_that_panics_with_an_error_and_goes_on_with_a_new_state() {
        let (lines, emit) = collector();
        let makes = Arc::new(Mutex::new(0));
        let counted = makes.clone();
        let tx = spawn_worker(
            "test",
            move || {
                *counted.lock().unwrap() += 1;
            },
            |_, req| {
                assert!(req.id != 1, "boom");
                respond(req.id, Ok(json!("fine")))
            },
            emit,
        );
        tx.send(request(1)).unwrap();
        tx.send(request(2)).unwrap();
        wait_for(&lines, 2);
        let answers: Vec<Value> = lines
            .lock()
            .unwrap()
            .iter()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect();
        assert_eq!(answers[0]["error"]["code"], ERROR_INTERNAL);
        assert_eq!(answers[1]["result"], "fine");
        assert_eq!(*makes.lock().unwrap(), 2);
    }
}
