//! The H.264 encoder of the video track; a new screen size makes a new encoder. It keeps the last picture, to code it
//! again when the screen does not change: as a keyframe for a client, or because it was skipped to hold the bitrate.

use std::sync::Arc;

use crate::encoder::VideoEncoder;
use crate::frame::RawFrame;
use crate::openh264::{Encoder, Library, Settings, MAX_LONG_SIDE, MAX_SHORT_SIDE, MIN_SIDE};
use crate::raster;
use crate::unit::{Output, Track, Unit};
use crate::yuv::{convert_to_i420, I420};

pub struct H264Encoder {
    library: Arc<Library>,
    fps: u32,
    /// None to go by the size of the pictures
    bitrate: Option<u32>,
    scale: u8,
    encoder: Option<Encoder>,
    picture: I420,
    behind: bool,
    /// Whether the last picture was skipped
    skipped: bool,
}

impl H264Encoder {
    pub fn new(library: Arc<Library>, fps: u32, bitrate: Option<u32>, scale: u8) -> Self {
        Self {
            library,
            fps,
            bitrate,
            scale,
            encoder: None,
            picture: I420 {
                width: 0,
                height: 0,
                y: Vec::new(),
                u: Vec::new(),
                v: Vec::new(),
            },
            behind: false,
            skipped: false,
        }
    }

    fn encode_picture(&mut self, ts_us: i64, key: bool) -> Result<Vec<Output>, String> {
        let size = (self.picture.width, self.picture.height);
        if self.encoder.as_ref().is_none_or(|e| e.get_size() != size) {
            self.encoder = Some(Encoder::new(
                &self.library,
                Settings {
                    width: size.0,
                    height: size.1,
                    fps: self.fps,
                    bitrate: self
                        .bitrate
                        .unwrap_or_else(|| get_default_bitrate(size.0, size.1, self.fps)),
                },
            )?);
        }
        let encoder = self.encoder.as_mut().expect("made above");
        let encoded = encoder.encode(&self.picture, ts_us / 1000, key)?;
        // A keyframe may take seconds of the bitrate, which only further calls pay off. It is paid when two pictures in a
        // row get through, or the next change would be held back.
        self.behind = self.skipped || encoded.as_ref().is_none_or(|e| e.key);
        self.skipped = encoded.is_none();
        let Some(encoded) = encoded else {
            return Ok(Vec::new());
        };
        Ok(vec![
            Output::Format {
                track: Track::Video,
                width: size.0,
                height: size.1,
            },
            Output::Unit(Unit {
                track: Track::Video,
                seq: 0,
                ts_us,
                key: encoded.key,
                data: encoded.data,
            }),
        ])
    }
}

impl VideoEncoder for H264Encoder {
    fn encode(&mut self, frame: &RawFrame, ts_us: i64, key: bool) -> Result<Vec<Output>, String> {
        let raster = frame.to_raster()?;
        let (width, height) = fit_size(raster.width, raster.height, self.scale)?;
        convert_to_i420(&raster::shrink(raster, width, height), &mut self.picture);
        self.encode_picture(ts_us, key)
    }

    fn repeat(&mut self, ts_us: i64, key: bool) -> Result<Vec<Output>, String> {
        if self.encoder.is_none() {
            return Ok(Vec::new());
        }
        self.encode_picture(ts_us, key)
    }

    fn is_behind(&self) -> bool {
        self.behind
    }
}

/// @returns A quarter of a bit for each pixel of a second, 4 to 50 Mbit/s: scrolling text needs about that, or so much
/// is skipped that every picture that is kept differs enough to become a keyframe
fn get_default_bitrate(width: usize, height: usize, fps: u32) -> u32 {
    let bits = width as u64 * height as u64 * u64::from(fps) / 4;
    bits.clamp(4_000_000, 50_000_000) as u32
}

