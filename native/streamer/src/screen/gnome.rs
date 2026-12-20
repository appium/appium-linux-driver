//! Mutter: `org.gnome.Mutter.ScreenCast` on the session bus. A session belongs to the connection that made it, and ends
//! with it, so the connection is kept for as long as the stream runs. `RecordArea` makes a stream of an area in
//! logical pixels; the node comes with the `PipeWireStreamAdded` signal after the session starts.

use std::collections::HashMap;

use async_io::{block_on, Timer};
use futures_lite::future::or;
use futures_lite::StreamExt;
use zbus::blocking::{Connection, Proxy};
use zbus::zvariant::{OwnedObjectPath, Value};

use super::{ScreenStream, ANSWER_TIMEOUT};
use crate::params::Area;

const SERVICE: &str = "org.gnome.Mutter.ScreenCast";
const PATH: &str = "/org/gnome/Mutter/ScreenCast";
const CURSOR_HIDDEN: u32 = 0;

pub fn open(area: Area) -> Result<ScreenStream, String> {
    let bus =
        Connection::session().map_err(|e| format!("cannot connect to the session bus: {e}"))?;
    let (session, stream) = create_stream(&bus, area)?;

    // The signal comes when the session starts, so it is listened to first
    let added = block_on(stream.inner().receive_signal("PipeWireStreamAdded"))
        .map_err(failed("tell the node"))?;
    session
        .call::<_, _, ()>("Start", &())
        .map_err(failed("start the session"))?;

    let keep = Keep { session };
    let node = await_node(added)?;
    Ok(ScreenStream {
        node,
        source: "mutter",
        _session: Box::new(KeepWithBus {
            _keep: keep,
            _bus: bus,
        }),
    })
}

fn failed(what: &str) -> impl Fn(zbus::Error) -> String {
    let what = what.to_string();
    move |e| format!("Mutter cannot {what}: {e}")
}

/// Makes the session and the stream of the area in it, which do not run until the session starts
fn create_stream(bus: &Connection, area: Area) -> Result<(Proxy<'static>, Proxy<'static>), String> {
    let screencast = Proxy::new(bus, SERVICE, PATH, SERVICE).map_err(failed("be asked"))?;
    let session_path: OwnedObjectPath = screencast
        .call("CreateSession", &(HashMap::<&str, Value>::new(),))
        .map_err(failed("make a screen cast session"))?;
    let session = Proxy::new(
        bus,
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
        bus,
        SERVICE,
        stream_path.into_inner(),
        "org.gnome.Mutter.ScreenCast.Stream",
    )
    .map_err(failed("be asked"))?;
    Ok((session, stream))
}

/// Waits for the signal that tells the node of the stream, no longer than `ANSWER_TIMEOUT`
fn await_node(mut added: zbus::proxy::SignalStream<'_>) -> Result<u32, String> {
    let timeout = async {
        Timer::after(ANSWER_TIMEOUT).await;
        None
    };
    let signal = async {
        Some(
            added
                .next()
                .await
                .and_then(|message| message.body().deserialize::<u32>().ok()),
        )
    };
    match block_on(or(signal, timeout)) {
        Some(Some(node)) => Ok(node),
        Some(None) => Err("Mutter sent no node for the stream".into()),
        None => Err("Mutter did not tell the node of the stream in time".into()),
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
