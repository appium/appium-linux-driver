//! From raw pictures to units. The thread that receives the pictures from the compositor must not wait for an encoder, so
//! the pictures go through a slot that holds the newest one: if the encoders are behind, the older picture is dropped, and
//! the last picture of a change is never lost, as it is the newest. The slot also spaces the pictures by the `fps` that the
//! client asked for. Several encoders work on different pictures at once when the codec lets them (JPEG does: every
//! picture stands alone); a sequencer puts what they make in the order of the pictures and numbers it, so that the client
//! cannot tell.

use std::collections::{BTreeMap, HashMap};
use std::sync::mpsc::Sender;
use std::sync::{Arc, Condvar, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use crate::encoder::VideoEncoder;
use crate::frame::RawFrame;
use crate::unit::{Output, Track};

/// Hands a line to the driver; false if the driver is gone
pub type Emit = Arc<dyn Fn(&str) -> bool + Send + Sync>;

/// The pictures that fail one after another before the stream gives up
const MAX_CONSECUTIVE_FAILURES: u32 = 5;

struct SlotState {
    frame: Option<RawFrame>,
    closed: Option<String>,
    /// Memory of pictures that are done with, for the pictures that come
    spare: Vec<Vec<u8>>,
    /// The number of the next picture that is given out
    next_index: u64,
    /// Whether the client needs a keyframe
    key_wanted: bool,
    /// Whether the encoder left out the last picture, which is then to be coded again
    behind: bool,
    /// Whether the picture that was given out last was one given again
    repeating: bool,
    /// When the first picture came, which the clock of the units starts at
    origin: Option<Instant>,
    /// When a picture was last given out, and its time, to tell the time of one that is given out again
    last: Option<(Instant, i64)>,
    /// The time of the first picture, which the clock of the units starts at
    base_pts: Option<i64>,
    /// Not before this is the next picture given out
    next_allowed: Instant,
}

impl SlotState {
    fn keep_memory(&mut self, memory: Vec<u8>) {
        if self.spare.len() < SPARE_PICTURES {
            self.spare.push(memory);
        }
    }
}

/// How many pictures of memory the slot keeps: one that is copied, those that are encoded, and one that waits
const SPARE_PICTURES: usize = 4;

/// Holds the newest picture, and the reason the stream ended, if it did
pub struct Slot {
    state: Mutex<SlotState>,
    changed: Condvar,
    interval: Duration,
}

/// A picture that is taken out of the slot, with its place in the stream
pub struct Numbered {
    pub index: u64,
    /// Microseconds since the first picture
    pub ts_us: i64,
    pub frame: RawFrame,
    /// Whether to make a keyframe of it
    pub key: bool,
}

/// What an encoder thread waits for
pub enum Taken {
    Frame(Numbered),
    /// No new picture has come, and the last one is to be coded again: the client needs a keyframe, or it was left out
    Again {
        index: u64,
        ts_us: i64,
        key: bool,
    },
    Closed(String),
}

impl Slot {
    /// @param interval - The least time between two pictures that are given out
    pub fn new(interval: Duration) -> Self {
        Self {
            state: Mutex::new(SlotState {
                frame: None,
                closed: None,
                spare: Vec::new(),
                next_index: 0,
                key_wanted: false,
                behind: false,
                repeating: false,
                origin: None,
                last: None,
                base_pts: None,
                next_allowed: Instant::now(),
            }),
            changed: Condvar::new(),
            interval,
        }
    }

    /// Puts a picture in the slot, in place of the one that nobody took, whose memory is kept for the next
    pub fn put(&self, frame: RawFrame) {
        let mut state = self.state.lock().unwrap();
        if state.closed.is_some() {
            state.keep_memory(frame.data);
            return;
        }
        state.origin.get_or_insert_with(Instant::now);
        if let Some(replaced) = state.frame.replace(frame) {
            state.keep_memory(replaced.data);
        }
        self.changed.notify_all();
    }

    /// @returns Memory to copy a picture into, which has the size of an earlier one if there is any
    pub fn spare(&self) -> Vec<u8> {
        self.state.lock().unwrap().spare.pop().unwrap_or_default()
    }

    /// Gives back the memory of a picture that has been encoded
    pub fn recycle(&self, memory: Vec<u8>) {
        self.state.lock().unwrap().keep_memory(memory);
    }

    /// Ends the stream; the first reason is kept
    pub fn close(&self, reason: impl Into<String>) {
        let mut state = self.state.lock().unwrap();
        state.closed.get_or_insert_with(|| reason.into());
        self.changed.notify_all();
    }

    /// @returns Why the stream ended, if it did
    pub fn reason(&self) -> Option<String> {
        self.state.lock().unwrap().closed.clone()
    }

    /// @returns When the time of the units is 0, once the first picture has come
    pub fn get_origin(&self) -> Option<Instant> {
        self.state.lock().unwrap().origin
    }

    /// Asks for a keyframe: the next picture, or the last one again if none comes
    pub fn request_key(&self) {
        self.state.lock().unwrap().key_wanted = true;
        self.changed.notify_all();
    }

    /// Tells whether the encoder left out the picture that it took last
    pub fn set_behind(&self, behind: bool) {
        self.state.lock().unwrap().behind = behind;
    }

    /// Waits for a picture and for its time, then gives out the newest. A picture that came before the end is still given.
    pub fn take(&self) -> Taken {
        let mut state = self.state.lock().unwrap();
        loop {
            let again = state.key_wanted && state.closed.is_none() && state.last.is_some();
            if state.frame.is_some() || again {
                let wait = state.next_allowed.saturating_duration_since(Instant::now());
                // A picture that is ready is given out when its time has come, or at once when the stream has ended
                if wait.is_zero() || state.closed.is_some() {
                    return self.give_out(&mut state);
                }
                // A newer picture that comes meanwhile is the one that is given out
                state = self.changed.wait_timeout(state, wait).unwrap().0;
                continue;
            }
            if let Some(reason) = &state.closed {
                return Taken::Closed(reason.clone());
            }
            if state.behind {
                // The first time an interval more than a new picture would need, so that one that is on its way goes first
                let grace = if state.repeating {
                    Duration::ZERO
                } else {
                    self.interval
                };
                let wait = (state.next_allowed + grace).saturating_duration_since(Instant::now());
                if wait.is_zero() {
                    return self.give_out(&mut state);
                }
                state = self.changed.wait_timeout(state, wait).unwrap().0;
                continue;
            }
            state = self.changed.wait(state).unwrap();
        }
    }

    /// @returns The picture that waits, or else the order to code the last one again
    fn give_out(&self, state: &mut SlotState) -> Taken {
        let now = Instant::now();
        state.next_allowed = now + self.interval;
        let index = state.next_index;
        state.next_index += 1;
        let key = std::mem::take(&mut state.key_wanted);
        state.behind = false;
        let frame = state.frame.take();
        state.repeating = frame.is_none();
        let captured = frame
            .as_ref()
            .map(|f| (f.pts_us - *state.base_pts.get_or_insert(f.pts_us)).max(0));
        let ts_us = match (captured, state.last) {
            // Times never go back, which a picture that was coded again could make them do
            (Some(ts), Some((_, last))) => ts.max(last + 1),
            (Some(ts), None) => ts,
            (None, Some((at, last))) => last + (now - at).as_micros() as i64,
            (None, None) => 0,
        };
        state.last = Some((now, ts_us));
        match frame {
            Some(frame) => Taken::Frame(Numbered {
                index,
                ts_us,
                frame,
                key,
            }),
            None => Taken::Again { index, ts_us, key },
        }
    }
}

/// Puts what the encoders make in the order of the pictures, numbers the units of each track, and tells the size of a
/// track when it is new
#[derive(Default)]
struct Sequencer {
    next: u64,
    /// The outputs of the pictures that are done before their turn; none for a picture that failed
    done: BTreeMap<u64, Option<Vec<Output>>>,
    seqs: HashMap<Track, u64>,
    sizes: HashMap<Track, (usize, usize)>,
    failures: u32,
}

impl Sequencer {
    /// @param index - The picture
    /// @param outputs - What its encoder made; None if it failed
    /// @returns The outputs that are ready now, in order: those of this picture and of the ones after it that were waiting
    fn complete(&mut self, index: u64, outputs: Option<Vec<Output>>) -> Vec<Output> {
        self.done.insert(index, outputs);
        let mut ready = Vec::new();
        while let Some(outputs) = self.done.remove(&self.next) {
            self.next += 1;
            for output in outputs.into_iter().flatten() {
                match output {
                    Output::Format {
                        track,
                        width,
                        height,
                    } => {
                        if self.sizes.insert(track, (width, height)) != Some((width, height)) {
                            ready.push(Output::Format {
                                track,
                                width,
                                height,
                            });
                        }
                    }
                    Output::Unit(mut unit) => {
                        let seq = self.seqs.entry(unit.track).or_insert(0);
                        unit.seq = *seq;
                        *seq += 1;
                        ready.push(Output::Unit(unit));
                    }
                }
            }
        }
        ready
    }

    /// @returns How many pictures failed in a row, counting this result
    fn note(&mut self, succeeded: bool) -> u32 {
        self.failures = if succeeded { 0 } else { self.failures + 1 };
        self.failures
    }
}

/// Encodes the pictures of the slot until the stream ends, with one thread for each of the encoders.
///
/// @param first - Gets the size of the first picture, or why there is none
/// @returns Why the stream ended: the reason that closed the slot, or that the driver went away, or that the encoders failed
pub fn run_encoders(
    slot: &Arc<Slot>,
    encoders: Vec<Box<dyn VideoEncoder>>,
    stream: &str,
    emit: &Emit,
    first: &Sender<Result<(usize, usize), String>>,
) -> String {
    let sequencer = Mutex::new(Sequencer::default());
    let reported = Mutex::new(false);
    thread::scope(|scope| {
        for mut encoder in encoders {
            let (sequencer, reported) = (&sequencer, &reported);
            scope.spawn(move || loop {
                let (index, result) = match slot.take() {
                    Taken::Frame(numbered) => {
                        let result = encoder.encode(&numbered.frame, numbered.ts_us, numbered.key);
                        slot.recycle(numbered.frame.data);
                        (numbered.index, result)
                    }
                    Taken::Again { index, ts_us, key } => (index, encoder.repeat(ts_us, key)),
                    Taken::Closed(_) => return,
                };
                slot.set_behind(encoder.is_behind());
                if let Err(message) = &result {
                    eprintln!("cannot encode a picture: {message}");
                }
                // The lock is kept while the lines are written, so that they are in order
                let mut sequencer = sequencer.lock().unwrap();
                let failures = sequencer.note(result.is_ok());
                let failed_with = result.as_ref().err().cloned();
                let ready = sequencer.complete(index, result.ok());
                let mut reported = reported.lock().unwrap();
                for output in &ready {
                    if !*reported {
                        if let Output::Format { width, height, .. } = output {
                            *reported = true;
                            let _ = first.send(Ok((*width, *height)));
                        }
                    }
                    if !emit(&output.to_notification(stream)) {
                        slot.close("the driver is gone");
                        return;
                    }
                }
                if let Some(message) = failed_with {
                    if !*reported {
                        *reported = true;
                        let _ = first.send(Err(message.clone()));
                    }
                    if failures >= MAX_CONSECUTIVE_FAILURES {
                        slot.close(format!("error: {message}"));
                        return;
                    }
                }
            });
        }
    });
    match slot.take() {
        Taken::Closed(reason) => reason,
        // The workers have all gone: a picture that is left is of no use
        Taken::Frame(_) | Taken::Again { .. } => "ended".into(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::frame::PixelFormat;
    use serde_json::Value;
    use std::sync::mpsc::channel;

    fn frame(pts_us: i64) -> RawFrame {
        RawFrame {
            width: 4,
            height: 2,
            stride: 16,
            format: PixelFormat::Bgrx,
            data: vec![50; 32],
            pts_us,
        }
    }

    #[test]
    fn the_memory_of_pictures_that_are_replaced_or_encoded_is_given_out_again() {
        let slot = Slot::new(Duration::ZERO);
        assert!(slot.spare().is_empty(), "there is none at first");
        slot.put(frame(1));
        slot.put(frame(2)); // replaces the first
        assert_eq!(slot.spare().len(), 32);
        slot.recycle(vec![0; 8]);
        assert_eq!(slot.spare().len(), 8);
        slot.close("ended");
        slot.put(frame(3)); // too late for the stream
        assert_eq!(slot.spare().len(), 32);
        assert_eq!(slot.reason().as_deref(), Some("ended"));
    }

    /// Makes a unit per picture whose data is the pts of the picture, after a pause that makes the pictures finish out of order
    struct Slow {
        pause: fn(i64) -> Duration,
    }

    impl VideoEncoder for Slow {
        fn encode(&mut self, frame: &RawFrame, ts_us: i64, _: bool) -> Result<Vec<Output>, String> {
            thread::sleep((self.pause)(frame.pts_us));
            Ok(vec![
                Output::Format {
                    track: Track::Jpeg,
                    width: 4,
                    height: 2,
                },
                Output::Unit(crate::unit::Unit {
                    track: Track::Jpeg,
                    seq: 99,
                    ts_us,
                    key: true,
                    data: vec![frame.pts_us as u8],
                }),
            ])
        }
    }

    struct Failing;

    impl VideoEncoder for Failing {
        fn encode(&mut self, _: &RawFrame, _: i64, _: bool) -> Result<Vec<Output>, String> {
            Err("no way".into())
        }
    }

    fn collector() -> (Arc<Mutex<Vec<Value>>>, Emit) {
        let lines = Arc::new(Mutex::new(Vec::new()));
        let sink = lines.clone();
        let emit: Emit = Arc::new(move |line: &str| {
            sink.lock()
                .unwrap()
                .push(serde_json::from_str(line).unwrap());
            true
        });
        (lines, emit)
    }

    fn units(lines: &Arc<Mutex<Vec<Value>>>) -> Vec<Value> {
        lines
            .lock()
            .unwrap()
            .iter()
            .filter(|l| l["method"] == "unit")
            .map(|l| l["params"].clone())
            .collect()
    }

    #[test]
    fn keeps_the_newest_picture_and_gives_a_picture_that_came_before_the_end() {
        let slot = Slot::new(Duration::ZERO);
        slot.put(frame(1));
        slot.put(frame(2));
        slot.close("ended");
        slot.put(frame(3)); // after the end: nobody is interested
        let Taken::Frame(newest) = slot.take() else {
            panic!("a picture")
        };
        assert_eq!((newest.frame.pts_us, newest.index), (2, 0));
        assert!(matches!(slot.take(), Taken::Closed(reason) if reason == "ended"));
    }

    #[test]
    fn keeps_the_first_reason_of_the_end() {
        let slot = Slot::new(Duration::ZERO);
        slot.close("first");
        slot.close("second");
        assert!(matches!(slot.take(), Taken::Closed(reason) if reason == "first"));
    }

    #[test]
    fn gives_out_the_newest_picture_when_its_time_has_come_and_numbers_them_from_the_first() {
        let slot = Arc::new(Slot::new(Duration::from_millis(150)));
        slot.put(frame(1_000));
        let Taken::Frame(one) = slot.take() else {
            panic!("a picture")
        };
        assert_eq!((one.index, one.ts_us), (0, 0));
        let putter = {
            let slot = slot.clone();
            thread::spawn(move || {
                thread::sleep(Duration::from_millis(30));
                slot.put(frame(2_000));
                slot.put(frame(3_000)); // within the interval: replaces the one before
            })
        };
        let begun = Instant::now();
        let Taken::Frame(two) = slot.take() else {
            panic!("a picture")
        };
        putter.join().unwrap();
        assert!(
            begun.elapsed() >= Duration::from_millis(100),
            "{:?}",
            begun.elapsed()
        );
        assert_eq!((two.index, two.ts_us, two.frame.pts_us), (1, 2_000, 3_000));
    }

    #[test]
    fn marks_the_next_picture_as_a_keyframe_or_gives_the_last_one_again() {
        let slot = Slot::new(Duration::ZERO);
        slot.request_key(); // nothing to code again yet
        slot.put(frame(1_000));
        assert!(matches!(slot.take(), Taken::Frame(n) if n.key && n.ts_us == 0));
        thread::sleep(Duration::from_millis(5));
        slot.request_key();
        let Taken::Again { index, ts_us, key } = slot.take() else {
            panic!("the last picture again")
        };
        assert_eq!((index, key), (1, true));
        assert!(ts_us >= 5_000, "{ts_us}");
        // A picture that was captured before the repeat still comes after it in time
        slot.put(frame(1_001));
        assert!(matches!(slot.take(), Taken::Frame(n) if !n.key && n.ts_us > ts_us));
        slot.request_key();
        slot.close("ended");
        assert!(matches!(slot.take(), Taken::Closed(_)));
    }

    #[test]
    fn gives_a_skipped_picture_again_only_if_no_newer_one_comes() {
        let slot = Slot::new(Duration::from_millis(40));
        slot.put(frame(1_000));
        assert!(matches!(slot.take(), Taken::Frame(_)));
        slot.set_behind(true);
        slot.put(frame(2_000));
        assert!(matches!(slot.take(), Taken::Frame(n) if n.frame.pts_us == 2_000));
        slot.set_behind(true);
        let begun = Instant::now();
        assert!(matches!(slot.take(), Taken::Again { key: false, .. }));
        assert!(begun.elapsed() >= Duration::from_millis(60));
        slot.close("ended");
        assert!(matches!(slot.take(), Taken::Closed(_)));
    }

    #[test]
    fn puts_what_the_encoders_make_in_the_order_of_the_pictures_and_numbers_it() {
        // The first picture takes the longest, so the others are done before it
        let slot = Arc::new(Slot::new(Duration::ZERO));
        let (lines, emit) = collector();
        let (first_tx, first_rx) = channel();
        let encoders: Vec<Box<dyn VideoEncoder>> = (0..3)
            .map(|_| {
                Box::new(Slow {
                    pause: |pts| Duration::from_millis(if pts == 1 { 120 } else { 5 }),
                }) as Box<dyn VideoEncoder>
            })
            .collect();
        let worker = {
            let slot = slot.clone();
            thread::spawn(move || run_encoders(&slot, encoders, "s", &emit, &first_tx))
        };
        for pts in 1..=4 {
            slot.put(frame(pts));
            thread::sleep(Duration::from_millis(15));
        }
        assert_eq!(
            first_rx.recv_timeout(Duration::from_secs(2)).unwrap(),
            Ok((4, 2))
        );
        thread::sleep(Duration::from_millis(200));
        slot.close("stopped");
        assert_eq!(worker.join().unwrap(), "stopped");
        let units = units(&lines);
        assert_eq!(
            units
                .iter()
                .map(|u| u["seq"].as_u64().unwrap())
                .collect::<Vec<_>>(),
            [0, 1, 2, 3]
        );
        // base64 of the bytes 1 to 4
        assert_eq!(
            units
                .iter()
                .map(|u| u["data"].as_str().unwrap())
                .collect::<Vec<_>>(),
            ["AQ==", "Ag==", "Aw==", "BA=="]
        );
        let formats = lines
            .lock()
            .unwrap()
            .iter()
            .filter(|l| l["method"] == "format")
            .count();
        assert_eq!(formats, 1, "the size is told once");
    }

    #[test]
    fn tells_the_size_again_when_it_changes() {
        let mut sequencer = Sequencer::default();
        let format = |w| Output::Format {
            track: Track::Jpeg,
            width: w,
            height: 2,
        };
        let count = |outputs: Vec<Output>| {
            outputs
                .iter()
                .filter(|o| matches!(o, Output::Format { .. }))
                .count()
        };
        assert_eq!(count(sequencer.complete(0, Some(vec![format(4)]))), 1);
        assert_eq!(count(sequencer.complete(1, Some(vec![format(4)]))), 0);
        assert_eq!(count(sequencer.complete(2, Some(vec![format(8)]))), 1);
    }

    #[test]
    fn goes_on_after_a_picture_that_failed() {
        let mut sequencer = Sequencer::default();
        assert!(
            sequencer.complete(1, Some(vec![])).is_empty(),
            "waits for the picture before"
        );
        assert!(
            sequencer.complete(0, None).is_empty(),
            "a failed picture makes nothing, and does not block"
        );
        assert_eq!(sequencer.next, 2);
    }

    #[test]
    fn gives_up_after_pictures_that_fail_and_tells_the_first_failure() {
        let slot = Arc::new(Slot::new(Duration::ZERO));
        let (_lines, emit) = collector();
        let (first_tx, first_rx) = channel();
        let worker = {
            let slot = slot.clone();
            thread::spawn(move || {
                run_encoders(&slot, vec![Box::new(Failing)], "s", &emit, &first_tx)
            })
        };
        for i in 0..MAX_CONSECUTIVE_FAILURES + 2 {
            slot.put(frame(i64::from(i)));
            thread::sleep(Duration::from_millis(15));
        }
        assert_eq!(
            first_rx.recv_timeout(Duration::from_secs(2)).unwrap(),
            Err("no way".into())
        );
        assert_eq!(worker.join().unwrap(), "error: no way");
    }

    #[test]
    fn stops_when_the_driver_is_gone() {
        let slot = Arc::new(Slot::new(Duration::ZERO));
        let emit: Emit = Arc::new(|_| false);
        let (first_tx, _rx) = channel();
        slot.put(frame(1));
        let encoders: Vec<Box<dyn VideoEncoder>> = vec![Box::new(Slow {
            pause: |_| Duration::ZERO,
        })];
        let reason = run_encoders(&slot, encoders, "s", &emit, &first_tx);
        assert_eq!(reason, "the driver is gone");
    }
}
