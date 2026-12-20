//! The encoders of the video track: a raw picture goes in, units come out. The encoder is behind a trait so that a
//! codec with a state (H.264 has the configuration that every keyframe carries, and a unit that depends on the one before,
//! see `h264.rs`) and one without (JPEG) look the same to the rest of the streamer.

use std::thread;

use crate::frame::RawFrame;
use crate::h264::H264Encoder;
use crate::openh264::Library;
use crate::params::VideoSpec;
use crate::raster;
use crate::unit::{Output, Track, Unit};

pub trait VideoEncoder: Send {
    /// @param frame - The picture
    /// @param ts_us - Microseconds since the stream started
    /// @param key - Whether the client needs a keyframe
    /// @returns What the picture makes of: a `Format` if the size changed, and the units
    fn encode(&mut self, frame: &RawFrame, ts_us: i64, key: bool) -> Result<Vec<Output>, String>;

    /// Codes the last picture again, for when no new one comes. A codec whose units stand alone has no need.
    ///
    /// @param key - Whether the client needs a keyframe
    fn repeat(&mut self, _ts_us: i64, _key: bool) -> Result<Vec<Output>, String> {
        Ok(Vec::new())
    }

    /// @returns Whether the last picture was left out to hold the bitrate, and is to be repeated
    fn is_behind(&self) -> bool {
        false
    }
}

/// Every picture is a JPEG of its own, so every unit is a keyframe, and several encoders may work on different pictures
/// at once. The encoder does not number the units or tell when the size changed: the pipeline puts the units in order and
/// does that (`seq` is 0 here, and a `Format` comes with every picture).
pub struct JpegEncoder {
    quality: u8,
    scale: u8,
}

impl JpegEncoder {
    pub fn new(quality: u8, scale: u8) -> Self {
        Self { quality, scale }
    }
}

impl VideoEncoder for JpegEncoder {
    fn encode(&mut self, frame: &RawFrame, ts_us: i64, _key: bool) -> Result<Vec<Output>, String> {
        let (data, size) = raster::encode_jpeg(frame.to_raster()?, self.quality, self.scale)?;
        Ok(vec![
            Output::Format {
                track: Track::Jpeg,
                width: size.0,
                height: size.1,
            },
            Output::Unit(Unit {
                track: Track::Jpeg,
                seq: 0,
                ts_us,
                key: true,
                data,
            }),
        ])
    }
}

/// @returns How many pictures may be encoded at once: a codec whose units depend on each other (H.264) is 1, JPEG as many
/// as there are cores to spare, as the compositor and the driver need some too
pub fn parallelism(spec: &VideoSpec) -> usize {
    match spec.codec.as_str() {
        "jpeg" => thread::available_parallelism()
            .map_or(1, |n| n.get().saturating_sub(1))
            .clamp(1, MAX_JPEG_WORKERS),
        _ => 1,
    }
}

/// More workers than this would only wait for each other for the pictures that a screen makes
const MAX_JPEG_WORKERS: usize = 4;

/// The bits per second of a video that asks for none
const DEFAULT_BITRATE: u32 = 4_000_000;

/// @returns The encoder for the video track of a request, which `StartParams::validate` has checked
pub fn make_video_encoder(spec: &VideoSpec) -> Result<Box<dyn VideoEncoder>, String> {
    match spec.codec.as_str() {
        "jpeg" => Ok(Box::new(JpegEncoder::new(
            spec.quality.unwrap_or(80),
            spec.scale.unwrap_or(100),
        ))),
        "h264" => Ok(Box::new(H264Encoder::new(
            Library::load()?,
            spec.fps,
            spec.bitrate.unwrap_or(DEFAULT_BITRATE),
            spec.scale.unwrap_or(100),
        ))),
        other => Err(format!("no encoder for the video codec '{other}'")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::frame::PixelFormat;

    fn frame(width: u32, height: u32) -> RawFrame {
        RawFrame {
            width,
            height,
            stride: width as usize * 4,
            format: PixelFormat::Bgrx,
            data: vec![120; width as usize * height as usize * 4],
            pts_us: 0,
        }
    }

    fn units(outputs: &[Output]) -> Vec<&Unit> {
        outputs
            .iter()
            .filter_map(|o| match o {
                Output::Unit(u) => Some(u),
                Output::Format { .. } => None,
            })
            .collect()
    }

    #[test]
    fn makes_a_keyframe_with_the_size_for_a_picture() {
        let mut encoder = JpegEncoder::new(80, 100);
        let outputs = encoder.encode(&frame(8, 4), 100, false).unwrap();
        let [unit] = units(&outputs)[..] else {
            panic!("one unit")
        };
        assert_eq!((unit.ts_us, unit.key), (100, true));
        assert_eq!(&unit.data[..2], [0xff, 0xd8], "not a JPEG");
        assert!(matches!(
            outputs[0],
            Output::Format {
                width: 8,
                height: 4,
                ..
            }
        ));
    }

    #[test]
    fn reports_the_size_after_the_scaling() {
        let mut encoder = JpegEncoder::new(80, 50);
        let outputs = encoder.encode(&frame(40, 20), 0, false).unwrap();
        assert!(matches!(
            outputs[0],
            Output::Format {
                width: 20,
                height: 10,
                ..
            }
        ));
    }

    #[test]
    fn fails_with_a_message_for_a_picture_that_cannot_be_read() {
        let mut broken = frame(8, 4);
        broken.data.truncate(10);
        assert!(JpegEncoder::new(80, 100).encode(&broken, 0, false).is_err());
    }

    #[test]
    fn knows_no_encoder_for_a_codec_that_is_not_there_yet() {
        let spec = VideoSpec {
            codec: "hevc".into(),
            fps: 30,
            bitrate: None,
            quality: None,
            scale: None,
        };
        assert!(make_video_encoder(&spec).is_err());
    }
}
