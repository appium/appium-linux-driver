//! FDK AAC, loaded from the host, as no encoder is shipped. Only what AAC-LC in ADTS needs is declared, as
//! `aacenc_lib.h` of version 2 (`libfdk-aac.so.2`) has it.

use std::ffi::{c_int, c_uint, c_void};
use std::mem::size_of;
use std::ptr::{null, null_mut};
use std::sync::Arc;

use libloading::Library as SharedObject;

use crate::audio::{AudioEncoder, BITRATE, CHANNELS, FRAME_SAMPLES, SAMPLE_RATE};

/// Names a library of the user's own
pub const LIBRARY_ENV: &str = "APPIUM_LINUX_FDK_AAC";

/// The functions of a loaded FDK AAC
pub struct Library {
    open: Open,
    close: Close,
    set_param: SetParam,
    encode: Encode,
    get_info: GetInfo,
    /// Keeps the functions above loaded
    _object: SharedObject,
}

impl Library {
    /// Loads the library and makes sure that it can make an encoder.
    ///
    /// @throws A message that says what to install if there is no usable library
    pub fn load() -> Result<Arc<Self>, String> {
        let name = std::env::var(LIBRARY_ENV)
            .ok()
            .filter(|path| !path.is_empty())
            .unwrap_or_else(|| LIBRARY_NAME.to_owned());
        // SAFETY: the library is FDK AAC by its name, or the one that the user points at
        let object = unsafe { SharedObject::new(&name) }.map_err(|_| {
            format!("FDK AAC is not installed ({name} does not load); install it or name it with {LIBRARY_ENV}")
        })?;
        macro_rules! find {
            ($symbol:literal) => {
                // SAFETY: the type is that of the function in the header
                *unsafe { object.get($symbol) }
                    .map_err(|_| "the library is not FDK AAC".to_owned())?
            };
        }
        let library = Arc::new(Self {
            open: find!(b"aacEncOpen\0"),
            close: find!(b"aacEncClose\0"),
            set_param: find!(b"aacEncoder_SetParam\0"),
            encode: find!(b"aacEncEncode\0"),
            get_info: find!(b"aacEncInfo\0"),
            _object: object,
        });
        drop(Encoder::new(&library)?);
        Ok(library)
    }
}

/// An encoder of the library, closed with it
pub struct Encoder {
    library: Arc<Library>,
    handle: *mut c_void,
    delay: u32,
}

// SAFETY: an FDK encoder has no thread affinity, and one owner uses it
unsafe impl Send for Encoder {}

impl Encoder {
    /// Makes an encoder of the sound of the audio track.
    ///
    /// @throws {String} If the library refuses the format
    pub fn new(library: &Arc<Library>) -> Result<Self, String> {
        let mut handle = null_mut();
        // SAFETY: `handle` takes the pointer; 0 asks for all the modules
        check("open", unsafe { (library.open)(&mut handle, 0, CHANNELS) })?;
        let mut encoder = Self {
            library: library.clone(),
            handle,
            delay: 0,
        };
        for (param, value) in PARAMS {
            // SAFETY: the handle is open
            check("configure", unsafe {
                (library.set_param)(handle, param, value)
            })?;
        }
        // SAFETY: a call without buffers sets the encoder up with the parameters
        check("initialize", unsafe {
            (library.encode)(handle, null(), null(), null(), null_mut())
        })?;
        // SAFETY: `Info` is made of numbers, and the library fills it
        let mut info: Info = unsafe { std::mem::zeroed() };
        check("describe", unsafe { (library.get_info)(handle, &mut info) })?;
        if info.frame_length as usize != FRAME_SAMPLES {
            return Err(format!(
                "FDK AAC takes frames of {} samples, not {FRAME_SAMPLES}",
                info.frame_length
            ));
        }
        encoder.delay = info.delay;
        Ok(encoder)
    }

    /// @returns The samples that the encoder consumed of the input, and the bytes that it wrote to the output
    fn encode_some(
        &mut self,
        samples: &[i16],
        output: &mut [u8],
    ) -> Result<(usize, usize), String> {
        let mut input = [samples.as_ptr().cast_mut().cast::<c_void>()];
        let mut input_id = [IN_AUDIO_DATA];
        let mut input_size = [size_of_val(samples) as c_int];
        let mut input_element = [size_of::<i16>() as c_int];
        let input_desc = BufDesc {
            count: 1,
            buffers: input.as_mut_ptr(),
            identifiers: input_id.as_mut_ptr(),
            sizes: input_size.as_mut_ptr(),
            element_sizes: input_element.as_mut_ptr(),
        };
        let mut out = [output.as_mut_ptr().cast::<c_void>()];
        let mut out_id = [OUT_BITSTREAM_DATA];
        let mut out_size = [output.len() as c_int];
        let mut out_element = [1 as c_int];
        let out_desc = BufDesc {
            count: 1,
            buffers: out.as_mut_ptr(),
            identifiers: out_id.as_mut_ptr(),
            sizes: out_size.as_mut_ptr(),
            element_sizes: out_element.as_mut_ptr(),
        };
        let in_args = InArgs {
            samples: samples.len() as c_int,
            ancillary_bytes: 0,
        };
        let mut out_args = OutArgs::default();
        // SAFETY: the descriptions and the buffers that they name live through the call, which only reads the input
        check("encode", unsafe {
            (self.library.encode)(self.handle, &input_desc, &out_desc, &in_args, &mut out_args)
        })?;
        Ok((out_args.samples as usize, out_args.bytes as usize))
    }
}

impl AudioEncoder for Encoder {
    fn get_delay(&self) -> u32 {
        self.delay
    }