/// @returns The size to encode a picture at: scaled, shrunk to what the encoder takes, and even
/// @throws If the picture is too small for H.264
fn fit_size(width: usize, height: usize, scale: u8) -> Result<(usize, usize), String> {
    let percent = usize::from(scale.min(100));
    let (mut w, mut h) = (width * percent / 100, height * percent / 100);
    let (max_w, max_h) = if w >= h {
        (MAX_LONG_SIDE, MAX_SHORT_SIDE)
    } else {
        (MAX_SHORT_SIDE, MAX_LONG_SIDE)
    };
    if w > max_w {
        (w, h) = (max_w, h * max_w / w);
    }
    if h > max_h {
        (w, h) = (w * max_h / h, max_h);
    }
    let (w, h) = (w & !1, h & !1);
    if w < MIN_SIDE || h < MIN_SIDE {
        return Err(format!(
            "a picture of {w}x{h} is too small for H.264, which needs {MIN_SIDE} pixels a side"
        ));
    }
    Ok((w, h))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::frame::PixelFormat;

    fn make_frame(width: u32, height: u32, value: u8) -> RawFrame {
        RawFrame {
            width,
            height,
            stride: width as usize * 4,
            format: PixelFormat::Bgrx,
            data: vec![value; width as usize * height as usize * 4],
            pts_us: 0,
        }
    }

    /// @returns None, to skip the test, where OpenH264 is not installed
    fn make_encoder(scale: u8) -> Option<H264Encoder> {
        match Library::load() {
            Ok(library) => Some(H264Encoder::new(library, 30, Some(1_000_000), scale)),
            Err(reason) => {
                eprintln!("skipped: {reason}");
                None
            }
        }
    }

    /// @returns The types of the NAL units of an Annex-B stream
    fn read_nal_types(data: &[u8]) -> Vec<u8> {
        data.windows(4)
            .enumerate()
            .filter(|(_, w)| w[..3] == [0, 0, 1])
            .map(|(_, w)| w[3] & 0x1f)
            .collect()
    }

    fn find_unit(outputs: &[Output]) -> &Unit {
        outputs
            .iter()
            .find_map(|o| match o {
                Output::Unit(u) => Some(u),
                Output::Format { .. } => None,
            })
            .expect("a unit")
    }

    const SPS: u8 = 7;
    const PPS: u8 = 8;
    const IDR: u8 = 5;

    #[test]
    fn fits_the_size_into_what_the_encoder_takes() {
        assert_eq!(fit_size(1920, 1080, 100), Ok((1920, 1080)));
        assert_eq!(fit_size(1921, 1081, 100), Ok((1920, 1080)));
        assert_eq!(fit_size(1920, 1080, 50), Ok((960, 540)));
        assert_eq!(fit_size(5120, 1440, 100), Ok((3840, 1080)));
        assert_eq!(fit_size(1440, 5120, 100), Ok((1080, 3840)));
        assert_eq!(fit_size(3840, 2400, 100), Ok((3456, 2160)));
        assert!(fit_size(20, 20, 50).is_err());
    }

    #[test]
    fn takes_more_bits_by_default_for_a_larger_or_faster_picture() {
        assert_eq!(get_default_bitrate(640, 480, 30), 4_000_000);
        assert_eq!(get_default_bitrate(1920, 1080, 30), 15_552_000);
        assert_eq!(get_default_bitrate(1920, 1080, 15), 7_776_000);
        assert_eq!(get_default_bitrate(3840, 2160, 30), 50_000_000);
    }

    #[test]
    fn is_behind_after_a_keyframe_until_repeats_get_through() {
        let Some(mut encoder) = make_encoder(100) else {
            return;
        };
        encoder.encode(&make_noise(1), 0, false).unwrap();
        assert!(encoder.is_behind());
        let mut sent = Vec::new();
        for n in 1..600 {
            sent.extend(encoder.repeat(n * 33_000, false).unwrap());
            if !encoder.is_behind() {
                break;
            }
        }
        assert!(!encoder.is_behind(), "it is paid off");
        assert!(!find_unit(&sent).key);
    }

    #[test]
    fn starts_with_a_keyframe_that_carries_the_parameter_sets_and_goes_on_without() {
        let Some(mut encoder) = make_encoder(100) else {
            return;
        };
        let first = encoder.encode(&make_frame(64, 48, 10), 0, false).unwrap();
        assert!(matches!(
            first[0],
            Output::Format {
                track: Track::Video,
                width: 64,
                height: 48
            }
        ));
        let types = read_nal_types(&find_unit(&first).data);
        assert!(find_unit(&first).key);
        assert!(
            types.contains(&SPS) && types.contains(&PPS) && types.contains(&IDR),
            "{types:?}"
        );
        // A small change: a whole new screen may make a keyframe of its own
        let mut changed = make_frame(64, 48, 10);
        changed.data[..64].fill(200);
        let second = encoder.encode(&changed, 33_000, false).unwrap();
        assert!(!find_unit(&second).key);
        assert!(!read_nal_types(&find_unit(&second).data).contains(&SPS));
    }

    #[test]
    fn makes_a_keyframe_when_asked_and_repeats_the_last_picture_as_one() {
        let Some(mut encoder) = make_encoder(100) else {
            return;
        };
        assert!(
            encoder.repeat(0, true).unwrap().is_empty(),
            "there is no picture"
        );
        encoder.encode(&make_frame(64, 48, 10), 0, false).unwrap();
        let forced = encoder
            .encode(&make_frame(64, 48, 90), 33_000, true)
            .unwrap();
        assert!(find_unit(&forced).key);
        let again = encoder.repeat(66_000, true).unwrap();
        assert!(find_unit(&again).key);
        assert!(read_nal_types(&find_unit(&again).data).contains(&SPS));
        assert_eq!(find_unit(&again).ts_us, 66_000);
    }

    #[test]
    fn starts_over_with_a_keyframe_when_the_size_changes() {
        let Some(mut encoder) = make_encoder(100) else {
            return;
        };
        encoder.encode(&make_frame(64, 48, 10), 0, false).unwrap();
        let resized = encoder
            .encode(&make_frame(96, 64, 10), 33_000, false)
            .unwrap();
        assert!(matches!(
            resized[0],
            Output::Format {
                width: 96,
                height: 64,
                ..
            }
        ));
        assert!(find_unit(&resized).key);
    }

    /// @returns A picture of noise, which takes many bits, and differs with the seed
    fn make_noise(seed: u32) -> RawFrame {
        let mut frame = make_frame(320, 240, 0);
        let mut state = seed;
        for byte in &mut frame.data {
            state = state.wrapping_mul(1_103_515_245).wrapping_add(12_345);
            *byte = (state >> 16) as u8;
        }
        frame
    }

    #[test]
    fn skips_pictures_to_hold_the_bitrate_and_codes_the_last_one_when_repeated() {
        let Some(mut encoder) = make_encoder(100) else {
            return;
        };
        encoder.encode(&make_noise(1), 0, false).unwrap();
        let skipped = (2..30).any(|n| {
            let outputs = encoder
                .encode(&make_noise(n), i64::from(n) * 33_000, false)
                .unwrap();
            outputs.is_empty() && encoder.is_behind()
        });
        assert!(skipped, "noise is more than 1 Mbit/s takes");
        // A change of scene makes a keyframe, which is followed by one more picture
        let done = (30..600).any(|n| {
            !encoder.repeat(n * 33_000, false).unwrap().is_empty() && !encoder.is_behind()
        });
        assert!(done, "the picture gets through");
    }
}
