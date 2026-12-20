//! Streams the screen of appium-linux-driver, through PipeWire. A separate binary from the helper, so that the helper
//! needs no libpipewire: the driver starts this one only for a stream, and takes screenshots as before if it is missing
//! or the session has no way to stream. See `protocol.rs` for the wire; `stream.rs` for what a stream is.
//!
//! What it makes is units of tracks (now `jpeg`), with the fields of the units of `appium:mediaStream`, so that a video
//! (H.264) track and an audio track can join them with an encoder each and no change of the protocol.

mod encoder;
mod frame;
mod params;
mod pipeline;
mod protocol;
mod stream;
mod unit;

#[path = "../../common/raster.rs"]
mod raster;

#[cfg(target_os = "linux")]
mod pw;
#[cfg(target_os = "linux")]
mod screen;

use std::io::{self, BufRead, Read};
use std::sync::Arc;

use serde_json::{json, Value};

use params::{StartParams, MAX_FPS, VIDEO_CODECS};
use pipeline::Emit;
use protocol::{
    emit, parse_line, respond, rpc_error, Parsed, Request, RpcError, ERROR_INVALID_PARAMS,
    ERROR_METHOD_NOT_FOUND, PROTOCOL_VERSION,
};
use stream::{StartError, Stream};

/// A request line longer than this is refused; the requests are small
const MAX_LINE_BYTES: u64 = 1 << 20;

fn start_error(e: StartError) -> RpcError {
    match e {
        StartError::Invalid(m) => rpc_error(ERROR_INVALID_PARAMS, m),
        StartError::Unavailable(m) => rpc_error(protocol::ERROR_UNAVAILABLE, m),
        StartError::Failed(m) => rpc_error(protocol::ERROR_INTERNAL, m),
    }
}

/// The stream that runs, if any; one at a time, as the driver streams one screen
struct Session {
    stream: Option<(String, Stream)>,
}

impl Session {
    fn handle(&mut self, req: &Request, emit_line: &Emit) -> Result<Value, RpcError> {
        match req.method.as_str() {
            "ping" => Ok(json!({"pong": true})),
            "version" => Ok(json!({
                "version": env!("CARGO_PKG_VERSION"),
                "protocol": PROTOCOL_VERSION,
            })),
            "capabilities" => Ok(capabilities()),
            "start" => {
                let params: StartParams = serde_json::from_value(req.params.clone())
                    .map_err(|e| rpc_error(ERROR_INVALID_PARAMS, e.to_string()))?;
                params
                    .validate()
                    .map_err(|m| rpc_error(ERROR_INVALID_PARAMS, m))?;
                if self.stream.as_ref().is_some_and(|(_, s)| s.is_running()) {
                    return Err(rpc_error(ERROR_INVALID_PARAMS, "a stream runs already"));
                }
                self.stream = None;
                let id = params.stream.clone();
                let (stream, info) =
                    Stream::start(&params, emit_line.clone()).map_err(start_error)?;
                self.stream = Some((id, stream));
                Ok(info)
            }
            "pause" => {
                let paused = req
                    .params
                    .get("paused")
                    .and_then(Value::as_bool)
                    .unwrap_or(true);
                if let Some((_, stream)) = &self.stream {
                    stream.set_paused(paused);
                }
                Ok(json!({}))
            }
            "stop" => {
                let id = req.params.get("stream").and_then(Value::as_str);
                match self.stream.take() {
                    Some((running, stream)) if id.is_none() || id == Some(running.as_str()) => {
                        stream.stop();
                        Ok(json!({}))
                    }
                    other => {
                        self.stream = other;
                        // Stopping what has ended already is not an error
                        Ok(json!({}))
                    }
                }
            }
            other => Err(rpc_error(
                ERROR_METHOD_NOT_FOUND,
                format!("method '{other}' is not implemented"),
            )),
        }
    }
}

/// What this streamer can do in this session: the tracks and codecs that it has, and the compositor that it streams from
fn capabilities() -> Value {
    #[cfg(target_os = "linux")]
    let source = screen::probe();
    #[cfg(not(target_os = "linux"))]
    let source: Result<&str, String> = Err("streaming needs a Linux desktop session".into());
    json!({
        "video": {"codecs": VIDEO_CODECS, "maxFps": MAX_FPS},
        "audio": false,
        "source": source.as_ref().ok(),
        "unavailable": source.as_ref().err(),
    })
}

fn main() {
    let mut stdin = io::stdin().lock();
    let emit_line: Emit = Arc::new(emit);
    let mut session = Session { stream: None };
    let mut buf = String::new();
    loop {
        buf.clear();
        match stdin.by_ref().take(MAX_LINE_BYTES).read_line(&mut buf) {
            Ok(0) | Err(_) => break,
            Ok(_) => {}
        }
        let reply = match parse_line(&buf) {
            Parsed::Blank => None,
            Parsed::Invalid(reply) => Some(reply),
            Parsed::Request(req) => Some(respond(req.id, session.handle(&req, &emit_line))),
        };
        if let Some(reply) = reply {
            if !emit(&reply) {
                break;
            }
        }
    }
    if let Some((_, stream)) = session.stream.take() {
        stream.stop();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn handle(session: &mut Session, method: &str, params: Value) -> Result<Value, RpcError> {
        let req = Request {
            id: 1,
            method: method.into(),
            params,
        };
        session.handle(&req, &(Arc::new(|_: &str| true) as Emit))
    }

    #[test]
    fn answers_version_and_ping() {
        let mut session = Session { stream: None };
        let version = handle(&mut session, "version", Value::Null).unwrap();
        assert_eq!(version["protocol"], PROTOCOL_VERSION);
        assert_eq!(
            handle(&mut session, "ping", Value::Null).unwrap(),
            json!({"pong": true})
        );
    }

    #[test]
    fn tells_what_it_can_stream() {
        let caps = capabilities();
        assert_eq!(caps["video"]["codecs"], json!(["jpeg"]));
        assert_eq!(caps["audio"], json!(false));
    }

    #[test]
    fn refuses_a_start_that_asks_for_what_it_does_not_have_before_it_touches_the_screen() {
        let mut session = Session { stream: None };
        let area = json!({"x": 0, "y": 0, "width": 100, "height": 100});
        for params in [
            json!({"stream": "s", "area": area, "video": {"codec": "h264", "fps": 30}}),
            json!({"stream": "s", "area": area, "video": {"codec": "jpeg", "fps": 30}, "audio": {}}),
            json!({"stream": "s", "area": area, "video": {"codec": "jpeg", "fps": 0}}),
            json!({"stream": "s"}),
        ] {
            let error = handle(&mut session, "start", params.clone()).unwrap_err();
            assert_eq!(error.code, ERROR_INVALID_PARAMS, "{params}");
        }
    }

    #[test]
    fn stops_what_does_not_run_without_an_error() {
        let mut session = Session { stream: None };
        assert!(handle(&mut session, "stop", json!({"stream": "s"})).is_ok());
    }

    #[test]
    fn reports_an_unknown_method() {
        let mut session = Session { stream: None };
        let error = handle(&mut session, "nope", Value::Null).unwrap_err();
        assert_eq!(error.code, ERROR_METHOD_NOT_FOUND);
    }
}