    fn encode(&mut self, frame: &[i16]) -> Result<Vec<u8>, String> {
        let mut output = vec![0; MAX_FRAME_BYTES];
        let mut taken = 0;
        while taken < frame.len() {
            let (samples, bytes) = self.encode_some(&frame[taken..], &mut output)?;
            taken += samples;
            if bytes > 0 {
                output.truncate(bytes);
                return Ok(output);
            }
            if samples == 0 {
                return Err("FDK AAC takes no more sound".into());
            }
        }
        Ok(Vec::new())
    }

    fn reset(&mut self) -> Result<(), String> {
        // SAFETY: the handle is open; the next call to encode sets it up again with the same parameters
        check("reset", unsafe {
            (self.library.set_param)(self.handle, CONTROL_STATE, INIT_ALL)
        })
    }
}

impl Drop for Encoder {
    fn drop(&mut self) {
        // SAFETY: the handle is used for the last time
        unsafe { (self.library.close)(&mut self.handle) };
    }
}

const LIBRARY_NAME: &str = "libfdk-aac.so.2";
/// Sets what the next call starts anew
const CONTROL_STATE: c_uint = 0xFF00;
/// All of it: the history of the encoder, and the input that it holds back
const INIT_ALL: c_uint = 0xFFFF;
/// The parameters of `AACENC_PARAM` that are set, with their values: AAC-LC, constant bitrate, ADTS frames
const PARAMS: [(c_uint, c_uint); 7] = [
    (0x0100, 2),           // AOT: AAC-LC
    (0x0103, SAMPLE_RATE), // SAMPLERATE
    (0x0106, CHANNELS),    // CHANNELMODE: that many channels
    (0x0101, BITRATE),     // BITRATE
    (0x0102, 0),           // BITRATEMODE: constant
    (0x0300, 2),           // TRANSMUX: ADTS
    (0x0200, 1),           // AFTERBURNER: better sound for a little more work
];
const IN_AUDIO_DATA: c_int = 0;
const OUT_BITSTREAM_DATA: c_int = 3;
/// Room for a frame: AAC takes at most 6144 bits for a channel, and ADTS adds a header
const MAX_FRAME_BYTES: usize = 8192;

#[repr(C)]
struct BufDesc {
    count: c_int,
    buffers: *mut *mut c_void,
    identifiers: *mut c_int,
    sizes: *mut c_int,
    element_sizes: *mut c_int,
}

#[repr(C)]
struct InArgs {
    samples: c_int,
    ancillary_bytes: c_int,
}

#[repr(C)]
#[derive(Default)]
struct OutArgs {
    bytes: c_int,
    samples: c_int,
    ancillary_bytes: c_int,
    reservoir: c_int,
}

#[repr(C)]
struct Info {
    max_out_bytes: c_uint,
    max_ancillary_bytes: c_uint,
    fill_level: c_uint,
    channels: c_uint,
    frame_length: c_uint,
    delay: c_uint,
    core_delay: c_uint,
    config: [u8; 64],
    config_size: c_uint,
}

type Open = unsafe extern "C" fn(*mut *mut c_void, c_uint, c_uint) -> c_int;
type Close = unsafe extern "C" fn(*mut *mut c_void) -> c_int;
type SetParam = unsafe extern "C" fn(*mut c_void, c_uint, c_uint) -> c_int;
type Encode = unsafe extern "C" fn(
    *mut c_void,
    *const BufDesc,
    *const BufDesc,
    *const InArgs,
    *mut OutArgs,
) -> c_int;
type GetInfo = unsafe extern "C" fn(*mut c_void, *mut Info) -> c_int;

fn check(what: &str, code: c_int) -> Result<(), String> {
    if code == 0 {
        Ok(())
    } else {
        Err(format!("FDK AAC cannot {what} (error {code:#x})"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// @returns An encoder, or none on a host without the library, where these tests do nothing
    fn make_encoder() -> Option<Encoder> {
        let library = Library::load().ok()?;
        Some(Encoder::new(&library).expect("an encoder of a library that loaded"))
    }

    #[test]
    fn forgets_the_sound_that_it_holds_back_when_reset() {
        let (Some(mut used), Some(mut fresh)) = (make_encoder(), make_encoder()) else {
            return;
        };
        let loud: Vec<i16> = (0..FRAME_SAMPLES)
            .map(|i| ((i as f32 / 16.0).sin() * 8000.0) as i16)
            .collect();
        for _ in 0..10 {
            used.encode(&loud).unwrap();
        }
        used.reset().unwrap();
        let silence = vec![0; FRAME_SAMPLES];
        for _ in 0..5 {
            assert_eq!(used.encode(&silence), fresh.encode(&silence));
        }
    }

    #[test]
    fn makes_an_adts_frame_of_every_frame_of_samples() {
        let Some(mut encoder) = make_encoder() else {
            return;
        };
        let tone: Vec<i16> = (0..FRAME_SAMPLES)
            .map(|i| ((i as f32 / 16.0).sin() * 8000.0) as i16)
            .collect();
        let frames: Vec<Vec<u8>> = (0..20).map(|_| encoder.encode(&tone).unwrap()).collect();
        for frame in frames.iter().skip(2) {
            // The syncword, and a header that says how long the frame is
            assert_eq!((frame[0], frame[1] & 0xf0), (0xff, 0xf0));
            let length = (usize::from(frame[3] & 3) << 11)
                | (usize::from(frame[4]) << 3)
                | usize::from(frame[5] >> 5);
            assert_eq!(length, frame.len());
        }
        assert!(encoder.get_delay() > 0);
    }
}
