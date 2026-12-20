//! What a stream produces. The fields are those of the units of `appium:mediaStream` of the Android drivers, so that
//! the driver passes them on as they are: `seq` counts the units of a track, `ts` is in microseconds on one clock for all
//! tracks (the PipeWire clock of the capture), `key` tells that the unit can be decoded without the ones before it.

use base64::Engine;
use serde::Serialize;
use serde_json::json;

use crate::protocol::notification;

/// A track of a stream: `jpeg` is a stream of pictures that stand alone; `video` (H.264, HEVC) and `audio` are for the
/// encoders that are to come, and give the driver the same fields
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize)]
#[serde(rename_all = "lowercase")]
// Video and Audio have no encoder yet: they are here so that the wire does not change when one comes
#[allow(dead_code)]
pub enum Track {
    Jpeg,
    Video,
    Audio,
}

/// One unit of a track
pub struct Unit {
    pub track: Track,
    pub seq: u64,
    /// Microseconds since the stream started
    pub ts_us: i64,
    pub key: bool,
    pub data: Vec<u8>,
}

/// What an encoder hands over
pub enum Output {
    Unit(Unit),
    /// The size of what the track shows changed; also sent for the first picture
    Format {
        track: Track,
        width: usize,
        height: usize,
    },
}

impl Output {
    /// @returns The notification line for the output of a stream
    pub fn to_notification(&self, stream: &str) -> String {
        match self {
            Output::Unit(unit) => notification(
                "unit",
                json!({
                    "stream": stream,
                    "track": unit.track,
                    "seq": unit.seq,
                    "ts": unit.ts_us,
                    "key": unit.key,
                    "data": base64::engine::general_purpose::STANDARD.encode(&unit.data),
                }),
            ),
            Output::Format {
                track,
                width,
                height,
            } => notification(
                "format",
                json!({"stream": stream, "track": track, "width": width, "height": height}),
            ),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    #[test]
    fn a_unit_goes_out_with_the_fields_of_the_bidi_event() {
        let unit = Output::Unit(Unit {
            track: Track::Jpeg,
            seq: 7,
            ts_us: 1500,
            key: true,
            data: vec![0xff, 0xd8],
        });
        let v: Value = serde_json::from_str(&unit.to_notification("s1")).unwrap();
        assert_eq!(v["method"], "unit");
        assert_eq!(
            v["params"],
            json!({"stream": "s1", "track": "jpeg", "seq": 7, "ts": 1500, "key": true, "data": "/9g="})
        );
    }

    #[test]
    fn a_format_names_the_track_and_the_size() {
        let format = Output::Format {
            track: Track::Jpeg,
            width: 640,
            height: 480,
        };
        let v: Value = serde_json::from_str(&format.to_notification("s1")).unwrap();
        assert_eq!(v["method"], "format");
        assert_eq!(v["params"]["width"], 640);
    }
}
