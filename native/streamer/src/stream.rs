//! A stream that runs: the session of the compositor that makes the PipeWire node, the thread that receives the pictures
//! from it, and the thread that encodes them. The tracks of a stream are the ones that the request names.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use serde_json::{json, Value};

use crate::audio::{CHANNELS, SAMPLE_RATE};
use crate::params::StartParams;
use crate::pipeline::Emit;

/// What `start` can fail with, which the protocol tells apart: the session or the host has no way to stream, or the stream
/// failed on the way
pub enum StartError {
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

    /// Makes the next picture a keyframe, or the last one again if none comes
    pub fn request_key(&self) {
        #[cfg(target_os = "linux")]
        self.running.request_key();
    }

    /// Ends the stream and waits for its threads
    pub fn stop(self) {
        #[cfg(target_os = "linux")]
        self.running.stop();
    }
}

/// What the client gets for a started stream
fn start_info(width: usize, height: usize, source: &str, params: &StartParams) -> Value {
    let video = if params.video.codec == "jpeg" {
        "jpeg"
    } else {
        "video"
    };
    let mut info = json!({
        "stream": params.stream,
        "tracks": [video],
        "width": width,
        "height": height,
        "source": source,
    });
    if params.audio.is_some() {
        info["tracks"] = json!([video, "audio"]);
        info["audio"] = json!({"sampleRate": SAMPLE_RATE, "channels": CHANNELS});
    }
    info
}

#[cfg(target_os = "linux")]
mod linux {
    use std::sync::mpsc::{channel, Receiver, RecvTimeoutError, Sender};
    use std::thread::{self, JoinHandle};
    use std::time::Duration;

    use super::*;
    use crate::audio::Recorder;
    use crate::encoder::{make_video_encoder, parallelism};
    use crate::pipeline::{run_encoders, Slot};
    use crate::protocol::notification;
    use crate::{fdk, pw, screen};

    /// How long the compositor may take to send the first picture
    const FIRST_PICTURE_TIMEOUT: Duration = Duration::from_secs(10);
    /// How long after that the default output may take to give sound, silence included
    const FIRST_SOUND_TIMEOUT: Duration = Duration::from_secs(3);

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

        pub fn request_key(&self) {
            self.slot.request_key();
        }

        pub fn stop(mut self) {
            self.stop_in_place();
        }

        /// Ends the threads of a stream that has not been handed over yet
        pub fn stop_in_place(&mut self) {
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
            // The codec has been checked: what is missing is on the host
            .map_err(StartError::Unavailable)?;
        let sound_encoder = params
            .audio
            .as_ref()
            .map(|_| fdk::Library::load().and_then(|library| fdk::Encoder::new(&library)))
            .transpose()
            .map_err(StartError::Unavailable)?;
        let screen = screen::open(params.area).map_err(StartError::Unavailable)?;
        let interval = Duration::from_micros(1_000_000 / u64::from(params.video.fps));
        let slot = Arc::new(Slot::new(interval));
        let done = Arc::new(AtomicBool::new(false));
        let (first_tx, first_rx) = channel();

        let (heard_tx, heard_rx) = channel();
        let audio = sound_encoder
            .map(|encoder| {
                Recorder::new(
                    Box::new(encoder),
                    slot.clone(),
                    params.stream.clone(),
                    emit.clone(),
                )
                .map(|recorder| pw::Audio {
                    recorder,
                    heard: heard_tx,
                })
            })
            .transpose()
            .map_err(|e| StartError::Failed(format!("cannot start a thread: {e}")))?;

        let encoding = spawn_encoding(params, encoders, &slot, &done, emit, first_tx)?;
        let (control, receiver) = pipewire::channel::channel::<pw::Command>();
        let receiving = match spawn_receiving(&slot, screen.node, params.video.fps, receiver, audio)
        {
            Ok(thread) => thread,
            Err(e) => {
                // The encoder waits for pictures that will not come
                slot.close(STOPPED);
                let _ = encoding.join();
                return Err(e);
            }
        };
        let mut running = Running {
            slot,
            control,
            threads: vec![encoding, receiving],
            _screen: screen,
        };
        let (width, height) = await_first_picture(&mut running, &first_rx)?;
        if params.audio.is_some() {
            await_first_sound(&mut running, &heard_rx)?;
        }
        let info = start_info(width, height, running._screen.source, params);
        Ok((running, done, info))
    }

