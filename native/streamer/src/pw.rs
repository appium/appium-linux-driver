//! The PipeWire consumer: connects to the node that the compositor made for the screen, negotiates raw pictures that the
//! streamer can read, and puts each picture into the slot of the pipeline. It asks for buffers in memory (memfd), as DMA
//! buffers would need a GPU readback here, and for at most the `fps` of the stream: the compositor then sends no more,
//! and sends the last picture of a change late rather than never.

use std::io::Cursor;
use std::sync::Arc;
use std::time::Instant;

use pipewire as pw;
use pw::properties::properties;
use pw::spa;
use spa::buffer::meta::MetaHeader;
use spa::buffer::DataType;
use spa::param::format::{FormatProperties, MediaSubtype, MediaType};
use spa::param::format_utils;
use spa::param::video::{VideoFormat, VideoInfoRaw};
use spa::param::ParamType;
use spa::pod::serialize::PodSerializer;
use spa::pod::{CanonicalFixedSizedPod, ChoiceValue, Object, Pod, Property, Value};
use spa::utils::{Choice, ChoiceEnum, ChoiceFlags, Direction, Fraction, Id, Rectangle, SpaTypes};

use std::sync::mpsc::Sender;

use crate::audio::Recorder;
use crate::frame::{PixelFormat, RawFrame};
use crate::pipeline::Slot;
use crate::pw_audio;

/// What the thread of the loop is told to do
pub enum Command {
    /// Leave the loop
    Stop,
    /// Pause (false) or go on (true): while paused, the compositor makes no pictures
    Active(bool),
}

/// The buffers that the stream asks for: enough for the compositor to fill one while we read another
const BUFFERS: i32 = 4;

struct State {
    format: VideoInfoRaw,
    pixel: Option<PixelFormat>,
    slot: Arc<Slot>,
    started: Instant,
    mainloop: pw::main_loop::MainLoopRc,
}

/// What the audio track needs of the loop
pub struct Audio {
    pub recorder: Recorder,
    /// Told when the first sound comes
    pub heard: Sender<()>,
}

/// Receives the pictures of a node, and the sound of the output if asked for, until `control` says `Stop`, or the stream ends.
///
/// @param node - The PipeWire node of the screen
/// @param fps - The pictures per second that the stream is to give, at most
/// @param slot - Where the pictures go, and which is closed with the reason when the stream ends
/// @param control - Tells the stream to pause, to go on, or to end
/// @returns The reason, if the stream could not be set up; a stream that ends has closed the slot already
pub fn run(
    node: u32,
    fps: u32,
    slot: &Arc<Slot>,
    control: pw::channel::Receiver<Command>,
    audio: Option<Audio>,
) -> Result<(), String> {
    pw::init();
    let mainloop = pw::main_loop::MainLoopRc::new(None).map_err(|e| format!("PipeWire: {e}"))?;
    let core = connect_core(&mainloop)?;
    let stream = make_stream(core.clone())?;
    let state = State {
        format: VideoInfoRaw::new(),
        pixel: None,
        slot: slot.clone(),
        started: Instant::now(),
        mainloop: mainloop.clone(),
    };
    let _listener = listen(&stream, state)?;
    connect_stream(&stream, node, fps)?;
    let sound = audio
        .map(|a| pw_audio::connect(core, a.recorder, slot, &mainloop, a.heard))
        .transpose()?;
    let _control = attach_control(control, &mainloop, &stream, sound.as_ref());
    mainloop.run();
    Ok(())
}

/// Connects to the PipeWire daemon
fn connect_core(mainloop: &pw::main_loop::MainLoopRc) -> Result<pw::core::CoreRc, String> {
    let context =
        pw::context::ContextRc::new(mainloop, None).map_err(|e| format!("PipeWire: {e}"))?;
    context
        .connect_rc(None)
        .map_err(|e| format!("cannot connect to PipeWire: {e}"))
}

/// Makes the stream that receives the screen
fn make_stream(core: pw::core::CoreRc) -> Result<pw::stream::StreamRc, String> {
    pw::stream::StreamRc::new(
        core,
        "appium-linux-streamer",
        properties! {
            *pw::keys::MEDIA_TYPE => "Video",
            *pw::keys::MEDIA_CATEGORY => "Capture",
            *pw::keys::MEDIA_ROLE => "Screen",
        },
    )
    .map_err(|e| format!("PipeWire: {e}"))
}

/// Registers what happens when the stream changes its state or format, and when a picture comes
fn listen(
    stream: &pw::stream::StreamRc,
    state: State,
) -> Result<pw::stream::StreamListener<State>, String> {
    stream
        .add_local_listener_with_user_data(state)
        .state_changed(|_, state, old, new| {
            use pw::stream::StreamState;
            match new {
                StreamState::Error(message) => end(state, format!("error: {message}")),
                // A stream that was set up and has lost its node: the compositor closed the screen cast
                StreamState::Unconnected if old != StreamState::Connecting => {
                    end(state, "the compositor closed the stream".into());
                }
                _ => {}
            }
        })
        .param_changed(|stream, state, id, param| {
            if id != ParamType::Format.as_raw() {
                return;
            }
            let Some(param) = param else { return };
            match read_format(param, state) {
                Ok(true) => request_buffers(stream),
                Ok(false) => {}
                Err(reason) => end(state, reason),
            }
        })
        .process(|stream, state| {
            if let Some(frame) = take_frame(stream, state) {
                state.slot.put(frame);
            }
        })
        .register()
        .map_err(|e| format!("PipeWire: {e}"))
}

