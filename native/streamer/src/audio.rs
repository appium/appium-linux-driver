//! The audio track: what the default output plays, cut into AAC frames, with their times on the clock of the video.

use std::sync::mpsc::{sync_channel, SyncSender, TrySendError};
use std::sync::Arc;
use std::thread::{self, JoinHandle};

use crate::pipeline::{Emit, Slot};
use crate::unit::{Output, Track, Unit};

/// The sound of the track, as that of the Android drivers: AAC-LC, 44.1 kHz, mono, 64 kbit/s
pub const SAMPLE_RATE: u32 = 44_100;
pub const CHANNELS: u32 = 1;
pub const BITRATE: u32 = 64_000;
/// The samples of an AAC-LC frame
pub const FRAME_SAMPLES: usize = 1024;
/// Makes ADTS frames of samples
pub trait AudioEncoder: Send {
    /// @returns The samples that the codec delays the sound by
    fn get_delay(&self) -> u32;

    /// @param frame - `FRAME_SAMPLES` samples
    /// @returns The frame that is ready; empty while the encoder fills up
    fn encode(&mut self, frame: &[i16]) -> Result<Vec<u8>, String>;

    /// Forgets the sound that it holds back, which after a gap is from before it
    fn reset(&mut self) -> Result<(), String>;
}

/// Takes the sound as it is captured and sends the units of the audio track
pub struct Recorder {
    track: AudioTrack,
    slot: Arc<Slot>,
    stream: String,
    /// The lines for the writer thread, so that the caller never waits for the driver
    lines: Option<SyncSender<String>>,
    writer: Option<JoinHandle<()>>,
}

impl Recorder {
    /// @param slot - That of the video, whose first picture starts the clock
    /// @throws {std::io::Error} If the writer thread cannot be started
    pub fn new(
        encoder: Box<dyn AudioEncoder>,
        slot: Arc<Slot>,
        stream: String,
        emit: Emit,
    ) -> std::io::Result<Self> {
        let (lines, waiting) = sync_channel::<String>(QUEUE_UNITS);
        let writer = thread::Builder::new().name("sound".into()).spawn(move || {
            // Ends with the recorder, or with the driver
            for line in waiting {
                if !emit(&line) {
                    break;
                }
            }
        })?;
        Ok(Self {
            track: AudioTrack::new(encoder),
            slot,
            stream,
            lines: Some(lines),
            writer: Some(writer),
        })
    }

    /// Takes captured sound, 16 bit little-endian, that ends now.
    ///
    /// @throws {String} If it cannot be encoded, or the driver is gone
    pub fn push(&mut self, bytes: &[u8]) -> Result<(), String> {
        // There is no time to give a unit before the first picture
        let Some(origin) = self.slot.get_origin() else {
            return Ok(());
        };
        let samples: Vec<i16> = bytes
            .as_chunks::<2>()
            .0
            .iter()
            .map(|&b| i16::from_le_bytes(b))
            .collect();
        let Some(lines) = &self.lines else {
            return Ok(());
        };
        for unit in self
            .track
            .push(&samples, origin.elapsed().as_micros() as i64)?
        {
            // A unit that finds the queue full is left out; only `ts` shows it, as the driver numbers units anew
            let line = Output::Unit(unit).to_notification(&self.stream);
            if let Err(TrySendError::Disconnected(_)) = lines.try_send(line) {
                return Err("the driver is gone".into());
            }
        }
        Ok(())
    }
}

/// Waits for the units that wait, so that none comes after the stream has stopped
impl Drop for Recorder {
    fn drop(&mut self) {
        self.lines = None;
        if let Some(writer) = self.writer.take() {
            let _ = writer.join();
        }
    }
}

/// Sound that is this far from where the count of samples puts it follows a gap: a pause, or another device.
/// Less than that behind is tolerated, as late delivery looks the same as lost sound.
const MAX_DRIFT_US: i64 = 100_000;
/// Units that may wait for the driver to read them: some 6 s of sound
const QUEUE_UNITS: usize = 256;

