//! Mutter: `org.gnome.Mutter.ScreenCast` on the session bus. A session belongs to the connection that made it, and ends
//! with it, so the connection is kept for as long as the stream runs. `RecordArea` makes a stream of an area in
//! logical pixels; the node comes with the `PipeWireStreamAdded` signal after the session starts.

use std::collections::HashMap;
use std::sync::mpsc::channel;
use std::thread;

use zbus::blocking::{Connection, Proxy};
use zbus::zvariant::{OwnedObjectPath, Value};

use super::{ScreenStream, ANSWER_TIMEOUT};
use crate::params::Area;

const SERVICE: &str = "org.gnome.Mutter.ScreenCast";
const PATH: &str = "/org/gnome/Mutter/ScreenCast";
const CURSOR_HIDDEN: u32 = 0;

pub fn open(area: Area) -> Result<ScreenStream, String> {
    let failed = |what: &str| {
        let what = what.to_string();
        move |e: zbus::Error| format!("Mutter cannot {what}: {e}")
    };
    let bus =
        Connection::session().map_err(|e| format!("cannot connect to the session bus: {e}"))?;
    let screencast = Proxy::new(&bus, SERVICE, PATH, SERVICE).map_err(failed("be asked"))?;
    let session_path: OwnedObjectPath = screencast
        .call("CreateSession", &(HashMap::<&str, Value>::new(),))
        .map_err(failed("make a screen cast session"))?;
    let session = Proxy::new(
        &bus,
        SERVICE,
        session_path.into_inner(),
        "org.gnome.Mutter.ScreenCast.Session",
    )
    .map_err(failed("be asked"))?;

    let options = HashMap::from([("cursor-mode", Value::from(CURSOR_HIDDEN))]);
    let stream_path: OwnedObjectPath = session
        .call(
            "RecordArea",
            &(
                area.x,
                area.y,
                area.width as i32,
                area.height as i32,
                options,
            ),
        )
        .map_err(failed("stream the area"))?;
    let stream = Proxy::new(
        &bus,
        SERVICE,
        stream_path.into_inner(),
        "org.gnome.Mutter.ScreenCast.Stream",
    )
    .map_err(failed("be asked"))?;

    // The signal comes when the session starts, so it is listened to first
    let mut added = stream
        .receive_signal("PipeWireStreamAdded")
        .map_err(failed("tell the node"))?;
    let (tx, rx) = channel();
    thread::Builder::new()
        .name("mutter-signal".into())
        .spawn(move || {
            let node = added
                .next()
                .and_then(|message| message.body().deserialize::<u32>().ok());
            let _ = tx.send(node);
        })
        .map_err(|e| format!("cannot start a thread: {e}"))?;
    session
        .call::<_, _, ()>("Start", &())
        .map_err(failed("start the session"))?;

    let keep = Keep { session };
    match rx.recv_timeout(ANSWER_TIMEOUT) {
        Ok(Some(node)) => Ok(ScreenStream {
            node,
            source: "mutter",
            _session: Box::new(KeepWithBus {
                _keep: keep,
                _bus: bus,
            }),
        }),
        Ok(None) => Err("Mutter sent no node for the stream".into()),
        Err(_) => Err("Mutter did not tell the node of the stream in time".into()),
    }
}

struct Keep {
    session: Proxy<'static>,
}

/// Stops the session, which ends the stream, when it is dropped; the bus stays until then
struct KeepWithBus {
    _keep: Keep,
    _bus: Connection,
}

impl Drop for Keep {
    fn drop(&mut self) {
        let _ = self.session.call::<_, _, ()>("Stop", &());
    }
}