/// Asks the node for raw pictures of the rate that the compositor needs to give `fps`
fn connect_stream(stream: &pw::stream::StreamRc, node: u32, fps: u32) -> Result<(), String> {
    let format = pod_bytes(format_param(compositor_rate(fps)));
    let mut params = [Pod::from_bytes(&format).ok_or("cannot build the format")?];
    stream
        .connect(
            Direction::Input,
            // The compositor tells the id of the node, not a serial that `target.object` would take
            Some(node),
            pw::stream::StreamFlags::AUTOCONNECT | pw::stream::StreamFlags::MAP_BUFFERS,
            &mut params,
        )
        .map_err(|e| format!("cannot connect to the screen node {node}: {e}"))
}

/// Lets the commands of the driver act on the streams and the loop
fn attach_control<'a>(
    control: pw::channel::Receiver<Command>,
    mainloop: &'a pw::main_loop::MainLoopRc,
    stream: &pw::stream::StreamRc,
    sound: Option<&pw_audio::Capture>,
) -> pw::channel::AttachedReceiver<'a, Command> {
    let quit = mainloop.clone();
    let controlled = stream.clone();
    let sound = sound.map(pw_audio::Capture::make_activator);
    control.attach(mainloop.loop_(), move |command| match command {
        Command::Stop => quit.quit(),
        Command::Active(active) => {
            let _ = controlled.set_active(active);
            if let Some(set_active) = &sound {
                set_active(active);
            }
        }
    })
}

/// Reads the format that the compositor chose into the state.
///
/// @returns Whether it is a raw video format that was read; a format of another kind is not for us
/// @throws {String} If the format cannot be read, or its pixels cannot be
fn read_format(param: &Pod, state: &mut State) -> Result<bool, String> {
    match format_utils::parse_format(param) {
        Ok((MediaType::Video, MediaSubtype::Raw)) => {}
        _ => return Ok(false),
    }
    if state.format.parse(param).is_err() {
        return Err("cannot read the format that the compositor chose".into());
    }
    state.pixel = pixel_format(state.format.format());
    if state.pixel.is_none() {
        return Err(format!(
            "the compositor chose the pixel format {:?}, which the streamer cannot read",
            state.format.format()
        ));
    }
    Ok(true)
}

/// Says how the buffers are, now that the format is known: in memory that we can map, and with a header
fn request_buffers(stream: &pw::stream::Stream) {
    let buffers = pod_bytes(buffers_param());
    let meta = pod_bytes(header_meta_param());
    if let (Some(buffers), Some(meta)) = (Pod::from_bytes(&buffers), Pod::from_bytes(&meta)) {
        let _ = stream.update_params(&mut [buffers, meta]);
    }
}

/// @returns The picture of the buffer that the stream has for us, copied out so that the buffer goes back at once
fn take_frame(stream: &pw::stream::Stream, state: &mut State) -> Option<RawFrame> {
    let mut buffer = stream.dequeue_buffer()?;
    let pts_ns = buffer.find_meta::<MetaHeader>().map(MetaHeader::pts);
    let pixel = state.pixel?;
    let size = state.format.size();
    let data = buffer.datas_mut().first_mut()?;
    let (offset, length, stride) = {
        let chunk = data.chunk();
        (
            chunk.offset() as usize,
            chunk.size() as usize,
            chunk.stride(),
        )
    };
    // A buffer without a size holds no new picture (the compositor sends one to return a buffer, or a corrupt one)
    if length == 0 || size.width == 0 || size.height == 0 {
        return None;
    }
    let bytes = data.data()?;
    let bytes = bytes.get(offset..offset.checked_add(length)?)?;
    let pts_us = pts_ns.filter(|pts| *pts > 0).map_or_else(
        || state.started.elapsed().as_micros() as i64,
        |pts| pts / 1000,
    );
    let mut copy = state.slot.spare();
    copy.clear();
    copy.extend_from_slice(bytes);
    Some(RawFrame {
        width: size.width,
        height: size.height,
        stride: if stride > 0 {
            stride as usize
        } else {
            size.width as usize * 4
        },
        format: pixel,
        data: copy,
        pts_us,
    })
}

/// Closes the slot with the reason and leaves the loop
fn end(state: &State, reason: String) {
    state.slot.close(reason);
    state.mainloop.quit();
}

fn pixel_format(format: VideoFormat) -> Option<PixelFormat> {
    match format {
        VideoFormat::BGRx => Some(PixelFormat::Bgrx),
        VideoFormat::BGRA => Some(PixelFormat::Bgra),
        VideoFormat::RGBx => Some(PixelFormat::Rgbx),
        VideoFormat::RGBA => Some(PixelFormat::Rgba),
        _ => None,
    }
}

