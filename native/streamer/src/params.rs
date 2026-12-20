//! What a client asks `start` for. The request names the tracks: a video track with the codec that encodes it, and later
//! an audio track. Asking for a codec that does not exist is answered with what there is, so that a client can fall back.

use serde::Deserialize;
use serde_json::Value;

/// The codecs of the video track that this streamer can encode
/// `h264` also needs OpenH264 on the host
pub const VIDEO_CODECS: &[&str] = &["jpeg", "h264"];
/// The most pictures per second that a stream may ask for
pub const MAX_FPS: u32 = 240;
const MAX_SIDE: u32 = 100_000;
/// The bits per second that a video may ask for
const BITRATES: std::ops::RangeInclusive<u32> = 100_000..=50_000_000;

/// A part of the screen, in the logical pixels that pointer, window and screenshot coordinates use
#[derive(Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct Area {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
}

#[derive(Deserialize, Debug)]
#[serde(deny_unknown_fields)]
pub struct VideoSpec {
    pub codec: String,
    /// The most pictures per second
    pub fps: u32,
    /// Bits per second, for `h264`
    #[serde(default)]
    pub bitrate: Option<u32>,
    /// JPEG quality, 1 to 100
    #[serde(default)]
    pub quality: Option<u8>,
    /// The size of the pictures in percent, 1 to 100
    #[serde(default)]
    pub scale: Option<u8>,
}

#[derive(Deserialize, Debug)]
#[serde(deny_unknown_fields)]
pub struct StartParams {
    /// The id of the stream; the driver chooses it and the notifications carry it
    pub stream: String,
    pub area: Area,
    pub video: VideoSpec,
    /// Not supported yet; a request that has it is refused instead of streamed without sound
    #[serde(default)]
    pub audio: Option<Value>,
}

impl StartParams {
    /// @throws A message for the client if a value is out of range or asks for what the streamer cannot do
    pub fn validate(&self) -> Result<(), String> {
        if self.stream.is_empty() || self.stream.len() > 64 {
            return Err("the stream id must have 1 to 64 characters".into());
        }
        let Area { width, height, .. } = self.area;
        if width == 0 || height == 0 || width > MAX_SIDE || height > MAX_SIDE {
            return Err(format!(
                "the area must be 1 to {MAX_SIDE} pixels wide and high"
            ));
        }
        if self.audio.is_some() {
            return Err("an audio track is not supported yet".into());
        }
        let video = &self.video;
        if !VIDEO_CODECS.contains(&video.codec.as_str()) {
            return Err(format!(
                "the video codec '{}' is not supported; this streamer has: {}",
                video.codec,
                VIDEO_CODECS.join(", ")
            ));
        }
        if video.fps == 0 || video.fps > MAX_FPS {
            return Err(format!("fps must be 1 to {MAX_FPS}"));
        }
        if video.bitrate.is_some_and(|b| !BITRATES.contains(&b)) {
            return Err(format!(
                "bitrate must be {} to {}",
                BITRATES.start(),
                BITRATES.end()
            ));
        }
        for (name, value) in [("quality", video.quality), ("scale", video.scale)] {
            if value.is_some_and(|v| !(1..=100).contains(&v)) {
                return Err(format!("{name} must be 1 to 100"));
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn params(video: Value) -> Result<StartParams, serde_json::Error> {
        serde_json::from_value(json!({
            "stream": "s1",
            "area": {"x": 0, "y": 0, "width": 1280, "height": 800},
            "video": video,
        }))
    }

    #[test]
    fn accepts_a_jpeg_track_with_or_without_options() {
        let plain = params(json!({"codec": "jpeg", "fps": 10})).unwrap();
        assert!(plain.validate().is_ok());
        let full = params(json!({"codec": "jpeg", "fps": 60, "quality": 40, "scale": 50})).unwrap();
        assert!(full.validate().is_ok());
        let h264 = params(json!({"codec": "h264", "fps": 30, "bitrate": 2_000_000, "scale": 50}));
        assert!(h264.unwrap().validate().is_ok());
    }

    #[test]
    fn names_the_codecs_that_it_has_when_asked_for_another() {
        let hevc = params(json!({"codec": "hevc", "fps": 30})).unwrap();
        let message = hevc.validate().unwrap_err();
        assert!(
            message.contains("'hevc'") && message.contains("jpeg, h264"),
            "{message}"
        );
    }

    #[test]
    fn refuses_an_audio_track_instead_of_streaming_without_it() {
        let mut with_audio = params(json!({"codec": "jpeg", "fps": 5})).unwrap();
        with_audio.audio = Some(json!({}));
        assert!(with_audio.validate().unwrap_err().contains("audio"));
    }

    #[test]
    fn refuses_values_out_of_range() {
        for video in [
            json!({"codec": "jpeg", "fps": 0}),
            json!({"codec": "jpeg", "fps": 241}),
            json!({"codec": "jpeg", "fps": 5, "quality": 0}),
            json!({"codec": "jpeg", "fps": 5, "scale": 101}),
            json!({"codec": "h264", "fps": 5, "bitrate": 99_999}),
        ] {
            assert!(
                params(video.clone()).unwrap().validate().is_err(),
                "{video}"
            );
        }
        let mut empty_area = params(json!({"codec": "jpeg", "fps": 5})).unwrap();
        empty_area.area.width = 0;
        assert!(empty_area.validate().is_err());
    }

    #[test]
    fn refuses_a_field_that_it_does_not_know() {
        assert!(params(json!({"codec": "jpeg", "fps": 5, "profile": 1})).is_err());
    }
}
