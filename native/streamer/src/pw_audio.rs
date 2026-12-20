//! The capture of what the default output plays: a PipeWire stream on the monitor of the sink, never a microphone.

use pipewire as pw;
use pw::properties::properties;
use pw::spa;
use spa::param::audio::{AudioFormat, AudioInfoRaw};
use spa::param::ParamType;
use spa::pod::{Object, Pod};
use spa::utils::{Direction, SpaTypes};

use std::sync::mpsc::Sender;
use std::sync::Arc;

use crate::audio::{Recorder, CHANNELS, SAMPLE_RATE};
use crate::pipeline::Slot;
use crate::pw::pod_bytes;

struct State {
    recorder: Recorder,
    slot: Arc<Slot>,
    mainloop: pw::main_loop::MainLoopRc,
    /// Told when the first sound comes
    heard: Option<Sender<()>>,
}

/// A stream that records as long as it is kept
pub struct Capture {
    // Declared first, so dropped first: it unhooks itself from the stream, which must still be there
    _listener: pw::stream::StreamListener<State>,
    stream: pw::stream::StreamRc,
}

impl Capture {
    /// @returns What pauses the capture, or lets it go on
    pub fn make_activator(&self) -> impl Fn(bool) + 'static {
        let stream = self.stream.clone();
        move |active| {
            let _ = stream.set_active(active);
        }
    }
}

/// Starts to record the default output.
///
/// @param heard - Told when the first sound comes, which is silence if nothing plays
/// @throws {String} If the stream cannot be made
pub fn connect(
    core: pw::core::CoreRc,
    recorder: Recorder,
    slot: &Arc<Slot>,
    mainloop: &pw::main_loop::MainLoopRc,
    heard: Sender<()>,
) -> Result<Capture, String> {
    let stream = pw::stream::StreamRc::new(
        core,
        "appium-linux-streamer-audio",
        properties! {
            *pw::keys::MEDIA_TYPE => "Audio",
            *pw::keys::MEDIA_CATEGORY => "Capture",
            // What goes to the output, not what a microphone hears
            "stream.capture.sink" => "true",
            // Nor moved to a microphone by a mixer, now or by what it saved (WirePlumber 0.5 and later)
            "node.dont-move" => "true",
            "state.restore-target" => "false",
        },
    )
    .map_err(|e| format!("PipeWire: {e}"))?;
    let state = State {
        recorder,
        slot: slot.clone(),
        mainloop: mainloop.clone(),
        heard: Some(heard),
    };
    let listener = stream
        .add_local_listener_with_user_data(state)
        .state_changed(|_, state, _, new| {
            if let pw::stream::StreamState::Error(message) = new {
                end(state, format!("error: cannot record the sound: {message}"));
            }
        })
        .process(|stream, state| {
            if let Err(message) = take_sound(stream, state) {
                end(state, format!("error: {message}"));
            }
        })
        .register()
        .map_err(|e| format!("PipeWire: {e}"))?;
    let format = pod_bytes(format_param());
    let mut params = [Pod::from_bytes(&format).ok_or("cannot build the format")?];
    stream
        .connect(
            Direction::Input,
            None,
            pw::stream::StreamFlags::AUTOCONNECT | pw::stream::StreamFlags::MAP_BUFFERS,
            &mut params,
        )
        .map_err(|e| format!("cannot record the sound: {e}"))?;
    Ok(Capture {
        stream,
        _listener: listener,
    })
}

/// Hands the sound of all the buffers that the stream has for us to the recorder, as one run that ends now
fn take_sound(stream: &pw::stream::Stream, state: &mut State) -> Result<(), String> {
    let mut sound = Vec::new();
    while let Some(mut buffer) = stream.dequeue_buffer() {
        let Some(data) = buffer.datas_mut().first_mut() else {
            continue;
        };
        let (offset, length) = {
            let chunk = data.chunk();
            (chunk.offset() as usize, chunk.size() as usize)
        };
        if let Some(bytes) = data
            .data()
            .and_then(|bytes| bytes.get(offset..offset.checked_add(length)?))
        {
            sound.extend_from_slice(bytes);
        }
    }
    if sound.is_empty() {
        return Ok(());
    }
    if let Some(heard) = state.heard.take() {
        let _ = heard.send(());
    }
    state.recorder.push(&sound)
}

/// Closes the slot with the reason and leaves the loop
fn end(state: &State, reason: String) {
    state.slot.close(reason);
    state.mainloop.quit();
}

/// The sound that the recorder takes; PipeWire converts what the output plays to it
fn format_param() -> Object {
    let mut info = AudioInfoRaw::new();
    info.set_format(AudioFormat::S16LE);
    info.set_rate(SAMPLE_RATE);
    info.set_channels(CHANNELS);
    let mut position = [0; spa::param::audio::MAX_CHANNELS];
    position[0] = spa::sys::SPA_AUDIO_CHANNEL_MONO;
    info.set_position(position);
    Object {
        type_: SpaTypes::ObjectParamFormat.as_raw(),
        id: ParamType::EnumFormat.as_raw(),
        properties: info.into(),
    }
}
