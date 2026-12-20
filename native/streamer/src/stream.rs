//! A stream that runs: the session of the compositor that makes the PipeWire node, the thread that receives the pictures
//! from it, and the thread that encodes them. The tracks of a stream are the ones that the request names.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use serde_json::{json, Value};

use crate::params::StartParams;
use crate::pipeline::Emit;

/// What `start` can fail with, which the protocol tells apart: the client asked for what is not there, the session has
/// no way to stream, or the stream failed on the way
pub enum StartError {
    Invalid(String),
    Unavailable(String),
    Failed(String),
}

/// The reason that a stream that the client stopped ends with; the driver knows it stopped it, so it is not announced
const STOPPED: &str = "stopped";

pub struct Stream {
    done: Arc<AtomicBool>,
    #[cfg(target_os = "linux")]
    running: linux::Running,
}

impl Stream {
    /// @returns Whether the stream still runs; one that ended by itself has announced it with `ended`
    pub fn is_running(&self) -> bool {
        !self.done.load(Ordering::Relaxed)
    }

    /// Starts a stream and waits for its first picture.
    ///
    /// @returns The stream, and what the client needs to know of it: the size of the first picture and where it comes from
    /// @throws {StartError} If the session has no way to stream, or no picture comes
    pub fn start(params: &StartParams, emit: Emit) -> Result<(Self, Value), StartError> {
        #[cfg(target_os = "linux")]
        {
            let (running, done, info) = linux::start(params, emit)?;
            Ok((Self { done, running }, info))
        }
        #[cfg(not(target_os = "linux"))]
        {
            let _ = (params, emit);
            Err(StartError::Unavailable(
                "streaming needs a Linux desktop session".into(),
            ))
        }
    }

    /// Pauses the stream while nobody receives it, or lets it go on; the compositor makes no pictures while it is paused
    pub fn set_paused(&self, paused: bool) {
        #[cfg(target_os = "linux")]
        self.running.set_active(!paused);
        #[cfg(not(target_os = "linux"))]
        let _ = paused;
    }

    /// Ends the stream and waits for its threads
    pub fn stop(self) {
        #[cfg(target_os = "linux")]
        self.running.stop();
    }
}

/// What the client gets for a started stream
fn start_info(width: usize, height: usize, source: &str, params: &StartParams) -> Value {
    json!({
        "stream": params.stream,
        "tracks": [params.video.codec],
        "width": width,
        "height": height,
        "source": source,
    })
}

#[cfg(target_os = "linux")]
mod linux {
    use std::sync::mpsc::{channel, RecvTimeoutError};
    use std::thread::{self, JoinHandle};
    use std::time::Duration;

    use super::*;
    use crate::encoder::{make_video_encoder, parallelism};
    use crate::pipeline::{run_encoders, Slot};
    use crate::protocol::notification;
    use crate::{pw, screen};

    /// How long the compositor may take to send the first picture
    const FIRST_PICTURE_TIMEOUT: Duration = Duration::from_secs(10);

    pub struct Running {
        slot: Arc<Slot>,
        control: pipewire::channel::Sender<pw::Command>,
        threads: Vec<JoinHandle<()>>,
        _screen: screen::ScreenStream,
    }

    impl Running {
        pub fn set_active(&self, active: bool) {
            let _ = self.control.send(pw::Command::Active(active));
        }

        pub fn stop(mut self) {
            self.slot.close(STOPPED);
            let _ = self.control.send(pw::Command::Stop);
            for thread in self.threads.drain(..) {
                let _ = thread.join();
            }
        }
    }

    pub fn start(
        params: &StartParams,
        emit: Emit,
    ) -> Result<(Running, Arc<AtomicBool>, Value), StartError> {
        let encoders = (0..parallelism(&params.video))
            .map(|_| make_video_encoder(&params.video))
            .collect::<Result<Vec<_>, _>>()
            .map_err(StartError::Invalid)?;
        let screen = screen::open(params.area).map_err(StartError::Unavailable)?;
        let interval = Duration::from_micros(1_000_000 / u64::from(params.video.fps));
        let slot = Arc::new(Slot::new(interval));
        let done = Arc::new(AtomicBool::new(false));
        let (first_tx, first_rx) = channel();

        let encoding = {
            let (slot, done, emit, id) = (
                slot.clone(),
                done.clone(),
                emit.clone(),
                params.stream.clone(),
            );
            thread::Builder::new()
                .name("encoder".into())
                .spawn(move || {
                    let reason = run_encoders(&slot, encoders, &id, &emit, &first_tx);
                    done.store(true, Ordering::Relaxed);
                    if reason != STOPPED {
                        emit(&notification(
                            "ended",
                            json!({"stream": id, "reason": reason}),
                        ));
                    }
                })
                .map_err(|e| StartError::Failed(format!("cannot start a thread: {e}")))?
        };
        let (control, pw_receiver) = pipewire::channel::channel::<pw::Command>();
        let receiving = {
            let (slot, node, fps) = (slot.clone(), screen.node, params.video.fps);
            thread::Builder::new()
                .name("pipewire".into())
                .spawn(move || match pw::run(node, fps, &slot, pw_receiver) {
                    Ok(()) => slot.close("ended"),
                    Err(reason) => slot.close(format!("error: {reason}")),
                })
                .map_err(|e| StartError::Failed(format!("cannot start a thread: {e}")))?
        };
        let running = Running {
            slot,
            control,
            threads: vec![encoding, receiving],
            _screen: screen,
        };

        match first_rx.recv_timeout(FIRST_PICTURE_TIMEOUT) {
            Ok(Ok((width, height))) => {
                let info = start_info(width, height, running._screen.source, params);
                Ok((running, done, info))
            }
            Ok(Err(message)) => {
                running.stop();
                Err(StartError::Failed(format!(
                    "cannot encode the first picture: {message}"
                )))
            }
            Err(RecvTimeoutError::Timeout) => {
                running.stop();
                Err(StartError::Unavailable(format!(
                    "the compositor sent no picture within {} s",
                    FIRST_PICTURE_TIMEOUT.as_secs()
                )))
            }
            // The encoder ended before a picture: the slot was closed, and it says why in the log
            Err(RecvTimeoutError::Disconnected) => {
                running.stop();
                Err(StartError::Unavailable(
                    "the stream ended before the first picture".into(),
                ))
            }
        }
    }
}