pub(crate) fn pod_bytes(object: Object) -> Vec<u8> {
    PodSerializer::serialize(Cursor::new(Vec::new()), &Value::Object(object))
        .expect("a pod of our own is serializable")
        .0
        .into_inner()
}

fn range<T: CanonicalFixedSizedPod>(default: T, min: T, max: T) -> Choice<T> {
    Choice(
        ChoiceFlags::empty(),
        ChoiceEnum::Range { default, min, max },
    )
}

/// What the compositor is asked for, in pictures per second, to get `fps` of them: a compositor that paces a stream waits
/// the interval and then some (KWin took about 17 ms more for each picture: a stream capped at 30 gave 18 pictures a second,
/// one capped at 60 gave 30), so it is asked for twice as many, and the slot of the pipeline, which keeps the newest
/// picture, brings them down to the `fps` of the client
fn compositor_rate(fps: u32) -> u32 {
    fps.saturating_mul(2).min(MAX_COMPOSITOR_FPS)
}

/// The most pictures per second that the compositor is asked for
const MAX_COMPOSITOR_FPS: u32 = 240;

/// The pictures that the streamer reads: four formats of 8 bits, of any size, at most `rate` of them in a second
fn format_param(rate: u32) -> Object {
    let formats = [
        VideoFormat::BGRx,
        VideoFormat::BGRA,
        VideoFormat::RGBx,
        VideoFormat::RGBA,
    ];
    let id = |format: VideoFormat| Id(format.as_raw());
    Object {
        type_: SpaTypes::ObjectParamFormat.as_raw(),
        id: ParamType::EnumFormat.as_raw(),
        properties: vec![
            Property::new(
                FormatProperties::MediaType.as_raw(),
                Value::Id(Id(MediaType::Video.as_raw())),
            ),
            Property::new(
                FormatProperties::MediaSubtype.as_raw(),
                Value::Id(Id(MediaSubtype::Raw.as_raw())),
            ),
            Property::new(
                FormatProperties::VideoFormat.as_raw(),
                Value::Choice(ChoiceValue::Id(Choice(
                    ChoiceFlags::empty(),
                    ChoiceEnum::Enum {
                        default: id(formats[0]),
                        alternatives: formats.iter().map(|f| id(*f)).collect(),
                    },
                ))),
            ),
            Property::new(
                FormatProperties::VideoSize.as_raw(),
                Value::Choice(ChoiceValue::Rectangle(range(
                    Rectangle {
                        width: 1920,
                        height: 1080,
                    },
                    Rectangle {
                        width: 1,
                        height: 1,
                    },
                    Rectangle {
                        width: 16384,
                        height: 16384,
                    },
                ))),
            ),
            // A screen has no fixed rate: it changes when something changes
            Property::new(
                FormatProperties::VideoFramerate.as_raw(),
                Value::Fraction(Fraction { num: 0, denom: 1 }),
            ),
            Property::new(
                FormatProperties::VideoMaxFramerate.as_raw(),
                Value::Choice(ChoiceValue::Fraction(range(
                    Fraction {
                        num: rate,
                        denom: 1,
                    },
                    Fraction { num: 1, denom: 1 },
                    Fraction {
                        num: rate,
                        denom: 1,
                    },
                ))),
            ),
        ],
    }
}

/// Buffers in memory that can be mapped: a memfd or plain memory; no DMA buffers
fn buffers_param() -> Object {
    let memory = (1 << DataType::MemFd.as_raw()) | (1 << DataType::MemPtr.as_raw());
    Object {
        type_: SpaTypes::ObjectParamBuffers.as_raw(),
        id: ParamType::Buffers.as_raw(),
        properties: vec![
            Property::new(
                spa::sys::SPA_PARAM_BUFFERS_buffers,
                Value::Choice(ChoiceValue::Int(range(BUFFERS, 2, 16))),
            ),
            Property::new(spa::sys::SPA_PARAM_BUFFERS_blocks, Value::Int(1)),
            Property::new(spa::sys::SPA_PARAM_BUFFERS_dataType, Value::Int(memory)),
        ],
    }
}

/// Asks for the header of a buffer, which has the time that the compositor made the picture at
fn header_meta_param() -> Object {
    Object {
        type_: SpaTypes::ObjectParamMeta.as_raw(),
        id: ParamType::Meta.as_raw(),
        properties: vec![
            Property::new(
                spa::sys::SPA_PARAM_META_type,
                Value::Id(Id(spa::sys::SPA_META_Header)),
            ),
            Property::new(
                spa::sys::SPA_PARAM_META_size,
                Value::Int(std::mem::size_of::<spa::sys::spa_meta_header>() as i32),
            ),
        ],
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn asks_the_compositor_for_twice_the_pictures_up_to_a_limit() {
        assert_eq!(compositor_rate(2), 4);
        assert_eq!(compositor_rate(30), 60);
        assert_eq!(compositor_rate(200), MAX_COMPOSITOR_FPS);
        assert_eq!(compositor_rate(u32::MAX), MAX_COMPOSITOR_FPS);
    }
}