/// Cuts the sound into frames and tells their time, which is counted in samples from where the sound began
struct AudioTrack {
    encoder: Box<dyn AudioEncoder>,
    /// Samples that do not fill a frame yet
    pending: Vec<i16>,
    /// When the sound that is counted began, on the clock of the stream
    start_us: Option<i64>,
    /// Samples that have gone to the encoder since then
    encoded: usize,
    /// Set while the count is ahead of the capture, until it is back
    easing: bool,
    seq: u64,
}

impl AudioTrack {
    fn new(encoder: Box<dyn AudioEncoder>) -> Self {
        Self {
            encoder,
            pending: Vec::new(),
            start_us: None,
            encoded: 0,
            easing: false,
            seq: 0,
        }
    }

    /// @param end_us - When the last of the samples was captured, on the clock of the stream
    /// @returns The units of the frames that the samples fill
    fn push(&mut self, samples: &[i16], end_us: i64) -> Result<Vec<Unit>, String> {
        let start_us = end_us - count_us(samples.len());
        let expected = self
            .start_us
            .map(|start| start + count_us(self.encoded + self.pending.len()));
        match expected {
            Some(at) if start_us - at <= MAX_DRIFT_US => {
                // Ahead after late sound came all at once: go back by less than a frame, so times go on
                self.easing = at - start_us > if self.easing { 0 } else { MAX_DRIFT_US };
                if self.easing {
                    let step = count_us(samples.len().min(FRAME_SAMPLES) / 2).min(at - start_us);
                    self.start_us = self.start_us.map(|start| start - step);
                }
            }
            // The first sound, or sound that follows a gap
            _ => {
                if expected.is_some() {
                    self.encoder.reset()?;
                }
                self.pending.clear();
                self.encoded = 0;
                // The first buffer may have come late, which those after it show
                self.easing = true;
                self.start_us = Some(start_us);
            }
        }
        self.pending.extend_from_slice(samples);
        let delay_us = count_us(self.encoder.get_delay() as usize);
        let mut units = Vec::new();
        while self.pending.len() >= FRAME_SAMPLES {
            let ts_us = self.start_us.unwrap_or_default() + count_us(self.encoded) - delay_us;
            let data = self.encoder.encode(&self.pending[..FRAME_SAMPLES])?;
            self.pending.drain(..FRAME_SAMPLES);
            self.encoded += FRAME_SAMPLES;
            // Before the stream began: the run-in of the encoder, or sound from before the first picture
            if data.is_empty() || ts_us < 0 {
                continue;
            }
            units.push(Unit {
                track: Track::Audio,
                seq: self.seq,
                ts_us,
                key: true,
                data,
            });
            self.seq += 1;
        }
        Ok(units)
    }
}

/// @returns How long that many samples play, in microseconds
fn count_us(samples: usize) -> i64 {
    (samples as u64 * 1_000_000 / u64::from(SAMPLE_RATE)) as i64
}

#[cfg(test)]
mod tests {
    use std::sync::mpsc::channel;
    use std::sync::Mutex;
    use std::time::Duration;

    use super::*;
    use crate::frame::{PixelFormat, RawFrame};

    /// Gives a byte for every frame, and delays the sound by one frame
    struct Counting(u8);

    impl AudioEncoder for Counting {
        fn get_delay(&self) -> u32 {
            FRAME_SAMPLES as u32
        }

        fn encode(&mut self, frame: &[i16]) -> Result<Vec<u8>, String> {
            assert_eq!(frame.len(), FRAME_SAMPLES);
            self.0 = self.0.wrapping_add(1);
            Ok(vec![self.0])
        }

        fn reset(&mut self) -> Result<(), String> {
            self.0 = 0;
            Ok(())
        }
    }

    const SECOND: i64 = 1_000_000;

    fn make_track() -> AudioTrack {
        AudioTrack::new(Box::new(Counting(0)))
    }

    fn get_times(units: &[Unit]) -> Vec<i64> {
        units.iter().map(|u| u.ts_us).collect()
    }

