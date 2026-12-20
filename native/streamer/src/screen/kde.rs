//! KWin: `zkde_screencast_unstable_v1`. `stream_region` makes a PipeWire node that shows an area of the screen in
//! logical pixels (it may span several monitors); `created` tells the node. The stream lasts as long as the Wayland
//! connection and the stream object, so a thread keeps dispatching its events (a `closed` ends the stream) until the
//! `ScreenStream` is dropped.

use std::os::fd::BorrowedFd;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{channel, Sender};
use std::sync::Arc;
use std::thread::{self, JoinHandle};
use std::time::Duration;

use wayland_client::globals::{registry_queue_init, GlobalListContents};
use wayland_client::protocol::wl_registry::WlRegistry;
use wayland_client::{Connection, Dispatch, QueueHandle};
use wayland_protocols_plasma::screencast::v1::client::zkde_screencast_stream_unstable_v1::{
    Event as StreamEvent, ZkdeScreencastStreamUnstableV1,
};
use wayland_protocols_plasma::screencast::v1::client::zkde_screencast_unstable_v1::ZkdeScreencastUnstableV1;

use super::{ScreenStream, ANSWER_TIMEOUT};
use crate::params::Area;

/// `stream_region` came with version 3 of the protocol; the pointer is hidden with 1
const FIRST_VERSION: u32 = 3;
const POINTER_HIDDEN: u32 = 1;
/// How often the thread looks at whether it is to stop
const POLL: Duration = Duration::from_millis(200);

const NOT_OFFERED: &str =
    "KWin does not offer zkde_screencast_unstable_v1 to this program: list it in the desktop \
     file of the streamer (`appium driver run linux configure-kde-session` writes it), or set \
     KWIN_WAYLAND_NO_PERMISSION_CHECKS=1 for KWin (up to 6.7)";

enum Message {
    Created(u32),
    Failed(String),
    Closed,
}

struct State {
    events: Sender<Message>,
}

/// @returns Ok if KWin offers the interface to this program
pub fn probe() -> Result<(), String> {
    let connection = Connection::connect_to_env()
        .map_err(|e| format!("no Wayland display to connect to: {e}"))?;
    let (globals, queue) = registry_queue_init::<State>(&connection)
        .map_err(|e| format!("cannot read the Wayland globals: {e}"))?;
    let _ = queue;
    globals
        .contents()
        .with_list(|list| {
            list.iter()
                .any(|g| g.interface == "zkde_screencast_unstable_v1" && g.version >= FIRST_VERSION)
        })
        .then_some(())
        .ok_or_else(|| NOT_OFFERED.to_string())
}

pub fn open(area: Area) -> Result<ScreenStream, String> {
    let connection = Connection::connect_to_env()
        .map_err(|e| format!("no Wayland display to connect to: {e}"))?;
    let (globals, mut queue) = registry_queue_init::<State>(&connection)
        .map_err(|e| format!("cannot read the Wayland globals: {e}"))?;
    let qh = queue.handle();
    let screencast: ZkdeScreencastUnstableV1 = globals
        .bind(&qh, FIRST_VERSION..=4, ())
        .map_err(|_| NOT_OFFERED.to_string())?;
    let (tx, rx) = channel();
    let mut state = State { events: tx };
    let stream = screencast.stream_region(
        area.x,
        area.y,
        area.width,
        area.height,
        1.0,
        POINTER_HIDDEN,
        &qh,
        (),
    );

    let stop = Arc::new(AtomicBool::new(false));
    let running = stop.clone();
    let thread = thread::Builder::new()
        .name("wayland".into())
        .spawn(move || {
            while !running.load(Ordering::Relaxed) {
                if queue.dispatch_pending(&mut state).is_err() || queue.flush().is_err() {
                    let _ = state.events.send(Message::Closed);
                    return;
                }
                let Some(guard) = queue.prepare_read() else {
                    continue;
                };
                if wait_readable(guard.connection_fd()) && guard.read().is_err() {
                    let _ = state.events.send(Message::Closed);
                    return;
                }
            }
        })
        .map_err(|e| format!("cannot start a thread: {e}"))?;
    let keep = Keep {
        stream,
        screencast,
        stop,
        thread: Some(thread),
        _connection: connection,
    };

    match rx.recv_timeout(ANSWER_TIMEOUT) {
        Ok(Message::Created(node)) => Ok(ScreenStream {
            node,
            source: "kwin",
            _session: Box::new(keep),
        }),
        Ok(Message::Failed(error)) => Err(format!("KWin cannot stream the area: {error}")),
        Ok(Message::Closed) => Err("KWin closed the stream at once".into()),
        Err(_) => Err("KWin did not answer the request for a stream in time".into()),
    }
}

/// What keeps the stream: dropping it closes the stream and ends the thread
struct Keep {
    stream: ZkdeScreencastStreamUnstableV1,
    screencast: ZkdeScreencastUnstableV1,
    stop: Arc<AtomicBool>,
    thread: Option<JoinHandle<()>>,
    _connection: Connection,
}

impl Drop for Keep {
    fn drop(&mut self) {
        self.stream.close();
        self.screencast.destroy();
        self.stop.store(true, Ordering::Relaxed);
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

fn wait_readable(fd: BorrowedFd<'_>) -> bool {
    use rustix::event::{poll, PollFd, PollFlags, Timespec};
    let mut fds = [PollFd::new(&fd, PollFlags::IN)];
    let timeout = Timespec {
        tv_sec: POLL.as_secs() as _,
        tv_nsec: POLL.subsec_nanos() as _,
    };
    matches!(poll(&mut fds, Some(&timeout)), Ok(ready) if ready > 0)
}

impl Dispatch<WlRegistry, GlobalListContents> for State {
    fn event(
        _: &mut Self,
        _: &WlRegistry,
        _: wayland_client::protocol::wl_registry::Event,
        _: &GlobalListContents,
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
    }
}

impl Dispatch<ZkdeScreencastUnstableV1, ()> for State {
    fn event(
        _: &mut Self,
        _: &ZkdeScreencastUnstableV1,
        _: <ZkdeScreencastUnstableV1 as wayland_client::Proxy>::Event,
        _: &(),
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
    }
}

impl Dispatch<ZkdeScreencastStreamUnstableV1, ()> for State {
    fn event(
        state: &mut Self,
        _: &ZkdeScreencastStreamUnstableV1,
        event: StreamEvent,
        _: &(),
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
        let _ = match event {
            StreamEvent::Created { node } => state.events.send(Message::Created(node)),
            StreamEvent::Failed { error } => state.events.send(Message::Failed(error)),
            StreamEvent::Closed => state.events.send(Message::Closed),
            _ => Ok(()),
        };
    }
}