    /// Starts the thread that encodes the pictures of the slot and sends the units; it announces the end of the stream
    fn spawn_encoding(
        params: &StartParams,
        encoders: Vec<Box<dyn crate::encoder::VideoEncoder>>,
        slot: &Arc<Slot>,
        done: &Arc<AtomicBool>,
        emit: Emit,
        first: Sender<Result<(usize, usize), String>>,
    ) -> Result<JoinHandle<()>, StartError> {
        let (slot, done, id) = (slot.clone(), done.clone(), params.stream.clone());
        thread::Builder::new()
            .name("encoder".into())
            .spawn(move || {
                let reason = run_encoders(&slot, encoders, &id, &emit, &first);
                done.store(true, Ordering::Relaxed);
                if reason != STOPPED {
                    emit(&notification(
                        "ended",
                        json!({"stream": id, "reason": reason}),
                    ));
                }
            })
            .map_err(|e| StartError::Failed(format!("cannot start a thread: {e}")))
    }

    /// Starts the thread that receives the pictures from the PipeWire node; its end closes the slot
    fn spawn_receiving(
        slot: &Arc<Slot>,
        node: u32,
        fps: u32,
        receiver: pipewire::channel::Receiver<pw::Command>,
        audio: Option<pw::Audio>,
    ) -> Result<JoinHandle<()>, StartError> {
        let slot = slot.clone();
        thread::Builder::new()
            .name("pipewire".into())
            .spawn(move || match pw::run(node, fps, &slot, receiver, audio) {
                Ok(()) => slot.close("ended"),
                Err(reason) => slot.close(format!("error: {reason}")),
            })
            .map_err(|e| StartError::Failed(format!("cannot start a thread: {e}")))
    }

    /// Waits for the default output to give sound; stops the stream if it does not
    fn await_first_sound(running: &mut Running, heard: &Receiver<()>) -> Result<(), StartError> {
        if heard.recv_timeout(FIRST_SOUND_TIMEOUT).is_ok() {
            return Ok(());
        }
        let message = running.slot.reason().unwrap_or_else(|| {
            format!(
                "no sound can be recorded: the default audio output gave none within {} s; is there one?",
                FIRST_SOUND_TIMEOUT.as_secs()
            )
        });
        running.stop_in_place();
        Err(StartError::Unavailable(message))
    }

    /// Waits for the size of the first picture; stops the stream if it does not come
    fn await_first_picture(
        running: &mut Running,
        first: &Receiver<Result<(usize, usize), String>>,
    ) -> Result<(usize, usize), StartError> {
        let failure = match first.recv_timeout(FIRST_PICTURE_TIMEOUT) {
            Ok(Ok(size)) => return Ok(size),
            Ok(Err(message)) => {
                StartError::Failed(format!("cannot encode the first picture: {message}"))
            }
            Err(RecvTimeoutError::Timeout) => StartError::Unavailable(format!(
                "the compositor sent no picture within {} s",
                FIRST_PICTURE_TIMEOUT.as_secs()
            )),
            // The slot was closed before a picture: the PipeWire thread tells why
            Err(RecvTimeoutError::Disconnected) => StartError::Unavailable(
                running
                    .slot
                    .reason()
                    .map(|reason| format!("the stream ended before the first picture: {reason}"))
                    .unwrap_or_else(|| "the stream ended before the first picture".into()),
            ),
        };
        running.stop_in_place();
        Err(failure)
    }
}