    #[test]
    fn counts_the_time_of_frames_in_samples_whatever_the_jitter_of_the_capture() {
        let mut track = make_track();
        let half = vec![0; FRAME_SAMPLES / 2];
        assert!(track.push(&half, SECOND).unwrap().is_empty());
        let start = SECOND - count_us(half.len());
        // A frame is full, and the next buffer comes late by less than a gap
        let first = track.push(&half, SECOND + 70_000).unwrap();
        assert_eq!(get_times(&first), [start - count_us(FRAME_SAMPLES)]);
        let second = track
            .push(&vec![0; FRAME_SAMPLES], SECOND + 80_000)
            .unwrap();
        assert_eq!(get_times(&second), [start]);
        assert_eq!((second[0].seq, second[0].key), (1, true));
        assert!(second[0].track == Track::Audio);
    }

    #[test]
    fn starts_the_count_again_after_a_gap() {
        let mut track = make_track();
        let frame = vec![0; FRAME_SAMPLES];
        track.push(&frame, SECOND).unwrap();
        // Half a frame is left over from before the gap, and is not joined to what comes after
        track.push(&frame[..FRAME_SAMPLES / 2], SECOND).unwrap();
        let after = track.push(&frame, 5 * SECOND).unwrap();
        assert_eq!(
            get_times(&after),
            [5 * SECOND - 2 * count_us(FRAME_SAMPLES)],
            "the start of the new sound, less the delay of the encoder"
        );
        assert_eq!(after[0].data, [1], "the encoder has started anew");
    }

    #[test]
    fn leaves_out_what_is_from_before_the_start_of_the_stream() {
        let mut track = make_track();
        // The sound began 10 ms before the stream
        let sound = vec![0; 3 * FRAME_SAMPLES];
        let units = track.push(&sound, count_us(sound.len()) - 10_000).unwrap();
        // Of three frames, the first two are from before 0: the run-in of the encoder and sound from before the picture
        assert_eq!(units.len(), 1);
        assert_eq!(units[0].data, [3]);
        assert!(units[0].ts_us >= 0);
    }

    #[test]
    fn eases_back_after_late_sound_that_comes_all_at_once() {
        let mut track = make_track();
        let frame = vec![0; FRAME_SAMPLES];
        let length = count_us(FRAME_SAMPLES);
        let mut units = Vec::new();
        // Frames 11 to 30 are held back, and all arrive with the last of them
        for i in 1..=100 {
            let arrival = if (11..30).contains(&i) { 30 } else { i };
            units.extend(track.push(&frame, arrival * length).unwrap());
        }
        let ts = get_times(&units);
        assert!(
            ts.windows(2).all(|w| w[1] - w[0] >= length / 2 - 2),
            "{ts:?}"
        );
        // The last frame was captured from 99 lengths on, and the encoder delays by one
        assert!((ts[ts.len() - 1] - 98 * length).abs() <= length / 2);
    }

    #[test]
    fn corrects_a_first_buffer_that_came_late_by_less_than_a_gap() {
        let mut track = make_track();
        let frame = vec![0; FRAME_SAMPLES];
        let length = count_us(FRAME_SAMPLES);
        let mut units = Vec::new();
        for i in 1..=20 {
            let arrival = if i == 1 { 4 } else { i };
            units.extend(track.push(&frame, arrival * length).unwrap());
        }
        let ts = get_times(&units);
        assert!(ts.windows(2).all(|w| w[1] > w[0]), "{ts:?}");
        assert!((ts[ts.len() - 1] - 18 * length).abs() <= length / 2);
    }

    #[test]
    fn does_not_wait_for_a_driver_that_does_not_read() {
        let slot = Arc::new(Slot::new(Duration::ZERO));
        slot.put(RawFrame {
            width: 1,
            height: 1,
            stride: 4,
            format: PixelFormat::Bgrx,
            data: vec![0; 4],
            pts_us: 0,
        });
        let (release, blocked) = channel::<()>();
        let blocked = Mutex::new(blocked);
        // Blocks until `release` is gone
        let emit: Emit = Arc::new(move |_| blocked.lock().unwrap().recv().is_ok());
        let mut recorder = Recorder::new(Box::new(Counting(0)), slot, "s".into(), emit).unwrap();
        thread::sleep(Duration::from_millis(100));
        for _ in 0..2 * QUEUE_UNITS {
            recorder.push(&[0; 2 * FRAME_SAMPLES]).unwrap();
        }
        drop(release);
    }
}
